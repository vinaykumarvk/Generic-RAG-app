/**
 * Document management routes — /api/v1/workspaces/:wid/documents
 */

import { FastifyInstance } from "fastify";
import { send400, send403, send404 } from "@puda/api-core";
import type { QueryFn, GetClientFn, LlmProvider } from "@puda/api-core";
import type { StorageProvider } from "../storage";
import { sanitizeFilename } from "../util/sanitize-filename";
import { invalidateCache, invalidateCacheForDocument } from "../retrieval/cache";
import { documentScopeClause, isNodeWithinScope, isValidNodePath, scopeNodesOf } from "../scope/document-scope";
import { withJobTrace } from "../telemetry/job-trace";
import crypto from "node:crypto";
import path from "node:path";

const AWS_IMPORT_MAX_FILE_BYTES = Number(process.env.AWS_IMPORT_MAX_FILE_BYTES || 100 * 1024 * 1024);
const AWS_JUDGMENT_REPOSITORIES = {
  supreme_court: {
    bucket: "indian-supreme-court-judgments",
    label: "Indian Supreme Court Judgments",
  },
  high_court: {
    bucket: "indian-high-court-judgments",
    label: "Indian High Court Judgments",
  },
} as const;

type AwsJudgmentRepository = keyof typeof AWS_JUDGMENT_REPOSITORIES;
type AwsImportOptionKind = "years" | "courts" | "benches" | "files";

interface S3ListResult {
  commonPrefixes: string[];
  contents: Array<{ key: string; size: number; lastModified: string | null }>;
  isTruncated: boolean;
}

export interface DocumentRouteDeps {
  queryFn: QueryFn;
  getClient: GetClientFn;
  llmProvider: LlmProvider;
  storageProvider: StorageProvider;
}

interface ExistingDocumentRow {
  document_id: string;
  status: string;
  title?: string | null;
  file_name?: string | null;
  mime_type?: string | null;
  file_size_bytes?: number | null;
  file_path?: string | null;
  sha256?: string | null;
  category?: string | null;
  subcategory?: string | null;
  source_path?: string | null;
  metadata?: Record<string, unknown> | string | null;
  custom_tags?: string[] | null;
  gcs_uri?: string | null;
  uploaded_by?: string | null;
  sensitivity_level?: string | null;
  case_reference?: string | null;
  fir_number?: string | null;
  station_code?: string | null;
  org_unit_id?: string | null;
  language?: string | null;
}

function asJsonString(value: unknown): string {
  if (typeof value === "string") return value;
  return JSON.stringify(value ?? {});
}

function getRequestUserId(authUser: { userId?: string; user_id?: string } | undefined): string | undefined {
  if (typeof authUser?.userId === "string") return authUser.userId;
  if (typeof authUser?.user_id === "string") return authUser.user_id;
  return undefined;
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function encodeS3Key(key: string): string {
  return key.split("/").map((part) => encodeURIComponent(part)).join("/");
}

function normalizeAwsKey(repository: AwsJudgmentRepository, rawKey: string): string {
  const repo = AWS_JUDGMENT_REPOSITORIES[repository];
  let key = rawKey.trim();
  key = key.replace(/^https:\/\/[^/]+\.s3(?:[.-][^/]+)?\.amazonaws\.com\//, "");
  key = key.replace(/^s3:\/\/[^/]+\//, "");
  key = key.replace(new RegExp(`^${repo.bucket}/`), "");
  key = key.replace(/^\/+/, "");

  if (!key || key.includes("..") || key.includes("?") || key.includes("#")) {
    throw new Error("Invalid S3 object key");
  }
  if (!key.startsWith("data/")) {
    throw new Error("Only AWS Open Data judgment objects under data/ are supported");
  }
  if (!key.toLowerCase().endsWith(".pdf")) {
    throw new Error("Only individual PDF judgment files can be imported. Tar and metadata files are not processed by this pipeline.");
  }
  return key;
}

function parseAwsKeyMetadata(key: string): Record<string, string | number> {
  const metadata: Record<string, string | number> = {};
  const yearMatch = key.match(/(?:^|\/)year=(\d{4})(?:\/|$)/);
  const courtMatch = key.match(/(?:^|\/)court=([^/]+)(?:\/|$)/);
  if (yearMatch) metadata.year = Number(yearMatch[1]);
  if (courtMatch) metadata.court_code = decodeURIComponent(courtMatch[1]);
  return metadata;
}

function parseJsonObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function resolveDocumentMimeType(fileName: string, contentType: string | null): string {
  if (contentType?.split(";")[0]?.trim() === "application/pdf") return "application/pdf";
  if (fileName.toLowerCase().endsWith(".pdf")) return "application/pdf";
  return contentType?.split(";")[0]?.trim() || "application/octet-stream";
}

function decodeXml(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'");
}

function readXmlTag(block: string, tag: string): string | null {
  const match = block.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return match ? decodeXml(match[1]) : null;
}

function readXmlBlocks(xml: string, tag: string): string[] {
  const blocks: string[] = [];
  const regex = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g");
  let match: RegExpExecArray | null;
  while ((match = regex.exec(xml)) !== null) {
    blocks.push(match[1]);
  }
  return blocks;
}

function parseS3ListXml(xml: string): S3ListResult {
  const commonPrefixes = readXmlBlocks(xml, "CommonPrefixes")
    .map((block) => readXmlTag(block, "Prefix"))
    .filter((prefix): prefix is string => Boolean(prefix));

  const contents = readXmlBlocks(xml, "Contents")
    .map((block) => ({
      key: readXmlTag(block, "Key") || "",
      size: Number(readXmlTag(block, "Size") || "0"),
      lastModified: readXmlTag(block, "LastModified"),
    }))
    .filter((item) => item.key);

  return {
    commonPrefixes,
    contents,
    isTruncated: readXmlTag(xml, "IsTruncated") === "true",
  };
}

async function fetchS3List(
  repository: AwsJudgmentRepository,
  prefix: string,
  maxKeys: number,
  delimiter = "/",
): Promise<S3ListResult> {
  const repo = AWS_JUDGMENT_REPOSITORIES[repository];
  const url = new URL(`https://${repo.bucket}.s3.amazonaws.com/`);
  url.searchParams.set("list-type", "2");
  url.searchParams.set("prefix", prefix);
  url.searchParams.set("max-keys", String(maxKeys));
  if (delimiter) url.searchParams.set("delimiter", delimiter);

  const response = await fetch(url.toString(), { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    throw new Error(`AWS listing failed (${response.status})`);
  }
  return parseS3ListXml(await response.text());
}

function stripPrefixSegment(fullPrefix: string, basePrefix: string, marker: string): string {
  return fullPrefix
    .slice(basePrefix.length)
    .replace(/\/$/, "")
    .replace(new RegExp(`^${marker}=`), "");
}

function validateAwsOptionQuery(kind: AwsImportOptionKind, query: Record<string, string | undefined>) {
  if ((kind === "courts" || kind === "benches" || kind === "files") && !/^\d{4}$/.test(query.year || "")) {
    throw new Error("year is required");
  }
  if ((kind === "benches" || kind === "files") && !/^[A-Za-z0-9_-]+$/.test(query.court || "")) {
    throw new Error("court is required");
  }
  if (kind === "files" && !/^[A-Za-z0-9_.-]+$/.test(query.bench || "")) {
    throw new Error("bench is required");
  }
}

function getAwsBrowsePrefix(kind: AwsImportOptionKind, query: Record<string, string | undefined>): string {
  if (kind === "years") return "data/pdf/";
  if (kind === "courts") return `data/pdf/year=${query.year}/`;
  if (kind === "benches") return `data/pdf/year=${query.year}/court=${query.court}/`;
  const filePrefix = (query.file_prefix || "").replace(/[/?#]/g, "");
  return `data/pdf/year=${query.year}/court=${query.court}/bench=${query.bench}/${filePrefix}`;
}

async function clearRetryDerivedState(
  client: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
  documentId: string
) {
  await client.query("DELETE FROM citation WHERE document_id = $1", [documentId]);
  await client.query("DELETE FROM chunk WHERE document_id = $1", [documentId]);
  await client.query("DELETE FROM extraction_result WHERE document_id = $1", [documentId]);
}

/**
 * Where a new or re-filed document sits in the split corpus (D-P6-7, OD-2): reference (no node, visible to every
 * officer) or case (a hierarchy node the caller's own scope covers, so nobody files a case document they could not see).
 */
export function resolveCorpusPlacement(
  corpusClass: string | undefined,
  nodePath: string | undefined,
  scopeNodes: readonly string[],
): { ok: true; corpus_class: "reference" | "case"; node_path: string | null } | { ok: false; status: 400 | 403; error: string } {
  const cls = (corpusClass || (nodePath ? "case" : "reference")).trim();
  if (cls === "reference") {
    if (nodePath) return { ok: false, status: 400, error: "A reference document has no node_path" };
    return { ok: true, corpus_class: "reference", node_path: null };
  }
  if (cls !== "case") return { ok: false, status: 400, error: "corpus_class must be reference or case" };
  if (!isValidNodePath(nodePath)) return { ok: false, status: 400, error: "A case document requires a valid node_path" };
  if (!isNodeWithinScope(nodePath, scopeNodes)) return { ok: false, status: 403, error: "node_path is outside your scope" };
  return { ok: true, corpus_class: "case", node_path: nodePath };
}

export function createDocumentRoutes(app: FastifyInstance, deps: DocumentRouteDeps) {
  const { queryFn, storageProvider, getClient } = deps;

  /** The document exists in the workspace AND is within the caller's split-corpus scope (else it is a 404). */
  async function documentExists(wid: string, id: string, scopeNodes: readonly string[]): Promise<boolean> {
    const params: unknown[] = [id, wid];
    const scope = documentScopeClause("", scopeNodes, params);
    const result = await queryFn(
      `SELECT document_id FROM document WHERE document_id = $1 AND workspace_id = $2 AND status != 'DELETED' AND ${scope}`,
      params
    );
    return result.rows.length > 0;
  }

  // List documents
  app.get<{ Params: { wid: string }; Querystring: { status?: string; page?: string; limit?: string; show_parts?: string; parent_id?: string } }>(
    "/api/v1/workspaces/:wid/documents",
    async (request) => {
      const { wid } = request.params;
      const status = request.query.status;
      const showParts = request.query.show_parts === "true";
      const parentId = request.query.parent_id;
      const page = Math.max(1, parseInt(request.query.page || "1", 10));
      const limit = Math.min(100, Math.max(1, parseInt(request.query.limit || "20", 10)));
      const offset = (page - 1) * limit;

      const params: unknown[] = [wid];
      // Split-corpus scope inside the WHERE clause (D-P6-7): totals and pages only ever count visible documents.
      let whereClause = `workspace_id = $1 AND status != 'DELETED' AND ${documentScopeClause("", scopeNodesOf(request), params)}`;

      if (status) {
        params.push(status);
        whereClause += ` AND status = $${params.length}`;
      }

      if (parentId) {
        // List children of a specific parent
        params.push(parentId);
        whereClause += ` AND parent_document_id = $${params.length}`;
      } else if (!showParts) {
        // By default hide child documents
        whereClause += " AND parent_document_id IS NULL";
      }

      const [countResult, result] = await Promise.all([
        queryFn(`SELECT count(*) FROM document WHERE ${whereClause}`, params),
        queryFn(
          `SELECT document_id, title, file_name, mime_type, file_size_bytes, status, category, subcategory, source_path, chunk_count, page_count, created_at, updated_at,
                  parent_document_id, part_number, total_parts, corpus_class, node_path
           FROM document WHERE ${whereClause} ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, limit, offset]
        ),
      ]);

      return {
        documents: result.rows,
        total: parseInt(countResult.rows[0].count, 10),
        page,
        limit,
      };
    }
  );

  // Get document detail
  app.get<{ Params: { wid: string; id: string } }>(
    "/api/v1/workspaces/:wid/documents/:id",
    async (request, reply) => {
      const { wid, id } = request.params;
      const scopeNodes = scopeNodesOf(request);
      const detailParams: unknown[] = [id, wid];
      const detailScope = documentScopeClause("d", scopeNodes, detailParams);
      const result = await queryFn(
        `SELECT d.*,
                (SELECT count(*) FROM chunk c WHERE c.document_id = d.document_id) as actual_chunk_count,
                (SELECT json_agg(json_build_object(
                                   'step', j.step,
                                   'status', j.status,
                                   'progress', j.progress,
                                   'failure_category', j.failure_category,
                                   'locked_until', j.locked_until,
                                   'dead_lettered_at', j.dead_lettered_at
                                 )
                                 ORDER BY j.created_at, j.job_id)
                 FROM ingestion_job j
                 WHERE j.document_id = d.document_id) as jobs
         FROM document d WHERE d.document_id = $1 AND d.workspace_id = $2 AND ${detailScope}`,
        detailParams
      );
      if (result.rows.length === 0) return send404(reply, "Document not found");

      const doc = result.rows[0];

      // For split parents, include children summary
      if (doc.status === "SPLIT_COMPLETE") {
        const childParams: unknown[] = [id];
        const childScope = documentScopeClause("", scopeNodes, childParams);
        const childrenResult = await queryFn(
          `SELECT document_id, title, status, part_number, total_parts, file_size_bytes, chunk_count
           FROM document
           WHERE parent_document_id = $1 AND status != 'DELETED' AND ${childScope}
           ORDER BY part_number`,
          childParams
        );
        doc.children = childrenResult.rows;
      }

      return doc;
    }
  );

  app.get<{ Params: { wid: string; id: string } }>(
    "/api/v1/workspaces/:wid/documents/:id/extracted-text",
    async (request, reply) => {
      const { wid, id } = request.params;
      if (!await documentExists(wid, id, scopeNodesOf(request))) return send404(reply, "Document not found");

      const result = await queryFn(
        `SELECT extraction_id, extraction_type, content, page_number, confidence, metadata, created_at
         FROM extraction_result
         WHERE document_id = $1 AND extraction_type = 'TEXT'
         ORDER BY created_at DESC
         LIMIT 1`,
        [id]
      );

      return { extracted_text: result.rows[0] ?? null };
    }
  );

  app.get<{ Params: { wid: string; id: string } }>(
    "/api/v1/workspaces/:wid/documents/:id/chunks",
    async (request, reply) => {
      const { wid, id } = request.params;
      if (!await documentExists(wid, id, scopeNodesOf(request))) return send404(reply, "Document not found");

      const result = await queryFn(
        `SELECT chunk_id, chunk_index, chunk_type, token_count, page_start, page_end, heading_path, metadata, content, created_at
         FROM chunk
         WHERE document_id = $1 AND workspace_id = $2
         ORDER BY chunk_index`,
        [id, wid]
      );

      return { chunks: result.rows };
    }
  );

  app.get<{ Params: { wid: string; id: string } }>(
    "/api/v1/workspaces/:wid/documents/:id/graph",
    async (request, reply) => {
      const { wid, id } = request.params;
      if (!await documentExists(wid, id, scopeNodesOf(request))) return send404(reply, "Document not found");

      const [nodesResult, edgesResult] = await Promise.all([
        queryFn(
          `SELECT n.node_id,
                  n.name,
                  n.normalized_name,
                  n.node_type,
                  n.subtype,
                  n.description,
                  n.confidence,
                  count(*)::int AS mention_count,
                  COALESCE(array_remove(array_agg(DISTINCT p.source_chunk_id::text), NULL), ARRAY[]::text[]) AS chunk_ids
           FROM kg_provenance p
           JOIN graph_node n ON n.node_id = p.entity_id
           WHERE p.workspace_id = $1
             AND p.document_id = $2
             AND p.entity_type = 'NODE'
           GROUP BY n.node_id, n.name, n.normalized_name, n.node_type, n.subtype, n.description, n.confidence
           ORDER BY mention_count DESC, n.name`,
          [wid, id]
        ),
        queryFn(
          `SELECT e.edge_id,
                  e.edge_type,
                  e.label,
                  e.weight,
                  s.node_id AS source_node_id,
                  s.name AS source_name,
                  s.node_type AS source_type,
                  t.node_id AS target_node_id,
                  t.name AS target_name,
                  t.node_type AS target_type,
                  count(*)::int AS evidence_count,
                  COALESCE(array_remove(array_agg(DISTINCT p.source_chunk_id::text), NULL), ARRAY[]::text[]) AS chunk_ids
           FROM kg_provenance p
           JOIN graph_edge e ON e.edge_id = p.entity_id
           JOIN graph_node s ON s.node_id = e.source_node_id
           JOIN graph_node t ON t.node_id = e.target_node_id
           WHERE p.workspace_id = $1
             AND p.document_id = $2
             AND p.entity_type = 'EDGE'
           GROUP BY e.edge_id, e.edge_type, e.label, e.weight,
                    s.node_id, s.name, s.node_type,
                    t.node_id, t.name, t.node_type
           ORDER BY evidence_count DESC, e.weight DESC, source_name, target_name`,
          [wid, id]
        ),
      ]);

      return { nodes: nodesResult.rows, edges: edgesResult.rows };
    }
  );

  // Browse public AWS Open Data judgment PDF keys for dropdown-based import.
  app.get<{
    Params: { wid: string };
    Querystring: {
      repository?: AwsJudgmentRepository;
      kind?: AwsImportOptionKind;
      year?: string;
      court?: string;
      bench?: string;
      file_prefix?: string;
      max_keys?: string;
    };
  }>(
    "/api/v1/workspaces/:wid/documents/aws-import/options",
    async (request, reply) => {
      const { wid } = request.params;
      if (!isUuid(wid)) return send400(reply, "Invalid workspace id");

      const workspace = await queryFn(
        "SELECT settings FROM workspace WHERE workspace_id = $1 AND status != 'SUSPENDED'",
        [wid]
      );
      if (workspace.rows.length === 0) return send404(reply, "Workspace not found");

      const settings = parseJsonObject(workspace.rows[0].settings);
      if (settings.workspaceKind !== "judgments") {
        return send400(reply, "AWS judgment import is available only for judgment workspaces");
      }

      const repository = request.query.repository || "high_court";
      if (!(repository in AWS_JUDGMENT_REPOSITORIES)) {
        return send400(reply, "repository must be supreme_court or high_court");
      }
      if (repository !== "high_court") {
        return send400(reply, "Dropdown browsing is available for the High Court PDF repository");
      }

      const kind = request.query.kind || "years";
      if (!["years", "courts", "benches", "files"].includes(kind)) {
        return send400(reply, "kind must be years, courts, benches, or files");
      }

      try {
        validateAwsOptionQuery(kind, request.query);
      } catch (err) {
        return send400(reply, err instanceof Error ? err.message : "Invalid AWS option query");
      }

      const maxKeys = Math.min(1000, Math.max(1, parseInt(request.query.max_keys || "500", 10)));
      const prefix = getAwsBrowsePrefix(kind, request.query);
      const s3Result = await fetchS3List(repository, prefix, maxKeys);

      let options: Array<{ value: string; label: string; size?: number; last_modified?: string | null }>;
      if (kind === "years") {
        options = s3Result.commonPrefixes
          .map((item) => stripPrefixSegment(item, prefix, "year"))
          .filter(Boolean)
          .sort((left, right) => Number(right) - Number(left))
          .map((year) => ({ value: year, label: year }));
      } else if (kind === "courts") {
        options = s3Result.commonPrefixes
          .map((item) => stripPrefixSegment(item, prefix, "court"))
          .filter(Boolean)
          .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }))
          .map((court) => ({ value: court, label: court }));
      } else if (kind === "benches") {
        options = s3Result.commonPrefixes
          .map((item) => stripPrefixSegment(item, prefix, "bench"))
          .filter(Boolean)
          .sort((left, right) => left.localeCompare(right))
          .map((bench) => ({ value: bench, label: bench }));
      } else {
        options = s3Result.contents
          .filter((item) => item.key.toLowerCase().endsWith(".pdf"))
          .map((item) => ({
            value: item.key,
            label: path.basename(item.key),
            size: item.size,
            last_modified: item.lastModified,
          }));
      }

      return {
        repository,
        kind,
        prefix,
        options,
        truncated: s3Result.isTruncated,
      };
    }
  );

  // Import a public AWS Open Data judgment PDF and enqueue the normal ingestion pipeline.
  app.post<{ Params: { wid: string } }>(
    "/api/v1/workspaces/:wid/documents/aws-import",
    async (request, reply) => {
      const { wid } = request.params;
      if (!isUuid(wid)) return send400(reply, "Invalid workspace id");

      const body = request.body as {
        repository?: AwsJudgmentRepository;
        key?: string;
        title?: string;
        category?: string;
        subcategory?: string;
        metadata?: Record<string, unknown>;
        sensitivity_level?: string;
        force?: boolean;
      };

      const workspace = await queryFn(
        "SELECT settings FROM workspace WHERE workspace_id = $1 AND status != 'SUSPENDED'",
        [wid]
      );
      if (workspace.rows.length === 0) return send404(reply, "Workspace not found");

      const settings = parseJsonObject(workspace.rows[0].settings);
      if (settings.workspaceKind !== "judgments") {
        return send400(reply, "AWS judgment import is available only for judgment workspaces");
      }

      const repository = body.repository;
      if (!repository || !(repository in AWS_JUDGMENT_REPOSITORIES)) {
        return send400(reply, "repository must be supreme_court or high_court");
      }
      if (!body.key) return send400(reply, "S3 object key is required");

      let key: string;
      try {
        key = normalizeAwsKey(repository, body.key);
      } catch (err) {
        return send400(reply, err instanceof Error ? err.message : "Invalid S3 object key");
      }

      const repo = AWS_JUDGMENT_REPOSITORIES[repository];
      const url = `https://${repo.bucket}.s3.amazonaws.com/${encodeS3Key(key)}`;
      const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
      if (!response.ok) {
        return send400(reply, `AWS object download failed (${response.status})`);
      }

      const contentLength = Number(response.headers.get("content-length") || "0");
      if (contentLength > AWS_IMPORT_MAX_FILE_BYTES) {
        return send400(reply, `AWS object is too large (${contentLength} bytes, max ${AWS_IMPORT_MAX_FILE_BYTES})`);
      }

      const fileData = Buffer.from(await response.arrayBuffer());
      if (fileData.length === 0) {
        reply.code(422);
        return { error: "AWS object is empty", error_code: "ZERO_BYTE_FILE" };
      }
      if (fileData.length > AWS_IMPORT_MAX_FILE_BYTES) {
        return send400(reply, `AWS object is too large (${fileData.length} bytes, max ${AWS_IMPORT_MAX_FILE_BYTES})`);
      }

      const fileName = sanitizeFilename(path.basename(key));
      const mimeType = resolveDocumentMimeType(fileName, response.headers.get("content-type"));
      if (mimeType !== "application/pdf") {
        return send400(reply, `Unsupported AWS object type: ${mimeType}. Only PDF judgments are supported.`);
      }

      const sha256 = crypto.createHash("sha256").update(fileData).digest("hex");
      const existingParams: unknown[] = [wid, sha256];
      const existingScope = documentScopeClause("", scopeNodesOf(request), existingParams);
      const existing = await queryFn(
        `SELECT document_id, status
         FROM document
         WHERE workspace_id = $1 AND sha256 = $2 AND status != 'DELETED' AND ${existingScope}
         ORDER BY updated_at DESC`,
        existingParams
      );
      const blockingExisting = existing.rows.find((row: { status: string }) => row.status !== "FAILED") as
        | { document_id: string; status: string }
        | undefined;
      if (blockingExisting && !body.force) {
        reply.code(409);
        return { error: "Duplicate document detected", existing_document_id: blockingExisting.document_id };
      }

      const docId = crypto.randomUUID();
      const stored = await storageProvider.upload(wid, docId, fileName, fileData);
      const authUserId = getRequestUserId(request.authUser as { userId?: string; user_id?: string } | undefined);
      const sourcePath = `s3://${repo.bucket}/${key}`;
      const metadata = {
        ...parseAwsKeyMetadata(key),
        ...parseJsonObject(body.metadata),
        source: "aws_open_data",
        aws_repository: repository,
        aws_repository_label: repo.label,
        aws_bucket: repo.bucket,
        aws_key: key,
        aws_url: url,
        license: "CC BY 4.0",
      };
      const validSensitivity = ["PUBLIC", "INTERNAL", "RESTRICTED", "SEALED"].includes(body.sensitivity_level || "")
        ? body.sensitivity_level : "PUBLIC";

      const result = await queryFn(
        `INSERT INTO document (document_id, workspace_id, title, file_name, mime_type, file_size_bytes, file_path, sha256,
         category, subcategory, source_path, metadata, custom_tags, gcs_uri, uploaded_by,
         sensitivity_level, language)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
         RETURNING *`,
        [
          docId,
          wid,
          body.title?.trim() || fileName,
          fileName,
          mimeType,
          fileData.length,
          stored.filePath,
          sha256,
          body.category || "judgment",
          body.subcategory || repo.label,
          sourcePath,
          JSON.stringify(metadata),
          ["aws-open-data", repository],
          stored.gcsUri || null,
          authUserId,
          validSensitivity,
          "english",
        ]
      );

      await queryFn(
        `INSERT INTO ingestion_job (document_id, workspace_id, step, status, metadata)
         VALUES ($1, $2, 'VALIDATE', 'PENDING', $3)`,
        [docId, wid, JSON.stringify(withJobTrace({ source: "aws_open_data", aws_repository: repository, aws_key: key }))]
      );

      await queryFn(
        `INSERT INTO audit_log (user_id, action, resource_type, resource_id, workspace_id, details)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          authUserId,
          "document.aws_import",
          "document",
          docId,
          wid,
          JSON.stringify({ repository, bucket: repo.bucket, key, file_name: fileName, file_size: fileData.length }),
        ]
      );

      await invalidateCache({ queryFn }, wid);

      reply.code(201);
      return {
        document: result.rows[0],
        import: {
          repository,
          bucket: repo.bucket,
          key,
          source_path: sourcePath,
          file_size_bytes: fileData.length,
        },
      };
    }
  );

  // Upload document (multipart)
  app.post<{ Params: { wid: string } }>(
    "/api/v1/workspaces/:wid/documents",
    {},
    async (request, reply) => {
      const { wid } = request.params;
      const parts = request.parts();
      let fileData: Buffer | null = null;
      let fileName = "";
      let mimeType = "";
      let title = "";
      let category = "";
      let subcategory = "";
      let sourcePath = "";
      let metadataStr = "";
      let tagsStr = "";
      // FR-002/FR-003: New scoping fields
      let sensitivityLevel = "";
      let caseReference = "";
      let firNumber = "";
      let stationCode = "";
      let orgUnitId = "";
      let language = "";
      // D-P6-7: split-corpus placement (default reference)
      let corpusClass = "";
      let nodePath = "";
      const queryParams = request.query as Record<string, string>;
      const forceUpload = queryParams.force === "true";
      const chunkingStrategy = queryParams.strategy;
      const authUserId = getRequestUserId(request.authUser as { userId?: string; user_id?: string } | undefined);

      for await (const part of parts) {
        if (part.type === "file") {
          fileName = part.filename;
          mimeType = part.mimetype;
          const chunks: Buffer[] = [];
          for await (const chunk of part.file) {
            chunks.push(chunk);
          }
          fileData = Buffer.concat(chunks);
        } else {
          const val = part.value as string;
          if (part.fieldname === "title") title = val;
          if (part.fieldname === "category") category = val;
          if (part.fieldname === "subcategory") subcategory = val;
          if (part.fieldname === "source_path") sourcePath = val;
          if (part.fieldname === "metadata") metadataStr = val;
          if (part.fieldname === "tags") tagsStr = val;
          if (part.fieldname === "sensitivity_level") sensitivityLevel = val;
          if (part.fieldname === "case_reference") caseReference = val;
          if (part.fieldname === "fir_number") firNumber = val;
          if (part.fieldname === "station_code") stationCode = val;
          if (part.fieldname === "org_unit_id") orgUnitId = val;
          if (part.fieldname === "language") language = val;
          if (part.fieldname === "corpus_class") corpusClass = val;
          if (part.fieldname === "node_path") nodePath = val;
        }
      }

      // Parse metadata JSON safely
      let metadata: Record<string, unknown> = {};
      if (metadataStr) {
        try { metadata = JSON.parse(metadataStr); } catch { /* default to {} */ }
      }

      // Parse tags
      let tags: string[] = [];
      if (tagsStr) {
        try {
          tags = JSON.parse(tagsStr);
          if (!Array.isArray(tags)) tags = [];
        } catch { tags = []; }
      }
      // Validate tags: max 20 tags, each <=50 chars
      if (tags.length > 20) {
        reply.code(422);
        return { error: "Maximum 20 tags allowed" };
      }
      if (tags.some((t: string) => t.length > 50)) {
        reply.code(422);
        return { error: "Each tag must be 50 characters or less" };
      }

      if (!fileData || !fileName) {
        reply.code(422);
        return { error: "File is required" };
      }

      // FR-004: Zero-byte file check
      if (fileData.length === 0) {
        reply.code(422);
        return { error: "File is empty (zero bytes)", error_code: "ZERO_BYTE_FILE" };
      }

      // FR-001/AC-01: Server-side MIME type validation
      const ALLOWED_MIME_TYPES = new Set([
        "application/pdf",
        "application/msword",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "application/vnd.ms-excel",
        "text/plain",
        "text/markdown",
        "text/csv",
        "image/jpeg",
        "image/png",
        "image/tiff",
        "image/bmp",
        "image/gif",
        "image/webp",
      ]);
      if (!ALLOWED_MIME_TYPES.has(mimeType)) {
        return send400(reply, `Unsupported file type: ${mimeType}. Supported: PDF, DOCX, XLSX, TXT, MD, CSV, images`);
      }

      const scopeNodes = scopeNodesOf(request);
      const placement = resolveCorpusPlacement(corpusClass || undefined, nodePath || undefined, scopeNodes);
      if (!placement.ok) {
        return placement.status === 403 ? send403(reply, placement.error) : send400(reply, placement.error);
      }

      // Sanitize filename
      fileName = sanitizeFilename(fileName);

      const sha256 = crypto.createHash("sha256").update(fileData).digest("hex");
      const validSensitivity = ["PUBLIC", "INTERNAL", "RESTRICTED", "SEALED"].includes(sensitivityLevel)
        ? sensitivityLevel : "INTERNAL";

      // Dedup check (within the caller's scope: an invisible document is neither reported nor recovered)
      const dedupParams: unknown[] = [wid, sha256];
      const dedupScope = documentScopeClause("", scopeNodes, dedupParams);
      const existing = await queryFn(
        `SELECT document_id, status, title, file_name, mime_type, file_size_bytes, file_path, sha256,
                category, subcategory, source_path, metadata, custom_tags, gcs_uri, uploaded_by,
                sensitivity_level, case_reference, fir_number, station_code, org_unit_id, language
         FROM document
         WHERE workspace_id = $1 AND sha256 = $2 AND status != 'DELETED' AND ${dedupScope}
         ORDER BY updated_at DESC`,
        dedupParams
      );

      const blockingExisting = existing.rows.find((row) => row.status !== "FAILED") as ExistingDocumentRow | undefined;
      const recoverableExisting = existing.rows.find((row) => row.status === "FAILED") as ExistingDocumentRow | undefined;

      if (blockingExisting && !forceUpload) {
        reply.code(409);
        return { error: "Duplicate document detected", existing_document_id: blockingExisting.document_id };
      }

      if (recoverableExisting && !forceUpload) {
        const recoveredDocId = recoverableExisting.document_id;
        const stored = await storageProvider.upload(wid, recoveredDocId, fileName, fileData);

        const resolvedMetadata = metadataStr ? metadata : (recoverableExisting.metadata ?? {});
        const resolvedTags = tagsStr ? (tags.length > 0 ? tags : null) : (recoverableExisting.custom_tags ?? null);
        const resolvedCategory = category || recoverableExisting.category || null;
        const resolvedSubcategory = subcategory || recoverableExisting.subcategory || null;
        const resolvedSourcePath = sourcePath || recoverableExisting.source_path || null;
        const resolvedSensitivity = sensitivityLevel ? validSensitivity : (recoverableExisting.sensitivity_level || "INTERNAL");
        const resolvedCaseReference = caseReference || recoverableExisting.case_reference || null;
        const resolvedFirNumber = firNumber || recoverableExisting.fir_number || null;
        const resolvedStationCode = stationCode || recoverableExisting.station_code || null;
        const resolvedOrgUnitId = orgUnitId || recoverableExisting.org_unit_id || null;
        const resolvedLanguage = language || recoverableExisting.language || null;
        const resolvedUploadedBy = authUserId ?? recoverableExisting.uploaded_by ?? null;

        const jobMetadata: Record<string, string> = {};
        if (chunkingStrategy && (chunkingStrategy === "semantic" || chunkingStrategy === "fixed")) {
          jobMetadata.chunking_strategy = chunkingStrategy;
        }

        const client = await getClient();
        try {
          await client.query("BEGIN");
          await clearRetryDerivedState(client, recoveredDocId);

          const recoveredResult = await client.query(
            `UPDATE document
             SET title = $1,
                 file_name = $2,
                 mime_type = $3,
                 file_size_bytes = $4,
                 file_path = $5,
                 sha256 = $6,
                 status = 'UPLOADED',
                 category = $7,
                 subcategory = $8,
                 source_path = $9,
                 metadata = $10,
                 custom_tags = $11,
                 gcs_uri = $12,
                 uploaded_by = $13,
                 sensitivity_level = $14,
                 case_reference = $15,
                 fir_number = $16,
                 station_code = $17,
                 org_unit_id = $18,
                 language = $19,
                 corpus_class = $22,
                 node_path = $23,
                 page_count = NULL,
                 chunk_count = 0,
                 error_message = NULL,
                 ocr_applied = false,
                 ocr_confidence = NULL,
                 extracted_metadata = '{}'::jsonb,
                 review_required = false,
                 metadata_confidence = NULL,
                 updated_at = now()
             WHERE document_id = $20 AND workspace_id = $21
             RETURNING *`,
            [
              title || fileName,
              fileName,
              mimeType,
              fileData.length,
              stored.filePath,
              sha256,
              resolvedCategory,
              resolvedSubcategory,
              resolvedSourcePath,
              asJsonString(resolvedMetadata),
              resolvedTags,
              stored.gcsUri || null,
              resolvedUploadedBy,
              resolvedSensitivity,
              resolvedCaseReference,
              resolvedFirNumber,
              resolvedStationCode,
              resolvedOrgUnitId,
              resolvedLanguage,
              recoveredDocId,
              wid,
              placement.corpus_class,
              placement.node_path,
            ]
          );

          await client.query(
            `UPDATE ingestion_job
             SET status = 'FAILED',
                 failure_category = 'superseded',
                 locked_until = NULL,
                 error_message = COALESCE(error_message, 'Superseded by upload retry'),
                 completed_at = COALESCE(completed_at, now()),
                 updated_at = now()
             WHERE document_id = $1 AND status IN ('PENDING', 'RETRYING', 'PROCESSING', 'DEAD_LETTER')`,
            [recoveredDocId]
          );

          await client.query(
            `INSERT INTO ingestion_job (document_id, workspace_id, step, status, metadata)
             VALUES ($1, $2, 'VALIDATE', 'PENDING', $3)`,
            [recoveredDocId, wid, JSON.stringify(withJobTrace(jobMetadata))]
          );

          await client.query(
            `INSERT INTO audit_log (user_id, action, resource_type, resource_id, workspace_id, details)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [
              authUserId,
              "document.upload.retry_failed",
              "document",
              recoveredDocId,
              wid,
              JSON.stringify({ file_name: fileName, mime_type: mimeType, file_size: fileData.length }),
            ]
          );

          await client.query("COMMIT");

          await invalidateCache({ queryFn }, wid);

          reply.code(200);
          return { ...recoveredResult.rows[0], recovered_existing_document: true };
        } catch (err) {
          await client.query("ROLLBACK");
          throw err;
        } finally {
          client.release();
        }
      }

      // Store file via storage provider
      const docId = crypto.randomUUID();
      const stored = await storageProvider.upload(wid, docId, fileName, fileData);

      // Insert document record with scoping fields
      const result = await queryFn(
        `INSERT INTO document (document_id, workspace_id, title, file_name, mime_type, file_size_bytes, file_path, sha256,
         category, subcategory, source_path, metadata, custom_tags, gcs_uri, uploaded_by,
         sensitivity_level, case_reference, fir_number, station_code, org_unit_id, language, corpus_class, node_path)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23) RETURNING *`,
        [docId, wid, title || fileName, fileName, mimeType, fileData.length, stored.filePath, sha256,
         category || null, subcategory || null, sourcePath || null, JSON.stringify(metadata),
         tags.length > 0 ? tags : null, stored.gcsUri || null, authUserId,
         validSensitivity, caseReference || null, firNumber || null, stationCode || null,
         orgUnitId || null, language || null, placement.corpus_class, placement.node_path]
      );

      // Create initial ingestion job (FR-006/AC-05: propagate chunking_strategy in metadata)
      const jobMetadata: Record<string, string> = {};
      if (chunkingStrategy && (chunkingStrategy === "semantic" || chunkingStrategy === "fixed")) {
        jobMetadata.chunking_strategy = chunkingStrategy;
      }
      await queryFn(
        `INSERT INTO ingestion_job (document_id, workspace_id, step, status, metadata) VALUES ($1, $2, 'VALIDATE', 'PENDING', $3)`,
        [docId, wid, JSON.stringify(withJobTrace(jobMetadata))]
      );

      // Audit log
      await queryFn(
        `INSERT INTO audit_log (user_id, action, resource_type, resource_id, workspace_id, details)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [authUserId, "document.upload", "document", docId, wid,
         JSON.stringify({ file_name: fileName, mime_type: mimeType, file_size: fileData.length })]
      );

      // Invalidate answer cache for this workspace (FR-020/AC-03)
      await invalidateCache({ queryFn }, wid);

      reply.code(201);
      return result.rows[0];
    }
  );

  // Document status SSE
  app.get<{ Params: { wid: string; id: string } }>(
    "/api/v1/workspaces/:wid/documents/:id/status",
    async (request, reply) => {
      const { id, wid } = request.params;
      const statusParams: unknown[] = [id, wid];
      const statusScope = documentScopeClause("d", scopeNodesOf(request), statusParams);

      reply.raw.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });

      const sendStatus = async () => {
        const result = await queryFn(
          `SELECT d.status, d.chunk_count, d.error_message,
                  (SELECT json_agg(json_build_object('step', j.step, 'status', j.status, 'progress', j.progress))
                   FROM ingestion_job j WHERE j.document_id = d.document_id) as jobs
           FROM document d WHERE d.document_id = $1 AND d.workspace_id = $2 AND ${statusScope}`,
          statusParams
        );
        if (result.rows.length > 0) {
          reply.raw.write(`data: ${JSON.stringify(result.rows[0])}\n\n`);
        }
      };

      await sendStatus();
      const interval = setInterval(sendStatus, 2000);

      request.raw.on("close", () => {
        clearInterval(interval);
        reply.raw.end();
      });
    }
  );

  // Reprocess failed or split-complete document
  app.post<{ Params: { wid: string; id: string } }>(
    "/api/v1/workspaces/:wid/documents/:id/reprocess",
    async (request, reply) => {
      const { id, wid } = request.params;

      const reprocessParams: unknown[] = [id, wid];
      const reprocessScope = documentScopeClause("", scopeNodesOf(request), reprocessParams);
      const docResult = await queryFn(
        `SELECT document_id, status FROM document WHERE document_id = $1 AND workspace_id = $2 AND status != 'DELETED' AND ${reprocessScope}`,
        reprocessParams
      );
      if (docResult.rows.length === 0) return send404(reply, "Document not found");

      const docStatus = docResult.rows[0].status;
      if (docStatus !== "FAILED" && docStatus !== "SPLIT_COMPLETE") {
        return send400(reply, "Only failed or split-complete documents can be reprocessed");
      }

      const client = await deps.getClient();
      try {
        await client.query("BEGIN");

        // If reprocessing a SPLIT_COMPLETE parent, delete all children first (CASCADE handles chunks etc.)
        if (docStatus === "SPLIT_COMPLETE") {
          await client.query(
            "DELETE FROM document WHERE parent_document_id = $1",
            [id]
          );
        }

        await clearRetryDerivedState(client, id);
        await client.query(
          "UPDATE document SET status = 'UPLOADED', error_message = NULL, total_parts = NULL, updated_at = now() WHERE document_id = $1",
          [id]
        );
        await client.query(
          `UPDATE ingestion_job
           SET status = 'FAILED',
               failure_category = 'manual_reprocess',
               locked_until = NULL,
               updated_at = now()
           WHERE document_id = $1
             AND status IN ('PENDING', 'RETRYING', 'PROCESSING', 'DEAD_LETTER')`,
          [id]
        );
        await client.query(
          "INSERT INTO ingestion_job (document_id, workspace_id, step, status, metadata) VALUES ($1, $2, 'VALIDATE', 'PENDING', $3)",
          [id, wid, JSON.stringify(withJobTrace({}))]
        );
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }

      return { document_id: id, status: "UPLOADED" };
    }
  );

  // Download document (FR-016/AC-06)
  app.get<{ Params: { wid: string; id: string } }>(
    "/api/v1/workspaces/:wid/documents/:id/download",
    async (request, reply) => {
      const { id, wid } = request.params;
      const downloadParams: unknown[] = [id, wid];
      const downloadScope = documentScopeClause("", scopeNodesOf(request), downloadParams);
      const result = await queryFn(
        `SELECT file_path, file_name, mime_type FROM document WHERE document_id = $1 AND workspace_id = $2 AND status != 'DELETED' AND ${downloadScope}`,
        downloadParams
      );
      if (result.rows.length === 0) return send404(reply, "Document not found");

      const { file_path, file_name, mime_type } = result.rows[0];
      const fileData = await storageProvider.download(file_path);

      reply.header("Content-Type", mime_type);
      reply.header("Content-Disposition", `attachment; filename="${file_name}"`);
      return reply.send(fileData);
    }
  );

  // PATCH document metadata (FR-006)
  app.patch<{ Params: { wid: string; id: string } }>(
    "/api/v1/workspaces/:wid/documents/:id",
    async (request, reply) => {
      const { id, wid } = request.params;
      const body = request.body as Record<string, unknown>;

      const fields: string[] = [];
      const values: unknown[] = [];
      let idx = 1;

      const allowedFields = ["title", "category", "subcategory", "sensitivity_level", "case_reference",
        "fir_number", "station_code", "org_unit_id", "language", "review_required", "extracted_metadata"];

      for (const key of allowedFields) {
        if (body[key] !== undefined) {
          fields.push(`${key} = $${idx++}`);
          values.push(key === "extracted_metadata" ? JSON.stringify(body[key]) : body[key]);
        }
      }

      const scopeNodes = scopeNodesOf(request);
      // Re-filing in the split corpus (D-P6-7): both columns move together and a case node must be in the caller's scope.
      if (body.corpus_class !== undefined || body.node_path !== undefined) {
        const placement = resolveCorpusPlacement(
          typeof body.corpus_class === "string" ? body.corpus_class : undefined,
          typeof body.node_path === "string" ? body.node_path : undefined,
          scopeNodes,
        );
        if (!placement.ok) {
          return placement.status === 403 ? send403(reply, placement.error) : send400(reply, placement.error);
        }
        fields.push(`corpus_class = $${idx++}`, `node_path = $${idx++}`);
        values.push(placement.corpus_class, placement.node_path);
      }

      if (fields.length === 0) return send400(reply, "No fields to update");

      fields.push("updated_at = now()");
      values.push(id, wid);
      const idParam = idx++;
      const widParam = idx;
      const patchScope = documentScopeClause("", scopeNodes, values);

      const result = await queryFn(
        `UPDATE document SET ${fields.join(", ")}
         WHERE document_id = $${idParam} AND workspace_id = $${widParam} AND status != 'DELETED' AND ${patchScope}
         RETURNING *`,
        values
      );

      if (result.rows.length === 0) return send404(reply, "Document not found");

      // FR-017: Targeted cache invalidation for this document
      await invalidateCacheForDocument({ queryFn }, wid, id);

      return result.rows[0];
    }
  );

  // Document versions (FR-008)
  app.get<{ Params: { wid: string; id: string } }>(
    "/api/v1/workspaces/:wid/documents/:id/versions",
    async (request, reply) => {
      const { id, wid } = request.params;

      const versionParams: unknown[] = [id, wid];
      const versionScope = documentScopeClause("", scopeNodesOf(request), versionParams);
      const docCheck = await queryFn(
        `SELECT document_id FROM document WHERE document_id = $1 AND workspace_id = $2 AND ${versionScope}`,
        versionParams
      );
      if (docCheck.rows.length === 0) return send404(reply, "Document not found");

      const result = await queryFn(
        `SELECT version_id, version_number, sha256, file_size_bytes, is_current, created_by, created_at
         FROM document_version WHERE document_id = $1 ORDER BY version_number DESC`,
        [id]
      );

      return { versions: result.rows };
    }
  );

  // Delete document (soft)
  app.delete<{ Params: { wid: string; id: string } }>(
    "/api/v1/workspaces/:wid/documents/:id",
    async (request, reply) => {
      const { id, wid } = request.params;
      const deleteParams: unknown[] = [id, wid];
      const deleteScope = documentScopeClause("", scopeNodesOf(request), deleteParams);
      const result = await queryFn(
        `UPDATE document SET status = 'DELETED', deleted_at = now(), updated_at = now()
         WHERE document_id = $1 AND workspace_id = $2 AND status != 'DELETED' AND ${deleteScope} RETURNING document_id`,
        deleteParams
      );
      if (result.rows.length === 0) return send404(reply, "Document not found");
      return { deleted: true, document_id: id };
    }
  );
}
