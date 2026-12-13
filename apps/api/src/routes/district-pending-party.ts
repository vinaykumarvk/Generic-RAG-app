/**
 * District "pending cases by party name" (restored 2026-12-13).
 *
 * Production ran this feature from 2026-06-25 (image tag pending-party-202606251438) but its source was never
 * committed. This module is reconstructed line by line from the compiled routes/district-batch-routes.js in that
 * image; the worker side (apps/worker/src/district/pending_cases.py) and migration 036 were recovered verbatim.
 *
 * An admin enqueues a `pending_party` district batch job; the worker searches eCourts by party name and stores each
 * hit on district_case.source_payload.ecourts_pending_party. These helpers validate the job parameters, query the
 * stored results and render the Excel (HTML table) and PDF exports.
 */
import type { FastifyReply } from "fastify";
import type { QueryFn } from "@puda/api-core";

export const MAX_PENDING_PARTY_LIMIT = 200;
export const MAX_PENDING_PARTY_RESULTS_LIMIT = 1_000;

export interface PendingPartyBody {
  party_names?: unknown[];
  party_name?: string;
  year?: number | string;
  state_code?: number | string;
  district_code?: number | string;
  court_complex_code?: string;
  est_code?: string | number | null;
  limit_per_party?: number | string;
}

export type PendingPartyQuery = Record<string, string | string[] | undefined>;

export interface PendingPartyRow {
  district_case_id: string;
  cnr: string | null;
  case_number: string | null;
  case_title: string | null;
  petitioner: string | null;
  respondent: string | null;
  status: string | null;
  next_hearing_date: string | null;
  purpose_name: string | null;
  case_stage: string | null;
  court_name: string | null;
  case_type: string | null;
  state_code: number | null;
  state_name: string | null;
  district_code: number | null;
  district_name: string | null;
  matched_party_name: string | null;
  registration_year: string | null;
  court_complex_code: string | null;
  est_code: string | null;
  source_url: string | null;
  updated_at: string | null;
}

export function boundedInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === "number" ? Math.trunc(value) : Number.parseInt(String(value ?? ""), 10);
  if (Number.isNaN(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export function validatePendingParty(body: PendingPartyBody): { error?: string; params?: Record<string, unknown> } {
  const partyNames = Array.isArray(body.party_names)
    ? body.party_names
    : String(body.party_name ?? "")
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean);
  const cleanedPartyNames = [
    ...new Set(partyNames.map((value) => String(value ?? "").replace(/\s+/g, " ").trim()).filter(Boolean)),
  ];
  if (cleanedPartyNames.length === 0) return { error: "party_name or party_names is required" };
  if (cleanedPartyNames.some((value) => value.length < 3 || !/^[A-Za-z ]+$/.test(value))) {
    return { error: "party names must be at least 3 alphabetic characters" };
  }
  const year = Number(body.year);
  if (!Number.isInteger(year) || year < 1901 || year > 2100) {
    return { error: "year must be a 4-digit registration year" };
  }
  const stateCode = Number(body.state_code);
  if (!Number.isInteger(stateCode) || stateCode <= 0) return { error: "state_code must be a positive integer" };
  const districtCode = Number(body.district_code);
  if (!Number.isInteger(districtCode) || districtCode <= 0) return { error: "district_code must be a positive integer" };
  const courtComplexCode = String(body.court_complex_code ?? "").trim();
  if (courtComplexCode && !/^[A-Za-z0-9@_.-]+$/.test(courtComplexCode)) {
    return { error: "court_complex_code contains invalid characters" };
  }
  const estCode = body.est_code === undefined || body.est_code === null ? "" : String(body.est_code).trim();
  const params: Record<string, unknown> = {
    party_names: cleanedPartyNames,
    year,
    state_code: stateCode,
    district_code: districtCode,
    limit_per_party: boundedInt(body.limit_per_party, 50, 1, MAX_PENDING_PARTY_LIMIT),
  };
  if (courtComplexCode) params.court_complex_code = courtComplexCode;
  if (estCode) params.est_code = estCode;
  return { params };
}

export async function queryPendingPartyRows(
  queryFn: QueryFn,
  workspaceId: string,
  query: PendingPartyQuery,
): Promise<PendingPartyRow[]> {
  const filters = buildPendingPartyFilters(workspaceId, query);
  const limitParam = filters.params.length + 1;
  const result = await queryFn(
    `
    SELECT
      dc.district_case_id,
      dc.cnr,
      COALESCE(pending.ep->>'case_number', dc.source_case_id) AS case_number,
      NULLIF(
        COALESCE(
          pending.ep->>'case_title',
          concat_ws(' versus ', NULLIF(pending.ep->>'petitioner', ''), NULLIF(pending.ep->>'respondent', ''))
        ),
        ''
      ) AS case_title,
      NULLIF(pending.ep->>'petitioner', '') AS petitioner,
      NULLIF(pending.ep->>'respondent', '') AS respondent,
      COALESCE(NULLIF(pending.ep->>'status', ''), status_event.event_label, 'Pending') AS status,
      hearing.event_date AS next_hearing_date,
      COALESCE(NULLIF(pending.ep->>'purpose_name', ''), dc.purpose_name, hearing.event_label) AS purpose_name,
      COALESCE(NULLIF(pending.ep->>'case_stage', ''), hearing.metadata->>'case_stage') AS case_stage,
      COALESCE(NULLIF(pending.ep->>'court_name', ''), dc.court_name) AS court_name,
      COALESCE(NULLIF(pending.ep->>'case_type', ''), dc.case_type) AS case_type,
      dc.state_code,
      dc.state_name,
      dc.district_code,
      dc.district_name,
      COALESCE(pending.ep->'query'->>'party_name', pending.ep->'raw_result'->>'party_name') AS matched_party_name,
      pending.ep->'query'->>'year' AS registration_year,
      COALESCE(pending.ep->'query'->>'court_complex_code', pending.ep->>'court_complex_code') AS court_complex_code,
      pending.ep->'query'->>'est_code' AS est_code,
      pending.ep->>'source_url' AS source_url,
      dc.updated_at
    FROM district_case dc
    CROSS JOIN LATERAL (SELECT dc.source_payload->'ecourts_pending_party' AS ep) pending
    LEFT JOIN LATERAL (
      SELECT e.event_date, e.event_label, e.metadata
      FROM district_case_event e
      WHERE e.workspace_id = dc.workspace_id
        AND e.district_case_id = dc.district_case_id
        AND e.event_type = 'hearing'
      ORDER BY e.event_date ASC NULLS LAST, e.created_at DESC
      LIMIT 1
    ) hearing ON true
    LEFT JOIN LATERAL (
      SELECT e.event_label
      FROM district_case_event e
      WHERE e.workspace_id = dc.workspace_id
        AND e.district_case_id = dc.district_case_id
        AND e.event_type = 'status_refresh'
      ORDER BY e.created_at DESC
      LIMIT 1
    ) status_event ON true
    WHERE ${filters.whereClause}
    ORDER BY hearing.event_date ASC NULLS LAST, dc.updated_at DESC, dc.cnr
    LIMIT $${limitParam}
    `,
    [...filters.params, filters.limit],
  );
  return result.rows as PendingPartyRow[];
}

export function buildPendingPartyFilters(
  workspaceId: string,
  query: PendingPartyQuery,
): { whereClause: string; params: unknown[]; limit: number } {
  const params: unknown[] = [workspaceId];
  const where = ["dc.workspace_id = $1", "dc.source_payload ? 'ecourts_pending_party'"];
  const stateCode = parseOptionalInt(query.state_code);
  if (stateCode !== null) {
    params.push(stateCode);
    where.push(`dc.state_code = $${params.length}`);
  }
  const districtCode = parseOptionalInt(query.district_code);
  if (districtCode !== null) {
    params.push(districtCode);
    where.push(`dc.district_code = $${params.length}`);
  }
  const year = parseOptionalInt(query.year);
  if (year !== null) {
    params.push(String(year));
    where.push(`pending.ep->'query'->>'year' = $${params.length}`);
  }
  const partyNames = splitQueryPartyNames(query.party_names ?? query.party_name);
  if (partyNames.length > 0) {
    const clauses = partyNames.map((partyName) => {
      params.push(likePattern(partyName));
      return `LOWER(concat_ws(' ',
        pending.ep->>'case_title',
        pending.ep->>'petitioner',
        pending.ep->>'respondent',
        pending.ep->'raw_result'->>'row_text',
        pending.ep->'query'->>'party_name'
      )) LIKE $${params.length} ESCAPE '\\'`;
    });
    where.push(`(${clauses.join(" OR ")})`);
  }
  return {
    whereClause: where.join(" AND "),
    params,
    limit: boundedInt(firstQueryValue(query.limit), 200, 1, MAX_PENDING_PARTY_RESULTS_LIMIT),
  };
}

function firstQueryValue(value: unknown): string {
  if (Array.isArray(value)) return String(value[0] ?? "");
  return String(value ?? "");
}

function parseOptionalInt(value: unknown): number | null {
  const raw = firstQueryValue(value).trim();
  if (!raw) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) ? parsed : null;
}

export function splitQueryPartyNames(value: unknown): string[] {
  const values = Array.isArray(value) ? value : [firstQueryValue(value)];
  const seen = new Set<string>();
  const cleaned: string[] = [];
  values
    .flatMap((entry) => String(entry ?? "").split(","))
    .map((entry) => entry.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .forEach((entry) => {
      const key = entry.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        cleaned.push(entry);
      }
    });
  return cleaned;
}

export function likePattern(value: string): string {
  return `%${value.toLowerCase().replace(/[\\%_]/g, "\\$&")}%`;
}

export function sendPendingPartyExcel(reply: FastifyReply, workspaceId: string, rows: PendingPartyRow[]) {
  return reply
    .header("Content-Type", "application/vnd.ms-excel; charset=utf-8")
    .header("Content-Disposition", `attachment; filename="district-pending-party-${workspaceId}.xls"`)
    .send(`﻿${buildExcelHtml(rows)}`);
}

export function buildExcelHtml(rows: PendingPartyRow[]): string {
  const headers = [
    "CNR", "Case number", "Case title", "Petitioner", "Respondent", "Status", "Next hearing", "Purpose", "Stage",
    "Court", "Case type", "State", "District", "Matched party", "Year", "Source URL",
  ];
  return [
    "<html><head><meta charset=\"utf-8\" /></head><body>",
    "<table>",
    `<thead><tr>${headers.map((header) => `<th scope="col">${escapeHtml(header)}</th>`).join("")}</tr></thead>`,
    "<tbody>",
    ...rows.map(
      (row) =>
        `<tr>${[
          row.cnr,
          row.case_number,
          row.case_title,
          row.petitioner,
          row.respondent,
          row.status,
          row.next_hearing_date,
          row.purpose_name,
          row.case_stage,
          row.court_name,
          row.case_type,
          labelWithCode(row.state_name, row.state_code),
          labelWithCode(row.district_name, row.district_code),
          row.matched_party_name,
          row.registration_year,
          row.source_url,
        ]
          .map((value) => `<td>${escapeHtml(value)}</td>`)
          .join("")}</tr>`,
    ),
    "</tbody>",
    "</table>",
    "</body></html>",
  ].join("");
}

export function sendPendingPartyPdf(reply: FastifyReply, workspaceId: string, rows: PendingPartyRow[]) {
  return reply
    .header("Content-Type", "application/pdf")
    .header("Content-Disposition", `attachment; filename="district-pending-party-${workspaceId}.pdf"`)
    .send(buildPdf(rows));
}

export function buildPdf(rows: PendingPartyRow[]): Buffer {
  const title = "District pending party cases";
  const lines = [
    `${title} (${rows.length} rows)`,
    "CNR | Case number | Matched party | Next hearing | Purpose/stage | Court | Status",
    ...rows.flatMap((row) =>
      wrapPdfLine(
        [
          row.cnr,
          row.case_number,
          row.matched_party_name,
          row.next_hearing_date,
          row.purpose_name || row.case_stage,
          row.court_name,
          row.status,
        ]
          .map(pdfCell)
          .join(" | "),
        145,
      ),
    ),
  ];
  const chunks = chunk(lines, 42);
  const objects: string[] = [];
  objects.push("<< /Type /Catalog /Pages 2 0 R >>");
  const pageObjectIds = chunks.map((_, index) => 4 + index * 2);
  objects.push(`<< /Type /Pages /Kids [${pageObjectIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${chunks.length} >>`);
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  chunks.forEach((pageLines, index) => {
    const pageId = 4 + index * 2;
    const contentId = pageId + 1;
    const stream = buildPdfPageStream(pageLines, index + 1, chunks.length);
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 842 595] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    objects.push(`<< /Length ${Buffer.byteLength(stream, "utf8")} >>\nstream\n${stream}\nendstream`);
  });
  return writePdfObjects(objects);
}

function buildPdfPageStream(lines: string[], page: number, totalPages: number): string {
  const ops = ["BT", "/F1 9 Tf", "36 560 Td"];
  lines.forEach((line, index) => {
    if (index === 0) ops.push("/F1 12 Tf");
    if (index === 1) ops.push("/F1 8 Tf");
    ops.push(`(${escapePdfText(line)}) Tj`);
    ops.push("0 -12 Td");
  });
  ops.push("0 -12 Td");
  ops.push(`(Page ${page} of ${totalPages}) Tj`);
  ops.push("ET");
  return ops.join("\n");
}

function writePdfObjects(objects: string[]): Buffer {
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(pdf, "utf8"));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefOffset = Buffer.byteLength(pdf, "utf8");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  offsets.slice(1).forEach((offset) => {
    pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  });
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, "utf8");
}

function wrapPdfLine(value: string, width: number): string[] {
  const words = value.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = "";
  words.forEach((word) => {
    const next = current ? `${current} ${word}` : word;
    if (next.length > width && current) {
      lines.push(current);
      current = word;
    } else {
      current = next;
    }
  });
  if (current) lines.push(current);
  return lines.length ? lines : [""];
}

function chunk<T>(values: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size));
  }
  return chunks.length ? chunks : [[]];
}

function pdfCell(value: unknown): string {
  return String(value ?? "").replace(/[^\x20-\x7E]/g, " ").replace(/\s+/g, " ").trim();
}

function escapePdfText(value: unknown): string {
  return pdfCell(value).replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

function labelWithCode(label: string | null | undefined, code: number | string | null | undefined): string {
  if (label && code !== null && code !== undefined) return `${label} (${code})`;
  if (label) return label;
  if (code !== null && code !== undefined) return String(code);
  return "";
}

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
