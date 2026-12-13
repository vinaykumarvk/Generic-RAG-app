import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("@/lib/api", () => ({
  apiFetch: vi.fn(() => Promise.resolve({ cases: [], count: 0 })),
  apiPost: vi.fn(() => Promise.resolve({ job: {} })),
  buildApiUrl: (path: string) => `https://kb.example${path}`,
}));

import { apiFetch, apiPost } from "@/lib/api";
import {
  DistrictPendingPartyForm,
  DistrictPendingPartyResults,
  EMPTY_PENDING_PARTY,
  buildPendingPartyQuery,
  canQueryPendingParty,
  fetchPendingPartyResults,
  isPendingPartyFormValid,
  queuePendingPartyExtraction,
  type PendingPartyCase,
  type PendingPartyForm,
} from "@/components/analytics/DistrictPendingPartyPanel";

const FILLED: PendingPartyForm = { state_code: "22", district_code: "24", party_name: " PUDA, GMADA ", year: "2026", limit_per_party: "50" };

function renderForm(form: PendingPartyForm) {
  return renderToStaticMarkup(
    <DistrictPendingPartyForm
      form={form}
      setForm={() => {}}
      formValid={isPendingPartyFormValid(form)}
      isPending={false}
      onRequestConfirm={() => {}}
      states={[{ value: "22", name: "Punjab", label: "Punjab (22)" }, { value: "9", name: "Uttar Pradesh" }]}
      districts={[
        { value: "22:24", label: "Mohali, Punjab (22:24)", state_code: 22, district_code: 24 },
        { value: "9:1", label: "Lucknow, Uttar Pradesh (9:1)", state_code: 9, district_code: 1 },
      ]}
    />,
  );
}

const row: PendingPartyCase = {
  district_case_id: "dc-1", cnr: "PBMH010012342026", case_number: "CS/12/2026", case_title: "PUDA versus Singh",
  petitioner: "PUDA", respondent: "Singh", status: null, next_hearing_date: "2026-12-20T00:00:00.000Z",
  purpose_name: "Evidence", case_stage: "Trial", court_name: "Civil Judge, Mohali", case_type: "CS",
  state_code: 22, state_name: "Punjab", district_code: 24, district_name: "Mohali", matched_party_name: "PUDA",
  registration_year: "2026", court_complex_code: null, est_code: null, source_url: null, updated_at: null,
};

describe("DistrictPendingPartyPanel", () => {
  beforeEach(() => vi.clearAllMocks());

  it("renders the form with its fields and disables submit until valid", () => {
    const empty = renderForm(EMPTY_PENDING_PARTY);
    expect(empty).toContain("Pending cases by party");
    for (const id of ["pending-state", "pending-district", "pending-party-name", "pending-year", "pending-limit"]) {
      expect(empty).toContain(`id="${id}"`);
    }
    expect(empty).toMatch(/<button type="submit"[^>]*disabled=""[^>]*>Queue extraction<\/button>/);

    const filled = renderForm(FILLED);
    expect(filled).not.toMatch(/<button type="submit"[^>]*disabled=""/);
    // District suggestions follow the chosen state.
    expect(filled).toContain("Mohali, Punjab (22:24)");
    expect(filled).not.toContain("Lucknow");
  });

  it("validates the form and the results filters", () => {
    expect(isPendingPartyFormValid(EMPTY_PENDING_PARTY)).toBe(false);
    expect(isPendingPartyFormValid({ ...FILLED, party_name: " PU " })).toBe(false);
    expect(isPendingPartyFormValid(FILLED)).toBe(true);
    expect(canQueryPendingParty({ ...FILLED, party_name: "PU" })).toBe(true);
    expect(canQueryPendingParty({ ...FILLED, year: "" })).toBe(false);
    expect(buildPendingPartyQuery(FILLED)).toBe("state_code=22&district_code=24&party_name=PUDA%2C+GMADA&year=2026&limit=500");
  });

  it("queues the extraction against the platform API path", async () => {
    await queuePendingPartyExtraction("ws-1", { ...FILLED, limit_per_party: "" });
    expect(apiPost).toHaveBeenCalledWith("/api/knowledge/v1/workspaces/ws-1/district/pending-party", {
      state_code: 22,
      district_code: 24,
      party_name: " PUDA, GMADA ",
      year: 2026,
      limit_per_party: 50,
    });

    await fetchPendingPartyResults("ws-1", "state_code=22&limit=500");
    expect(apiFetch).toHaveBeenCalledWith("/api/knowledge/v1/workspaces/ws-1/district/pending-party/results?state_code=22&limit=500");
  });

  it("renders results, exports and the empty state", () => {
    const qs = buildPendingPartyQuery(FILLED);
    const props = { workspaceId: "ws-1", queryString: qs, canQuery: true, isLoading: false, isError: false, onRefresh: () => {} };

    const table = renderToStaticMarkup(<DistrictPendingPartyResults {...props} data={{ cases: [row], count: 1 }} />);
    expect(table).toContain("1 stored matches");
    expect(table).toContain("PBMH010012342026");
    expect(table).toContain("2026-12-20");
    expect(table).toContain("Evidence / Trial");
    expect(table).toContain(">Pending<");
    expect(table).toContain(`href="https://kb.example/api/knowledge/v1/workspaces/ws-1/district/pending-party/export.xls?${qs.replace(/&/g, "&amp;")}"`);
    expect(table).toContain("/district/pending-party/export.pdf?");

    const empty = renderToStaticMarkup(<DistrictPendingPartyResults {...props} data={{ cases: [], count: 0 }} />);
    expect(empty).toContain("No stored pending-party cases match these filters yet.");

    const noFilters = renderToStaticMarkup(<DistrictPendingPartyResults {...props} canQuery={false} />);
    expect(noFilters).toContain("State, district, party name, and year are required.");
    expect(noFilters).toContain('aria-disabled="true"');
  });
});
