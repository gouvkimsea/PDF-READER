import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decodeWordTimestampsHeader,
  PiperVoiceEngine,
  resolvePiperWordIndexAtTime,
} from './tts/piperVoiceEngine';

function createValidTestWav(): Blob {
  const wav = new Uint8Array(64);
  wav.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  wav.set([0x24, 0x00, 0x00, 0x00], 4);
  wav.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
  return new Blob([wav], { type: 'audio/wav' });
}

class FakeAudioElement {
  src: string;
  playbackRate = 1;
  volume = 1;
  preservesPitch = true;
  mozPreservesPitch = true;
  webkitPreservesPitch = true;
  paused = true;
  ended = false;
  currentTime = 0;
  duration = 2.4;
  onloadedmetadata: (() => void) | null = null;
  onplaying: (() => void) | null = null;
  ontimeupdate: (() => void) | null = null;
  onseeked: (() => void) | null = null;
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

test('decodes compact verified timestamp header and resolves word intervals without uniform division', () => {
  const raw: Array<[number, number, number, number]> = [
    [0, 3, 20, 110],
    [4, 15, 130, 740],
    [16, 20, 910, 1180], // 170ms comma pause after previous word
  ];
  const encoded = Buffer.from(JSON.stringify(raw), 'utf8').toString('base64');
  const decoded = decodeWordTimestampsHeader(encoded);
  assert.ok(decoded && decoded.length === 3);

  assert.equal(resolvePiperWordIndexAtTime(decoded, 10), -1);
  assert.equal(resolvePiperWordIndexAtTime(decoded, 45), 0);
  assert.equal(resolvePiperWordIndexAtTime(decoded, 120), 0); // short 20ms gap held cleanly
  assert.equal(resolvePiperWordIndexAtTime(decoded, 420), 1);
  assert.equal(resolvePiperWordIndexAtTime(decoded, 870), -1); // long 170ms pause releases
  assert.equal(resolvePiperWordIndexAtTime(decoded, 950), 2);
});

test('maps verified backend timestamps through SpeechPreprocessor onto original PDF sentence offsets across seek, pause/resume, and speed changes', async () => {
  const originalSentence = 'Dr. Smith paid $5.00 yesterday.';
  // SpeechPreprocessor produces: "Doctor Smith paid 5 dollars yesterday."
  const backendTimings: Array<[number, number, number, number]> = [
    [0, 6, 40, 290],
    [7, 12, 310, 560],
    [13, 17, 580, 760],
    [18, 19, 780, 960],
    [20, 27, 980, 1420],
    [28, 38, 1450, 2100],
  ];
  const encodedHeader = Buffer.from(JSON.stringify(backendTimings), 'utf8').toString('base64');

  const audioElements: FakeAudioElement[] = [];
  const engine = new PiperVoiceEngine({
    useIndexedDbCache: false,
    fetchImpl: (async () =>
      new Response(createValidTestWav(), {
        status: 200,
        headers: {
          'content-type': 'audio/wav',
          'x-alignment-mode': 'piper-phoneme-duration',
          'x-word-timestamps': encodedHeader,
        },
      })) as typeof fetch,
    audioFactory: (src) => {
      const el = new FakeAudioElement(src);
      audioElements.push(el);
      return el as unknown as HTMLAudioElement;
    },
  });

  const modes: string[] = [];
  const boundaries: Array<{ start: number; len: number; slice: string }> = [];
  let alignedWordsCount = 0;

  await engine.speak(
    {
      text: originalSentence,
      rate: 1.5,
      volume: 0.9,
      voiceId: 'en_US-lessac-medium',
    },
    {
      onBoundaryModeChange: (m) => modes.push(m),
      onAlignmentReady: (words) => {
        alignedWordsCount = words.length;
      },
      onWordBoundary: (start, len = 1) => {
        boundaries.push({
          start,
          len,
          slice: originalSentence.slice(start, start + len),
        });
      },
    }
  );

  assert.deepEqual(modes, ['word']);
  assert.ok(alignedWordsCount >= 4);

  const audio = audioElements[0];
  assert.equal(audio.playbackRate, 1.5);

  audio.currentTime = 0.1;
  audio.ontimeupdate?.();
  assert.equal(boundaries.at(-1)?.slice, 'Dr.');

  engine.setRate(1.75);
  assert.equal(audio.playbackRate, 1.75);
  audio.currentTime = 1.1;
  audio.ontimeupdate?.();
  assert.equal(boundaries.at(-1)?.slice, '$5.00');

  engine.seekAudio(380);
  assert.equal(boundaries.at(-1)?.slice, 'Smith');

  audio.pause();
  engine.pause();
  engine.resume();
  assert.equal(boundaries.at(-1)?.slice, 'Smith');

  let fetchCount = 0;
  const cachedEngine = new PiperVoiceEngine({
    useIndexedDbCache: false,
    fetchImpl: (async () => {
      fetchCount++;
      return new Response(createValidTestWav(), {
        status: 200,
        headers: {
          'content-type': 'audio/wav',
          'x-alignment-mode': 'piper-phoneme-duration',
          'x-word-timestamps': Buffer.from(
            JSON.stringify([[0, 5, 25, 310]] as Array<[number, number, number, number]>),
            'utf8'
          ).toString('base64'),
        },
      });
    }) as typeof fetch,
    audioFactory: (src) => new FakeAudioElement(src) as unknown as HTMLAudioElement,
  });

  const repeatModes: string[] = [];
  await cachedEngine.speak(
    { text: 'Hello', rate: 1, volume: 1, voiceId: 'en_US-lessac-medium' },
    { onBoundaryModeChange: (m) => repeatModes.push(m) }
  );
  await cachedEngine.speak(
    { text: 'Hello', rate: 1, volume: 1, voiceId: 'en_US-lessac-medium' },
    { onBoundaryModeChange: (m) => repeatModes.push(m) }
  );
  assert.equal(fetchCount, 1);
  assert.deepEqual(repeatModes, ['word', 'word']);
});
