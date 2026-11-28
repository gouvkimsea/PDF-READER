/**
 * Reusable zero-dependency JavaScript (Node 18+ / Browser ESM) client for the Local Piper TTS Platform.
 */

export class PiperPlatformError extends Error {
  constructor(statusCode, error, detail) {
    super(`[${statusCode}] ${error}: ${detail}`);
    this.name = 'PiperPlatformError';
    this.statusCode = statusCode;
    this.error = error;
    this.detail = detail;
  }
}

export class PiperTTSClient {
  constructor({ baseUrl = 'http://127.0.0.1:8000', apiKey = undefined } = {}) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.apiKey = apiKey;
  }

  _headers(extra = {}) {
    const headers = { Accept: 'application/json', ...extra };
    if (this.apiKey) {
      headers['X-API-Key'] = this.apiKey;
    }
    return headers;
  }

  async _fetchJsonOrThrow(url, init) {
    const response = await fetch(url, init);
    if (!response.ok) {
      let err = `http_${response.status}`;
      let detail = `Server returned HTTP ${response.status}.`;
      try {
        const body = await response.json();
        if (body.error) err = body.error;
        if (body.detail) detail = body.detail;
      } catch {
        // Ignore non-JSON error bodies
      }
      throw new PiperPlatformError(response.status, err, detail);
    }
    return response;
  }

  async health() {
    const resp = await this._fetchJsonOrThrow(`${this.baseUrl}/api/health`, {
      method: 'GET',
      headers: this._headers(),
    });
    return await resp.json();
  }

  async listVoices() {
    const resp = await this._fetchJsonOrThrow(`${this.baseUrl}/api/voices`, {
      method: 'GET',
      headers: this._headers(),
    });
    return await resp.json();
  }

  async synthesize({
    text,
    voice = undefined,
    speed = 1.0,
    autoDetectLanguage = false,
    manualVoiceOverride = false,
  }) {
    const resp = await this._fetchJsonOrThrow(`${this.baseUrl}/api/tts`, {
      method: 'POST',
      headers: this._headers({
        'Content-Type': 'application/json',
        Accept: 'audio/wav, application/json',
      }),
      body: JSON.stringify({
        text,
        voice: voice ?? null,
        speed,
        auto_detect_language: autoDetectLanguage,
        manual_voice_override: manualVoiceOverride,
      }),
    });
    return {
      audioArrayBuffer: await resp.arrayBuffer(),
      voiceId: resp.headers.get('x-voice-id'),
      durationSec: Number(resp.headers.get('x-audio-duration-sec') ?? 0),
      cacheStatus: resp.headers.get('x-cache'),
      detectedLanguage: resp.headers.get('x-detected-language'),
    };
  }

  async synthesizeBatch({ sentences, voice = undefined, speed = 1.0 }) {
    const resp = await this._fetchJsonOrThrow(`${this.baseUrl}/api/tts/batch`, {
      method: 'POST',
      headers: this._headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ sentences, voice: voice ?? null, speed }),
    });
    return await resp.json();
  }

  async downloadClip(clipId, asAttachment = true) {
    const suffix = asAttachment ? '?download=true' : '';
    const resp = await this._fetchJsonOrThrow(`${this.baseUrl}/api/tts/audio/${clipId}${suffix}`, {
      method: 'GET',
      headers: this._headers({ Accept: 'audio/wav' }),
    });
    return await resp.arrayBuffer();
  }

  async submitJob({ text, voice = undefined, speed = 1.0 }) {
    const resp = await this._fetchJsonOrThrow(`${this.baseUrl}/api/tts/jobs`, {
      method: 'POST',
      headers: this._headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ text, voice: voice ?? null, speed }),
    });
    return await resp.json();
  }

  async getJobStatus(jobId) {
    const resp = await this._fetchJsonOrThrow(`${this.baseUrl}/api/tts/jobs/${jobId}`, {
      method: 'GET',
      headers: this._headers(),
    });
    return await resp.json();
  }

  async waitForJob(jobId, pollIntervalMs = 250) {
    while (true) {
      const job = await this.getJobStatus(jobId);
      if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
        return job;
      }
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
  }
}

// Executable Node example when invoked directly (`node examples/javascript_client.mjs`)
if (typeof process !== 'undefined' && process.argv[1]?.endsWith('javascript_client.mjs')) {
  const { writeFileSync, mkdirSync } = await import('node:fs');
  const client = new PiperTTSClient({
    baseUrl: process.env.PIPER_API_URL ?? 'http://127.0.0.1:8000',
    apiKey: process.env.PIPER_API_KEY,
  });

  const health = await client.health();
  console.log('Health:', health.status, '| Auth required:', health.auth_required);

  const voices = await client.listVoices();
  console.log('Voices:', voices.voices.map((v) => v.id));

  const single = await client.synthesize({
    text: 'Hello from the JavaScript Piper TTS platform client!',
    voice: health.default_voice,
    speed: 1.0,
  });
  mkdirSync('output', { recursive: true });
  writeFileSync('output/js_example.wav', Buffer.from(single.audioArrayBuffer));
  console.log(`Saved output/js_example.wav (${single.audioArrayBuffer.byteLength} bytes)`);

  const batch = await client.synthesizeBatch({
    sentences: ['Sentence one in JavaScript.', 'Sentence two in JavaScript.'],
  });
  const clipBuf = await client.downloadClip(batch.items[0].clip_id);
  console.log('Downloaded batch clip 0 bytes:', clipBuf.byteLength);

  const job = await client.submitJob({
    text: 'Asynchronous job synthesis from JavaScript example.',
  });
  const finalJob = await client.waitForJob(job.job_id);
  console.log('Job status:', finalJob.status, '| URL:', finalJob.audio_url);
}
