import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AiSlidingWindowRateLimiter,
  getStaticCacheControlHeader,
  isPlainJsonObject,
  MAX_ASSISTANT_QUESTION_CHARS,
  MAX_ASSISTANT_TITLE_CHARS,
  parseOcrParagraphsResponse,
  sanitizeAssistantInput,
  sanitizeTtsInput,
  validateOcrImageBase64,
} from './serverSecurity';
import { normalizeLoadedPreferences, sanitizeGenerationHistory } from './storage';
import { loadCachedPiperVoices, sanitizePiperApiKey } from './tts/piperVoiceEngine';
import {
  hasPdfMagicHeader,
  MAX_PDF_UPLOAD_BYTES,
  sanitizeDocumentTitle,
  validatePdfFileSelection,
} from './pdfValidation';
import { fnv1aHash32, isValidVoiceModelId } from './formatUtils';

test('AiSlidingWindowRateLimiter enforces limits, returns Retry-After, and bounds buckets', () => {
  const limiter = new AiSlidingWindowRateLimiter(2, 10_000, 3);
  const t0 = 1_000_000;

  assert.deepEqual(limiter.consume('ip-a', t0), {
    allowed: true,
    remaining: 1,
    retryAfterSeconds: 0,
  });
  assert.deepEqual(limiter.consume('ip-a', t0 + 100), {
    allowed: true,
    remaining: 0,
    retryAfterSeconds: 0,
  });

  const blocked = limiter.consume('ip-a', t0 + 200);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.remaining, 0);
  assert.equal(blocked.retryAfterSeconds, 10);

  // Evicts stale/oldest buckets when exceeding maxBuckets
  limiter.consume('ip-b', t0 + 300);
  limiter.consume('ip-c', t0 + 400);
  limiter.consume('ip-d', t0 + 500);
  assert.equal(limiter.bucketCount, 3);

  // Expired window allows requests again
  assert.equal(limiter.consume('ip-a', t0 + 10_500).allowed, true);
});

test('validateOcrImageBase64 rejects malformed strings and accepts padded base64', () => {
  const validPayload = Buffer.from('fake-png-image-payload-for-ocr-testing').toString('base64');
  assert.equal(validateOcrImageBase64(`  ${validPayload}\n`), validPayload);
  assert.equal(validateOcrImageBase64('short'), null);
  assert.equal(validateOcrImageBase64('not-valid-base64!!!'.repeat(4)), null);
  assert.equal(validateOcrImageBase64(validPayload.slice(0, -1)), null);
  assert.equal(validateOcrImageBase64(12345), null);
});

test('sanitizeAssistantInput strips control characters and clamps lengths', () => {
  assert.equal(sanitizeAssistantInput({ question: '   ' }), null);

  const sanitized = sanitizeAssistantInput({
    question: 'q'.repeat(MAX_ASSISTANT_QUESTION_CHARS + 200),
    documentTitle: `Report\x00\x07\nTitle ${'x'.repeat(300)}`,
    contextText: 'abc',
    pageNumber: 3.9,
  });
  assert.ok(sanitized);
  assert.equal(sanitized.question.length, MAX_ASSISTANT_QUESTION_CHARS);
  assert.equal(sanitized.documentTitle.length, MAX_ASSISTANT_TITLE_CHARS);
  assert.equal(/[\u0000-\u001F]/.test(sanitized.documentTitle), false);
  assert.equal(sanitized.pageNumber, 3);
});

test('parseOcrParagraphsResponse safely extracts non-empty strings', () => {
  assert.deepEqual(parseOcrParagraphsResponse('{"paragraphs":["  One  ", "", 42]}'), ['One', '42']);
  assert.deepEqual(parseOcrParagraphsResponse('{"paragraphs":"bad"}'), []);
});

test('normalizeLoadedPreferences and sanitizeGenerationHistory reject malformed storage payloads', () => {
  const fromArray = normalizeLoadedPreferences(['bad', 'array']);
  assert.equal(fromArray.ttsProvider, 'piper');
  assert.equal(fromArray.theme, 'light');

  const clamped = normalizeLoadedPreferences({
    theme: 'invalid',
    speed: 99,
    volume: -2,
    pitch: Number.NaN,
    ttsProvider: 'gemini',
    userChosenProvider: 'false',
    allowExternalTtsProviders: 'false',
    spokenContent: ['not-an-object'],
  });
  assert.equal(clamped.theme, 'light');
  assert.equal(clamped.speed, 3.0);
  assert.equal(clamped.volume, 0.0);
  assert.equal(clamped.pitch, 0.98);
  assert.equal(clamped.userChosenProvider, false);
  assert.equal(clamped.allowExternalTtsProviders, false);
  assert.equal(clamped.ttsProvider, 'piper');
  assert.equal(clamped.spokenContent.includeBody, true);

  const history = sanitizeGenerationHistory([
    null,
    { id: '', createdAt: 10 },
    {
      id: 'entry-1',
      createdAt: 1700000000000,
      source: 'reader',
      provider: 'bogus',
      speed: 9,
      durationSec: 2.5,
      synthMs: 120,
      rtf: 0.2,
      cached: 1,
      alignmentMode: 'piper-phoneme-duration',
      status: 'completed',
    },
  ]);
  assert.equal(history.length, 1);
  assert.equal(history[0].provider, 'piper');
  assert.equal(history[0].speed, 3.0);
  assert.equal(history[0].cached, true);
});

test('sanitizePiperApiKey strips control chars and loadCachedPiperVoices validates entries', () => {
  assert.equal(sanitizePiperApiKey("  my-key\r\nX-Injected: bad\x00 "), 'my-keyX-Injected: bad');

  const g = globalThis as { window?: unknown };
  const prevWindow = g.window;
  try {
    g.window = {
      localStorage: {
        getItem: () => JSON.stringify(['bad', null, { id: '' }, { id: 'en_US-lessac-medium', sample_rate: 22050 }]),
        setItem: () => {},
        removeItem: () => {},
      },
    };
    const voices = loadCachedPiperVoices();
    assert.equal(voices.length, 1);
    assert.equal(voices[0].id, 'en_US-lessac-medium');
  } finally {
    g.window = prevWindow;
  }
});

test('pdfValidation validates PDF metadata, size limits, magic bytes, and titles', () => {
  assert.equal(validatePdfFileSelection({ name: 'paper.pdf', type: 'application/pdf', size: 1024 }), null);
  assert.ok(validatePdfFileSelection({ name: 'notes.txt', type: 'text/plain', size: 1024 }));
  assert.ok(validatePdfFileSelection({ name: 'empty.pdf', type: 'application/pdf', size: 0 }));
  assert.ok(
    validatePdfFileSelection({
      name: 'huge.pdf',
      type: 'application/pdf',
      size: MAX_PDF_UPLOAD_BYTES + 1,
    })
  );

  assert.equal(hasPdfMagicHeader(new TextEncoder().encode('%PDF-1.7\n')), true);
  assert.equal(hasPdfMagicHeader(new TextEncoder().encode('   \r\n%PDF-1.5')), true);
  assert.equal(hasPdfMagicHeader(new TextEncoder().encode('<html>not pdf</html>')), false);

  assert.equal(sanitizeDocumentTitle('  My\x00\nResearch   Paper.PDF '), 'My Research Paper');
  assert.equal(sanitizeDocumentTitle('.pdf'), 'Untitled PDF');
});

test('fnv1aHash32 and isValidVoiceModelId behave deterministically and safely', () => {
  assert.equal(fnv1aHash32('hello').toString(16).padStart(8, '0'), '4f9f2cab');
  assert.equal(isValidVoiceModelId('en_GB-alba-medium'), true);
  assert.equal(isValidVoiceModelId('../bad/voice'), false);
  assert.equal(isValidVoiceModelId('a b'), false);
});

test('isPlainJsonObject and sanitizeTtsInput validate TTS payloads', () => {
  assert.equal(isPlainJsonObject(null), false);
  assert.equal(isPlainJsonObject(['array']), false);
  assert.equal(isPlainJsonObject({ ok: true }), true);

  const validVoices = new Set(['Kore', 'Puck']);
  assert.equal(sanitizeTtsInput(['bad'], validVoices), null);
  assert.equal(sanitizeTtsInput({ text: '   ' }, validVoices), null);

  const tts = sanitizeTtsInput(
    { text: '  Hello world  ', voiceName: 'UnknownVoice', style: 'Warm\x00\nvoice' },
    validVoices
  );
  assert.ok(tts);
  assert.equal(tts.text, 'Hello world');
  assert.equal(tts.voiceName, 'Kore');
  assert.equal(tts.style, 'Warm voice');
});

test('getStaticCacheControlHeader sets immutable cache for assets and no-cache for HTML/SW manifests', () => {
  assert.equal(getStaticCacheControlHeader('D:\\app\\dist\\index.html'), 'no-cache');
  assert.equal(getStaticCacheControlHeader('/var/www/dist/sw.js'), 'no-cache');
  assert.equal(getStaticCacheControlHeader('/var/www/dist/registerSW.js'), 'no-cache');
  assert.equal(getStaticCacheControlHeader('/var/www/dist/manifest.webmanifest'), 'no-cache');
  assert.equal(
    getStaticCacheControlHeader('D:\\app\\dist\\assets\\index-ABC123.js'),
    'public, max-age=31536000, immutable'
  );
  assert.equal(getStaticCacheControlHeader('/var/www/dist/favicon.ico'), null);
});
