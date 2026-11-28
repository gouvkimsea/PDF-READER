export interface BoundedPrefetchTask {
  key: string;
  documentId: string;
  orderIndex: number;
  run: (signal: AbortSignal) => Promise<void>;
}

export interface PrefetchQueueStats {
  queued: number;
  running: boolean;
  activeDocumentId: string | null;
  completedCount: number;
  cancelledCount: number;
  recoveredErrorCount: number;
  paused: boolean;
}

export interface OrderedPrefetchQueueOptions {
  /** Max number of upcoming lookahead sentences held in the bounded queue (default: 3). */
  maxQueued?: number;
  /** Small yield before starting each lookahead generation so live audio stays prioritized. */
  startDelayMs?: number;
  /** Cooldown backoff after a transient synthesis/busy error before resuming prefetches. */
  errorCooldownMs?: number;
  /** Optional hook triggered when stale tasks from an inactive window/doc are cancelled. */
  onCancelStale?: (info: { documentId: string | null; activeDocumentId: string }) => void;
}

/**
 * Sequential, bounded, cancellable background lookahead queue for long documents.
 *
 * - Runs at concurrency=1 in strict ascending sentence order (`orderIndex`).
 * - Bounds queued work to `maxQueued` items so 500-page PDFs never prefetch into RAM.
 * - Prioritizes `activeDocumentId` and cancels obsolete tasks on seek, stop, or document switch.
 * - Recovers gracefully from transient errors with cooldown backoff without interrupting playback.
 */
export class OrderedPrefetchQueue {
  private readonly maxQueued: number;
  private readonly startDelayMs: number;
  private readonly errorCooldownMs: number;
  private readonly onCancelStale?: (info: {
    documentId: string | null;
    activeDocumentId: string;
  }) => void;

  private activeDocumentId: string | null = null;
  private queue: BoundedPrefetchTask[] = [];
  private activeTask: {
    task: BoundedPrefetchTask;
    controller: AbortController;
  } | null = null;
  private paused = false;
  private pumpTimer: ReturnType<typeof setTimeout> | null = null;
  private cooldownUntil = 0;
  private generationToken = 0;

  private completedCount = 0;
  private cancelledCount = 0;
  private recoveredErrorCount = 0;

  constructor(options: OrderedPrefetchQueueOptions = {}) {
    this.maxQueued = Math.max(1, options.maxQueued ?? 3);
    this.startDelayMs = Math.max(0, options.startDelayMs ?? 0);
    this.errorCooldownMs = Math.max(100, options.errorCooldownMs ?? 1200);
    this.onCancelStale = options.onCancelStale;
  }

  getStats(): PrefetchQueueStats {
    return {
      queued: this.queue.length,
      running: this.activeTask !== null,
      activeDocumentId: this.activeDocumentId,
      completedCount: this.completedCount,
      cancelledCount: this.cancelledCount,
      recoveredErrorCount: this.recoveredErrorCount,
      paused: this.paused,
    };
  }

  private clearPumpTimer(): void {
    if (this.pumpTimer !== null) {
      clearTimeout(this.pumpTimer);
      this.pumpTimer = null;
    }
  }

  pause(): void {
    this.paused = true;
    this.clearPumpTimer();
    if (this.activeTask) {
      this.activeTask.controller.abort();
      this.cancelledCount++;
      this.activeTask = null;
    }
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    this.schedulePump(this.startDelayMs);
  }

  cancelAll(notifyServer = true, keepActiveKey?: string): number {
    this.generationToken++;
    this.clearPumpTimer();
    let cancelled = this.queue.length;
    this.queue = [];
    if (this.activeTask && (!keepActiveKey || this.activeTask.task.key !== keepActiveKey)) {
      this.activeTask.controller.abort();
      this.activeTask = null;
      cancelled++;
    }
    this.cancelledCount += cancelled;
    if (cancelled > 0 && notifyServer && this.activeDocumentId) {
      this.onCancelStale?.({
        documentId: this.activeDocumentId,
        activeDocumentId: this.activeDocumentId,
      });
    }
    return cancelled;
  }

  /**
   * Replace the queued lookahead window for `documentId` cleanly in ascending order.
   * Any stale tasks from an inactive document or outside the new window are cancelled.
   */
  scheduleWindow(documentId: string, candidates: BoundedPrefetchTask[]): void {
    const docChanged =
      this.activeDocumentId !== null && this.activeDocumentId !== documentId;
    const prevDoc = this.activeDocumentId;
    this.activeDocumentId = documentId;
    this.paused = false;

    const bounded = [...candidates]
      .sort((a, b) => a.orderIndex - b.orderIndex)
      .slice(0, this.maxQueued);
    const desiredKeys = new Set(bounded.map((item) => item.key));

    // Abort currently running task only if document changed or it fell outside the new window
    if (this.activeTask) {
      const running = this.activeTask.task;
      if (running.documentId !== documentId || !desiredKeys.has(running.key)) {
        this.activeTask.controller.abort();
        this.activeTask = null;
        this.cancelledCount++;
      }
    }

    if (docChanged && prevDoc !== null) {
      this.onCancelStale?.({
        documentId: prevDoc,
        activeDocumentId: documentId,
      });
    }

    // Drop previously queued unstarted tasks that are not in the desired window
    const droppedQueued = this.queue.filter(
      (q) => q.documentId !== documentId || !desiredKeys.has(q.key)
    ).length;
    if (droppedQueued > 0) {
      this.cancelledCount += droppedQueued;
    }

    const activeKey = this.activeTask?.task.key ?? null;
    this.queue = bounded.filter((item) => item.key !== activeKey);

    if (this.queue.length > 0 && this.activeTask === null) {
      this.schedulePump(this.startDelayMs);
    }
  }

  private schedulePump(delayMs: number): void {
    this.clearPumpTimer();
    if (this.paused || this.activeTask !== null || this.queue.length === 0) {
      return;
    }
    const now = Date.now();
    const waitMs = Math.max(delayMs, Math.max(0, this.cooldownUntil - now));
    if (waitMs === 0) {
      void this.pumpNext();
      return;
    }
    const token = this.generationToken;
    this.pumpTimer = setTimeout(() => {
      this.pumpTimer = null;
      if (token !== this.generationToken || this.paused) return;
      void this.pumpNext();
    }, waitMs);
  }

  private async pumpNext(): Promise<void> {
    if (this.paused || this.activeTask !== null || this.queue.length === 0) {
      return;
    }

    const nextTask = this.queue.shift()!;
    const controller = new AbortController();
    this.activeTask = { task: nextTask, controller };

    try {
      await nextTask.run(controller.signal);
      if (!controller.signal.aborted) {
        this.completedCount++;
      }
    } catch (err) {
      const aborted =
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === 'AbortError');
      if (!aborted) {
        // Recover cleanly from transient synthesis/429 errors without affecting playback
        this.recoveredErrorCount++;
        this.cooldownUntil = Date.now() + this.errorCooldownMs;
      }
    } finally {
      if (this.activeTask?.task === nextTask && this.activeTask.controller === controller) {
        this.activeTask = null;
      }
    }

    if (!this.paused && this.queue.length > 0) {
      this.schedulePump(Math.max(20, this.startDelayMs));
    }
  }
}
