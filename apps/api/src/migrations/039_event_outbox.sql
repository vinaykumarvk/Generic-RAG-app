-- 039_event_outbox.sql (ADR-006 Phase 6, D-P6-8)
-- Transactional outbox for Knowledge's platform events (audit.event.v1, producer knowledge). The API and the worker
-- insert one row per local audit row (audit_log / audit_event, which stay local) in the same transaction as that row;
-- the API's single relay publishes unpublished rows to Pub/Sub (EVENT_TRANSPORT=pubsub) and marks them published.
-- Idempotent: safe on a fresh database and when run twice.

CREATE TABLE IF NOT EXISTS event_outbox (
  id            BIGSERIAL PRIMARY KEY,
  event_id      UUID NOT NULL UNIQUE,
  topic         TEXT NOT NULL,
  event_key     TEXT NOT NULL,
  ordering_key  TEXT NOT NULL,
  envelope      JSONB NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at  TIMESTAMPTZ NULL,
  attempts      INTEGER NOT NULL DEFAULT 0,
  last_error    TEXT NULL,
  CONSTRAINT event_outbox_topic_event_key_key UNIQUE (topic, event_key)
);

CREATE INDEX IF NOT EXISTS event_outbox_pending_idx
  ON event_outbox (topic, ordering_key, id) WHERE published_at IS NULL;
