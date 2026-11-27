import type { BrowserVoiceOption, NarrationStyleId } from '../../types';
import { splitIntoSpeechChunks } from '../textExtraction';
import {
  normalizeBrowserVoices,
  prepareTextForNaturalSpeech,
  rankBrowserVoiceQuality,
} from '../voiceUtils';
import type { SpeakCallbacks, SpeakRequest, TTSProvider } from './types';
import {
  buildWordTimingTimeline,
  estimateSentenceDurationMs,
  extractWordRangesFromText,
  findWordAtTime,
  mapSpokenBoundaryToOriginalCharIndex,
} from './wordSync';

export class BrowserSpeechEngine implements TTSProvider {
  readonly id = 'browser' as const;
  readonly label = 'Browser Web Speech';
  readonly isCloudNeural = false;

  private sessionToken = 0;
  private isPausedState = false;
  private activeUtterance: SpeechSynthesisUtterance | null = null;
  private cachedRawVoices: SpeechSynthesisVoice[] = [];
  private voiceListeners = new Set<(voices: BrowserVoiceOption[]) => void>();
  private voicesBound = false;
  private startWatchdog: number | null = null;
  private fallbackWordTimer: number | null = null;
  private fallbackDelayTimer: number | null = null;
  private fallbackStartMs = 0;
  private fallbackAccumulatedMs = 0;
  private targetVolume = 1;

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

    if (typeof window.speechSynthesis.addEventListener === 'function') {
      window.speechSynthesis.addEventListener('voiceschanged', refresh);
    } else {
      window.speechSynthesis.onvoiceschanged = refresh;
    }

    // Some browsers populate voices asynchronously without firing voiceschanged immediately
    window.setTimeout(refresh, 250);
    window.setTimeout(refresh, 900);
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
    // Automatically pick the highest-ranked natural-sounding voice rather than robotic OS defaults
    const ranked = [...list].sort((a, b) => rankBrowserVoiceQuality(b) - rankBrowserVoiceQuality(a));
    return ranked.find((v) => /^en\b/i.test(v.lang)) ?? ranked[0];
  }

  private clearWatchdog(): void {
    if (this.startWatchdog !== null) {
      window.clearTimeout(this.startWatchdog);
      this.startWatchdog = null;
    }
  }

  private clearWordFallbackTimers(): void {
    if (this.fallbackDelayTimer !== null) {
      window.clearTimeout(this.fallbackDelayTimer);
      this.fallbackDelayTimer = null;
    }
    if (this.fallbackWordTimer !== null) {
      window.clearInterval(this.fallbackWordTimer);
      this.fallbackWordTimer = null;
    }
  }

  stop(): void {
    this.sessionToken++;
    this.isPausedState = false;
    this.activeUtterance = null;
    this.clearWatchdog();
    this.clearWordFallbackTimers();
    this.fallbackAccumulatedMs = 0;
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
    if (!this.isPausedState && this.fallbackWordTimer !== null) {
      this.fallbackAccumulatedMs += Math.max(0, performance.now() - this.fallbackStartMs);
    }
    this.isPausedState = true;
    try {
      if (window.speechSynthesis.speaking && !window.speechSynthesis.paused) {
        window.speechSynthesis.pause();
      }
    } catch {
      // Some browsers do not support native pause cleanly
    }
  }

  resume(): void {
    if (!this.isSupported()) return;
    if (this.isPausedState && this.fallbackWordTimer !== null) {
      this.fallbackStartMs = performance.now();
    }
    this.isPausedState = false;
    try {
      if (window.speechSynthesis.paused) {
        window.speechSynthesis.resume();
      }
    } catch {
      // Ignore resume errors
    }
  }

  setVolume(volume: number): void {
    this.targetVolume = Math.max(0, Math.min(1, volume));
  }

  setRate(_rate: number): void {
    // Web Speech applies rate per utterance
  }

  async speak(request: SpeakRequest, callbacks: SpeakCallbacks): Promise<void> {
    if (!this.isSupported()) {
      callbacks.onError?.('Web Speech synthesis is not supported in this browser.');
      return;
    }

    const naturalText = prepareTextForNaturalSpeech(request.text);
    if (!naturalText) {
      callbacks.onEnd?.();
      return;
    }

    this.stop();
    const token = this.sessionToken;
    this.targetVolume = Math.max(0, Math.min(1, request.volume ?? 1.0));

    const chunks = splitIntoSpeechChunks(naturalText, 220);
    if (chunks.length === 0) {
      callbacks.onEnd?.();
      return;
    }

    const selectedVoice = this.resolveRawVoice(request.voiceId);
    const hasNoVoices = this.getNormalizedVoices().length === 0;
    const originalWords = extractWordRangesFromText(request.text);
    const sentenceTimeline = buildWordTimingTimeline(
      originalWords,
      estimateSentenceDurationMs(request.text, request.rate || 1.0)
    );

    await new Promise((resolve) => window.setTimeout(resolve, 20));
    if (token !== this.sessionToken) return;

    let startedNotified = false;
    let sawNativeBoundary = false;
    let lastFallbackWordIndex = -1;
    this.fallbackAccumulatedMs = 0;

    const startWordFallback = () => {
      if (
        token !== this.sessionToken ||
        sawNativeBoundary ||
        sentenceTimeline.length === 0 ||
        this.fallbackWordTimer !== null
      ) {
        return;
      }

      const emitCurrent = () => {
        if (token !== this.sessionToken || sawNativeBoundary) {
          this.clearWordFallbackTimers();
          return;
        }
        if (this.isPausedState) return;
        const elapsedMs =
          this.fallbackAccumulatedMs + Math.max(0, performance.now() - this.fallbackStartMs);
        const entry = findWordAtTime(sentenceTimeline, elapsedMs);
        if (entry && entry.wordIndex !== lastFallbackWordIndex) {
          lastFallbackWordIndex = entry.wordIndex;
          callbacks.onWordBoundary?.(entry.startChar, entry.endChar - entry.startChar);
        }
      };

      this.fallbackStartMs = performance.now();
      emitCurrent();
      this.fallbackWordTimer = window.setInterval(emitCurrent, 45);
    };

    const speakChunkAt = (chunkIdx: number) => {
      if (token !== this.sessionToken) return;
      if (chunkIdx >= chunks.length) {
        this.activeUtterance = null;
        this.clearWatchdog();
        this.clearWordFallbackTimers();
        callbacks.onEnd?.();
        return;
      }

      const chunk = chunks[chunkIdx];
      const utterance = new SpeechSynthesisUtterance(chunk.text);
      utterance.rate = Math.max(0.5, Math.min(2.0, request.rate || 1.0));
      utterance.volume = this.targetVolume;
      utterance.pitch = Math.max(0.8, Math.min(1.2, request.pitch ?? 0.98));

      if (selectedVoice) {
        utterance.voice = selectedVoice;
        utterance.lang = selectedVoice.lang;
      } else {
        utterance.lang = 'en-US';
      }

      let chunkStarted = false;
      let chunkSettled = false;

      utterance.onstart = () => {
        if (token !== this.sessionToken) return;
        chunkStarted = true;
        this.clearWatchdog();
        if (!startedNotified) {
          startedNotified = true;
          callbacks.onStart?.();
          if (originalWords.length > 0) {
            callbacks.onWordBoundary?.(originalWords[0].startChar, originalWords[0].text.length);
            if (!sawNativeBoundary && this.fallbackDelayTimer === null) {
              this.fallbackDelayTimer = window.setTimeout(() => {
                this.fallbackDelayTimer = null;
                startWordFallback();
              }, 220);
            }
          }
        }
      };

      utterance.onboundary = (event: SpeechSynthesisEvent) => {
        if (token !== this.sessionToken) return;
        if (
          (event.name === 'word' || !event.name) &&
          typeof event.charIndex === 'number' &&
          event.charIndex >= 0
        ) {
          sawNativeBoundary = true;
          this.clearWordFallbackTimers();
          const mappedCharIndex = mapSpokenBoundaryToOriginalCharIndex(
            naturalText,
            request.text,
            chunk.offset + event.charIndex
          );
          const charLen =
            typeof (event as SpeechSynthesisEvent & { charLength?: number }).charLength === 'number'
              ? (event as SpeechSynthesisEvent & { charLength?: number }).charLength
              : undefined;
          callbacks.onWordBoundary?.(mappedCharIndex, charLen);
        }
      };

      utterance.onend = () => {
        if (token !== this.sessionToken || chunkSettled) return;
        chunkSettled = true;
        this.clearWatchdog();
        speakChunkAt(chunkIdx + 1);
      };

      utterance.onerror = (event: SpeechSynthesisErrorEvent) => {
        if (token !== this.sessionToken || chunkSettled) return;
        chunkSettled = true;
        this.clearWatchdog();
        this.clearWordFallbackTimers();
        if (event.error === 'canceled' || event.error === 'interrupted') {
          return;
        }
        callbacks.onError?.(
          `Browser speech unavailable (${event.error || 'no system voice'}). Check your OS/browser speech voices or switch to AI Neural Voice when online.`
        );
      };

      this.activeUtterance = utterance;

      if (hasNoVoices && chunkIdx === 0) {
        this.clearWatchdog();
        this.startWatchdog = window.setTimeout(() => {
          if (token === this.sessionToken && !chunkStarted && !chunkSettled) {
            this.stop();
            callbacks.onError?.(
              'No system speech voices are installed in this browser/OS. Install an OS voice pack for offline narration or use AI Neural Voice when online.'
            );
          }
        }, 900);
      }

      try {
        window.speechSynthesis.speak(utterance);
        if (this.isPausedState) {
          window.speechSynthesis.pause();
        }
      } catch (err) {
        if (token !== this.sessionToken) return;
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
