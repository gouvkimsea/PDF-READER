import assert from 'node:assert/strict';
import test from 'node:test';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { createSampleDocuments } from './samplePdfGenerator';
import {
  buildReadingQueue,
  createCheckpointFromEntry,
  findQueueIndexByPage,
} from './readingQueue';
import { DEFAULT_PREFERENCES, loadPreferences } from './storage';
import {
  buildSpansFromPdfTextContent,
  extractPageStructure,
  locateSentenceRange,
} from './textExtraction';
import { PiperVoiceEngine } from './tts/piperVoiceEngine';
import { TTSProviderManager } from './tts/providerManager';
import type { SyncGranularity } from './tts/types';

class FakeHtmlAudio {
  src: string;
  volume = 1;
  playbackRate = 1;
  preservesPitch?: boolean;
  mozPreservesPitch?: boolean;
  webkitPreservesPitch?: boolean;
  paused = true;
  ended = false;
  currentTime = 0;
  duration = 2.4;
  playCalls = 0;
  pauseCalls = 0;
  onplaying: (() => void) | null = null;
  ontimeupdate: (() => void) | null = null;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(src: string) {
    this.src = src;
  }

  async play(): Promise<void> {
    this.playCalls++;
    this.paused = false;
  }

  pause(): void {
    this.pauseCalls++;
    this.paused = true;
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
    this.currentTime = this.duration;
    this.onended?.();
  }
}

function makeFakePiperFetch(callLog: Array<{ url: string; body?: unknown }>) {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
    callLog.push({ url, body: parsedBody });

    if (url.endsWith('/api/health')) {
      return new Response(
        JSON.stringify({
          status: 'ok',
          offline: true,
          provider: 'CPUExecutionProvider',
          default_voice: 'en_US-lessac-medium',
          model_ready: true,
          voices_available: 1,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.endsWith('/api/voices')) {
      return new Response(
        JSON.stringify({
          default_voice: 'en_US-lessac-medium',
          count: 1,
          voices: [
            {
              id: 'en_US-lessac-medium',
              sample_rate: 22050,
              language: 'en_US',
              quality: 'medium',
              num_speakers: 1,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.endsWith('/api/tts')) {
      return new Response(new Uint8Array([82, 73, 70, 70, 36, 0, 0, 0]), {
        status: 200,
        headers: { 'Content-Type': 'audio/wav' },
      });
    }

    return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
  }) as typeof fetch;
}

test('PiperVoiceEngine probes health/voices offline and gracefully reports unavailable when stopped', async () => {
  const calls: Array<{ url: string; body?: unknown }> = [];
  const engine = new PiperVoiceEngine({
    baseUrl: 'http://127.0.0.1:8000',
    fetchImpl: makeFakePiperFetch(calls),
    useIndexedDbCache: false,
  });

  const health = await engine.checkHealth();
  assert.equal(health.available, true);
  assert.equal(health.defaultVoice, 'en_US-lessac-medium');

  const voices = await engine.fetchVoices();
  assert.equal(voices.voices.length, 1);
  assert.equal(voices.voices[0].id, 'en_US-lessac-medium');

  const downEngine = new PiperVoiceEngine({
    baseUrl: 'http://127.0.0.1:59999',
    fetchImpl: (async () => {
      throw new TypeError('Connection refused');
    }) as typeof fetch,
    useIndexedDbCache: false,
  });
  const downHealth = await downEngine.checkHealth();
  assert.equal(downHealth.available, false);
});

test('PiperVoiceEngine synchronizes start/end to real audio events without estimated duration timers', async () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = globalThis;
  const originalAudio = (globalThis as { Audio?: unknown }).Audio;
  (globalThis as { Audio?: unknown }).Audio = FakeHtmlAudio;

  try {
    const calls: Array<{ url: string; body?: unknown }> = [];
    const createdAudio: FakeHtmlAudio[] = [];
    const engine = new PiperVoiceEngine({
      baseUrl: 'http://127.0.0.1:8000',
      fetchImpl: makeFakePiperFetch(calls),
      audioFactory: (src) => {
        const fake = new FakeHtmlAudio(src);
        createdAudio.push(fake);
        return fake as unknown as HTMLAudioElement;
      },
      useIndexedDbCache: false,
    });

    const events: string[] = [];
    const modes: SyncGranularity[] = [];
    let wordBoundaries = 0;

    await engine.speak(
      {
        text: 'First PDF sentence. Second clause continues smoothly.',
        rate: 1.25,
        volume: 0.9,
        voiceId: 'en_US-lessac-medium',
        prefetchNextTexts: ['Next sentence prefetched locally.'],
      },
      {
        onStart: () => events.push('start'),
        onBoundaryModeChange: (m) => modes.push(m),
        onWordBoundary: () => {
          wordBoundaries++;
        },
        onEnd: () => events.push('end'),
      }
    );

    // Before hardware onplaying fires, neither start nor end has fired (never premature!)
    assert.equal(events.length, 0);
    assert.equal(createdAudio.length, 1);
    const audio = createdAudio[0];
    assert.equal(audio.playbackRate, 1.25);

    // Hardware starts playing -> sentence-level mode active, zero fake word boundaries
    audio.triggerPlaying();
    assert.deepEqual(events, ['start']);
    assert.deepEqual(modes, ['sentence']);
    assert.equal(wordBoundaries, 0);

    // Changing speed updates playbackRate live
    engine.setRate(1.5);
    assert.equal(audio.playbackRate, 1.5);

    // Waiting time without audio.onended never finishes prematurely
    audio.triggerTimeUpdate(1.8);
    assert.deepEqual(events, ['start']);

    // Hardware audio ends -> advances sentence cleanly
    audio.triggerEnded();
    assert.deepEqual(events, ['start', 'end']);

    // Prefetch cached the upcoming sentence; speaking it now avoids duplicate /api/tts POST
    const ttsCountBeforeCached = calls.filter((c) => c.url.endsWith('/api/tts')).length;
    await engine.speak(
      {
        text: 'Next sentence prefetched locally.',
        rate: 1.5,
        volume: 0.9,
        voiceId: 'en_US-lessac-medium',
      },
      { onEnd: () => events.push('end2') }
    );
    const ttsCountAfterCached = calls.filter((c) => c.url.endsWith('/api/tts')).length;
    assert.equal(ttsCountAfterCached, ttsCountBeforeCached);
    createdAudio[1].triggerPlaying();
    createdAudio[1].triggerEnded();
    assert.equal(events.includes('end2'), true);
  } finally {
    (globalThis as { window?: unknown }).window = originalWindow;
    (globalThis as { Audio?: unknown }).Audio = originalAudio;
  }
});

test('PiperVoiceEngine pause/resume preserves sentence completion and page extraction maps coordinates', async () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = globalThis;
  const originalAudio = (globalThis as { Audio?: unknown }).Audio;
  (globalThis as { Audio?: unknown }).Audio = FakeHtmlAudio;

  try {
    const page1 = extractPageStructure(
      1,
      [
        {
          text: 'First page sentence reads cleanly.',
          x: 72,
          y: 100,
          width: 240,
          height: 14,
          fontSize: 12,
        },
      ],
      612,
      792
    );
    const page2 = extractPageStructure(
      2,
      [
        {
          text: 'Second page sentence continues narration.',
          x: 72,
          y: 100,
          width: 270,
          height: 14,
          fontSize: 12,
        },
      ],
      612,
      792
    );

    const queue = buildReadingQueue([page1, page2], []);
    assert.equal(queue.length, 2);
    assert.equal(findQueueIndexByPage(queue, 2), 1);

    const s2 = page2.sentences[0];
    const located = locateSentenceRange(s2, 0, s2.text.length);
    assert.ok(located.rects.length > 0);
    const checkpoint = createCheckpointFromEntry(queue[1], 123456);
    assert.equal(checkpoint.pageNumber, 2);
    assert.equal(checkpoint.sentenceId, s2.id);

    const createdAudio: FakeHtmlAudio[] = [];
    const engine = new PiperVoiceEngine({
      baseUrl: 'http://127.0.0.1:8000',
      fetchImpl: makeFakePiperFetch([]),
      audioFactory: (src) => {
        const fake = new FakeHtmlAudio(src);
        createdAudio.push(fake);
        return fake as unknown as HTMLAudioElement;
      },
      useIndexedDbCache: false,
    });

    let ended = false;
    await engine.speak(
      {
        text: queue[0].text,
        rate: 1.0,
        volume: 1.0,
        voiceId: 'en_US-lessac-medium',
      },
      { onEnd: () => { ended = true; } }
    );
    createdAudio[0].triggerPlaying();
    engine.pause();
    // If audio ends while paused, engine waits until resume() before advancing to next sentence
    createdAudio[0].triggerEnded();
    assert.equal(ended, false);
    engine.resume();
    assert.equal(ended, true);
  } finally {
    (globalThis as { window?: unknown }).window = originalWindow;
    (globalThis as { Audio?: unknown }).Audio = originalAudio;
  }
});

test('TTSProviderManager defaults to Piper, refuses silent fallback, and gates external providers', () => {
  assert.equal(DEFAULT_PREFERENCES.ttsProvider, 'piper');
  assert.equal(DEFAULT_PREFERENCES.allowExternalTtsProviders, false);
  assert.equal(loadPreferences().ttsProvider, 'piper');

  const piper = new PiperVoiceEngine({
    baseUrl: 'http://127.0.0.1:8000',
    useIndexedDbCache: false,
  });
  const manager = new TTSProviderManager({
    piperEngine: piper,
    externalProviders: [
      {
        id: 'gemini',
        label: 'External Cloud',
        kind: 'external-cloud',
        provider: piper,
      },
    ],
  });

  assert.equal(manager.defaultProviderId, 'piper');
  assert.deepEqual(
    manager.listProviders(false).map((p) => p.id),
    ['piper', 'browser']
  );

  // Offline / unavailable Piper refuses silent fallback to browser or cloud!
  const unavailableRes = manager.resolve('piper', {
    piperAvailable: false,
    externalAvailable: true,
    isOnline: true,
    allowExternalProviders: true,
  });
  assert.equal(unavailableRes.ok, false);
  if (!unavailableRes.ok) {
    assert.equal(unavailableRes.providerId, 'piper');
    assert.match(unavailableRes.error, /Retry/i);
  }

  // External providers are blocked unless explicitly enabled
  const blockedExternal = manager.resolve('gemini', {
    piperAvailable: true,
    externalAvailable: true,
    isOnline: true,
    allowExternalProviders: false,
  });
  assert.equal(blockedExternal.ok, false);

  // When Piper is healthy offline, Piper resolves cleanly even when internet is disconnected
  const offlinePiper = manager.resolve('piper', {
    piperAvailable: true,
    externalAvailable: false,
    isOnline: false,
    allowExternalProviders: false,
  });
  assert.equal(offlinePiper.ok, true);
  if (offlinePiper.ok) {
    assert.equal(offlinePiper.providerId, 'piper');
    assert.equal(offlinePiper.kind, 'local-primary');
  }
});

test('Offline E2E: PDF.js sentence extraction plays real WAV from local Piper with external internet blocked', async (t) => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = globalThis;
  const originalAudio = (globalThis as { Audio?: unknown }).Audio;
  (globalThis as { Audio?: unknown }).Audio = FakeHtmlAudio;

  // Reject any external URL — allow ONLY loopback 127.0.0.1:8000
  const offlineGuardFetch: typeof fetch = (input, init) => {
    const url = String(input);
    if (!url.startsWith('http://127.0.0.1:8000/')) {
      throw new Error(`Blocked external network request while offline: ${url}`);
    }
    return fetch(input, init);
  };

  try {
    const createdAudio: FakeHtmlAudio[] = [];
    const piper = new PiperVoiceEngine({
      baseUrl: 'http://127.0.0.1:8000',
      fetchImpl: offlineGuardFetch,
      audioFactory: (src) => {
        const fake = new FakeHtmlAudio(src);
        createdAudio.push(fake);
        return fake as unknown as HTMLAudioElement;
      },
      useIndexedDbCache: false,
    });

    const health = await piper.checkHealth(1500);
    if (!health.available) {
      t.skip('Local Piper server on 127.0.0.1:8000 is not running in this environment.');
      return;
    }

    const docs = createSampleDocuments();
    const textDoc = docs.find((d) => d.hasTextLayer);
    assert.ok(textDoc);

    const pdf = await pdfjsLib.getDocument({
      data: new Uint8Array(textDoc.bytes),
      useSystemFonts: true,
      verbosity: 0,
    }).promise;

    try {
      const page = await pdf.getPage(1);
      const vp = page.getViewport({ scale: 1 });
      const tc = await page.getTextContent();
      const spans = buildSpansFromPdfTextContent(
        tc.items as Parameters<typeof buildSpansFromPdfTextContent>[0],
        tc.styles as Parameters<typeof buildSpansFromPdfTextContent>[1],
        vp.transform,
        vp.scale,
        pdfjsLib.Util.transform
      );
      const model = extractPageStructure(1, spans, vp.width, vp.height);
      const queue = buildReadingQueue([model], []);
      assert.ok(queue.length >= 2);

      const manager = new TTSProviderManager({ piperEngine: piper });
      const resolved = manager.resolve(DEFAULT_PREFERENCES.ttsProvider, {
        piperAvailable: health.available,
        externalAvailable: false,
        isOnline: false,
        allowExternalProviders: false,
      });
      assert.equal(resolved.ok, true);
      if (!resolved.ok) return;
      assert.equal(resolved.providerId, 'piper');

      let started = false;
      let ended = false;
      await resolved.provider.speak(
        {
          text: queue[0].text,
          rate: 1.0,
          volume: 1.0,
          voiceId: DEFAULT_PREFERENCES.selectedPiperVoice,
          prefetchNextTexts: [queue[1].text],
        },
        {
          onStart: () => { started = true; },
          onEnd: () => { ended = true; },
        }
      );

      assert.equal(createdAudio.length, 1);
      createdAudio[0].triggerPlaying();
      assert.equal(started, true);
      assert.equal(ended, false);
      createdAudio[0].triggerEnded();
      assert.equal(ended, true);
    } finally {
      await pdf.cleanup();
    }
  } finally {
    (globalThis as { window?: unknown }).window = originalWindow;
    (globalThis as { Audio?: unknown }).Audio = originalAudio;
  }
});

function buildTinyMonoWavBase64(sampleCount: number, sampleRate = 22050): string {
  const bytes = new Uint8Array(44 + sampleCount * 2);
  const view = new DataView(bytes.buffer);
  const write = (offset: number, txt: string) => {
    for (let i = 0; i < txt.length; i++) view.setUint8(offset + i, txt.charCodeAt(i));
  };
  write(0, 'RIFF');
  view.setUint32(4, 36 + sampleCount * 2, true);
  write(8, 'WAVE');
  write(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, 'data');
  view.setUint32(40, sampleCount * 2, true);
  for (let i = 0; i < sampleCount; i++) {
    view.setInt16(44 + i * 2, i % 2 === 0 ? 4000 : -4000, true);
  }
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

test('PiperVoiceEngine synthesizeClipStream decodes NDJSON WAV chunks, merges audio, and caches', async () => {
  const wavB64 = buildTinyMonoWavBase64(2205, 22050);
  let streamRequests = 0;
  const mockFetch = (async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    if (url.endsWith('/api/tts/stream')) {
      streamRequests++;
      const lines = [
        JSON.stringify({
          chunk_index: 0,
          total_chunks: 2,
          text: 'Hello stream.',
          audio_base64: wavB64,
          sample_rate: 22050,
          audio_duration_sec: 0.1,
          model_version: 'v-stream-1',
          cache_hit: false,
          word_timestamps: [
            { char_start: 0, char_end: 5, start_ms: 0, end_ms: 45 },
            { char_start: 6, char_end: 12, start_ms: 50, end_ms: 95 },
          ],
        }),
        JSON.stringify({
          chunk_index: 1,
          total_chunks: 2,
          text: 'Second part.',
          audio_base64: wavB64,
          sample_rate: 22050,
          audio_duration_sec: 0.1,
          model_version: 'v-stream-1',
          cache_hit: false,
          word_timestamps: [
            { char_start: 0, char_end: 6, start_ms: 0, end_ms: 50 },
            { char_start: 7, char_end: 11, start_ms: 55, end_ms: 95 },
          ],
        }),
      ].join('\n') + '\n';
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const enc = new TextEncoder();
          controller.enqueue(enc.encode(lines.slice(0, 80)));
          controller.enqueue(enc.encode(lines.slice(80)));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'application/x-ndjson', 'X-Model-Version': 'v-stream-1' },
      });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  const piper = new PiperVoiceEngine({
    baseUrl: 'http://127.0.0.1:8000',
    fetchImpl: mockFetch,
    useIndexedDbCache: false,
  });

  const receivedChunks: number[] = [];
  const res = await piper.synthesizeClipStream({
    text: 'Hello stream. Second part.',
    voiceId: 'en_US-lessac-high',
    onChunk: (chunk) => {
      receivedChunks.push(chunk.chunkIndex);
    },
  });

  assert.deepEqual(receivedChunks, [0, 1]);
  assert.equal(res.cached, false);
  assert.equal(res.blob.size, 44 + 2205 * 2 * 2);
  assert.equal(res.wordTimestamps.length, 4);
  assert.equal(res.wordTimestamps[2].startMs, 100);
  assert.equal(streamRequests, 1);

  // Second call hits in-memory cache cleanly without hitting /api/tts/stream again
  const cachedRes = await piper.synthesizeClipStream({
    text: 'Hello stream. Second part.',
    voiceId: 'en_US-lessac-high',
  });
  assert.equal(cachedRes.cached, true);
  assert.equal(streamRequests, 1);
});

test('synthesizeClipStream falls back to /api/tts on 404 and mergePcm16WavBlobs resamples cleanly', async () => {
  const { decodeBase64WavToBlob, mergePcm16WavBlobs, parsePcm16MonoWav } = await import(
    './tts/wavMerge'
  );
  const wav16k = decodeBase64WavToBlob(buildTinyMonoWavBase64(1600, 16000));
  const wav22k = decodeBase64WavToBlob(buildTinyMonoWavBase64(2205, 22050));
  const merged = await mergePcm16WavBlobs([wav16k, wav22k]);
  const parsed = parsePcm16MonoWav(await merged.arrayBuffer());
  assert.ok(parsed);
  assert.equal(parsed.sampleRate, 16000);
  // 1600 frames + resampled 0.1s * 16000 = 3200 mono PCM16 frames
  assert.equal(parsed.monoPcm16.length, 3200);
  await assert.rejects(() => mergePcm16WavBlobs([]));

  const fallbackWav = new Uint8Array(await wav22k.arrayBuffer());
  let hitTtsFallback = 0;
  const fallbackFetch = (async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    if (url.endsWith('/api/tts/stream')) {
      return new Response(JSON.stringify({ detail: 'Not Found' }), { status: 404 });
    }
    if (url.endsWith('/api/tts')) {
      hitTtsFallback++;
      return new Response(fallbackWav, {
        status: 200,
        headers: { 'Content-Type': 'audio/wav', 'X-Audio-Duration-Sec': '0.100' },
      });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  const piper = new PiperVoiceEngine({
    baseUrl: 'http://127.0.0.1:8000',
    fetchImpl: fallbackFetch,
    useIndexedDbCache: false,
  });
  let chunkCount = 0;
  const fallbackRes = await piper.synthesizeClipStream({
    text: 'Fallback phrase.',
    voiceId: 'en_US-lessac-medium',
    onChunk: () => {
      chunkCount++;
    },
  });
  assert.equal(hitTtsFallback, 1);
  assert.equal(chunkCount, 1);
  assert.equal(fallbackRes.blob.size, fallbackWav.byteLength);
});

