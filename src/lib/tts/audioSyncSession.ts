import type { NormalizedRect, ReadingQueueEntry, SentenceItem } from '../../types';
import type { AudioAlignmentMetadata, VerifiedWordAlignment } from './types';

export type SegmentSyncStatus =
  | 'pending'
  | 'loading'
  | 'playing'
  | 'paused'
  | 'completed'
  | 'skipped';

export interface SyncedAudioSegment {
  sequenceIndex: number;
  queueIndex: number;
  sentenceId: string;
  paragraphId: string;
  pageNumber: number;
  paragraphIndex: number;
  sentenceIndex: number;
  rects: NormalizedRect[];
  text: string;
  textHash: string;
  status: SegmentSyncStatus;
  skipReason?: string;
  revision: number;
  voiceId: string;
  speed: number;
  /** Real measured audio duration in ms from the loaded media element, or null before playback/load. */
  actualDurationMs: number | null;
  /** Actual verified audio playback cursor in ms (never simulated from estimated WPM). */
  currentTimeMs: number;
  alignment: AudioAlignmentMetadata;
  lastUpdatedAt: number;
}

export interface ActiveHighlightTarget {
  queueIndex: number;
  sentenceId: string;
  paragraphId: string;
  pageNumber: number;
  rects: NormalizedRect[];
  status: SegmentSyncStatus;
  currentTimeMs: number;
  actualDurationMs: number | null;
  revision: number;
  activeWord: VerifiedWordAlignment | null;
}

export interface SyncCheckpointSnapshot {
  queueIndex: number;
  sentenceId: string;
  paragraphId: string;
  pageNumber: number;
  audioTimeMs: number;
  voiceId: string;
  speed: number;
  revision: number;
  actualDurationMs: number | null;
}

export interface MeasuredTimingSummary {
  /** Sum of measured audio durations for completed segments + currentTimeMs of active segment (seconds). */
  measuredElapsedSeconds: number;
  /** Count of segments with real measured audio durations vs total segments. */
  measuredSegmentCount: number;
  totalSegmentCount: number;
  activeCurrentTimeMs: number;
  activeDurationMs: number | null;
}

function stableTextHash(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * Resolve verified word alignment strictly from actual media playback time.
 * Returns null if word-level alignment metadata is not verified for this segment.
 */
export function resolveVerifiedWordAtTime(
  alignment: AudioAlignmentMetadata,
  currentTimeMs: number
): VerifiedWordAlignment | null {
  if (alignment.kind !== 'verified-word-timestamps' || !alignment.words?.length) {
    return null;
  }
  const safeMs = Math.max(0, currentTimeMs);
  for (const word of alignment.words) {
    if (safeMs >= word.startMs && safeMs < word.endMs) {
      return word;
    }
  }
  const last = alignment.words[alignment.words.length - 1];
  if (last && safeMs >= last.startMs && safeMs <= last.endMs + 40) {
    return last;
  }
  return null;
}

/**
 * Maintains an ordered, identity-safe mapping between extracted PDF sentences/coordinates
 * and local TTS audio playback state, timing, revisions, skips, and restart checkpoints.
 */
export class AudioSyncSession {
  private segments: SyncedAudioSegment[] = [];
  private activeRunId = 0;
  private activeQueueIndex = -1;
  private activeVoiceId: string;
  private activeSpeed: number;

  constructor(options?: { voiceId?: string; speed?: number }) {
    this.activeVoiceId = options?.voiceId ?? 'en_US-lessac-medium';
    this.activeSpeed = options?.speed ?? 1;
  }

  /**
   * Build (or rebuild) the ordered segment manifest from the reading queue and coordinate map.
   * Identical sentence strings across different pages remain distinct entries by queueIndex + sentenceId.
   */
  buildManifest(
    queue: ReadingQueueEntry[],
    sentenceLookup: Map<string, SentenceItem>,
    options?: { voiceId?: string; speed?: number }
  ): SyncedAudioSegment[] {
    if (options?.voiceId) this.activeVoiceId = options.voiceId;
    if (options?.speed !== undefined) this.activeSpeed = options.speed;

    const now = Date.now();
    this.segments = queue.map((entry, sequenceIndex) => {
      const sourceSentence = sentenceLookup.get(entry.sentenceId);
      const rects = sourceSentence?.rects
        ? sourceSentence.rects.map((r) => ({ ...r }))
        : [];

      return {
        sequenceIndex,
        queueIndex: entry.index,
        sentenceId: entry.sentenceId,
        paragraphId: entry.paragraphId,
        pageNumber: entry.pageNumber,
        paragraphIndex: entry.paragraphIndex,
        sentenceIndex: entry.sentenceIndex,
        rects,
        text: entry.text,
        textHash: stableTextHash(entry.text),
        status: 'pending',
        revision: 1,
        voiceId: this.activeVoiceId,
        speed: this.activeSpeed,
        actualDurationMs: null,
        currentTimeMs: 0,
        alignment: { kind: 'sentence-only' },
        lastUpdatedAt: now,
      };
    });

    this.activeQueueIndex = this.segments.length > 0 ? 0 : -1;
    return this.segments;
  }

  getSegments(): readonly SyncedAudioSegment[] {
    return this.segments;
  }

  getSegment(queueIndex: number): SyncedAudioSegment | null {
    if (queueIndex < 0 || queueIndex >= this.segments.length) return null;
    return this.segments[queueIndex];
  }

  getSegmentBySentenceId(sentenceId: string): SyncedAudioSegment | null {
    return this.segments.find((s) => s.sentenceId === sentenceId) ?? null;
  }

  getActiveRunId(): number {
    return this.activeRunId;
  }

  getActiveQueueIndex(): number {
    return this.activeQueueIndex;
  }

  /**
   * Begin a new authoritative playback run token for a specific queueIndex.
   * Any prior async callbacks from older runIds become stale and will be rejected.
   */
  beginRun(queueIndex: number, startTimeMs = 0): { runId: number; segment: SyncedAudioSegment } | null {
    const seg = this.getSegment(queueIndex);
    if (!seg) return null;

    this.activeRunId += 1;
    this.activeQueueIndex = queueIndex;

    // Reset previously active playing/loading states cleanly if we jumped/seeked away
    for (const s of this.segments) {
      if (s.queueIndex !== queueIndex && (s.status === 'loading' || s.status === 'playing')) {
        s.status = s.actualDurationMs !== null && s.currentTimeMs >= s.actualDurationMs - 50 ? 'completed' : 'paused';
      }
    }

    seg.status = 'loading';
    seg.currentTimeMs = Math.max(0, startTimeMs);
    seg.voiceId = this.activeVoiceId;
    seg.speed = this.activeSpeed;
    seg.lastUpdatedAt = Date.now();

    return { runId: this.activeRunId, segment: seg };
  }

  isEventAuthoritative(queueIndex: number, runId: number, revision?: number): boolean {
    if (runId !== this.activeRunId || queueIndex !== this.activeQueueIndex) {
      return false;
    }
    const seg = this.getSegment(queueIndex);
    if (!seg) return false;
    if (revision !== undefined && seg.revision !== revision) {
      return false;
    }
    return true;
  }

  markPlaying(
    queueIndex: number,
    runId: number,
    durationMs?: number | null,
    alignment?: AudioAlignmentMetadata
  ): boolean {
    if (!this.isEventAuthoritative(queueIndex, runId)) return false;
    const seg = this.segments[queueIndex];
    seg.status = 'playing';
    if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0) {
      seg.actualDurationMs = durationMs;
    }
    if (alignment) {
      seg.alignment = alignment;
    }
    seg.lastUpdatedAt = Date.now();
    return true;
  }

  updateTime(queueIndex: number, runId: number, currentTimeMs: number, durationMs?: number): boolean {
    if (!this.isEventAuthoritative(queueIndex, runId)) return false;
    const seg = this.segments[queueIndex];
    if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0) {
      seg.actualDurationMs = durationMs;
    }
    const clampedMs =
      seg.actualDurationMs !== null
        ? Math.max(0, Math.min(currentTimeMs, seg.actualDurationMs))
        : Math.max(0, currentTimeMs);
    seg.currentTimeMs = clampedMs;
    seg.lastUpdatedAt = Date.now();
    return true;
  }

  markPaused(queueIndex: number, runId?: number, overrideTimeMs?: number): boolean {
    const seg = this.getSegment(queueIndex);
    if (!seg) return false;
    if (runId !== undefined && !this.isEventAuthoritative(queueIndex, runId)) return false;

    seg.status = 'paused';
    if (typeof overrideTimeMs === 'number' && Number.isFinite(overrideTimeMs) && overrideTimeMs >= 0) {
      seg.currentTimeMs = overrideTimeMs;
    }
    seg.lastUpdatedAt = Date.now();
    return true;
  }

  markCompleted(queueIndex: number, runId: number, durationMs?: number): boolean {
    if (!this.isEventAuthoritative(queueIndex, runId)) return false;
    const seg = this.segments[queueIndex];
    if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0) {
      seg.actualDurationMs = durationMs;
      seg.currentTimeMs = durationMs;
    } else if (seg.actualDurationMs !== null) {
      seg.currentTimeMs = seg.actualDurationMs;
    }
    seg.status = 'completed';
    seg.lastUpdatedAt = Date.now();
    return true;
  }

  markSkipped(queueIndex: number, runId: number, reason: string): boolean {
    if (!this.isEventAuthoritative(queueIndex, runId)) return false;
    const seg = this.segments[queueIndex];
    seg.status = 'skipped';
    seg.skipReason = reason;
    seg.currentTimeMs = 0;
    seg.lastUpdatedAt = Date.now();
    return true;
  }

  /**
   * Handle voice change or explicit regeneration cleanly:
   * invalidates stale cached timing when voice changes and increments revision so old callbacks are dropped.
   */
  regenerateFromIndex(queueIndex: number, nextVoiceId: string, nextSpeed?: number): void {
    const voiceChanged = nextVoiceId !== this.activeVoiceId;
    this.activeVoiceId = nextVoiceId;
    if (nextSpeed !== undefined) {
      this.activeSpeed = nextSpeed;
    }

    for (let i = Math.max(0, queueIndex); i < this.segments.length; i += 1) {
      const seg = this.segments[i];
      if (seg.status === 'skipped') continue;
      seg.revision += 1;
      seg.voiceId = nextVoiceId;
      if (nextSpeed !== undefined) seg.speed = nextSpeed;
      if (voiceChanged) {
        seg.actualDurationMs = null;
        seg.alignment = { kind: 'sentence-only' };
      }
      if (i > queueIndex && seg.status === 'completed') {
        seg.status = 'pending';
        seg.currentTimeMs = 0;
      }
      seg.lastUpdatedAt = Date.now();
    }
  }

  updateSpeed(nextSpeed: number): void {
    this.activeSpeed = nextSpeed;
    const seg = this.getSegment(this.activeQueueIndex);
    if (seg) {
      seg.speed = nextSpeed;
      seg.lastUpdatedAt = Date.now();
    }
  }

  /**
   * Seek to a specific queueIndex and optional intra-sentence timestamp without advancing runId yet
   * (used when repositioning while paused or restoring after app restart).
   */
  positionAt(queueIndex: number, audioTimeMs = 0): SyncedAudioSegment | null {
    const seg = this.getSegment(queueIndex);
    if (!seg) return null;
    this.activeRunId += 1;
    this.activeQueueIndex = queueIndex;
    seg.currentTimeMs = Math.max(0, audioTimeMs);
    if (seg.status === 'playing' || seg.status === 'loading') {
      seg.status = 'paused';
    }
    seg.lastUpdatedAt = Date.now();
    return seg;
  }

  stopAll(): void {
    this.activeRunId += 1;
    for (const seg of this.segments) {
      if (seg.status === 'loading' || seg.status === 'playing') {
        seg.status = 'paused';
      }
    }
  }

  getActiveHighlightTarget(): ActiveHighlightTarget | null {
    const seg = this.getSegment(this.activeQueueIndex);
    if (!seg) return null;
    return {
      queueIndex: seg.queueIndex,
      sentenceId: seg.sentenceId,
      paragraphId: seg.paragraphId,
      pageNumber: seg.pageNumber,
      rects: seg.rects,
      status: seg.status,
      currentTimeMs: seg.currentTimeMs,
      actualDurationMs: seg.actualDurationMs,
      revision: seg.revision,
      activeWord: resolveVerifiedWordAtTime(seg.alignment, seg.currentTimeMs),
    };
  }

  getMeasuredTimingSummary(): MeasuredTimingSummary {
    let measuredElapsedMs = 0;
    let measuredSegmentCount = 0;

    for (const seg of this.segments) {
      if (seg.actualDurationMs !== null) {
        measuredSegmentCount += 1;
      }
      if (seg.queueIndex < this.activeQueueIndex && seg.actualDurationMs !== null) {
        measuredElapsedMs += seg.actualDurationMs;
      } else if (seg.queueIndex === this.activeQueueIndex) {
        measuredElapsedMs += seg.currentTimeMs;
      }
    }

    const active = this.getSegment(this.activeQueueIndex);
    return {
      measuredElapsedSeconds: measuredElapsedMs / 1000,
      measuredSegmentCount,
      totalSegmentCount: this.segments.length,
      activeCurrentTimeMs: active?.currentTimeMs ?? 0,
      activeDurationMs: active?.actualDurationMs ?? null,
    };
  }

  exportCheckpointSnapshot(overrideQueueIndex?: number): SyncCheckpointSnapshot | null {
    const idx = overrideQueueIndex ?? this.activeQueueIndex;
    const seg = this.getSegment(idx);
    if (!seg) return null;
    return {
      queueIndex: seg.queueIndex,
      sentenceId: seg.sentenceId,
      paragraphId: seg.paragraphId,
      pageNumber: seg.pageNumber,
      audioTimeMs: seg.currentTimeMs,
      voiceId: seg.voiceId,
      speed: seg.speed,
      revision: seg.revision,
      actualDurationMs: seg.actualDurationMs,
    };
  }

  restoreCheckpointSnapshot(snapshot: {
    sentenceId: string | null | undefined;
    audioTimeMs?: number | null;
    voiceId?: string | null;
    speed?: number | null;
  }): SyncedAudioSegment | null {
    if (!snapshot.sentenceId) return null;
    const seg = this.getSegmentBySentenceId(snapshot.sentenceId);
    if (!seg) return null;

    if (snapshot.voiceId) this.activeVoiceId = snapshot.voiceId;
    if (typeof snapshot.speed === 'number' && Number.isFinite(snapshot.speed)) {
      this.activeSpeed = snapshot.speed;
    }

    this.activeRunId += 1;
    this.activeQueueIndex = seg.queueIndex;
    seg.currentTimeMs =
      typeof snapshot.audioTimeMs === 'number' && Number.isFinite(snapshot.audioTimeMs)
        ? Math.max(0, snapshot.audioTimeMs)
        : 0;
    seg.status = 'paused';
    seg.lastUpdatedAt = Date.now();
    return seg;
  }
}
