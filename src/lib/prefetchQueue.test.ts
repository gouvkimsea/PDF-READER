import assert from 'node:assert/strict';
import test from 'node:test';
import { PiperVoiceEngine } from './tts/piperVoiceEngine';
import { OrderedPrefetchQueue } from './tts/prefetchQueue';

function makeValidWav(): Uint8Array {
  const buf = new Uint8Array(48);
  buf.set([0x52, 0x49, 0x46, 0x46], 0);
  buf.set([40, 0, 0, 0], 4);
  buf.set([0x57, 0x41, 0x56, 0x45], 8);
  buf.set([0x66, 0x6d, 0x74, 0x20], 12);
  buf.set([16, 0, 0, 0, 1, 0, 1, 0], 16);
  buf.set([0x22, 0x56, 0, 0, 0x44, 0xac, 0, 0, 2, 0, 16, 0], 24);
  buf.set([0x64, 0x61, 0x74, 0x61, 4, 0, 0, 0], 36);
  buf[44] = 1;
  return buf;
}

class PlayingFakeAudio {
  src: string;
  volume = 1;
  playbackRate = 1;
  preservesPitch = true;
  currentTime = 0;
  duration = 1.0;
  paused = false;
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
  }

  pause(): void {
    this.paused = true;
  }
}

test('OrderedPrefetchQueue maintains strict sentence order, bounds lookahead, cancels stale tasks, and recovers from errors', async () => {
  const startedOrder: string[] = [];
  const abortedKeys: string[] = [];
  const cancelledServerDocs: string[] = [];
  let shouldFailKey = 'docA:2';

  const queue = new OrderedPrefetchQueue({
    maxQueued: 3,
    startDelayMs: 5,
    errorCooldownMs: 40,
    onCancelStale: ({ activeDocumentId }) => {
      cancelledServerDocs.push(activeDocumentId);
    },
  });

  // Schedule 200 items simulating a long PDF -> only maxQueued=3 are ever accepted/run
  const longDocCandidates = Array.from({ length: 200 }, (_, i) => ({
    key: `docA:${i + 1}`,
    documentId: 'docA',
    orderIndex: i + 1,
    run: async (signal: AbortSignal) => {
      startedOrder.push(`docA:${i + 1}`);
      if (signal.aborted) {
        abortedKeys.push(`docA:${i + 1}`);
        return;
      }
      if (`docA:${i + 1}` === shouldFailKey) {
        shouldFailKey = '';
        throw new Error('Simulated HTTP 429 busy');
      }
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 15);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(t);
            abortedKeys.push(`docA:${i + 1}`);
            resolve();
          },
          { once: true }
        );
      });
    },
  }));

  queue.scheduleWindow('docA', longDocCandidates);
  assert.ok(queue.getStats().queued <= 3);

  // Wait deterministically until all 3 bounded lookahead tasks settle without fixed timer flakes
  for (let i = 0; i < 60 && (queue.getStats().queued > 0 || queue.getStats().running); i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.deepEqual(startedOrder, ['docA:1', 'docA:2', 'docA:3']);
  assert.equal(queue.getStats().recoveredErrorCount, 1);
  assert.equal(queue.getStats().completedCount, 2);

  // Schedule new slow tasks for docA, then switch immediately to docB -> stale docA tasks cancelled cleanly
  queue.scheduleWindow('docA', [
    {
      key: 'docA:10',
      documentId: 'docA',
      orderIndex: 10,
      run: (signal) =>
        new Promise<void>((resolve) => {
          startedOrder.push('docA:10');
          signal.addEventListener(
            'abort',
            () => {
              abortedKeys.push('docA:10');
              resolve();
            },
            { once: true }
          );
        }),
    },
    {
      key: 'docA:11',
      documentId: 'docA',
      orderIndex: 11,
      run: async () => {
        startedOrder.push('docA:11');
      },
    },
  ]);

  await new Promise((r) => setTimeout(r, 20));
  queue.scheduleWindow('docB', [
    {
      key: 'docB:1',
      documentId: 'docB',
      orderIndex: 1,
      run: async () => {
        startedOrder.push('docB:1');
      },
    },
  ]);

  await new Promise((r) => setTimeout(r, 50));
  assert.ok(abortedKeys.includes('docA:10'));
  assert.ok(!startedOrder.includes('docA:11'));
  assert.ok(startedOrder.includes('docB:1'));
  assert.ok(cancelledServerDocs.includes('docB'));
  assert.ok(queue.getStats().cancelledCount >= 2);
});

test('PiperVoiceEngine schedules ordered background prefetches during playback and cancels on stop/document switch', async () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = globalThis;
  try {
    const requests: Array<{ url: string; text?: string; priority?: string; documentId?: string }> = [];
    const createdAudio: PlayingFakeAudio[] = [];

    const engine = new PiperVoiceEngine({
      baseUrl: 'http://127.0.0.1:8000',
      useIndexedDbCache: false,
      prefetchLookahead: 3,
      prefetchDelayMs: 10,
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        requests.push({
          url,
          text: typeof body.text === 'string' ? body.text : undefined,
          priority: typeof body.priority === 'string' ? body.priority : undefined,
          documentId: typeof body.document_id === 'string' ? body.document_id : undefined,
        });
        if (url.endsWith('/api/tts/prefetch/cancel')) {
          return new Response(JSON.stringify({ cancelled_count: 1 }), { status: 200 });
        }
        return new Response(new Blob([makeValidWav() as unknown as BlobPart]), {
          status: 200,
          headers: { 'Content-Type': 'audio/wav', 'X-Model-Version': 'v-1' },
        });
      }) as typeof fetch,
      audioFactory: (src) => {
        const audio = new PlayingFakeAudio(src);
        createdAudio.push(audio);
        return audio as unknown as HTMLAudioElement;
      },
    });

    await engine.speak(
      {
        text: 'Sentence one active.',
        voiceId: 'en_US-lessac-medium',
        rate: 1.0,
        volume: 1.0,
        documentId: 'long-pdf-doc',
        prefetchNextItems: [
          { text: 'Sentence two upcoming.', sequenceIndex: 1 },
          { text: 'Sentence three upcoming.', sequenceIndex: 2 },
          { text: 'Sentence four upcoming.', sequenceIndex: 3 },
          { text: 'Sentence five beyond bound.', sequenceIndex: 4 },
        ],
      },
      {}
    );

    // Wait briefly so ordered sequential lookahead generates sentences 2, 3, 4 (maxQueued=3 stops before sentence 5)
    await new Promise((r) => setTimeout(r, 120));

    const ttsReqs = requests.filter((r) => r.url.endsWith('/api/tts'));
    assert.deepEqual(
      ttsReqs.map((r) => ({ text: r.text, priority: r.priority, doc: r.documentId })),
      [
        { text: 'Sentence one active.', priority: 'high', doc: 'long-pdf-doc' },
        { text: 'Sentence two upcoming.', priority: 'normal', doc: 'long-pdf-doc' },
        { text: 'Sentence three upcoming.', priority: 'normal', doc: 'long-pdf-doc' },
        { text: 'Sentence four upcoming.', priority: 'normal', doc: 'long-pdf-doc' },
      ]
    );
    assert.equal(engine.getPrefetchStats().completedCount, 3);

    // Calling stop() cancels cleanly
    engine.stop();
    assert.equal(engine.getPrefetchStats().queued, 0);
  } finally {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});
