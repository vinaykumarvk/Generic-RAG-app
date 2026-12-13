/**
 * Split-corpus scope (ADR-006 D-P6-7, OD-2): documentScopeClause is the one SQL pre-filter every document/chunk query
 * uses. Reference documents are visible to every officer; case documents only at or below a token scope node.
 */
import fs from "node:fs";
import path from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  documentRefScopeClause,
  documentScopeClause,
  escapeLike,
  graphNodeScopeClause,
  isNodeWithinScope,
  normalizeScopeNodes,
  scopeNodesOf,
} from "../../scope/document-scope";

describe("documentScopeClause", () => {
  it("admits reference documents and case documents at or below each scope node", () => {
    const params: unknown[] = ["ws-1"];
    const sql = documentScopeClause("d", ["ap.d01"], params);
    expect(sql).toBe("(d.corpus_class = 'reference' OR d.node_path = ANY($2::text[]) OR d.node_path LIKE ANY($3::text[]))");
    expect(params).toEqual(["ws-1", ["ap.d01"], ["ap.d01.%"]]);
  });

  it("with no scope node admits reference documents only (fail closed)", () => {
    const params: unknown[] = [];
    expect(documentScopeClause("d", [], params)).toBe("(d.corpus_class = 'reference')");
    expect(documentScopeClause("d", undefined, params)).toBe("(d.corpus_class = 'reference')");
    expect(params).toEqual([]);
  });

  it("numbers its parameters after the caller's, so it composes with any query", () => {
    const params: unknown[] = ["a", "b", "c"];
    const sql = documentScopeClause("x", ["ap", "tg.d02"], params);
    expect(sql).toContain("x.node_path = ANY($4::text[])");
    expect(sql).toContain("x.node_path LIKE ANY($5::text[])");
    expect(params.slice(3)).toEqual([["ap", "tg.d02"], ["ap.%", "tg.d02.%"]]);
  });

  it("addresses bare columns with an empty alias", () => {
    expect(documentScopeClause("", ["ap"], [])).toBe(
      "(corpus_class = 'reference' OR node_path = ANY($1::text[]) OR node_path LIKE ANY($2::text[]))",
    );
  });

  it("escapes LIKE metacharacters in node labels (underscore is a legal label character)", () => {
    expect(escapeLike("ap.d_01")).toBe("ap.d\\_01");
    const params: unknown[] = [];
    documentScopeClause("d", ["ap.d_01"], params);
    expect(params[1]).toEqual(["ap.d\\_01.%"]);
  });

  it("drops malformed and duplicate scope nodes (never widens)", () => {
    expect(normalizeScopeNodes(["ap.d01", "ap.d01", "", "ap.%", "ap..d01", "x' OR 1=1 --", 7, null])).toEqual(["ap.d01"]);
    const params: unknown[] = [];
    expect(documentScopeClause("d", ["%", "ap.%"], params)).toBe("(d.corpus_class = 'reference')");
  });

  it("refuses an alias that is not an identifier", () => {
    expect(() => documentScopeClause("d; DROP TABLE document", ["ap"], [])).toThrow(/invalid alias/);
  });

  it("scopes rows that reference a document and knowledge-graph nodes through the same predicate", () => {
    const params: unknown[] = ["ws"];
    const ref = documentRefScopeClause("e.document_id", ["ap.d01"], params);
    expect(ref).toContain("e.document_id IS NULL OR EXISTS (SELECT 1 FROM document sd WHERE sd.document_id = e.document_id AND (sd.corpus_class = 'reference'");
    const node = graphNodeScopeClause("gn.node_id", ["ap.d01"], params);
    expect(node).toContain("NOT EXISTS (SELECT 1 FROM kg_provenance sp WHERE sp.entity_id = gn.node_id");
    expect(node).toContain("sd.node_path LIKE ANY($5::text[])");
    expect(() => documentRefScopeClause("e.document_id)--", ["ap"], [])).toThrow(/invalid column/);
  });
});

describe("isNodeWithinScope / scopeNodesOf", () => {
  it("is the platform rule n === p || n.startsWith(p + '.')", () => {
    expect(isNodeWithinScope("ap.d01.s011", ["ap.d01"])).toBe(true);
    expect(isNodeWithinScope("ap.d01", ["ap.d01"])).toBe(true);
    expect(isNodeWithinScope("ap.d011", ["ap.d01"])).toBe(false);
    expect(isNodeWithinScope("ap", ["ap.d01"])).toBe(false);
    expect(isNodeWithinScope("ap.d02.s021", [])).toBe(false);
  });

  it("reads the verified token's scope.nodes", () => {
    expect(scopeNodesOf({ authUser: { userId: "u", userType: "VIEWER", roles: [], jti: "", unitId: null, scope: { tenant: "ap", nodes: ["ap.d01"] } } })).toEqual(["ap.d01"]);
    expect(scopeNodesOf({ authUser: undefined })).toEqual([]);
  });
});

/*
 * The predicate against real Postgres, on the 038 migration itself (run twice: idempotent). Needs a throwaway server:
 *   bash <policing-apps>/docs/spec/pipeline-adr006-p6/checks/testdb.sh npm --workspace apps/api run test -- document-scope
 */
const PG = process.env.TEST_PG_BASE_URL;
describe.skipIf(!PG)("documentScopeClause on Postgres with migration 038", () => {
  const dbName = `kb_scope_${process.pid}`;
  let admin: Pool;
  let pool: Pool;
  const docs = [
    { id: "a1", cls: "reference", node: null },
    { id: "a2", cls: "reference", node: null },
    { id: "b1", cls: "case", node: "ap.d01.s011" },
    { id: "b2", cls: "case", node: "ap.d01" },
    { id: "b3", cls: "case", node: "ap" },
    { id: "b4", cls: "case", node: "ap.d02.s021" },
    { id: "b5", cls: "case", node: "ap.d011" },
  ];

  beforeAll(async () => {
    admin = new Pool({ connectionString: `${PG}/postgres`, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);
    pool = new Pool({ connectionString: `${PG}/${dbName}`, max: 2 });
    await pool.query("CREATE TABLE document (document_id text PRIMARY KEY, workspace_id text NOT NULL)");
    const migration = fs.readFileSync(path.join(__dirname, "../../migrations/038_split_corpus_scope.sql"), "utf8");
    await pool.query(migration);
    await pool.query(migration); // twice in a row (G-P6-002)
    for (const d of docs) {
      await pool.query("INSERT INTO document (document_id, workspace_id, corpus_class, node_path) VALUES ($1, 'ws', $2, $3)", [d.id, d.cls, d.node]);
    }
  });

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin?.end();
  });

  async function visible(nodes: string[]): Promise<string[]> {
    const params: unknown[] = ["ws"];
    const scope = documentScopeClause("d", nodes, params);
    const r = await pool.query(`SELECT d.document_id FROM document d WHERE d.workspace_id = $1 AND ${scope} ORDER BY 1`, params);
    return r.rows.map((row: { document_id: string }) => row.document_id);
  }

  it("station, district, state and another district see exactly their documents", async () => {
    expect(await visible(["ap.d01.s011"])).toEqual(["a1", "a2", "b1"]);
    expect(await visible(["ap.d01"])).toEqual(["a1", "a2", "b1", "b2"]);
    expect(await visible(["ap"])).toEqual(["a1", "a2", "b1", "b2", "b3", "b4", "b5"]);
    expect(await visible(["ap.d09"])).toEqual(["a1", "a2"]);
    expect(await visible([])).toEqual(["a1", "a2"]);
    expect(await visible(["ap.d01.s011", "ap.d02"])).toEqual(["a1", "a2", "b1", "b4"]);
  });

  it("the migration refuses a case document without a node and a malformed node", async () => {
    await expect(pool.query("INSERT INTO document (document_id, workspace_id, corpus_class) VALUES ('x1', 'ws', 'case')")).rejects.toThrow(/document_case_node_path_check/);
    await expect(pool.query("INSERT INTO document (document_id, workspace_id, corpus_class) VALUES ('x2', 'ws', 'other')")).rejects.toThrow(/document_corpus_class_check/);
    await expect(pool.query("INSERT INTO document (document_id, workspace_id, corpus_class, node_path) VALUES ('x3', 'ws', 'case', 'ap.%')")).rejects.toThrow(/document_node_path_format_check/);
    const r = await pool.query("INSERT INTO document (document_id, workspace_id) VALUES ('x4', 'ws') RETURNING corpus_class, node_path");
    expect(r.rows[0]).toEqual({ corpus_class: "reference", node_path: null });
  });
});
