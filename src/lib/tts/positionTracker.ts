import { splitIntoSpeechChunks } from '../textExtraction';
import {
  buildNaturalSpeechMap,
  mapSpokenRangeToOriginal,
  type SpeechTextMap,
} from '../textNormalization';
import { extractWordRangesFromText } from './wordSync';
import type { SyncGranularity } from './types';

export type VoiceBoundaryCapability = 'unknown' | 'supported' | 'unsupported';

interface VoiceStats {
  capability: VoiceBoundaryCapability;
  missedMultiWordChunks: number;
}

export interface SpeechChunk {
  text: string;
  offset: number;
  wordCount: number;
}

export interface TrackedSpeechPosition {
  sentenceId?: string;
  granularity: SyncGranularity;
  originalStart: number;
  originalEnd: number;
  wordText: string;
  chunkIndex: number;
  chunkCount: number;
}

const SPEAKABLE_CHAR_RE = /[A-Za-z0-9\u00C0-\u024F\u0400-\u04FF\u0600-\u06FF\u4E00-\u9FFF]/;

/**
 * Infer word length at `charIndex` inside `text` when a browser (e.g. Safari/Firefox)
 * omits `SpeechSynthesisEvent.charLength`.
 */
export function inferWordLengthAt(text: string, charIndex: number): number {
  if (charIndex < 0 || charIndex >= text.length) return 0;
  let end = charIndex;
  while (end < text.length && !/\s/.test(text[end])) {
    // Stop before trailing sentence-ending punctuation if it's not internal apostrophe/hyphen
    if (end > charIndex && /[,.;:!?)"'\]”’]$/.test(text[end])) {
      break;
    }
    end++;
  }
  return Math.max(1, end - charIndex);
}

/**
 * Tracks per-voice SpeechSynthesis `onboundary` reliability across utterances so
 * unsupported or end-burst voices fall back cleanly to sentence-level tracking.
 */
export class VoiceBoundaryMonitor {
  private readonly cache = new Map<string, VoiceStats>();

  getCapability(voiceKey: string): VoiceBoundaryCapability {
    return this.cache.get(voiceKey)?.capability ?? 'unknown';
  }

  recordSupported(voiceKey: string): void {
    const existing = this.cache.get(voiceKey);
    if (existing?.capability === 'supported') return;
    this.cache.set(voiceKey, {
      capability: 'supported',
      missedMultiWordChunks: 0,
    });
  }

  recordUnsupported(voiceKey: string): void {
    const prev = this.cache.get(voiceKey);
    this.cache.set(voiceKey, {
      capability: 'unsupported',
      missedMultiWordChunks: (prev?.missedMultiWordChunks ?? 0) + 1,
    });
  }

  evaluateChunkCompletion(
    voiceKey: string,
    chunkWordCount: number,
    distinctOffsetCount: number,
    firstBoundaryMs: number,
    lastBoundaryMs: number
  ): void {
    if (chunkWordCount < 3) return;

    // Multi-word chunk ended with zero advancing boundaries (0 or only 1 dummy offset)
    if (distinctOffsetCount <= 1) {
      this.recordUnsupported(voiceKey);
      return;
    }

    // Engine buffered and dumped all boundary callbacks simultaneously near onend (< 8ms per step)
    const spanMs = lastBoundaryMs - firstBoundaryMs;
    const minRealisticSpanMs = Math.min(18, (distinctOffsetCount - 1) * 8);
    if (spanMs < minRealisticSpanMs) {
      this.recordUnsupported(voiceKey);
    }
  }
}

export interface SpeechPositionTrackerOptions {
  originalText: string;
  sentenceId?: string;
  voiceKey: string;
  startCharOffset?: number;
  maxChunkChars?: number;
  monitor?: VoiceBoundaryMonitor;
}

/**
 * Standalone, framework-free state machine that tracks SpeechSynthesisUtterance progress
 * (`onstart`, `onboundary`, `onend`, `onerror`) across multi-chunk speech and maps every
 * spoken character range back to the extracted PDF sentence text.
 */
export class SpeechPositionTracker {
  readonly originalText: string;
  readonly sentenceId?: string;
  readonly voiceKey: string;
  readonly speechMap: SpeechTextMap;
  readonly chunks: SpeechChunk[];

  private readonly effectiveSliceStart: number;
  private readonly monitor: VoiceBoundaryMonitor;

  private granularity: SyncGranularity = 'sentence';
  private lastAcceptedOriginalStart = -1;
  private currentOriginalStart: number;
  private currentOriginalEnd: number;

  // Per-chunk tracking state
  private activeChunkIndex = -1;
  private chunkSettled = false;
  private lastAcceptedChunkCharIndex = -1;
  private seenDistinctOffsets = new Set<number>();
  private firstBoundaryMs = 0;
  private lastBoundaryMs = 0;

  constructor(options: SpeechPositionTrackerOptions) {
    this.originalText = options.originalText;
    this.sentenceId = options.sentenceId;
    this.voiceKey = options.voiceKey;
    this.monitor = options.monitor ?? new VoiceBoundaryMonitor();
    this.speechMap = buildNaturalSpeechMap(options.originalText);

    const fullNatural = this.speechMap.spokenText;
    let sliceStart = 0;
    if (typeof options.startCharOffset === 'number' && options.startCharOffset > 0 && fullNatural) {
      const idx = this.speechMap.charToOriginal.findIndex(
        (r) => r.start >= options.startCharOffset!
      );
      if (idx > 0 && idx < fullNatural.length) {
        let wordStart = idx;
        while (wordStart > 0 && !/\s/.test(fullNatural[wordStart - 1])) {
          wordStart--;
        }
        sliceStart = wordStart;
      }
    }

    const rawSlice = fullNatural.slice(sliceStart);
    const leadTrim = rawSlice.length - rawSlice.trimStart().length;
    const spokenSlice = rawSlice.trim();
    this.effectiveSliceStart = sliceStart + leadTrim;

    const rawChunks = spokenSlice
      ? splitIntoSpeechChunks(spokenSlice, options.maxChunkChars ?? 220)
      : [];
    this.chunks = rawChunks.map((c) => ({
      text: c.text,
      offset: c.offset,
      wordCount: extractWordRangesFromText(c.text).length,
    }));

    this.currentOriginalStart = options.startCharOffset ?? 0;
    this.currentOriginalEnd = this.currentOriginalStart;
  }

  getGranularity(): SyncGranularity {
    return this.granularity;
  }

  getLastOriginalOffset(): number {
    return this.currentOriginalStart;
  }

  getLastChunkCharOffset(): number {
    return Math.max(0, this.lastAcceptedChunkCharIndex);
  }

  getCurrentPosition(): TrackedSpeechPosition {
    return {
      sentenceId: this.sentenceId,
      granularity: this.granularity,
      originalStart: this.currentOriginalStart,
      originalEnd: this.currentOriginalEnd,
      wordText:
        this.currentOriginalEnd > this.currentOriginalStart
          ? this.originalText.slice(this.currentOriginalStart, this.currentOriginalEnd)
          : '',
      chunkIndex: Math.max(0, this.activeChunkIndex),
      chunkCount: this.chunks.length,
    };
  }

  handleStart(chunkIndex: number): void {
    this.activeChunkIndex = chunkIndex;
    this.chunkSettled = false;
    this.lastAcceptedChunkCharIndex = -1;
    this.seenDistinctOffsets.clear();
    this.firstBoundaryMs = 0;
    this.lastBoundaryMs = 0;
  }

  /**
   * Process a native `SpeechSynthesisUtterance.onboundary` event.
   * Returns a `TrackedSpeechPosition` when a verified word position advances,
   * or `null` if the event should be ignored (punctuation, duplicate, out-of-order,
   * sentence boundary, or unsupported voice).
   */
  handleBoundary(
    chunkIndex: number,
    event: { name?: string; charIndex?: number; charLength?: number },
    nowMs: number = typeof performance !== 'undefined' ? performance.now() : Date.now()
  ): { position: TrackedSpeechPosition | null; granularityChangedTo?: SyncGranularity } {
    if (this.chunkSettled || chunkIndex !== this.activeChunkIndex) {
      return { position: null };
    }
    const chunk = this.chunks[chunkIndex];
    if (!chunk) return { position: null };

    // Only track verified word boundaries (ignore sentence / other non-word events)
    if (event.name && event.name !== 'word') {
      return { position: null };
    }

    const charIndex = event.charIndex;
    if (
      typeof charIndex !== 'number' ||
      !Number.isFinite(charIndex) ||
      charIndex < 0 ||
      charIndex >= chunk.text.length
    ) {
      return { position: null };
    }

    if (this.monitor.getCapability(this.voiceKey) === 'unsupported') {
      return { position: null };
    }

    // Enforce monotonic progression within the chunk
    if (charIndex <= this.lastAcceptedChunkCharIndex) {
      return { position: null };
    }

    const rawCharLen =
      typeof event.charLength === 'number' &&
      Number.isFinite(event.charLength) &&
      event.charLength > 0
        ? Math.min(event.charLength, chunk.text.length - charIndex)
        : inferWordLengthAt(chunk.text, charIndex);

    const spokenSlice = chunk.text.slice(charIndex, charIndex + rawCharLen);
    // Ignore pure whitespace or punctuation boundary ticks
    if (!SPEAKABLE_CHAR_RE.test(spokenSlice)) {
      return { position: null };
    }

    if (this.seenDistinctOffsets.size === 0) {
      this.firstBoundaryMs = nowMs;
    }
    this.lastBoundaryMs = nowMs;
    this.seenDistinctOffsets.add(charIndex);

    const fullSpokenIndex = this.effectiveSliceStart + chunk.offset + charIndex;
    const mapped = mapSpokenRangeToOriginal(this.speechMap, fullSpokenIndex, rawCharLen);

    if (mapped.start < this.lastAcceptedOriginalStart) {
      return { position: null };
    }

    this.lastAcceptedChunkCharIndex = charIndex;
    this.lastAcceptedOriginalStart = mapped.start;
    this.currentOriginalStart = mapped.start;
    this.currentOriginalEnd = Math.max(mapped.start + 1, mapped.end);

    if (
      this.seenDistinctOffsets.size >= 2 &&
      this.lastBoundaryMs - this.firstBoundaryMs >= 16
    ) {
      this.monitor.recordSupported(this.voiceKey);
    }

    let granularityChangedTo: SyncGranularity | undefined;
    if (this.granularity !== 'word') {
      this.granularity = 'word';
      granularityChangedTo = 'word';
    }

    return {
      position: this.getCurrentPosition(),
      granularityChangedTo,
    };
  }

  handleEnd(chunkIndex: number): void {
    if (this.chunkSettled || chunkIndex !== this.activeChunkIndex) return;
    this.chunkSettled = true;
    const chunk = this.chunks[chunkIndex];
    if (!chunk) return;

    this.monitor.evaluateChunkCompletion(
      this.voiceKey,
      chunk.wordCount,
      this.seenDistinctOffsets.size,
      this.firstBoundaryMs,
      this.lastBoundaryMs
    );

    if (
      this.monitor.getCapability(this.voiceKey) === 'unsupported' &&
      this.granularity !== 'sentence'
    ) {
      this.granularity = 'sentence';
    }
  }

  handleError(chunkIndex: number): void {
    if (chunkIndex === this.activeChunkIndex) {
      this.chunkSettled = true;
    }
  }

  /**
   * Slice remaining text in `chunkIndex` from the last accepted spoken offset
   * for seamless browser recovery if native `resume()` drops the utterance.
   */
  sliceChunkForRecovery(chunkIndex: number): void {
    const chunk = this.chunks[chunkIndex];
    if (!chunk) return;
    const startInChunk = this.getLastChunkCharOffset();
    if (startInChunk > 0 && startInChunk < chunk.text.length - 1) {
      const subSlice = chunk.text.slice(startInChunk).trimStart();
      const trimDelta = chunk.text.slice(startInChunk).length - subSlice.length;
      if (subSlice) {
        this.chunks[chunkIndex] = {
          text: subSlice,
          offset: chunk.offset + startInChunk + trimDelta,
          wordCount: extractWordRangesFromText(subSlice).length,
        };
      }
    }
  }
}
