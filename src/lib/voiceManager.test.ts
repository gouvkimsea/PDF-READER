import assert from 'node:assert/strict';
import test from 'node:test';
import { BrowserSpeechEngine } from './tts/browserSpeechEngine';
import { PiperVoiceEngine } from './tts/piperVoiceEngine';
import { TTSProviderManager } from './tts/providerManager';
import type { SpeakCallbacks, SpeakRequest, TTSProvider } from './tts/types';

function makeNoopCloudProvider(): TTSProvider {
  return {
    id: 'gemini',
    label: 'Cloud',
    isCloudNeural: true,
    isSupported: () => true,
    speak: async (_req: SpeakRequest, cb: SpeakCallbacks) => {
      cb.onEnd?.();
    },
    pause: () => {},
    resume: () => {},
    stop: () => {},
    setVolume: () => {},
    setRate: () => {},
    previewVoice: async () => {},
  };
}

test('PiperVoiceEngine voice management methods support catalog, install, validate, setDefault, and remove cleanly', async () => {
  const requests: Array<{ url: string; method: string; body?: unknown }> = [];
  let voicesState = [
    {
      id: 'en_US-lessac-medium',
      sample_rate: 22050,
      language: 'en_US',
      quality: 'medium',
      num_speakers: 1,
      language_name: 'English',
      accent: 'United States',
      size_bytes: 63_300_000,
      size_mb: 60.4,
      compatible: true,
      compatibility_summary: 'Compatible · Local CPU (ONNX Runtime)',
      is_default: true,
    },
  ];
  let defaultVoice = 'en_US-lessac-medium';

  const engine = new PiperVoiceEngine({
    baseUrl: 'http://127.0.0.1:8000',
    useIndexedDbCache: false,
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ url, method, body });

      if (url.endsWith('/api/voices')) {
        return new Response(
          JSON.stringify({
            default_voice: defaultVoice,
            primary_provider: 'piper',
            count: voicesState.length,
            voices: voicesState,
            unavailable: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/voices/catalog')) {
        return new Response(
          JSON.stringify({
            default_voice: defaultVoice,
            remote_loaded: false,
            remote_error: null,
            voices: [
              {
                id: 'en_US-amy-medium',
                name: 'Amy',
                language_code: 'en_US',
                language_name: 'English',
                accent: 'United States',
                quality: 'medium',
                sample_rate: 22050,
                num_speakers: 1,
                estimated_size_mb: 60.4,
                description: 'Warm American English voice',
                installed: voicesState.some((v) => v.id === 'en_US-amy-medium'),
                is_default: defaultVoice === 'en_US-amy-medium',
                size_bytes: 63_300_000,
                compatible: true,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/api/voices/install') && method === 'POST') {
        const vid = String((body as { voice_id?: string }).voice_id);
        voicesState = [
          ...voicesState,
          {
            id: vid,
            sample_rate: 22050,
            language: 'en_US',
            quality: 'medium',
            num_speakers: 1,
            language_name: 'English',
            accent: 'United States',
            size_bytes: 63_200_000,
            size_mb: 60.3,
            compatible: true,
            compatibility_summary: 'Compatible · Local CPU (ONNX Runtime)',
            is_default: false,
          },
        ];
        return new Response(
          JSON.stringify({
            id: vid,
            valid: true,
            compatible: true,
            onnx_exists: true,
            config_exists: true,
            size_bytes: 63_200_000,
            sample_rate: 22050,
            language_code: 'en_US',
            language_name: 'English',
            accent: 'United States',
            quality: 'medium',
            phoneme_type: 'espeak',
            piper_version: '1.0.0',
            model_version: '1.0.0-abcdef',
            summary: 'Verified · Compatible with Local CPU (ONNX Runtime)',
            warnings: [],
            errors: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/api/voices/default') && method === 'PUT') {
        defaultVoice = String((body as { voice_id?: string }).voice_id);
        voicesState = voicesState.map((v) => ({ ...v, is_default: v.id === defaultVoice }));
        return new Response(
          JSON.stringify({ default_voice: defaultVoice, primary_provider: 'piper' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/validate') && method === 'POST') {
        return new Response(
          JSON.stringify({
            id: 'en_US-amy-medium',
            valid: true,
            compatible: true,
            onnx_exists: true,
            config_exists: true,
            size_bytes: 63_200_000,
            sample_rate: 22050,
            language_code: 'en_US',
            language_name: 'English',
            accent: 'United States',
            quality: 'medium',
            phoneme_type: 'espeak',
            piper_version: '1.0.0',
            model_version: '1.0.0-abcdef',
            summary: 'Verified · Compatible with Local CPU (ONNX Runtime)',
            warnings: [],
            errors: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/api/voices/en_US-lessac-medium') && method === 'DELETE') {
        voicesState = voicesState.filter((v) => v.id !== 'en_US-lessac-medium');
        return new Response(
          JSON.stringify({ removed: 'en_US-lessac-medium', freed_bytes: 63_300_000 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch,
  });

  // Piper stays default provider in TTSProviderManager even offline
  const manager = new TTSProviderManager({
    piperEngine: engine,
    browserEngine: new BrowserSpeechEngine(),
    externalProviders: [
      { id: 'gemini', label: 'Cloud', kind: 'external-cloud', provider: makeNoopCloudProvider() },
    ],
  });
  assert.equal(manager.defaultProviderId, 'piper');
  const resolved = manager.resolve(undefined, {
    piperAvailable: true,
    externalAvailable: false,
    isOnline: false,
    allowExternalProviders: false,
  });
  assert.equal(resolved.ok, true);
  if (resolved.ok) {
    assert.equal(resolved.providerId, 'piper');
  }

  const catalog = await engine.fetchVoiceCatalog(false);
  assert.equal(catalog.voices[0]?.id, 'en_US-amy-medium');
  assert.equal(catalog.voices[0]?.installed, false);

  const installRes = await engine.installVoice('en_US-amy-medium');
  assert.equal(installRes.valid, true);
  assert.equal(installRes.compatible, true);

  const defRes = await engine.setDefaultVoice('en_US-amy-medium');
  assert.equal(defRes.defaultVoice, 'en_US-amy-medium');

  const valRes = await engine.validateVoice('en_US-amy-medium');
  assert.equal(valRes.valid, true);

  const delRes = await engine.removeVoice('en_US-lessac-medium');
  assert.equal(delRes.removed, 'en_US-lessac-medium');
  assert.equal(delRes.freedBytes, 63_300_000);

  const finalVoices = await engine.fetchVoices();
  assert.equal(finalVoices.defaultVoice, 'en_US-amy-medium');
  assert.equal(finalVoices.voices.length, 1);
});
