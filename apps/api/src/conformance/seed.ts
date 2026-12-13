/**
 * Conformance-kit fixture (ADR-006 Phase 6; policing-apps docs/spec/pipeline-adr006-p6/checks/kit-contract.md).
 *
 * Run inside the API image after the API has migrated its database:
 *   node apps/api/dist/conformance/seed.js
 *
 * Writes, idempotently, with fixed ids the manifest (platform-conformance.yaml) lists:
 *   - the "kit" workspace;
 *   - two reference documents (no hierarchy node: visible to every officer, OD-2);
 *   - four case documents at a station, its district, the state and a station of another district;
 *   - the profiles of the kit's scope principals (platform usernames kit.scope-station, kit.scope-district, kit.scope-state,
 *     kit.scope-other),
 *     keyed by platform_username like every profile (D-P6-6), as viewers of the kit workspace.
 * Each document is filed in the split corpus (D-P6-7, migration 038): corpus_class reference (node_path NULL) or case
 * with its node_path, the columns documentScopeClause filters on.
 * Uses DATABASE_URL only; prints no connection details.
 */
import { Pool } from "pg";

export const KIT_WORKSPACE_ID = "6b1d0000-0000-4000-8000-000000000001";

export interface KitDocument {
  id: string;
  title: string;
  /** null = reference document (no node) */
  node: string | null;
}

export const KIT_DOCUMENTS: KitDocument[] = [
  { id: "6b1d0000-0000-4000-8000-0000000000a1", title: "Kit reference: judgment", node: null },
  { id: "6b1d0000-0000-4000-8000-0000000000a2", title: "Kit reference: act", node: null },
  { id: "6b1d0000-0000-4000-8000-0000000000b1", title: "Kit case: station", node: "ap.d01.s011" },
  { id: "6b1d0000-0000-4000-8000-0000000000b2", title: "Kit case: district", node: "ap.d01" },
  { id: "6b1d0000-0000-4000-8000-0000000000b3", title: "Kit case: state", node: "ap" },
  { id: "6b1d0000-0000-4000-8000-0000000000b4", title: "Kit case: other district", node: "ap.d02.s021" },
];

// The kit mints its scope principals with preferred_username kit.scope-<case> (kit lib/checks.mjs checkScope).
export const KIT_PRINCIPALS = ["kit.scope-station", "kit.scope-district", "kit.scope-state", "kit.scope-other"];

type Queryable = Pick<Pool, "query">;

export async function seedConformance(db: Queryable): Promise<void> {
  await db.query(
    `INSERT INTO workspace (workspace_id, name, slug, description)
     VALUES ($1, 'Conformance kit', 'conformance-kit', 'Fixture of the platform conformance kit')
     ON CONFLICT (workspace_id) DO NOTHING`,
    [KIT_WORKSPACE_ID],
  );

  for (const doc of KIT_DOCUMENTS) {
    await db.query(
      `INSERT INTO document (document_id, workspace_id, title, file_name, mime_type, file_size_bytes, file_path, sha256,
                             status, metadata, corpus_class, node_path)
       VALUES ($1, $2, $3, $4, 'text/plain', 0, $5, $6, 'ACTIVE', $7::jsonb, $8, $9)
       ON CONFLICT (document_id) DO UPDATE SET corpus_class = EXCLUDED.corpus_class, node_path = EXCLUDED.node_path`,
      [
        doc.id,
        KIT_WORKSPACE_ID,
        doc.title,
        `${doc.id}.txt`,
        `kit/${doc.id}.txt`,
        doc.id.replace(/-/g, "").padEnd(64, "0"),
        JSON.stringify({ fixture: "platform-conformance-kit" }),
        doc.node ? "case" : "reference",
        doc.node,
      ],
    );
  }

  for (const username of KIT_PRINCIPALS) {
    const profile = await db.query<{ user_id: string }>(
      `INSERT INTO user_account (username, platform_username, full_name, user_type, status)
       VALUES ($1, $1, $1, 'VIEWER', 'ACTIVE')
       ON CONFLICT (platform_username) DO UPDATE SET updated_at = now()
       RETURNING user_id`,
      [username],
    );
    await db.query(
      `INSERT INTO workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'VIEWER')
       ON CONFLICT (workspace_id, user_id) DO NOTHING`,
      [KIT_WORKSPACE_ID, profile.rows[0].user_id],
    );
  }
}

async function main(): Promise<void> {
  if (!process.env.DATABASE_URL) {
    process.stderr.write("seed: DATABASE_URL is required\n");
    process.exit(2);
  }
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  try {
    await seedConformance(pool);
    process.stdout.write(`seed: kit workspace, ${KIT_DOCUMENTS.length} documents, ${KIT_PRINCIPALS.length} profiles\n`);
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`seed failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
