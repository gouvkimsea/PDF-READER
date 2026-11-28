export interface VoiceInfo {
  id: string;
  sample_rate: number;
  language: string;
  quality: string;
  num_speakers: number;
  model_version?: string;
}

export interface AudioCacheStats {
  enabled: boolean;
  disk_cache_enabled: boolean;
  memory_entries: number;
  memory_bytes: number;
  disk_entries: number;
  disk_bytes: number;
  hits: number;
  misses: number;
  corruptions_detected: number;
  expirations: number;
}

export interface VoicesResponse {
  default_voice: string;
  count: number;
  voices: VoiceInfo[];
}

export interface UnavailableModelInfo {
  id: string;
  reason: string;
  missing_files: string[];
}

export interface HealthResponse {
  status: 'ok' | 'degraded';
  offline: boolean;
  provider: string;
  default_voice: string;
  model_ready: boolean;
  voices_available: number;
  cached_models_loaded: number;
  disk_audio_cache_enabled?: boolean;
  external_network_allowed?: boolean;
  unavailable_models?: UnavailableModelInfo[];
}

export interface SynthesizeParams {
  text: string;
  voice?: string;
  speed: number;
}

export interface GeneratedAudio {
  blob: Blob;
  url: string;
  voiceId: string;
  speed: number;
  sampleRate: number;
  durationSec: number;
  sizeBytes: number;
  generationMs: number;
  filename: string;
}

export class PiperApiError extends Error {
  statusCode?: number;

  constructor(message: string, statusCode?: number) {
    super(message);
    this.name = 'PiperApiError';
    this.statusCode = statusCode;
  }
}

export const DEFAULT_API_BASE = (
  import.meta.env.VITE_PIPER_API_URL ?? 'http://127.0.0.1:8000'
).replace(/\/$/, '');

async function parseErrorDetail(response: Response): Promise<string> {
  try {
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('application/json')) {
      const payload = (await response.json()) as { detail?: unknown; error?: unknown };
      if (typeof payload.detail === 'string' && payload.detail.trim()) {
        return payload.detail;
      }
      if (typeof payload.error === 'string' && payload.error.trim()) {
        return payload.error;
      }
    }
    const text = (await response.text()).trim();
    if (text) {
      return text;
    }
  } catch {
    // Ignore parse errors and return status-based fallback below.
  }
  return `Server returned HTTP ${response.status}.`;
}

function wrapNetworkError(err: unknown, baseUrl: string): never {
  if (err instanceof PiperApiError) {
    throw err;
  }
  if (err instanceof DOMException && err.name === 'AbortError') {
    throw err;
  }
  throw new PiperApiError(
    `Cannot connect to local Piper API at ${baseUrl}. Ensure the FastAPI server is running.`
  );
}

export async function fetchHealth(
  baseUrl: string = DEFAULT_API_BASE,
  signal?: AbortSignal
): Promise<HealthResponse> {
  try {
    const response = await fetch(`${baseUrl}/api/health`, {
      method: 'GET',
      signal,
    });
    if (!response.ok) {
      throw new PiperApiError(await parseErrorDetail(response), response.status);
    }
    return (await response.json()) as HealthResponse;
  } catch (err) {
    wrapNetworkError(err, baseUrl);
  }
}

export async function fetchVoices(
  baseUrl: string = DEFAULT_API_BASE,
  signal?: AbortSignal
): Promise<VoicesResponse> {
  try {
    const response = await fetch(`${baseUrl}/api/voices`, {
      method: 'GET',
      signal,
    });
    if (!response.ok) {
      throw new PiperApiError(await parseErrorDetail(response), response.status);
    }
    return (await response.json()) as VoicesResponse;
  } catch (err) {
    wrapNetworkError(err, baseUrl);
  }
}

export async function synthesizeSpeech(
  params: SynthesizeParams,
  baseUrl: string = DEFAULT_API_BASE,
  signal?: AbortSignal
): Promise<GeneratedAudio> {
  const startedAt = performance.now();
  try {
    const response = await fetch(`${baseUrl}/api/tts`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'audio/wav, application/json',
      },
      body: JSON.stringify({
        text: params.text,
        voice: params.voice || null,
        speed: params.speed,
      }),
      signal,
    });

    if (!response.ok) {
      throw new PiperApiError(await parseErrorDetail(response), response.status);
    }

    const blob = await response.blob();
    if (blob.size === 0) {
      throw new PiperApiError('Received empty WAV audio response from local backend.');
    }

    const voiceId = response.headers.get('x-voice-id') ?? params.voice ?? 'default';
    const sampleRate = Number(response.headers.get('x-sample-rate') ?? 22050) || 22050;
    const durationSec = Number(response.headers.get('x-audio-duration-sec') ?? 0) || 0;
    const url = URL.createObjectURL(blob);
    const generationMs = Math.round(performance.now() - startedAt);
    const safeVoice = voiceId.replace(/[^A-Za-z0-9_.-]/g, '_');

    return {
      blob,
      url,
      voiceId,
      speed: params.speed,
      sampleRate,
      durationSec,
      sizeBytes: blob.size,
      generationMs,
      filename: `${safeVoice}.wav`,
    };
  } catch (err) {
    wrapNetworkError(err, baseUrl);
  }
}

export async function clearAudioCache(
  baseUrl: string = DEFAULT_API_BASE,
  expiredOnly = false
): Promise<{
  cleared_memory_entries: number;
  cleared_disk_entries: number;
  freed_bytes: number;
}> {
  try {
    const response = await fetch(
      `${baseUrl}/api/cache?expired_only=${expiredOnly ? 'true' : 'false'}`,
      { method: 'DELETE' }
    );
    if (!response.ok) {
      throw new PiperApiError(await parseErrorDetail(response), response.status);
    }
    return (await response.json()) as {
      cleared_memory_entries: number;
      cleared_disk_entries: number;
      freed_bytes: number;
    };
  } catch (err) {
    wrapNetworkError(err, baseUrl);
  }
}
