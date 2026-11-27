import type { BrowserVoiceOption, NarrationStyleId } from '../../types';
import {
  normalizeBrowserVoices,
  rankBrowserVoiceQuality,
} from '../voiceUtils';
import {
  SpeechPositionTracker,
  VoiceBoundaryMonitor,
  type VoiceBoundaryCapability,
} from './positionTracker';
import type { SpeakCallbacks, SpeakRequest, SyncGranularity, TTSProvider } from './types';
import {
  clampAudioVolume,
  computeParagraphFadePlan,
  DEFAULT_PAUSE_FADE_OUT_MS,
  DEFAULT_RESUME_FADE_IN_MS,
  VolumeFadeController,
} from './volumeFade';
import { estimateSentenceDurationMs } from './wordSync';

interface ActiveParagraphFadeState {
  token: number;
  utterance: SpeechSynthesisUtterance;
  fadeOutMs: number;
  remainingOutDelayMs: number;
  startedAtMs: number;
  outTriggered: boolean;
}

export class BrowserSpeechEngine implements TTSProvider {
  readonly id = 'browser' as const;
  readonly label = 'Browser Web Speech';
  readonly isCloudNeural = false;

  private sessionToken = 0;
  private isPausedState = false;
  private isFadingOutToPause = false;
  private isFadingOutForParagraphEnd = false;
  private endedDuringPause = false;
  private pendingOnEnd: (() => void) | null = null;
  private pendingResumeChunkFn: ((fadeInOnStart?: boolean) => void) | null = null;
  private activeUtterance: SpeechSynthesisUtterance | null = null;
  private cachedRawVoices: SpeechSynthesisVoice[] = [];
  private voiceListeners = new Set<(voices: BrowserVoiceOption[]) => void>();
  private voicesBound = false;
  private voiceRefreshHandler: (() => void) | null = null;
  private voiceInitTimers: number[] = [];
  private startWatchdog: number | null = null;
  private resumeWatchdog: number | null = null;
  private paragraphFadeOutTimer: number | null = null;
  private paragraphFadeState: ActiveParagraphFadeState | null = null;
  private targetVolume = 1;
  private voiceBoundaryMonitor = new VoiceBoundaryMonitor();
  private recoverPausedUtteranceFn: (() => void) | null = null;

  private fadeController = new VolumeFadeController({
    readVolume: () => this.activeUtterance?.volume ?? this.targetVolume,
    applyVolume: (vol) => {
      if (this.activeUtterance) {
        this.activeUtterance.volume = clampAudioVolume(vol);
      }
    },
  });

  constructor() {
    this.bindVoiceLoading();
  }

  isSupported(): boolean {
    return (
      typeof window !== 'undefined' &&
      'speechSynthesis' in window &&
      typeof SpeechSynthesisUtterance !== 'undefined'
    );
  }

  private bindVoiceLoading(): void {
    if (!this.isSupported() || this.voicesBound) return;
    this.voicesBound = true;

    const refresh = () => {
      if (!this.isSupported()) return;
      const list = window.speechSynthesis.getVoices();
      if (list && list.length > 0) {
        this.cachedRawVoices = list;
      }
      const normalized = this.getNormalizedVoices();
      for (const listener of this.voiceListeners) {
        listener(normalized);
      }
    };

    refresh();
    this.voiceRefreshHandler = refresh;

    if (typeof window.speechSynthesis.addEventListener === 'function') {
      window.speechSynthesis.addEventListener('voiceschanged', refresh);
    } else {
      window.speechSynthesis.onvoiceschanged = refresh;
    }

    // Some browsers populate voices asynchronously without firing voiceschanged immediately
    this.voiceInitTimers.push(
      window.setTimeout(refresh, 250),
      window.setTimeout(refresh, 900)
    );
  }

  dispose(): void {
    this.stop();
    for (const id of this.voiceInitTimers) {
      window.clearTimeout(id);
    }
    this.voiceInitTimers = [];
    this.voiceListeners.clear();
    if (this.isSupported() && this.voiceRefreshHandler) {
      if (typeof window.speechSynthesis.removeEventListener === 'function') {
        window.speechSynthesis.removeEventListener('voiceschanged', this.voiceRefreshHandler);
      } else if (window.speechSynthesis.onvoiceschanged === this.voiceRefreshHandler) {
        window.speechSynthesis.onvoiceschanged = null;
      }
    }
    this.voiceRefreshHandler = null;
    this.voicesBound = false;
  }

  subscribeVoices(listener: (voices: BrowserVoiceOption[]) => void): () => void {
    this.bindVoiceLoading();
    this.voiceListeners.add(listener);
    listener(this.getNormalizedVoices());
    return () => {
      this.voiceListeners.delete(listener);
    };
  }

  getNormalizedVoices(): BrowserVoiceOption[] {
    if (!this.isSupported()) return [];
    const live = window.speechSynthesis.getVoices();
    const source = live && live.length > 0 ? live : this.cachedRawVoices;
    return normalizeBrowserVoices(source);
  }

  private resolveRawVoice(voiceURI: string): SpeechSynthesisVoice | null {
    if (!this.isSupported()) return null;
    const live = window.speechSynthesis.getVoices();
    const list = live && live.length > 0 ? live : this.cachedRawVoices;
    if (list.length === 0) return null;
    if (voiceURI) {
      const exact = list.find((v) => v.voiceURI === voiceURI);
      if (exact) return exact;
    }
    const ranked = [...list].sort((a, b) => rankBrowserVoiceQuality(b) - rankBrowserVoiceQuality(a));
    return ranked.find((v) => /^en\b/i.test(v.lang)) ?? ranked[0];
  }

  private getVoiceBoundaryKey(voice: SpeechSynthesisVoice | null): string {
    return voice ? `${voice.voiceURI}|${voice.lang}` : 'system-default';
  }

  getVoiceBoundaryCapability(voiceURI: string): VoiceBoundaryCapability {
    const voice = this.resolveRawVoice(voiceURI);
    return this.voiceBoundaryMonitor.getCapability(this.getVoiceBoundaryKey(voice));
  }

  private clearWatchdog(): void {
    if (this.startWatchdog !== null) {
      window.clearTimeout(this.startWatchdog);
      this.startWatchdog = null;
    }
  }

  private clearResumeWatchdog(): void {
    if (this.resumeWatchdog !== null) {
      window.clearTimeout(this.resumeWatchdog);
      this.resumeWatchdog = null;
    }
  }

  private clearParagraphFadeTimer(): void {
    if (this.paragraphFadeOutTimer !== null) {
      window.clearTimeout(this.paragraphFadeOutTimer);
      this.paragraphFadeOutTimer = null;
    }
    this.paragraphFadeState = null;
    this.isFadingOutForParagraphEnd = false;
  }

  private scheduleParagraphFadeOut(): void {
    if (this.paragraphFadeOutTimer !== null) {
      window.clearTimeout(this.paragraphFadeOutTimer);
      this.paragraphFadeOutTimer = null;
    }
    const state = this.paragraphFadeState;
    if (!state || state.outTriggered || this.isPausedState || this.isFadingOutToPause) return;

    state.startedAtMs = performance.now();
    this.paragraphFadeOutTimer = window.setTimeout(() => {
      this.paragraphFadeOutTimer = null;
      if (
        this.paragraphFadeState !== state ||
        state.token !== this.sessionToken ||
        this.activeUtterance !== state.utterance ||
        this.isPausedState ||
        this.isFadingOutToPause
      ) {
        return;
      }
      state.outTriggered = true;
      this.isFadingOutForParagraphEnd = true;
      this.fadeController.fadeTo({
        toVolume: 0,
        durationMs: state.fadeOutMs,
        onComplete: () => {
          if (state.token !== this.sessionToken) return;
          this.isFadingOutForParagraphEnd = false;
        },
      });
    }, Math.max(0, state.remainingOutDelayMs));
  }

  private pauseParagraphFadeOutTimer(): void {
    if (this.paragraphFadeOutTimer !== null) {
      window.clearTimeout(this.paragraphFadeOutTimer);
      this.paragraphFadeOutTimer = null;
    }
    if (this.paragraphFadeState && !this.paragraphFadeState.outTriggered) {
      const elapsed = Math.max(0, performance.now() - this.paragraphFadeState.startedAtMs);
      this.paragraphFadeState.remainingOutDelayMs = Math.max(
        0,
        this.paragraphFadeState.remainingOutDelayMs - elapsed
      );
    }
  }

  private detachUtteranceHandlers(utterance: SpeechSynthesisUtterance | null): void {
    if (!utterance) return;
    utterance.onstart = null;
    utterance.onboundary = null;
    utterance.onend = null;
    utterance.onerror = null;
  }

  stop(): void {
    this.sessionToken++;
    this.isPausedState = false;
    this.isFadingOutToPause = false;
    this.isFadingOutForParagraphEnd = false;
    this.endedDuringPause = false;
    this.pendingOnEnd = null;
    this.pendingResumeChunkFn = null;
    this.recoverPausedUtteranceFn = null;
    this.fadeController.cancel();
    this.clearParagraphFadeTimer();
    this.detachUtteranceHandlers(this.activeUtterance);
    this.activeUtterance = null;
    this.clearWatchdog();
    this.clearResumeWatchdog();
    if (this.isSupported()) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore browser cancel errors
      }
    }
  }

  pause(): void {
    if (!this.isSupported()) return;
    this.pauseParagraphFadeOutTimer();
    this.clearResumeWatchdog();

    if (this.isPausedState && (this.isFadingOutToPause || window.speechSynthesis.paused)) {
      return;
    }

    this.isPausedState = true;
    this.isFadingOutForParagraphEnd = false;

    const utterance = this.activeUtterance;
    if (!utterance || window.speechSynthesis.paused) {
      this.fadeController.cancel();
      try {
        if (window.speechSynthesis.speaking && !window.speechSynthesis.paused) {
          window.speechSynthesis.pause();
        }
      } catch {
        // Some browsers do not support native pause cleanly
      }
      return;
    }

    this.isFadingOutToPause = true;
    const token = this.sessionToken;
    this.fadeController.fadeTo({
      toVolume: 0,
      durationMs: DEFAULT_PAUSE_FADE_OUT_MS,
      onComplete: () => {
        if (token !== this.sessionToken) return;
        this.isFadingOutToPause = false;
        if (this.isPausedState && this.activeUtterance === utterance) {
          try {
            if (window.speechSynthesis.speaking && !window.speechSynthesis.paused) {
              window.speechSynthesis.pause();
            }
          } catch {
            // Some browsers do not support native pause cleanly
          }
        }
      },
    });
  }

  resume(): void {
    if (!this.isSupported()) return;

    this.isPausedState = false;
    this.isFadingOutToPause = false;
    this.isFadingOutForParagraphEnd = false;
    this.clearResumeWatchdog();

    if (this.endedDuringPause) {
      this.endedDuringPause = false;
      const onEnd = this.pendingOnEnd;
      this.pendingOnEnd = null;
      this.recoverPausedUtteranceFn = null;
      this.fadeController.cancel();
      this.clearParagraphFadeTimer();
      this.activeUtterance = null;
      this.clearWatchdog();
      onEnd?.();
      return;
    }

    if (this.pendingResumeChunkFn) {
      const startNext = this.pendingResumeChunkFn;
      this.pendingResumeChunkFn = null;
      startNext(true);
      return;
    }

    const utterance = this.activeUtterance;
    const token = this.sessionToken;
    const wasNativePaused = Boolean(window.speechSynthesis.paused);
    if (wasNativePaused) {
      this.fadeController.cancel();
      if (utterance) {
        utterance.volume = 0;
      }
      try {
        window.speechSynthesis.resume();
      } catch {
        // Ignore resume errors
      }
    }

    if (utterance) {
      const startVol = wasNativePaused ? 0 : utterance.volume;
      this.fadeController.fadeTo({
        fromVolume: startVol,
        toVolume: this.targetVolume,
        durationMs: DEFAULT_RESUME_FADE_IN_MS,
      });
      this.scheduleParagraphFadeOut();

      // Guard against browsers where native speechSynthesis.resume() silently drops the utterance
      if (wasNativePaused && this.recoverPausedUtteranceFn) {
        const recover = this.recoverPausedUtteranceFn;
        this.resumeWatchdog = window.setTimeout(() => {
          this.resumeWatchdog = null;
          if (
            token !== this.sessionToken ||
            this.isPausedState ||
            this.activeUtterance !== utterance
          ) {
            return;
          }
          if (!window.speechSynthesis.speaking && !window.speechSynthesis.pending) {
            recover();
          }
        }, 220);
      }
    }
  }

  setVolume(volume: number): void {
    const nextVolume = clampAudioVolume(volume);
    this.targetVolume = nextVolume;
    const utterance = this.activeUtterance;
    if (!utterance) return;

    if (
      this.isPausedState ||
      this.isFadingOutToPause ||
      this.isFadingOutForParagraphEnd ||
      window.speechSynthesis.paused
    ) {
      return;
    }

    if (this.fadeController.isActive()) {
      this.fadeController.fadeTo({
        toVolume: nextVolume,
        durationMs: DEFAULT_RESUME_FADE_IN_MS,
      });
      return;
    }

    utterance.volume = nextVolume;
  }

  setRate(_rate: number): void {
    // Web Speech applies rate per utterance
  }

  async speak(request: SpeakRequest, callbacks: SpeakCallbacks): Promise<void> {
    if (!this.isSupported()) {
      callbacks.onError?.('Web Speech synthesis is not supported in this browser.');
      return;
    }

    const selectedVoice = this.resolveRawVoice(request.voiceId);
    const hasNoVoices = this.getNormalizedVoices().length === 0;
    const voiceKey = this.getVoiceBoundaryKey(selectedVoice);

    const tracker = new SpeechPositionTracker({
      originalText: request.text,
      voiceKey,
      startCharOffset: request.startCharOffset,
      maxChunkChars: 220,
      monitor: this.voiceBoundaryMonitor,
    });

    if (tracker.chunks.length === 0) {
      callbacks.onEnd?.();
      return;
    }

    this.stop();
    const token = this.sessionToken;
    this.targetVolume = clampAudioVolume(request.volume ?? 1.0);
    this.pendingOnEnd = callbacks.onEnd ?? null;

    await new Promise((resolve) => window.setTimeout(resolve, 20));
    if (token !== this.sessionToken) return;

    let startedNotified = false;
    let currentGranularity: SyncGranularity = 'sentence';

    const notifyGranularity = (next: SyncGranularity) => {
      if (currentGranularity !== next) {
        currentGranularity = next;
        callbacks.onBoundaryModeChange?.(next);
      }
    };

    const speakChunkAt = (chunkIdx: number, fadeInOnChunkStart = false) => {
      if (token !== this.sessionToken) return;

      // If user paused during the pre-speak settle delay, defer speaking until resume()
      if (this.isPausedState && !this.activeUtterance) {
        this.pendingResumeChunkFn = (fadeIn) => speakChunkAt(chunkIdx, Boolean(fadeIn));
        return;
      }

      if (chunkIdx >= tracker.chunks.length) {
        this.fadeController.cancel();
        this.clearParagraphFadeTimer();
        this.clearResumeWatchdog();
        this.activeUtterance = null;
        this.recoverPausedUtteranceFn = null;
        this.clearWatchdog();
        const onEnd = this.pendingOnEnd;
        this.pendingOnEnd = null;
        onEnd?.();
        return;
      }

      const chunk = tracker.chunks[chunkIdx];
      const isParagraphStartChunk = chunkIdx === 0 && Boolean(request.isParagraphStart);
      const isParagraphEndChunk =
        chunkIdx === tracker.chunks.length - 1 && Boolean(request.isParagraphEnd);
      const shouldFadeInChunk = isParagraphStartChunk || fadeInOnChunkStart;
      const chunkEstMs = estimateSentenceDurationMs(chunk.text, request.rate || 1.0);
      const chunkFadePlan = computeParagraphFadePlan(
        chunkEstMs,
        shouldFadeInChunk,
        isParagraphEndChunk
      );

      const utterance = new SpeechSynthesisUtterance(chunk.text);
      utterance.rate = Math.max(0.5, Math.min(2.0, request.rate || 1.0));
      utterance.volume = shouldFadeInChunk ? 0 : this.targetVolume;
      utterance.pitch = Math.max(0.8, Math.min(1.2, request.pitch ?? 0.98));

      if (selectedVoice) {
        utterance.voice = selectedVoice;
        utterance.lang = selectedVoice.lang;
      } else {
        utterance.lang = 'en-US';
      }

      let chunkStarted = false;
      let chunkSettled = false;

      // Recovery handler if native resume() silently loses the utterance
      this.recoverPausedUtteranceFn = () => {
        if (token !== this.sessionToken || this.activeUtterance !== utterance || chunkSettled) return;
        chunkSettled = true;
        this.clearWatchdog();
        this.fadeController.cancel();
        this.clearParagraphFadeTimer();
        try {
          window.speechSynthesis.cancel();
        } catch {
          // Ignore cancel errors
        }
        tracker.sliceChunkForRecovery(chunkIdx);
        speakChunkAt(chunkIdx, true);
      };

      utterance.onstart = () => {
        if (token !== this.sessionToken || this.activeUtterance !== utterance || chunkSettled) {
          return;
        }
        chunkStarted = true;
        this.clearWatchdog();
        tracker.handleStart(chunkIdx);

        if (!this.isPausedState && !this.isFadingOutToPause) {
          if (shouldFadeInChunk) {
            const fadeInDuration = fadeInOnChunkStart
              ? DEFAULT_RESUME_FADE_IN_MS
              : chunkFadePlan.fadeInMs;
            if (fadeInDuration > 0) {
              this.fadeController.fadeTo({
                fromVolume: 0,
                toVolume: this.targetVolume,
                durationMs: fadeInDuration,
              });
            } else {
              utterance.volume = this.targetVolume;
            }
          }

          if (
            isParagraphEndChunk &&
            chunkFadePlan.fadeOutDelayMs !== null &&
            chunkFadePlan.fadeOutMs > 0
          ) {
            this.paragraphFadeState = {
              token,
              utterance,
              fadeOutMs: chunkFadePlan.fadeOutMs,
              remainingOutDelayMs: chunkFadePlan.fadeOutDelayMs,
              startedAtMs: performance.now(),
              outTriggered: false,
            };
            this.scheduleParagraphFadeOut();
          }
        }

        if (!startedNotified) {
          startedNotified = true;
          callbacks.onBoundaryModeChange?.('sentence');
          callbacks.onStart?.();
        }
      };

      utterance.onboundary = (event: SpeechSynthesisEvent) => {
        if (
          token !== this.sessionToken ||
          this.activeUtterance !== utterance ||
          chunkSettled
        ) {
          return;
        }
        if (this.isPausedState && !this.isFadingOutToPause && window.speechSynthesis.paused) {
          return;
        }

        const eventCharLen =
          typeof (event as SpeechSynthesisEvent & { charLength?: number }).charLength === 'number'
            ? (event as SpeechSynthesisEvent & { charLength?: number }).charLength
            : undefined;

        const { position, granularityChangedTo } = tracker.handleBoundary(chunkIdx, {
          name: event.name,
          charIndex: event.charIndex,
          charLength: eventCharLen,
        });

        if (granularityChangedTo) {
          notifyGranularity(granularityChangedTo);
        }
        if (position) {
          callbacks.onWordBoundary?.(
            position.originalStart,
            Math.max(1, position.originalEnd - position.originalStart)
          );
        }
      };

      utterance.onend = () => {
        if (
          token !== this.sessionToken ||
          this.activeUtterance !== utterance ||
          chunkSettled
        ) {
          return;
        }
        chunkSettled = true;
        this.detachUtteranceHandlers(utterance);
        this.clearWatchdog();
        this.clearResumeWatchdog();
        this.fadeController.cancel();
        this.clearParagraphFadeTimer();
        tracker.handleEnd(chunkIdx);

        if (this.isPausedState || this.isFadingOutToPause) {
          this.isFadingOutToPause = false;
          this.activeUtterance = null;
          if (chunkIdx + 1 >= tracker.chunks.length) {
            this.endedDuringPause = true;
          } else {
            this.pendingResumeChunkFn = (fadeIn) => speakChunkAt(chunkIdx + 1, Boolean(fadeIn));
          }
          return;
        }

        speakChunkAt(chunkIdx + 1);
      };

      utterance.onerror = (event: SpeechSynthesisErrorEvent) => {
        if (
          token !== this.sessionToken ||
          this.activeUtterance !== utterance ||
          chunkSettled
        ) {
          return;
        }
        chunkSettled = true;
        this.detachUtteranceHandlers(utterance);
        this.clearWatchdog();
        this.clearResumeWatchdog();
        this.fadeController.cancel();
        this.clearParagraphFadeTimer();
        tracker.handleError(chunkIdx);
        if (event.error === 'canceled' || event.error === 'interrupted') {
          return;
        }
        this.pendingOnEnd = null;
        this.activeUtterance = null;
        this.recoverPausedUtteranceFn = null;
        callbacks.onError?.(
          `Browser speech unavailable (${event.error || 'no system voice'}). Check your OS/browser speech voices or switch to AI Neural Voice when online.`
        );
      };

      this.fadeController.cancel();
      this.clearParagraphFadeTimer();
      this.activeUtterance = utterance;

      if (chunkIdx === 0) {
        this.clearWatchdog();
        const watchdogMs = hasNoVoices ? 900 : 2500;
        this.startWatchdog = window.setTimeout(() => {
          if (
            token === this.sessionToken &&
            this.activeUtterance === utterance &&
            !chunkStarted &&
            !chunkSettled &&
            !this.isPausedState
          ) {
            this.stop();
            callbacks.onError?.(
              hasNoVoices
                ? 'No system speech voices are installed in this browser/OS. Install an OS voice pack for offline narration or use AI Neural Voice when online.'
                : 'Browser speech synthesis did not start. Try selecting another voice or switching to AI Neural Voice.'
            );
          }
        }, watchdogMs);
      }

      try {
        window.speechSynthesis.speak(utterance);
        if (this.isPausedState) {
          window.speechSynthesis.pause();
        }
      } catch (err) {
        if (token !== this.sessionToken) return;
        this.pendingOnEnd = null;
        this.activeUtterance = null;
        const msg = err instanceof Error ? err.message : 'Unable to start browser speech synthesis.';
        callbacks.onError?.(msg);
      }
    };

    speakChunkAt(0);
  }

  async previewVoice(
    voiceId: string,
    rate: number,
    volume: number,
    options?: { pitch?: number; styleId?: NarrationStyleId; stylePrompt?: string; sampleText?: string }
  ): Promise<void> {
    const sampleText =
      options?.sampleText ??
      'Welcome to SmartPDF. Your documents are ready with clear, natural pacing.';
    await new Promise<void>((resolve, reject) => {
      void this.speak(
        {
          text: sampleText,
          rate,
          volume,
          pitch: options?.pitch ?? 0.98,
          voiceId,
        },
        {
          onEnd: () => resolve(),
          onError: (msg) => reject(new Error(msg)),
        }
      );
    });
  }
}
