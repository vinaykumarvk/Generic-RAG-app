"""Defensive parsers for eCourts District Court Services HTML.

The eCourts portal schema is unstable, so these helpers are deliberately
tolerant: they harvest hidden tokens, locate the orders/judgement table by
heading text, and extract per-order PDF references whether the link is a plain
anchor or buried in an ``onclick`` handler. Selectors may need tuning against
the live portal during the pilot; keep the heuristics here, not in the client.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any

_DATE_RE = re.compile(r"(\d{1,2}[-/]\d{1,2}[-/]\d{2,4})")
_CNR_RE = re.compile(r"\b[A-Z]{2}[A-Z0-9]{2}\d{12}\b", re.IGNORECASE)
_PDF_HINT_RE = re.compile(r"(view[_]?order|display_pdf|order_?pdf|viewpdf|\.pdf)", re.IGNORECASE)
_JUDGEMENT_RE = re.compile(r"(judg|final order|disposed|disposal)", re.IGNORECASE)
_INVALID_CAPTCHA_RE = re.compile(r"invalid\s*captcha|enter\s*(the\s*)?captcha", re.IGNORECASE)
_NOT_FOUND_RE = re.compile(
    r"record not found|no record found|invalid cnr|cnr number does not exist|this record does not exist",
    re.IGNORECASE,
)
_YMD_DATE_RE = re.compile(r"\b(\d{4})[-/](\d{1,2})[-/](\d{1,2})\b")
_ISO_DATE_RE = re.compile(r"(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})")
_TEXT_DATE_RE = re.compile(r"(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+)\s+(\d{4})")
_MONTHS = {
    m: i + 1
    for i, m in enumerate(
        ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]
    )
}

# Case-history label -> district_case-compatible field name.
_LABEL_FIELD = {
    "case type": "case_type",
    "filing date": "filing_date",
    "date of filing": "filing_date",
    "registration date": "registration_date",
    "date of registration": "registration_date",
    "decision date": "decision_date",
    "date of decision": "decision_date",
    "nature of disposal": "disposition",
    "disposal nature": "disposition",
    "court number and judge": "court_name",
    "court no. and judge": "court_name",
}

_HISTORY_LABEL_FIELD = {
    **_LABEL_FIELD,
    "cnr number": "cnr",
    "case number": "case_number",
    "case no": "case_number",
    "case no.": "case_number",
    "case status": "case_status",
    "case stage": "case_stage",
    "first hearing date": "first_hearing_date",
    "next hearing date": "next_hearing_date",
    "next date": "next_hearing_date",
    "next listing date": "next_hearing_date",
    "next/disposed date": "next_hearing_date",
    "purpose of hearing": "purpose_name",
    "purpose": "purpose_name",
    "next purpose": "purpose_name",
    "petitioner": "petitioner",
    "petitioners": "petitioner",
    "petitioner and advocate": "petitioner",
    "respondent": "respondent",
    "respondents": "respondent",
    "respondent and advocate": "respondent",
}


@dataclass(frozen=True)
class OrderLink:
    """One order/judgement row discovered on the case-history page."""

    pdf_ref: str
    order_date: str | None
    label: str
    is_judgement: bool


@dataclass(frozen=True)
class PendingPartyResult:
    """One case row returned by eCourts party-name pending search."""

    cnr: str | None
    case_number: str | None
    case_title: str | None
    petitioner: str | None
    respondent: str | None
    court_code: str | None
    state_code: str | None
    district_code: str | None
    court_complex_code: str | None
    search_by: str | None
    view_history_args: tuple[str, ...]
    row_text: str


def _soup(html: str):
    """Lazily import BeautifulSoup so the worker loads without it when disabled."""

    try:
        from bs4 import BeautifulSoup  # type: ignore
    except ImportError as exc:  # pragma: no cover - dependency guard
        raise RuntimeError(
            "beautifulsoup4 is required for eCourts portal parsing; add it to requirements"
        ) from exc
    return BeautifulSoup(html, "html.parser")


def is_invalid_captcha(html_or_text: str) -> bool:
    """Return whether the portal rejected the supplied CAPTCHA."""

    return bool(_INVALID_CAPTCHA_RE.search(html_or_text or ""))


def extract_hidden_inputs(html: str) -> dict[str, str]:
    """Harvest hidden form inputs (CSRF/app tokens) to replay on POSTs."""

    tokens: dict[str, str] = {}
    for tag in _soup(html).find_all("input", attrs={"type": "hidden"}):
        name = tag.get("name") or tag.get("id")
        if name:
            tokens[str(name)] = str(tag.get("value") or "")
    return tokens


def _pdf_ref_from_tag(tag: Any) -> str | None:
    """Extract a PDF reference from an anchor href or an onclick handler."""

    href = str(tag.get("href") or "")
    if _PDF_HINT_RE.search(href) and href not in {"#", "javascript:void(0)"}:
        return href
    onclick = str(tag.get("onclick") or "")
    if _PDF_HINT_RE.search(onclick):
        quoted = re.findall(r"""['"]([^'"]+)['"]""", onclick)
        for value in quoted:
            if _PDF_HINT_RE.search(value) or "=" in value:
                return value
    return None


def parse_order_links(html: str) -> list[OrderLink]:
    """Extract every order/judgement PDF reference from a case-history page."""

    links: list[OrderLink] = []
    seen: set[str] = set()
    for tag in _soup(html).find_all("a"):
        pdf_ref = _pdf_ref_from_tag(tag)
        if not pdf_ref or pdf_ref in seen:
            continue
        seen.add(pdf_ref)
        context = " ".join(filter(None, [tag.get_text(" ", strip=True), _row_text(tag)]))
        date_match = _DATE_RE.search(context)
        links.append(
            OrderLink(
                pdf_ref=pdf_ref,
                order_date=date_match.group(1) if date_match else None,
                label=tag.get_text(" ", strip=True) or "order",
                is_judgement=bool(_JUDGEMENT_RE.search(context)),
            )
        )
    return links


def _row_text(tag: Any) -> str:
    """Text of the enclosing table row, used for date/label context."""

    row = tag.find_parent("tr")
    return row.get_text(" ", strip=True) if row else ""


def _date_sort_key(value: str | None) -> tuple[int, int, int]:
    if not value:
        return (0, 0, 0)
    parts = re.split(r"[-/]", value)
    if len(parts) != 3:
        return (0, 0, 0)
    day, month, year = (int(p) for p in parts)
    if year < 100:
        year += 2000
    return (year, month, day)


def select_judgement(orders: list[OrderLink]) -> OrderLink | None:
    """Pick the detailed judgement: prefer judgement-labeled, else latest dated."""

    if not orders:
        return None
    judgements = [o for o in orders if o.is_judgement]
    pool = judgements or orders
    return max(pool, key=lambda o: _date_sort_key(o.order_date))


def is_case_not_found(html_or_text: str) -> bool:
    """Return whether the portal reported the CNR does not resolve to a case."""

    return bool(_NOT_FOUND_RE.search(html_or_text or ""))


def is_record_not_found(html_or_text: str) -> bool:
    """Return whether a non-CNR eCourts search returned no matching cases."""

    return bool(_NOT_FOUND_RE.search(html_or_text or ""))


def to_iso_date(value: str | None) -> str | None:
    """Normalize ``dd-mm-yyyy`` or ``12th March 2020`` to ISO ``yyyy-mm-dd``."""

    if not value:
        return None
    ymd = _YMD_DATE_RE.search(value)
    if ymd:
        year, month, day = (int(part) for part in ymd.groups())
        return f"{year:04d}-{month:02d}-{day:02d}"
    numeric = _ISO_DATE_RE.search(value)
    if numeric:
        day, month, year = (int(part) for part in numeric.groups())
        year += 2000 if year < 100 else 0
        return f"{year:04d}-{month:02d}-{day:02d}"
    textual = _TEXT_DATE_RE.search(value)
    if textual:
        day, month_name, year = textual.groups()
        month = _MONTHS.get(month_name[:3].lower())
        if month:
            return f"{int(year):04d}-{month:02d}-{int(day):02d}"
    return None


def parse_case_metadata(html: str) -> dict[str, Any]:
    """Extract district_case-compatible metadata from a case-history page."""

    soup = _soup(html)
    fields: dict[str, Any] = {}
    for row in soup.find_all("tr"):
        cells = [c.get_text(" ", strip=True) for c in row.find_all(["td", "th"])]
        for i in range(0, len(cells) - 1, 2):
            label = cells[i].rstrip(":").strip().lower()
            value = cells[i + 1].strip()
            field = _LABEL_FIELD.get(label)
            if field and value and field not in fields:
                fields[field] = value
    for date_field in ("filing_date", "registration_date", "decision_date"):
        if date_field in fields:
            fields[date_field] = to_iso_date(fields[date_field])
    acts, sections = _parse_acts_sections(soup)
    if acts:
        fields["acts"] = acts
    if sections:
        fields["sections"] = sections
    return fields


def parse_pending_party_results(html: str) -> list[PendingPartyResult]:
    """Extract case rows from the party-name search result HTML.

    eCourts result markup varies by court and release. The stable contract is
    the row-level ``viewHistory(...)`` handler; table text is used only to enrich
    the normalized row with a title and readable matched case number.
    """

    soup = _soup(html or "")
    results: list[PendingPartyResult] = []
    seen: set[tuple[str | None, str | None, str]] = set()
    for tag in soup.find_all(attrs={"onclick": True}):
        onclick = str(tag.get("onclick") or "")
        args = _js_call_args(onclick, "viewHistory")
        if not args:
            continue
        row = tag.find_parent("tr")
        cells = [c.get_text(" ", strip=True) for c in row.find_all(["td", "th"])] if row else []
        row_text = " ".join(cells).strip() or tag.get_text(" ", strip=True)
        cnr = _clean_cnr(_arg(args, 1)) or _find_cnr(row_text)
        case_number = _clean_text(_arg(args, 0)) or _guess_case_number(cells)
        case_title = _guess_case_title(cells)
        petitioner, respondent = _split_parties(case_title)
        key = (cnr, case_number, row_text)
        if key in seen:
            continue
        seen.add(key)
        results.append(
            PendingPartyResult(
                cnr=cnr,
                case_number=case_number,
                case_title=case_title,
                petitioner=petitioner,
                respondent=respondent,
                court_code=_clean_text(_arg(args, 2)),
                state_code=_clean_text(_arg(args, 5)),
                district_code=_clean_text(_arg(args, 6)),
                court_complex_code=_clean_text(_arg(args, 7)),
                search_by=_clean_text(_arg(args, 8)),
                view_history_args=tuple(args),
                row_text=row_text,
            )
        )
    return results


def parse_case_history_fields(html: str) -> dict[str, Any]:
    """Extract current status and next-hearing fields from case-history HTML."""

    soup = _soup(html or "")
    fields = parse_case_metadata(html)
    for label, value in _label_value_pairs(soup):
        field = _HISTORY_LABEL_FIELD.get(_clean_label(label))
        if field and value and field not in fields:
            fields[field] = _find_cnr(value) if field == "cnr" else value

    text = soup.get_text(" ", strip=True)
    if "cnr" not in fields:
        cnr = _find_cnr(text)
        if cnr:
            fields["cnr"] = cnr
    for date_field in (
        "filing_date",
        "registration_date",
        "decision_date",
        "first_hearing_date",
        "next_hearing_date",
    ):
        if date_field in fields:
            fields[date_field] = to_iso_date(str(fields[date_field]))
    return fields


def _parse_acts_sections(soup: Any) -> tuple[list[str], list[str]]:
    """Pull act/section columns from the case-history acts table."""

    acts: list[str] = []
    sections: list[str] = []
    for table in soup.find_all("table"):
        header = table.get_text(" ", strip=True).lower()
        if "under act" in header or ("act" in header and "section" in header):
            for row in table.find_all("tr"):
                cells = [c.get_text(" ", strip=True) for c in row.find_all("td")]
                if len(cells) >= 2 and cells[0].lower() not in {"act", "under act(s)", "under act"}:
                    if cells[0]:
                        acts.append(cells[0])
                    if cells[1]:
                        sections.append(cells[1])
    return acts, sections


def _label_value_pairs(soup: Any) -> list[tuple[str, str]]:
    pairs: list[tuple[str, str]] = []
    for row in soup.find_all("tr"):
        cells = [c.get_text(" ", strip=True) for c in row.find_all(["td", "th"])]
        for i in range(0, len(cells) - 1, 2):
            if cells[i] and cells[i + 1]:
                pairs.append((cells[i], cells[i + 1]))
        if len(cells) == 2 and cells[0] and cells[1]:
            pairs.append((cells[0], cells[1]))
    for text in soup.stripped_strings:
        if ":" in text:
            label, value = text.split(":", 1)
            if label.strip() and value.strip():
                pairs.append((label, value))
    return pairs


def _js_call_args(onclick: str, function_name: str) -> list[str]:
    match = re.search(rf"{re.escape(function_name)}\s*\((.*?)\)", onclick or "", re.IGNORECASE | re.DOTALL)
    if not match:
        return []
    raw = match.group(1)
    args: list[str] = []
    current: list[str] = []
    quote: str | None = None
    escaped = False
    for char in raw:
        if escaped:
            current.append(char)
            escaped = False
            continue
        if char == "\\":
            escaped = True
            continue
        if quote:
            if char == quote:
                quote = None
            else:
                current.append(char)
            continue
        if char in {"'", '"'}:
            quote = char
            continue
        if char == ",":
            args.append("".join(current).strip())
            current = []
            continue
        current.append(char)
    args.append("".join(current).strip())
    return [_clean_text(arg) or "" for arg in args]


def _arg(args: list[str], index: int) -> str | None:
    return args[index] if index < len(args) else None


def _clean_label(value: str) -> str:
    return re.sub(r"\s+", " ", (value or "").replace("\xa0", " ")).rstrip(":").strip().lower()


def _clean_text(value: str | None) -> str | None:
    text = re.sub(r"\s+", " ", (value or "").replace("\xa0", " ")).strip()
    return text or None


def _clean_cnr(value: str | None) -> str | None:
    text = (value or "").strip().upper()
    return text if _CNR_RE.fullmatch(text) else None


def _find_cnr(text: str) -> str | None:
    match = _CNR_RE.search(text or "")
    return match.group(0).upper() if match else None


def _guess_case_number(cells: list[str]) -> str | None:
    for cell in cells:
        text = _clean_text(cell)
        if not text:
            continue
        if re.search(r"\b\d+/\d{4}\b", text) or re.search(r"\b[A-Z][A-Z0-9./ -]*\d+[/ -]\d{4}\b", text, re.I):
            return text
    for cell in cells:
        text = _clean_text(cell)
        if text and not text.isdigit() and not re.search(r"\b(view|sr no)\b", text, re.I):
            return text
    return None


def _guess_case_title(cells: list[str]) -> str | None:
    for cell in cells:
        text = _clean_text(cell)
        if text and re.search(r"\b(vs\.?|versus|v/s|v\.)\b", text, re.I):
            return text
    return None


def _split_parties(title: str | None) -> tuple[str | None, str | None]:
    if not title:
        return None, None
    parts = re.split(r"\s+(?:vs\.?|versus|v/s|v\.)\s+", title, maxsplit=1, flags=re.I)
    if len(parts) != 2:
        return None, None
    return _clean_text(parts[0]), _clean_text(parts[1])
