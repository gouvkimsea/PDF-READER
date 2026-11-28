import assert from 'node:assert/strict';
import test from 'node:test';
import type { PageTextModel, SentenceItem } from '../types';
import { buildReadingQueue } from './readingQueue';
import { AudioSyncSession, resolveVerifiedWordAtTime } from './tts/audioSyncSession';
import { PiperVoiceEngine } from './tts/piperVoiceEngine';

class TimedFakeAudio {
  src: string;
  volume = 1;
  playbackRate = 1;
  preservesPitch?: boolean;
  mozPreservesPitch?: boolean;
  webkitPreservesPitch?: boolean;
  paused = true;
  ended = false;
  currentTime = 0;
  duration = Number.NaN;
  onloadedmetadata: (() => void) | null = null;
  onplaying: (() => void) | null = null;
  ontimeupdate: (() => void) | null = null;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(src: string) {
    this.src = src;
  }

  async play(): Promise<void> {
    this.paused = false;
  }

  pause(): void {
    this.paused = true;
  }

  loadMetadata(durationSec: number): void {
    this.duration = durationSec;
    this.onloadedmetadata?.();
  }

  triggerPlaying(): void {
    this.onplaying?.();
  }

  triggerTimeUpdate(sec: number): void {
    this.currentTime = sec;
    this.ontimeupdate?.();
  }

  triggerEnded(): void {
    this.ended = true;
    this.paused = true;
    if (Number.isFinite(this.duration)) {
      this.currentTime = this.duration;
    }
    this.onended?.();
  }
}

function makeFakeSentence(
  id: string,
  pageNumber: number,
  paragraphId: string,
  paragraphIndex: number,
  sentenceIndex: number,
  text: string,
  yOffset: number
): SentenceItem {
  return {
    id,
    pageNumber,
    paragraphId,
    paragraphIndex,
    sentenceIndex,
    text,
    rects: [{ x: 0.1, y: yOffset, w: 0.7, h: 0.04 }],
    words: [],
  };
}

function buildTestFixtures(): {
  pages: PageTextModel[];
  lookup: Map<string, SentenceItem>;
} {
  // Intentionally includes an identical repeated sentence on page 1 and page 2
  const s1 = makeFakeSentence('p1-p0-s0', 1, 'p1-p0', 0, 0, 'First unique sentence on page one.', 0.12);
  const s2 = makeFakeSentence('p1-p0-s1', 1, 'p1-p0', 0, 1, 'Repeated notice across pages.', 0.2);
  const s3 = makeFakeSentence('p2-p0-s0', 2, 'p2-p0', 0, 0, 'Repeated notice across pages.', 0.15);
  const s4 = makeFakeSentence('p2-p0-s1', 2, 'p2-p0', 0, 1, 'Final unique sentence on page two.', 0.25);

  const pages: PageTextModel[] = [
    {
      pageNumber: 1,
      width: 612,
      height: 792,
      rawText: `${s1.text} ${s2.text}`,
      hasExtractableText: true,
      sentences: [s1, s2],
      paragraphs: [
        {
          id: 'p1-p0',
          pageNumber: 1,
          paragraphIndex: 0,
          text: `${s1.text} ${s2.text}`,
          isHeading: false,
          fontSize: 12,
          rects: [...s1.rects, ...s2.rects],
          sentences: [s1, s2],
        },
      ],
    },
    {
      pageNumber: 2,
      width: 612,
      height: 792,
      rawText: `${s3.text} ${s4.text}`,
      hasExtractableText: true,
      sentences: [s3, s4],
      paragraphs: [
        {
          id: 'p2-p0',
          pageNumber: 2,
          paragraphIndex: 0,
          text: `${s3.text} ${s4.text}`,
          isHeading: false,
          fontSize: 12,
          rects: [...s3.rects, ...s4.rects],
          sentences: [s3, s4],
        },
      ],
    },
  ];

  const lookup = new Map<string, SentenceItem>([
    [s1.id, s1],
    [s2.id, s2],
    [s3.id, s3],
    [s4.id, s4],
  ]);

  return { pages, lookup };
}

test('AudioSyncSession preserves ordered mapping, PDF page refs, coordinates, and repeated sentence identity', () => {
  const { pages, lookup } = buildTestFixtures();
  const queue = buildReadingQueue(pages);
  const session = new AudioSyncSession({ voiceId: 'en_US-lessac-medium', speed: 1.0 });

  const manifest = session.buildManifest(queue, lookup);
  assert.equal(manifest.length, 4);

  // Real durations must remain null until verified media playback occurs (never invented)
  assert.equal(manifest[0].actualDurationMs, null);
  assert.equal(manifest[1].actualDurationMs, null);

  // Repeated identical text on page 1 and page 2 shares textHash yet preserves distinct sentenceId, pageNumber, and rects
  assert.equal(manifest[1].textHash, manifest[2].textHash);
  assert.notEqual(manifest[1].sentenceId, manifest[2].sentenceId);
  assert.equal(manifest[1].pageNumber, 1);
  assert.equal(manifest[2].pageNumber, 2);
  assert.equal(manifest[1].rects[0].y, 0.2);
  assert.equal(manifest[2].rects[0].y, 0.15);

  // Highlighting on index 2 strictly targets page 2's coordinates
  const run = session.beginRun(2);
  assert.ok(run);
  session.markPlaying(2, run.runId, 1850);
  const target = session.getActiveHighlightTarget();
  assert.ok(target);
  assert.equal(target.sentenceId, 'p2-p0-s0');
  assert.equal(target.pageNumber, 2);
  assert.equal(target.rects[0].y, 0.15);
});

test('AudioSyncSession rejects stale run events, tracks skipped segments, and handles voice regeneration', () => {
  const { pages, lookup } = buildTestFixtures();
  const queue = buildReadingQueue(pages);
  const session = new AudioSyncSession({ voiceId: 'en_US-lessac-medium', speed: 1.0 });
  session.buildManifest(queue, lookup);

  const run0 = session.beginRun(0)!;
  assert.equal(session.markPlaying(0, run0.runId, 2400), true);
  assert.equal(session.updateTime(0, run0.runId, 1200, 2400), true);

  // Skip sentence 1 (e.g. non-speakable)
  const run1 = session.beginRun(1)!;
  assert.equal(session.markSkipped(1, run1.runId, 'No speakable text'), true);
  assert.equal(session.getSegment(1)?.status, 'skipped');
  assert.equal(session.getSegment(1)?.skipReason, 'No speakable text');

  // Move to sentence 2 -> late events from run0 MUST be rejected
  const run2 = session.beginRun(2)!;
  assert.equal(session.updateTime(0, run0.runId, 2300, 2400), false);
  assert.equal(session.markCompleted(0, run0.runId, 2400), false);
  assert.equal(session.getSegment(0)?.currentTimeMs, 1200);

  // Regenerate from index 2 with another voice -> increments revision & clears stale duration
  session.markPlaying(2, run2.runId, 3000);
  assert.equal(session.getSegment(2)?.actualDurationMs, 3000);
  session.regenerateFromIndex(2, 'en_US-amy-medium', 1.25);
  assert.equal(session.getSegment(2)?.revision, 2);
  assert.equal(session.getSegment(2)?.voiceId, 'en_US-amy-medium');
  assert.equal(session.getSegment(2)?.actualDurationMs, null);
  assert.equal(session.getSegment(1)?.revision, 1); // skipped segment unchanged

  // Measured timing reflects actual played/paused ms
  const run2Fresh = session.beginRun(2)!;
  session.markPlaying(2, run2Fresh.runId, 2000);
  session.updateTime(2, run2Fresh.runId, 950, 2000);
  const summary = session.getMeasuredTimingSummary();
  assert.equal(summary.activeCurrentTimeMs, 950);
  assert.equal(summary.activeDurationMs, 2000);
});

test('AudioSyncSession restores exact checkpoint and intra-sentence timestamp across simulated restart', () => {
  const { pages, lookup } = buildTestFixtures();
  const queue = buildReadingQueue(pages);

  const beforeRestart = new AudioSyncSession({ voiceId: 'en_US-lessac-medium', speed: 1.25 });
  beforeRestart.buildManifest(queue, lookup);
  const run = beforeRestart.beginRun(2)!;
  beforeRestart.markPlaying(2, run.runId, 3200);
  beforeRestart.updateTime(2, run.runId, 1640, 3200);
  beforeRestart.markPaused(2, run.runId, 1640);

  const snapshot = beforeRestart.exportCheckpointSnapshot();
  assert.ok(snapshot);
  assert.equal(snapshot.sentenceId, 'p2-p0-s0');
  assert.equal(snapshot.pageNumber, 2);
  assert.equal(snapshot.audioTimeMs, 1640);
  assert.equal(snapshot.voiceId, 'en_US-lessac-medium');
  assert.equal(snapshot.speed, 1.25);

  // Simulate brand new session after app restart
  const afterRestart = new AudioSyncSession();
  afterRestart.buildManifest(queue, lookup);
  const restored = afterRestart.restoreCheckpointSnapshot({
    sentenceId: snapshot.sentenceId,
    audioTimeMs: snapshot.audioTimeMs,
    voiceId: snapshot.voiceId,
    speed: snapshot.speed,
  });

  assert.ok(restored);
  assert.equal(restored.queueIndex, 2);
  assert.equal(restored.status, 'paused');
  assert.equal(restored.currentTimeMs, 1640);
  assert.equal(afterRestart.getActiveHighlightTarget()?.pageNumber, 2);
  assert.equal(afterRestart.getActiveHighlightTarget()?.sentenceId, 'p2-p0-s0');
});

test('resolveVerifiedWordAtTime matches only verified word alignments using real media ms', () => {
  assert.equal(resolveVerifiedWordAtTime({ kind: 'sentence-only' }, 500), null);

  const verified = {
    kind: 'verified-word-timestamps' as const,
    words: [
      { word: 'Hello', charStart: 0, charEnd: 5, startMs: 0, endMs: 320 },
      { word: 'world', charStart: 6, charEnd: 11, startMs: 320, endMs: 780 },
    ],
  };

  assert.equal(resolveVerifiedWordAtTime(verified, 150)?.word, 'Hello');
  assert.equal(resolveVerifiedWordAtTime(verified, 450)?.word, 'world');
});

test('PiperVoiceEngine supports startTimeMs seek, live seekAudio, real onTimeUpdate, and onSkipped', async () => {
  const createdAudios: TimedFakeAudio[] = [];
  const engine = new PiperVoiceEngine({
    baseUrl: 'http://127.0.0.1:8000',
    useIndexedDbCache: false,
    fetchImpl: (async () =>
      new Response(new Uint8Array([82, 73, 70, 70]), {
        status: 200,
        headers: { 'Content-Type': 'audio/wav' },
      })) as typeof fetch,
    audioFactory: (src) => {
      const a = new TimedFakeAudio(src);
      createdAudios.push(a);
      return a as unknown as HTMLAudioElement;
    },
  });

  // 1. Non-speakable input triggers onSkipped cleanly
  let skippedReason = '';
  await engine.speak(
    { text: '   ... ---   ', rate: 1, volume: 1, voiceId: 'en_US-lessac-medium' },
    {
      onSkipped: (reason) => {
        skippedReason = reason;
      },
    }
  );
  assert.equal(skippedReason, 'No speakable text');

  // 2. Resume with startTimeMs + real duration/timeupdate callbacks + live seekAudio
  const timeUpdates: Array<{ currentMs: number; durationMs: number }> = [];
  let startedDuration: number | undefined;
  let endedDuration: number | undefined;

  await engine.speak(
    {
      text: 'Synchronized audio sentence playback.',
      rate: 1.5,
      volume: 0.9,
      voiceId: 'en_US-lessac-medium',
      startTimeMs: 1400,
    },
    {
      onStart: (d) => {
        startedDuration = d;
      },
      onTimeUpdate: (c, d) => {
        timeUpdates.push({ currentMs: c, durationMs: d });
      },
      onEnd: (d) => {
        endedDuration = d;
      },
    }
  );

  const audio = createdAudios[0];
  assert.ok(audio);
  audio.loadMetadata(2.5);
  assert.ok(Math.abs(audio.currentTime - 1.4) < 0.001);

  audio.triggerPlaying();
  assert.equal(startedDuration, 2500);
  audio.triggerTimeUpdate(1.9);
  assert.deepEqual(engine.getPlaybackPosition(), { currentTimeMs: 1900, durationMs: 2500 });

  engine.seekAudio(2480); // safely clamped to <= duration - 0.05s = 2.45s
  assert.ok(Math.abs(audio.currentTime - 2.45) < 0.001);

  audio.triggerEnded();
  assert.equal(endedDuration, 2500);
  assert.ok(timeUpdates.some((t) => Math.abs(t.currentMs - 1900) < 1 && t.durationMs === 2500));
});
