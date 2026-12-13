/**
 * Knowledge's transactional outbox (table event_outbox, migration 038) and its one relay (ADR-006 D-P6-8).
 *
 * - enqueueAuditEvent writes the envelope in the caller's transaction (API: the audit row's statement or client;
 *   the worker inserts into the same table from Python in its own transactions).
 * - recordAuditLog writes an audit_log row and its audit.event.v1 in ONE statement (a data-modifying CTE), so the pair
 *   commits or rolls back with whatever transaction the caller's query function runs in.
 * - The relay (API process only, EVENT_TRANSPORT=pubsub) publishes committed, unpublished rows oldest first through
 *   @google-cloud/pubsub, which honours PUBSUB_EMULATOR_HOST. A failed publish increments attempts, stores last_error
 *   and holds the later rows of the same ordering key for that sweep; one sweep runs at a time per database
 *   (transaction advisory lock), so worker and API rows are published by the same relay in order.
 */
import {
  AUDIT_EVENT_TOPIC,
  buildAuditEnvelope,
  envelopeAttributes,
  newUuid,
  orderingKeyOf,
  validateAuditEnvelope,
  type AuditEnvelope,
  type AuditEventInput,
} from "./audit-event";

export interface Queryable {
  query: (text: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
}

export const OUTBOX_INSERT_SQL = `INSERT INTO event_outbox (event_id, topic, event_key, ordering_key, envelope)
  VALUES ($1, $2, $3, $4, $5::jsonb) ON CONFLICT (topic, event_key) DO NOTHING`;

function outboxParams(envelope: AuditEnvelope): unknown[] {
  validateAuditEnvelope(envelope);
  return [envelope.event_id, envelope.schema, envelope.event_key, orderingKeyOf(envelope), JSON.stringify(envelope)];
}

/** Inserts the validated envelope into event_outbox on `db` (the caller's transaction). True when a row was added. */
export async function enqueueAuditEvent(db: Queryable, envelope: AuditEnvelope): Promise<boolean> {
  const r = await db.query(OUTBOX_INSERT_SQL, outboxParams(envelope));
  return (r.rowCount ?? 0) === 1;
}

// ---------------------------------------------------------------------------------------------------------------
// audit_log rows written by the routes
// ---------------------------------------------------------------------------------------------------------------

export interface AuditLogRow {
  userId?: string | null;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  workspaceId?: string | null;
  details?: unknown;
  eventSubtype?: string | null;
}

/** The event-side context of an audit row: principal, correlation, outcome. */
export type AuditEventContext = Pick<AuditEventInput, "actorSub" | "tenant" | "scopeNodes" | "correlationId" | "traceId" | "reasonCode"> & {
  outcome?: AuditEventInput["outcome"];
};

/**
 * One statement: INSERT INTO audit_log … plus INSERT INTO event_outbox … for its audit.event.v1. Run it on the client of
 * the transaction that made the change (or on the pool for a stand-alone audit entry); both rows commit together.
 */
export async function recordAuditLog(db: Queryable, row: AuditLogRow, ctx: AuditEventContext): Promise<{ auditId: string; envelope: AuditEnvelope }> {
  const auditId = newUuid();
  const envelope = buildAuditEnvelope({
    auditId,
    action: row.action,
    outcome: ctx.outcome ?? "success",
    resourceType: row.resourceType,
    resourceId: row.resourceId ?? null,
    actorSub: ctx.actorSub,
    tenant: ctx.tenant,
    scopeNodes: ctx.scopeNodes,
    correlationId: ctx.correlationId,
    traceId: ctx.traceId,
    reasonCode: ctx.reasonCode,
  });
  const ev = outboxParams(envelope);
  await db.query(
    `WITH audit AS (
       INSERT INTO audit_log (audit_id, user_id, action, resource_type, resource_id, workspace_id, details, event_subtype)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
       RETURNING audit_id
     )
     INSERT INTO event_outbox (event_id, topic, event_key, ordering_key, envelope)
     SELECT $9, $10, $11, $12, $13::jsonb FROM audit
     ON CONFLICT (topic, event_key) DO NOTHING`,
    [
      auditId,
      row.userId ?? null,
      row.action,
      row.resourceType,
      row.resourceId ?? null,
      row.workspaceId ?? null,
      JSON.stringify(row.details ?? {}),
      row.eventSubtype ?? null,
      ...ev,
    ],
  );
  kickRelay();
  return { auditId, envelope };
}

// ---------------------------------------------------------------------------------------------------------------
// Relay
// ---------------------------------------------------------------------------------------------------------------

export interface EventTransport {
  publish(topic: string, data: Buffer, attributes: Record<string, string>, orderingKey: string): Promise<string>;
  close?(): Promise<void>;
}

export interface EventLogger {
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export interface PoolLike {
  connect(): Promise<Queryable & { release(err?: unknown): void }>;
}

export interface OutboxRelayOptions {
  pool: PoolLike;
  transport: EventTransport;
  batchSize?: number;
  maxAttempts?: number;
  intervalMs?: number;
  logger?: EventLogger;
}

export interface OutboxRelay {
  sweep(): Promise<{ published: number; failed: number }>;
  kick(): void;
  start(): void;
  stop(): Promise<void>;
}

interface OutboxRow {
  id: string;
  topic: string;
  event_key: string;
  ordering_key: string;
  envelope: AuditEnvelope | string;
  attempts: number;
}

export const RELAY_LOCK_KEY = "knowledge.event_outbox";

export function createOutboxRelay(opts: OutboxRelayOptions): OutboxRelay {
  const batchSize = Math.max(1, opts.batchSize ?? 100);
  const maxAttempts = Math.max(1, opts.maxAttempts ?? 20);
  const intervalMs = Math.max(10, opts.intervalMs ?? 500);
  const log: EventLogger = opts.logger ?? { warn: () => undefined, error: () => undefined };

  async function sweep(): Promise<{ published: number; failed: number }> {
    const client = await opts.pool.connect();
    let published = 0;
    let failed = 0;
    try {
      await client.query("BEGIN");
      const lock = await client.query("SELECT pg_try_advisory_xact_lock(hashtext($1)) AS ok", [RELAY_LOCK_KEY]);
      if (!lock.rows[0]?.ok) {
        await client.query("COMMIT");
        return { published, failed };
      }
      // Rows past maxAttempts are not retried and keep holding the later rows of their key (per-key order).
      const { rows } = await client.query(
        `SELECT o.id, o.topic, o.event_key, o.ordering_key, o.envelope, o.attempts
           FROM event_outbox o
          WHERE o.published_at IS NULL AND o.attempts < $2
            AND NOT EXISTS (SELECT 1 FROM event_outbox h
                             WHERE h.published_at IS NULL AND h.attempts >= $2
                               AND h.topic = o.topic AND h.ordering_key = o.ordering_key AND h.id < o.id)
          ORDER BY o.id
          LIMIT $1
          FOR UPDATE OF o SKIP LOCKED`,
        [batchSize, maxAttempts],
      );
      const held = new Set<string>();
      for (const row of rows as unknown as OutboxRow[]) {
        const k = `${row.topic}\u0000${row.ordering_key}`;
        if (held.has(k)) continue;
        try {
          const envelope = typeof row.envelope === "string" ? (JSON.parse(row.envelope) as AuditEnvelope) : row.envelope;
          await opts.transport.publish(row.topic, Buffer.from(JSON.stringify(envelope)), envelopeAttributes(envelope), row.ordering_key);
          await client.query("UPDATE event_outbox SET published_at = now() WHERE id = $1", [row.id]);
          published++;
        } catch (e) {
          held.add(k);
          failed++;
          const message = String((e as Error)?.message ?? e).slice(0, 2000);
          await client.query("UPDATE event_outbox SET attempts = attempts + 1, last_error = $2 WHERE id = $1", [row.id, message]);
          const attempts = Number(row.attempts) + 1;
          (attempts >= maxAttempts ? log.error : log.warn)("event.outbox.publish_failed", {
            topic: row.topic, event_key: row.event_key, attempts, held: attempts >= maxAttempts, error: message,
          });
        }
      }
      await client.query("COMMIT");
      return { published, failed };
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let again = false;
  let stopped = false;

  const runLoop = (): void => {
    if (running) {
      again = true;
      return;
    }
    running = (async () => {
      do {
        again = false;
        try {
          const r = await sweep();
          if (r.published + r.failed >= batchSize) again = true;
        } catch (e) {
          log.error("event.outbox.sweep_failed", { error: String((e as Error)?.message ?? e) });
          again = false;
        }
      } while (again && !stopped);
    })().finally(() => {
      running = undefined;
    });
  };

  return {
    sweep,
    kick() {
      if (!stopped) runLoop();
    },
    start() {
      stopped = false;
      if (timer) return;
      timer = setInterval(runLoop, intervalMs);
      timer.unref?.();
      runLoop();
    },
    async stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      if (running) await running;
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Pub/Sub transport (EVENT_TRANSPORT=pubsub)
// ---------------------------------------------------------------------------------------------------------------

export function eventTransportName(env: NodeJS.ProcessEnv = process.env): string {
  return (env.EVENT_TRANSPORT ?? "").trim().toLowerCase();
}

/**
 * @google-cloud/pubsub publisher: the topic id is the platform topic name. The client library honours
 * PUBSUB_EMULATOR_HOST itself (no credentials against the emulator). A missing topic is created when the identity may
 * (emulator / dev); a publish-only identity relies on the platform having provisioned it.
 */
export async function createPubSubTransport(env: NodeJS.ProcessEnv = process.env): Promise<EventTransport> {
  const projectId = (env.PUBSUB_PROJECT_ID || env.GOOGLE_CLOUD_PROJECT || "").trim();
  if (!projectId) throw new Error("EVENT_TRANSPORT=pubsub needs PUBSUB_PROJECT_ID");
  const { PubSub } = await import("@google-cloud/pubsub");
  const client = new PubSub({ projectId });
  const known = new Map<string, ReturnType<typeof client.topic>>();

  async function topicFor(name: string) {
    let t = known.get(name);
    if (t) return t;
    t = client.topic(name, { messageOrdering: true });
    try {
      const [exists] = await t.exists();
      if (!exists) await client.createTopic(name).catch((e: { code?: number }) => {
        if (e?.code !== 6) throw e; // ALREADY_EXISTS
      });
    } catch (e) {
      if ((e as { code?: number })?.code !== 7) throw e; // PERMISSION_DENIED: publish-only identity
    }
    known.set(name, t);
    return t;
  }

  return {
    async publish(topic, data, attributes, orderingKey) {
      const t = await topicFor(topic);
      try {
        return await t.publishMessage({ data, attributes, orderingKey });
      } catch (e) {
        t.resumePublishing(orderingKey);
        throw e;
      }
    },
    async close() {
      await client.close();
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Process-wide relay (started by index.ts)
// ---------------------------------------------------------------------------------------------------------------

let current: { relay: OutboxRelay; transport: EventTransport } | undefined;

/** Starts the relay when EVENT_TRANSPORT=pubsub; any other value keeps events in event_outbox. */
export async function startOutboxRelay(pool: PoolLike, logger: EventLogger & { info?: (m: string, f?: Record<string, unknown>) => void }): Promise<OutboxRelay | undefined> {
  const name = eventTransportName();
  if (name !== "pubsub") {
    if (name) logger.warn("EVENT_TRANSPORT is not supported; events stay in event_outbox", { transport: name });
    return undefined;
  }
  const transport = await createPubSubTransport();
  const relay = createOutboxRelay({ pool, transport, logger });
  relay.start();
  current = { relay, transport };
  logger.info?.("event outbox relay started", { transport: "pubsub", topic: AUDIT_EVENT_TOPIC });
  return relay;
}

export async function stopOutboxRelay(): Promise<void> {
  if (!current) return;
  const { relay, transport } = current;
  current = undefined;
  await relay.stop();
  await transport.close?.().catch(() => undefined);
}

/** Asks the relay to sweep soon (after a commit that enqueued events). */
export function kickRelay(): void {
  current?.relay.kick();
}
