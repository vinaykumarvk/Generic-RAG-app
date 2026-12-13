/**
 * Retrieval latency before/after the split-corpus scope pre-filter (ADR-006 D-P6-7, R-P6-4).
 *
 *   TEST_PG_BASE_URL=postgres://...  (a throwaway pgvector server; superuser)  npx tsx apps/api/scripts/scope-latency-bench.ts
 *   e.g. ADR006_PG_IMAGE=pgvector/pgvector:pg16 bash <policing-apps>/docs/spec/pipeline-adr006-p6/checks/testdb.sh \
 *          npx --prefix apps/api tsx apps/api/scripts/scope-latency-bench.ts
 *
 * Creates its own database, runs every API migration, seeds a corpus (reference documents plus case documents at
 * stations of several districts, BENCH_CHUNKS_PER_DOC chunks each with random 1536-d embeddings and text), then times
 * the real vectorSearch / lexicalSearch SQL:
 *   before  the query as it was at base (the scope predicate removed),
 *   after   the query with documentScopeClause for a station, district and state token.
 * Reports DB time (median, p95) and rows returned (a pre-filter must still fill LIMIT). Prints no connection details.
 */
import fs from "node:fs";
import path from "node:path";
import { Pool, type PoolClient } from "pg";
import { runMigrations } from "../src/migrate-runner";
import { vectorSearch } from "../src/retrieval/vector-search";
import { lexicalSearch } from "../src/retrieval/lexical-search";

const BASE = process.env.TEST_PG_BASE_URL;
const DOCS_REFERENCE = Number(process.env.BENCH_REFERENCE_DOCS || 400);
const DISTRICTS = Number(process.env.BENCH_DISTRICTS || 6);
const STATIONS = Number(process.env.BENCH_STATIONS || 5);
const DOCS_PER_STATION = Number(process.env.BENCH_DOCS_PER_STATION || 30);
const CHUNKS_PER_DOC = Number(process.env.BENCH_CHUNKS_PER_DOC || 8);
const RUNS = Number(process.env.BENCH_RUNS || 25);
const LIMIT = 20;
const out = (line: string) => process.stdout.write(`${line}\n`);
const WS = "6b1d0000-0000-4000-8000-0000000000b0";
const WORDS = ["accused", "bail", "section", "evidence", "witness", "police", "station", "custody", "narcotics", "theft",
  "assault", "judgment", "appeal", "court", "complaint", "investigation", "charge", "sheet", "seizure", "arrest",
  "warrant", "forensic", "statement", "victim", "remand", "cyber", "fraud", "property", "vehicle", "dowry"];

type Mode = "before" | "after";
const SCOPE_RE = / AND \(d\.corpus_class = 'reference'( OR d\.node_path = ANY\(\$\d+::text\[\]\) OR d\.node_path LIKE ANY\(\$\d+::text\[\]\))?\)/;

function quantile(xs: number[], q: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
}

/**
 * Without pgvector (e.g. plain postgres:16) only the lexical path can be measured: the tables the lexical SQL reads,
 * with the real migration 038 applied on top.
 */
async function minimalSchema(pool: Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE workspace (workspace_id uuid PRIMARY KEY, name text NOT NULL, slug text NOT NULL UNIQUE);
    CREATE TABLE document (
      document_id uuid PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id uuid NOT NULL REFERENCES workspace,
      title text NOT NULL, file_name text NOT NULL, mime_type text NOT NULL, file_size_bytes bigint NOT NULL,
      file_path text NOT NULL, sha256 text NOT NULL, status text NOT NULL DEFAULT 'UPLOADED',
      metadata jsonb NOT NULL DEFAULT '{}', case_reference text, fir_number text, station_code text, category text);
    CREATE TABLE chunk (
      chunk_id uuid PRIMARY KEY DEFAULT gen_random_uuid(), document_id uuid NOT NULL REFERENCES document,
      workspace_id uuid NOT NULL, chunk_index int NOT NULL, content text NOT NULL, token_count int NOT NULL,
      chunk_type text NOT NULL DEFAULT 'NARRATIVE', page_start int, heading_path text, metadata jsonb NOT NULL DEFAULT '{}',
      legal_metadata jsonb NOT NULL DEFAULT '{}', paragraph_number text, section_label text, anchor_confidence numeric,
      fts_vector tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED);
    CREATE INDEX ON chunk USING gin (fts_vector);
    CREATE INDEX ON chunk (document_id);
    CREATE TABLE judgment_metadata (
      document_id uuid PRIMARY KEY, canonical_judgment_id text, court_code text, court_name text, decision_date date,
      judgment_year int, neutral_citation text, reporter_citations text[], cnr text, case_number text,
      appeal_posture text, applicable_legal_regime text, source_uri text, source_path text, source_bucket text,
      ocr_confidence numeric, paragraph_anchor_confidence numeric, metadata_confidence numeric,
      sensitive_data_flags text[], redaction_status text);
  `);
  await pool.query(fs.readFileSync(path.join(__dirname, "../src/migrations/038_split_corpus_scope.sql"), "utf8"));
}

async function seed(pool: Pool, withVector: boolean): Promise<void> {
  await pool.query("INSERT INTO workspace (workspace_id, name, slug) VALUES ($1, 'bench', 'bench') ON CONFLICT DO NOTHING", [WS]);
  const nodes: Array<string | null> = [];
  for (let i = 0; i < DOCS_REFERENCE; i++) nodes.push(null);
  for (let d = 1; d <= DISTRICTS; d++) {
    for (let s = 1; s <= STATIONS; s++) for (let i = 0; i < DOCS_PER_STATION; i++) nodes.push(`ap.d0${d}.s0${d}${s}`);
  }
  await pool.query(
    `INSERT INTO document (workspace_id, title, file_name, mime_type, file_size_bytes, file_path, sha256, status, corpus_class, node_path)
     SELECT $1, 'doc ' || n.i, 'doc' || n.i || '.txt', 'text/plain', 0, 'bench/' || n.i, md5(n.i::text), 'ACTIVE',
            CASE WHEN n.node IS NULL THEN 'reference' ELSE 'case' END, n.node
     FROM unnest($2::text[]) WITH ORDINALITY AS n(node, i)`,
    [WS, nodes],
  );
  await pool.query(
    `INSERT INTO chunk (document_id, workspace_id, chunk_index, content, token_count${withVector ? ", embedding" : ""})
     SELECT d.document_id, d.workspace_id, k,
            (SELECT string_agg(($3::text[])[1 + floor(random() * array_length($3::text[], 1))::int], ' ')
               FROM generate_series(1, 40 + (d.document_id::text <> '')::int * k)),
            40
            ${withVector ? ", (SELECT array_agg(random() - 0.5)::vector FROM generate_series(1, 1536 + 0 * k))" : ""}
     FROM document d CROSS JOIN generate_series(1, $2::int) AS k
     WHERE d.workspace_id = $1`,
    [WS, CHUNKS_PER_DOC, WORDS],
  );
  await pool.query("ANALYZE document; ANALYZE chunk;");
}

function timedQuery(client: PoolClient, mode: Mode, samples: number[], rows: number[]) {
  return async (text: string, params: unknown[] = []) => {
    let sql = text;
    let p = params;
    if (mode === "before") {
      const m = sql.match(SCOPE_RE);
      if (!m) throw new Error("scope predicate not found in the search SQL");
      sql = sql.replace(SCOPE_RE, "");
      p = params.slice(0, params.length - (m[1] ? 2 : 0));
    }
    const t = process.hrtime.bigint();
    const r = await client.query(sql, p);
    samples.push(Number(process.hrtime.bigint() - t) / 1e6);
    rows.push(r.rowCount ?? r.rows.length);
    return r as never;
  };
}

async function main(): Promise<void> {
  if (!BASE) throw new Error("TEST_PG_BASE_URL is required");
  const db = `kb_bench_${process.pid}`;
  const admin = new Pool({ connectionString: `${BASE}/postgres`, max: 1 });
  await admin.query(`CREATE DATABASE ${db}`);
  const pool = new Pool({ connectionString: `${BASE}/${db}`, max: 2 });
  try {
    const avail = await pool.query("SELECT 1 FROM pg_available_extensions WHERE name = 'vector'");
    const withVector = avail.rows.length > 0;
    if (withVector) {
      const silence = process.stdout.write.bind(process.stdout);
      process.stdout.write = (() => true) as typeof process.stdout.write;
      try {
        await runMigrations(pool);
      } finally {
        process.stdout.write = silence;
      }
    } else {
      out("# pgvector not available on this server: lexical path only (minimal schema + migration 038)");
      await minimalSchema(pool);
    }
    await seed(pool, withVector);
    const counts = await pool.query("SELECT corpus_class, count(*)::int AS n FROM document GROUP BY 1 ORDER BY 1");
    const chunks = await pool.query("SELECT count(*)::int AS n FROM chunk");
    const version = await pool.query("SELECT extversion FROM pg_extension WHERE extname = 'vector'");
    out(`# corpus: ${counts.rows.map((r) => `${r.n} ${r.corpus_class}`).join(", ")} documents; ${chunks.rows[0].n} chunks; pgvector ${version.rows[0]?.extversion ?? "absent"}`);

    const embed = { llmEmbed: async () => ({ embeddings: [Array.from({ length: 1536 }, () => Math.random() - 0.5)] }) } as never;
    const scopes: Array<[string, Mode, string[]]> = [
      ["base (no scope predicate)", "before", ["ap"]],
      ["station ap.d01.s011", "after", ["ap.d01.s011"]],
      ["district ap.d01", "after", ["ap.d01"]],
      ["state ap", "after", ["ap"]],
    ];
    for (const iterative of withVector ? ["off", "strict_order"] : ["n/a"]) {
      const client = await pool.connect();
      try {
        if (withVector) await client.query(`SET hnsw.iterative_scan = ${iterative}`);
        out(`\n# hnsw.iterative_scan = ${iterative}`);
        out("path     scope                        median_ms  p95_ms  rows_min/avg (LIMIT 20)");
        for (const path of ["vector", "lexical"] as const) {
          if (path === "lexical" && iterative === "strict_order") continue;
          if (path === "vector" && !withVector) continue;
          for (const [label, mode, nodes] of scopes) {
            const samples: number[] = [];
            const rows: number[] = [];
            const q = timedQuery(client, mode, samples, rows);
            for (let i = 0; i < RUNS + 3; i++) {
              if (path === "vector") await vectorSearch({ queryFn: q as never, llmProvider: embed }, WS, "q", LIMIT, undefined, nodes);
              else await lexicalSearch(q as never, WS, `${WORDS[i % WORDS.length]} ${WORDS[(i * 7) % WORDS.length]}`, LIMIT, undefined, nodes);
            }
            const s = samples.slice(3); // warm-up dropped
            const r = rows.slice(3);
            out(
              `${path.padEnd(8)} ${label.padEnd(28)} ${quantile(s, 0.5).toFixed(2).padStart(9)} ${quantile(s, 0.95).toFixed(2).padStart(7)}  ${Math.min(...r)}/${(r.reduce((a, b) => a + b, 0) / r.length).toFixed(1)}`,
            );
          }
        }
      } finally {
        client.release();
      }
    }
  } finally {
    await pool.end();
    await admin.query(`DROP DATABASE IF EXISTS ${db}`);
    await admin.end();
  }
}

main().catch((err) => {
  process.stderr.write(`bench failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
