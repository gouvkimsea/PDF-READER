import type { NarrationStyleId } from '../../types';
import { getCachedAudio, putCachedAudio } from '../storage';
import { getNarrationStylePrompt, prepareTextForNaturalSpeech } from '../voiceUtils';
import type { SpeakCallbacks, SpeakRequest, TTSProvider } from './types';
import {
  clampAudioVolume,
  computeParagraphFadePlan,
  DEFAULT_PAUSE_FADE_OUT_MS,
  DEFAULT_RESUME_FADE_IN_MS,
  getRemainingWallClockMs,
  VolumeFadeController,
} from './volumeFade';
import {
  buildWordTimingTimeline,
  estimateSentenceDurationMs,
  extractWordRangesFromText,
  findWordAtTime,
  type WordTimingEntry,
} from './wordSync';

function hashText(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function base64ToBlob(base64: string, mimeType: string): Blob {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

interface ExtendedAudioElement extends HTMLAudioElement {
  mozPreservesPitch?: boolean;
  webkitPreservesPitch?: boolean;
}

export class GeminiNeuralVoiceEngine implements TTSProvider {
  readonly id = 'gemini' as const;
  readonly label = 'Gemini Neural Voice';
  readonly isCloudNeural = true;

  private sessionToken = 0;
  private activeAudio: ExtendedAudioElement | null = null;
  private activeObjectUrl: string | null = null;
  private abortController: AbortController | null = null;
  private inflightPrefetch = new Set<string>();
  private targetVolume = 1;
  private isPausedState = false;
  private isFadingOutToPause = false;
  private isFadingOutForParagraphEnd = false;
  private endedDuringPause = false;
  private pendingOnEnd: (() => void) | null = null;
  private wordSyncInterval: number | null = null;
  private fadeController = new VolumeFadeController({
    readVolume: () => this.activeAudio?.volume ?? this.targetVolume,
    applyVolume: (vol) => {
      if (this.activeAudio) {
        this.activeAudio.volume = clampAudioVolume(vol);
      }
    },
  });

  isSupported(): boolean {
    return typeof window !== 'undefined' && typeof Audio !== 'undefined' && typeof fetch !== 'undefined';
  }

  private buildCacheKey(voiceId: string, styleId: NarrationStyleId, text: string): string {
    return `gemini:${voiceId}:${styleId}:${hashText(text.trim())}`;
  }

  private async fetchOrLoadAudioBlob(
    rawText: string,
    voiceId: string,
    styleId: NarrationStyleId,
    stylePrompt: string,
    signal?: AbortSignal
  ): Promise<Blob> {
    const cleanText = prepareTextForNaturalSpeech(rawText);
    const cacheKey = this.buildCacheKey(voiceId, styleId, cleanText);
    const cached = await getCachedAudio(cacheKey);
    if (cached?.blob) {
      return cached.blob;
    }

    const response = await fetch('/api/ai/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: cleanText,
        voiceName: voiceId || 'Kore',
        style: stylePrompt,
      }),
      signal,
    });

    const data = (await response.json().catch(() => ({}))) as {
      audioBase64?: string;
      mimeType?: string;
      error?: string;
    };

    if (!response.ok || !data.audioBase64) {
      throw new Error(data.error || `Neural voice request failed (${response.status}).`);
    }

    const mimeType = data.mimeType || 'audio/wav';
    const blob = base64ToBlob(data.audioBase64, mimeType);
    await putCachedAudio({
      cacheKey,
      provider: this.id,
      voiceId,
      mimeType,
      blob,
      createdAt: Date.now(),
    });
    return blob;
  }

  private prefetchInBackground(
    texts: string[],
    voiceId: string,
    styleId: NarrationStyleId,
    stylePrompt: string
  ): void {
    for (const raw of texts.slice(0, 2)) {
      const clean = prepareTextForNaturalSpeech(raw);
      if (!clean) continue;
      const cacheKey = this.buildCacheKey(voiceId, styleId, clean);
      if (this.inflightPrefetch.has(cacheKey)) continue;
      this.inflightPrefetch.add(cacheKey);

      void this.fetchOrLoadAudioBlob(clean, voiceId, styleId, stylePrompt)
        .catch(() => {
          // Prefetch failures are non-fatal
        })
        .finally(() => {
          this.inflightPrefetch.delete(cacheKey);
        });
    }
  }

  private stopWordSync(): void {
    if (this.wordSyncInterval !== null) {
      window.clearInterval(this.wordSyncInterval);
      this.wordSyncInterval = null;
    }
  }

  private cleanupAudio(): void {
    this.stopWordSync();
    this.fadeController.cancel();
    if (this.activeAudio) {
      this.activeAudio.onended = null;
      this.activeAudio.onerror = null;
      this.activeAudio.onplay = null;
      try {
        this.activeAudio.pause();
        this.activeAudio.src = '';
      } catch {
        // Ignore cleanup errors
      }
      this.activeAudio = null;
    }
    if (this.activeObjectUrl) {
      URL.revokeObjectURL(this.activeObjectUrl);
      this.activeObjectUrl = null;
    }
  }

  stop(): void {
    this.sessionToken++;
    this.isPausedState = false;
    this.isFadingOutToPause = false;
    this.isFadingOutForParagraphEnd = false;
    this.endedDuringPause = false;
    this.pendingOnEnd = null;
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.cleanupAudio();
  }

  pause(): void {
    if (!this.activeAudio) {
      this.isPausedState = true;
      return;
    }
    if (this.isPausedState && (this.isFadingOutToPause || this.activeAudio.paused)) {
      return;
    }

    this.isPausedState = true;
    this.isFadingOutForParagraphEnd = false;
    const audio = this.activeAudio;
    if (audio.paused) return;

    this.isFadingOutToPause = true;
    const token = this.sessionToken;
    this.fadeController.fadeTo({
      toVolume: 0,
      durationMs: DEFAULT_PAUSE_FADE_OUT_MS,
      onComplete: () => {
        if (token !== this.sessionToken) return;
        this.isFadingOutToPause = false;
        if (this.isPausedState && this.activeAudio === audio && !audio.paused) {
          audio.pause();
        }
      },
    });
  }

  resume(): void {
    this.isPausedState = false;
    this.isFadingOutToPause = false;
    this.isFadingOutForParagraphEnd = false;

    if (this.endedDuringPause) {
      this.endedDuringPause = false;
      const onEnd = this.pendingOnEnd;
      this.pendingOnEnd = null;
      this.cleanupAudio();
      onEnd?.();
      return;
    }

    const audio = this.activeAudio;
    if (!audio) return;

    const target = this.targetVolume;
    const wasPaused = audio.paused;
    if (wasPaused) {
      this.fadeController.cancel();
      audio.volume = 0;
      void audio.play().catch(() => {
        // Handled on next action
      });
    }

    this.fadeController.fadeTo({
      fromVolume: wasPaused ? 0 : audio.volume,
      toVolume: target,
      durationMs: DEFAULT_RESUME_FADE_IN_MS,
    });
  }

  setVolume(volume: number): void {
    const nextVolume = clampAudioVolume(volume);
    this.targetVolume = nextVolume;
    if (!this.activeAudio) return;

    if (
      this.isPausedState ||
      this.isFadingOutToPause ||
      this.isFadingOutForParagraphEnd ||
      this.activeAudio.paused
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

    this.activeAudio.volume = nextVolume;
  }

  setRate(rate: number): void {
    if (this.activeAudio) {
      this.activeAudio.playbackRate = Math.max(0.5, Math.min(2.0, rate));
    }
  }

  async speak(request: SpeakRequest, callbacks: SpeakCallbacks): Promise<void> {
    const cleanText = prepareTextForNaturalSpeech(request.text);
    if (!cleanText) {
      callbacks.onEnd?.();
      return;
    }

    this.stop();
    const token = this.sessionToken;
    const controller = new AbortController();
    this.abortController = controller;
    this.targetVolume = clampAudioVolume(request.volume ?? 1.0);
    this.pendingOnEnd = callbacks.onEnd ?? null;

    const voiceId = request.voiceId || 'Kore';
    const styleId: NarrationStyleId = request.styleId ?? 'audiobook';
    const stylePrompt = request.stylePrompt || getNarrationStylePrompt(styleId);

    try {
      const blob = await this.fetchOrLoadAudioBlob(
        cleanText,
        voiceId,
        styleId,
        stylePrompt,
        controller.signal
      );
      if (token !== this.sessionToken) return;

      // Prefetch upcoming 2 sentences in parallel for gapless natural reading flow
      if (request.prefetchNextTexts && request.prefetchNextTexts.length > 0) {
        this.prefetchInBackground(request.prefetchNextTexts, voiceId, styleId, stylePrompt);
      }

      const objectUrl = URL.createObjectURL(blob);
      const audio = new Audio(objectUrl) as ExtendedAudioElement;
      audio.preservesPitch = true;
      audio.mozPreservesPitch = true;
      audio.webkitPreservesPitch = true;
      audio.playbackRate = Math.max(0.5, Math.min(2.0, request.rate || 1.0));
      audio.volume = request.isParagraphStart ? 0 : this.targetVolume;

      this.activeObjectUrl = objectUrl;
      this.activeAudio = audio;

      const originalWords = extractWordRangesFromText(request.text);
      let cachedTimelineDuration = -1;
      let cachedTimeline: WordTimingEntry[] = [];
      let lastEmittedWordIndex = -1;
      let paragraphFadeInStarted = false;
      let paragraphFadeOutTriggered = false;

      const emitWordAtCurrentTime = () => {
        if (token !== this.sessionToken || originalWords.length === 0) return;
        const durationMs =
          Number.isFinite(audio.duration) && audio.duration > 0
            ? audio.duration * 1000
            : estimateSentenceDurationMs(cleanText, 1.0);
        if (Math.abs(durationMs - cachedTimelineDuration) > 25 || cachedTimeline.length === 0) {
          cachedTimelineDuration = durationMs;
          cachedTimeline = buildWordTimingTimeline(originalWords, durationMs);
        }
        const entry = findWordAtTime(cachedTimeline, audio.currentTime * 1000);
        if (entry && entry.wordIndex !== lastEmittedWordIndex) {
          lastEmittedWordIndex = entry.wordIndex;
          callbacks.onWordBoundary?.(entry.startChar, entry.endChar - entry.startChar);
        }
      };

      const checkParagraphFadeOut = () => {
        if (
          !request.isParagraphEnd ||
          paragraphFadeOutTriggered ||
          this.isPausedState ||
          this.isFadingOutToPause
        ) {
          return;
        }
        const remainingMs = getRemainingWallClockMs(
          audio.currentTime,
          audio.duration,
          audio.playbackRate
        );
        if (remainingMs === null) return;
        const totalWallMs = (audio.duration * 1000) / Math.max(0.5, audio.playbackRate);
        const fadePlan = computeParagraphFadePlan(
          totalWallMs,
          Boolean(request.isParagraphStart),
          true
        );
        if (fadePlan.fadeOutMs > 0 && remainingMs <= fadePlan.fadeOutMs + 15) {
          paragraphFadeOutTriggered = true;
          this.isFadingOutForParagraphEnd = true;
          this.fadeController.fadeTo({
            toVolume: 0,
            durationMs: Math.max(40, Math.min(fadePlan.fadeOutMs, remainingMs)),
            onComplete: () => {
              if (token !== this.sessionToken) return;
              this.isFadingOutForParagraphEnd = false;
            },
          });
        }
      };

      const ensureWordSyncLoop = () => {
        if (
          this.wordSyncInterval !== null ||
          (originalWords.length === 0 && !request.isParagraphEnd)
        ) {
          return;
        }
        this.wordSyncInterval = window.setInterval(() => {
          if (token !== this.sessionToken || this.activeAudio !== audio) {
            this.stopWordSync();
            return;
          }
          if (audio.paused || audio.ended) return;
          emitWordAtCurrentTime();
          checkParagraphFadeOut();
        }, 30);
      };

      let hasStarted = false;
      audio.onplay = () => {
        if (token !== this.sessionToken) return;
        emitWordAtCurrentTime();
        ensureWordSyncLoop();
        if (!hasStarted) {
          hasStarted = true;
          if (
            request.isParagraphStart &&
            !paragraphFadeInStarted &&
            !this.isPausedState &&
            !this.isFadingOutToPause
          ) {
            paragraphFadeInStarted = true;
            const totalWallMs =
              Number.isFinite(audio.duration) && audio.duration > 0
                ? (audio.duration * 1000) / Math.max(0.5, audio.playbackRate)
                : estimateSentenceDurationMs(cleanText, request.rate || 1.0);
            const fadePlan = computeParagraphFadePlan(
              totalWallMs,
              true,
              Boolean(request.isParagraphEnd)
            );
            if (fadePlan.fadeInMs > 0) {
              this.fadeController.fadeTo({
                fromVolume: 0,
                toVolume: this.targetVolume,
                durationMs: fadePlan.fadeInMs,
              });
            } else {
              audio.volume = this.targetVolume;
            }
          }
          callbacks.onStart?.();
        }
      };

      audio.onended = () => {
        if (token !== this.sessionToken) return;
        this.stopWordSync();
        this.isFadingOutForParagraphEnd = false;
        if (this.isPausedState || this.isFadingOutToPause) {
          this.isFadingOutToPause = false;
          this.endedDuringPause = true;
          this.cleanupAudio();
          return;
        }
        const onEnd = this.pendingOnEnd;
        this.pendingOnEnd = null;
        this.cleanupAudio();
        onEnd?.();
      };

      audio.onerror = () => {
        if (token !== this.sessionToken) return;
        this.pendingOnEnd = null;
        this.cleanupAudio();
        callbacks.onError?.('Failed to play generated AI audio clip.');
      };

      await audio.play();
    } catch (err) {
      if (token !== this.sessionToken) return;
      if (err instanceof DOMException && err.name === 'AbortError') return;
      this.pendingOnEnd = null;
      const msg = err instanceof Error ? err.message : 'Unable to synthesize neural speech.';
      callbacks.onError?.(msg);
    }
  }

  async previewVoice(
    voiceId: string,
    rate: number,
    volume: number,
    options?: { pitch?: number; styleId?: NarrationStyleId; stylePrompt?: string; sampleText?: string }
  ): Promise<void> {
    const sampleText =
      options?.sampleText ??
      'Welcome to SmartPDF. Listening with warm, lifelike studio narration.';
    const styleId: NarrationStyleId = options?.styleId ?? 'audiobook';
    const stylePrompt = options?.stylePrompt ?? getNarrationStylePrompt(styleId);

    await new Promise<void>((resolve, reject) => {
      void this.speak(
        {
          text: sampleText,
          rate,
          volume,
          voiceId,
          styleId,
          stylePrompt,
        },
        {
          onEnd: () => resolve(),
          onError: (msg) => reject(new Error(msg)),
        }
      );
    });
  }
}
