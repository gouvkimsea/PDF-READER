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
  DEFAULT_PAUSE_FADE_OUT_MS,
  DEFAULT_RESUME_FADE_IN_MS,
  interpolateFadeVolume,
  VolumeFadeController,
} from './tts/volumeFade';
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



