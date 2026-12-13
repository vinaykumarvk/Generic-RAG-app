/**
 * District "pending cases by party name" (restored 2026-12-13).
 *
 * Production Knowledge web ran this UI from 2026-06-25, but its source was never committed. It is reconstructed from
 * the minified DistrictAnalyticsPage chunk of that build, where it lives inside the admin "Acquisition Controls"
 * section (the "Fetch New Cases" tab): a form card that queues a `pending_party` district batch job (admin only,
 * confirmed first because it spends CAPTCHA solver budget) and a stored-results table with Excel/PDF export links.
 * The state lives in {@link useDistrictPendingParty}; {@link DistrictBatchControls} places the form, results and
 * confirmation where the build placed them. API calls use the current (platform-token) helpers from `@/lib/api`.
 */
import { useState, type Dispatch, type SetStateAction } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FileSpreadsheet, FileText, RefreshCw, Search } from "lucide-react";
import { apiFetch, apiPost, buildApiUrl } from "@/lib/api";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import type { ToastType } from "@/components/Toast";

export interface PendingPartyForm {
  state_code: string;
  district_code: string;
  party_name: string;
  year: string;
  limit_per_party: string;
}

export interface PendingPartyCase {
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

export interface PendingPartyResults {
  cases: PendingPartyCase[];
  count: number;
}

export interface PendingPartyStateOption {
  value: string;
  name: string;
  label?: string;
}

export interface PendingPartyDistrictOption {
  value: string;
  label: string;
  state_code?: number | null;
  district_code?: number | null;
}

/** The batch-job fields the results query watches (it polls while a pending_party job is still running). */
export interface PendingPartyJobLike {
  job_type: string;
  status: string;
}

export const EMPTY_PENDING_PARTY: PendingPartyForm = {
  state_code: "",
  district_code: "",
  party_name: "",
  year: "",
  limit_per_party: "50",
};

const ACTIVE_STATUSES = ["pending", "processing"];
const RESULTS_LIMIT = "500";
const INPUT_CLASS = "w-full px-3 py-2 text-sm rounded-lg border border-skin bg-surface text-skin-base focus:ring-1 focus:ring-primary-500 outline-none";
const ACTION_CLASS = "inline-flex items-center gap-2 px-3 py-2 text-sm font-medium rounded-lg border border-skin bg-surface text-skin-base hover:bg-surface-alt";

const pendingPartyBase = (workspaceId: string) => `/api/knowledge/v1/workspaces/${workspaceId}/district/pending-party`;

/** Query string shared by the results list and both exports. */
export function buildPendingPartyQuery(form: PendingPartyForm): string {
  const params = new URLSearchParams();
  if (form.state_code) params.set("state_code", form.state_code);
  if (form.district_code) params.set("district_code", form.district_code);
  if (form.party_name.trim()) params.set("party_name", form.party_name.trim());
  if (form.year) params.set("year", form.year);
  params.set("limit", RESULTS_LIMIT);
  return params.toString();
}

/** Stored results are only loaded once every filter is filled in. */
export function canQueryPendingParty(form: PendingPartyForm): boolean {
  return form.state_code !== "" && form.district_code !== "" && form.party_name.trim() !== "" && form.year !== "";
}

/** The extraction form needs a state, district, year and a party name of at least 3 characters. */
export function isPendingPartyFormValid(form: PendingPartyForm): boolean {
  return (
    form.state_code.trim() !== "" &&
    form.district_code.trim() !== "" &&
    form.party_name.trim().length >= 3 &&
    form.year.trim() !== ""
  );
}

/** POST .../district/pending-party: queues a pending_party batch job (202 {job}). */
export function queuePendingPartyExtraction(workspaceId: string, form: PendingPartyForm) {
  return apiPost(pendingPartyBase(workspaceId), {
    state_code: Number(form.state_code),
    district_code: Number(form.district_code),
    party_name: form.party_name,
    year: Number(form.year),
    limit_per_party: Number(form.limit_per_party) || 50,
  });
}

export function fetchPendingPartyResults(workspaceId: string, queryString: string) {
  return apiFetch<PendingPartyResults>(`${pendingPartyBase(workspaceId)}/results?${queryString}`);
}

export function pendingPartyExportUrl(workspaceId: string, format: "xls" | "pdf", queryString: string): string {
  return buildApiUrl(`${pendingPartyBase(workspaceId)}/export.${format}?${queryString}`);
}

export function formatHearingDate(value: string | null): string {
  return value ? value.slice(0, 10) : "—";
}

export function useDistrictPendingParty({
  workspaceId,
  jobs,
  addToast,
  onQueued,
}: {
  workspaceId: string;
  jobs?: PendingPartyJobLike[];
  addToast: (message: string, type?: ToastType) => void;
  onQueued: () => void;
}) {
  const queryClient = useQueryClient();
  const [form, setForm] = useState<PendingPartyForm>(EMPTY_PENDING_PARTY);
  const [confirmOpen, setConfirmOpen] = useState(false);

  const jobRunning = jobs?.some((job) => job.job_type === "pending_party" && ACTIVE_STATUSES.includes(job.status)) ?? false;
  const queryString = buildPendingPartyQuery(form);
  const canQuery = canQueryPendingParty(form);
  const formValid = isPendingPartyFormValid(form);

  const results = useQuery({
    queryKey: ["district-pending-party-results", workspaceId, queryString],
    queryFn: () => fetchPendingPartyResults(workspaceId, queryString),
    enabled: !!workspaceId && canQuery,
    refetchInterval: jobRunning ? 5000 : false,
  });

  const mutation = useMutation({
    mutationFn: () => queuePendingPartyExtraction(workspaceId, form),
    onSuccess: () => {
      addToast("Pending-party extraction queued", "success");
      onQueued();
      queryClient.invalidateQueries({ queryKey: ["district-pending-party-results", workspaceId] });
    },
    onError: (err: Error) => addToast(err.message || "Failed to queue pending-party extraction", "error"),
  });

  return { form, setForm, confirmOpen, setConfirmOpen, queryString, canQuery, formValid, results, mutation };
}

export type DistrictPendingPartyState = ReturnType<typeof useDistrictPendingParty>;

/** The "Pending cases by party" card of the Acquisition Controls grid. */
export function DistrictPendingPartyForm({
  form,
  setForm,
  formValid,
  isPending,
  onRequestConfirm,
  states,
  districts,
}: {
  form: PendingPartyForm;
  setForm: Dispatch<SetStateAction<PendingPartyForm>>;
  formValid: boolean;
  isPending: boolean;
  onRequestConfirm: () => void;
  states: PendingPartyStateOption[];
  districts: PendingPartyDistrictOption[];
}) {
  const visibleDistricts = districts.filter((option) =>
    form.state_code ? String(option.state_code ?? "") === form.state_code : true,
  );

  return (
    <form
      className="border border-skin rounded-lg p-4 space-y-3"
      onSubmit={(e) => { e.preventDefault(); if (formValid) onRequestConfirm(); }}
    >
      <div className="flex items-center gap-2 text-sm font-medium text-skin-base">
        <Search size={14} className="text-primary-600" aria-hidden="true" />
        Pending cases by party
      </div>
      <p className="text-xs text-skin-muted">Search eCourts pending district cases by partial party name.</p>
      <div className="grid grid-cols-2 gap-2">
        <PendingInput id="pending-state" label="State code" value={form.state_code} type="number" list="pending-state-options"
          onChange={(v) => setForm((f) => ({ ...f, state_code: v, district_code: "" }))} placeholder="22" />
        <PendingInput id="pending-district" label="District code" value={form.district_code} type="number" list="pending-district-options"
          onChange={(v) => setForm((f) => ({ ...f, district_code: v }))} placeholder="24" />
        <PendingInput id="pending-party-name" label="Party name" value={form.party_name}
          onChange={(v) => setForm((f) => ({ ...f, party_name: v }))} placeholder="PUDA, GMADA" />
        <PendingInput id="pending-year" label="Registration year" value={form.year} type="number"
          onChange={(v) => setForm((f) => ({ ...f, year: v }))} placeholder="2026" />
        <PendingInput id="pending-limit" label="Max per party" value={form.limit_per_party} type="number"
          onChange={(v) => setForm((f) => ({ ...f, limit_per_party: v }))} placeholder="50" />
      </div>
      <datalist id="pending-state-options">
        {states.map((s) => (
          <option key={s.value} value={s.value}>{s.label ?? s.name}</option>
        ))}
      </datalist>
      <datalist id="pending-district-options">
        {visibleDistricts.map((d) => (
          <option key={d.value} value={String(d.district_code ?? "")}>{d.label}</option>
        ))}
      </datalist>
      <button type="submit" className="btn-primary disabled:opacity-50" disabled={!formValid || isPending}>
        {isPending ? "Queuing…" : "Queue extraction"}
      </button>
    </form>
  );
}

export function DistrictPendingPartyConfirm({
  form,
  onConfirm,
  onCancel,
}: {
  form: PendingPartyForm;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <ConfirmDialog
      title="Queue pending-party extraction?"
      message={`This searches eCourts pending cases for ${form.party_name} in state ${form.state_code}, district ${form.district_code}, registration year ${form.year}. It spends CAPTCHA solver budget. Proceed?`}
      confirmLabel="Queue extraction"
      variant="default"
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}

/** Stored pending-party matches for the current filters, with Excel/PDF export. */
export function DistrictPendingPartyResults({
  workspaceId,
  queryString,
  canQuery,
  data,
  isLoading,
  isError,
  onRefresh,
}: {
  workspaceId: string;
  queryString: string;
  canQuery: boolean;
  data?: PendingPartyResults;
  isLoading: boolean;
  isError: boolean;
  onRefresh: () => void;
}) {
  const xlsUrl = pendingPartyExportUrl(workspaceId, "xls", queryString);
  const pdfUrl = pendingPartyExportUrl(workspaceId, "pdf", queryString);
  const cases = data?.cases ?? [];
  const exportClass = `${ACTION_CLASS} ${canQuery ? "" : "pointer-events-none opacity-50"}`;

  return (
    <div className="border-t border-skin p-4">
      <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between mb-3">
        <div>
          <div className="text-sm font-medium text-skin-base">Pending-party results</div>
          <div className="text-xs text-skin-muted">
            {canQuery ? `${data?.count ?? 0} stored matches` : "Enter filters to load stored matches"}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={onRefresh} disabled={!canQuery || isLoading} className={`${ACTION_CLASS} disabled:opacity-50`}>
            <RefreshCw size={14} className={isLoading ? "animate-spin" : ""} aria-hidden="true" />
            Refresh
          </button>
          <a href={xlsUrl} aria-disabled={!canQuery} className={exportClass}>
            <FileSpreadsheet size={14} aria-hidden="true" />
            Excel
          </a>
          <a href={pdfUrl} aria-disabled={!canQuery} className={exportClass}>
            <FileText size={14} aria-hidden="true" />
            PDF
          </a>
        </div>
      </div>

      {isError ? (
        <div className="surface-danger-soft border border-danger-soft rounded-lg p-3 text-sm text-danger">
          Failed to load pending-party results.
        </div>
      ) : !canQuery ? (
        <p className="text-sm text-skin-muted">State, district, party name, and year are required.</p>
      ) : isLoading && cases.length === 0 ? (
        <div className="h-28 rounded-lg bg-surface-alt animate-pulse" />
      ) : cases.length === 0 ? (
        <p className="text-sm text-skin-muted">No stored pending-party cases match these filters yet.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="min-w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-skin-muted border-b border-skin">
                <th scope="col" className="py-2 pr-4 font-medium">CNR</th>
                <th scope="col" className="py-2 pr-4 font-medium">Case</th>
                <th scope="col" className="py-2 pr-4 font-medium">Matched party</th>
                <th scope="col" className="py-2 pr-4 font-medium">Next hearing</th>
                <th scope="col" className="py-2 pr-4 font-medium">Purpose / stage</th>
                <th scope="col" className="py-2 pr-4 font-medium">Court</th>
                <th scope="col" className="py-2 pr-4 font-medium">Status</th>
              </tr>
            </thead>
            <tbody>
              {cases.map((row) => (
                <tr key={row.district_case_id} className="border-b border-skin last:border-b-0">
                  <td className="py-2 pr-4 font-mono text-xs text-skin-base whitespace-nowrap">{row.cnr || "—"}</td>
                  <td className="py-2 pr-4 text-skin-base min-w-[180px]">
                    <div>{row.case_number || "—"}</div>
                    {row.case_title && <div className="text-xs text-skin-muted mt-0.5">{row.case_title}</div>}
                  </td>
                  <td className="py-2 pr-4 text-skin-base whitespace-nowrap">{row.matched_party_name || "—"}</td>
                  <td className="py-2 pr-4 text-skin-base whitespace-nowrap">{formatHearingDate(row.next_hearing_date)}</td>
                  <td className="py-2 pr-4 text-skin-base min-w-[160px]">
                    {[row.purpose_name, row.case_stage].filter(Boolean).join(" / ") || "—"}
                  </td>
                  <td className="py-2 pr-4 text-skin-base min-w-[180px]">{row.court_name || "—"}</td>
                  <td className="py-2 pr-4 text-skin-base whitespace-nowrap">{row.status || "Pending"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function PendingInput(props: {
  id: string; label: string; value: string; onChange: (v: string) => void;
  type?: string; list?: string; placeholder?: string;
}) {
  return (
    <div>
      <label htmlFor={props.id} className="block text-xs text-skin-muted mb-1">{props.label}</label>
      <input
        id={props.id}
        type={props.type ?? "text"}
        value={props.value}
        list={props.list}
        placeholder={props.placeholder}
        onChange={(e) => props.onChange(e.target.value)}
        className={INPUT_CLASS}
      />
    </div>
  );
}
