/**
 * Graph-assisted retrieval — semantic KG node discovery + BFS expansion.
 * Returns empty results until Phase 3 populates the KG tables.
 */

import type { QueryFn, LlmProvider } from "@puda/api-core";
import { logWarn } from "@puda/api-core";
import { documentScopeClause, documentRefScopeClause, graphNodeScopeClause } from "../scope/document-scope";

export interface GraphContextResult {
  nodes: Array<{ node_id: string; name: string; node_type: string; subtype?: string; description: string }>;
  edges: Array<{ source: string; target: string; edge_type: string; source_name: string; target_name: string }>;
  paths: Array<{
    source: string;
    target: string;
    edge_type: string;
    source_name: string;
    target_name: string;
    confidence: number | null;
    review_status: string | null;
    evidence_chunk_id: string | null;
    source_span: Record<string, unknown>;
  }>;
  assertions: Array<{
    assertion_id: string;
    assertion_type: string;
    predicate: string;
    object_value: string | null;
    confidence: number;
    review_status: string | null;
    source_chunk_id: string | null;
    source_span: Record<string, unknown>;
  }>;
  contextText: string;
  /** Chunk IDs associated with discovered graph nodes (for reranker boost) */
  chunkIds: Set<string>;
  /** Node IDs discovered during graph context lookup (FR-013/AC-05) */
  nodeIds: string[];
}

const GRAPH_CONTEXT_TIMEOUT_MS = 3000;

export async function graphContextLookup(
  deps: { queryFn: QueryFn; llmProvider: LlmProvider },
  workspaceId: string,
  query: string,
  entities: Array<{ name: string; type: string }>,
  hops: number,
  /** The token's scope.nodes (D-P6-7); default none = reference documents only. */
  scopeNodes: readonly string[] = [],
): Promise<{ result: GraphContextResult; latencyMs: number }> {
  const start = Date.now();

  // Check if graph tables have data
  let hasGraph = false;
  try {
    const countResult = await deps.queryFn(
      "SELECT count(*) FROM graph_node WHERE workspace_id = $1 LIMIT 1",
      [workspaceId]
    );
    hasGraph = parseInt(countResult.rows[0].count, 10) > 0;
  } catch (err) {
    logWarn("Graph node table check failed", { workspaceId, error: err instanceof Error ? err.message : String(err) });
  }

  if (!hasGraph) {
    return {
      result: { nodes: [], edges: [], paths: [], assertions: [], contextText: "", chunkIds: new Set(), nodeIds: [] },
      latencyMs: Date.now() - start,
    };
  }

  // 1. Semantic node discovery via pgvector
  const queryEmbedding = await deps.llmProvider.llmEmbed({ input: query });
  const discoveredNodes: Array<{ node_id: string; name: string; node_type: string; subtype?: string; description: string }> = [];

  if (queryEmbedding?.embeddings.length) {
    const vecStr = "[" + queryEmbedding.embeddings[0].join(",") + "]";
    const semParams: unknown[] = [vecStr, workspaceId];
    const semScope = graphNodeScopeClause("gn.node_id", scopeNodes, semParams);
    const semanticNodes = await deps.queryFn(
      `SELECT gn.node_id, gn.name, gn.node_type, gn.subtype, gn.description,
              1 - (gn.description_embedding <=> $1::vector) as similarity
       FROM graph_node gn
       WHERE gn.workspace_id = $2 AND gn.description_embedding IS NOT NULL
         AND ${semScope}
       ORDER BY gn.description_embedding <=> $1::vector
       LIMIT 10`,
      semParams
    );
    for (const n of semanticNodes.rows) {
      if (n.similarity > 0.3) {
        discoveredNodes.push(n);
      }
    }
  }

  // 2. Entity name matching via trigram (batched to avoid N+1)
  if (entities.length > 0) {
    const entityNames = entities.map((e) => e.name.toLowerCase());
    const nameParams: unknown[] = [workspaceId, entityNames];
    const nameScope = graphNodeScopeClause("gn.node_id", scopeNodes, nameParams);
    const nameMatches = await deps.queryFn(
      `SELECT DISTINCT ON (gn.node_id) gn.node_id, gn.name, gn.node_type, gn.subtype, gn.description
       FROM graph_node gn, unnest($2::text[]) AS entity_name
       WHERE gn.workspace_id = $1 AND similarity(gn.normalized_name, entity_name) > 0.3
         AND ${nameScope}
       ORDER BY gn.node_id, similarity(gn.normalized_name, entity_name) DESC
       LIMIT 25`,
      nameParams
    );
    for (const n of nameMatches.rows) {
      if (!discoveredNodes.find((d) => d.node_id === n.node_id)) {
        discoveredNodes.push(n);
      }
    }
  }

  if (discoveredNodes.length === 0) {
    return {
      result: { nodes: [], edges: [], paths: [], assertions: [], contextText: "", chunkIds: new Set(), nodeIds: [] },
      latencyMs: Date.now() - start,
    };
  }

  // 3. BFS graph expansion
  const nodeIds = new Set(discoveredNodes.map((n) => n.node_id));
  const allEdges: Array<{ source: string; target: string; edge_type: string; source_name: string; target_name: string }> = [];
  const allPaths: GraphContextResult["paths"] = [];

  for (let hop = 0; hop < hops; hop++) {
    const currentIds = Array.from(nodeIds);
    // FR-012: Filter edges with confidence < 0.55, only from ACTIVE documents in the caller's scope (D-P6-7)
    const edgeParams: unknown[] = [workspaceId, currentIds];
    const edgeScope = documentScopeClause("d", scopeNodes, edgeParams);
    const edgeResult = await deps.queryFn(
      `SELECT e.source_node_id as source, e.target_node_id as target, e.edge_type,
              n1.name as source_name, n2.name as target_name,
              e.confidence, e.review_status, e.evidence_chunk_id, e.source_span
       FROM graph_edge e
       JOIN graph_node n1 ON n1.node_id = e.source_node_id
       JOIN graph_node n2 ON n2.node_id = e.target_node_id
       LEFT JOIN document d ON d.document_id = e.document_id
       WHERE e.workspace_id = $1
         AND (e.source_node_id = ANY($2) OR e.target_node_id = ANY($2))
         AND e.weight >= 0.55
         AND (d.document_id IS NULL OR (d.status = 'ACTIVE' AND ${edgeScope}))
       LIMIT 50`,
      edgeParams
    );

    for (const edge of edgeResult.rows) {
      allEdges.push({
        source: edge.source,
        target: edge.target,
        edge_type: edge.edge_type,
        source_name: edge.source_name,
        target_name: edge.target_name,
      });
      allPaths.push({
        source: edge.source,
        target: edge.target,
        edge_type: edge.edge_type,
        source_name: edge.source_name,
        target_name: edge.target_name,
        confidence: edge.confidence ?? null,
        review_status: edge.review_status ?? null,
        evidence_chunk_id: edge.evidence_chunk_id ?? null,
        source_span: edge.source_span || {},
      });
      nodeIds.add(edge.source);
      nodeIds.add(edge.target);
    }
  }

  // 4. Collect chunk IDs from graph edges for reranker boost
  const chunkIds = new Set<string>();
  if (nodeIds.size > 0) {
    try {
      const allNodeIds = Array.from(nodeIds);
      const chunkParams: unknown[] = [workspaceId, allNodeIds];
      const chunkScope = documentRefScopeClause("ge.document_id", scopeNodes, chunkParams);
      const chunkResult = await deps.queryFn(
        `SELECT DISTINCT ge.evidence_chunk_id
         FROM graph_edge ge
         WHERE ge.workspace_id = $1
           AND (ge.source_node_id = ANY($2) OR ge.target_node_id = ANY($2))
           AND ge.evidence_chunk_id IS NOT NULL
           AND ${chunkScope}
         LIMIT 100`,
        chunkParams
      );
      for (const row of chunkResult.rows) {
        chunkIds.add(row.evidence_chunk_id);
      }
    } catch (err) {
      logWarn("Graph chunk ID collection failed", { workspaceId, error: err instanceof Error ? err.message : String(err) });
    }
  }

  let assertions: GraphContextResult["assertions"] = [];
  if (nodeIds.size > 0) {
    try {
      const assertionParams: unknown[] = [workspaceId, Array.from(nodeIds)];
      const assertionScope = documentRefScopeClause("ka.document_id", scopeNodes, assertionParams);
      const assertionResult = await deps.queryFn(
        `SELECT ka.assertion_id, ka.assertion_type, ka.predicate, ka.object_value, ka.confidence,
                ka.review_status, ka.source_chunk_id, ka.source_span
         FROM kg_assertion ka
         WHERE ka.workspace_id = $1
           AND (
             ka.subject_node_id = ANY($2)
             OR ka.object_node_id = ANY($2)
           )
           AND ka.status = 'ACTIVE'
           AND ${assertionScope}
         ORDER BY ka.confidence DESC
         LIMIT 25`,
        assertionParams
      );
      assertions = assertionResult.rows.map((row) => ({
        assertion_id: row.assertion_id,
        assertion_type: row.assertion_type,
        predicate: row.predicate,
        object_value: row.object_value ?? null,
        confidence: Number(row.confidence ?? 0),
        review_status: row.review_status ?? null,
        source_chunk_id: row.source_chunk_id ?? null,
        source_span: row.source_span || {},
      }));
      for (const assertion of assertions) {
        if (assertion.source_chunk_id) chunkIds.add(assertion.source_chunk_id);
      }
    } catch (err) {
      logWarn("Graph assertion collection failed", { workspaceId, error: err instanceof Error ? err.message : String(err) });
    }
  }

  // 5. Format as context text
  const contextParts: string[] = [];
  for (const node of discoveredNodes) {
    const typeLabel = node.subtype ? `${node.node_type}/${node.subtype}` : node.node_type;
    contextParts.push(`[${typeLabel}] ${node.name}: ${node.description || "No description"}`);
  }
  for (const edge of allEdges) {
    contextParts.push(`Relationship: ${edge.source_name} --[${edge.edge_type}]--> ${edge.target_name}`);
  }
  for (const assertion of assertions) {
    contextParts.push(`Assertion: [${assertion.assertion_type}] ${assertion.predicate}: ${assertion.object_value || "No value"} (review: ${assertion.review_status || "unknown"})`);
  }

  return {
    result: {
      nodes: discoveredNodes,
      edges: allEdges,
      paths: allPaths,
      assertions,
      contextText: contextParts.join("\n"),
      chunkIds,
      nodeIds: Array.from(nodeIds),
    },
    latencyMs: Date.now() - start,
  };
}
