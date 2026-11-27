import type { NormalizedRect, SourceSpanSlice } from '../../types';

export interface ActiveWordHighlightSnapshot {
  sentenceId: string | null;
  pageNumber: number | null;
  rects: NormalizedRect[] | null;
  sourceSpans: SourceSpanSlice[] | null;
  range: { startChar: number; endChar: number } | null;
}

const EMPTY_SNAPSHOT: ActiveWordHighlightSnapshot = {
  sentenceId: null,
  pageNumber: null,
  rects: null,
  sourceSpans: null,
  range: null,
};

/**
 * Lightweight external pub/sub store for real-time word-level highlight updates.
 * Decouples high-frequency `onboundary` / `audio.currentTime` updates from root `App` state
 * so only the single active page's word-highlight overlay re-renders inside requestAnimationFrame.
 */
export class WordHighlightStore {
  private snapshot: ActiveWordHighlightSnapshot = EMPTY_SNAPSHOT;
  private listeners = new Set<() => void>();
  private rafId: number | null = null;
  private pendingSnapshot: ActiveWordHighlightSnapshot | null = null;

  getSnapshot = (): ActiveWordHighlightSnapshot => {
    return this.snapshot;
  };

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private emitNow(next: ActiveWordHighlightSnapshot): void {
    const prev = this.snapshot;
    if (
      prev.sentenceId === next.sentenceId &&
      prev.pageNumber === next.pageNumber &&
      prev.range?.startChar === next.range?.startChar &&
      prev.range?.endChar === next.range?.endChar &&
      prev.rects === next.rects
    ) {
      return;
    }
    this.snapshot = next;
    for (const listener of this.listeners) {
      listener();
    }
  }

  /**
   * Schedule a word-highlight update batched into the next animation frame.
   * Multiple boundary callbacks within the same 16ms frame coalesce cleanly.
   */
  schedule(next: ActiveWordHighlightSnapshot): void {
    this.pendingSnapshot = next;
    if (typeof requestAnimationFrame !== 'function') {
      this.pendingSnapshot = null;
      this.emitNow(next);
      return;
    }
    if (this.rafId !== null) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      const pending = this.pendingSnapshot;
      this.pendingSnapshot = null;
      if (pending) {
        this.emitNow(pending);
      }
    });
  }

  /**
   * Immediately clear any pending RAF frame and active word highlight (e.g. on Stop or Sentence End).
   */
  clearImmediate(): void {
    if (this.rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.pendingSnapshot = null;
    if (this.snapshot !== EMPTY_SNAPSHOT) {
      this.snapshot = EMPTY_SNAPSHOT;
      for (const listener of this.listeners) {
        listener();
      }
    }
  }
}
