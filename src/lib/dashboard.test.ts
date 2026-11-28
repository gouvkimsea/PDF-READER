import assert from 'node:assert/strict';
import test from 'node:test';
import { PiperVoiceEngine } from './tts/piperVoiceEngine';
import {
  appendGenerationHistory,
  clearGenerationHistory,
  deleteGenerationHistoryEntry,
  loadGenerationHistory,
} from './storage';

function buildMinimalWavBuffer(sampleRate = 22050, durationSec = 0.5): ArrayBuffer {
  const numSamples = Math.max(1, Math.round(sampleRate * durationSec));
  const dataBytes = numSamples * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) {
      view.setUint8(offset + i, s.charCodeAt(i));
    }
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);
  return buffer;
}

test('PiperVoiceEngine synthesizeClip computes WAV duration, aligns words, and tracks telemetry', async () => {
  const wavBuffer = buildMinimalWavBuffer(22050, 0.8);
  const compactTimestamps = Buffer.from(
    JSON.stringify([
      [0, 5, 40, 290],
      [6, 11, 310, 740],
    ]),
    'utf-8'
  ).toString('base64');

  let fetchCalls = 0;
  const mockFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/api/metrics')) {
      return new Response(
        JSON.stringify({
          cpu_count: 8,
          intra_op_threads: 4,
          process_cpu_percent: 12.5,
          cpu_metric_kind: 'measured',
          process_rss_mb: 184.5,
          system_total_ram_mb: 16384,
          system_ram_used_percent: 58,
          ram_metric_kind: 'measured',
          current_voice: 'en_US-lessac-medium',
          loaded_voices: ['en_US-lessac-medium'],
          model_loading_status: 'ready',
          model_last_error: null,
          active_workers: 1,
          queued_requests: 0,
          active_inferences: 0,
          cached_models_loaded: 1,
          model_cache_hits: 3,
          total_syntheses: 1,
          total_audio_sec: 0.8,
          total_chars_generated: 11,
          avg_synthesis_ms: 42,
          avg_rtf: 0.052,
          last_synthesis_ms: 42,
          last_audio_ms: 800,
          last_rtf: 0.052,
          generation_speed_realtime_x: 19.05,
          generation_speed_chars_per_sec: 261.9,
          speed_metric_kind: 'measured',
          uptime_sec: 45.2,
          audio_cache: {
            enabled: true,
            disk_cache_enabled: true,
            memory_entries: 1,
            memory_bytes: wavBuffer.byteLength,
            disk_entries: 1,
            disk_bytes: wavBuffer.byteLength,
            hits: 0,
            misses: 1,
            corruptions_detected: 0,
            expirations: 0,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    fetchCalls++;
    return new Response(wavBuffer, {
      status: 200,
      headers: {
        'Content-Type': 'audio/wav',
        'X-Audio-Duration-Sec': '0.800',
        'X-Alignment-Mode': 'piper-phoneme-duration',
        'X-Word-Timestamps': compactTimestamps,
      },
    });
  }) as unknown as typeof fetch;

  const engine = new PiperVoiceEngine({
    baseUrl: 'http://127.0.0.1:8000',
    fetchImpl: mockFetch,
    useIndexedDbCache: false,
  });

  const first = await engine.synthesizeClip({
    text: 'Hello world',
    voiceId: 'en_US-lessac-medium',
    speed: 1.0,
  });
  assert.equal(first.cached, false);
  assert.equal(first.alignmentMode, 'piper-phoneme-duration');
  assert.equal(first.wordTimestamps.length, 2);
  assert.equal(first.sampleRate, 22050);
  assert.ok(first.durationSec >= 0.75 && first.durationSec <= 0.85);
  assert.equal(fetchCalls, 1);

  const second = await engine.synthesizeClip({
    text: 'Hello world',
    voiceId: 'en_US-lessac-medium',
    speed: 1.0,
  });
  assert.equal(second.cached, true);
  assert.equal(fetchCalls, 1);

  const telemetry = engine.getTelemetrySnapshot();
  assert.equal(telemetry.totalRequests, 2);
  assert.equal(telemetry.cacheHits, 1);
  assert.equal(telemetry.cacheMisses, 1);
  assert.equal(telemetry.cacheHitRatePercent, 50);
  assert.equal(telemetry.recentSamples.length, 1);

  const backend = await engine.fetchBackendMetrics();
  assert.ok(backend);
  assert.equal(backend.cpu_count, 8);
  assert.equal(backend.process_rss_mb, 184.5);

  engine.resetTelemetry();
  assert.equal(engine.getTelemetrySnapshot().totalRequests, 0);
});

test('generation history persistence supports append, delete, and clear cleanly', () => {
  const store = new Map<string, string>();
  const prevLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  };

  try {
    clearGenerationHistory();
    assert.deepEqual(loadGenerationHistory(), []);

    appendGenerationHistory({
      id: 'h-1',
      createdAt: 1000,
      source: 'tts',
      inputText: 'First sample text',
      spokenText: 'First sample text',
      voiceId: 'en_US-lessac-medium',
      provider: 'piper',
      speed: 1.0,
      durationSec: 1.4,
      synthMs: 85,
      rtf: 0.06,
      cached: false,
      alignmentMode: 'piper-phoneme-duration',
      status: 'completed',
    });
    const listAfterAdd = appendGenerationHistory({
      id: 'h-2',
      createdAt: 2000,
      source: 'reader',
      documentTitle: 'Paper.pdf',
      pageNumber: 3,
      inputText: 'Second sentence',
      spokenText: 'Second sentence',
      voiceId: 'en_US-lessac-medium',
      provider: 'piper',
      speed: 1.25,
      durationSec: 1.1,
      synthMs: 0,
      rtf: 0,
      cached: false,
      alignmentMode: 'piper-phoneme-duration',
      status: 'completed',
    });

    assert.equal(listAfterAdd.length, 2);
    assert.equal(listAfterAdd[0].id, 'h-2');

    const afterDelete = deleteGenerationHistoryEntry('h-1');
    assert.equal(afterDelete.length, 1);
    assert.equal(afterDelete[0].id, 'h-2');

    clearGenerationHistory();
    assert.deepEqual(loadGenerationHistory(), []);
  } finally {
    (globalThis as { localStorage?: unknown }).localStorage = prevLocalStorage;
  }
});

test('PiperVoiceEngine attaches X-API-Key header when configured or updated', async () => {
  const seenHeaders: Array<string | null> = [];
  const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    seenHeaders.push(headers.get('X-API-Key'));
    return new Response(
      JSON.stringify({
        cpu_count: 4,
        intra_op_threads: 2,
        process_cpu_percent: 1.0,
        cpu_metric_kind: 'measured',
        process_rss_mb: 100,
        system_total_ram_mb: 8192,
        system_ram_used_percent: 40,
        ram_metric_kind: 'measured',
        current_voice: 'en_US-lessac-medium',
        loaded_voices: [],
        model_loading_status: 'ready',
        model_last_error: null,
        active_workers: 1,
        queued_requests: 0,
        active_inferences: 0,
        cached_models_loaded: 0,
        model_cache_hits: 0,
        total_syntheses: 0,
        total_audio_sec: 0,
        total_chars_generated: 0,
        avg_synthesis_ms: 0,
        avg_rtf: 0,
        last_synthesis_ms: 0,
        last_audio_ms: 0,
        last_rtf: 0,
        generation_speed_realtime_x: 0,
        generation_speed_chars_per_sec: 0,
        speed_metric_kind: 'measured',
        uptime_sec: 1,
        audio_cache: {
          enabled: true,
          disk_cache_enabled: true,
          memory_entries: 0,
          memory_bytes: 0,
          disk_entries: 0,
          disk_bytes: 0,
          hits: 0,
          misses: 0,
          corruptions_detected: 0,
          expirations: 0,
        },
      }),
      {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }
    );
  }) as unknown as typeof fetch;

  const engine = new PiperVoiceEngine({
    baseUrl: 'http://127.0.0.1:8000',
    apiKey: 'initial-secret-token',
    fetchImpl: mockFetch,
    useIndexedDbCache: false,
  });
  await engine.fetchBackendMetrics();
  engine.setApiKey('rotated-secret-token', false);
  await engine.fetchBackendMetrics();

  assert.deepEqual(seenHeaders, ['initial-secret-token', 'rotated-secret-token']);
});
