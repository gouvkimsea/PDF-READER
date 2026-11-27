import type { WordBox } from '../../types';

export interface WordRange {
  text: string;
  startChar: number;
  endChar: number;
}

export interface WordTimingEntry {
  wordIndex: number;
  text: string;
  startChar: number;
  endChar: number;
  startMs: number;
  endMs: number;
}

/**
 * Extract whitespace-delimited word character ranges from any sentence string.
 */
export function extractWordRangesFromText(text: string): WordRange[] {
  const ranges: WordRange[] = [];
  const regex = /\S+/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    ranges.push({
      text: match[0],
      startChar: match.index,
      endChar: match.index + match[0].length,
    });
  }
  return ranges;
}

function getWordSpeechWeight(wordText: string): number {
  const coreChars = wordText.replace(/[^A-Za-z0-9\u00C0-\u024F]/g, '').length;
  const baseWeight = Math.max(2.2, coreChars || wordText.length || 1);
  let pauseWeight = 0.6;
  if (/[.!?]["')\]”’]*$/.test(wordText)) {
    pauseWeight = 3.2;
  } else if (/[,;:—–]["')\]”’]*$/.test(wordText)) {
    pauseWeight = 2.0;
  }
  return baseWeight + pauseWeight;
}

/**
 * Build a monotonic spoken-time timeline [startMs, endMs] across all words
 * of a sentence for a known audio clip duration (ms).
 */
export function buildWordTimingTimeline(
  words: readonly WordRange[],
  durationMs: number
): WordTimingEntry[] {
  if (words.length === 0 || !Number.isFinite(durationMs) || durationMs <= 0) {
    return [];
  }

  const weights = words.map((w) => getWordSpeechWeight(w.text));
  const totalWeight = weights.reduce((acc, w) => acc + w, 0);
  if (totalWeight <= 0) return [];

  // Leave a subtle 4% trailing tail for sentence-end decay while keeping every word covered
  const activeSpanMs = durationMs * 0.96;
  let cursorMs = 0;

  return words.map((word, idx) => {
    const sliceMs = (weights[idx] / totalWeight) * activeSpanMs;
    const startMs = cursorMs;
    const endMs = idx === words.length - 1 ? durationMs : cursorMs + sliceMs;
    cursorMs = endMs;
    return {
      wordIndex: idx,
      text: word.text,
      startChar: word.startChar,
      endChar: word.endChar,
      startMs,
      endMs,
    };
  });
}

/**
 * Find the active word entry at a given playback timestamp (ms).
 */
export function findWordAtTime(
  timeline: readonly WordTimingEntry[],
  currentTimeMs: number
): WordTimingEntry | null {
  if (timeline.length === 0) return null;
  const clamped = Math.max(0, Number.isFinite(currentTimeMs) ? currentTimeMs : 0);

  for (let i = 0; i < timeline.length; i++) {
    const entry = timeline[i];
    if (clamped < entry.endMs) {
      return entry;
    }
  }
  return timeline[timeline.length - 1];
}

/**
 * Estimate sentence spoken duration in ms when Web Speech does not emit native boundary events.
 */
export function estimateSentenceDurationMs(text: string, speed = 1.0): number {
  const words = extractWordRangesFromText(text);
  if (words.length === 0) return 0;
  const safeSpeed = Math.max(0.5, Math.min(2.0, speed || 1.0));
  const totalWeight = words.reduce((acc, w) => acc + getWordSpeechWeight(w.text), 0);
  // Roughly ~58ms per speech weight unit at 1.0x (~160 WPM average)
  const baseMs = Math.max(360, totalWeight * 58);
  return Math.round(baseMs / safeSpeed);
}

/**
 * Map a Web Speech boundary charIndex inside spokenText back to the original sentence's charIndex
 * even when prepareTextForNaturalSpeech normalized separators, bullets, or caps.
 */
export function mapSpokenBoundaryToOriginalCharIndex(
  spokenText: string,
  originalText: string,
  spokenCharIndex: number
): number {
  const safeIdx = Math.max(0, Math.min(spokenCharIndex, spokenText.length));
  if (spokenText === originalText) {
    return safeIdx;
  }

  const spokenWords = extractWordRangesFromText(spokenText);
  const originalWords = extractWordRangesFromText(originalText);
  if (spokenWords.length === 0 || originalWords.length === 0) {
    return 0;
  }

  let spokenWordIdx = spokenWords.findIndex(
    (w) => safeIdx >= w.startChar && safeIdx < w.endChar
  );
  if (spokenWordIdx === -1) {
    spokenWordIdx = spokenWords.findIndex((w) => w.startChar >= safeIdx);
  }
  if (spokenWordIdx === -1) {
    spokenWordIdx = spokenWords.length - 1;
  }

  // If original text began with a stripped decorative bullet token (e.g. "• "), offset by 1
  const originalOffset =
    originalWords.length > spokenWords.length &&
    /^[•▪◦●■◆▶➤\-–—|]+$/.test(originalWords[0].text)
      ? 1
      : 0;

  const playableCount = Math.max(1, originalWords.length - originalOffset);
  const ratio = spokenWords.length > 1 ? spokenWordIdx / (spokenWords.length - 1) : 0;
  const mappedIdx =
    originalOffset +
    Math.min(
      playableCount - 1,
      Math.max(0, Math.round(ratio * (playableCount - 1)))
    );

  return originalWords[mappedIdx]?.startChar ?? 0;
}

/**
 * Find the matching WordBox inside a SentenceItem for a given character offset.
 * Falls back cleanly to the next word if charIndex points at whitespace or punctuation.
 */
export function findWordBoxByCharIndex(
  words: readonly WordBox[],
  charIndex: number
): WordBox | null {
  if (words.length === 0) return null;
  const exact = words.find((w) => charIndex >= w.startChar && charIndex < w.endChar);
  if (exact) return exact;

  const upcoming = words.find((w) => w.startChar >= charIndex);
  if (upcoming) return upcoming;

  return words[words.length - 1];
}
