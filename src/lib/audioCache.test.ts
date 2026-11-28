import assert from 'node:assert/strict';
import test from 'node:test';
import { isValidWavBlob } from './storage';
import { PiperVoiceEngine } from './tts/piperVoiceEngine';

class CacheFakeAudio {
  src: string;
  volume = 1;
  playbackRate = 1;
  preservesPitch = true;
  currentTime = 0;
  duration = 1.0;
  paused = true;
  ended = false;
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
    this.onloadedmetadata?.();
    this.onplaying?.();
    this.currentTime = this.duration;
    this.ontimeupdate?.();
    this.ended = true;
    this.onended?.();
  }

  pause(): void {
    this.paused = true;
  }
}

function makeFakeWavBytes(tag = 1): Uint8Array {
  // Valid 44-byte RIFF/WAVE header + 4-byte PCM payload
  const buf = new Uint8Array(48);
  buf.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  buf.set([40, 0, 0, 0], 4);
  buf.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
  buf.set([0x66, 0x6d, 0x74, 0x20], 12); // fmt
  buf.set([16, 0, 0, 0, 1, 0, 1, 0], 16);
  buf.set([0x22, 0x56, 0, 0, 0x44, 0xac, 0, 0, 2, 0, 16, 0], 24);
  buf.set([0x64, 0x61, 0x74, 0x61, 4, 0, 0, 0], 36); // data
  buf[44] = tag;
  buf[45] = 0x10;
  return buf;
}

async function speakOnce(
  engine: PiperVoiceEngine,
  req: {
    text: string;
    voiceId: string;
    rate?: number;
    preprocessing?: { mathExpressions?: boolean };
  }
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    void engine.speak(
      {
        text: req.text,
        voiceId: req.voiceId,
        rate: req.rate ?? 1.0,
        volume: 1.0,
        preprocessing: req.preprocessing,
      },
      {
        onEnd: () => resolve(),
        onError: (msg) => reject(new Error(msg)),
      }
    );
  });
}

test('PiperVoiceEngine cache keys isolate voice ID, model version, and preprocessing settings', async () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = globalThis;
  try {
    let modelVersion = 'v-1111';
    let ttsCalls = 0;
    const deletedUrls: string[] = [];

    const engine = new PiperVoiceEngine({
      baseUrl: 'http://127.0.0.1:8000',
      useIndexedDbCache: false,
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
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
                  model_version: modelVersion,
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/cache') && init?.method === 'DELETE') {
          deletedUrls.push(url);
          return new Response(
            JSON.stringify({ cleared_memory_entries: 1, cleared_disk_entries: 1, freed_bytes: 48 }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.endsWith('/api/tts')) {
          ttsCalls++;
          return new Response(new Blob([makeFakeWavBytes(ttsCalls) as unknown as BlobPart]), {
            status: 200,
            headers: {
              'Content-Type': 'audio/wav',
              'X-Model-Version': modelVersion,
            },
          });
        }
        return new Response('{}', { status: 404 });
      }) as typeof fetch,
      audioFactory: (src) => new CacheFakeAudio(src) as unknown as HTMLAudioElement,
    });

    await engine.fetchVoices();

    // 1. Initial call hits backend; repeat at different playback rate hits cache (0 new fetches)
    await speakOnce(engine, { text: 'Hello cached world.', voiceId: 'en_US-lessac-medium', rate: 1.0 });
    await speakOnce(engine, { text: 'Hello cached world.', voiceId: 'en_US-lessac-medium', rate: 1.5 });
    assert.equal(ttsCalls, 1);
    assert.equal(engine.cacheHits, 1);

    // 2. Different preprocessing setting misses cache cleanly
    await speakOnce(engine, {
      text: 'Hello cached world.',
      voiceId: 'en_US-lessac-medium',
      preprocessing: { mathExpressions: false },
    });
    assert.equal(ttsCalls, 2);

    // 3. Different voice ID misses cache cleanly
    await speakOnce(engine, { text: 'Hello cached world.', voiceId: 'en_US-amy-medium' });
    assert.equal(ttsCalls, 3);

    // 4. Updated model version invalidates cached lessac audio immediately
    modelVersion = 'v-2222';
    await engine.fetchVoices();
    await speakOnce(engine, { text: 'Hello cached world.', voiceId: 'en_US-lessac-medium' });
    assert.equal(ttsCalls, 4);

    // 5. Explicit user clearCache removes memory entries & triggers server DELETE /api/cache
    const cleared = await engine.clearCache({ includeServer: true });
    assert.equal(cleared.memoryCleared, 4);
    assert.equal(deletedUrls.length, 1);
    assert.equal((await engine.getCacheStats()).memoryEntries, 0);
  } finally {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});

test('PiperVoiceEngine detects corrupted cached audio, handles TTL expiry, and coalesces parallel requests', async () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = globalThis;
  try {
    let ttsCalls = 0;
    const engine = new PiperVoiceEngine({
      baseUrl: 'http://127.0.0.1:8000',
      useIndexedDbCache: false,
      cacheTtlMs: 90,
      fetchImpl: (async () => {
        ttsCalls++;
        await new Promise((r) => setTimeout(r, 25));
        return new Response(new Blob([makeFakeWavBytes(ttsCalls) as unknown as BlobPart]), {
          status: 200,
          headers: { 'Content-Type': 'audio/wav', 'X-Model-Version': 'v-1' },
        });
      }) as typeof fetch,
      audioFactory: (src) => new CacheFakeAudio(src) as unknown as HTMLAudioElement,
    });

    // 1. Validate isValidWavBlob rejects corrupted headers and truncated blobs
    assert.equal(await isValidWavBlob(new Blob([new Uint8Array(makeFakeWavBytes())])), true);
    assert.equal(await isValidWavBlob(new Blob(['not a wav audio blob'])), false);
    assert.equal(await isValidWavBlob(new Blob([new Uint8Array(makeFakeWavBytes())]), 999), false);

    // 2. Concurrent identical requests share a single in-flight fetch (coalescing)
    const internal = engine as unknown as {
      fetchOrLoadAudioBlob: (t: string, v: string) => Promise<{ blob: Blob }>;
      memoryCache: Map<string, { blob: Blob; sizeBytes: number; voiceId: string; modelVersion: string; settingsSignature: string; rawText: string }>;
    };
    const batch = await Promise.all([
      internal.fetchOrLoadAudioBlob('Parallel identical sentence.', 'en_US-lessac-medium'),
      internal.fetchOrLoadAudioBlob('Parallel identical sentence.', 'en_US-lessac-medium'),
      internal.fetchOrLoadAudioBlob('Parallel identical sentence.', 'en_US-lessac-medium'),
    ]);
    assert.equal(ttsCalls, 1);
    assert.equal(batch[0].blob.size, batch[1].blob.size);

    // 3. Inject corrupted payload into cached memory entry -> detected and re-fetched automatically
    for (const [k, entry] of internal.memoryCache.entries()) {
      entry.blob = new Blob(['CORRUPT_HEADER_DATA_BYTES']);
      internal.memoryCache.set(k, entry);
    }
    await speakOnce(engine, { text: 'Parallel identical sentence.', voiceId: 'en_US-lessac-medium' });
    assert.equal(engine.cacheCorruptionsDetected, 1);
    assert.equal(ttsCalls, 2);

    // 4. TTL expiry invalidates entry cleanly
    await new Promise((r) => setTimeout(r, 120));
    const purged = await engine.purgeExpiredCache();
    assert.equal(purged, 1);
    await speakOnce(engine, { text: 'Parallel identical sentence.', voiceId: 'en_US-lessac-medium' });
    assert.equal(ttsCalls, 3);
  } finally {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});
