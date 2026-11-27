export const DEFAULT_PAUSE_FADE_OUT_MS = 200;
export const DEFAULT_RESUME_FADE_IN_MS = 240;
export const FADE_TICK_INTERVAL_MS = 16;

export function clampAudioVolume(volume: number): number {
  if (!Number.isFinite(volume)) return 1;
  return Math.max(0, Math.min(1, volume));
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
