import assert from 'node:assert/strict';
import test from 'node:test';
import { SpeechPreprocessor } from './tts/speechPreprocessor';
import { PiperVoiceEngine } from './tts/piperVoiceEngine';

class FakeSpeakAudio {
  src: string;
  volume = 1;
  playbackRate = 1;
  preservesPitch?: boolean;
  mozPreservesPitch?: boolean;
  webkitPreservesPitch?: boolean;
  paused = true;
  ended = false;
  currentTime = 0;
  duration = 1.2;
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
    queueMicrotask(() => {
      this.onplaying?.();
      this.onended?.();
    });
  }

  pause(): void {
    this.paused = true;
  }
}

test('SpeechPreprocessor normalizes all 10 categories context-awarely and preserves original text + highlight offsets', () => {
  const prep = new SpeechPreprocessor();

  // 1. URLs & Emails + Numbers & Currency + Dates & Times
  const orig1 = 'Visit https://api.example.com/v2/users?page=3 or alice@example.com on 2026-11-28 at 9:05 a.m. for $50.';
  const res1 = prep.process(orig1);
  assert.equal(res1.originalText, orig1);
  assert.match(res1.spokenText, /https api dot example dot com, path v2 users/);
  assert.match(res1.spokenText, /alice at example dot com/);
  assert.match(res1.spokenText, /November 28, 2026/);
  assert.match(res1.spokenText, /9 oh 5 AM/);
  assert.match(res1.spokenText, /50 dollars/);

  // Original PDF character range mapping stays accurate after multi-token expansions
  const aliceIdx = res1.spokenText.indexOf('alice');
  const mappedAlice = prep.mapBackToOriginal(res1, aliceIdx, 'alice at example dot com'.length);
  assert.equal(orig1.slice(mappedAlice.start, mappedAlice.end), 'alice@example.com');

  // 2. Context-aware Math vs Hyphenated Prose
  const mathRes = prep.process('Check x^2 + 3 * 4 >= 10 and 10 / 2 = 5.');
  assert.match(mathRes.spokenText, /x squared plus 3 times 4 is greater than or equal to 10/);
  assert.match(mathRes.spokenText, /10 divided by 2 equals 5/);

  const proseRes = prep.process('Offline real-time end-to-end audio stays crisp.');
  assert.match(proseRes.spokenText, /real-time end-to-end/);
  assert.ok(!proseRes.spokenText.includes('minus'));

  // 3. Abbreviations (Saint vs Street, Dr., Fig.)
  const abbrRes = prep.process('Dr. Lee walked from 12 Main St. to St. Jude Hall, Fig. 2.');
  assert.match(abbrRes.spokenText, /Doctor Lee/);
  assert.match(abbrRes.spokenText, /Main Street/);
  assert.match(abbrRes.spokenText, /Saint Jude Hall/);
  assert.match(abbrRes.spokenText, /Figure 2/);

  // 4. Technical terminology & Programming code
  const techRes = prep.process('ONNX v2.1.0 runs at 22.05kHz in 50ms.');
  assert.match(techRes.spokenText, /on ex version 2\.1\.0/);
  assert.match(techRes.spokenText, /22\.05 kilohertz/);
  assert.match(techRes.spokenText, /50 milliseconds/);

  const codeRes = prep.process('const max_queue = 8; if (getUserId(id) === 1)');
  assert.equal(codeRes.detectedKind, 'code');
  assert.match(codeRes.spokenText, /max queue/);
  assert.match(codeRes.spokenText, /get user id/);
  assert.match(codeRes.spokenText, /strictly equals/);

  // 5. Headings, Bullets & Tables
  const headRes = prep.process('2.1 PIPER ENGINE DESIGN', { isHeading: true });
  assert.equal(headRes.detectedKind, 'heading');
  assert.equal(headRes.spokenText, 'Section 2.1, piper engine design');

  const bulletRes = prep.process('• Preserves PDF highlights');
  assert.equal(bulletRes.detectedKind, 'list');
  assert.equal(bulletRes.spokenText, 'Preserves PDF highlights');

  const tableRes = prep.process('| Model | RTF | RAM |', {
    isTableRow: true,
    tableHeaders: ['Model', 'RTF', 'RAM'],
  });
  assert.equal(tableRes.detectedKind, 'table');
  assert.equal(tableRes.spokenText, 'Model: Model; RTF: RTF; RAM: RAM.');
});

test('SpeechPreprocessor is modular/configurable and integrates cleanly with PiperVoiceEngine', async () => {
  const prep = new SpeechPreprocessor({ mathExpressions: false, abbreviations: false });
  const raw = 'Dr. Lee checked x^2 + 1 on 2026-11-28.';
  const out = prep.process(raw);
  assert.equal(out.spokenText, 'Dr. Lee checked x^2 + 1 on November 28, 2026.');

  const sentPayloads: Array<{ text?: string }> = [];
  const engine = new PiperVoiceEngine({
    baseUrl: 'http://127.0.0.1:8000',
    useIndexedDbCache: false,
    fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sentPayloads.push(JSON.parse(String(init?.body ?? '{}')));
      return new Response(new Uint8Array([82, 73, 70, 70]), {
        status: 200,
        headers: { 'Content-Type': 'audio/wav' },
      });
    }) as typeof fetch,
    audioFactory: (src) => new FakeSpeakAudio(src) as unknown as HTMLAudioElement,
  });

  const originalSentence = 'Dr. Smith paid $50 on 2026-11-28.';
  let ended = false;
  await engine.speak(
    { text: originalSentence, rate: 1, volume: 1, voiceId: 'en_US-lessac-medium' },
    {
      onEnd: () => {
        ended = true;
      },
    }
  );
  assert.equal(ended, true);
  assert.equal(sentPayloads.length, 1);
  assert.equal(sentPayloads[0].text, 'Doctor Smith paid 50 dollars on November 28, 2026.');
  // Original caller sentence remains untouched
  assert.equal(originalSentence, 'Dr. Smith paid $50 on 2026-11-28.');
});
