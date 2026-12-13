import { describe, it, expect, vi, beforeEach } from "vitest";
import { createDistrictBatchRoutes } from "../../routes/district-batch-routes";

interface MockRouteHandler {
  method: string;
  path: string;
  handler: (request: any, reply: any) => Promise<any>;
}

function createMockApp() {
  const routes: MockRouteHandler[] = [];
  const register = (method: string, path: string, handler: any) => routes.push({ method, path, handler });
  return {
    get: vi.fn((path: string, handler: any) => register("GET", path, handler)),
    post: vi.fn((path: string, handler: any) => register("POST", path, handler)),
    _routes: routes,
    findRoute(method: string, path: string) {
      return routes.find((r) => r.method === method && r.path === path);
    },
  };
}

function createReply() {
  const reply: any = { headers: {} as Record<string, string>, payload: undefined as unknown, statusCode: 200 };
  reply.code = vi.fn((statusCode: number) => ((reply.statusCode = statusCode), reply));
  reply.status = reply.code;
  reply.header = vi.fn((key: string, value: string) => ((reply.headers[key] = value), reply));
  reply.send = vi.fn((payload: unknown) => ((reply.payload = payload), reply));
  return reply;
}

const ADMIN = { userType: "ADMIN", userId: "admin-1" };
const MEMBER = { userType: "USER", userId: "user-1" };

const ROW = {
  district_case_id: "dc-1",
  cnr: "APVJ010012342024",
  case_number: "CC 12/2024",
  case_title: "State versus Ramesh <K>",
  petitioner: "State",
  respondent: "Ramesh",
  status: "Pending",
  next_hearing_date: "2027-01-05",
  purpose_name: "Evidence",
  case_stage: null,
  court_name: "JMFC Vijayawada",
  case_type: "CC",
  state_code: 2,
  state_name: "Andhra Pradesh",
  district_code: 13,
  district_name: "Krishna",
  matched_party_name: "Ramesh",
  registration_year: "2024",
  court_complex_code: null,
  est_code: null,
  source_url: null,
  updated_at: null,
};

describe("district pending-party routes (restored 2026-12-13)", () => {
  let app: ReturnType<typeof createMockApp>;
  let queryFn: ReturnType<typeof vi.fn>;
  const POST = "/api/v1/workspaces/:wid/district/pending-party";

  beforeEach(() => {
    vi.clearAllMocks();
    app = createMockApp();
    queryFn = vi.fn().mockResolvedValue({ rows: [{ district_batch_job_id: "job-1" }], rowCount: 1 });
    createDistrictBatchRoutes(app as any, { queryFn, getClient: vi.fn(), llmProvider: {} as any });
  });

  it("only admins may enqueue a pending-party job", async () => {
    const reply = createReply();
    await app.findRoute("POST", POST)!.handler(
      { params: { wid: "ws-1" }, body: { party_name: "Ramesh", year: 2024, state_code: 2, district_code: 13 }, authUser: MEMBER },
      reply,
    );
    expect(reply.statusCode).toBe(403);
    expect(queryFn).not.toHaveBeenCalled();
  });

  it("enqueues a pending_party job with cleaned, de-duplicated names and bounded limit", async () => {
    const reply = createReply();
    await app.findRoute("POST", POST)!.handler(
      {
        params: { wid: "ws-1" },
        body: { party_name: " Ramesh ,  Suresh  Kumar, Ramesh", year: "2024", state_code: "2", district_code: 13, limit_per_party: 5000, court_complex_code: "1020013" },
        authUser: ADMIN,
      },
      reply,
    );
    expect(reply.statusCode).toBe(202);
    const [wid, jobType, paramsJson, requestedBy] = queryFn.mock.calls[0][1];
    expect([wid, jobType, requestedBy]).toEqual(["ws-1", "pending_party", "admin-1"]);
    expect(JSON.parse(paramsJson)).toEqual({
      party_names: ["Ramesh", "Suresh Kumar"],
      year: 2024,
      state_code: 2,
      district_code: 13,
      limit_per_party: 200,
      court_complex_code: "1020013",
    });
  });

  it.each([
    [{ year: 2024, state_code: 2, district_code: 13 }, "party_name or party_names is required"],
    [{ party_names: ["Ra"], year: 2024, state_code: 2, district_code: 13 }, "party names must be at least 3 alphabetic characters"],
    [{ party_name: "Ramesh", year: 1900, state_code: 2, district_code: 13 }, "year must be a 4-digit registration year"],
    [{ party_name: "Ramesh", year: 2024, state_code: 0, district_code: 13 }, "state_code must be a positive integer"],
    [{ party_name: "Ramesh", year: 2024, state_code: 2, district_code: -1 }, "district_code must be a positive integer"],
    [{ party_name: "Ramesh", year: 2024, state_code: 2, district_code: 13, court_complex_code: "1;drop" }, "court_complex_code contains invalid characters"],
  ])("rejects invalid body %j", async (body, message) => {
    const reply = createReply();
    await app.findRoute("POST", POST)!.handler({ params: { wid: "ws-1" }, body, authUser: ADMIN }, reply);
    expect(reply.statusCode).toBe(400);
    expect(JSON.stringify(reply.payload)).toContain(message);
    expect(queryFn).not.toHaveBeenCalled();
  });

  it("lists results with parameterised filters and an escaped LIKE pattern", async () => {
    queryFn.mockResolvedValueOnce({ rows: [ROW], rowCount: 1 });
    const reply = createReply();
    const result = await app.findRoute("GET", `${POST}/results`)!.handler(
      { params: { wid: "ws-1" }, query: { state_code: "2", district_code: "13", year: "2024", party_name: "Ram_esh%, ramesh, Suresh", limit: "5000" }, authUser: MEMBER },
      reply,
    );
    expect(result).toEqual({ cases: [ROW], count: 1 });
    const [sql, params] = queryFn.mock.calls[0];
    expect(sql).toContain("dc.source_payload ? 'ecourts_pending_party'");
    expect(sql).toContain("LIMIT $8");
    expect(params).toEqual(["ws-1", 2, 13, "2024", "%ram\\_esh\\%%", "%ramesh%", "%suresh%", 1000]);
  });

  it("exports Excel as an escaped HTML table", async () => {
    queryFn.mockResolvedValueOnce({ rows: [ROW], rowCount: 1 });
    const reply = createReply();
    await app.findRoute("GET", `${POST}/export.xls`)!.handler({ params: { wid: "ws-1" }, query: {}, authUser: MEMBER }, reply);
    expect(reply.headers["Content-Type"]).toBe("application/vnd.ms-excel; charset=utf-8");
    expect(reply.headers["Content-Disposition"]).toBe('attachment; filename="district-pending-party-ws-1.xls"');
    const body = String(reply.payload);
    expect(body.startsWith("﻿<html>")).toBe(true);
    expect(body).toContain("<td>State versus Ramesh &lt;K&gt;</td>");
    expect(body).toContain("<td>Andhra Pradesh (2)</td>");
  });

  it("exports a well-formed PDF", async () => {
    queryFn.mockResolvedValueOnce({ rows: [ROW], rowCount: 1 });
    const reply = createReply();
    await app.findRoute("GET", `${POST}/export.pdf`)!.handler({ params: { wid: "ws-1" }, query: {}, authUser: MEMBER }, reply);
    expect(reply.headers["Content-Type"]).toBe("application/pdf");
    const pdf = (reply.payload as Buffer).toString("utf8");
    expect(pdf.startsWith("%PDF-1.4\n")).toBe(true);
    expect(pdf.trimEnd().endsWith("%%EOF")).toBe(true);
    expect(pdf).toContain("(District pending party cases \\(1 rows\\)) Tj");
    const xref = Number(/startxref\n(\d+)\n/.exec(pdf)![1]);
    expect(pdf.slice(xref, xref + 4)).toBe("xref");
  });
});
