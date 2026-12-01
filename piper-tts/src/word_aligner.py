"""Verified phoneme-to-word alignment for offline Piper VITS synthesis."""

from __future__ import annotations

import json
import re
import unicodedata
from dataclasses import dataclass
from difflib import SequenceMatcher
from typing import Any, Iterable, Optional, Sequence

from piper.voice import AudioChunk, BOS, EOS, PhonemeAlignment, PiperVoice

_TOKEN_RE = re.compile(r"\S+")
_STRIP_OUTER_PUNCT_RE = re.compile(r"^[\W_]+|[\W_]+$", re.UNICODE)
_IGNORED_PHONEME_CHARS = frozenset({BOS, EOS, " ", "\t", "\n", ".", ",", ";", ":", "!", "?", "—", "–", "-", "\"", "'", "(", ")", "[", "]", "«", "»"})
_STRESS_AND_LENGTH_CHARS = frozenset({"ˈ", "ˌ", "ː", "ˑ", "̯"})


@dataclass(frozen=True)
class WordTiming:
    """Verified audio timing span for one spoken word mapped to input text coordinates."""

    word: str
    char_start: int
    char_end: int
    start_ms: float
    end_ms: float

    def to_dict(self) -> dict[str, Any]:
        return {
            "word": self.word,
            "char_start": int(self.char_start),
            "char_end": int(self.char_end),
            "start_ms": round(float(self.start_ms), 2),
            "end_ms": round(float(self.end_ms), 2),
        }


def _strip_stress(ph: str) -> str:
    base = "".join(ch for ch in unicodedata.normalize("NFD", ph) if ch not in _STRESS_AND_LENGTH_CHARS)
    return base or ph


def _clean_word_for_phonemizer(token: str) -> str:
    stripped = _STRIP_OUTER_PUNCT_RE.sub("", token)
    return stripped


def _extract_expected_phonemes(voice: PiperVoice, word_text: str) -> list[str]:
    clean = _clean_word_for_phonemizer(word_text)
    if not clean or not any(ch.isalnum() for ch in clean):
        return []
    try:
        sentence_phonemes = voice.phonemize(clean)
    except Exception:
        return []
    phonemes: list[str] = []
    for sent in sentence_phonemes:
        for ph in sent:
            if ph in _IGNORED_PHONEME_CHARS or ph.isspace():
                continue
            phonemes.append(ph)
    return phonemes


@dataclass(frozen=True)
class _ActualPhonemeSpan:
    phoneme: str
    base: str
    start_sample: int
    end_sample: int
    had_gap_before: bool


@dataclass(frozen=True)
class _ExpectedPhonemeSlot:
    word_idx: int
    is_word_start: bool
    phoneme: str
    base: str


def _collect_actual_phonemes(
    audio_chunks: Sequence[AudioChunk],
    start_sample_offset: int,
) -> tuple[list[_ActualPhonemeSpan], int]:
    """
    Flatten VITS PhonemeAlignments across chunks into spoken phoneme sample spans.

    Returns (spoken_phoneme_spans, next_sample_offset). Notice BOS/EOS/whitespace/punct
    still advance the exact sample cursor so word times remain locked to PCM audio samples.
    """
    spoken: list[_ActualPhonemeSpan] = []
    cursor = max(0, int(start_sample_offset))
    had_gap = True

    for chunk in audio_chunks:
        chunk_samples = int(chunk.audio_int16_array.size)
        alignments: Optional[list[PhonemeAlignment]] = chunk.phoneme_alignments
        if not alignments:
            return [], start_sample_offset + chunk_samples

        pa_sum = 0
        for pa in alignments:
            n_samp = max(0, int(pa.num_samples))
            p_start = cursor
            p_end = cursor + n_samp
            cursor = p_end
            pa_sum += n_samp

            ph = pa.phoneme
            if ph == BOS or ph == EOS:
                had_gap = True
                continue
            if ph in _IGNORED_PHONEME_CHARS or ph.isspace():
                had_gap = True
                continue
            spoken.append(
                _ActualPhonemeSpan(
                    phoneme=ph,
                    base=_strip_stress(ph),
                    start_sample=p_start,
                    end_sample=p_end,
                    had_gap_before=had_gap,
                )
            )
            had_gap = False

        # Guard if PCM sample length differs slightly from alignment sum on trailing edge
        if pa_sum != chunk_samples:
            cursor = (cursor - pa_sum) + chunk_samples

    return spoken, cursor


def _align_phonemes_monotonic(
    expected: list[_ExpectedPhonemeSlot],
    actual: list[_ActualPhonemeSpan],
) -> list[list[int]]:
    """
    Monotonic sequence alignment mapping each expected phoneme i to actual indices [j...].
    Returns per-expected-index matched actual indices (length len(expected)).
    """
    n_exp = len(expected)
    n_act = len(actual)
    result: list[list[int]] = [[] for _ in range(n_exp)]
    if n_exp == 0 or n_act == 0:
        return result

    # Ultra-fast exact or base-exact path
    if n_exp == n_act and all(expected[i].base == actual[i].base for i in range(n_exp)):
        for i in range(n_exp):
            result[i].append(i)
        return result

    # Banded Needleman-Wunsch DP
    # State actions: 0 = diag (match/sub exp[i-1] with act[j-1]), 1 = up (skip exp), 2 = left (extra act)
    neg_inf = -10**9
    band = max(48, abs(n_act - n_exp) + 32)
    rows = n_exp + 1
    cols = n_act + 1

    # Use flat dicts/lists for bounded band memory & speed on sentence chunks
    dp = [[neg_inf] * cols for _ in range(rows)]
    back = [[0] * cols for _ in range(rows)]
    dp[0][0] = 0
    for i in range(1, rows):
        if i <= band:
            dp[i][0] = dp[i - 1][0] - 2
            back[i][0] = 1
    for j in range(1, cols):
        if j <= band:
            dp[0][j] = dp[0][j - 1] - 2
            back[0][j] = 2

    ratio = n_act / float(max(1, n_exp))
    for i in range(1, rows):
        exp_slot = expected[i - 1]
        center = int(round(i * ratio))
        j_lo = max(1, center - band)
        j_hi = min(n_act, center + band)
        for j in range(j_lo, j_hi + 1):
            act_slot = actual[j - 1]
            if exp_slot.phoneme == act_slot.phoneme:
                sub_score = 4
            elif exp_slot.base == act_slot.base:
                sub_score = 3
            else:
                sub_score = -2

            # Encourage aligning word starts right after a pause/space in the phoneme stream
            if exp_slot.is_word_start and act_slot.had_gap_before and sub_score > 0:
                sub_score += 2

            best = neg_inf
            act_code = 0

            diag = dp[i - 1][j - 1]
            if diag > neg_inf // 2:
                cand = diag + sub_score
                best = cand
                act_code = 0

            up = dp[i - 1][j]
            if up > neg_inf // 2:
                cand = up - 2
                if cand > best:
                    best = cand
                    act_code = 1

            left = dp[i][j - 1]
            if left > neg_inf // 2:
                cand = left - 2
                if cand > best:
                    best = cand
                    act_code = 2

            dp[i][j] = best
            back[i][j] = act_code

    # Unbanded fallback only if banded end cell was unreachable (extreme mismatch)
    if dp[n_exp][n_act] <= neg_inf // 2:
        for i in range(1, rows):
            exp_slot = expected[i - 1]
            for j in range(1, cols):
                act_slot = actual[j - 1]
                sub_score = 4 if exp_slot.phoneme == act_slot.phoneme else (3 if exp_slot.base == act_slot.base else -2)
                if exp_slot.is_word_start and act_slot.had_gap_before and sub_score > 0:
                    sub_score += 2
                d = dp[i - 1][j - 1] + sub_score
                u = dp[i - 1][j] - 2
                l = dp[i][j - 1] - 2
                if d >= u and d >= l:
                    dp[i][j] = d
                    back[i][j] = 0
                elif u >= l:
                    dp[i][j] = u
                    back[i][j] = 1
                else:
                    dp[i][j] = l
                    back[i][j] = 2

    # Backtrack matched (i-1, j-1) pairs and attach extra inserted phonemes inside a word
    i, j = n_exp, n_act
    inserted_act: list[tuple[int, int]] = []
    while i > 0 or j > 0:
        code = back[i][j] if i >= 0 and j >= 0 else 0
        if i > 0 and j > 0 and code == 0:
            result[i - 1].append(j - 1)
            i -= 1
            j -= 1
        elif i > 0 and (j == 0 or code == 1):
            i -= 1
        else:
            if j > 0:
                inserted_act.append((max(0, i - 1), j - 1))
                j -= 1
            else:
                break

    for exp_idx, act_idx in inserted_act:
        if 0 <= exp_idx < n_exp:
            # Attach trailing inserted coarticulation phoneme only if contiguous inside same word
            if result[exp_idx]:
                result[exp_idx].append(act_idx)

    for lst in result:
        lst.sort()
    return result


def align_spoken_chunks_to_words(
    voice: PiperVoice,
    spoken_text: str,
    audio_chunks: Sequence[AudioChunk],
    start_sample_offset: int,
    sample_rate: int,
) -> tuple[list[WordTiming], int]:
    """
    Compute verified word-level timestamps from Piper's native VITS phoneme durations.

    Returns `(word_timings, next_sample_offset)` with char_start/char_end relative to
    `spoken_text` and start_ms/end_ms strictly matching cumulative audio samples.
    Returns `([], next_sample_offset)` if alignment outputs are unavailable on the voice.
    """
    if sample_rate <= 0:
        return [], start_sample_offset

    actual_phonemes, next_sample_offset = _collect_actual_phonemes(
        audio_chunks, start_sample_offset=start_sample_offset
    )
    if not actual_phonemes:
        return [], next_sample_offset

    tokens: list[tuple[str, int, int, list[str]]] = []
    for match in _TOKEN_RE.finditer(spoken_text):
        tok = match.group(0)
        if not any(ch.isalnum() for ch in tok):
            continue
        exp_phs = _extract_expected_phonemes(voice, tok)
        if exp_phs:
            tokens.append((tok, match.start(), match.end(), exp_phs))

    if not tokens:
        return [], next_sample_offset

    expected_slots: list[_ExpectedPhonemeSlot] = []
    for w_idx, (_tok, _cs, _ce, exp_phs) in enumerate(tokens):
        for p_idx, ph in enumerate(exp_phs):
            expected_slots.append(
                _ExpectedPhonemeSlot(
                    word_idx=w_idx,
                    is_word_start=(p_idx == 0),
                    phoneme=ph,
                    base=_strip_stress(ph),
                )
            )

    matched = _align_phonemes_monotonic(expected_slots, actual_phonemes)

    # Aggregate actual phoneme sample indices per word
    word_act_indices: list[list[int]] = [[] for _ in range(len(tokens))]
    for exp_idx, act_list in enumerate(matched):
        if act_list:
            word_act_indices[expected_slots[exp_idx].word_idx].extend(act_list)

    timings: list[WordTiming] = []
    ms_per_sample = 1000.0 / float(sample_rate)
    chunk_end_sample = next_sample_offset
    prev_end_sample = actual_phonemes[0].start_sample

    for w_idx, (tok, c_start, c_end, _exp) in enumerate(tokens):
        indices = sorted(set(word_act_indices[w_idx]))
        if indices:
            s_start = actual_phonemes[indices[0]].start_sample
            s_end = actual_phonemes[indices[-1]].end_sample
        else:
            # Word elided by phonemizer (e.g. silent symbol); anchor cleanly at cursor without inventing duration
            next_anchor = next(
                (
                    actual_phonemes[min(word_act_indices[k])].start_sample
                    for k in range(w_idx + 1, len(tokens))
                    if word_act_indices[k]
                ),
                chunk_end_sample,
            )
            s_start = max(prev_end_sample, min(prev_end_sample, next_anchor))
            s_end = max(s_start, min(next_anchor, s_start))

        s_start = max(prev_end_sample, min(s_start, chunk_end_sample))
        s_end = max(s_start, min(s_end, chunk_end_sample))
        prev_end_sample = s_end

        timings.append(
            WordTiming(
                word=tok,
                char_start=c_start,
                char_end=c_end,
                start_ms=s_start * ms_per_sample,
                end_ms=s_end * ms_per_sample,
            )
        )

    return timings, next_sample_offset


def _tokenize_spans(text: str) -> list[tuple[str, int, int]]:
    return [
        (m.group(0), m.start(), m.end())
        for m in _TOKEN_RE.finditer(text)
        if any(ch.isalnum() for ch in m.group(0))
    ]


def _subalign_replace_block(
    spoken_slice: Sequence[tuple[str, int, int]],
    source_slice: Sequence[tuple[str, int, int]],
) -> list[tuple[int, int]]:
    """
    Monotonically map each spoken token in a multi-token replace block onto its best
    matching source token(s) without collapsing distinct source words into one blob.
    """
    n_sp = len(spoken_slice)
    n_src = len(source_slice)
    if n_src == 1:
        return [(source_slice[0][1], source_slice[0][2])] * n_sp

    # Split alphanumeric subtokens for similarity matching (e.g. "12-15." -> {"12", "15"}, "O(n^2)" -> {"o", "n", "2"})
    def _subtokens(tok: str) -> set[str]:
        return set(re.findall(r"[a-z0-9]+", tok.lower()))

    sp_subs = [_subtokens(t[0]) for t in spoken_slice]
    src_subs = [_subtokens(t[0]) for t in source_slice]

    # Monotonic DP maximizing subtoken overlap + proportional position alignment
    assigned_idx: list[int] = [0] * n_sp
    cursor = 0
    for i in range(n_sp):
        expected_j = (i * (n_src - 1)) / float(max(1, n_sp - 1))
        best_j = cursor
        best_score = -10**9
        for j in range(cursor, n_src):
            overlap = len(sp_subs[i] & src_subs[j])
            # Encourage progressing onto unvisited source words proportionally
            dist_penalty = abs(j - expected_j) * 0.35
            score = overlap * 4.0 - dist_penalty
            if score > best_score:
                best_score = score
                best_j = j
        assigned_idx[i] = best_j
        cursor = best_j

    return [(source_slice[j][1], source_slice[j][2]) for j in assigned_idx]


def map_spoken_timings_to_source_text(
    timings: Sequence[WordTiming],
    spoken_text: str,
    source_text: str,
    source_offset: int = 0,
) -> list[WordTiming]:
    """
    Map verified WordTiming character offsets from `spoken_text` back to `source_text`
    shifted by `source_offset` so normalization (e.g. abbreviations/dashes) highlights
    the exact original words.
    """
    if not timings:
        return []
    if spoken_text == source_text:
        return [
            WordTiming(
                word=t.word,
                char_start=source_offset + t.char_start,
                char_end=source_offset + t.char_end,
                start_ms=t.start_ms,
                end_ms=t.end_ms,
            )
            for t in timings
        ]

    spoken_tokens = _tokenize_spans(spoken_text)
    source_tokens = _tokenize_spans(source_text)
    if not spoken_tokens or not source_tokens:
        return [
            WordTiming(
                word=t.word,
                char_start=source_offset,
                char_end=source_offset + len(source_text),
                start_ms=t.start_ms,
                end_ms=t.end_ms,
            )
            for t in timings
        ]

    # Map each spoken token index to a [source_start, source_end) char span via SequenceMatcher opcodes
    sp_norm = [re.sub(r"[\W_]+", "", tok[0].lower()) or tok[0].lower() for tok in spoken_tokens]
    src_norm = [re.sub(r"[\W_]+", "", tok[0].lower()) or tok[0].lower() for tok in source_tokens]

    token_char_map: dict[tuple[int, int], tuple[int, int]] = {}
    sm = SequenceMatcher(None, sp_norm, src_norm, autojunk=False)
    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag == "equal":
            for k in range(i2 - i1):
                sp_tok = spoken_tokens[i1 + k]
                src_tok = source_tokens[j1 + k]
                token_char_map[(sp_tok[1], sp_tok[2])] = (src_tok[1], src_tok[2])
        elif tag == "replace" and (i2 - i1) > 0 and (j2 - j1) > 0:
            if (i2 - i1) >= 2 and (j2 - j1) >= 2:
                sub_spans = _subalign_replace_block(
                    spoken_tokens[i1:i2], source_tokens[j1:j2]
                )
                for offset, sp_idx in enumerate(range(i1, i2)):
                    sp_tok = spoken_tokens[sp_idx]
                    token_char_map[(sp_tok[1], sp_tok[2])] = sub_spans[offset]
            else:
                src_start = source_tokens[j1][1]
                src_end = source_tokens[j2 - 1][2]
                for sp_idx in range(i1, i2):
                    sp_tok = spoken_tokens[sp_idx]
                    token_char_map[(sp_tok[1], sp_tok[2])] = (src_start, src_end)
        elif tag == "delete":
            anchor_pos = source_tokens[min(j1, len(source_tokens) - 1)]
            for sp_idx in range(i1, i2):
                sp_tok = spoken_tokens[sp_idx]
                token_char_map[(sp_tok[1], sp_tok[2])] = (anchor_pos[1], anchor_pos[2])

    mapped: list[WordTiming] = []
    for t in timings:
        span = token_char_map.get((t.char_start, t.char_end))
        if span is None:
            # Union across all overlapping token spans so multi-token coalesced chunks never truncate trailing words
            overlapping = [
                v
                for (cs, ce), v in token_char_map.items()
                if min(ce, t.char_end) > max(cs, t.char_start)
            ]
            if overlapping:
                span = (min(v[0] for v in overlapping), max(v[1] for v in overlapping))
            else:
                span = (0, len(source_text))
        next_wt = WordTiming(
            word=source_text[span[0] : span[1]] or t.word,
            char_start=source_offset + span[0],
            char_end=source_offset + span[1],
            start_ms=t.start_ms,
            end_ms=t.end_ms,
        )
        # Coalesce multi-word expansions pointing to the exact same original word (e.g. "$5.00" -> "five dollars")
        if (
            mapped
            and mapped[-1].char_start == next_wt.char_start
            and mapped[-1].char_end == next_wt.char_end
        ):
            prev = mapped[-1]
            mapped[-1] = WordTiming(
                word=prev.word,
                char_start=prev.char_start,
                char_end=prev.char_end,
                start_ms=prev.start_ms,
                end_ms=max(prev.end_ms, next_wt.end_ms),
            )
        else:
            mapped.append(next_wt)
    return mapped


def serialize_word_timings_compact(timings: Iterable[dict[str, Any] | WordTiming]) -> str:
    """Serialize word timings concisely as [[charStart, charEnd, startMs, endMs], ...] JSON."""
    rows: list[list[Any]] = []
    for item in timings:
        if isinstance(item, WordTiming):
            rows.append(
                [
                    int(item.char_start),
                    int(item.char_end),
                    round(float(item.start_ms), 1),
                    round(float(item.end_ms), 1),
                ]
            )
        else:
            rows.append(
                [
                    int(item["char_start"]),
                    int(item["char_end"]),
                    round(float(item["start_ms"]), 1),
                    round(float(item["end_ms"]), 1),
                ]
            )
    return json.dumps(rows, separators=(",", ":"))
