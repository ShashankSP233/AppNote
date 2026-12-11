"""Local, rule-based extraction of quotation fields from PDF/OCR text."""

from __future__ import annotations

import json
import re
import sys
from datetime import date


BUYER_PATTERN = re.compile(r"\bdharti\b|\byogayatan\b", re.I)
BUSINESS_PATTERN = re.compile(
    r"\b(private|pvt\.?|limited|ltd\.?|llp|industr(?:y|ies)|engineering|marine|rubber|products?|manufactur(?:er|ing)|chemical(?:s)?|textiles?|"
    r"traders?|trading|corporation|company|enterprises?|services?|fabricators?|"
    r"suppliers?|agencies|works|systems|solutions)\b|&\s*co\b", re.I,
)
NOISE_START = re.compile(
    r"^(quotation|quote|proforma|performa|invoice|tax invoice|estimate|offer|"
    r"to|from|date|dated|ref(?:erence)?|subject|sir|dear|gstin|gst|pan|phone|"
    r"mobile|email|address|page|www\.|http)", re.I,
)
GSTIN_RE = re.compile(r"\b(\d{2}[A-Z]{5}\d{4}[A-Z][A-Z0-9]Z[A-Z0-9])\b", re.I)
PAN_RE = re.compile(r"\b([A-Z]{5}\d{4}[A-Z])\b", re.I)
POSTAL_CODE_RE = re.compile(r"\b[1-9]\d{5}\b")
INDIAN_STATES = (
    "andhra pradesh", "arunachal pradesh", "assam", "bihar", "chhattisgarh", "goa", "gujarat",
    "haryana", "himachal pradesh", "jharkhand", "karnataka", "kerala", "madhya pradesh",
    "maharashtra", "manipur", "meghalaya", "mizoram", "nagaland", "odisha", "orissa", "punjab",
    "rajasthan", "sikkim", "tamil nadu", "telangana", "tripura", "uttar pradesh", "uttarakhand",
    "west bengal", "andaman and nicobar islands", "chandigarh", "dadra and nagar haveli",
    "daman and diu", "delhi", "jammu and kashmir", "ladakh", "lakshadweep", "puducherry",
)
ADDRESS_MARKER_RE = re.compile(
    r"\b(?:road|rd\.?|street|st\.?|lane|ln\.?|highway|hwy|pin\s*code|pincode|postal\s*code)\b|\b[1-9]\d{5}\b",
    re.I,
)
MONTHS = {
    "jan": 1, "feb": 2, "mar": 3, "apr": 4, "may": 5, "jun": 6,
    "jul": 7, "aug": 8, "sep": 9, "sept": 9, "oct": 10,
    "nov": 11, "dec": 12,
}
MONEY_RE = re.compile(
    r"(?<![A-Za-z0-9])(?:₹|rs\.?\s*|inr\s*)?\(?-?\s*"
    r"\d[\d,]*(?:\.\d{1,4})?\s*\)?\s*(?:/-|/=)?", re.I,
)
UNIT_RE = re.compile(
    r"^(nos?\.?|pcs?\.?|pieces?|sets?|units?|ltr|lit(?:re|er)s?|kgs?|kg|mt|"
    r"tons?|tonnes?|mtrs?|meters?|metres?|rm|sqm|cum|cbm|boxes?|packets?|"
    r"rolls?|pairs?|drums?|cans?|bags?|jobs?|lot|ls|each|ea|hrs?|hours?)$", re.I,
)
TOTAL_LINE = re.compile(
    r"^\s*(?:sub\s*-?\s*)?(?:total|grand\s*total|net|amount\s*in\s*words|"
    r"gst|cgst|sgst|igst|tax|round\s*off|discount|freight|packing|forwarding|"
    r"insurance|less|add|terms|bank|account|ifsc)\b", re.I,
)


def clean_text(value: str) -> str:
    value = str(value or "").replace("\r\n", "\n").replace("\r", "\n")
    value = value.replace("\u00a0", " ").replace("\u200b", "")
    value = value.replace("ﬁ", "fi").replace("ﬂ", "fl")
    value = re.sub(r"[\t\f\v ]+", " ", value)
    value = re.sub(r"\n[ ]+", "\n", value)
    return re.sub(r"\n{3,}", "\n\n", value).strip()


def amount(raw: str | None) -> float | None:
    if raw is None:
        return None
    value = str(raw).strip()
    if not value:
        return None
    negative = value.startswith("-") or (value.startswith("(") and value.endswith(")"))
    value = re.sub(r"(?i)rs\.?|inr|₹", "", value)
    value = value.replace("(", "").replace(")", "").replace("/-", "").replace("/=", "")
    value = re.sub(r"[^0-9.,]", "", value).replace(",", "")
    if not value or value.count(".") > 1:
        return None
    try:
        number = float(value)
    except ValueError:
        return None
    if not (number < 1e15):
        return None
    return -number if negative else number


def amount_tokens(line: str) -> list[float]:
    values = []
    for match in MONEY_RE.finditer(line):
        if line[match.end():].lstrip().startswith("%"):
            continue
        parsed = amount(match.group(0))
        if parsed is not None:
            values.append(parsed)
    return values


def valid_date(day: int, month: int, year: int) -> str | None:
    if year < 100:
        year += 2000 if year < 70 else 1900
    try:
        return date(year, month, day).isoformat()
    except ValueError:
        return None


def date_matches(text: str) -> list[str]:
    found = []
    for m in re.finditer(r"\b(\d{1,2})[\s./-]([A-Za-z]{3,9})[\s./-](\d{2,4})\b", text):
        month = MONTHS.get(m.group(2).lower()[:4], MONTHS.get(m.group(2).lower()[:3]))
        if month:
            result = valid_date(int(m.group(1)), month, int(m.group(3)))
            if result:
                found.append((m.start(), result))
    for m in re.finditer(r"\b(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})\b", text):
        result = valid_date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
        if result:
            found.append((m.start(), result))
    for m in re.finditer(r"\b(20\d{2})-(\d{2})-(\d{2})\b", text):
        result = valid_date(int(m.group(3)), int(m.group(2)), int(m.group(1)))
        if result:
            found.append((m.start(), result))
    found.sort()
    return [value for _, value in found]


def find_vendor(lines: list[str]) -> str | None:
    candidates: list[tuple[int, int, str]] = []
    buyer_start = next((index for index, line in enumerate(lines)
                        if re.search(r"details\s+of\s+buyer|buyer|billed\s*to|bill\s*to|consignee|shipped\s*to|ship\s*to", line, re.I)), None)
    header_limit = min(35, buyer_start) if buyer_start is not None else 20

    for index, line in enumerate(lines[:header_limit]):
        parts = [part.strip(" \t|:-") for part in line.split("|") if part.strip(" \t|:-")]
        # PDF text order sometimes splits a supplier's logotype into adjacent
        # fragments. Evaluate short adjacent groups, but never combine an
        # entire address/footer into a fake company name.
        phrases = list(parts)
        for start in range(len(parts)):
            for end in range(start + 2, min(len(parts), start + 4) + 1):
                phrases.append(" ".join(parts[start:end]))

        for phrase in phrases:
            trimmed = re.sub(r"\s+", " ", phrase).strip(" .,:;-|")
            if len(trimmed) < 4 or len(trimmed) > 85 or NOISE_START.search(trimmed):
                continue
            # Address lines often score highly because they contain multiple
            # words and appear directly below the letterhead. Never treat a
            # postal code, street, or clearly state-labelled address as a name.
            if ADDRESS_MARKER_RE.search(trimmed) or (("," in trimmed or POSTAL_CODE_RE.search(trimmed)) and re.search(
                r"\b(?:" + "|".join(re.escape(state) for state in INDIAN_STATES) + r")\b",
                trimmed, re.I,
            )):
                continue
            if BUYER_PATTERN.search(trimmed) or GSTIN_RE.search(trimmed) or PAN_RE.fullmatch(trimmed):
                continue
            if re.fullmatch(r"[\d\W]+", trimmed):
                continue
            # Reject isolated pieces of Dharti's full legal name when PDF
            # columns have separated the word "Dharti" from the suffix.
            if re.fullmatch(r"(?:dharti\s+)?infrastructure\s+limited(?:\s*\|\s*(?:dharti\s+)?infrastructure\s+limited)?", trimmed, re.I):
                continue
            if re.search(r"all types?|raw material|manufacturer|address|phone|mobile|email|gstin|quotation", trimmed, re.I):
                continue

            score = 25 - index
            if re.match(r"^m/s\.?\s*", trimmed, re.I):
                score += 120
                trimmed = re.sub(r"^m/s\.?\s*", "", trimmed, flags=re.I)
            if re.match(r"^(supplier|vendor|seller)\s*[:|-]", phrase, re.I):
                score += 110
                trimmed = re.sub(r"^(supplier|vendor|seller)\s*[:|-]\s*", "", trimmed, flags=re.I)
            if BUSINESS_PATTERN.search(trimmed):
                score += 60
            if len(trimmed.split()) >= 2:
                score += 12
            # A real letterhead name usually appears as one compact phrase.
            # Penalize duplicated PDF fragments and generic legal suffixes;
            # otherwise they can outrank the actual name (e.g. “Fortune Metal
            # Industries”) merely because they contain “Limited”.
            if len(set(re.findall(r"[a-z]+", trimmed.lower()))) < 2:
                score -= 35
            if re.fullmatch(r"(?:infrastructure|engineering|industrial|metal|steel)?\s*(?:private|pvt\.?|limited|ltd\.?)", trimmed, re.I):
                score -= 55
            if re.search(r"\b(dharti|yogayatan)\b", trimmed, re.I):
                score -= 250
            # Taglines tend to contain these descriptive words without naming
            # the company; a short registered/business name scores higher.
            if len(trimmed) > 60:
                score -= 20
            candidates.append((score, -index, trimmed.rstrip(".,; ")))

    if not candidates:
        return None
    return max(candidates)[2] or None


def find_vendor_city(lines: list[str], vendor: str | None) -> str | None:
    """Read the city from the supplier's nearby address, especially PIN/state lines."""
    buyer_start = next((index for index, line in enumerate(lines)
                        if re.search(r"details\s+of\s+buyer|buyer|billed\s*to|bill\s*to|consignee|shipped\s*to|ship\s*to", line, re.I)), len(lines))
    vendor_index = None
    if vendor:
        words = [word for word in re.findall(r"[a-z0-9]+", vendor.lower()) if len(word) >= 3]
        if words:
            matches = [(sum(word in line.lower() for word in words), -index, index)
                       for index, line in enumerate(lines[:buyer_start])]
            if matches and max(matches)[0] > 0:
                vendor_index = max(matches)[2]

    header_end = min(buyer_start, 35)
    if vendor_index is None:
        nearby = list(enumerate(lines[:min(header_end, 15)]))
    else:
        nearby = [(index, lines[index]) for index in range(max(0, vendor_index - 1), min(header_end, vendor_index + 9))]

    state_pattern = re.compile(r"\b(?:" + "|".join(re.escape(state) for state in INDIAN_STATES) + r")\b", re.I)
    address_rows = []
    for index, line in nearby:
        if re.search(r"buyer|consignee|bill\s*to|ship\s*to|customer", line, re.I):
            continue
        has_state = bool(state_pattern.search(line))
        has_postal = bool(POSTAL_CODE_RE.search(line))
        has_street = bool(re.search(r"\b(?:road|rd\.?|street|st\.?|lane|ln\.?|highway|hwy)\b", line, re.I))
        if has_postal or (has_state and (has_street or "," in line)):
            address_rows.append((0 if has_postal else 1, abs(index - (vendor_index or 0)), index, line))

    for _, _, _, line in sorted(address_rows):
        candidate = line
        # A city following a street label is a strong location signal:
        # "O.T. ROAD, BALASORE - 756001, ODISHA" -> "BALASORE".
        after_street = re.search(
            r"\b(?:road|rd\.?|street|st\.?|lane|ln\.?|highway|hwy)\b[\s,:|-]*([A-Za-z][A-Za-z .'-]{1,50})",
            candidate, re.I,
        )
        if after_street:
            candidate = after_street.group(1)
        candidate = POSTAL_CODE_RE.sub(" ", candidate)
        candidate = state_pattern.sub(" ", candidate)
        candidate = re.sub(r"(?i)\b(?:pin\s*code|pincode|postal\s*code|district|dist\.?|near|opposite|opp\.?)\b", " ", candidate)

        # Prefer the last comma-delimited address component before the state;
        # otherwise strip road/building remnants and use the final place words.
        components = [part.strip(" ,.-") for part in re.split(r"[,;|]", candidate) if part.strip(" ,.-")]
        usable = []
        for part in components:
            part = re.sub(r"\b(?:plot|plot\s*no|house|no|number|block|sector|phase|midc|industrial\s+area)\b", " ", part, flags=re.I)
            part = re.sub(r"\b\d+[A-Za-z/-]*\b", " ", part)
            part = re.sub(r"\s+", " ", part).strip(" ,.-")
            if part and re.search(r"[A-Za-z]", part) and not re.search(r"\b(?:road|street|lane|highway|market|nagar|colony|estate)\b", part, re.I):
                usable.append(part)
        if usable:
            picked = usable[-1]
        else:
            words = re.findall(r"[A-Za-z]+", candidate)
            words = [word for word in words if word.lower() not in {"road", "street", "lane", "highway", "plot", "house", "no", "block", "sector", "phase", "midc", "industrial", "area"}]
            picked = " ".join(words[-2:])
        picked = re.sub(r"\s+", " ", picked).strip(" ,.-")
        if len(picked) >= 3 and len(picked) <= 50 and not state_pattern.search(picked):
            return picked.title()
    return None


def find_gstin(text: str, vendor: str | None) -> str | None:
    lines = text.splitlines()
    vendor_words = [word for word in re.findall(r"[a-z0-9]+", (vendor or "").lower()) if len(word) > 3]
    vendor_line_index = None
    if vendor_words:
        vendor_line_index = max(
            ((sum(word in line.lower() for word in vendor_words), -index, index) for index, line in enumerate(lines[:50])),
            default=(0, 0, None),
        )[2]
        if vendor_line_index is not None and not any(word in lines[vendor_line_index].lower() for word in vendor_words):
            vendor_line_index = None
    buyer_marker = re.compile(r"details\s+of\s+buyer|buyer|billed\s*to|bill\s*to|consignee|shipped\s*to|ship\s*to|customer\s+details", re.I)
    buyer_sections = [index for index, line in enumerate(lines) if buyer_marker.search(line)]
    first_buyer_section = buyer_sections[0] if buyer_sections else None
    candidates = []
    for index, line in enumerate(lines):
        matches = list(GSTIN_RE.finditer(line))
        if not matches:
            continue
        # Do not include the following row in buyer context: GSTIN printed in
        # the supplier header often sits immediately above the “Details of
        # Buyer / Consignee” headings. Including the next row wrongly marks
        # the supplier GSTIN as belonging to the buyer.
        party_context = " ".join(lines[max(0, index - 1):index + 1])
        context = " ".join(lines[max(0, index - 2):min(len(lines), index + 3)])
        seller_context = re.search(r"supplier|vendor|seller|sold\s*by|from\s*[:|-]", context, re.I)
        buyer_context = buyer_marker.search(party_context) or re.search(r"purchaser|our\s+gst|company\s+gst", party_context, re.I)
        for match in matches:
            score = 0
            if seller_context:
                score += 80
            if re.search(r"gstin|gst\s*(?:no|number|#)", line, re.I):
                score += 5
            if vendor_words and any(word in context.lower() for word in vendor_words):
                score += 45
            if vendor_line_index is not None:
                score += max(0, 60 - abs(index - vendor_line_index) * 6)
            before_buyer_section = first_buyer_section is not None and index < first_buyer_section
            if first_buyer_section is not None:
                score += 35 if before_buyer_section else -35
            if buyer_context:
                score -= 180
            # In two-column quotations, the GST label/value can be on a line
            # or two after “Consignee”. Keep penalizing the buyer block until
            # another explicit supplier marker begins.
            last_buyer_marker = max((marker for marker in buyer_sections if marker <= index), default=None)
            if last_buyer_marker is not None and index - last_buyer_marker <= 8:
                intervening = " ".join(lines[last_buyer_marker:index + 1])
                if not re.search(r"supplier|vendor|seller|sold\s*by", intervening, re.I):
                    score -= 70
            score -= index * 0.001
            candidates.append((score, -index, match.group(1).upper(), bool(buyer_context)))
    # The seller's GSTIN is commonly in the letterhead, before the buyer and
    # consignee blocks. Prefer an unlabelled GSTIN in that header region over
    # any GSTIN within or after those blocks.
    if first_buyer_section is not None:
        supplier_header = [candidate for candidate in candidates
                           if -candidate[1] < first_buyer_section and not candidate[3]]
        if supplier_header:
            return max(supplier_header)[2]
    return max(candidates)[2] if candidates else None


def find_pan(text: str, gstin: str | None) -> str | None:
    # A GSTIN embeds the registered entity's PAN. The vendor GSTIN was
    # selected by party block above, so this is safer than taking the first PAN
    # label in a buyer/vendor invoice layout.
    if gstin:
        return gstin[2:12]
    lines = text.splitlines()
    for index, line in enumerate(lines):
        match = re.search(r"\bpan\s*(?:no\.?|number|#)?\s*[:|-]?\s*([A-Z]{5}\d{4}[A-Z])\b", line, re.I)
        context = " ".join(lines[max(0, index - 1):min(len(lines), index + 2)])
        if match and not re.search(r"buyer|purchaser|consignee|customer|bill\s*to|our\s+pan", context, re.I):
            return match.group(1).upper()
    for index, line in enumerate(lines):
        context = " ".join(lines[max(0, index - 1):min(len(lines), index + 2)])
        if re.search(r"buyer|purchaser|consignee|customer|bill\s*to|our\s+pan", context, re.I):
            continue
        for match in PAN_RE.finditer(line.upper()):
            candidate = match.group(1)
            # GSTIN embeds the PAN in characters 3–12. Don't mistake it for a
            # separately printed PAN unless it appears on a labelled PAN line.
            if gstin and candidate == gstin[2:12]:
                continue
            return candidate
    return None


def find_reference(lines: list[str]) -> str | None:
    label = re.compile(
        r"\b(?:quotation|quote|offer|proforma(?:\s+invoice)?|pro\s+forma|tax\s*invoice|invoice)"
        r"\s*(?P<key>no\.?|number|#|ref(?:erence)?)?(?![A-Z])", re.I,
    )
    stopwords = {
        "no", "number", "dated", "date", "ref", "reference", "original", "recipient", "copy",
        "description", "amount", "customer", "supplier", "buyer", "consignee", "tax", "gst",
    }

    def candidate(value: str, allow_alpha: bool = False) -> str | None:
        match = re.search(r"(?<![A-Z0-9])([A-Z0-9][A-Z0-9/_.-]{1,50})", value, re.I)
        if not match:
            return None
        token = match.group(1).rstrip(".,;)")
        if token.casefold() in stopwords or date_matches(token):
            return None
        # Identifiers generally contain digits or separators. This also avoids
        # taking nearby column headings such as "Dated" or "Original" as a ref.
        if not allow_alpha and not re.search(r"\d|[/_.-]", token):
            return None
        return token

    for index, line in enumerate(lines[:50]):
        for match in label.finditer(line):
            value = candidate(line[match.end():], allow_alpha=bool(match.group("key")))
            if value:
                return value
            # Many invoice PDFs print "Invoice No.   Dated" as the column header,
            # then put the actual number and date on the next row.
            if match.group("key"):
                for following in lines[index + 1:index + 3]:
                    value = candidate(following, allow_alpha=True)
                    if value:
                        return value
    return None


def find_doc_date(lines: list[str]) -> str | None:
    ranked = []
    for index, line in enumerate(lines[:70]):
        if not date_matches(line):
            continue
        if re.search(r"delivery|dispatch|despatch|required by|valid until|validity up to", line, re.I):
            continue
        score = 0
        if re.search(r"quotation|quote|offer|proforma|invoice|dated|\bdate\b", line, re.I):
            score += 10
        if re.search(r"delivery|dispatch|despatch", " ".join(lines[max(0, index - 1):index + 2]), re.I):
            score -= 15
        ranked.append((score, -index, date_matches(line)[0]))
    return max(ranked)[2] if ranked else None


def find_period(lines: list[str], labels: str, is_validity: bool = False):
    candidates = []
    period = re.compile(r"\b(\d{1,3})\s*(?:-|to|–|—)\s*(\d{1,3})\s*(days?|weeks?|months?)\b|\b(\d{1,3})\s*(days?|weeks?|months?)\b", re.I)
    for index, line in enumerate(lines):
        if not re.search(labels, line, re.I):
            continue
        match = period.search(line)
        if not match:
            continue
        if match.group(1):
            value, unit = int(match.group(2)), match.group(3).lower()
        else:
            value, unit = int(match.group(4)), match.group(5).lower()
        days = value * (7 if unit.startswith("week") else 30 if unit.startswith("month") else 1)
        candidates.append((index, days, line.strip()))
    if candidates:
        _, days, evidence = candidates[0]
        return days, evidence
    if not is_validity:
        for line in lines:
            if re.search(labels, line, re.I) and re.search(r"ready stock|ex[ -]?stock|immediate|readily available", line, re.I):
                return 0, line.strip()
        matching = next((line.strip() for line in lines if re.search(labels, line, re.I)), None)
        return None, matching
    return None, None


def parse_payment(lines: list[str]):
    relevant = [line.strip() for line in lines if re.search(r"payment|advance|credit|retention|pdc|against delivery|against invoice", line, re.I)]
    scope = " ".join(relevant)
    advance = None
    m = re.search(r"(\d{1,3}(?:\.\d+)?)\s*%\s*(?:payment\s*)?(?:as\s*)?advance|advance\s*(?:of\s*)?(\d{1,3}(?:\.\d+)?)\s*%", scope, re.I)
    if m:
        value = float(m.group(1) or m.group(2))
        if 0 <= value <= 100:
            advance = value
    elif re.search(r"100\s*%\s*(?:payment\s*)?(?:against|before|along\s*with)\s*(?:po|purchase order|proforma|performa)", scope, re.I):
        advance = 100

    credit = None
    m = re.search(r"(?:net\s*)?(\d{1,3})\s*days?\s*(?:credit|from\s*(?:invoice|delivery|receipt))|credit\s*(?:period\s*)?(?:of\s*)?(\d{1,3})\s*days?", scope, re.I)
    if m:
        credit = int(m.group(1) or m.group(2))
    retention = None
    m = re.search(r"(\d{1,3}(?:\.\d+)?)\s*%\s*retention|retention\s*(?:of\s*)?(\d{1,3}(?:\.\d+)?)\s*%", scope, re.I)
    if m:
        value = float(m.group(1) or m.group(2))
        if 0 <= value <= 100:
            retention = value
    return advance, credit, retention, "; ".join(relevant) or None


def find_gst_rate(text: str):
    cgst = re.search(r"c\.?\s*gst\s*@?\s*(\d{1,2}(?:\.\d+)?)\s*%", text, re.I)
    sgst = re.search(r"s\.?\s*gst\s*@?\s*(\d{1,2}(?:\.\d+)?)\s*%", text, re.I)
    igst = re.search(r"i\.?\s*gst\s*@?\s*(\d{1,2}(?:\.\d+)?)\s*%", text, re.I)
    if igst:
        return float(igst.group(1)), []
    if cgst and sgst:
        return round(float(cgst.group(1)) + float(sgst.group(1)), 2), []
    if cgst:
        return round(float(cgst.group(1)) * 2, 2), []
    rates = {float(x) for x in re.findall(r"\b(?:gst|tax)\s*@?\s*(\d{1,2}(?:\.\d+)?)\s*%", text, re.I)}
    if len(rates) == 1:
        return rates.pop(), []
    if len(rates) > 1:
        return None, ["Multiple tax rates appear in the quotation. Check GST by line before confirming."]
    return None, []


def find_totals(lines: list[str]):
    basic_candidates = []
    grand_candidates = []
    generic_totals = []
    tax_totals = []
    tax_components = []
    total_warnings = []
    for index, line in enumerate(lines):
        low = line.lower()
        values = amount_tokens(line)
        if not values:
            continue
        value = values[-1]
        header_context = " ".join(lines[max(0, index - 4):index]).lower()
        tax_table_total = (
            re.search(r"\btotal\b", low)
            and len(values) >= 3
            and re.search(r"\bhsn(?:\s*/\s*sac)?\b", header_context)
            and "taxable" in header_context
            and "cgst" in header_context
            and "sgst" in header_context
        )
        if tax_table_total:
            # In an HSN tax summary, the Total row is ordered Taxable, CGST,
            # SGST, Total Tax. These are all printed values; keep the first and
            # last instead of mistaking the tax total for the basic or grand total.
            basic_candidates.append((12, index, values[0]))
            tax_totals.append((12, index, values[-1]))
            continue
        if re.search(r"grand\s*total|net\s*(?:payable|amount)|total\s*(?:amount|value)(?:\s*(?:after|including|incl\.?|inclusive of)\s*(?:gst|tax))?|amount\s*payable|invoice total|total\s*(?:after|including|incl\.?|inclusive of)\s*(?:gst|tax)", low):
            grand_candidates.append((10, index, value))
        elif re.search(r"taxable\s*(?:value|amount)|total\s*taxable|total\s*before\s*tax|sub\s*-?\s*total|total\s*basic|basic\s*(?:value|amount)", low) and not re.search(r"\b(?:cgst|sgst|igst|gst)\b", low):
            # “Taxable” is the basic amount before GST. Do not filter it out
            # just because its spelling begins with “tax”.
            basic_candidates.append((8, index, value))
        elif re.search(r"\btotal\b", low) and not re.search(r"\b(?:cgst|sgst|igst|gst|tax|grand|net|invoice)\b", low):
            generic_totals.append((3, index, value))
        elif re.search(r"\b(?:cgst|sgst|igst|gst|tax)\b", low):
            if re.search(r"(?:total\s*(?:gst|tax)|(?:gst|tax)\s*total)", low):
                tax_totals.append((10, index, value))
            elif re.search(r"\b(?:cgst|sgst|igst)\b", low):
                # Ignore item-table rows carrying both a tax rate and amount;
                # the summary tax rows normally contain a single amount.
                if len(values) == 1:
                    tax_components.append((index, value))
            else:
                if len(values) == 1:
                    tax_totals.append((1, index, value))

    basic = max(basic_candidates)[2] if basic_candidates else None
    grand = max(grand_candidates)[2] if grand_candidates else None
    tax = max(tax_totals)[2] if tax_totals else None
    if tax is None and tax_components:
        tax = round(sum(value for _, value in tax_components), 2)
    if grand is None and basic is not None and tax is not None:
        expected_grand = round(basic + tax, 2)
        matching_generic = [entry for entry in generic_totals if abs(entry[2] - expected_grand) <= max(2, expected_grand * 0.01)]
        if matching_generic:
            grand = max(matching_generic)[2]
    if basic is None and generic_totals:
        if grand is not None:
            basic = max(generic_totals)[2]
        else:
            total_warnings.append("A total is printed without a clear basic or grand-total label. It was left for manual review.")
    return basic, tax, grand, total_warnings


def find_gst_treatment(lines: list[str], basic: float | None, tax: float | None,
                       grand: float | None, gst_rate: float | None) -> str:
    text = " ".join(lines[:120])
    if re.search(r"\b(?:gst|tax(?:es)?)\s*(?:is\s*)?(?:included|inclusive|incl\.?\s*(?:of\s*)?(?:gst|tax))\b|\binclusive\s+of\s+(?:gst|tax(?:es)?)\b", text, re.I):
        return "included"
    if re.search(r"\b(?:gst|tax(?:es)?)\s*(?:is\s*)?(?:extra|excluded|exclusive|additional)\b|\b(?:plus|\+)\s*gst\b", text, re.I):
        return "exclusive"
    if basic is not None and grand is not None:
        expected_tax = tax if tax is not None else (basic * gst_rate / 100 if gst_rate is not None else None)
        if expected_tax is not None and abs(grand - basic - expected_tax) <= max(2, grand * 0.005):
            return "included"
        if abs(grand - basic) <= max(1, grand * 0.002):
            return "exclusive"
    return "unknown"


def split_cells(line: str) -> list[str]:
    if "|" in line:
        return [part.strip() for part in re.split(r"\s*\|\s*", line.strip().strip("|"))]
    return [part.strip() for part in re.split(r"\t+|\s{2,}", line.strip())]


def number_cell(value: str) -> float | None:
    value = re.sub(r"\b(?:qty|quantity|nos?|pcs?)\b", "", value, flags=re.I).strip()
    return amount(value)


def parse_quantity_cell(value: str) -> tuple[float | None, str | None]:
    match = re.search(r"^\s*([\d,.]+)\s*([A-Za-z]+)?", value or "")
    if not match:
        return number_cell(value), None
    unit = match.group(2)
    return number_cell(match.group(1)), unit if unit and UNIT_RE.fullmatch(unit) else None


def parse_items(lines: list[str]):
    items = []
    warnings = []
    header = None
    header_index = -1
    for index, line in enumerate(lines):
        cells = split_cells(line)
        text = " ".join(cells).lower()
        description_header = re.compile(r"description|particulars|item details|item name|name\s+of\s+(?:the\s+)?(?:product|item|goods)|product\s*/\s*service", re.I)
        if description_header.search(text) and re.search(r"qty|quantity", text) and re.search(r"rate|price", text):
            header = {"gst_rates": []}
            for col in range(len(cells)):
                if description_header.search(" ".join(cells[col:col + 4])):
                    header["description"] = col
                    break
            current_tax_heading = None
            for col, cell in enumerate(cells):
                value = cell.lower()
                if description_header.search(value):
                    header["description"] = col
                elif re.search(r"qty|quantity", value):
                    header["quantity"] = col
                # A common supplier header is “Rate / UoM”. It names the rate
                # column even though it also contains “UoM”; use independent
                # checks so one label cannot hide the other.
                if re.search(r"\b(?:unit|uom|unit of measure)\b", value) and not re.search(r"rate|unit price|price", value):
                    header["unit"] = col
                if re.search(r"rate|unit price|price", value):
                    header["rate"] = col
                if re.search(r"\b(?:hsn|sac)(?:\s*/\s*(?:hsn|sac))?\b", value):
                    header["hsn"] = col
                adjacent_taxable_header = value.strip() == "taxable" and col + 1 < len(cells) and cells[col + 1].strip().lower() in {"value", "amount"}
                if re.search(r"taxable\s*(?:value|amount)|amount\s*before\s*tax", value) or adjacent_taxable_header:
                    header["amount"] = col
                elif "amount" in value and "amount" not in header:
                    header["amount"] = col
                if re.search(r"\b(cgst|sgst|igst)\b", value):
                    current_tax_heading = value
                if re.search(r"(?:c|s|i)?gst.*%|tax\s*rate", value) or (value.strip() == "%" and current_tax_heading):
                    header["gst_rates"].append(col)
                    current_tax_heading = None
            header_index = index
            break

    def add_item(line_no, description, qty, unit, rate, total, gst_rate=None, amount_derived=False, hsn=None):
        description = re.sub(r"\s+", " ", description or "").strip(" .:-")
        if not description or len(description) < 2 or re.fullmatch(r"[\d.,/-]+", description):
            return
        hsn_match = re.search(r"(?<!\d)(\d{2,8})(?!\d)", str(hsn or ""))
        hsn = hsn_match.group(1) if hsn_match else None
        if total is None and rate is None:
            return
        if qty is not None and rate is not None and total is not None:
            expected = round(qty * rate, 2)
            reconciled = abs(expected - total) <= max(1.0, abs(total) * 0.01)
        else:
            reconciled = False
        if not reconciled:
            warnings.append(f'Line "{description[:40]}": check the read quantity, rate and amount against the quotation.')
        items.append({
            "line_no": line_no or len(items) + 1,
            "description": description,
            "hsn_sac": hsn,
            "quantity": qty,
            "unit": unit or "Nos",
            "rate": rate,
            "amount": total,
            "gst_rate": gst_rate,
            "reconciled": reconciled,
            "needs_review": not reconciled,
            "amount_derived": amount_derived,
        })

    if header and header_index >= 0:
        for line in lines[header_index + 1:]:
            if TOTAL_LINE.search(line):
                if re.search(r"grand\s*total|sub\s*-?\s*total|\btotal\b", line, re.I):
                    break
                continue
            cells = split_cells(line)
            if len(cells) < 3:
                continue
            def get(key):
                pos = header.get(key)
                return cells[pos] if pos is not None and pos < len(cells) else ""
            desc = get("description")
            if not desc:
                continue
            serial = cells[0] if cells and re.fullmatch(r"\d{1,3}[.)]?", cells[0]) else ""
            line_no = int(re.sub(r"\D", "", serial)) if serial else None
            qty, qty_unit = parse_quantity_cell(get("quantity"))
            unit = get("unit") or None
            if unit and number_cell(unit) is not None:
                unit = None
            unit = unit or qty_unit
            rate = number_cell(get("rate"))
            total = number_cell(get("amount"))
            hsn = get("hsn")
            amount_derived = False
            gst_parts = [number_cell(cells[pos]) for pos in header.get("gst_rates", []) if pos < len(cells)]
            gst_parts = [part for part in gst_parts if part is not None]
            gst_rate = round(sum(gst_parts), 2) if gst_parts else None
            if qty is None and len(cells) >= 5:
                # Some supplier PDFs label the quantity as "Nos." or place it
                # in a narrow column that the text extractor joins to its unit.
                for pos in range(1, len(cells) - 2):
                    candidate = number_cell(cells[pos])
                    if candidate is not None and candidate > 0 and candidate < 1e7 and UNIT_RE.fullmatch(cells[pos + 1]):
                        qty, unit = candidate, cells[pos + 1]
                        break
            if "amount" not in header and qty is not None and rate is not None:
                total = round(qty * rate, 2)
                amount_derived = True
            add_item(line_no, desc, qty, unit, rate, total, gst_rate, amount_derived, hsn)
        serials = [item["line_no"] for item in items if isinstance(item.get("line_no"), int)]
        if len(serials) > 1:
            missing = sorted((set(range(1, max(serials) + 1)) - set(serials)) if min(serials) > 1
                             else (set(range(min(serials), max(serials) + 1)) - set(serials)))
            if missing:
                warnings.append("Possible skipped quotation item(s): serial number(s) " + ", ".join(map(str, missing)) + ". Check every page of the item table.")
        elif len(serials) == 1 and serials[0] > 1:
            warnings.append(f"The first captured quotation item is numbered {serials[0]}; earlier item(s) may have been skipped. Check every page of the item table.")
        return items, warnings

    # Conservative fallback for text extractions that lost the table header.
    for line in lines:
        if TOTAL_LINE.search(line):
            continue
        cells = split_cells(line)
        if len(cells) < 4:
            continue
        serial = cells[0] if re.fullmatch(r"\d{1,3}[.)]?", cells[0]) else ""
        if not serial:
            continue
        line_no = int(re.sub(r"\D", "", serial)) if serial else None
        if serial:
            cells = cells[1:]
        qty = unit = None
        if len(cells) >= 4 and UNIT_RE.fullmatch(cells[-3]):
            qty = number_cell(cells[-4])
            unit = cells[-3]
            rate, total = number_cell(cells[-2]), number_cell(cells[-1])
            description_cells = cells[:-4]
            hsn_cells = description_cells
        else:
            values = [(i, number_cell(c)) for i, c in enumerate(cells)]
            values = [(i, v) for i, v in values if v is not None]
            if len(values) < 3:
                continue
            (ri, rate), (ti, total) = values[-2], values[-1]
            if ti <= ri:
                continue
            description_cells = cells[:ri]
            hsn_cells = description_cells
        hsn = next((match.group(1) for cell in hsn_cells
                    if (match := re.search(r"(?<!\d)(\d{4,8})(?!\d)", cell))), None)
        description = " ".join(cell for cell in description_cells if not hsn or hsn not in cell)
        add_item(line_no, description, qty, unit, rate, total, hsn=hsn)
    return items, warnings


def parse_quotation(raw_text: str, source: str = "pdf_text") -> dict:
    text = clean_text(raw_text)
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    if len(text) < 30:
        return {
            "ok": False, "source": source, "confidence": 0, "fields": {}, "items": [],
            "warnings": ["The document produced almost no readable text. Enter the figures by hand against the attached copy."],
        }

    vendor = find_vendor(lines)
    vendor_city = find_vendor_city(lines, vendor)
    gstin = find_gstin(text, vendor)
    pan = find_pan(text, gstin)
    ref = find_reference(lines)
    quotation_date = find_doc_date(lines)
    validity, _ = find_period(lines, r"valid(?:ity)?", is_validity=True)
    delivery, delivery_text = find_period(lines, r"deliver|dispatch|despatch|lead\s*time|completion|supply\s*within")
    advance, credit, retention, payment_text = parse_payment(lines)
    gst_rate, warnings = find_gst_rate(text)
    if len(GSTIN_RE.findall(text)) > 1:
        warnings.append("More than one GSTIN appears in the document. The supplier-side GSTIN was selected; verify it before confirming.")
    basic, tax, grand, total_warnings = find_totals(lines)
    warnings.extend(total_warnings)
    items, item_warnings = parse_items(lines)
    warnings.extend(item_warnings)
    item_rates = {item["gst_rate"] for item in items if item.get("gst_rate") is not None}
    if gst_rate is None and len(item_rates) == 1:
        gst_rate = item_rates.pop()
    elif len(item_rates) > 1:
        warnings.append("Different GST rates were found across quotation items. Check the GST rate on each line.")
    gst_treatment = find_gst_treatment(lines, basic, tax, grand, gst_rate)

    item_sum = round(sum(float(item["amount"] or 0) for item in items), 2) if items else None
    if item_sum is not None and basic is not None and abs(item_sum - basic) > max(2, basic * 0.01):
        warnings.append(f"The line items add up to {item_sum:.2f}, but the printed basic total reads {basic:.2f}. Check for a missed or misread line.")

    if gstin and pan and gstin[2:12] != pan:
        warnings.append(f"The separately printed PAN ({pan}) differs from the PAN embedded in the GSTIN ({gstin[2:12]}). Check both values.")
    if vendor is None:
        warnings.append("No supplier name could be identified without guessing. Enter it from the quotation.")
    if not items:
        warnings.append("No line items could be mapped reliably. Add them by hand against the attached copy.")

    fields = {
        "vendor_name": vendor,
        "vendor_city": vendor_city,
        "vendor_gstin": gstin,
        "vendor_pan": pan,
        "quotation_ref": ref,
        "quotation_date": quotation_date,
        "validity_days": validity,
        "delivery_days": delivery,
        "delivery_text": delivery_text,
        "delivery_basis": None,
        "advance_percent": advance,
        "credit_days": credit,
        "retention_percent": retention,
        "payment_terms_text": payment_text,
        "gst_rate": gst_rate,
        "gst_treatment": gst_treatment,
        "quoted_basic": basic,
        "quoted_total": grand,
    }

    captured = sum(value is not None and value != "" for value in fields.values())
    reconciled_items = sum(item["reconciled"] for item in items)
    score = min(50, captured * 5) + min(25, len(items) * 5)
    if items and reconciled_items == len(items):
        score += 15
    if item_sum is not None and basic is not None and abs(item_sum - basic) <= max(2, basic * 0.01):
        score += 10
    if source == "ocr":
        score = round(score * 0.8)

    return {
        "ok": True,
        "source": source,
        "confidence": min(100, score),
        "fields": fields,
        "items": items,
        "warnings": warnings,
    }


def main() -> None:
    payload = json.load(sys.stdin)
    result = parse_quotation(payload.get("text", ""), payload.get("source", "pdf_text"))
    json.dump(result, sys.stdout, ensure_ascii=False, separators=(",", ":"))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:  # Keep stdout clean for the Node JSON adapter.
        print(f"quotation parser error: {type(error).__name__}: {error}", file=sys.stderr)
        sys.exit(1)
