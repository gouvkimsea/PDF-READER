import type { NarrationStyleId, TTSProviderId } from '../../types';
import type { PreprocessContext, SpeechPreprocessorConfig } from './speechPreprocessor';

export type SyncGranularity = 'word' | 'sentence';

export interface VerifiedWordAlignment {
  word: string;
  charStart: number;
  charEnd: number;
  startMs: number;
  endMs: number;
}

export interface AudioAlignmentMetadata {
  kind: 'sentence-only' | 'verified-word-timestamps';
  words?: VerifiedWordAlignment[];
}

export interface SpeakCallbacks {
  onStart?: (durationMs?: number) => void;
  /**
   * Notifies the UI whether verified word-level boundary synchronization is active
   * or whether sentence-level fallback highlighting should be used.
   */
  onBoundaryModeChange?: (mode: SyncGranularity) => void;
  /**
   * Fires ONLY when the underlying engine provides verified character/word boundary events
   * (or verified media-time word alignment for audio streams).
   * charIndex is relative to the full sentence text passed to speak().
   */
  onWordBoundary?: (charIndex: number, charLength?: number) => void;
  /**
   * Fires when verified audio-aligned word timestamps are ready for the active segment.
   */
  onAlignmentReady?: (words: VerifiedWordAlignment[], mode: SyncGranularity) => void;
  /**
   * Fires continuously with verified media playback timing (never estimated or simulated).
   */
  onTimeUpdate?: (currentTimeMs: number, durationMs: number) => void;
  /**
   * Fires when a segment cannot be spoken (e.g. non-speakable punctuation only) so the session can mark it skipped cleanly.
   */
  onSkipped?: (reason: string) => void;
  onEnd?: (durationMs?: number) => void;
  onError?: (errorMessage: string) => void;
}

export interface PrefetchCandidateItem {
  text: string;
  sentenceId?: string;
  sequenceIndex?: number;
  preprocessContext?: PreprocessContext;
  preprocessing?: Partial<SpeechPreprocessorConfig>;
}

export interface SpeakRequest {
  text: string;
  rate: number;
  volume: number;
  voiceId: string;
  /** Optional document identifier used to prioritize the active document and cancel stale prefetches. */
  documentId?: string;
  pitch?: number;
  styleId?: NarrationStyleId;
  stylePrompt?: string;
  /** Legacy list of upcoming sentence texts to prefetch */
  prefetchNextTexts?: string[];
  /** Ordered lookahead items with structural context & IDs for bounded background generation */
  prefetchNextItems?: PrefetchCandidateItem[];
  /** True when starting playback or entering a new paragraph for a subtle fade-in. */
  isParagraphStart?: boolean;
  /** True when ending a paragraph, page, or queue for a subtle tail fade-out. */
  isParagraphEnd?: boolean;
  /** Optional character offset inside `text` to resume mid-sentence (e.g. after speed/voice change while paused). */
  startCharOffset?: number;
  /** Optional verified playback start position in milliseconds (used for pause/seek/restart recovery). */
  startTimeMs?: number;
  /** Optional unique segment identifier (e.g. sentenceId) tracked by AudioSyncSession. */
  segmentId?: string;
  /** Monotonic revision of the segment so stale audio events from regenerated segments are ignored. */
  revision?: number;
  /** Optional structural context (e.g. heading, list, table) for context-aware speech normalization. */
  preprocessContext?: PreprocessContext;
  /** Optional per-request preprocessing rule overrides (defaults to enabled config). */
  preprocessing?: Partial<SpeechPreprocessorConfig>;
}

export interface TTSProvider {
  readonly id: TTSProviderId;
  readonly label: string;
  readonly isCloudNeural: boolean;
  isSupported(): boolean;
  speak(request: SpeakRequest, callbacks: SpeakCallbacks): Promise<void>;
  pause(): void;
  resume(): void;
  stop(): void;
  setVolume(volume: number): void;
  setRate(rate: number): void;
  seekAudio?(timeMs: number): void;
  syncNow?(): void;
  getPlaybackPosition?(): { currentTimeMs: number; durationMs: number } | null;
  previewVoice(
    voiceId: string,
    rate: number,
    volume: number,
    options?: { pitch?: number; styleId?: NarrationStyleId; stylePrompt?: string; sampleText?: string }
  ): Promise<void>;
}
