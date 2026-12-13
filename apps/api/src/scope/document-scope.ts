/**
 * Split-corpus scope (ADR-006 D-P6-7, OD-2) — the ONE SQL helper every document and chunk query goes through.
 *
 *   reference documents (corpus_class = 'reference', no node) are visible to every officer;
 *   case documents (corpus_class = 'case') are visible only when their node_path equals a token scope node or descends
 *   from one (n === p || n.startsWith(p + ".")), the rule the platform read side applies.
 *
 * The predicate is a SQL pre-filter: callers put it in the WHERE clause of the query that selects documents or chunks
 * (including the pgvector search), so out-of-scope rows never reach ranking, context or answers. Nothing filters
 * results after the fact.
 */
import type { FastifyRequest } from "fastify";

/** A hierarchy node: dot-separated labels of letters, digits and underscore (mirrors the 037 CHECK). */
const NODE_RE = /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/;
const ALIAS_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function isValidNodePath(node: unknown): node is string {
  return typeof node === "string" && node.length > 0 && node.length <= 255 && NODE_RE.test(node);
}

/** Valid, de-duplicated scope nodes; anything malformed is dropped (fail closed: fewer case documents, never more). */
export function normalizeScopeNodes(scopeNodes: readonly unknown[] | null | undefined): string[] {
  if (!Array.isArray(scopeNodes)) return [];
  return [...new Set(scopeNodes.filter(isValidNodePath))];
}

/** Escapes LIKE metacharacters (the default escape character is backslash). `_` is legal in a node label. */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * The SQL predicate restricting the document alias `alias` to the caller's scope. Appends its bind values to `params`
 * and references them by position, so it composes with any query that numbers parameters from `params`.
 *
 *   documentScopeClause("d", ["ap.d01"], params)
 *   -> (d.corpus_class = 'reference' OR d.node_path = ANY($n::text[]) OR d.node_path LIKE ANY($m::text[]))
 *      with $n = ["ap.d01"], $m = ["ap.d01.%"]
 *
 * An empty alias addresses the bare columns (a single-table `FROM document`). With no valid scope node the predicate
 * admits reference documents only.
 */
export function documentScopeClause(alias: string, scopeNodes: readonly unknown[] | null | undefined, params: unknown[]): string {
  if (alias !== "" && !ALIAS_RE.test(alias)) throw new Error(`documentScopeClause: invalid alias ${JSON.stringify(alias)}`);
  const col = (name: string) => (alias ? `${alias}.${name}` : name);
  const nodes = normalizeScopeNodes(scopeNodes);
  if (nodes.length === 0) return `(${col("corpus_class")} = 'reference')`;
  params.push(nodes);
  const exact = params.length;
  params.push(nodes.map((n) => `${escapeLike(n)}.%`));
  const below = params.length;
  return (
    `(${col("corpus_class")} = 'reference'` +
    ` OR ${col("node_path")} = ANY($${exact}::text[])` +
    ` OR ${col("node_path")} LIKE ANY($${below}::text[]))`
  );
}

const COLUMN_RE = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/;
function checkColumn(column: string): string {
  if (!COLUMN_RE.test(column)) throw new Error(`document scope: invalid column ${JSON.stringify(column)}`);
  return column;
}

/**
 * Rows that point at a document through a nullable document_id (graph_edge, kg_assertion, kg_provenance, citations):
 * visible when they name no document or their document passes documentScopeClause.
 */
export function documentRefScopeClause(documentIdColumn: string, scopeNodes: readonly unknown[] | null | undefined, params: unknown[]): string {
  const col = checkColumn(documentIdColumn);
  return `(${col} IS NULL OR EXISTS (SELECT 1 FROM document sd WHERE sd.document_id = ${col} AND ${documentScopeClause("sd", scopeNodes, params)}))`;
}

/**
 * Knowledge-graph nodes are shared across documents. A node is visible when no document-backed provenance exists for it
 * (legacy rows) or at least one of its provenance documents passes documentScopeClause; a node known only from
 * out-of-scope case documents stays hidden.
 */
export function graphNodeScopeClause(nodeIdColumn: string, scopeNodes: readonly unknown[] | null | undefined, params: unknown[]): string {
  const col = checkColumn(nodeIdColumn);
  return (
    `(NOT EXISTS (SELECT 1 FROM kg_provenance sp WHERE sp.entity_id = ${col} AND sp.entity_type = 'NODE' AND sp.document_id IS NOT NULL)` +
    ` OR EXISTS (SELECT 1 FROM kg_provenance sp JOIN document sd ON sd.document_id = sp.document_id` +
    ` WHERE sp.entity_id = ${col} AND sp.entity_type = 'NODE' AND ${documentScopeClause("sd", scopeNodes, params)}))`
  );
}

/** The same rule in code, for checks that are not queries (e.g. may this caller file a case document at `node`?). */
export function isNodeWithinScope(node: string, scopeNodes: readonly unknown[] | null | undefined): boolean {
  return normalizeScopeNodes(scopeNodes).some((p) => node === p || node.startsWith(`${p}.`));
}

/** The verified token's scope nodes (empty when the request carries none: reference documents only). */
export function scopeNodesOf(request: Pick<FastifyRequest, "authUser">): string[] {
  return normalizeScopeNodes(request.authUser?.scope?.nodes);
}
