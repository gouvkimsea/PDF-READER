import assert from 'node:assert/strict';
import test from 'node:test';
import {
  loadCachedPiperVoices,
  PiperVoiceEngine,
  saveCachedPiperVoices,
} from './tts/piperVoiceEngine';
import { TTSProviderManager } from './tts/providerManager';
import type { SpeakCallbacks, SpeakRequest, TTSProvider } from './tts/types';
import { DEFAULT_PREFERENCES } from './storage';

class FakeOfflineAudio {
  src: string;
  volume = 1;
  playbackRate = 1;
  preservesPitch?: boolean;
  mozPreservesPitch?: boolean;
  webkitPreservesPitch?: boolean;
  paused = true;
  ended = false;
  currentTime = 0;
  duration = 1.6;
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

function createNoopCloudProvider(): TTSProvider & { speakCalls: number } {
  return {
    id: 'gemini',
    label: 'AI Cloud',
    isCloudNeural: true,
    speakCalls: 0,
    isSupported: () => true,
    speak: async (_req: SpeakRequest, _cb: SpeakCallbacks) => {
      throw new Error('External cloud TTS must never be called silently offline.');
    },
    pause: () => {},
    resume: () => {},
    stop: () => {},
    setVolume: () => {},
    setRate: () => {},
    previewVoice: async () => {},
  };
}

test('Offline-first: PiperVoiceEngine detects unavailable models cleanly and works offline with external internet blocked', async () => {
  const externalAttempts: string[] = [];
  const offlineFetch = (async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    const isLoopback = url.startsWith('http://127.0.0.1:') || url.startsWith('http://localhost:');
    if (!isLoopback) {
      externalAttempts.push(url);
      throw new Error('ENETUNREACH: Internet disconnected');
    }
    if (url.endsWith('/api/health')) {
      return new Response(
        JSON.stringify({
          status: 'degraded',
          offline: true,
          provider: 'CPUExecutionProvider',
          default_voice: 'en_US-lessac-medium',
          model_ready: false,
          voices_available: 0,
          disk_audio_cache_enabled: true,
          external_network_allowed: false,
          unavailable_models: [
            {
              id: 'en_US-lessac-medium',
              reason: 'missing_config',
              missing_files: ['en_US-lessac-medium.onnx.json'],
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/api/voices')) {
      return new Response(
        JSON.stringify({
          default_voice: 'en_US-offline-alt',
          count: 1,
          voices: [
            {
              id: 'en_US-offline-alt',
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
    throw new Error(`Unexpected URL: ${url}`);
  }) as typeof fetch;

  const engine = new PiperVoiceEngine({
    baseUrl: 'http://127.0.0.1:8000',
    fetchImpl: offlineFetch,
    useIndexedDbCache: false,
    audioFactory: (src) => new FakeOfflineAudio(src) as unknown as HTMLAudioElement,
  });

  // 1. Degraded missing model is detected without silent cloud fallback
  const health = await engine.checkHealth();
  assert.equal(health.available, false);
  assert.equal(health.externalNetworkAllowed, false);
  assert.equal(health.diskAudioCacheEnabled, true);
  assert.equal(health.unavailableModels?.length, 1);
  assert.equal(health.unavailableModels?.[0].reason, 'missing_config');

  // 2. Local synthesis works with external network blocked
  let ended = false;
  await engine.speak(
    { text: 'Offline synthesis test', rate: 1, volume: 1, voiceId: 'en_US-offline-alt' },
    {
      onEnd: () => {
        ended = true;
      },
      onError: (msg) => {
        assert.fail(`Unexpected error: ${msg}`);
      },
    }
  );
  assert.equal(ended, true);
  assert.equal(externalAttempts.length, 0);
});

test('Offline-first: TTSProviderManager blocks cloud fallback when offline and caches local voices metadata', () => {
  const piper = new PiperVoiceEngine({ useIndexedDbCache: false });
  const cloud = createNoopCloudProvider();

  const manager = new TTSProviderManager({
    piperEngine: piper,
    externalProviders: [{ id: 'gemini', label: 'AI Cloud', kind: 'external-cloud', provider: cloud }],
  });

  // Even when offline and Piper is unavailable, manager refuses silent cloud switch
  const piperRes = manager.resolve(DEFAULT_PREFERENCES.ttsProvider, {
    piperAvailable: false,
    externalAvailable: true,
    isOnline: false,
    allowExternalProviders: false,
  });
  assert.equal(piperRes.ok, false);
  if (!piperRes.ok) {
    assert.match(piperRes.error, /Local Piper/i);
  }

  // Even if user opted into external TTS earlier, disconnected network blocks cloud TTS cleanly
  const cloudOfflineRes = manager.resolve('gemini', {
    piperAvailable: true,
    externalAvailable: true,
    isOnline: false,
    allowExternalProviders: true,
  });
  assert.equal(cloudOfflineRes.ok, false);
  if (!cloudOfflineRes.ok) {
    assert.match(cloudOfflineRes.error, /offline/i);
  }

  // Simulated localStorage voice cache persistence for offline restart
  const backing = new Map<string, string>();
  const prevWin = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    localStorage: {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => {
        backing.set(k, v);
      },
    },
  };
  try {
    saveCachedPiperVoices([
      {
        id: 'en_US-lessac-medium',
        sample_rate: 22050,
        language: 'en_US',
        quality: 'medium',
        num_speakers: 1,
      },
    ]);
    const restored = loadCachedPiperVoices();
    assert.equal(restored.length, 1);
    assert.equal(restored[0].id, 'en_US-lessac-medium');
  } finally {
    (globalThis as { window?: unknown }).window = prevWin;
  }
});
