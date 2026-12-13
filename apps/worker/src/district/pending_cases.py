"""Pending district-case discovery from eCourts party-name search."""

from __future__ import annotations

import json
import logging
import re
from dataclasses import asdict
from dataclasses import dataclass
from typing import Any

import httpx

from ..db import get_connection, get_cursor
from ..config import config
from ..sources.ecourts_browser import ECourtsBrowserClient
from ..sources.ecourts_district import ECourtsPendingCase, ECourtsPendingSearchResult
from ..sources.ecourts_parser import extract_hidden_inputs

logger = logging.getLogger(__name__)

DATASET_VERSION = "ecourts-pending-party-v1"
SOURCE_NAME = "ecourts"
METADATA_SOURCE = "ecourts_party_pending"


@dataclass(frozen=True)
class CourtScope:
    court_complex_code: str
    est_code: str = ""
    court_complex_name: str | None = None
    establishment_name: str | None = None


def fetch_pending_party_cases(
    workspace_id: str,
    *,
    party_names: list[str],
    year: int,
    state_code: int,
    district_code: int,
    court_complex_code: str = "",
    est_code: str | int | None = "",
    limit_per_party: int = 50,
    client: Any | None = None,
) -> dict[str, int]:
    """Fetch and persist pending eCourts cases for one district/court scope and year."""

    search_client = client or ECourtsBrowserClient()
    summary = {
        "scopes": 0,
        "searched": 0,
        "hit": 0,
        "miss": 0,
        "captcha_required": 0,
        "captcha_failed": 0,
        "rate_limited": 0,
        "errors": 0,
        "cases_seen": 0,
        "inserted": 0,
        "updated": 0,
        "events_inserted": 0,
    }
    try:
        scopes = _resolve_search_scopes(state_code, district_code, court_complex_code, est_code)
    except Exception as exc:  # pragma: no cover - live portal boundary
        logger.exception("Failed to resolve eCourts court scopes for state=%s district=%s", state_code, district_code)
        summary["errors"] += 1
        return summary

    summary["scopes"] = len(scopes)
    for scope in scopes:
        for party_name in _clean_party_names(party_names):
            summary["searched"] += 1
            result: ECourtsPendingSearchResult = search_client.search_pending_party_cases(
                party_name=party_name,
                year=year,
                state_code=state_code,
                district_code=district_code,
                court_complex_code=scope.court_complex_code,
                est_code=scope.est_code,
                limit=limit_per_party,
            )
            _count_outcome(summary, result.outcome)
            cases = result.cases or []
            summary["cases_seen"] += len(cases)
            if not cases:
                continue
            persisted = persist_pending_cases(
                workspace_id,
                cases,
                query_metadata={
                    "party_name": party_name,
                    "year": year,
                    "state_code": state_code,
                    "district_code": district_code,
                    "court_complex_code": scope.court_complex_code,
                    "est_code": scope.est_code,
                    "court_complex_name": scope.court_complex_name,
                    "establishment_name": scope.establishment_name,
                    "search_metadata": result.metadata or {},
                    "cost_units": result.cost_units,
                },
            )
            summary["inserted"] += persisted["inserted"]
            summary["updated"] += persisted["updated"]
            summary["events_inserted"] += persisted["events_inserted"]
    logger.info("Pending party eCourts fetch workspace=%s summary=%s", workspace_id, summary)
    return summary


def _resolve_search_scopes(
    state_code: int,
    district_code: int,
    court_complex_code: str | None,
    est_code: str | int | None,
) -> list[CourtScope]:
    court_complex_code = str(court_complex_code or "").strip()
    est_code = "" if est_code is None else str(est_code).strip()
    if court_complex_code:
        return [CourtScope(court_complex_code=court_complex_code, est_code=est_code)]
    return resolve_district_court_scopes(state_code, district_code)


def resolve_district_court_scopes(
    state_code: int,
    district_code: int,
    *,
    base_url: str | None = None,
) -> list[CourtScope]:
    """Resolve all eCourts court-complex/establishment scopes for a district."""

    base = (base_url or config.ECOURTS_BASE_URL).rstrip("/")
    headers = {"User-Agent": config.ECOURTS_USER_AGENT, "X-Requested-With": "XMLHttpRequest"}
    with httpx.Client(base_url=base, headers=headers, timeout=config.ECOURTS_TIMEOUT_S, follow_redirects=True) as http:
        page = http.get("/?p=casestatus/index")
        page.raise_for_status()
        app_token = extract_hidden_inputs(page.text).get("app_token", "")
        complex_response = _ajax_form_post(
            http,
            "casestatus/fillcomplex",
            {
                "state_code": str(state_code),
                "dist_code": str(district_code),
                "ajax_req": "true",
                "app_token": app_token,
            },
        )
        app_token = complex_response.get("app_token") or app_token
        complexes = _parse_select_options(_response_option_html(complex_response, ["court_complex", "court_complex_data"]))
        scopes: list[CourtScope] = []
        for complex_option in complexes:
            est_response = _ajax_form_post(
                http,
                "casestatus/fillCourtEstablishment",
                {
                    "state_code": str(state_code),
                    "dist_code": str(district_code),
                    "court_complex_code": _court_complex_payload_value(complex_option["value"]),
                    "ajax_req": "true",
                    "app_token": app_token,
                },
            )
            app_token = est_response.get("app_token") or app_token
            establishments = _parse_select_options(
                _response_option_html(est_response, ["court_establishment", "court_est_code", "establishment_data"])
            )
            if establishments:
                for establishment in establishments:
                    scopes.append(
                        CourtScope(
                            court_complex_code=complex_option["value"],
                            est_code=establishment["value"],
                            court_complex_name=complex_option["label"],
                            establishment_name=establishment["label"],
                        )
                    )
            else:
                for inferred_est_code in _est_codes_from_complex(complex_option["value"]):
                    scopes.append(
                        CourtScope(
                            court_complex_code=complex_option["value"],
                            est_code=inferred_est_code,
                            court_complex_name=complex_option["label"],
                        )
                    )
        return _dedupe_scopes(scopes)


def _ajax_form_post(http: httpx.Client, path: str, data: dict[str, str]) -> dict[str, Any]:
    response = http.post(f"/?p={path}", data=data)
    response.raise_for_status()
    try:
        parsed = response.json()
        if isinstance(parsed, dict):
            return parsed
    except ValueError:
        pass
    return {"html": response.text}


def _response_option_html(response: dict[str, Any], preferred_keys: list[str]) -> str:
    for key in preferred_keys:
        value = response.get(key)
        if isinstance(value, str) and "<option" in value.lower():
            return value
    for value in response.values():
        if isinstance(value, str) and "<option" in value.lower():
            return value
    return str(response.get("html") or "")


def _parse_select_options(html: str) -> list[dict[str, str]]:
    if not html:
        return []
    from bs4 import BeautifulSoup

    options: list[dict[str, str]] = []
    for option in BeautifulSoup(html, "html.parser").find_all("option"):
        value = " ".join(str(option.get("value") or "").split())
        label = " ".join(option.get_text(" ", strip=True).split())
        if not value:
            continue
        if value == "0" and re.search(r"\bselect\b", label, re.I):
            continue
        options.append({"value": value, "label": label or value})
    return options


def _court_complex_payload_value(value: str) -> str:
    return str(value or "").split("@", 1)[0]


def _est_codes_from_complex(court_complex_code: str) -> list[str]:
    parts = str(court_complex_code or "").split("@")
    if len(parts) < 2:
        return [""]
    codes = [part.strip() for part in parts[1].split(",") if part.strip()]
    return codes or [""]


def _dedupe_scopes(scopes: list[CourtScope]) -> list[CourtScope]:
    seen: set[tuple[str, str]] = set()
    deduped: list[CourtScope] = []
    for scope in scopes:
        key = (scope.court_complex_code, scope.est_code)
        if key in seen:
            continue
        seen.add(key)
        deduped.append(scope)
    return deduped


def persist_pending_cases(
    workspace_id: str,
    cases: list[ECourtsPendingCase],
    *,
    query_metadata: dict[str, Any] | None = None,
) -> dict[str, int]:
    """Persist resolved pending cases and hearing/status events."""

    summary = {"inserted": 0, "updated": 0, "events_inserted": 0}
    with get_connection() as conn:
        with get_cursor(conn) as cur:
            for case in cases:
                if len((case.cnr or "").strip()) != 16:
                    continue
                case_id, inserted = _upsert_district_case(cur, workspace_id, case, query_metadata or {})
                if inserted:
                    summary["inserted"] += 1
                else:
                    summary["updated"] += 1
                _upsert_case_source(cur, workspace_id, case_id, case, query_metadata or {})
                summary["events_inserted"] += _insert_events(cur, workspace_id, case_id, case, query_metadata or {})
    return summary


def _upsert_district_case(cur, workspace_id: str, case: ECourtsPendingCase, query_metadata: dict[str, Any]) -> tuple[str, bool]:
    payload = _source_payload(case, query_metadata)
    cur.execute(
        "SELECT district_case_id FROM district_case WHERE workspace_id = %s AND cnr = %s",
        (workspace_id, case.cnr),
    )
    existing = cur.fetchone()
    if existing:
        case_id = str(existing["district_case_id"])
        cur.execute(
            """
            UPDATE district_case
            SET case_type = COALESCE(%s, case_type),
                filing_date = COALESCE(%s::date, filing_date),
                registration_date = COALESCE(%s::date, registration_date),
                purpose_name = COALESCE(%s, purpose_name),
                court_code = COALESCE(%s, court_code),
                court_name = COALESCE(%s, court_name),
                state_code = COALESCE(%s, state_code),
                district_code = COALESCE(%s, district_code),
                source_payload = source_payload || %s::jsonb,
                updated_at = now()
            WHERE district_case_id = %s
            """,
            (
                case.case_type,
                case.filing_date,
                case.registration_date,
                case.purpose_name,
                case.court_code,
                case.court_name,
                case.state_code,
                case.district_code,
                json.dumps(payload, default=str),
                case_id,
            ),
        )
        return case_id, False

    cur.execute(
        """
        INSERT INTO district_case (
          workspace_id, cnr, source_case_id, source_name, metadata_source, dataset_version,
          state_code, district_code, court_code, court_name, case_type, filing_date,
          registration_date, purpose_name, source_confidence, commercial_safe,
          license_classification, source_payload, text_status
        )
        VALUES (
          %s, %s, %s, %s, %s, %s,
          %s, %s, %s, %s, %s, %s::date,
          %s::date, %s, 0.9000, false,
          'internal_only', %s::jsonb, 'metadata_only'
        )
        RETURNING district_case_id
        """,
        (
            workspace_id,
            case.cnr,
            case.cnr,
            SOURCE_NAME,
            METADATA_SOURCE,
            DATASET_VERSION,
            case.state_code,
            case.district_code,
            case.court_code,
            case.court_name,
            case.case_type,
            case.filing_date,
            case.registration_date,
            case.purpose_name,
            json.dumps(payload, default=str),
        ),
    )
    return str(cur.fetchone()["district_case_id"]), True


def _upsert_case_source(
    cur, workspace_id: str, district_case_id: str, case: ECourtsPendingCase, query_metadata: dict[str, Any]
) -> None:
    metadata = _source_payload(case, query_metadata)
    cur.execute(
        """
        INSERT INTO district_case_source (
          workspace_id, district_case_id, source_name, source_url, source_case_id,
          license, license_classification, dataset_version, retrieved_at,
          commercial_safe, metadata
        )
        VALUES (%s, %s, %s, %s, %s, %s, 'internal_only', %s, now(), false, %s::jsonb)
        ON CONFLICT (workspace_id, source_name, dataset_version, source_case_id)
        DO UPDATE SET
          source_url = EXCLUDED.source_url,
          retrieved_at = now(),
          metadata = EXCLUDED.metadata
        """,
        (
            workspace_id,
            district_case_id,
            SOURCE_NAME,
            case.source_url,
            case.cnr,
            "eCourts public case-status metadata; internal use",
            DATASET_VERSION,
            json.dumps(metadata, default=str),
        ),
    )


def _insert_events(
    cur, workspace_id: str, district_case_id: str, case: ECourtsPendingCase, query_metadata: dict[str, Any]
) -> int:
    inserted = 0
    status_metadata = _source_payload(case, query_metadata)
    cur.execute(
        """
        INSERT INTO district_case_event (
          workspace_id, district_case_id, event_type, event_date, event_label,
          source_name, source_confidence, metadata
        )
        VALUES (%s, %s, 'status_refresh', NULL, %s, %s, 0.9000, %s::jsonb)
        """,
        (workspace_id, district_case_id, case.status or "Pending", SOURCE_NAME, json.dumps(status_metadata, default=str)),
    )
    inserted += 1

    if case.next_hearing_date:
        hearing_metadata = {
            **status_metadata,
            "next_hearing_date": case.next_hearing_date,
            "purpose_name": case.purpose_name,
            "case_stage": case.case_stage,
        }
        cur.execute(
            """
            INSERT INTO district_case_event (
              workspace_id, district_case_id, event_type, event_date, event_label,
              source_name, source_confidence, metadata
            )
            VALUES (%s, %s, 'hearing', %s::date, %s, %s, 0.9000, %s::jsonb)
            """,
            (
                workspace_id,
                district_case_id,
                case.next_hearing_date,
                case.purpose_name or case.case_stage or "Next hearing",
                SOURCE_NAME,
                json.dumps(hearing_metadata, default=str),
            ),
        )
        inserted += 1
    return inserted


def _source_payload(case: ECourtsPendingCase, query_metadata: dict[str, Any]) -> dict[str, Any]:
    payload = asdict(case)
    payload["query"] = query_metadata
    payload["metadata_source"] = METADATA_SOURCE
    payload["dataset_version"] = DATASET_VERSION
    return {"ecourts_pending_party": payload}


def _clean_party_names(party_names: list[str]) -> list[str]:
    seen: set[str] = set()
    cleaned: list[str] = []
    for party_name in party_names:
        value = " ".join(str(party_name or "").split())
        key = value.casefold()
        if len(value) >= 3 and key not in seen:
            seen.add(key)
            cleaned.append(value)
    return cleaned


def _count_outcome(summary: dict[str, int], outcome: str) -> None:
    if outcome in summary:
        summary[outcome] += 1
    elif outcome == "http_error" or outcome == "blocked_by_policy":
        summary["errors"] += 1


def _main(argv: list[str]) -> int:
    if len(argv) < 5:
        print(
            "usage: python -m src.district.pending_cases "
            "<workspace_id> <year> <state_code> <district_code> <party_name>[,<party_name>...] "
            "[limit_per_party] [court_complex_code] [est_code]"
        )
        return 2
    workspace_id, year, state_code, district_code, party_csv = argv[:5]
    limit = int(argv[5]) if len(argv) > 5 else 50
    court_complex_code = argv[6] if len(argv) > 6 else ""
    est_code = argv[7] if len(argv) > 7 else ""
    result = fetch_pending_party_cases(
        workspace_id,
        party_names=[part.strip() for part in party_csv.split(",")],
        year=int(year),
        state_code=int(state_code),
        district_code=int(district_code),
        court_complex_code=court_complex_code,
        est_code=est_code,
        limit_per_party=limit,
    )
    print(json.dumps(result, default=str))
    return 0


if __name__ == "__main__":
    import sys

    raise SystemExit(_main(sys.argv[1:]))
