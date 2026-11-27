import type { NarrationStyleId, TTSProviderId } from '../../types';

export type SyncGranularity = 'word' | 'sentence';

export interface SpeakCallbacks {
  onStart?: () => void;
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
  onEnd?: () => void;
  onError?: (errorMessage: string) => void;
}

export interface SpeakRequest {
  text: string;
  rate: number;
  volume: number;
  voiceId: string;
  pitch?: number;
  styleId?: NarrationStyleId;
  stylePrompt?: string;
  /** Optional upcoming sentences to prefetch (used by cloud AI providers for seamless flow) */
  prefetchNextTexts?: string[];
  /** True when starting playback or entering a new paragraph for a subtle fade-in. */
  isParagraphStart?: boolean;
  /** True when ending a paragraph, page, or queue for a subtle tail fade-out. */
  isParagraphEnd?: boolean;
  /** Optional character offset inside `text` to resume mid-sentence (e.g. after speed/voice change while paused). */
  startCharOffset?: number;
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
  previewVoice(
    voiceId: string,
    rate: number,
    volume: number,
    options?: { pitch?: number; styleId?: NarrationStyleId; stylePrompt?: string; sampleText?: string }
  ): Promise<void>;
}
