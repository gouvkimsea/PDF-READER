"""Offline text language detection, script analysis, and compatible local voice selection."""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Iterable, Optional

LANGUAGE_NAMES: dict[str, str] = {
    "en": "English",
    "fr": "French",
    "de": "German",
    "es": "Spanish",
    "it": "Italian",
    "pt": "Portuguese",
    "nl": "Dutch",
    "pl": "Polish",
    "ru": "Russian",
    "uk": "Ukrainian",
    "vi": "Vietnamese",
    "zh": "Chinese",
    "ja": "Japanese",
    "ko": "Korean",
    "ar": "Arabic",
    "hi": "Hindi",
    "tr": "Turkish",
    "sv": "Swedish",
    "da": "Danish",
    "no": "Norwegian",
    "fi": "Finnish",
    "cs": "Czech",
    "el": "Greek",
    "he": "Hebrew",
    "th": "Thai",
}

SUGGESTED_PIPER_VOICES: dict[str, str] = {
    "en": "en_US-lessac-medium",
    "fr": "fr_FR-siwis-medium",
    "de": "de_DE-thorsten-medium",
    "es": "es_ES-davefx-medium",
    "it": "it_IT-riccardo-x_low",
    "pt": "pt_BR-faber-medium",
    "nl": "nl_NL-mls-medium",
    "pl": "pl_PL-gosia-medium",
    "ru": "ru_RU-dmitri-medium",
    "uk": "uk_UA-lada-x_low",
    "vi": "vi_VN-vais1000-medium",
    "zh": "zh_CN-huayan-medium",
    "ar": "ar_JO-kareem-medium",
    "tr": "tr_TR-dfki-medium",
    "sv": "sv_SE-nst-medium",
    "da": "da_DK-talesyntese-medium",
    "no": "no_NO-talesyntese-medium",
    "fi": "fi_FI-harri-medium",
    "cs": "cs_CZ-jirka-medium",
    "el": "el_GR-rapunzelina-low",
}

_STOPWORDS: dict[str, tuple[str, ...]] = {
    "en": (
        "the", "and", "is", "are", "was", "were", "have", "has", "with", "that",
        "this", "from", "for", "not", "you", "your", "can", "will", "about",
        "into", "which", "their", "they", "would", "there", "these", "because",
        "hello", "welcome", "please", "thanks", "speech", "voice", "audio",
        "test", "reading", "document", "local", "english",
    ),
    "fr": (
        "le", "la", "les", "des", "une", "est", "sont", "avec", "pour", "dans",
        "qui", "que", "sur", "pas", "vous", "nous", "mais", "comme", "cette",
        "bonjour", "merci", "aussi", "avec", "aux", "tout", "faire",
    ),
    "de": (
        "der", "die", "das", "und", "ist", "sind", "mit", "für", "auf", "nicht",
        "ein", "eine", "einen", "einem", "dem", "den", "des", "auch", "wie",
        "über", "nach", "wenn", "werden", "wurde", "kann", "hier",
    ),
    "es": (
        "el", "la", "los", "las", "una", "con", "para", "por", "que", "como",
        "pero", "más", "sus", "entre", "sobre", "desde", "esta", "este",
        "hola", "gracias", "también", "cuando", "donde", "muy",
    ),
    "it": (
        "il", "lo", "gli", "una", "con", "per", "che", "non", "sono", "come",
        "anche", "questo", "questa", "della", "delle", "degli", "ciao", "grazie",
    ),
    "pt": (
        "não", "com", "para", "uma", "por", "como", "mais", "dos", "das",
        "que", "isso", "este", "esta", "muito", "obrigado", "olá", "também",
    ),
    "nl": (
        "het", "een", "van", "en", "dat", "voor", "met", "zijn", "niet",
        "maar", "ook", "aan", "door", "wordt", "deze", "dit", "als",
    ),
    "vi": (
        "của", "và", "là", "các", "trong", "cho", "với", "những", "được",
        "không", "một", "người", "này", "khi", "về", "xin", "chào",
    ),
}

_CHAR_HINTS: dict[str, tuple[str, ...]] = {
    "de": ("ä", "ö", "ü", "ß"),
    "fr": ("é", "è", "ê", "ë", "ç", "à", "â", "ù", "û", "ô", "œ"),
    "es": ("ñ", "¡", "¿", "á", "í", "ó", "ú"),
    "pt": ("ã", "õ", "ç", "ê", "ô"),
    "pl": ("ą", "ć", "ę", "ł", "ń", "ó", "ś", "ź", "ż"),
    "tr": ("ğ", "ı", "ş", "ç", "ö", "ü"),
    "vi": ("ă", "â", "đ", "ê", "ô", "ơ", "ư", "ạ", "ả", "ấ", "ầ", "ậ", "ế", "ề", "ệ", "ố", "ồ", "ộ"),
}

_CJK_RE = re.compile(r"[\u4e00-\u9fff]")
_HIRAGANA_KATAKANA_RE = re.compile(r"[\u3040-\u30ff]")
_HANGUL_RE = re.compile(r"[\uac00-\ud7af]")
_CYRILLIC_RE = re.compile(r"[\u0400-\u04ff]")
_ARABIC_RE = re.compile(r"[\u0600-\u06ff]")
_DEVANAGARI_RE = re.compile(r"[\u0900-\u097f]")
_THAI_RE = re.compile(r"[\u0e00-\u0e7f]")
_GREEK_RE = re.compile(r"[\u0370-\u03ff]")
_HEBREW_RE = re.compile(r"[\u0590-\u05ff]")
_LATIN_WORD_RE = re.compile(r"[a-z\u00c0-\u024f\u1e00-\u1eff]+", re.IGNORECASE)


@dataclass(frozen=True)
class DetectedLanguage:
    language_code: str
    language_name: str
    confidence: float


def normalize_lang_base(lang: str) -> str:
    cleaned = (lang or "").strip().lower()
    if not cleaned:
        return ""
    return re.split(r"[-_]", cleaned)[0]


def detect_text_language(text: str) -> DetectedLanguage:
    """Detect primary language of input text quickly and offline."""
    sample = (text or "").strip()
    if not sample:
        return DetectedLanguage("unknown", "Unknown", 0.0)

    kana_count = len(_HIRAGANA_KATAKANA_RE.findall(sample))
    cjk_count = len(_CJK_RE.findall(sample))
    hangul_count = len(_HANGUL_RE.findall(sample))
    cyr_count = len(_CYRILLIC_RE.findall(sample))
    arabic_count = len(_ARABIC_RE.findall(sample))
    deva_count = len(_DEVANAGARI_RE.findall(sample))
    thai_count = len(_THAI_RE.findall(sample))
    greek_count = len(_GREEK_RE.findall(sample))
    hebrew_count = len(_HEBREW_RE.findall(sample))
    latin_words = [w.lower() for w in _LATIN_WORD_RE.findall(sample)]

    non_latin_totals = (
        ("ja", kana_count + (cjk_count if kana_count > 0 else 0)),
        ("ko", hangul_count),
        ("zh", cjk_count if kana_count == 0 else 0),
        ("ru", cyr_count),
        ("ar", arabic_count),
        ("hi", deva_count),
        ("th", thai_count),
        ("el", greek_count),
        ("he", hebrew_count),
    )
    top_non_latin_code, top_non_latin_count = max(non_latin_totals, key=lambda x: x[1])
    if top_non_latin_count >= 2 and top_non_latin_count >= len(latin_words):
        if top_non_latin_code == "ru" and any(ch in sample for ch in ("і", "ї", "є", "ґ", "І", "Ї")):
            return DetectedLanguage("uk", LANGUAGE_NAMES["uk"], 0.92)
        return DetectedLanguage(
            top_non_latin_code,
            LANGUAGE_NAMES.get(top_non_latin_code, top_non_latin_code.upper()),
            0.94,
        )

    if not latin_words:
        return DetectedLanguage("unknown", "Unknown", 0.0)

    lower_sample = sample.lower()
    scores: dict[str, float] = {code: 0.0 for code in _STOPWORDS}

    word_set = set(latin_words)
    for code, sw_tuple in _STOPWORDS.items():
        hits = sum(1 for w in latin_words if w in sw_tuple)
        unique_hits = sum(1 for sw in sw_tuple if sw in word_set)
        scores[code] += hits * 1.4 + unique_hits * 0.6

    for code, hints in _CHAR_HINTS.items():
        hint_hits = sum(lower_sample.count(ch) for ch in hints)
        if hint_hits > 0:
            scores[code] = scores.get(code, 0.0) + min(6.0, hint_hits * 1.6)

    ranked = sorted(scores.items(), key=lambda kv: kv[1], reverse=True)
    best_code, best_score = ranked[0]
    second_score = ranked[1][1] if len(ranked) > 1 else 0.0

    if best_score <= 0.0:
        return DetectedLanguage("unknown", "Unknown", 0.15)

    margin = best_score - second_score
    confidence = min(0.98, round(0.45 + min(best_score, 8.0) * 0.04 + min(margin, 5.0) * 0.05, 2))
    if best_code != "en" and best_score < 2.5 and len(latin_words) < 4:
        confidence = min(confidence, 0.42)

    return DetectedLanguage(
        best_code,
        LANGUAGE_NAMES.get(best_code, best_code.upper()),
        confidence,
    )


def pick_compatible_voice_id(
    detected_lang_code: str,
    installed_voices: Iterable[tuple[str, str, str]],
    preferred_voice_id: Optional[str] = None,
    default_voice_id: Optional[str] = None,
) -> Optional[str]:
    """
    Pick a compatible installed local voice for `detected_lang_code`.
    `installed_voices` items are `(voice_id, language_code, quality)`.
    Returns None when no installed voice matches `detected_lang_code`.
    """
    target_base = normalize_lang_base(detected_lang_code)
    if not target_base or target_base == "unknown":
        return None

    quality_rank = {"high": 3, "medium": 2, "low": 1, "x_low": 0}
    candidates = [
        (vid, normalize_lang_base(vlang), quality_rank.get((vq or "").lower(), 1))
        for vid, vlang, vq in installed_voices
        if normalize_lang_base(vlang) == target_base
    ]
    if not candidates:
        return None

    if preferred_voice_id:
        for vid, _base, _qr in candidates:
            if vid == preferred_voice_id:
                return vid
    if default_voice_id:
        for vid, _base, _qr in candidates:
            if vid == default_voice_id:
                return vid

    candidates.sort(key=lambda item: item[2], reverse=True)
    return candidates[0][0]
