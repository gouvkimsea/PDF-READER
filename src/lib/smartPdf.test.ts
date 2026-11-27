import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildOcrPageModel,
  detectChaptersFromPages,
  extractPageStructure,
  splitIntoSpeechChunks,
  splitSentenceRanges,
} from './textExtraction';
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



