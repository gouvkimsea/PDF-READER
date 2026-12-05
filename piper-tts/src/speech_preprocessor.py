"""Modular, context-aware text preprocessing engine for natural offline Piper TTS."""

from __future__ import annotations

import re
from dataclasses import asdict, dataclass, field
from typing import Literal, Optional


UrlMode = Literal["summary", "full"]
CodeMode = Literal["natural", "literal"]
TableMode = Literal["structured", "compact"]


@dataclass(frozen=True)
class PreprocessorConfig:
    """Per-category configuration toggles for modular speech normalization."""

    enabled: bool = True
    urls_and_emails: bool = True
    tables: bool = True
    programming_code: bool = True
    headings_and_subheadings: bool = True
    bullet_points: bool = True
    dates_and_times: bool = True
    math_expressions: bool = True
    numbers_and_currency: bool = True
    technical_terminology: bool = True
    abbreviations: bool = True
    url_mode: UrlMode = "summary"
    code_mode: CodeMode = "natural"
    table_mode: TableMode = "structured"

    def fingerprint(self) -> str:
        items = sorted(asdict(self).items())
        return "|".join(f"{k}={v}" for k, v in items)


@dataclass(frozen=True)
class PreprocessContext:
    """Optional document structure hints preserving non-prose context accurately."""

    is_heading: Optional[bool] = None
    is_list_item: Optional[bool] = None
    is_table_row: Optional[bool] = None
    is_code_block: Optional[bool] = None
    table_headers: Optional[tuple[str, ...]] = None


@dataclass(frozen=True)
class PreprocessedResult:
    """Holds original unaltered text separately alongside normalized speech output."""

    original_text: str
    spoken_text: str
    applied_rules: list[str] = field(default_factory=list)
    detected_kind: str = "prose"


_MONTH_NAMES = {
    1: "January",
    2: "February",
    3: "March",
    4: "April",
    5: "May",
    6: "June",
    7: "July",
    8: "August",
    9: "September",
    10: "October",
    11: "November",
    12: "December",
}

_MONTH_ABBREVS = {
    "jan": "January",
    "feb": "February",
    "mar": "March",
    "apr": "April",
    "aug": "August",
    "sept": "September",
    "sep": "September",
    "oct": "October",
    "nov": "November",
    "dec": "December",
}

_KNOWN_ACRONYMS = frozenset(
    {
        "PDF",
        "OCR",
        "AI",
        "API",
        "TTS",
        "CPU",
        "GPU",
        "RAM",
        "SSD",
        "USB",
        "URL",
        "HTTP",
        "HTTPS",
        "HTML",
        "CSS",
        "SQL",
        "JSON",
        "YAML",
        "REST",
        "ONNX",
        "WAV",
        "PCM",
        "UI",
        "CLI",
        "USA",
        "UK",
    }
)

_URL_RE = re.compile(r"\b(https?://[^\s<>()\"']+)", re.IGNORECASE)
_EMAIL_RE = re.compile(r"\b([A-Za-z0-9._%+-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b")
_ISO_DATE_RE = re.compile(r"\b((?:19|20)\d{2})-(0?[1-9]|1[0-2])-(0?[1-9]|[12]\d|3[01])\b")
_SLASH_DATE_RE = re.compile(r"\b(0?[1-9]|[12]\d|3[01])/(0?[1-9]|[12]\d|3[01])/((?:19|20)\d{2})\b")
_MONTH_ABBR_DATE_RE = re.compile(
    r"\b(Jan|Feb|Mar|Apr|Aug|Sept?|Oct|Nov|Dec)\.?\s+(\d{1,2})(?:,\s*((?:19|20)\d{2}))?\b",
    re.IGNORECASE,
)
_TIME_HMS_RE = re.compile(r"\b([01]?\d|2[0-3]):([0-5]\d):([0-5]\d)\b")
_TIME_HM_AP_RE = re.compile(r"\b(1[0-2]|0?[1-9]):([0-5]\d)\s*(a\.?m\.?|p\.?m\.?)(?!\w)", re.IGNORECASE)
_TIME_24H_RE = re.compile(r"\b(1[3-9]|2[0-3]):([0-5]\d)\b")

_CURRENCY_RE = re.compile(r"([€£$])\s*(\d{1,3}(?:,\d{3})*|\d+)(?:\.(\d{2}))?\b")
_RANGE_NUM_RE = re.compile(r"\b(\d+(?:\.\d+)?)(?:–|-(?!\s)|\s+–\s+)(\d+(?:\.\d+)?)\b")
_SIGNED_NEG_RE = re.compile(r"(?:(?<=^)|(?<=[\s(,=]))-(\d+(?:\.\d+)?)\b")
_VERSION_RE = re.compile(r"\bv(\d+\.\d+(?:\.\d+)*)\b")

_FRACTIONS = {
    "1/2": "one half",
    "1/3": "one third",
    "2/3": "two thirds",
    "1/4": "one quarter",
    "3/4": "three quarters",
}
_FRACTION_RE = re.compile(r"\b(1/2|1/3|2/3|1/4|3/4)\b")

_TECH_UNITS = (
    (re.compile(r"(\d+(?:\.\d+)?)\s*kHz\b", re.IGNORECASE), r"\1 kilohertz"),
    (re.compile(r"(\d+(?:\.\d+)?)\s*MHz\b"), r"\1 megahertz"),
    (re.compile(r"(\d+(?:\.\d+)?)\s*GHz\b"), r"\1 gigahertz"),
    (re.compile(r"(\d+(?:\.\d+)?)\s*Hz\b"), r"\1 hertz"),
    (re.compile(r"(\d+(?:\.\d+)?)\s*ms\b"), r"\1 milliseconds"),
    (re.compile(r"(\d+(?:\.\d+)?)\s*(?:µs|us)\b"), r"\1 microseconds"),
    (re.compile(r"(\d+(?:\.\d+)?)\s*MiB\b"), r"\1 mebibytes"),
    (re.compile(r"(\d+(?:\.\d+)?)\s*GiB\b"), r"\1 gibibytes"),
    (re.compile(r"(\d+(?:\.\d+)?)\s*GB\b"), r"\1 gigabytes"),
    (re.compile(r"(\d+(?:\.\d+)?)\s*MB\b"), r"\1 megabytes"),
    (re.compile(r"(\d+(?:\.\d+)?)\s*KB\b"), r"\1 kilobytes"),
    (re.compile(r"(\d+(?:\.\d+)?)\s*Mbps\b", re.IGNORECASE), r"\1 megabits per second"),
    (re.compile(r"(\d+(?:\.\d+)?)\s*°\s*([CFcf])\b"), None),
    (re.compile(r"(\d+(?:\.\d+)?)\s*°"), r"\1 degrees"),
)

_TECH_TERMS = (
    (re.compile(r"\bONNX\b"), "on ex"),
    (re.compile(r"\bPyTorch\b"), "pie torch"),
    (re.compile(r"\bstdin\b"), "standard in"),
    (re.compile(r"\bstdout\b"), "standard out"),
    (re.compile(r"\bstderr\b"), "standard error"),
    (re.compile(r"\bkubectl\b", re.IGNORECASE), "cube control"),
    (re.compile(r"\bnginx\b", re.IGNORECASE), "engine x"),
    (re.compile(r"\blocalhost\b"), "local host"),
)

_ABBREV_RULES = (
    (re.compile(r"\bDr\.\s+", re.IGNORECASE), "Doctor "),
    (re.compile(r"\bMr\.\s+", re.IGNORECASE), "Mister "),
    (re.compile(r"\bMrs\.\s+", re.IGNORECASE), "Misses "),
    (re.compile(r"\bProf\.\s+", re.IGNORECASE), "Professor "),
    (re.compile(r"\bSr\.\b", re.IGNORECASE), "Senior"),
    (re.compile(r"\bJr\.\b", re.IGNORECASE), "Junior"),
    (re.compile(r"\bGen\.\s+", re.IGNORECASE), "General "),
    (re.compile(r"\bCol\.\s+", re.IGNORECASE), "Colonel "),
    (re.compile(r"\bCapt\.\s+", re.IGNORECASE), "Captain "),
    (re.compile(r"\bLt\.\s+", re.IGNORECASE), "Lieutenant "),
    (re.compile(r"\bSgt\.\s+", re.IGNORECASE), "Sergeant "),
    (re.compile(r"\bRev\.\s+", re.IGNORECASE), "Reverend "),
    # Context-aware St.: "St. Jude" -> Saint Jude vs "Main St." -> Main Street
    (re.compile(r"\bSt\.\s+(?=[A-Z][a-z])"), "Saint "),
    (re.compile(r"(?<=[A-Za-z]\s)\bSt\.(?=$|[,;!?\s])"), "Street"),
    (re.compile(r"\bAve\.(?=$|[,;!?\s])"), "Avenue"),
    (re.compile(r"\bBlvd\.(?=$|[,;!?\s])"), "Boulevard"),
    (re.compile(r"\be\.g\.,?\s*", re.IGNORECASE), "for example, "),
    (re.compile(r"\bi\.e\.,?\s*", re.IGNORECASE), "that is, "),
    (re.compile(r"\bw\.r\.t\.?\s+", re.IGNORECASE), "with respect to "),
    (re.compile(r"\bi\.i\.d\.", re.IGNORECASE), "independent and identically distributed"),
    (re.compile(r"\bet\s+al\.", re.IGNORECASE), "et al"),
    (re.compile(r"\bcf\.\s+", re.IGNORECASE), "compare "),
    (re.compile(r"\bresp\.", re.IGNORECASE), "respectively"),
    (re.compile(r"\bvs\.?\s+", re.IGNORECASE), "versus "),
    (re.compile(r"\betc\.", re.IGNORECASE), "etcetera"),
    (re.compile(r"\bapprox\.?\s+", re.IGNORECASE), "approximately "),
    (re.compile(r"\bFigs\.\s*(\d+\s*[–-]\s*\d+|\d+)", re.IGNORECASE), r"Figures \1"),
    (re.compile(r"\bFig\.\s*(\d+)", re.IGNORECASE), r"Figure \1"),
    (re.compile(r"\bEqs\.\s*\(?(\d+)\)?", re.IGNORECASE), r"Equations \1"),
    (re.compile(r"\bEq\.\s*\(?(\d+)\)?", re.IGNORECASE), r"Equation \1"),
    (re.compile(r"\bTab\.\s*(\d+)", re.IGNORECASE), r"Table \1"),
    (re.compile(r"\bThm\.\s*(\d+)", re.IGNORECASE), r"Theorem \1"),
    (re.compile(r"\bDef\.\s*(\d+)", re.IGNORECASE), r"Definition \1"),
    (re.compile(r"\bAlg\.\s*(\d+)", re.IGNORECASE), r"Algorithm \1"),
    (re.compile(r"\b(?:Sec|Sect)\.\s*(\d+(?:\.\d+)*)", re.IGNORECASE), r"Section \1"),
    (re.compile(r"\b(?:Ch|Chap)\.\s*(\d+)", re.IGNORECASE), r"Chapter \1"),
    (re.compile(r"\bRef\.\s*\[?(\d+)\]?", re.IGNORECASE), r"Reference \1"),
    (re.compile(r"\bNo\.\s*(\d+)", re.IGNORECASE), r"Number \1"),
    (re.compile(r"\bVol\.\s*(\d+)", re.IGNORECASE), r"Volume \1"),
    (re.compile(r"\bpp\.\s*(\d+)\s*[–-]\s*(\d+)", re.IGNORECASE), r"pages \1 to \2"),
    (re.compile(r"\bpp\.\s*(\d+)", re.IGNORECASE), r"pages \1"),
    (re.compile(r"\bp\.\s*(\d+)", re.IGNORECASE), r"page \1"),
    (re.compile(r"\ba\.m\.", re.IGNORECASE), "AM"),
    (re.compile(r"\bp\.m\.", re.IGNORECASE), "PM"),
)

_CODE_LINE_HINT_RE = re.compile(
    r"(?:`[^`]+`|\b(?:def|class|const|let|var|import|from|return|async|await|function)\b|"
    r"[A-Za-z_][A-Za-z0-9_]*\([^)]*\)|===|!==|=>|::|--[a-z][a-z0-9-]*)"
)
_CAMEL_CASE_RE = re.compile(r"\b([a-z]+[A-Z][A-Za-z0-9]*)\b")
_SNAKE_CASE_RE = re.compile(r"\b([a-z]+(?:_[a-z0-9]+)+)\b")


def _expand_camel_case(ident: str) -> str:
    spaced = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", ident)
    return spaced.lower()


def _looks_like_table_row(text: str) -> bool:
    stripped = text.strip()
    if "\t" in stripped:
        return len([c for c in stripped.split("\t") if c.strip()]) >= 2
    if stripped.count("|") >= 2 or (
        stripped.startswith("|") and stripped.endswith("|") and "|" in stripped[1:-1]
    ):
        return True
    return False


def _looks_like_code(text: str) -> bool:
    return bool(_CODE_LINE_HINT_RE.search(text))


def _looks_like_bullet(text: str) -> bool:
    return bool(re.match(r"^(?:[•▪◦●■◆▶➤*-]\s+|\(\d+\)\s+|\([a-zA-Z]\)\s+)", text.strip()))


def _looks_like_heading(text: str) -> bool:
    s = text.strip()
    if s.startswith("#"):
        return True
    if re.match(r"^\d+(?:\.\d+)+\s+[A-Z]", s) and len(s) <= 100:
        return True
    letters = re.sub(r"[^A-Za-z]", "", s)
    if len(letters) >= 8 and letters.isupper() and " " in s and not s.endswith((".", "!", "?")):
        return True
    return False


class SpeechPreprocessor:
    """Modular, context-aware preprocessing pipeline executed before Piper phonemization."""

    def __init__(self, config: Optional[PreprocessorConfig] = None) -> None:
        self.config = config or PreprocessorConfig()

    def process(
        self,
        raw_text: str,
        context: Optional[PreprocessContext] = None,
    ) -> PreprocessedResult:
        original = raw_text
        if not self.config.enabled or not raw_text or not raw_text.strip():
            return PreprocessedResult(
                original_text=original,
                spoken_text=raw_text.strip() if raw_text else "",
                applied_rules=[],
                detected_kind="prose",
            )

        ctx = context or PreprocessContext()
        text = raw_text.strip()
        applied: list[str] = []
        detected_kind = "prose"

        # 1. URLs & Emails first (shields slashes, query ?, =, and domain dots)
        if self.config.urls_and_emails:
            text, url_fired = self._normalize_urls_and_emails(text)
            if url_fired:
                applied.append("urls_and_emails")

        # 2. Structured forms: Tables -> Code -> Bullets -> Headings
        if self.config.tables and (ctx.is_table_row or _looks_like_table_row(text)):
            detected_kind = "table"
            text = self._normalize_table_row(text, ctx.table_headers)
            applied.append("tables")
        elif self.config.programming_code and (ctx.is_code_block or _looks_like_code(text)):
            detected_kind = "code"
            text = self._normalize_programming_code(text)
            applied.append("programming_code")
        elif self.config.bullet_points and (ctx.is_list_item or _looks_like_bullet(text)):
            detected_kind = "list"
            text = self._normalize_bullet_point(text)
            applied.append("bullet_points")
        elif self.config.headings_and_subheadings and (ctx.is_heading or _looks_like_heading(text)):
            detected_kind = "heading"
            text = self._normalize_heading(text)
            applied.append("headings_and_subheadings")

        # 3. Dates & Times (before slash math / numeric range rules)
        if self.config.dates_and_times:
            text, dt_fired = self._normalize_dates_and_times(text)
            if dt_fired:
                applied.append("dates_and_times")

        # 4. Technical terminology & units (before generic math/numbers split)
        if self.config.technical_terminology:
            text, tech_fired = self._normalize_technical_terms(text)
            if tech_fired:
                applied.append("technical_terminology")

        # 5. Numbers, currencies, common fractions, and ranges BEFORE arithmetic operators
        if self.config.numbers_and_currency:
            text, num_fired = self._normalize_numbers_and_currency(text)
            if num_fired:
                applied.append("numbers_and_currency")

        # 6. Mathematical expressions (context-gated so normal hyphens/prose stay untouched)
        if self.config.math_expressions and detected_kind != "code":
            text, math_fired = self._normalize_math_expressions(text)
            if math_fired:
                applied.append("math_expressions")

        # 7. Context-aware abbreviations & titles
        if self.config.abbreviations:
            text, abbr_fired = self._normalize_abbreviations(text)
            if abbr_fired:
                applied.append("abbreviations")

        # 8. Natural punctuation & clause breathing smoothing
        text = self._smooth_punctuation(text)

        return PreprocessedResult(
            original_text=original,
            spoken_text=text,
            applied_rules=applied,
            detected_kind=detected_kind,
        )

    def _normalize_urls_and_emails(self, text: str) -> tuple[str, bool]:
        fired = False

        def _url_repl(m: re.Match[str]) -> str:
            nonlocal fired
            fired = True
            url = m.group(1).rstrip(".,);]")
            trail = m.group(1)[len(url) :]
            scheme, _, rest = url.partition("://")
            host_and_path = rest.split("?")[0].split("#")[0]
            parts = [p for p in host_and_path.split("/") if p]
            host = parts[0] if parts else ""
            spoken_host = host.replace(".", " dot ").replace("-", " dash ")
            if self.config.url_mode == "full" and len(parts) > 1:
                spoken_path = " slash ".join(parts[1:]).replace(".", " dot ")
                return f"{scheme} {spoken_host} slash {spoken_path}{trail}"
            if len(parts) > 1:
                path_preview = " ".join(parts[1:3]).replace("-", " ").replace("_", " ")
                return f"{scheme} {spoken_host}, path {path_preview}{trail}"
            return f"{scheme} {spoken_host}{trail}"

        def _email_repl(m: re.Match[str]) -> str:
            nonlocal fired
            fired = True
            user = m.group(1).replace(".", " dot ").replace("_", " underscore ")
            domain = m.group(2).replace(".", " dot ")
            return f"{user} at {domain}"

        out = _URL_RE.sub(_url_repl, text)
        out = _EMAIL_RE.sub(_email_repl, out)
        return out, fired

    def _normalize_table_row(self, text: str, headers: Optional[tuple[str, ...]]) -> str:
        raw = text.strip()
        # Ignore markdown separator rules like |---|---|
        if re.fullmatch(r"[\s|:\-+]+", raw):
            return ""
        sep = "\t" if "\t" in raw else "|"
        cells = [c.strip() for c in raw.strip("|").split(sep)]
        cells = [c for c in cells if c]
        if not cells:
            return raw

        if headers and len(headers) == len(cells) and self.config.table_mode == "structured":
            pairs = [f"{hdr}: {val}" for hdr, val in zip(headers, cells)]
            joined = "; ".join(pairs)
        else:
            joined = ", ".join(cells)
        return joined if joined.endswith((".", "!", "?")) else f"{joined}."

    def _normalize_programming_code(self, text: str) -> str:
        out = text.replace("```", " ").replace("`", "")
        if self.config.code_mode == "natural":
            out = re.sub(r"===", " strictly equals ", out)
            out = re.sub(r"!==", " strictly not equal to ", out)
            out = re.sub(r"==", " equals ", out)
            out = re.sub(r"!=", " not equal to ", out)
            out = re.sub(r"=>", " arrow ", out)
            out = re.sub(r"::", " scope ", out)
            out = re.sub(r"&&", " and ", out)
            out = re.sub(r"\|\|", " or ", out)
            out = re.sub(r"--([A-Za-z][A-Za-z0-9-]*)", lambda m: f"dash dash {m.group(1).replace('-', ' ')}", out)
            out = re.sub(r"\(\s*\)", "", out)
            out = re.sub(r"([A-Za-z0-9_]+)\(([^()]+)\)", r"\1 of \2", out)
            out = out.replace("{", " ").replace("}", " ").replace(";", ". ")
            out = _SNAKE_CASE_RE.sub(lambda m: m.group(1).replace("_", " "), out)
            out = _CAMEL_CASE_RE.sub(lambda m: _expand_camel_case(m.group(1)), out)
            out = re.sub(r"\bdef\s+", "function ", out)
        return re.sub(r"\s+", " ", out).strip()

    def _normalize_bullet_point(self, text: str) -> str:
        s = text.strip()
        s = re.sub(r"^[•▪◦●■◆▶➤*-]\s+", "", s)
        s = re.sub(r"^\((\d+|[a-zA-Z])\)\s+", r"\1: ", s)
        return s

    def _normalize_heading(self, text: str) -> str:
        s = re.sub(r"^#{1,6}\s+", "", text.strip())
        letters = re.sub(r"[^A-Za-z]", "", s)
        if len(letters) >= 8 and letters.isupper():
            words = s.split()
            normalized_words: list[str] = []
            for idx, w in enumerate(words):
                bare = re.sub(r"[^A-Za-z]", "", w)
                if bare.upper() in _KNOWN_ACRONYMS:
                    normalized_words.append(w.upper())
                else:
                    lower = w.lower()
                    normalized_words.append(
                        lower.capitalize() if idx == 0 else lower
                    )
            s = " ".join(normalized_words)
        s = re.sub(r"^(\d+(?:\.\d+)+)\s+", r"Section \1, ", s)
        if s and not s.endswith((".", "!", "?", ":")):
            s += "."
        return s

    def _normalize_dates_and_times(self, text: str) -> tuple[str, bool]:
        before = text
        out = _ISO_DATE_RE.sub(
            lambda m: f"{_MONTH_NAMES[int(m.group(2))]} {int(m.group(3))}, {m.group(1)}",
            text,
        )

        def _slash_date(m: re.Match[str]) -> str:
            a, b, y = int(m.group(1)), int(m.group(2)), m.group(3)
            if 1 <= a <= 12 and 1 <= b <= 31:
                return f"{_MONTH_NAMES[a]} {b}, {y}"
            if 13 <= a <= 31 and 1 <= b <= 12:
                return f"{_MONTH_NAMES[b]} {a}, {y}"
            return m.group(0)

        out = _SLASH_DATE_RE.sub(_slash_date, out)
        out = _MONTH_ABBR_DATE_RE.sub(
            lambda m: (
                f"{_MONTH_ABBREVS[m.group(1).lower()]} {int(m.group(2))}, {m.group(3)}"
                if m.group(3)
                else f"{_MONTH_ABBREVS[m.group(1).lower()]} {int(m.group(2))}"
            ),
            out,
        )
        out = _TIME_HMS_RE.sub(
            lambda m: f"{int(m.group(1))} hours {int(m.group(2))} minutes and {int(m.group(3))} seconds",
            out,
        )
        def _time_hm_ap(m: re.Match[str]) -> str:
            mins = m.group(2)
            min_spoken = (
                ""
                if mins == "00"
                else (f" oh {mins[1]}" if mins.startswith("0") else f" {mins}")
            )
            ap = "AM" if "a" in m.group(3).lower() else "PM"
            return f"{int(m.group(1))}{min_spoken} {ap}"

        out = _TIME_HM_AP_RE.sub(_time_hm_ap, out)
        out = _TIME_24H_RE.sub(
            lambda m: f"{int(m.group(1))} {('oh ' + m.group(2)[1]) if m.group(2).startswith('0') and m.group(2) != '00' else ('hundred' if m.group(2) == '00' else m.group(2))}",
            out,
        )
        return out, (out != before)

    def _normalize_technical_terms(self, text: str) -> tuple[str, bool]:
        before = text
        out = _VERSION_RE.sub(lambda m: f"version {m.group(1)}", text)
        for pattern, repl in _TECH_UNITS:
            if repl is None:
                out = pattern.sub(
                    lambda m: f"{m.group(1)} degrees {'Celsius' if m.group(2).upper() == 'C' else 'Fahrenheit'}",
                    out,
                )
            else:
                out = pattern.sub(repl, out)
        for pattern, repl in _TECH_TERMS:
            out = pattern.sub(repl, out)
        return out, (out != before)

    def _normalize_math_expressions(self, text: str) -> tuple[str, bool]:
        before = text
        out = text
        for ch, name in (
            ("α", "alpha"), ("β", "beta"), ("γ", "gamma"), ("δ", "delta"), ("Δ", "delta"),
            ("ε", "epsilon"), ("θ", "theta"), ("Θ", "theta"), ("λ", "lambda"), ("Λ", "lambda"),
            ("μ", "mu"), ("π", "pi"), ("σ", "sigma"), ("Σ", "sigma"), ("τ", "tau"),
            ("φ", "phi"), ("Φ", "phi"), ("ω", "omega"), ("Ω", "omega"), ("∞", "infinity"),
        ):
            if ch in out:
                out = re.sub(rf"(?<=[A-Za-z0-9)]){re.escape(ch)}", f" {name}", out)
                out = out.replace(ch, name)
        out = re.sub(r"\bO\(([^()]{1,40})\)", r"big O of \1", out)
        out = re.sub(r"([A-Za-z0-9)\]])\s*\^\s*\{?-1\}?(?![0-9A-Za-z])", r"\1 inverse", out)
        out = re.sub(r"([A-Za-z0-9)\]])\s*\^\s*T\b", r"\1 transpose", out)
        out = re.sub(r"([A-Za-z0-9)\]])\s*\^\s*2\b", r"\1 squared", out)
        out = re.sub(r"([A-Za-z0-9)\]])\s*\^\s*3\b", r"\1 cubed", out)
        out = re.sub(r"([A-Za-z0-9)\]])²", r"\1 squared", out)
        out = re.sub(r"([A-Za-z0-9)\]])³", r"\1 cubed", out)
        out = re.sub(r"([A-Za-z0-9)\]])\s*\^\s*([A-Za-z0-9]+)", r"\1 to the power of \2", out)
        out = re.sub(r"\b([A-Za-z])_([A-Za-z0-9]{1,3})\b", r"\1 sub \2", out)
        out = re.sub(r"√\s*([A-Za-z0-9]+)", r"square root of \1", out)
        out = re.sub(r"\bsqrt\(\s*([^)]+)\s*\)", r"square root of \1", out)
        out = re.sub(r"\s*×\s*", " times ", out)
        out = re.sub(r"\s*÷\s*", " divided by ", out)
        out = re.sub(r"\s*≈\s*", " is approximately equal to ", out)
        out = re.sub(r"\s*≠\s*", " is not equal to ", out)
        out = re.sub(r"\s*(?:<=|≤)\s*", " is less than or equal to ", out)
        out = re.sub(r"\s*(?:>=|≥)\s*", " is greater than or equal to ", out)
        out = re.sub(r"(?<=[A-Za-z0-9)\]])\s*<\s*(?=[A-Za-z0-9(-])", " is less than ", out)
        out = re.sub(r"(?<=[A-Za-z0-9)\]])\s*>\s*(?=[A-Za-z0-9(-])", " is greater than ", out)
        out = re.sub(r"\s*(?:\+/-|±)\s*", " plus or minus ", out)
        out = re.sub(r"\s*≡\s*", " is congruent to ", out)
        out = re.sub(r"\s*∝\s*", " is proportional to ", out)
        out = re.sub(r"\s*(?:⇒|⟹)\s*", " implies ", out)
        out = re.sub(r"\s*(?:⇔|⟺)\s*", " if and only if ", out)
        out = re.sub(r"\s*∈\s*", " in ", out)
        out = re.sub(r"\s*∉\s*", " not in ", out)
        out = re.sub(r"\s*[⊂⊆]\s*", " subset of ", out)
        out = re.sub(r"\s*∪\s*", " union ", out)
        out = re.sub(r"\s*∩\s*", " intersection ", out)
        out = re.sub(r"∀\s*", " for all ", out)
        out = re.sub(r"∃\s*", " there exists ", out)
        out = re.sub(r"∑\s*", " sum ", out)
        out = re.sub(r"∏\s*", " product ", out)
        out = re.sub(r"∫\s*", " integral ", out)
        out = re.sub(r"∂\s*", " partial ", out)
        out = re.sub(r"∇\s*", " nabla ", out)

        # Context-aware arithmetic operators (only between numeric/variable math operands)
        out = re.sub(r"(?<=[A-Za-z0-9)])\s*\+\s*(?=[A-Za-z0-9(])", " plus ", out)
        out = re.sub(r"(?<=[0-9A-Za-z)])\s*\*\s*(?=[0-9A-Za-z(])", " times ", out)
        out = re.sub(r"(?<=[0-9)])\s*-\s+(?=[0-9(])", " minus ", out)
        out = re.sub(r"(?<=[A-Za-z0-9)])\s*=\s*(?=[A-Za-z0-9(-])", " equals ", out)
        # Division / only between explicit math expressions (not 24/7 or fractions already spoken)
        out = re.sub(r"(?<=\d)\s*/\s*(?=\d)", " divided by ", out) if not re.search(r"\b24/7\b", out) else out
        return out, (out != before)

    def _normalize_numbers_and_currency(self, text: str) -> tuple[str, bool]:
        before = text

        def _curr(m: re.Match[str]) -> str:
            sym, whole_raw, cents_raw = m.group(1), m.group(2), m.group(3)
            whole_num = int(whole_raw.replace(",", ""))
            units = {
                "$": ("dollar", "dollars", "cent", "cents"),
                "€": ("euro", "euros", "cent", "cents"),
                "£": ("pound", "pounds", "penny", "pence"),
            }[sym]
            spoken = f"{whole_raw} {units[0] if whole_num == 1 else units[1]}"
            if cents_raw is not None:
                c = int(cents_raw)
                if c > 0:
                    spoken += f" and {c} {units[2] if c == 1 else units[3]}"
            return spoken

        out = _CURRENCY_RE.sub(_curr, text)
        out = re.sub(r"\b24/7\b", "twenty-four seven", out)
        out = _FRACTION_RE.sub(lambda m: _FRACTIONS[m.group(1)], out)
        out = _RANGE_NUM_RE.sub(r"\1 to \2", out)
        out = _SIGNED_NEG_RE.sub(r"minus \1", out)
        return out, (out != before)

    def _normalize_abbreviations(self, text: str) -> tuple[str, bool]:
        before = text
        out = text
        for pattern, repl in _ABBREV_RULES:
            out = pattern.sub(repl, out)
        return out, (out != before)

    @staticmethod
    def _smooth_punctuation(text: str) -> str:
        out = re.sub(r"\band/or\b", "and or", text, flags=re.IGNORECASE)
        out = re.sub(r"(?<=[A-Za-z0-9])\s*&\s*(?=[A-Za-z0-9])", " and ", out)
        out = re.sub(r"\s*(?:->|=>|→)\s*", " to ", out)
        out = re.sub(r"\s*\|\s*", ", ", out)
        out = re.sub(r"\s*—\s*", ", ", out)
        out = re.sub(r"\s+--\s+", ", ", out)
        out = re.sub(r"(?<=[\s,;:])\(([^()]{2,120})\)", r", \1,", out)
        out = re.sub(r"(?<=\w)\s*\.{3}\s*(?=\w)", ", ", out)
        out = re.sub(r"\.{3}$", ".", out)
        out = re.sub(r"(?:\?!|!\?)+", "?", out)
        out = re.sub(r"!{2,}", "!", out)
        out = re.sub(r"\?{2,}", "?", out)
        out = re.sub(r"\s*,\s*,+", ",", out)
        out = re.sub(r",\s*([.;:!?])", r"\1", out)
        out = re.sub(r"\s+([,.;:!?])", r"\1", out)
        return re.sub(r"\s+", " ", out).strip()
