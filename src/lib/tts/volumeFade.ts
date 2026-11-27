export const DEFAULT_PAUSE_FADE_OUT_MS = 200;
export const DEFAULT_RESUME_FADE_IN_MS = 240;
export const DEFAULT_PARAGRAPH_FADE_IN_MS = 160;
export const DEFAULT_PARAGRAPH_FADE_OUT_MS = 180;
export const FADE_TICK_INTERVAL_MS = 16;

export function clampAudioVolume(volume: number): number {
  if (!Number.isFinite(volume)) return 1;
  return Math.max(0, Math.min(1, volume));
}

export interface ParagraphFadePlan {
  fadeInMs: number;
  fadeOutMs: number;
  fadeOutDelayMs: number | null;
}

/**
 * Computes bounded fade-in and tail fade-out durations so short sentences
 * never clip or overlap their entrance and exit ramps.
 */
export function computeParagraphFadePlan(
  durationMs: number,
  fadeInRequested: boolean,
  fadeOutRequested: boolean
): ParagraphFadePlan {
  const validDuration = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;

  if (validDuration === 0) {
    return {
      fadeInMs: fadeInRequested ? DEFAULT_PARAGRAPH_FADE_IN_MS : 0,
      fadeOutMs: 0,
      fadeOutDelayMs: null,
    };
  }

  if (validDuration < 260) {
    const fadeInMs = fadeInRequested ? Math.max(40, Math.round(validDuration * 0.35)) : 0;
    return {
      fadeInMs,
      fadeOutMs: 0,
      fadeOutDelayMs: null,
    };
  }

  let fadeInMs = fadeInRequested
    ? Math.min(DEFAULT_PARAGRAPH_FADE_IN_MS, Math.round(validDuration * 0.35))
    : 0;
  let fadeOutMs = fadeOutRequested
    ? Math.min(DEFAULT_PARAGRAPH_FADE_OUT_MS, Math.round(validDuration * 0.35))
    : 0;

  const maxCombined = Math.round(validDuration * 0.8);
  if (fadeInMs + fadeOutMs > maxCombined && fadeInMs + fadeOutMs > 0) {
    const scale = maxCombined / (fadeInMs + fadeOutMs);
    fadeInMs = Math.round(fadeInMs * scale);
    fadeOutMs = Math.round(fadeOutMs * scale);
  }

  const fadeOutDelayMs =
    fadeOutMs > 0 ? Math.max(fadeInMs, Math.round(validDuration - fadeOutMs)) : null;

  return {
    fadeInMs,
    fadeOutMs,
    fadeOutDelayMs,
  };
}

/**
 * Converts media element remaining seconds into wall-clock milliseconds adjusted for playbackRate.
 */
export function getRemainingWallClockMs(
  currentTimeSec: number,
  durationSec: number,
  playbackRate: number
): number | null {
  if (
    !Number.isFinite(durationSec) ||
    durationSec <= 0 ||
    !Number.isFinite(currentTimeSec) ||
    currentTimeSec < 0
  ) {
    return null;
  }
  const safeRate = Math.max(0.5, Math.min(2.0, Number.isFinite(playbackRate) ? playbackRate : 1));
  return Math.max(0, ((durationSec - currentTimeSec) * 1000) / safeRate);
}

/**
 * Raised-cosine S-curve interpolation (zero slope at start and end)
 * for click-free, natural-sounding audio volume transitions.
 */
export function interpolateFadeVolume(
  fromVolume: number,
  toVolume: number,
  progress: number
): number {
  const from = clampAudioVolume(fromVolume);
  const to = clampAudioVolume(toVolume);
  const t = Math.max(0, Math.min(1, Number.isFinite(progress) ? progress : 1));
  const eased = 0.5 * (1 - Math.cos(Math.PI * t));
  return clampAudioVolume(from + (to - from) * eased);
}

export interface FadeToOptions {
  toVolume: number;
  durationMs: number;
  fromVolume?: number;
  onComplete?: () => void;
}

export interface VolumeFadeControllerDeps {
  readVolume: () => number;
  applyVolume: (volume: number) => void;
  now?: () => number;
  scheduleTick?: (cb: () => void, delayMs: number) => number;
  cancelTick?: (handle: number) => void;
  tickIntervalMs?: number;
}

interface ActiveFadeState {
  startTime: number;
  startVolume: number;
  toVolume: number;
  durationMs: number;
  onComplete?: () => void;
}

export class VolumeFadeController {
  private readonly readVolume: () => number;
  private readonly applyVolume: (volume: number) => void;
  private readonly now: () => number;
  private readonly scheduleTick: (cb: () => void, delayMs: number) => number;
  private readonly cancelTick: (handle: number) => void;
  private readonly tickIntervalMs: number;

  private tickHandle: number | null = null;
  private activeFade: ActiveFadeState | null = null;

  constructor(deps: VolumeFadeControllerDeps) {
    this.readVolume = deps.readVolume;
    this.applyVolume = deps.applyVolume;
    this.now = deps.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    this.scheduleTick =
      deps.scheduleTick ??
      ((cb, delay) => globalThis.setTimeout(cb, delay) as unknown as number);
    this.cancelTick =
      deps.cancelTick ??
      ((handle) => {
        globalThis.clearTimeout(handle);
      });
    this.tickIntervalMs = Math.max(4, deps.tickIntervalMs ?? FADE_TICK_INTERVAL_MS);
  }

  isActive(): boolean {
    return this.activeFade !== null;
  }

  cancel(): void {
    if (this.tickHandle !== null) {
      this.cancelTick(this.tickHandle);
      this.tickHandle = null;
    }
    this.activeFade = null;
  }

  fadeTo(options: FadeToOptions): void {
    this.cancel();

    const target = clampAudioVolume(options.toVolume);
    const startVolume = clampAudioVolume(
      options.fromVolume !== undefined ? options.fromVolume : this.readVolume()
    );
    const durationMs = Math.max(0, options.durationMs);

    if (durationMs === 0 || Math.abs(target - startVolume) < 0.002) {
      this.applyVolume(target);
      options.onComplete?.();
      return;
    }

    // Apply exact starting volume when explicitly requested (e.g. starting fade-in from 0)
    if (options.fromVolume !== undefined) {
      this.applyVolume(startVolume);
    }

    const fade: ActiveFadeState = {
      startTime: this.now(),
      startVolume,
      toVolume: target,
      durationMs,
      onComplete: options.onComplete,
    };
    this.activeFade = fade;

    const step = () => {
      if (this.activeFade !== fade) return;
      const elapsed = Math.max(0, this.now() - fade.startTime);
      const progress = Math.min(1, elapsed / fade.durationMs);
      const nextVolume = interpolateFadeVolume(fade.startVolume, fade.toVolume, progress);
      this.applyVolume(nextVolume);

      if (progress >= 1) {
        this.tickHandle = null;
        this.activeFade = null;
        fade.onComplete?.();
        return;
      }

      this.tickHandle = this.scheduleTick(step, this.tickIntervalMs);
    };

    this.tickHandle = this.scheduleTick(step, this.tickIntervalMs);
  }
}
