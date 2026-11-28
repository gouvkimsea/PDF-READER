import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildOcrPageModel,
  detectChaptersFromPages,
  extractPageStructure,
  locatePageCharRange,
  locateSentenceRange,
  markHeadersAndFooters,
  splitIntoSpeechChunks,
  splitSentenceRanges,
} from './textExtraction';
import {
  buildNaturalSpeechMap,
  mapSpokenRangeToOriginal,
  normalizePdfSpanText,
} from './textNormalization';
import {
  buildReadingQueue,
  computeReadingProgress,
  createCheckpointFromEntry,
  DEFAULT_DESKTOP_ZOOM,
  DEFAULT_MOBILE_ZOOM,
  findQueueIndexByPage,
  formatDuration,
  getDefaultZoom,
  getModeEndIndex,
  getNextParagraphIndex,
  getPrevParagraphIndex,
  getTotalDurationSeconds,
  searchInPages,
} from './readingQueue';
import {
  clampSpeed,
  filterBrowserVoices,
  getAvailableLanguages,
  getInterSentencePauseMs,
  inferVoiceGender,
  normalizeBrowserVoices,
  prepareTextForNaturalSpeech,
  rankBrowserVoiceQuality,
  resolveSelectedVoiceURI,
} from './voiceUtils';
import { createSampleDocuments } from './samplePdfGenerator';
import {
  buildThumbnailCacheKey,
  getVisiblePageRange,
  shouldRenderPdfPage,
} from './viewportWindow';
import { buildOfflineLocalExcerptAnswer } from './localAi';
import {
  computeParagraphFadePlan,
  DEFAULT_PARAGRAPH_FADE_IN_MS,
  DEFAULT_PARAGRAPH_FADE_OUT_MS,
  DEFAULT_PAUSE_FADE_OUT_MS,
  DEFAULT_RESUME_FADE_IN_MS,
  getRemainingWallClockMs,
  interpolateFadeVolume,
  VolumeFadeController,
} from './tts/volumeFade';
import { BrowserSpeechEngine } from './tts/browserSpeechEngine';
import { GeminiNeuralVoiceEngine } from './tts/aiVoiceEngine';
import {
  inferWordLengthAt,
  SpeechPositionTracker,
  VoiceBoundaryMonitor,
} from './tts/positionTracker';
import { WordHighlightStore } from './tts/wordHighlightStore';
import {
  buildWordTimingTimeline,
  estimateSentenceDurationMs,
  extractWordRangesFromText,
  findWordAtTime,
  findWordBoxByCharIndex,
  mapSpokenBoundaryToOriginalCharIndex,
} from './tts/wordSync';
import type { RawTextSpan } from '../types';

test('splitSentenceRanges respects abbreviations, decimals, and closing quotes', () => {
  const input = 'Dr. Smith measured 3.14 seconds in the U.S. lab. "Does it hold?" Yes! Next item.';
  const ranges = splitSentenceRanges(input);
  const sentences = ranges.map((r) => input.slice(r.start, r.end).trim());

  assert.deepEqual(sentences, [
    'Dr. Smith measured 3.14 seconds in the U.S. lab.',
    '"Does it hold?"',
    'Yes!',
    'Next item.',
  ]);
});

test('extractPageStructure orders spans into paragraphs, de-hyphenates wraps, and preserves normalized rects', () => {
  const spans: RawTextSpan[] = [
    // Intentionally out of order to verify top-to-bottom + left-to-right sorting
    { text: 'hension matters.', x: 60, y: 150, width: 120, height: 14, fontSize: 12 },
    { text: 'Chapter 1: Intro', x: 60, y: 60, width: 180, height: 22, fontSize: 18 },
    { text: 'Audio compre-', x: 60, y: 132, width: 110, height: 14, fontSize: 12 },
    { text: '   ', x: 60, y: 180, width: 20, height: 14, fontSize: 12 }, // empty block must be skipped
    { text: 'Second paragraph starts here. It has two sentences.', x: 60, y: 210, width: 320, height: 14, fontSize: 12 },
  ];

  const page = extractPageStructure(1, spans, 600, 800);
  assert.equal(page.hasExtractableText, true);
  assert.equal(page.paragraphs.length, 3);
  assert.equal(page.paragraphs[0].isHeading, true);
  assert.equal(page.paragraphs[0].text, 'Chapter 1: Intro');
  assert.equal(page.paragraphs[1].text, 'Audio comprehension matters.');
  assert.equal(page.paragraphs[2].sentences.length, 2);
  assert.equal(page.paragraphs[2].sentences[0].text, 'Second paragraph starts here.');
  assert.equal(page.paragraphs[2].sentences[1].text, 'It has two sentences.');

  // Every sentence must have valid normalized [0..1] highlight rects and word boxes
  for (const s of page.sentences) {
    assert.ok(s.rects.length >= 1);
    for (const r of s.rects) {
      assert.ok(r.x >= 0 && r.x <= 1);
      assert.ok(r.y >= 0 && r.y <= 1);
      assert.ok(r.w > 0 && r.w <= 1);
      assert.ok(r.h > 0 && r.h <= 1);
    }
    assert.ok(s.words.length >= 1);
  }
});

test('extractPageStructure detects scanned/image-only pages with zero text', () => {
  const emptyPage = extractPageStructure(1, [], 612, 792);
  assert.equal(emptyPage.hasExtractableText, false);
  assert.equal(emptyPage.paragraphs.length, 0);
  assert.equal(emptyPage.sentences.length, 0);

  const ocrRecovered = buildOcrPageModel(1, ['Field Note 42.', 'Specimen collected near alpine ridge.'], 612, 792);
  assert.equal(ocrRecovered.hasExtractableText, true);
  assert.equal(ocrRecovered.isOcrDerived, true);
  assert.equal(ocrRecovered.paragraphs.length, 2);
});

test('splitIntoSpeechChunks splits oversized sentences without losing offsets', () => {
  const longSentence =
    'When designing long-form speech playback engines, engineers carefully split overly long sentences at natural clause boundaries, such as commas or semicolons, so that browser speech queues never stall, overflow, or lose synchronization with the active highlight.';
  const chunks = splitIntoSpeechChunks(longSentence, 100);
  assert.ok(chunks.length >= 3);
  for (const chunk of chunks) {
    assert.ok(chunk.text.length <= 105);
    assert.equal(longSentence.slice(chunk.offset, chunk.offset + chunk.text.length), chunk.text);
  }
});

test('readingQueue handles multi-page navigation, paragraph jumping, scoped modes, and search', () => {
  const p1 = extractPageStructure(
    1,
    [
      { text: 'Chapter 1: Alpha', x: 60, y: 60, width: 160, height: 22, fontSize: 18 },
      { text: 'First sentence on page one. Second sentence on page one.', x: 60, y: 120, width: 350, height: 14, fontSize: 12 },
    ],
    600,
    800
  );
  const p2 = extractPageStructure(
    2,
    [
      { text: 'Chapter 2: Beta', x: 60, y: 60, width: 160, height: 22, fontSize: 18 },
      { text: 'Acoustic clarity improves study retention.', x: 60, y: 120, width: 300, height: 14, fontSize: 12 },
    ],
    600,
    800
  );

  const chapters = detectChaptersFromPages([p1, p2]);
  assert.equal(chapters.length, 2);

  const queue = buildReadingQueue([p1, p2], chapters);
  assert.equal(queue.length, 5);

  // Next paragraph from index 0 (Chapter 1) -> index 1 (First sentence)
  assert.equal(getNextParagraphIndex(queue, 0), 1);
  // Next paragraph from index 1 (First sentence of para 2) -> index 3 (Chapter 2 on page 2)
  assert.equal(getNextParagraphIndex(queue, 1), 3);
  // Prev paragraph from index 2 (Second sentence of para 2) -> index 1 (start of same para)
  assert.equal(getPrevParagraphIndex(queue, 2), 1);
  // Prev paragraph from index 3 (Chapter 2) -> index 1 (start of previous para)
  assert.equal(getPrevParagraphIndex(queue, 3), 1);

  assert.equal(findQueueIndexByPage(queue, 2), 3);
  assert.equal(getModeEndIndex(queue, 0, 'page', chapters), 2);
  assert.equal(getModeEndIndex(queue, 0, 'chapter', chapters), 2);
  assert.equal(getModeEndIndex(queue, 0, 'document', chapters), 4);

  const total1x = getTotalDurationSeconds(queue, 1.0);
  const total2x = getTotalDurationSeconds(queue, 2.0);
  assert.ok(total1x > 0);
  assert.ok(Math.abs(total1x / 2 - total2x) < 0.01);
  assert.equal(formatDuration(125), '2:05');
  assert.equal(computeReadingProgress(5, 4), 100);

  const searchHits = searchInPages([p1, p2], 'acoustic');
  assert.equal(searchHits.length, 1);
  assert.equal(searchHits[0].pageNumber, 2);
});

test('voiceUtils filters languages/genders and falls back safely when saved voice is missing', () => {
  const voices = normalizeBrowserVoices([
    { voiceURI: 'v-sam', name: 'Samantha', lang: 'en-US', localService: true, default: true },
    { voiceURI: 'v-dan', name: 'Daniel', lang: 'en-GB', localService: true, default: false },
    { voiceURI: 'v-jorge', name: 'Jorge', lang: 'es-ES', localService: true, default: false },
    { voiceURI: 'v-sam', name: 'Samantha', lang: 'en-US', localService: true, default: true }, // duplicate
  ]);

  assert.equal(voices.length, 3);
  assert.equal(inferVoiceGender('Samantha'), 'female');
  assert.equal(inferVoiceGender('Daniel'), 'male');

  const langs = getAvailableLanguages(voices);
  assert.equal(langs.length, 2);

  const males = filterBrowserVoices(voices, 'en', 'male');
  assert.equal(males.length, 1);
  assert.equal(males[0].name, 'Daniel');

  assert.equal(resolveSelectedVoiceURI(voices, 'missing-voice-uri'), 'v-sam');
  assert.equal(resolveSelectedVoiceURI([], 'anything'), '');
  assert.equal(clampSpeed(1.48), 1.5);
});

test('samplePdfGenerator produces valid PDF headers and EOF markers for text and image-only samples', () => {
  const samples = createSampleDocuments();
  assert.equal(samples.length, 2);

  const decoder = new TextDecoder();
  for (const s of samples) {
    const head = decoder.decode(s.bytes.slice(0, 8));
    const tail = decoder.decode(s.bytes.slice(-16));
    assert.ok(head.startsWith('%PDF-1.4'));
    assert.ok(tail.includes('%%EOF'));
  }
  assert.equal(samples[0].hasTextLayer, true);
  assert.equal(samples[1].hasTextLayer, false);
});

test('rankBrowserVoiceQuality prioritizes Natural/Neural/Google voices over robotic defaults', () => {
  const roboticDefault = {
    voiceURI: 'espeak-en',
    name: 'Microsoft David',
    lang: 'en-US',
    localService: true,
    default: true,
  };
  const naturalVoice = {
    voiceURI: 'ms-aria-natural',
    name: 'Microsoft Aria Online (Natural)',
    lang: 'en-US',
    localService: false,
    default: false,
  };
  const googleVoice = {
    voiceURI: 'google-us',
    name: 'Google US English',
    lang: 'en-US',
    localService: false,
    default: false,
  };

  assert.ok(rankBrowserVoiceQuality(naturalVoice) > rankBrowserVoiceQuality(roboticDefault));
  assert.ok(rankBrowserVoiceQuality(googleVoice) > rankBrowserVoiceQuality(roboticDefault));

  const normalized = normalizeBrowserVoices([roboticDefault, googleVoice, naturalVoice]);
  assert.equal(normalized[0].voiceURI, 'ms-aria-natural');
  assert.equal(normalized[0].qualityTier, 'natural');
  assert.equal(resolveSelectedVoiceURI(normalized, ''), 'ms-aria-natural');
});

test('prepareTextForNaturalSpeech cleans PDF artifacts and ALL-CAPS shouting', () => {
  assert.equal(
    prepareTextForNaturalSpeech('• SmartPDF Editorial  |  4 Pages  --  Audio & Reading'),
    'SmartPDF Editorial, 4 Pages, Audio and Reading'
  );
  assert.equal(
    prepareTextForNaturalSpeech('FOUNDATIONS OF PDF AUDIO READING'),
    'Foundations of PDF audio reading'
  );
  assert.equal(
    prepareTextForNaturalSpeech('Modern reading rarely happens in one sitting.'),
    'Modern reading rarely happens in one sitting.'
  );
});

test('getInterSentencePauseMs scales pauses across sentences, paragraphs, and pages', () => {
  const sentencePause = getInterSentencePauseMs(false, false, 1.0);
  const paraPause = getInterSentencePauseMs(true, false, 1.0);
  const pagePause = getInterSentencePauseMs(true, true, 1.0);
  const fastParaPause = getInterSentencePauseMs(true, false, 1.75);

  assert.ok(paraPause > sentencePause);
  assert.ok(pagePause > paraPause);
  assert.ok(fastParaPause < paraPause);
});

test('getDefaultZoom returns 150% on desktop/tablet and compact zoom on mobile', () => {
  assert.equal(DEFAULT_DESKTOP_ZOOM, 1.5);
  assert.equal(getDefaultZoom(1440), 1.5);
  assert.equal(getDefaultZoom(768), 1.5);
  assert.equal(getDefaultZoom(640), 1.5);
  assert.equal(getDefaultZoom(390), DEFAULT_MOBILE_ZOOM);
});

test('createCheckpointFromEntry captures exact stopped sentence metadata and trims long excerpts', () => {
  const longText =
    'Synchronized reading checkpoints let readers pause narration at any sentence and immediately see where the narrator stopped when returning later.';
  const entry = {
    index: 7,
    sentenceId: 'p2-para1-s2',
    paragraphId: 'p2-para1',
    pageNumber: 2,
    paragraphIndex: 1,
    sentenceIndex: 2,
    text: longText,
    wordCount: 21,
    estimatedSecondsAt1x: 8,
    cumulativeStartSecondsAt1x: 42,
  };
  const cp = createCheckpointFromEntry(entry, 1700000000000);
  assert.equal(cp.sentenceId, 'p2-para1-s2');
  assert.equal(cp.paragraphId, 'p2-para1');
  assert.equal(cp.pageNumber, 2);
  assert.equal(cp.paragraphIndex, 1);
  assert.equal(cp.queueIndex, 7);
  assert.equal(cp.stoppedAt, 1700000000000);
  assert.ok(cp.excerpt.length <= 84);
  assert.ok(cp.excerpt.endsWith('…'));
});

test('viewportWindow computes bounded active render ranges and deterministic thumbnail cache keys', () => {
  assert.deepEqual(getVisiblePageRange(1, 20, 2), { start: 1, end: 3 });
  assert.deepEqual(getVisiblePageRange(10, 20, 2), { start: 8, end: 12 });
  assert.deepEqual(getVisiblePageRange(20, 20, 2), { start: 18, end: 20 });
  assert.deepEqual(getVisiblePageRange(1, 0, 2), { start: 1, end: 0 });

  assert.equal(shouldRenderPdfPage(8, 10, 20, 2), true);
  assert.equal(shouldRenderPdfPage(12, 10, 20, 2), true);
  assert.equal(shouldRenderPdfPage(7, 10, 20, 2), false);
  assert.equal(shouldRenderPdfPage(13, 10, 20, 2), false);

  assert.equal(buildThumbnailCacheKey('doc-abc', 4), 'doc-abc::p4');
});

test('buildOfflineLocalExcerptAnswer matches relevant page sentences locally without network', () => {
  const sampleText =
    'Audio comprehension depends on clean typography. ' +
    'IndexedDB stores uploaded PDF documents, thumbnails, and bookmarks locally on your device. ' +
    'Voice pitch tuning keeps browser narration comfortable.';

  const hit = buildOfflineLocalExcerptAnswer('How are bookmarks stored locally?', sampleText, 2);
  assert.ok(hit.includes('IndexedDB stores uploaded PDF documents'));
  assert.ok(hit.includes('Page 2'));

  const emptyHit = buildOfflineLocalExcerptAnswer('Summarize', '   ', 3);
  assert.ok(emptyHit.includes('No extracted text is available on Page 3'));
});

test('interpolateFadeVolume follows smooth S-curve endpoints and midpoint', () => {
  assert.equal(interpolateFadeVolume(0.8, 0, 0), 0.8);
  assert.ok(Math.abs(interpolateFadeVolume(0.8, 0, 0.5) - 0.4) < 1e-6);
  assert.equal(interpolateFadeVolume(0.8, 0, 1), 0);

  assert.equal(interpolateFadeVolume(0, 1, 0), 0);
  assert.ok(Math.abs(interpolateFadeVolume(0, 1, 0.5) - 0.5) < 1e-6);
  assert.equal(interpolateFadeVolume(0, 1, 1), 1);

  // Clamps out-of-range progress and volumes safely
  assert.equal(interpolateFadeVolume(1.5, -0.2, 2), 0);
});

test('VolumeFadeController fades out before pausing and smoothly reverses on mid-fade resume', () => {
  let currentNow = 0;
  let currentVolume = 0.8;
  let pausedCalled = 0;
  const scheduled = new Map<number, () => void>();
  let nextHandle = 1;

  const controller = new VolumeFadeController({
    readVolume: () => currentVolume,
    applyVolume: (v) => {
      currentVolume = v;
    },
    now: () => currentNow,
    scheduleTick: (cb) => {
      const id = nextHandle++;
      scheduled.set(id, cb);
      return id;
    },
    cancelTick: (id) => {
      scheduled.delete(id);
    },
  });

  const stepBy = (ms: number) => {
    currentNow += ms;
    const entries = [...scheduled.entries()];
    scheduled.clear();
    for (const [, cb] of entries) cb();
  };

  // Start pause fade-out from 0.8 -> 0
  controller.fadeTo({
    toVolume: 0,
    durationMs: DEFAULT_PAUSE_FADE_OUT_MS,
    onComplete: () => {
      pausedCalled++;
    },
  });
  assert.equal(controller.isActive(), true);

  stepBy(100); // half-way through 200ms fade-out
  assert.ok(currentVolume > 0.3 && currentVolume < 0.5);
  assert.equal(pausedCalled, 0);

  // User clicks Resume mid-fade-out: must cancel pause callback and ramp from intermediate volume back to 0.8
  const midFadeVolume = currentVolume;
  controller.fadeTo({
    toVolume: 0.8,
    durationMs: DEFAULT_RESUME_FADE_IN_MS,
  });

  stepBy(120); // half-way through 240ms fade-in
  assert.equal(pausedCalled, 0);
  assert.ok(currentVolume > midFadeVolume && currentVolume < 0.8);

  stepBy(120); // complete fade-in
  assert.equal(pausedCalled, 0);
  assert.ok(Math.abs(currentVolume - 0.8) < 1e-6);
  assert.equal(controller.isActive(), false);

  // Full fade-out to completion invokes pause callback once at volume 0
  controller.fadeTo({
    toVolume: 0,
    durationMs: DEFAULT_PAUSE_FADE_OUT_MS,
    onComplete: () => {
      pausedCalled++;
    },
  });
  stepBy(100);
  assert.equal(pausedCalled, 0);
  stepBy(100);
  assert.equal(pausedCalled, 1);
  assert.equal(currentVolume, 0);
  assert.equal(controller.isActive(), false);
});

test('wordSync builds monotonic timeline and aligns spoken boundaries back to original WordBoxes', () => {
  const sentence = '• Audio comprehension, in practice, feels calm.';
  const words = extractWordRangesFromText(sentence);
  assert.equal(words.length, 7);

  const estMs = estimateSentenceDurationMs(sentence, 1.0);
  assert.ok(estMs > 1000);
  const fastMs = estimateSentenceDurationMs(sentence, 2.0);
  assert.ok(fastMs < estMs);

  const timeline = buildWordTimingTimeline(words, 2000);
  assert.equal(timeline.length, words.length);
  assert.equal(timeline[0].startMs, 0);
  assert.equal(timeline[timeline.length - 1].endMs, 2000);
  for (let i = 1; i < timeline.length; i++) {
    assert.ok(timeline[i].startMs >= timeline[i - 1].startMs);
    assert.ok(timeline[i].endMs > timeline[i].startMs);
  }

  assert.equal(findWordAtTime(timeline, 0)?.text, '•');
  assert.equal(findWordAtTime(timeline, 1999)?.text, 'calm.');

  // Spoken text had leading bullet stripped by prepareTextForNaturalSpeech
  const spoken = 'Audio comprehension, in practice, feels calm.';
  const mappedStart = mapSpokenBoundaryToOriginalCharIndex(spoken, sentence, 0);
  assert.equal(sentence.slice(mappedStart, mappedStart + 5), 'Audio');

  const mappedLast = mapSpokenBoundaryToOriginalCharIndex(spoken, sentence, spoken.indexOf('calm'));
  assert.equal(sentence.slice(mappedLast, mappedLast + 4), 'calm');

  // WordBox lookup handles exact hits and whitespace offsets gracefully
  const sampleBoxes = words.map((w) => ({
    ...w,
    rect: { x: 0.1, y: 0.1, w: 0.05, h: 0.02 },
  }));
  assert.equal(findWordBoxByCharIndex(sampleBoxes, sentence.indexOf('practice'))?.text, 'practice,');
  assert.equal(findWordBoxByCharIndex(sampleBoxes, sentence.indexOf('in') - 1)?.text, 'in');
});

test('computeParagraphFadePlan and getRemainingWallClockMs scale transitions cleanly across durations and speeds', () => {
  const normal = computeParagraphFadePlan(2400, true, true);
  assert.equal(normal.fadeInMs, DEFAULT_PARAGRAPH_FADE_IN_MS);
  assert.equal(normal.fadeOutMs, DEFAULT_PARAGRAPH_FADE_OUT_MS);
  assert.equal(normal.fadeOutDelayMs, 2400 - DEFAULT_PARAGRAPH_FADE_OUT_MS);

  // Short clips avoid overlapping entrance/exit ramps and ultra-short clips skip tail fade-out
  const shortClip = computeParagraphFadePlan(200, true, true);
  assert.ok(shortClip.fadeInMs >= 40 && shortClip.fadeInMs < 100);
  assert.equal(shortClip.fadeOutMs, 0);
  assert.equal(shortClip.fadeOutDelayMs, null);

  const midClip = computeParagraphFadePlan(400, true, true);
  assert.ok(midClip.fadeInMs + midClip.fadeOutMs <= 320);
  assert.ok(midClip.fadeOutDelayMs !== null && midClip.fadeOutDelayMs >= midClip.fadeInMs);

  // Wall-clock remaining ms accounts for playbackRate
  assert.equal(getRemainingWallClockMs(1.5, 2.0, 1.0), 500);
  assert.equal(getRemainingWallClockMs(1.5, 2.0, 2.0), 250);
  assert.equal(getRemainingWallClockMs(0, 0, 1.0), null);
});

test('BrowserSpeechEngine fades volume in on paragraph start, out/in on pause/resume, and out on paragraph end', async () => {
  const g = globalThis as Record<string, unknown>;
  const origWindow = g.window;
  const origUtterance = g.SpeechSynthesisUtterance;

  const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  interface MockUtterance {
    text: string;
    rate: number;
    volume: number;
    pitch: number;
    lang: string;
    voice: unknown;
    onstart: (() => void) | null;
    onboundary: ((ev: unknown) => void) | null;
    onend: (() => void) | null;
    onerror: ((ev: unknown) => void) | null;
  }

  const utterances: MockUtterance[] = [];
  const volumeSamples: number[] = [];
  let nativePauseCount = 0;
  let nativeResumeCount = 0;
  let speaking = false;
  let paused = false;

  class MockSpeechSynthesisUtterance implements MockUtterance {
    text: string;
    rate = 1;
    private _vol = 1;
    pitch = 1;
    lang = 'en-US';
    voice: unknown = null;
    onstart: (() => void) | null = null;
    onboundary: ((ev: unknown) => void) | null = null;
    onend: (() => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    constructor(text: string) {
      this.text = text;
    }
    get volume() {
      return this._vol;
    }
    set volume(v: number) {
      this._vol = v;
      volumeSamples.push(v);
    }
  }

  const mockSynthesis = {
    getVoices: () => [
      {
        voiceURI: 'mock-voice',
        name: 'Samantha Natural',
        lang: 'en-US',
        localService: true,
        default: true,
      },
    ],
    addEventListener: () => {},
    get speaking() {
      return speaking;
    },
    get paused() {
      return paused;
    },
    speak: (u: MockUtterance) => {
      utterances.push(u);
      speaking = true;
      paused = false;
      setTimeout(() => {
        u.onstart?.();
      }, 5);
    },
    pause: () => {
      nativePauseCount++;
      paused = true;
    },
    resume: () => {
      nativeResumeCount++;
      paused = false;
    },
    cancel: () => {
      speaking = false;
      paused = false;
    },
  };

  const trackedTimeouts = new Set<ReturnType<typeof setTimeout>>();
  const trackedIntervals = new Set<ReturnType<typeof setInterval>>();

  g.SpeechSynthesisUtterance = MockSpeechSynthesisUtterance;
  g.window = {
    speechSynthesis: mockSynthesis,
    setTimeout: (cb: (...args: unknown[]) => void, ms?: number) => {
      const id = globalThis.setTimeout(() => {
        trackedTimeouts.delete(id);
        cb();
      }, ms);
      trackedTimeouts.add(id);
      return id;
    },
    clearTimeout: (id: ReturnType<typeof setTimeout>) => {
      trackedTimeouts.delete(id);
      globalThis.clearTimeout(id);
    },
    setInterval: (cb: (...args: unknown[]) => void, ms?: number) => {
      const id = globalThis.setInterval(cb, ms);
      trackedIntervals.add(id);
      return id;
    },
    clearInterval: (id: ReturnType<typeof setInterval>) => {
      trackedIntervals.delete(id);
      globalThis.clearInterval(id);
    },
  };

  try {
    const engine = new BrowserSpeechEngine();
    let started = false;
    let ended = false;

    await engine.speak(
      {
        text: 'Short paragraph ending here.',
        rate: 2.0,
        volume: 0.8,
        voiceId: 'mock-voice',
        isParagraphStart: true,
        isParagraphEnd: true,
      },
      {
        onStart: () => {
          started = true;
        },
        onEnd: () => {
          ended = true;
        },
      }
    );

    await delay(25);
    assert.equal(started, true);
    assert.equal(utterances.length, 1);
    const active = utterances[0];
    // Starts at 0 and fades up toward 0.8
    assert.equal(volumeSamples[0], 0);
    await delay(DEFAULT_PARAGRAPH_FADE_IN_MS + 40);
    assert.ok(active.volume > 0.72, `expected faded-in volume near 0.8, got ${active.volume}`);

    // Pause must ramp down smoothly before calling speechSynthesis.pause()
    engine.pause();
    assert.equal(nativePauseCount, 0);
    await delay(DEFAULT_PAUSE_FADE_OUT_MS + 50);
    assert.equal(nativePauseCount, 1);
    assert.equal(active.volume, 0);

    // Resume must call speechSynthesis.resume() and ramp volume back up to 0.8
    engine.resume();
    assert.equal(nativeResumeCount, 1);
    await delay(DEFAULT_RESUME_FADE_IN_MS + 50);
    assert.ok(active.volume > 0.72, `expected resumed volume near 0.8, got ${active.volume}`);

    // Wait for paragraph-end tail fade-out on this short clip (~1000ms at 2.0x)
    await delay(900);
    assert.ok(active.volume < 0.15, `expected paragraph tail fade-out near 0, got ${active.volume}`);

    // Cleanly stop at end
    active.onend?.();
    assert.equal(ended, true);
    engine.stop();
  } finally {
    for (const id of trackedTimeouts) globalThis.clearTimeout(id);
    for (const id of trackedIntervals) globalThis.clearInterval(id);
    g.window = origWindow;
    g.SpeechSynthesisUtterance = origUtterance;
  }
});

test('GeminiNeuralVoiceEngine fades volume on paragraph breaks and pause/resume transitions', async () => {
  const g = globalThis as Record<string, unknown>;
  const origWindow = g.window;
  const origAudio = g.Audio;
  const origFetch = g.fetch;
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;

  const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  interface MockAudioInstance {
    src: string;
    volume: number;
    playbackRate: number;
    currentTime: number;
    duration: number;
    paused: boolean;
    ended: boolean;
    preservesPitch: boolean;
    onplay: (() => void) | null;
    onended: (() => void) | null;
    onerror: (() => void) | null;
    play: () => Promise<void>;
    pause: () => void;
  }

  const audioInstances: MockAudioInstance[] = [];
  const volumeTrace: number[] = [];

  class MockAudio implements MockAudioInstance {
    src: string;
    private _vol = 1;
    playbackRate = 1;
    currentTime = 0;
    duration = 1.2;
    paused = true;
    ended = false;
    preservesPitch = true;
    onplay: (() => void) | null = null;
    onended: (() => void) | null = null;
    onerror: (() => void) | null = null;

    constructor(url: string) {
      this.src = url;
      audioInstances.push(this);
    }

    get volume() {
      return this._vol;
    }

    set volume(v: number) {
      this._vol = v;
      volumeTrace.push(v);
    }

    async play() {
      this.paused = false;
      this.onplay?.();
    }

    pause() {
      this.paused = true;
    }
  }

  g.Audio = MockAudio;
  g.fetch = async () =>
    ({
      ok: true,
      status: 200,
      json: async () => ({
        audioBase64: Buffer.from('RIFFmock').toString('base64'),
        mimeType: 'audio/wav',
      }),
    }) as Response;
  URL.createObjectURL = () => 'blob:mock-audio';
  URL.revokeObjectURL = () => {};
  g.window = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
  };

  try {
    const engine = new GeminiNeuralVoiceEngine();
    let started = false;
    let ended = false;

    await engine.speak(
      {
        text: 'Neural paragraph narration flows gently between paragraphs.',
        rate: 1.0,
        volume: 0.9,
        voiceId: 'Kore',
        isParagraphStart: true,
        isParagraphEnd: true,
      },
      {
        onStart: () => {
          started = true;
        },
        onEnd: () => {
          ended = true;
        },
      }
    );

    assert.equal(started, true);
    assert.equal(audioInstances.length, 1);
    const clip = audioInstances[0];
    assert.equal(volumeTrace[0], 0);

    // Wait for paragraph-start fade-in to reach target 0.9
    await delay(DEFAULT_PARAGRAPH_FADE_IN_MS + 40);
    assert.ok(clip.volume > 0.82, `expected paragraph fade-in near 0.9, got ${clip.volume}`);

    // Pause -> fade out -> paused -> resume -> fade in
    engine.pause();
    assert.equal(clip.paused, false);
    await delay(DEFAULT_PAUSE_FADE_OUT_MS + 50);
    assert.equal(clip.paused, true);
    assert.equal(clip.volume, 0);

    engine.resume();
    assert.equal(clip.paused, false);
    await delay(DEFAULT_RESUME_FADE_IN_MS + 50);
    assert.ok(clip.volume > 0.82, `expected resumed volume near 0.9, got ${clip.volume}`);

    // Advance near end of paragraph (remaining 100ms < 180ms paragraph fade-out window)
    clip.currentTime = 1.1;
    await delay(60); // allow 30ms sync interval + fade start
    await delay(DEFAULT_PARAGRAPH_FADE_OUT_MS + 40);
    assert.ok(clip.volume < 0.15, `expected paragraph tail fade-out near 0, got ${clip.volume}`);

    clip.ended = true;
    clip.onended?.();
    assert.equal(ended, true);
    engine.stop();
  } finally {
    g.window = origWindow;
    g.Audio = origAudio;
    g.fetch = origFetch;
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
  }
});

test('normalizePdfSpanText handles ligatures, curly quotes, apostrophes, soft hyphens, and spaces with exact source ranges', () => {
  const raw = 'Ef\uFB01cient\u00A0\u00A0“read\u2019s”\u200B  multi\u00AD';
  const norm = normalizePdfSpanText(raw);
  assert.equal(norm.text, 'Efficient "read\'s" multi\u00AD');

  // Ligature 'ﬁ' (raw index 2) expanded to 'fi' (norm indices 2, 3), both mapping back to raw[2..3)
  assert.deepEqual(norm.sourceRanges[2], { start: 2, end: 3 });
  assert.deepEqual(norm.sourceRanges[3], { start: 2, end: 3 });

  // Zero-width space dropped without shifting 'm' in 'multi'
  const mIdx = norm.text.indexOf('multi');
  assert.equal(raw.slice(norm.sourceRanges[mIdx].start, norm.sourceRanges[mIdx].end), 'm');
});

test('buildNaturalSpeechMap prevents boundary drift across bullets, pipes, ampersands, and dashes', () => {
  const orig = '• Audio & Reading | 10–20 Notes — Final word.';
  const map = buildNaturalSpeechMap(orig);
  assert.equal(map.spokenText, 'Audio and Reading, 10 to 20 Notes, Final word.');

  for (const word of ['Audio', 'Reading', '10', '20', 'Notes', 'Final', 'word']) {
    const spokenIdx = map.spokenText.indexOf(word);
    const mapped = mapSpokenRangeToOriginal(map, spokenIdx, word.length);
    assert.equal(
      orig.slice(mapped.start, mapped.end),
      word,
      `Expected '${word}' to map exactly back to original text`
    );
  }
});

test('extractPageStructure tracks multi-line de-hyphenated WordBox rects, rotated spans, split words, and repeated words', () => {
  const spans: RawTextSpan[] = [
    { text: 'Repeat', x: 60, y: 100, width: 45, height: 14, fontSize: 12, spanIndex: 0 },
    { text: 'ed', x: 105, y: 100, width: 16, height: 14, fontSize: 12, spanIndex: 1 },
    { text: ' word compre-', x: 121, y: 100, width: 95, height: 14, fontSize: 12, spanIndex: 2 },
    { text: 'hension test.', x: 60, y: 120, width: 90, height: 14, fontSize: 12, spanIndex: 3 },
    { text: 'Repeated word in second para.', x: 60, y: 170, width: 200, height: 14, fontSize: 12, spanIndex: 4 },
    {
      text: 'Vertical',
      x: 540,
      y: 250,
      width: 14,
      height: 60,
      fontSize: 12,
      spanIndex: 5,
      angle: Math.PI / 2,
      originX: 550,
      originY: 250,
      advanceWidth: 60,
    },
  ];

  const page = extractPageStructure(1, spans, 600, 800);
  assert.ok(page.paragraphs.length >= 2);
  const firstSentence = page.paragraphs[0].sentences[0];
  assert.equal(firstSentence.text, 'Repeated word comprehension test.');

  // 'Repeated' split across spans 0 and 1 must map to one WordBox spanning both source spans
  const repeatedWord = firstSentence.words[0];
  assert.equal(repeatedWord.text, 'Repeated');
  assert.ok(repeatedWord.sourceSpans && repeatedWord.sourceSpans.length === 2);

  // De-hyphenated 'comprehension' split across lines must keep rects on BOTH lines
  const compWord = firstSentence.words.find((w) => w.text === 'comprehension');
  assert.ok(compWord);
  assert.ok(compWord.rects && compWord.rects.length === 2);
  assert.ok(compWord.rects[1].y > compWord.rects[0].y);

  // Repeated word in paragraph 2 has a distinct vertical position from paragraph 1
  const secondParaWord = page.paragraphs[1].sentences[0].words[0];
  assert.equal(secondParaWord.text, 'Repeated');
  assert.ok(secondParaWord.rect.y > repeatedWord.rect.y + 0.05);
});

test('markHeadersAndFooters flags running headers, footers, and margin page numbers so readingQueue skips them', () => {
  const makePage = (pageNum: number) =>
    extractPageStructure(
      pageNum,
      [
        { text: 'Journal of Acoustic Reading', x: 60, y: 30, width: 200, height: 12, fontSize: 10 },
        { text: `Body paragraph on page ${pageNum}.`, x: 60, y: 140, width: 260, height: 14, fontSize: 12 },
        { text: `Page ${pageNum}`, x: 280, y: 760, width: 50, height: 10, fontSize: 9 },
      ],
      600,
      800
    );

  const pages = [makePage(1), makePage(2), makePage(3)];
  markHeadersAndFooters(pages);

  for (const p of pages) {
    assert.equal(p.paragraphs[0].isHeaderFooter, true);
    assert.equal(p.paragraphs[1].isHeaderFooter, undefined);
    assert.equal(p.paragraphs[2].isHeaderFooter, true);
  }

  const queue = buildReadingQueue(pages);
  assert.deepEqual(
    queue.map((q) => q.text),
    [
      'Body paragraph on page 1.',
      'Body paragraph on page 2.',
      'Body paragraph on page 3.',
    ]
  );
});

test('BrowserSpeechEngine does not fake word highlights when boundary events are unsupported, and verifies real boundaries with race guards', async () => {
  const g = globalThis as Record<string, unknown>;
  const origWindow = g.window;
  const origUtterance = g.SpeechSynthesisUtterance;
  const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  interface MockUtterance {
    text: string;
    rate: number;
    volume: number;
    pitch: number;
    lang: string;
    voice: unknown;
    onstart: (() => void) | null;
    onboundary: ((ev: unknown) => void) | null;
    onend: (() => void) | null;
    onerror: ((ev: unknown) => void) | null;
  }

  const spokenUtterances: MockUtterance[] = [];
  let speaking = false;
  let paused = false;

  class MockUtteranceCls implements MockUtterance {
    text: string;
    rate = 1;
    volume = 1;
    pitch = 1;
    lang = 'en-US';
    voice: unknown = null;
    onstart: (() => void) | null = null;
    onboundary: ((ev: unknown) => void) | null = null;
    onend: (() => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    constructor(text: string) {
      this.text = text;
    }
  }

  const mockSynthesis = {
    getVoices: () => [
      { voiceURI: 'no-boundary-voice', name: 'Google US English', lang: 'en-US', localService: false, default: false },
      { voiceURI: 'word-boundary-voice', name: 'Microsoft Aria Natural', lang: 'en-US', localService: true, default: true },
    ],
    addEventListener: () => {},
    get speaking() { return speaking; },
    get paused() { return paused; },
    speak: (u: MockUtterance) => {
      spokenUtterances.push(u);
      speaking = true;
      paused = false;
      setTimeout(() => u.onstart?.(), 4);
    },
    pause: () => { paused = true; },
    resume: () => { paused = false; },
    cancel: () => { speaking = false; paused = false; },
  };

  const trackedTimeouts = new Set<ReturnType<typeof setTimeout>>();
  g.SpeechSynthesisUtterance = MockUtteranceCls;
  g.window = {
    speechSynthesis: mockSynthesis,
    setTimeout: (cb: (...args: unknown[]) => void, ms?: number) => {
      const id = globalThis.setTimeout(() => {
        trackedTimeouts.delete(id);
        cb();
      }, ms);
      trackedTimeouts.add(id);
      return id;
    },
    clearTimeout: (id: ReturnType<typeof setTimeout>) => {
      trackedTimeouts.delete(id);
      globalThis.clearTimeout(id);
    },
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
  };

  try {
    const engine = new BrowserSpeechEngine();

    // 1. Voice WITHOUT boundary events must NOT emit fake timed word boundaries
    const fakeHits: number[] = [];
    const modes: string[] = [];
    let ended1 = false;
    await engine.speak(
      { text: 'Remote voice without word boundary support.', rate: 1.0, volume: 1.0, voiceId: 'no-boundary-voice' },
      {
        onBoundaryModeChange: (m) => modes.push(m),
        onWordBoundary: (idx) => fakeHits.push(idx),
        onEnd: () => { ended1 = true; },
      }
    );
    await delay(280); // longer than old 220ms fake timer
    assert.equal(fakeHits.length, 0);
    assert.deepEqual(modes, ['sentence']);
    spokenUtterances[0].onend?.();
    assert.equal(ended1, true);
    assert.equal(engine.getVoiceBoundaryCapability('no-boundary-voice'), 'unsupported');

    // 2. Voice WITH boundary events maps normalized text accurately & rejects stale/backward/sentence events
    const origSentence = '• Audio & Reading — Studio clarity.';
    const wordHits: Array<{ start: number; len?: number }> = [];
    const modes2: string[] = [];
    await engine.speak(
      { text: origSentence, rate: 1.25, volume: 1.0, voiceId: 'word-boundary-voice' },
      {
        onBoundaryModeChange: (m) => modes2.push(m),
        onWordBoundary: (idx, len) => wordHits.push({ start: idx, len }),
      }
    );
    await delay(30);
    const u2 = spokenUtterances[1];
    assert.equal(u2.text, 'Audio and Reading, Studio clarity.');

    // Emit valid boundary for 'Audio'
    u2.onboundary?.({ name: 'word', charIndex: u2.text.indexOf('Audio'), charLength: 5 });
    await delay(35);
    // Emit non-word ('sentence') boundary -> must be ignored
    u2.onboundary?.({ name: 'sentence', charIndex: u2.text.indexOf('Reading'), charLength: 7 });
    // Emit valid boundary for 'Studio'
    u2.onboundary?.({ name: 'word', charIndex: u2.text.indexOf('Studio'), charLength: 6 });
    // Emit out-of-order backward boundary -> must be ignored
    u2.onboundary?.({ name: 'word', charIndex: u2.text.indexOf('Reading'), charLength: 7 });

    assert.equal(wordHits.length, 2);
    assert.equal(origSentence.slice(wordHits[0].start, wordHits[0].start + (wordHits[0].len ?? 5)), 'Audio');
    assert.equal(origSentence.slice(wordHits[1].start, wordHits[1].start + (wordHits[1].len ?? 6)), 'Studio');
    assert.deepEqual(modes2, ['sentence', 'word']);

    // Stale utterance callbacks after stop() must be ignored
    engine.stop();
    u2.onboundary?.({ name: 'word', charIndex: u2.text.indexOf('clarity'), charLength: 7 });
    assert.equal(wordHits.length, 2);

    // 3. Rapid pause during 20ms pre-speak settle defers speak() until resume()
    const countBeforeRapid = spokenUtterances.length;
    const rapidPromise = engine.speak(
      { text: 'Deferred until resume.', rate: 1.0, volume: 1.0, voiceId: 'word-boundary-voice' },
      {}
    );
    engine.pause();
    await rapidPromise;
    await delay(30);
    assert.equal(spokenUtterances.length, countBeforeRapid);
    engine.resume();
    await delay(10);
    assert.equal(spokenUtterances.length, countBeforeRapid + 1);
    engine.stop();
  } finally {
    for (const id of trackedTimeouts) globalThis.clearTimeout(id);
    g.window = origWindow;
    g.SpeechSynthesisUtterance = origUtterance;
  }
});

test('GeminiNeuralVoiceEngine aligns spoken audio timeline cleanly back to normalized original text offsets', async () => {
  const g = globalThis as Record<string, unknown>;
  const origWindow = g.window;
  const origAudio = g.Audio;
  const origFetch = g.fetch;
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;

  interface MockAudioInstance {
    src: string;
    volume: number;
    playbackRate: number;
    currentTime: number;
    duration: number;
    paused: boolean;
    ended: boolean;
    preservesPitch: boolean;
    onplay: (() => void) | null;
    onended: (() => void) | null;
    onerror: (() => void) | null;
    play: () => Promise<void>;
    pause: () => void;
  }

  let clip: MockAudioInstance | null = null;
  class MockAudio implements MockAudioInstance {
    src: string;
    volume = 1;
    playbackRate = 1;
    currentTime = 0;
    duration = 2.0;
    paused = true;
    ended = false;
    preservesPitch = true;
    onplay: (() => void) | null = null;
    onended: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(url: string) {
      this.src = url;
      clip = this;
    }
    async play() {
      this.paused = false;
      this.onplay?.();
    }
    pause() {
      this.paused = true;
    }
  }

  g.Audio = MockAudio;
  g.fetch = async () =>
    ({
      ok: true,
      status: 200,
      json: async () => ({
        audioBase64: Buffer.from('RIFFmock').toString('base64'),
        mimeType: 'audio/wav',
      }),
    }) as Response;
  URL.createObjectURL = () => 'blob:mock-ai-sync';
  URL.revokeObjectURL = () => {};
  g.window = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
  };

  try {
    const engine = new GeminiNeuralVoiceEngine();
    const origSentence = '• Audio & Reading — Studio clarity.';
    const boundaries: Array<{ start: number; len?: number }> = [];

    await engine.speak(
      { text: origSentence, rate: 1.0, volume: 1.0, voiceId: 'Kore' },
      {
        onWordBoundary: (start, len) => boundaries.push({ start, len }),
      }
    );

    assert.ok(clip);
    // At t = 0, first spoken word must be 'Audio' (NOT the stripped bullet '•')
    assert.ok(boundaries.length >= 1);
    assert.equal(
      origSentence.slice(boundaries[0].start, boundaries[0].start + (boundaries[0].len ?? 5)),
      'Audio'
    );

    // Advance near end -> 'clarity.'
    (clip as MockAudioInstance).currentTime = 1.85;
    await new Promise((resolve) => setTimeout(resolve, 60));
    const last = boundaries[boundaries.length - 1];
    assert.equal(
      origSentence.slice(last.start, last.start + (last.len ?? 8)),
      'clarity.'
    );
    engine.stop();
  } finally {
    g.window = origWindow;
    g.Audio = origAudio;
    g.fetch = origFetch;
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
  }
});

test('locateSentenceRange and locatePageCharRange map arbitrary sub-word, cross-span, and multi-line ranges directly to PDF coords', () => {
  const spans: RawTextSpan[] = [
    { text: 'O\uFB03ce ', x: 60, y: 100, width: 42, height: 14, fontSize: 12, spanIndex: 0 },
    { text: 'docu-', x: 102, y: 100, width: 34, height: 14, fontSize: 12, spanIndex: 1 },
    { text: 'ment «alpha» \uFF11\uFF12.', x: 60, y: 120, width: 120, height: 14, fontSize: 12, spanIndex: 2 },
    { text: 'Second paragraph.', x: 60, y: 180, width: 140, height: 14, fontSize: 12, spanIndex: 3 },
  ];

  const page = extractPageStructure(2, spans, 600, 800);
  assert.equal(page.pageNumber, 2);
  const s1 = page.paragraphs[0].sentences[0];
  assert.equal(s1.text, 'Office document "alpha" 12.');
  assert.ok(s1.positionMap && s1.positionMap.length >= 3);

  // Locate substring 'docu' inside de-hyphenated 'document' -> must map to spanIndex 1 on line 1
  const docuStart = s1.text.indexOf('document');
  const docuLoc = locateSentenceRange(s1, docuStart, docuStart + 4);
  assert.equal(docuLoc.rects.length, 1);
  assert.deepEqual(docuLoc.sourceSpans, [{ spanIndex: 1, start: 0, end: 4 }]);

  // Locate full 'document' across line break -> must produce 2 line rects and spanIndex 1 + 2
  const fullDocLoc = locateSentenceRange(s1, docuStart, docuStart + 8);
  assert.equal(fullDocLoc.rects.length, 2);
  assert.equal(fullDocLoc.sourceSpans.length, 2);
  assert.equal(fullDocLoc.sourceSpans[0].spanIndex, 1);
  assert.equal(fullDocLoc.sourceSpans[1].spanIndex, 2);

  // Page-level char range inside PageTextModel.rawText locates second paragraph without string search
  const s2 = page.paragraphs[1].sentences[0];
  assert.equal(typeof s2.pageCharStart, 'number');
  assert.equal(typeof s2.pageCharEnd, 'number');
  const pageLoc = locatePageCharRange(page, s2.pageCharStart!, s2.pageCharEnd!);
  assert.equal(pageLoc.pageNumber, 2);
  assert.deepEqual(pageLoc.sentenceIds, [s2.id]);
  assert.equal(pageLoc.sourceSpans[0]?.spanIndex, 3);
});

test('extractPageStructure preserves reading order across 3-column layouts and RTL lines', () => {
  const spans: RawTextSpan[] = [
    // Wide top header
    { text: 'Quarterly Report', x: 180, y: 40, width: 240, height: 18, fontSize: 16, spanIndex: 0 },
    // Column 1 (left)
    { text: 'Col1 line1.', x: 40, y: 120, width: 100, height: 12, fontSize: 11, spanIndex: 1 },
    { text: 'Col1 line2.', x: 40, y: 138, width: 100, height: 12, fontSize: 11, spanIndex: 2 },
    { text: 'Col1 line3.', x: 40, y: 156, width: 100, height: 12, fontSize: 11, spanIndex: 3 },
    { text: 'Col1 line4.', x: 40, y: 174, width: 100, height: 12, fontSize: 11, spanIndex: 4 },
    // Column 2 (middle)
    { text: 'Col2 line1.', x: 230, y: 120, width: 100, height: 12, fontSize: 11, spanIndex: 5 },
    { text: 'Col2 line2.', x: 230, y: 138, width: 100, height: 12, fontSize: 11, spanIndex: 6 },
    { text: 'Col2 line3.', x: 230, y: 156, width: 100, height: 12, fontSize: 11, spanIndex: 7 },
    { text: 'Col2 line4.', x: 230, y: 174, width: 100, height: 12, fontSize: 11, spanIndex: 8 },
    // Column 3 (right)
    { text: 'Col3 line1.', x: 420, y: 120, width: 100, height: 12, fontSize: 11, spanIndex: 9 },
    { text: 'Col3 line2.', x: 420, y: 138, width: 100, height: 12, fontSize: 11, spanIndex: 10 },
    { text: 'Col3 line3.', x: 420, y: 156, width: 100, height: 12, fontSize: 11, spanIndex: 11 },
    { text: 'Col3 line4.', x: 420, y: 174, width: 100, height: 12, fontSize: 11, spanIndex: 12 },
  ];

  const page = extractPageStructure(1, spans, 600, 800);
  assert.equal(page.paragraphs[0].text, 'Quarterly Report');
  const texts = page.paragraphs.map((p) => p.text);
  const col1Idx = texts.findIndex((t) => t.includes('Col1 line1.'));
  const col2Idx = texts.findIndex((t) => t.includes('Col2 line1.'));
  const col3Idx = texts.findIndex((t) => t.includes('Col3 line1.'));
  assert.ok(col1Idx > 0 && col2Idx > col1Idx && col3Idx > col2Idx);

  const rtlPage = extractPageStructure(
    1,
    [
      { text: 'second', x: 100, y: 120, width: 50, height: 12, fontSize: 11, dir: 'rtl', spanIndex: 0 },
      { text: 'first', x: 200, y: 120, width: 50, height: 12, fontSize: 11, dir: 'rtl', spanIndex: 1 },
    ],
    600,
    800
  );
  assert.equal(rtlPage.paragraphs[0].text, 'first second');
});

test('SpeechPositionTracker tracks multi-chunk boundaries, omitted charLength, punctuation filtering, and mid-sentence resume', () => {
  const monitor = new VoiceBoundaryMonitor();
  const originalText = '• Alpha & Beta, part one; Gamma — Delta final word.';

  const tracker = new SpeechPositionTracker({
    originalText,
    sentenceId: 'p1-para-0-s-0',
    voiceKey: 'test-voice|en-US',
    maxChunkChars: 30,
    monitor,
  });

  assert.ok(tracker.chunks.length >= 2);
  assert.equal(tracker.getGranularity(), 'sentence');

  // Start chunk 0
  tracker.handleStart(0);
  // First word ('Alpha') with omitted charLength -> inferWordLengthAt resolves full word
  const firstRes = tracker.handleBoundary(0, { name: 'word', charIndex: 0 }, 100);
  assert.equal(firstRes.granularityChangedTo, 'word');
  assert.equal(firstRes.position?.wordText, 'Alpha');

  // Second word ('Beta') advances and confirms voice as 'supported'
  const chunk0 = tracker.chunks[0].text;
  const betaIdx = chunk0.indexOf('Beta');
  const betaRes = tracker.handleBoundary(0, { name: 'word', charIndex: betaIdx }, 250);
  assert.equal(betaRes.position?.wordText, 'Beta');
  assert.equal(betaRes.position?.sentenceId, 'p1-para-0-s-0');

  // Punctuation / comma tick must be ignored
  const commaIdx = chunk0.indexOf(',');
  if (commaIdx >= 0) {
    const punctRes = tracker.handleBoundary(0, { name: 'word', charIndex: commaIdx, charLength: 1 }, 300);
    assert.equal(punctRes.position, null);
  }

  tracker.handleEnd(0);
  assert.equal(monitor.getCapability('test-voice|en-US'), 'supported');

  // Chunk 1 must maintain exact offsets back to originalText ('Delta', 'word')
  tracker.handleStart(1);
  const chunk1 = tracker.chunks[1].text;
  const deltaIdx = chunk1.indexOf('Delta');
  if (deltaIdx >= 0) {
    const deltaRes = tracker.handleBoundary(1, { name: 'word', charIndex: deltaIdx }, 650);
    assert.equal(deltaRes.position?.wordText, 'Delta');
  }

  // Mid-sentence resume from 'Gamma' offset starts cleanly at 'Gamma'
  const gammaStart = originalText.indexOf('Gamma');
  const resumed = new SpeechPositionTracker({
    originalText,
    sentenceId: 'p1-para-0-s-0',
    voiceKey: 'test-voice|en-US',
    startCharOffset: gammaStart,
    monitor,
  });
  assert.ok(resumed.chunks[0].text.startsWith('Gamma'));
  resumed.handleStart(0);
  const resumedHit = resumed.handleBoundary(0, { name: 'word', charIndex: 0 }, 100);
  assert.equal(resumedHit.position?.wordText, 'Gamma');
});

test('VoiceBoundaryMonitor detects dummy-zero-only and end-burst voices as unsupported', () => {
  const monitor = new VoiceBoundaryMonitor();
  assert.equal(inferWordLengthAt('Hello, world.', 0), 5);

  // Voice A emits only charIndex: 0 on a 5-word chunk -> marked unsupported on completion, reverts to sentence-level
  const trackerA = new SpeechPositionTracker({
    originalText: 'One two three four five.',
    voiceKey: 'dummy-zero|en-US',
    monitor,
  });
  trackerA.handleStart(0);
  trackerA.handleBoundary(0, { name: 'word', charIndex: 0 }, 100);
  trackerA.handleEnd(0);
  assert.equal(monitor.getCapability('dummy-zero|en-US'), 'unsupported');
  assert.equal(trackerA.getGranularity(), 'sentence');

  // Voice B dumps all boundaries in 4ms right before onend -> marked unsupported
  const trackerB = new SpeechPositionTracker({
    originalText: 'One two three four five.',
    voiceKey: 'burst-voice|en-US',
    monitor,
  });
  trackerB.handleStart(0);
  trackerB.handleBoundary(0, { name: 'word', charIndex: 0 }, 900);
  trackerB.handleBoundary(0, { name: 'word', charIndex: 4 }, 901);
  trackerB.handleBoundary(0, { name: 'word', charIndex: 8 }, 902);
  trackerB.handleEnd(0);
  assert.equal(monitor.getCapability('burst-voice|en-US'), 'unsupported');
});

test('End-to-end speech position tracking resolves exact multi-line/multi-span PDF highlight rects and sentence fallback', () => {
  const spans: RawTextSpan[] = [
    { text: 'First line ', x: 60, y: 100, width: 70, height: 14, fontSize: 12, spanIndex: 0 },
    { text: 'compre-', x: 130, y: 100, width: 52, height: 14, fontSize: 12, spanIndex: 1 },
    { text: 'hension ', x: 60, y: 120, width: 54, height: 14, fontSize: 12, spanIndex: 2 },
    { text: 'test.', x: 114, y: 120, width: 32, height: 14, fontSize: 12, spanIndex: 3 },
    { text: 'Second unrelated sentence.', x: 60, y: 150, width: 160, height: 14, fontSize: 12, spanIndex: 4 },
  ];

  const page = extractPageStructure(1, spans, 600, 800);
  const s1 = page.sentences[0];
  const s2 = page.sentences[1];
  assert.equal(s1.text, 'First line comprehension test.');
  assert.equal(s1.rects.length, 2); // Multi-line sentence highlight covers both lines

  const monitor = new VoiceBoundaryMonitor();
  const tracker = new SpeechPositionTracker({
    originalText: s1.text,
    sentenceId: s1.id,
    voiceKey: 'accurate-voice|en-US',
    monitor,
  });
  tracker.handleStart(0);

  // Spoken boundary on 'comprehension' maps to BOTH line rects (spanIndex 1 & 2) without touching s2
  const compIdx = tracker.chunks[0].text.indexOf('comprehension');
  const { position } = tracker.handleBoundary(0, { name: 'word', charIndex: compIdx }, 200);
  assert.ok(position);
  const matchedWord = findWordBoxByCharIndex(
    s1.words,
    position.originalStart,
    position.originalEnd - position.originalStart
  );
  assert.ok(matchedWord);
  const located = locateSentenceRange(s1, matchedWord.startChar, matchedWord.endChar);
  assert.equal(located.rects.length, 2);
  assert.deepEqual(
    located.sourceSpans.map((sp) => sp.spanIndex),
    [1, 2]
  );
  // Must never overlap second sentence's vertical position
  assert.ok(located.rects.every((r) => r.y + r.h < s2.rects[0].y));
});

test('WordHighlightStore batches rapid updates via requestAnimationFrame, deduplicates identical ranges, and clears cleanly', () => {
  const g = globalThis as Record<string, unknown>;
  const origRaf = g.requestAnimationFrame;
  const origCancelRaf = g.cancelAnimationFrame;

  const queuedFrames = new Map<number, FrameRequestCallback>();
  let nextRafId = 1;
  g.requestAnimationFrame = (cb: FrameRequestCallback) => {
    const id = nextRafId++;
    queuedFrames.set(id, cb);
    return id;
  };
  g.cancelAnimationFrame = (id: number) => {
    queuedFrames.delete(id);
  };

  try {
    const store = new WordHighlightStore();
    let notifications = 0;
    const unsub = store.subscribe(() => {
      notifications++;
    });

    const rect1 = [{ x: 0.1, y: 0.2, w: 0.05, h: 0.02 }];
    const rect2 = [{ x: 0.2, y: 0.2, w: 0.06, h: 0.02 }];

    // Two rapid updates in the same animation frame coalesce into 1 emission
    store.schedule({
      sentenceId: 's1',
      pageNumber: 1,
      rects: rect1,
      sourceSpans: null,
      range: { startChar: 0, endChar: 4 },
    });
    store.schedule({
      sentenceId: 's1',
      pageNumber: 1,
      rects: rect2,
      sourceSpans: null,
      range: { startChar: 5, endChar: 10 },
    });
    assert.equal(notifications, 0);
    assert.equal(queuedFrames.size, 1);

    // Flush frame
    for (const [id, cb] of [...queuedFrames.entries()]) {
      queuedFrames.delete(id);
      cb(16);
    }
    assert.equal(notifications, 1);
    assert.deepEqual(store.getSnapshot().range, { startChar: 5, endChar: 10 });

    // Scheduling identical snapshot must not emit duplicate React update
    store.schedule({
      sentenceId: 's1',
      pageNumber: 1,
      rects: rect2,
      sourceSpans: null,
      range: { startChar: 5, endChar: 10 },
    });
    for (const [id, cb] of [...queuedFrames.entries()]) {
      queuedFrames.delete(id);
      cb(32);
    }
    assert.equal(notifications, 1);

    // Scheduling then calling clearImmediate cancels pending frame
    store.schedule({
      sentenceId: 's1',
      pageNumber: 1,
      rects: rect1,
      sourceSpans: null,
      range: { startChar: 0, endChar: 4 },
    });
    assert.equal(queuedFrames.size, 1);
    store.clearImmediate();
    assert.equal(queuedFrames.size, 0);
    assert.equal(store.getSnapshot().sentenceId, null);
    assert.equal(notifications, 2);

    unsub();
  } finally {
    g.requestAnimationFrame = origRaf;
    g.cancelAnimationFrame = origCancelRaf;
  }
});

test('Large 450-page PDF extraction, queue construction, range lookup, and render window stay fast and bounded', () => {
  const startMs = performance.now();
  const pageCount = 450;
  const pages = [];

  for (let p = 1; p <= pageCount; p++) {
    const spans: RawTextSpan[] = [
      { text: 'Running Monograph Header', x: 60, y: 24, width: 200, height: 12, fontSize: 10, spanIndex: 0 },
      { text: `Section ${p} introduces acoustic tracking across large PDFs. Synchronized highlights stay locked at any zoom.`, x: 60, y: 120, width: 460, height: 14, fontSize: 12, spanIndex: 1 },
      { text: `Paragraph two on page ${p} continues smoothly across lines. Every word maps cleanly back to coordinates.`, x: 60, y: 160, width: 460, height: 14, fontSize: 12, spanIndex: 2 },
      { text: `Page ${p}`, x: 280, y: 760, width: 48, height: 10, fontSize: 9, spanIndex: 3 },
    ];
    pages.push(extractPageStructure(p, spans, 612, 792));
  }

  markHeadersAndFooters(pages);
  const queue = buildReadingQueue(pages);
  const elapsedMs = performance.now() - startMs;

  assert.equal(pages.length, 450);
  assert.equal(queue.length, 450 * 4);
  assert.ok(elapsedMs < 2000, `Expected 450-page pipeline under 2000ms, got ${elapsedMs.toFixed(1)}ms`);

  // Verify bounded render window only activates <= 5 pages around currentPage
  let activeWindowPages = 0;
  for (let p = 1; p <= pageCount; p++) {
    if (shouldRenderPdfPage(p, 225, pageCount, 2)) activeWindowPages++;
  }
  assert.equal(activeWindowPages, 5);

  // Direct range lookup on page 449 works immediately without string search
  const s = pages[448].sentences[1];
  const loc = locateSentenceRange(s, 0, 12);
  assert.ok(loc.rects.length >= 1);
});

test('buildNaturalSpeechMap normalizes dates, currency, and titles without breaking word offsets', () => {
  const orig = 'On 2026-11-28, Dr. Smith paid $50 for R&D updates.';
  const map = buildNaturalSpeechMap(orig);
  assert.equal(map.spokenText, 'On November 28, 2026, Doctor Smith paid 50 dollars for R and D updates.');

  for (const word of ['Smith', 'paid', 'updates']) {
    const idx = map.spokenText.indexOf(word);
    const mapped = mapSpokenRangeToOriginal(map, idx, word.length);
    assert.equal(orig.slice(mapped.start, mapped.end), word);
  }
});



