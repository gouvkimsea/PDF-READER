"""Text normalization, sentence splitting, and paragraph batching for offline TTS."""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass
from typing import Iterator, Optional

try:
    from .errors import TTSInputError
    from .speech_preprocessor import (
        PreprocessContext,
        PreprocessedResult,
        PreprocessorConfig,
        SpeechPreprocessor,
    )
except ImportError:
    from errors import TTSInputError
    from speech_preprocessor import (
        PreprocessContext,
        PreprocessedResult,
        PreprocessorConfig,
        SpeechPreprocessor,
    )

# Invisible/zero-width formatting chars commonly found in copied/PDF text.
_ZERO_WIDTH_RE = re.compile(r"[\ufeff\u200b-\u200d\u2060\u00ad]")
# Other control chars (keep \n and \t which carry structure).
_CONTROL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
# Spaces/tabs/unicode spaces within a line.
_INLINE_SPACE_RE = re.compile(r"[ \t\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]+")
# Line-wrap hyphenation between alphabetic fragments: "comput-\ning" -> "computing".
_WRAP_HYPHEN_RE = re.compile(r"([A-Za-z]{2,})-\n([a-z]{2,})")
# Paragraph separator (blank line(s)).
_PARA_BREAK_RE = re.compile(r"\n[ \t]*\n+")
# Multi-space collapse before punctuation (except opening quotes/parens).
_SPACE_BEFORE_PUNCT_RE = re.compile(r"\s+([,.;:!?])")
# Check that text actually contains speakable characters.
def _has_speakable_chars(text: str) -> bool:
    return any(ch.isalnum() for ch in text)

# Common abbreviations that should not prematurely split a sentence.
_ABBREVIATIONS = frozenset(
    {
        "mr",
        "mrs",
        "ms",
        "dr",
        "prof",
        "sr",
        "jr",
        "st",
        "rev",
        "gen",
        "col",
        "lt",
        "sgt",
        "capt",
        "etc",
        "vs",
        "e.g",
        "i.e",
        "inc",
        "ltd",
        "corp",
        "fig",
        "figs",
        "eq",
        "eqs",
        "tab",
        "sec",
        "sect",
        "ch",
        "chap",
        "def",
        "thm",
        "cor",
        "prop",
        "alg",
        "ref",
        "refs",
        "eds",
        "ed",
        "no",
        "vol",
        "pp",
        "approx",
        "jan",
        "feb",
        "mar",
        "apr",
        "aug",
        "sept",
        "sep",
        "oct",
        "nov",
        "dec",
    }
)

_CLOSING_CHARS = frozenset({'"', "'", ")", "]", "”", "’", "»"})
_SENTENCE_END_PUNCT = frozenset({".", "!", "?"})
_CLAUSE_BREAK_PUNCT = ("; ", ": ", " — ", " - ", ", ")

_UNICODE_PUNCT_TRANSLATION = str.maketrans(
    {
        "\u2018": "'",
        "\u2019": "'",
        "\u201c": '"',
        "\u201d": '"',
        "\u2013": "-",
        "\u2014": " — ",
        "\u2212": "-",
        "\u2026": "...",
    }
)


@dataclass(frozen=True)
class SpeechChunk:
    """One speakable sentence/clause segment preserving paragraph structure."""

    text: str
    paragraph_index: int
    sentence_index: int
    is_paragraph_end: bool


def clean_text(raw_text: str) -> str:
    """Clean unnecessary whitespace and formatting artifacts while keeping structure."""
    if not isinstance(raw_text, str):
        raise TTSInputError(
            f"Expected string text input, received {type(raw_text).__name__}."
        )

    text = unicodedata.normalize("NFKC", raw_text)
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    text = _ZERO_WIDTH_RE.sub("", text)
    text = _CONTROL_RE.sub(" ", text)
    text = text.translate(_UNICODE_PUNCT_TRANSLATION)

    # Trim trailing horizontal whitespace on each line first.
    lines = [_INLINE_SPACE_RE.sub(" ", line).strip() for line in text.split("\n")]
    text = "\n".join(lines)

    # Re-join words broken cleanly by single-line hyphenation (keep intentional paragraph breaks).
    text = _WRAP_HYPHEN_RE.sub(r"\1\2", text)

    # Normalize paragraph breaks to \n\n and join soft single-line wraps inside paragraphs.
    paragraphs: list[str] = []
    for block in _PARA_BREAK_RE.split(text):
        joined = _INLINE_SPACE_RE.sub(" ", block.replace("\n", " ")).strip()
        joined = _SPACE_BEFORE_PUNCT_RE.sub(r"\1", joined)
        if joined:
            paragraphs.append(joined)

    cleaned = "\n\n".join(paragraphs).strip()
    if not cleaned:
        raise TTSInputError(
            "Input text is empty or contains only whitespace/formatting characters."
        )
    if not _has_speakable_chars(cleaned):
        raise TTSInputError(
            "Input text contains no speakable alphanumeric characters."
        )
    return cleaned


def _looks_like_abbreviation(text: str, dot_index: int) -> bool:
    """Return True if the period at dot_index belongs to an abbreviation or decimal."""
    # Decimal or version number like 3.14
    if (
        dot_index > 0
        and dot_index + 1 < len(text)
        and text[dot_index - 1].isdigit()
        and text[dot_index + 1].isdigit()
    ):
        return True

    # Walk backward to extract the token before the period.
    start = dot_index - 1
    while start >= 0 and (text[start].isalnum() or text[start] == "."):
        start -= 1
    token = text[start + 1 : dot_index].lower()
    if not token:
        return False

    # Single capital/letter initial ("J." or "U.S.")
    if "." in token:
        parts = [p for p in token.split(".") if p]
        if parts and all(len(p) <= 2 for p in parts):
            return True
    if len(token) == 1 and token.isalpha() and text[dot_index - 1].isupper():
        return True

    return token in _ABBREVIATIONS


def split_paragraph_into_sentences(
    paragraph: str,
    max_chunk_chars: int = 280,
) -> list[str]:
    """Split a paragraph into punctuation-preserved sentences and bounded clauses."""
    if max_chunk_chars < 40:
        raise TTSInputError(
            f"max_chunk_chars must be at least 40 (got {max_chunk_chars})."
        )

    para = paragraph.strip()
    if not para:
        return []

    sentences: list[str] = []
    start = 0
    n = len(para)
    i = 0

    while i < n:
        ch = para[i]
        if ch in _SENTENCE_END_PUNCT:
            # Consume consecutive sentence punctuation such as "..." or "?!"
            end = i + 1
            while end < n and para[end] in _SENTENCE_END_PUNCT:
                end += 1

            # Ignore abbreviation periods, decimals, "et al.", or leading numbered heading prefixes unless followed by another end mark.
            prefix_before_dot = para[start:i].strip()
            is_et_al = (
                ch == "."
                and end == i + 1
                and i >= 2
                and para[i - 2 : i].lower() == "al"
                and (i == 2 or para[i - 3].isspace())
                and re.search(r"\bet\s+$", para[start : i - 2], re.IGNORECASE) is not None
            )
            if (
                ch == "."
                and end == i + 1
                and (
                    is_et_al
                    or _looks_like_abbreviation(para, i)
                    or (
                        re.fullmatch(r"(?:\d+(?:\.\d+)*|[IVXLCDM]{1,5})", prefix_before_dot) is not None
                        and bool(para[end:].strip())
                    )
                )
            ):
                i = end
                continue

            # Include trailing quotes/parentheses attached to the sentence ending.
            had_closing_quote = False
            while end < n and para[end] in _CLOSING_CHARS:
                if para[end] in {'"', "'", "”", "’", "»"}:
                    had_closing_quote = True
                end += 1

            # Split when at end of paragraph or followed by whitespace (except lowercase dialogue tags like `"Why?" he asked.`).
            if end == n or para[end].isspace():
                next_pos = end
                while next_pos < n and para[next_pos].isspace():
                    next_pos += 1
                if had_closing_quote and next_pos < n and para[next_pos].islower():
                    i = next_pos
                    continue

                candidate = para[start:end].strip()
                if candidate:
                    sentences.extend(_split_oversized_sentence(candidate, max_chunk_chars))
                start = next_pos
                i = next_pos
                continue
        i += 1

    tail = para[start:].strip()
    if tail:
        sentences.extend(_split_oversized_sentence(tail, max_chunk_chars))

    return [s for s in sentences if _has_speakable_chars(s)]


def _split_oversized_sentence(sentence: str, max_chunk_chars: int) -> list[str]:
    """Split overly long sentences cleanly at clause boundaries or word boundaries."""
    if len(sentence) <= max_chunk_chars:
        return [sentence]

    chunks: list[str] = []
    remaining = sentence.strip()
    min_split = max(25, max_chunk_chars // 3)

    while len(remaining) > max_chunk_chars:
        window = remaining[:max_chunk_chars]
        split_at = -1

        for sep in _CLAUSE_BREAK_PUNCT:
            idx = window.rfind(sep)
            if idx >= min_split:
                split_at = idx + len(sep.rstrip())
                break

        if split_at == -1:
            space_idx = window.rfind(" ")
            if space_idx >= min_split:
                split_at = space_idx
            else:
                split_at = max_chunk_chars

        head = remaining[:split_at].strip()
        if head:
            chunks.append(head)
        remaining = remaining[split_at:].strip()

    if remaining:
        chunks.append(remaining)
    return chunks


def prepare_speech_chunks(
    raw_text: str,
    max_chunk_chars: int = 280,
) -> list[SpeechChunk]:
    """Normalize input text and break it into ordered paragraph/sentence SpeechChunks."""
    cleaned = clean_text(raw_text)
    paragraphs = [p for p in cleaned.split("\n\n") if p.strip()]

    chunks: list[SpeechChunk] = []
    for p_idx, paragraph in enumerate(paragraphs):
        sentences = split_paragraph_into_sentences(
            paragraph, max_chunk_chars=max_chunk_chars
        )
        for s_idx, sentence in enumerate(sentences):
            chunks.append(
                SpeechChunk(
                    text=sentence,
                    paragraph_index=p_idx,
                    sentence_index=s_idx,
                    is_paragraph_end=(s_idx == len(sentences) - 1),
                )
            )

    if not chunks:
        raise TTSInputError(
            "Input text yielded zero speakable sentences after preprocessing."
        )
    return chunks


def normalize_for_natural_speech(
    sentence: str,
    config: Optional[PreprocessorConfig] = None,
    context: Optional[PreprocessContext] = None,
) -> str:
    """
    Transform structured elements, dates, numbers, code, math, abbreviations, and
    punctuation into phonemizer-friendly spoken prose via modular SpeechPreprocessor.
    """
    return SpeechPreprocessor(config).process(sentence, context=context).spoken_text


def preprocess_with_preserved_original(
    raw_text: str,
    config: Optional[PreprocessorConfig] = None,
    context: Optional[PreprocessContext] = None,
) -> PreprocessedResult:
    """Return both unaltered original_text and normalized spoken_text separately."""
    return SpeechPreprocessor(config).process(raw_text, context=context)


def batched_chunks(
    chunks: list[SpeechChunk],
    batch_size: int = 8,
) -> Iterator[list[SpeechChunk]]:
    """Yield bounded batches of SpeechChunks for memory-efficient long-document processing."""
    if batch_size < 1:
        raise TTSInputError(f"batch_size must be >= 1 (got {batch_size}).")
    for offset in range(0, len(chunks), batch_size):
        yield chunks[offset : offset + batch_size]
