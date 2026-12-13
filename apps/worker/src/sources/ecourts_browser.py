"""Playwright-based eCourts fetcher (browser automation).

Raw HTTP is blocked by eCourts' rotating-session anti-automation; a real browser
passes the captcha->search handshake (see
``docs/district/ecourts-browser-fetch-protocol.md``). This drives headless
Chromium to:

1. load the CNR-search page (establishes the session + securimage captcha),
2. solve the captcha via the configured CaptchaSolver (Document AI in prod),
3. run ``funViewCinoHistory()`` (POST cnr_status/searchByCNR) — retry on
   "Invalid Captcha",
4. open the disposal/judgment business entry (``viewBusiness(...)``) and return
   its order/judgment text.

Returns the same :class:`ECourtsFetchResult` the HTTP client used, so the
acquisition worker / Stage-1 storage path is unchanged.
"""

from __future__ import annotations

import html as _html
import json
import logging
import re
import time
from typing import Any

from ..config import config
from .captcha_solver import CaptchaSolveError, CaptchaSolver, CaptchaUnavailableError, get_captcha_solver
from .ecourts_district import ECourtsFetchResult, ECourtsPendingCase, ECourtsPendingSearchResult, cnr_lookup_payload
from .ecourts_parser import is_record_not_found, parse_case_history_fields, parse_pending_party_results

logger = logging.getLogger(__name__)

_VB_RE = re.compile(r"viewBusiness\([^)]*\)", re.I)
# Target the disposal/judgment entry by its exact quoted flag ('Disposed', not the
# daily 'DisposedP' rows) or a judgment/final-order label.
_DISPOSAL_VB_RE = re.compile(r"viewBusiness\([^)]*'(?:Disposed|Judgement|Judgment|Final[^']*)'[^)]*\)", re.I)
_INVALID_CAPTCHA_RE = re.compile(r"invalid\s*captcha", re.I)
_NOT_FOUND_RE = re.compile(r"record not found|no record found|invalid cnr", re.I)


def _arg(args: tuple[str, ...], index: int) -> str:
    return args[index] if index < len(args) else ""


def _court_complex_payload_value(value: str) -> str:
    return str(value or "").split("@", 1)[0]


def _first_text(*values: Any) -> str | None:
    for value in values:
        text = re.sub(r"\s+", " ", str(value or "")).strip()
        if text:
            return text
    return None


def _optional_int(value: Any) -> int | None:
    try:
        return int(str(value))
    except (TypeError, ValueError):
        return None


def select_disposal_onclick(casetype_html: str) -> str | None:
    """Pick the viewBusiness() call for the disposal/judgment entry (else the first)."""

    match = _DISPOSAL_VB_RE.search(casetype_html or "") or _VB_RE.search(casetype_html or "")
    return match.group(0) if match else None


def html_to_text(html: str) -> str:
    """Flatten order/business HTML to clean text for RAG ingestion."""

    if not html:
        return ""
    try:
        from bs4 import BeautifulSoup
        text = BeautifulSoup(html, "html.parser").get_text("\n")
    except ImportError:  # pragma: no cover - bs4 is a worker dependency
        text = re.sub(r"<[^>]+>", " ", html)
    text = _html.unescape(text)
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r"\n\s*\n+", "\n\n", text)
    return text.strip()


class ECourtsBrowserClient:
    """Headless-Chromium eCourts fetcher."""

    def __init__(self, captcha_solver: CaptchaSolver | None = None, base_url: str | None = None, headless: bool | None = None):
        self.base_url = (base_url or config.ECOURTS_BASE_URL).rstrip("/")
        self._solver = captcha_solver
        self.headless = config.ECOURTS_BROWSER_HEADLESS if headless is None else headless

    @property
    def captcha_solver(self) -> CaptchaSolver:
        if self._solver is None:
            self._solver = get_captcha_solver()
        return self._solver

    def fetch_case(self, case: dict[str, Any]) -> ECourtsFetchResult:
        cnr = str(case.get("cnr") or "").strip().upper()
        if len(cnr) != 16:
            return ECourtsFetchResult(outcome="miss", error_message="eCourts requires a 16-character CNR")
        try:
            import playwright.sync_api  # noqa: F401
        except ImportError as exc:
            return ECourtsFetchResult(outcome="blocked_by_policy", error_message=f"playwright not installed: {exc}")
        try:
            return self._run(cnr)
        except CaptchaUnavailableError as exc:
            return ECourtsFetchResult(
                outcome="captcha_required",
                error_message=str(exc),
                metadata={"cnr_payload": cnr_lookup_payload(cnr), "policy": "manual_operator_queue_required"},
            )
        except Exception as exc:  # pragma: no cover - browser/runtime boundary
            logger.exception("eCourts browser fetch failed for %s", cnr)
            return ECourtsFetchResult(outcome="http_error", error_message=str(exc)[:500])

    def search_pending_party_cases(
        self,
        *,
        party_name: str,
        year: int,
        state_code: int,
        district_code: int,
        court_complex_code: str,
        est_code: str | int | None = "",
        limit: int = 50,
    ) -> ECourtsPendingSearchResult:
        """Search eCourts case-status by party name and return pending cases."""

        party_name = str(party_name or "").strip()
        if len(party_name) < 3:
            return ECourtsPendingSearchResult(
                outcome="miss",
                party_name=party_name,
                year=year,
                error_message="eCourts party search requires at least 3 characters",
            )
        try:
            import playwright.sync_api  # noqa: F401
        except ImportError as exc:
            return ECourtsPendingSearchResult(outcome="blocked_by_policy", party_name=party_name, year=year,
                                              error_message=f"playwright not installed: {exc}")
        try:
            return self._run_pending_party_search(
                party_name=party_name,
                year=int(year),
                state_code=int(state_code),
                district_code=int(district_code),
                court_complex_code=str(court_complex_code),
                est_code="" if est_code is None else str(est_code),
                limit=max(1, int(limit)),
            )
        except CaptchaUnavailableError as exc:
            return ECourtsPendingSearchResult(
                outcome="captcha_required",
                party_name=party_name,
                year=year,
                metadata={"policy": "manual_operator_queue_required"},
                error_message=str(exc),
            )
        except Exception as exc:  # pragma: no cover - browser/runtime boundary
            logger.exception("eCourts pending party search failed for %s/%s", party_name, year)
            return ECourtsPendingSearchResult(outcome="http_error", party_name=party_name, year=year,
                                              error_message=str(exc)[:500])

    def _run(self, cnr: str) -> ECourtsFetchResult:
        from playwright.sync_api import TimeoutError as PWTimeout, sync_playwright

        total_cost = 0.0
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=self.headless, args=["--no-sandbox", "--disable-dev-shm-usage"])
            try:
                page = browser.new_context(user_agent=config.ECOURTS_USER_AGENT).new_page()
                page.goto(f"{self.base_url}/", wait_until="domcontentloaded", timeout=config.ECOURTS_TIMEOUT_S * 1000)
                page.wait_for_selector("#cino", timeout=20000)

                search = None
                for _ in range(config.ECOURTS_CAPTCHA_MAX_ATTEMPTS):
                    self._throttle()
                    page.fill("#cino", cnr)  # the site clears #cino after each attempt
                    total_cost += self._solve_into_field(page)
                    try:
                        with page.expect_response(
                            lambda r: "cnr_status/searchByCNR" in r.url and r.request.method == "POST",
                            timeout=config.ECOURTS_TIMEOUT_S * 1000,
                        ) as info:
                            page.evaluate("() => { if (typeof funViewCinoHistory === 'function') funViewCinoHistory(); }")
                        data = json.loads(info.value.text())
                    except (PWTimeout, ValueError):
                        continue
                    if str(data.get("status")) == "1" and data.get("casetype_list"):
                        search = data
                        break
                    if _INVALID_CAPTCHA_RE.search(data.get("errormsg", "")):
                        continue  # site auto-refreshes the captcha; retry
                    if _NOT_FOUND_RE.search(data.get("errormsg", "")):
                        return ECourtsFetchResult(outcome="miss", cost_units=total_cost or None,
                                                  metadata={"cnr_payload": cnr_lookup_payload(cnr)})

                if not search:
                    return ECourtsFetchResult(outcome="captcha_failed", cost_units=total_cost or None,
                                              error_message="eCourts captcha not solved within attempt budget",
                                              metadata={"cnr_payload": cnr_lookup_payload(cnr)})

                return self._fetch_judgment(page, cnr, search["casetype_list"], total_cost)
            finally:
                browser.close()

    def _run_pending_party_search(
        self,
        *,
        party_name: str,
        year: int,
        state_code: int,
        district_code: int,
        court_complex_code: str,
        est_code: str,
        limit: int,
    ) -> ECourtsPendingSearchResult:
        from playwright.sync_api import sync_playwright

        total_cost = 0.0
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=self.headless, args=["--no-sandbox", "--disable-dev-shm-usage"])
            try:
                page = browser.new_context(user_agent=config.ECOURTS_USER_AGENT).new_page()
                page.goto(f"{self.base_url}/?p=casestatus/index", wait_until="domcontentloaded",
                          timeout=config.ECOURTS_TIMEOUT_S * 1000)
                page.wait_for_selector("#petres_name", timeout=20000)
                self._set_party_search_scope(page, state_code, district_code, court_complex_code, est_code)

                payload = {
                    "petres_name": party_name,
                    "rgyearP": str(year),
                    "case_status": "Pending",
                    "state_code": str(state_code),
                    "dist_code": str(district_code),
                    "court_complex_code": _court_complex_payload_value(court_complex_code),
                    "est_code": est_code,
                }
                search_html = ""
                for _ in range(config.ECOURTS_CAPTCHA_MAX_ATTEMPTS):
                    self._throttle()
                    captcha_text, cost = self._solve_captcha_text(page, hint="ecourts-party-pending-search")
                    total_cost += cost
                    response = self._ajax_post(page, "casestatus/submitPartyName", {**payload, "fcaptcha_code": captcha_text})
                    if int(response.get("http_status") or 0) in {429, 503}:
                        return ECourtsPendingSearchResult(outcome="rate_limited", party_name=party_name, year=year,
                                                          cost_units=total_cost or None,
                                                          error_message=f"eCourts throttled party search (HTTP {response.get('http_status')})")
                    data = response.get("json") or {}
                    self._replace_captcha(page, data.get("div_captcha"))
                    if str(data.get("status")) == "1":
                        search_html = str(data.get("party_data") or "")
                        break
                    if _INVALID_CAPTCHA_RE.search(str(data.get("errormsg") or data.get("error") or search_html)):
                        continue
                    if is_record_not_found(str(data.get("party_data") or data.get("errormsg") or "")):
                        return ECourtsPendingSearchResult(outcome="miss", party_name=party_name, year=year,
                                                          cost_units=total_cost or None,
                                                          metadata={"scope": payload})

                if not search_html:
                    return ECourtsPendingSearchResult(outcome="captcha_failed", party_name=party_name, year=year,
                                                      cost_units=total_cost or None,
                                                      error_message="eCourts captcha not solved within attempt budget",
                                                      metadata={"scope": payload})

                rows = parse_pending_party_results(search_html)
                if not rows or is_record_not_found(search_html):
                    return ECourtsPendingSearchResult(outcome="miss", party_name=party_name, year=year,
                                                      cost_units=total_cost or None,
                                                      metadata={"scope": payload, "raw_result_count": len(rows)})
                cases: list[ECourtsPendingCase] = []
                for row in rows[:limit]:
                    history = self._fetch_case_history(page, row.view_history_args)
                    cnr = str(history.get("cnr") or row.cnr or "").strip().upper()
                    if len(cnr) != 16:
                        continue
                    cases.append(self._pending_case_from_history(row, history, cnr, party_name))
                return ECourtsPendingSearchResult(
                    outcome="hit" if cases else "miss",
                    cases=cases,
                    party_name=party_name,
                    year=year,
                    cost_units=total_cost or None,
                    metadata={"scope": payload, "raw_result_count": len(rows), "persistable_count": len(cases)},
                )
            finally:
                browser.close()

    def _set_party_search_scope(self, page, state_code: int, district_code: int, court_complex_code: str, est_code: str) -> None:
        page.evaluate(
            """({stateCode, districtCode, complexCode, estCode}) => {
                const ensureOption = (selector, value, label) => {
                    const el = document.querySelector(selector);
                    if (!el) return;
                    const stringValue = String(value ?? "");
                    if (![...el.options].some(option => option.value === stringValue)) {
                        el.add(new Option(label || stringValue, stringValue));
                    }
                    el.value = stringValue;
                };
                ensureOption("#sess_state_code", stateCode, stateCode);
                ensureOption("#sess_dist_code", districtCode, districtCode);
                ensureOption("#court_complex_code", complexCode, complexCode);
                ensureOption("#court_est_code", estCode || "0", estCode || "0");
                const activeTab = document.querySelector("#active_tab");
                if (activeTab) activeTab.value = "party";
            }""",
            {
                "stateCode": str(state_code),
                "districtCode": str(district_code),
                "complexCode": str(court_complex_code),
                "estCode": str(est_code or "0"),
            },
        )

    def _ajax_post(self, page, path: str, params: dict[str, Any]) -> dict[str, Any]:
        self._throttle()
        return page.evaluate(
            """async ({path, params}) => {
                const tokenEl = document.querySelector("#app_token");
                const baseEl = document.querySelector("#base_url");
                const base = baseEl?.value || "/ecourtindia_v6";
                const body = new URLSearchParams();
                Object.entries(params).forEach(([key, value]) => {
                    body.set(key, value == null ? "" : String(value));
                });
                body.set("ajax_req", "true");
                body.set("app_token", tokenEl?.value || "");
                const response = await fetch(`${base}/?p=${path}`, {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
                        "X-Requested-With": "XMLHttpRequest"
                    },
                    body: body.toString()
                });
                const text = await response.text();
                let json = null;
                try { json = JSON.parse(text); } catch (err) {}
                if (json && json.app_token && tokenEl) tokenEl.value = json.app_token;
                return {http_status: response.status, text, json};
            }""",
            {"path": path, "params": params},
        )

    def _replace_captcha(self, page, captcha_html: str | None) -> None:
        if not captcha_html:
            return
        page.evaluate(
            """(html) => {
                const target = document.querySelector("#div_captcha_party") || document.querySelector("#div_captcha_cnr");
                if (target) target.innerHTML = html;
            }""",
            captcha_html,
        )

    def _fetch_case_history(self, page, args: tuple[str, ...]) -> dict[str, Any]:
        case_number = _arg(args, 0)
        cino = _arg(args, 1)
        court_code = _arg(args, 2)
        hide_party = _arg(args, 3)
        search_flag = _arg(args, 4) or "CSpartyName"
        state_code = _arg(args, 5)
        district_code = _arg(args, 6)
        court_complex_code = _arg(args, 7)
        search_by = _arg(args, 8) or "CSpartyName"
        response = self._ajax_post(
            page,
            "home/viewHistory",
            {
                "court_code": court_code,
                "state_code": state_code,
                "dist_code": district_code,
                "court_complex_code": court_complex_code,
                "case_no": case_number,
                "cino": cino,
                "hideparty": hide_party,
                "search_flag": search_flag,
                "search_by": search_by,
            },
        )
        data = response.get("json") or {}
        history_html = str(data.get("data_list") or "")
        return {
            **parse_case_history_fields(history_html),
            "history_http_status": response.get("http_status"),
            "history_status": data.get("status"),
            "history_html": history_html,
        }

    def _pending_case_from_history(self, row, history: dict[str, Any], cnr: str, party_name: str) -> ECourtsPendingCase:
        return ECourtsPendingCase(
            cnr=cnr,
            case_number=_first_text(history.get("case_number"), row.case_number),
            case_title=row.case_title,
            petitioner=_first_text(history.get("petitioner"), row.petitioner),
            respondent=_first_text(history.get("respondent"), row.respondent),
            status=_first_text(history.get("case_status"), "Pending") or "Pending",
            next_hearing_date=_first_text(history.get("next_hearing_date")),
            purpose_name=_first_text(history.get("purpose_name")),
            case_stage=_first_text(history.get("case_stage")),
            court_name=_first_text(history.get("court_name")),
            case_type=_first_text(history.get("case_type")),
            filing_date=_first_text(history.get("filing_date")),
            registration_date=_first_text(history.get("registration_date")),
            first_hearing_date=_first_text(history.get("first_hearing_date")),
            state_code=_optional_int(_first_text(row.state_code, history.get("state_code"))),
            district_code=_optional_int(_first_text(row.district_code, history.get("district_code"))),
            court_complex_code=_first_text(row.court_complex_code),
            court_code=_first_text(row.court_code),
            source_url=f"{self.base_url}/?p=casestatus/index",
            raw_result={
                "party_name": party_name,
                "row_text": row.row_text,
                "view_history_args": list(row.view_history_args),
                "search_by": row.search_by,
            },
            raw_history={key: value for key, value in history.items() if key != "history_html"},
        )

    # Order rows in the rendered results, most-specific (disposal/judgment) first.
    _ORDER_SELECTORS = (
        "[onclick*=\"'Disposed'\"]",
        "[onclick*='Judgement']",
        "[onclick*='Judgment']",
        "[onclick*='viewBusiness']",
    )

    def _fetch_judgment(self, page, cnr: str, casetype_html: str, cost: float) -> ECourtsFetchResult:
        from playwright.sync_api import TimeoutError as PWTimeout

        target = self._disposal_locator(page) if select_disposal_onclick(casetype_html) else None
        if target is not None:
            self._throttle()
            try:
                with page.expect_response(
                    lambda r: "viewBusiness" in r.url and r.request.method == "POST",
                    timeout=config.ECOURTS_TIMEOUT_S * 1000,
                ) as info:
                    target.click()  # fire the row's native viewBusiness() handler — no eval
                business = json.loads(info.value.text())
                text = html_to_text(business.get("data_list", ""))
                if text:
                    return self._hit(cnr, text, cost, "order")
            except (PWTimeout, ValueError):
                pass
        # No order entry or order fetch failed — fall back to the case-details text.
        text = html_to_text(casetype_html)
        if not text:
            return ECourtsFetchResult(outcome="miss", cost_units=cost or None,
                                      metadata={"cnr_payload": cnr_lookup_payload(cnr)})
        return self._hit(cnr, text, cost, "case_details")

    def _disposal_locator(self, page):
        for selector in self._ORDER_SELECTORS:
            locator = page.locator(selector)
            try:
                if locator.count() > 0:
                    return locator.first
            except Exception:  # pragma: no cover - locator probing
                continue
        return None

    def _solve_into_field(self, page) -> float:
        text, cost = self._solve_captcha_text(page, hint="ecourts-cnr-search")
        page.fill("#fcaptcha_code", text)
        return cost

    def _solve_captcha_text(self, page, *, hint: str) -> tuple[str, float]:
        image = self._capture_captcha(page)
        try:
            solution = self.captcha_solver.solve(image, hint=hint)
        except CaptchaSolveError as exc:
            raise RuntimeError(f"captcha solver failed: {exc}") from exc
        return solution.text, solution.cost_units or 0.0

    def _capture_captcha(self, page) -> bytes:
        for _ in range(8):
            handle = page.evaluate_handle(
                "() => { const c = [...document.querySelectorAll('#captcha_image, #div_captcha_cnr img')];"
                " return c.find(e => e.getBoundingClientRect().height >= 40) || null; }"
            )
            element = handle.as_element()
            if element:
                box = element.bounding_box()
                if box and box["height"] >= 40:
                    return element.screenshot()
            page.wait_for_timeout(1000)
        raise CaptchaSolveError("eCourts captcha image did not render")

    def _hit(self, cnr: str, text: str, cost: float, kind: str) -> ECourtsFetchResult:
        return ECourtsFetchResult(
            outcome="hit",
            content=text.encode("utf-8"),
            file_name=f"ecourts-{cnr}.txt",
            mime_type="text/plain",
            source_url=f"{self.base_url}/?p=cnr_status/searchByCNR",
            provider_document_id=cnr,
            cost_units=cost or None,
            metadata={"cnr_payload": cnr_lookup_payload(cnr), "fetch_kind": kind, "fetch_mode": "browser"},
        )

    @staticmethod
    def _throttle() -> None:
        time.sleep(max(0.0, config.ECOURTS_MIN_DELAY_MS / 1000))
