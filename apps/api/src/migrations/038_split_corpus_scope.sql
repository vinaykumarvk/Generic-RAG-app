-- 038_split_corpus_scope.sql (ADR-006 Phase 6, D-P6-7, OD-2)
-- Knowledge's corpus is split:
--   * reference documents (judgments, acts, court data) are visible to every officer;
--   * case documents carry a hierarchy node (ltree-style text, e.g. ap.d01.s011) and are visible only to tokens whose
--     scope.nodes contain that node or one of its ancestors.
-- Every existing row is reference material (the default). apps/api/src/scope/document-scope.ts is the one SQL helper
-- that turns a token's scope into the predicate over these two columns.
-- Idempotent: safe on a fresh database and when run twice.

ALTER TABLE document ADD COLUMN IF NOT EXISTS corpus_class TEXT NOT NULL DEFAULT 'reference';
ALTER TABLE document ADD COLUMN IF NOT EXISTS node_path TEXT;

ALTER TABLE document DROP CONSTRAINT IF EXISTS document_corpus_class_check;
ALTER TABLE document ADD CONSTRAINT document_corpus_class_check CHECK (corpus_class IN ('reference', 'case'));

-- A case document always names its node; a node is dot-separated labels (letters, digits, underscore).
ALTER TABLE document DROP CONSTRAINT IF EXISTS document_case_node_path_check;
ALTER TABLE document ADD CONSTRAINT document_case_node_path_check CHECK (corpus_class <> 'case' OR node_path IS NOT NULL);

ALTER TABLE document DROP CONSTRAINT IF EXISTS document_node_path_format_check;
ALTER TABLE document ADD CONSTRAINT document_node_path_format_check
  CHECK (node_path IS NULL OR node_path ~ '^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$');

-- Scope pre-filter support: reference rows by class, case rows by node prefix (LIKE 'n.%' uses text_pattern_ops).
CREATE INDEX IF NOT EXISTS idx_document_corpus_class ON document (workspace_id, corpus_class);
CREATE INDEX IF NOT EXISTS idx_document_node_path ON document (node_path text_pattern_ops) WHERE node_path IS NOT NULL;
