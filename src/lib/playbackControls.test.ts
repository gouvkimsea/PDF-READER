import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildReadingQueue,
  computeReadingProgress,
  resolveSkipTargetInQueue,
} from './readingQueue';
import { DEFAULT_PREFERENCES } from './storage';
import type { PageTextModel } from '../types';

function makeTestPages(): PageTextModel[] {
  return [
    {
      pageNumber: 1,
      width: 612,
      height: 792,
      rawText: 'First sentence. Second sentence.',
      hasExtractableText: true,
      paragraphs: [
        {
          id: 'p1-para-0',
          pageNumber: 1,
          paragraphIndex: 0,
          text: 'First sentence. Second sentence.',
          isHeading: false,
          fontSize: 12,
          rects: [{ x: 0.1, y: 0.1, w: 0.8, h: 0.05 }],
          sentences: [
            {
              id: 'p1-para-0-s-0',
              pageNumber: 1,
              paragraphId: 'p1-para-0',
              paragraphIndex: 0,
              sentenceIndex: 0,
              text: 'First sentence.',
              rects: [{ x: 0.1, y: 0.1, w: 0.3, h: 0.02 }],
              words: [],
            },
            {
              id: 'p1-para-0-s-1',
              pageNumber: 1,
              paragraphId: 'p1-para-0',
              paragraphIndex: 0,
              sentenceIndex: 1,
              text: 'Second sentence.',
              rects: [{ x: 0.4, y: 0.1, w: 0.3, h: 0.02 }],
              words: [],
            },
          ],
        },
      ],
      sentences: [],
    },
    {
      pageNumber: 2,
      width: 612,
      height: 792,
      rawText: 'Third sentence on page two.',
      hasExtractableText: true,
      paragraphs: [
        {
          id: 'p2-para-0',
          pageNumber: 2,
          paragraphIndex: 0,
          text: 'Third sentence on page two.',
          isHeading: false,
          fontSize: 12,
          rects: [{ x: 0.1, y: 0.1, w: 0.8, h: 0.05 }],
          sentences: [
            {
              id: 'p2-para-0-s-0',
              pageNumber: 2,
              paragraphId: 'p2-para-0',
              paragraphIndex: 0,
              sentenceIndex: 0,
              text: 'Third sentence on page two.',
              rects: [{ x: 0.1, y: 0.1, w: 0.5, h: 0.02 }],
              words: [],
            },
          ],
        },
      ],
      sentences: [],
    },
  ];
}

test('resolveSkipTargetInQueue skips forward and backward cleanly within and across sentences', () => {
  const pages = makeTestPages();
  for (const p of pages) {
    p.sentences = p.paragraphs.flatMap((para) => para.sentences);
  }
  const queue = buildReadingQueue(pages);
  assert.equal(queue.length, 3);

  const durationsMs = [8000, 12000, 15000];
  const getDurationMs = (idx: number) => durationsMs[idx] ?? null;

  // Skip forward +5s inside sentence 0 (at 1000ms -> stays on sentence 0 at 6000ms)
  const inSegFwd = resolveSkipTargetInQueue({
    queue,
    activeIndex: 0,
    currentTimeMs: 1000,
    deltaSeconds: 5,
    getDurationMs,
  });
  assert.deepEqual(inSegFwd, { queueIndex: 0, timeMs: 6000, changedSegment: false });

  // Skip forward +10s from sentence 0 at 3000ms -> crosses 5000ms left in s0 + 5000ms into s1
  const crossFwd = resolveSkipTargetInQueue({
    queue,
    activeIndex: 0,
    currentTimeMs: 3000,
    deltaSeconds: 10,
    getDurationMs,
  });
  assert.deepEqual(crossFwd, { queueIndex: 1, timeMs: 5000, changedSegment: true });

  // Skip backward -10s from sentence 2 at 4000ms -> rewinds 4000ms in s2 + 6000ms from end of s1 (12000 - 6000 = 6000)
  const crossBack = resolveSkipTargetInQueue({
    queue,
    activeIndex: 2,
    currentTimeMs: 4000,
    deltaSeconds: -10,
    getDurationMs,
  });
  assert.deepEqual(crossBack, { queueIndex: 1, timeMs: 6000, changedSegment: true });

  // Skip backward past beginning clamps to queue[0] at 0ms
  const clampStart = resolveSkipTargetInQueue({
    queue,
    activeIndex: 0,
    currentTimeMs: 2000,
    deltaSeconds: -10,
    getDurationMs,
  });
  assert.deepEqual(clampStart, { queueIndex: 0, timeMs: 0, changedSegment: false });
});

test('computeReadingProgress and default preferences support autoPageNavigation and non-zero progress', () => {
  assert.equal(DEFAULT_PREFERENCES.autoPageNavigation, true);
  assert.equal(computeReadingProgress(10, 0), 10);
  assert.equal(computeReadingProgress(10, 4), 50);
  assert.equal(computeReadingProgress(10, 9), 100);
});
