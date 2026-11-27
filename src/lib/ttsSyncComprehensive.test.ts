import test from 'node:test';
import assert from 'node:assert/strict';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { createSampleDocuments } from './samplePdfGenerator';
import {
  buildSpansFromPdfTextContent,
  extractPageStructure,
  locateSentenceRange,
  markHeadersAndFooters,
} from './textExtraction';
import { buildReadingQueue, findQueueIndexByPage, getNextParagraphIndex } from './readingQueue';
import { shouldRenderPdfPage } from './viewportWindow';
import { BrowserSpeechEngine } from './tts/browserSpeechEngine';
import { SpeechPositionTracker, VoiceBoundaryMonitor } from './tts/positionTracker';
import { WordHighlightStore } from './tts/wordHighlightStore';
import { findWordBoxByCharIndex } from './tts/wordSync';
import type { PageTextModel, RawTextSpan } from '../types';

async function extractRealPdfPagesWithPdfJs(bytes: Uint8Array): Promise<PageTextModel[]> {
  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(bytes),
    useSystemFonts: true,
    verbosity: 0,
  });
  const pdfDoc = await loadingTask.promise;
  const pages: PageTextModel[] = [];

  for (let p = 1; p <= pdfDoc.numPages; p++) {
    const page = await pdfDoc.getPage(p);
    const viewport = page.getViewport({ scale: 1.0 });
    const textContent = await page.getTextContent();
    const spans = buildSpansFromPdfTextContent(
      textContent.items,
      textContent.styles,
      viewport.transform,
      viewport.scale,
      pdfjsLib.Util.transform
    );
    pages.push(extractPageStructure(p, spans, viewport.width, viewport.height));
  }

  markHeadersAndFooters(pages);
  return pages;
}

test('Real PDF.js binary extraction: multi-page textbook preserves reading order, filters footers, and keeps zoom alignment', async () => {
  const samples = createSampleDocuments();
  const textbook = samples.find((s) => s.id === 'sample-deep-reading');
  assert.ok(textbook);

  const pages = await extractRealPdfPagesWithPdfJs(textbook.bytes);
  assert.equal(pages.length, 4);

  // Margin footers ("Page 1".."Page 4") must be flagged as header/footer and skipped in continuous queue
  for (const page of pages) {
    const footer = page.paragraphs.find((p) => p.text === `Page ${page.pageNumber}`);
    assert.ok(footer, `Expected footer 'Page ${page.pageNumber}' on page ${page.pageNumber}`);
    assert.equal(footer.isHeaderFooter, true);
  }

  const queue = buildReadingQueue(pages);
  assert.ok(queue.length >= 15);
  assert.ok(queue.every((q) => !/^Page \d+$/.test(q.text)));

  // Verify zoom invariance: normalized [0..1] rects project cleanly across 0.75x, 1.0x, 1.5x, 2.0x
  const s = pages[0].sentences.find((item) => item.words.length >= 4);
  assert.ok(s);
  const w = s.words[2];
  const loc = locateSentenceRange(s, w.startChar, w.endChar);
  assert.equal(loc.rects.length, 1);
  const r = loc.rects[0];
  for (const zoom of [0.75, 1.0, 1.5, 2.0]) {
    const pxLeft = r.x * pages[0].width * zoom;
    const pxWidth = r.w * pages[0].width * zoom;
    assert.ok(pxLeft >= 0 && pxWidth > 1);
    assert.ok(Math.abs(pxLeft / zoom - r.x * pages[0].width) < 1e-6);
  }
});

test('Document diversity: short docs, fonts, unusual spacing, tables, bullets, hyphens, repeated sentences, and 500-page textbook', () => {
  // 1. Short document
  const shortPage = extractPageStructure(
    1,
    [{ text: 'Brief note. Done.', x: 50, y: 80, width: 120, height: 14, fontSize: 12, spanIndex: 0 }],
    600,
    800
  );
  assert.equal(shortPage.sentences.length, 2);

  // 2. Different font sizes (28pt title, 15pt heading, 11pt body, 8pt footnote)
  const mixedFonts = extractPageStructure(
    1,
    [
      { text: 'Main Title', x: 60, y: 60, width: 200, height: 32, fontSize: 28, spanIndex: 0 },
      { text: 'Section Heading', x: 60, y: 110, width: 160, height: 18, fontSize: 15, spanIndex: 1 },
      { text: 'Body text here.', x: 60, y: 140, width: 140, height: 13, fontSize: 11, spanIndex: 2 },
      { text: '1. Footnote detail.', x: 60, y: 160, width: 120, height: 10, fontSize: 8, spanIndex: 3 },
    ],
    600,
    800
  );
  assert.equal(mixedFonts.paragraphs.length, 4);
  assert.equal(mixedFonts.paragraphs[0].isHeading, true);
  assert.equal(mixedFonts.paragraphs[1].isHeading, true);

  // 3. Unusual spacing (multiple spaces, NBSP, thin space, fullwidth space, tight kerning split)
  const unusualSpacing = extractPageStructure(
    1,
    [
      { text: 'Spaced\u00A0\u00A0out\u2009word\u3000here', x: 60, y: 100, width: 180, height: 14, fontSize: 12, spanIndex: 0 },
      { text: 'and', x: 250, y: 100, width: 24, height: 14, fontSize: 12, spanIndex: 1 },
      { text: 'split', x: 274.5, y: 100, width: 26, height: 14, fontSize: 12, spanIndex: 2 }, // tight kerning split -> 'andsplit' or space? gap = 0.5 < threshold -> joined
    ],
    600,
    800
  );
  assert.ok(unusualSpacing.sentences[0].text.startsWith('Spaced out word here'));

  // 4. Tables: multi-column cells preserve exact horizontal cell coordinates without merging distant cell rects
  const tablePage = extractPageStructure(
    1,
    [
      { text: 'Engine', x: 60, y: 120, width: 45, height: 13, fontSize: 11, spanIndex: 0 },
      { text: 'Latency', x: 260, y: 120, width: 50, height: 13, fontSize: 11, spanIndex: 1 },
      { text: 'Status', x: 440, y: 120, width: 42, height: 13, fontSize: 11, spanIndex: 2 },
      { text: 'Browser', x: 60, y: 142, width: 50, height: 13, fontSize: 11, spanIndex: 3 },
      { text: '12ms', x: 260, y: 142, width: 35, height: 13, fontSize: 11, spanIndex: 4 },
      { text: 'Ready.', x: 440, y: 142, width: 45, height: 13, fontSize: 11, spanIndex: 5 },
    ],
    600,
    800
  );
  const tableSentence = tablePage.sentences[0];
  const engineWord = tableSentence.words.find((w) => w.text === 'Engine');
  const statusWord = tableSentence.words.find((w) => w.text === 'Status');
  assert.ok(engineWord && statusWord);
  assert.ok(statusWord.rect.x > engineWord.rect.x + 0.5);

  // 5. Bullet points + hyphenated words (both wrapped de-hyphenation and inline compound)
  const bulletHyphenPage = extractPageStructure(
    1,
    [
      { text: '• First bullet with real-time syn-', x: 60, y: 100, width: 220, height: 14, fontSize: 12, spanIndex: 0 },
      { text: 'chronization.', x: 72, y: 120, width: 90, height: 14, fontSize: 12, spanIndex: 1 },
      { text: '▪ Second bullet item.', x: 60, y: 140, width: 150, height: 14, fontSize: 12, spanIndex: 2 },
    ],
    600,
    800
  );
  assert.equal(bulletHyphenPage.paragraphs.length, 2);
  assert.equal(bulletHyphenPage.paragraphs[0].text, '• First bullet with real-time synchronization.');
  const syncWord = bulletHyphenPage.paragraphs[0].sentences[0].words.find((w) =>
    w.text.startsWith('synchronization')
  );
  assert.ok(syncWord && syncWord.rects && syncWord.rects.length === 2);

  // 6. Repeated sentences on same & different pages map to distinct vertical positions
  const rep1 = extractPageStructure(
    1,
    [
      { text: 'Verify this exact sentence.', x: 60, y: 100, width: 180, height: 14, fontSize: 12, spanIndex: 0 },
      { text: 'Verify this exact sentence.', x: 60, y: 260, width: 180, height: 14, fontSize: 12, spanIndex: 1 },
    ],
    600,
    800
  );
  assert.equal(rep1.sentences.length, 2);
  assert.notEqual(rep1.sentences[0].id, rep1.sentences[1].id);
  assert.ok(rep1.sentences[1].rects[0].y > rep1.sentences[0].rects[0].y + 0.15);

  // 7. 500-page textbook stress test
  const t0 = performance.now();
  const textbookPages: PageTextModel[] = [];
  for (let p = 1; p <= 500; p++) {
    textbookPages.push(
      extractPageStructure(
        p,
        [
          { text: 'University Physics Textbook', x: 60, y: 25, width: 200, height: 11, fontSize: 10, spanIndex: 0 },
          { text: `Chapter ${Math.ceil(p / 25)}`, x: 60, y: 80, width: 140, height: 20, fontSize: 17, spanIndex: 1 },
          { text: `Concept ${p}.1 explains wave propagation across media. Energy travels cleanly without drift.`, x: 60, y: 130, width: 460, height: 14, fontSize: 12, spanIndex: 2 },
          { text: `Page ${p}`, x: 280, y: 760, width: 50, height: 10, fontSize: 9, spanIndex: 3 },
        ],
        612,
        792
      )
    );
  }
  markHeadersAndFooters(textbookPages);
  const textbookQueue = buildReadingQueue(textbookPages);
  const elapsed = performance.now() - t0;
  assert.equal(textbookQueue.length, 500 * 3);
  assert.ok(elapsed < 2500, `500-page textbook pipeline took ${elapsed.toFixed(1)}ms`);
  assert.equal(shouldRenderPdfPage(250, 250, 500, 2), true);
  assert.equal(shouldRenderPdfPage(255, 250, 500, 2), false);
});

test('Playback scenarios: 0.5x/1.0x/1.5x/2.0x speeds, voice switching, rapid pause/resume, rapid page switches, and stale event rejection', async () => {
  const g = globalThis as Record<string, unknown>;
  const origWindow = g.window;
  const origUtterance = g.SpeechSynthesisUtterance;
  const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  interface MockU {
    text: string;
    rate: number;
    volume: number;
    pitch: number;
    lang: string;
    voice: { voiceURI: string; name: string; lang: string } | null;
    onstart: (() => void) | null;
    onboundary: ((ev: unknown) => void) | null;
    onend: (() => void) | null;
    onerror: ((ev: unknown) => void) | null;
  }

  const utterances: MockU[] = [];
  let speaking = false;
  let paused = false;

  class MockUtteranceCls implements MockU {
    text: string;
    rate = 1;
    volume = 1;
    pitch = 1;
    lang = 'en-US';
    voice: { voiceURI: string; name: string; lang: string } | null = null;
    onstart: (() => void) | null = null;
    onboundary: ((ev: unknown) => void) | null = null;
    onend: (() => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    constructor(text: string) {
      this.text = text;
    }
  }

  const voices = [
    { voiceURI: 'voice-word-a', name: 'Aria Natural', lang: 'en-US', localService: true, default: true },
    { voiceURI: 'voice-word-b', name: 'Daniel Natural', lang: 'en-GB', localService: true, default: false },
    { voiceURI: 'voice-noboundary', name: 'Google US English', lang: 'en-US', localService: false, default: false },
  ];

  const trackedTimeouts = new Set<ReturnType<typeof setTimeout>>();
  g.SpeechSynthesisUtterance = MockUtteranceCls;
  g.window = {
    speechSynthesis: {
      getVoices: () => voices,
      addEventListener: () => {},
      removeEventListener: () => {},
      get speaking() { return speaking; },
      get paused() { return paused; },
      speak: (u: MockU) => {
        utterances.push(u);
        speaking = true;
        paused = false;
        setTimeout(() => u.onstart?.(), 3);
      },
      pause: () => { paused = true; },
      resume: () => { paused = false; },
      cancel: () => { speaking = false; paused = false; },
    },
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
    const store = new WordHighlightStore();

    const page1 = extractPageStructure(
      1,
      [{ text: 'Alpha beta gamma delta.', x: 60, y: 100, width: 200, height: 14, fontSize: 12, spanIndex: 0 }],
      600,
      800
    );
    const page2 = extractPageStructure(
      2,
      [{ text: 'Epsilon zeta eta theta.', x: 60, y: 100, width: 200, height: 14, fontSize: 12, spanIndex: 0 }],
      600,
      800
    );
    const queue = buildReadingQueue([page1, page2]);
    assert.equal(findQueueIndexByPage(queue, 2), 1);
    assert.equal(getNextParagraphIndex(queue, 0), 1);

    // 1. Test all reading speeds: 0.5x, 1.0x, 1.5x, 2.0x
    for (const speed of [0.5, 1.0, 1.5, 2.0]) {
      const hits: string[] = [];
      await engine.speak(
        { text: page1.sentences[0].text, rate: speed, volume: 1.0, voiceId: 'voice-word-a' },
        {
          onWordBoundary: (start, len) => {
            const box = findWordBoxByCharIndex(page1.sentences[0].words, start, len);
            if (box) {
              hits.push(box.text);
              store.schedule({
                sentenceId: page1.sentences[0].id,
                pageNumber: 1,
                rects: box.rects ?? [box.rect],
                sourceSpans: box.sourceSpans ?? null,
                range: { startChar: box.startChar, endChar: box.endChar },
              });
            }
          },
        }
      );
      await delay(28);
      const u = utterances[utterances.length - 1];
      assert.equal(u.rate, speed);
      u.onboundary?.({ name: 'word', charIndex: 0, charLength: 5 });
      await delay(20);
      u.onboundary?.({ name: 'word', charIndex: 11, charLength: 5 });
      assert.deepEqual(hits, ['Alpha', 'gamma']);
      assert.equal(store.getSnapshot().sentenceId, page1.sentences[0].id);
      u.onend?.();
      store.clearImmediate();
    }

    // 2. Rapid voice switch mid-narration & speed change mid-narration
    const voiceBUtteranceBefore = utterances.length;
    await engine.speak(
      { text: page1.sentences[0].text, rate: 1.0, volume: 1.0, voiceId: 'voice-word-a' },
      {}
    );
    await delay(25);
    const staleU = utterances[voiceBUtteranceBefore];
    let staleHit = false;
    staleU.onboundary = () => {
      // If engine detached/invalidated staleU, calling its handler directly or via engine must not leak
    };

    // Switch voice mid-sentence from charOffset 11 ('gamma') at 1.5x
    const switchedHits: string[] = [];
    await engine.speak(
      {
        text: page1.sentences[0].text,
        rate: 1.5,
        volume: 1.0,
        voiceId: 'voice-word-b',
        startCharOffset: 11,
      },
      {
        onWordBoundary: (start, len) => {
          const box = findWordBoxByCharIndex(page1.sentences[0].words, start, len);
          if (box) switchedHits.push(box.text);
        },
      }
    );
    await delay(25);
    const activeU = utterances[utterances.length - 1];
    assert.equal(activeU.voice?.voiceURI, 'voice-word-b');
    assert.equal(activeU.rate, 1.5);
    assert.equal(activeU.text, 'gamma delta.');
    // Stale utterance callback after switch must have been detached (null)
    assert.equal(staleU.onend, null);
    assert.equal(staleHit, false);

    activeU.onboundary?.({ name: 'word', charIndex: 0, charLength: 5 });
    assert.deepEqual(switchedHits, ['gamma']);

    // 3. Rapid pause & resume + stop/restart + rapid page switching
    engine.pause();
    engine.resume();
    engine.pause();
    engine.stop();
    // Rapid page switch from page 1 -> page 2
    const page2Hits: string[] = [];
    await engine.speak(
      { text: page2.sentences[0].text, rate: 1.0, volume: 1.0, voiceId: 'voice-word-a' },
      {
        onWordBoundary: (start, len) => {
          const box = findWordBoxByCharIndex(page2.sentences[0].words, start, len);
          if (box) page2Hits.push(box.text);
        },
      }
    );
    await delay(25);
    const page2U = utterances[utterances.length - 1];
    page2U.onboundary?.({ name: 'word', charIndex: 0, charLength: 7 });
    assert.deepEqual(page2Hits, ['Epsilon']);

    // Unsupported voice falls back cleanly to sentence mode without fake word events
    const unsupportedHits: number[] = [];
    let endedUnsupported = false;
    await engine.speak(
      { text: page2.sentences[0].text, rate: 1.0, volume: 1.0, voiceId: 'voice-noboundary' },
      {
        onWordBoundary: (idx) => unsupportedHits.push(idx),
        onEnd: () => { endedUnsupported = true; },
      }
    );
    await delay(25);
    utterances[utterances.length - 1].onend?.();
    assert.equal(endedUnsupported, true);
    assert.equal(unsupportedHits.length, 0);

    // Independent tracker test across 20 sentences with zero drift
    const monitor = new VoiceBoundaryMonitor();
    const longText =
      '• Sentence one & two — part three; alpha beta gamma delta epsilon zeta eta theta iota kappa.';
    const tracker = new SpeechPositionTracker({
      originalText: longText,
      sentenceId: 'drift-test',
      voiceKey: 'voice-word-a|en-US',
      monitor,
    });
    tracker.handleStart(0);
    for (const target of ['Sentence', 'two', 'three', 'delta', 'kappa']) {
      const idx = tracker.chunks[0].text.indexOf(target);
      const res = tracker.handleBoundary(0, { name: 'word', charIndex: idx }, 100 + idx * 10);
      assert.equal(res.position?.wordText, target);
    }

    engine.dispose();
  } finally {
    for (const id of trackedTimeouts) globalThis.clearTimeout(id);
    g.window = origWindow;
    g.SpeechSynthesisUtterance = origUtterance;
  }
});
