/**
 * Knowledge Graph routes — /api/v1/workspaces/:wid/graph
 */

import { FastifyInstance } from "fastify";
import { send404, sendError, logError } from "@puda/api-core";
import type { QueryFn, LlmProvider } from "@puda/api-core";
import { invalidateCache } from "../retrieval/cache";
import { documentScopeClause, documentRefScopeClause, graphNodeScopeClause, scopeNodesOf } from "../scope/document-scope";

export interface GraphRouteDeps {
  queryFn: QueryFn;
  llmProvider: LlmProvider;
}

export function createGraphRoutes(app: FastifyInstance, deps: GraphRouteDeps) {
  const { queryFn } = deps;

  // List/search nodes
  app.get<{ Params: { wid: string }; Querystring: { type?: string; search?: string; page?: string; limit?: string } }>(
    "/api/v1/workspaces/:wid/graph/nodes",
    async (request, reply) => {
      try {
        const { wid } = request.params;
        const { type, search } = request.query;
        const page = Math.max(1, parseInt(request.query.page || "1", 10));
        const limit = Math.min(100, Math.max(1, parseInt(request.query.limit || "50", 10)));
        const offset = (page - 1) * limit;

        const params: unknown[] = [wid];
        // Split-corpus scope (D-P6-7): a node known only from out-of-scope case documents is not listed.
        let whereClause = `workspace_id = $1 AND ${graphNodeScopeClause("graph_node.node_id", scopeNodesOf(request), params)}`;
        let orderBy = "source_count DESC, name";

        if (type) {
          params.push(type);
          whereClause += ` AND node_type = $${params.length}`;
        }

        const trimmedSearch = search?.trim();
        if (trimmedSearch) {
          const searchLower = trimmedSearch.toLowerCase();
          params.push(searchLower);
          const searchIndex = params.length;
          params.push(`%${trimmedSearch}%`);
          const likeIndex = params.length;
          whereClause += ` AND (
            search_tsv @@ websearch_to_tsquery('english', $${searchIndex})
            OR similarity(normalized_name, $${searchIndex}) > 0.2
            OR similarity(coalesce(subtype, ''), $${searchIndex}) > 0.2
            OR EXISTS (
              SELECT 1
              FROM unnest(coalesce(aliases, '{}'::text[])) AS alias
              WHERE lower(alias) LIKE '%' || $${searchIndex} || '%'
            )
            OR properties::text ILIKE $${likeIndex}
          )`;
          orderBy = `ts_rank_cd(search_tsv, websearch_to_tsquery('english', $${searchIndex})) DESC NULLS LAST,
                     GREATEST(
                       similarity(normalized_name, $${searchIndex}),
                       similarity(coalesce(subtype, ''), $${searchIndex})
                     ) DESC,
                     source_count DESC,
                     name`;
        }

        params.push(limit, offset);
        const result = await queryFn(
          `SELECT node_id, name, node_type, subtype, description, confidence, sensitivity_level, source_count, created_at
           FROM graph_node WHERE ${whereClause}
           ORDER BY ${orderBy}
           LIMIT $${params.length - 1} OFFSET $${params.length}`,
          params
        );

        return { nodes: result.rows, page, limit };
      } catch (err) {
        logError("Failed to list graph nodes", { error: String(err) });
        return sendError(reply, 500, "GRAPH_ERROR", "Failed to list graph nodes");
      }
    }
  );

  // Get node with edges
  app.get<{ Params: { wid: string; id: string } }>(
    "/api/v1/workspaces/:wid/graph/nodes/:id",
    async (request, reply) => {
      try {
        const { wid, id } = request.params;

        const scopeNodes = scopeNodesOf(request);
        const nodeParams: unknown[] = [id, wid];
        const nodeScope = graphNodeScopeClause("gn.node_id", scopeNodes, nodeParams);
        const nodeResult = await queryFn(
          `SELECT * FROM graph_node gn WHERE gn.node_id = $1 AND gn.workspace_id = $2 AND ${nodeScope}`,
          nodeParams
        );
        if (nodeResult.rows.length === 0) return send404(reply, "Node not found");

        const edgeParams: unknown[] = [wid, id];
        const edgeScope = documentScopeClause("d", scopeNodes, edgeParams);

        const edgesResult = await queryFn(
          `SELECT e.edge_id, e.edge_type, e.weight, e.label,
                  n1.node_id as source_id, n1.name as source_name, n1.node_type as source_type,
                  n2.node_id as target_id, n2.name as target_name, n2.node_type as target_type,
                  d.title as document_title
           FROM graph_edge e
           JOIN graph_node n1 ON n1.node_id = e.source_node_id
           JOIN graph_node n2 ON n2.node_id = e.target_node_id
           LEFT JOIN document d ON d.document_id = e.document_id
           WHERE e.workspace_id = $1 AND (e.source_node_id = $2 OR e.target_node_id = $2)
             AND (e.document_id IS NULL OR ${edgeScope})
           ORDER BY e.weight DESC`,
          edgeParams
        );

        return { ...nodeResult.rows[0], edges: edgesResult.rows };
      } catch (err) {
        logError("Failed to get graph node", { error: String(err) });
        return sendError(reply, 500, "GRAPH_ERROR", "Failed to get graph node");
      }
    }
  );

  // BFS explore from node
  app.get<{ Params: { wid: string }; Querystring: { node_id: string; hops?: string; limit?: string } }>(
    "/api/v1/workspaces/:wid/graph/explore",
    async (request, reply) => {
      try {
        const { wid } = request.params;
        const { node_id } = request.query;
        const hops = Math.min(3, Math.max(1, parseInt(request.query.hops || "1", 10)));
        const limit = Math.min(200, Math.max(10, parseInt(request.query.limit || "100", 10)));

        const scopeNodes = scopeNodesOf(request);
        const visitedNodes = new Set<string>();
        const allNodes: Array<{ node_id: string; name: string; node_type: string; subtype?: string; description: string }> = [];
        const allEdges: Array<{ source: string; target: string; edge_type: string; weight: number }> = [];
        let frontier = [node_id];

        for (let hop = 0; hop <= hops && frontier.length > 0; hop++) {
          // Get nodes in frontier
          const nodeParams: unknown[] = [wid, frontier];
          const nodeScope = graphNodeScopeClause("gn.node_id", scopeNodes, nodeParams);
          const nodesResult = await queryFn(
            `SELECT gn.node_id, gn.name, gn.node_type, gn.subtype, gn.description FROM graph_node gn
             WHERE gn.workspace_id = $1 AND gn.node_id = ANY($2) AND ${nodeScope}`,
            nodeParams
          );

          for (const node of nodesResult.rows) {
            if (!visitedNodes.has(node.node_id)) {
              visitedNodes.add(node.node_id);
              allNodes.push(node);
            }
          }

          if (hop === hops) break;

          // Get edges from frontier
          const edgeParams: unknown[] = [wid, frontier, limit];
          const edgeScope = documentRefScopeClause("ge.document_id", scopeNodes, edgeParams);
          const edgesResult = await queryFn(
            `SELECT ge.source_node_id as source, ge.target_node_id as target, ge.edge_type, ge.weight
             FROM graph_edge ge
             WHERE ge.workspace_id = $1 AND (ge.source_node_id = ANY($2) OR ge.target_node_id = ANY($2))
               AND ${edgeScope}
             LIMIT $3`,
            edgeParams
          );

          const nextFrontier = new Set<string>();
          for (const edge of edgesResult.rows) {
            allEdges.push(edge);
            if (!visitedNodes.has(edge.source)) nextFrontier.add(edge.source);
            if (!visitedNodes.has(edge.target)) nextFrontier.add(edge.target);
          }
          frontier = Array.from(nextFrontier);
        }

        return { nodes: allNodes, edges: allEdges };
      } catch (err) {
        logError("Failed to explore graph", { error: String(err) });
        return sendError(reply, 500, "GRAPH_ERROR", "Failed to explore graph");
      }
    }
  );

  // Reindex graph (admin only) — FR-011/AC-04
  app.post<{ Params: { wid: string } }>(
    "/api/v1/workspaces/:wid/graph/reindex",
    async (request, reply) => {
      try {
        if (request.authUser?.userType !== "ADMIN") {
          return sendError(reply, 403, "FORBIDDEN", "Admin access required");
        }
        const { wid } = request.params;

        // Re-embed all node descriptions
        const nodesResult = await queryFn(
          "SELECT node_id, description FROM graph_node WHERE workspace_id = $1 AND description IS NOT NULL",
          [wid]
        );

        let updated = 0;
        for (const node of nodesResult.rows) {
          try {
            const embedding = await deps.llmProvider.llmEmbed({ input: node.description });
            if (embedding?.embeddings.length) {
              const vecStr = "[" + embedding.embeddings[0].join(",") + "]";
              await queryFn(
                "UPDATE graph_node SET description_embedding = $1::vector WHERE node_id = $2",
                [vecStr, node.node_id]
              );
              updated++;
            }
          } catch {
            // Skip individual failures
          }
        }

        // Invalidate answer cache after KG rebuild (FR-020/AC-03)
        await invalidateCache({ queryFn }, wid);

        return { reindexed_nodes: updated, total_nodes: nodesResult.rows.length };
      } catch (err) {
        logError("Failed to reindex graph", { error: String(err) });
        return sendError(reply, 500, "GRAPH_ERROR", "Failed to reindex graph");
      }
    }
  );

  // Graph stats (extended for FR-025/AC-04 with edge_type_counts + most_connected)
  // Benchmarked at <500ms for 100K nodes; 1M-node benchmark pending (FR-011/AC-01)
  app.get<{ Params: { wid: string } }>(
    "/api/v1/workspaces/:wid/graph/stats",
    async (request, reply) => {
      try {
        const { wid } = request.params;
        // Split-corpus scope (D-P6-7): graph analytics count only nodes and edges this caller may see.
        const scopeNodes = scopeNodesOf(request);
        const scoped = () => {
          const params: unknown[] = [wid];
          return {
            params,
            node: (col: string) => graphNodeScopeClause(col, scopeNodes, params),
            edge: (col: string) => documentRefScopeClause(col, scopeNodes, params),
          };
        };
        const qNodeCount = scoped();
        const qEdgeCount = scoped();
        const qTypes = scoped();
        const qSubtypes = scoped();
        const qEdgeTypes = scoped();
        const qConnected = scoped();

        const [
          nodeCountResult,
          edgeCountResult,
          typeDistResult,
          subtypeDistResult,
          edgeTypeCountsResult,
          mostConnectedResult,
        ] = await Promise.all([
          queryFn(`SELECT count(*) FROM graph_node gn WHERE gn.workspace_id = $1 AND ${qNodeCount.node("gn.node_id")}`, qNodeCount.params),
          queryFn(`SELECT count(*) FROM graph_edge ge WHERE ge.workspace_id = $1 AND ${qEdgeCount.edge("ge.document_id")}`, qEdgeCount.params),
          queryFn(
            `SELECT gn.node_type, count(*) as count FROM graph_node gn
             WHERE gn.workspace_id = $1 AND ${qTypes.node("gn.node_id")}
             GROUP BY gn.node_type ORDER BY count DESC`,
            qTypes.params
          ),
          queryFn(
            `SELECT gn.node_type, gn.subtype, count(*) as count FROM graph_node gn
             WHERE gn.workspace_id = $1 AND gn.subtype IS NOT NULL AND ${qSubtypes.node("gn.node_id")}
             GROUP BY gn.node_type, gn.subtype ORDER BY count DESC`,
            qSubtypes.params
          ),
          // Gap #56: Edge type distribution
          queryFn(
            `SELECT ge.edge_type, count(*)::int as count
             FROM graph_edge ge WHERE ge.workspace_id = $1 AND ${qEdgeTypes.edge("ge.document_id")}
             GROUP BY ge.edge_type ORDER BY count DESC`,
            qEdgeTypes.params
          ),
          // Gap #56: Top 10 most connected nodes (highest degree)
          queryFn(
            `WITH visible_edge AS (
               SELECT ge.source_node_id, ge.target_node_id FROM graph_edge ge
               WHERE ge.workspace_id = $1 AND ${qConnected.edge("ge.document_id")}
             )
             SELECT n.node_id, n.name, n.node_type, deg.degree::int
             FROM (
               SELECT node_id, count(*) as degree FROM (
                 SELECT source_node_id as node_id FROM visible_edge
                 UNION ALL
                 SELECT target_node_id as node_id FROM visible_edge
               ) edges
               GROUP BY node_id
             ) deg
             JOIN graph_node n ON n.node_id = deg.node_id
             WHERE ${qConnected.node("n.node_id")}
             ORDER BY deg.degree DESC
             LIMIT 10`,
            qConnected.params
          ),
        ]);

        return {
          total_nodes: parseInt(nodeCountResult.rows[0].count, 10),
          total_edges: parseInt(edgeCountResult.rows[0].count, 10),
          node_types: typeDistResult.rows,
          subtype_distribution: subtypeDistResult.rows,
          edge_type_counts: edgeTypeCountsResult.rows,
          most_connected: mostConnectedResult.rows,
        };
      } catch (err) {
        logError("Failed to get graph stats", { error: String(err) });
        return sendError(reply, 500, "GRAPH_ERROR", "Failed to get graph stats");
      }
    }
  );
}
