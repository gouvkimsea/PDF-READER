import type {
  NarrationStyleId,
  PiperBackendMetrics,
  PiperLatencySample,
  PiperVoiceCatalogItem,
  PiperVoiceOption,
  PiperVoiceValidationResult,
} from '../../types';
import {
  clearAllCachedAudio,
  DEFAULT_AUDIO_CACHE_TTL_MS,
  deleteCachedAudioEntry,
  getAudioCacheStats,
  getCachedAudio,
  isValidWavBlob,
  purgeExpiredCachedAudio,
  putCachedAudio,
} from '../storage';
import { buildDefaultAudioFilename, DEFAULT_AUDIO_FOLDER } from '../audioLibraryUtils';
import {
  OrderedPrefetchQueue,
  type BoundedPrefetchTask,
  type PrefetchQueueStats,
} from './prefetchQueue';
import {
  SpeechPreprocessor,
  type PreprocessedSpeechResult,
  type SpeechPreprocessorConfig,
} from './speechPreprocessor';
import type {
  PrefetchCandidateItem,
  SpeakCallbacks,
  SpeakRequest,
  TTSProvider,
  VerifiedWordAlignment,
} from './types';
import {
  clampAudioVolume,
  computeParagraphFadePlan,
  DEFAULT_PAUSE_FADE_OUT_MS,
  DEFAULT_RESUME_FADE_IN_MS,
  getRemainingWallClockMs,
  VolumeFadeController,
} from './volumeFade';
import { decodeBase64WavToBlob, mergePcm16WavBlobs } from './wavMerge';

export interface PiperStreamChunkEvent {
  chunkIndex: number;
  totalChunks: number;
  text: string;
  blob: Blob;
  sampleRate: number;
  durationSec: number;
  wordTimestamps: PiperWordTimestamp[];
  cacheHit: boolean;
}

/**
 * Verified phoneme-duration word timestamp returned by Piper.
 */
export interface PiperWordTimestamp {
  startMs: number;
  endMs: number;
  charStart: number;
  charEnd: number;
}

export function decodeWordTimestampsHeader(encoded: string | null): PiperWordTimestamp[] | undefined {
  if (!encoded || !encoded.trim()) return undefined;
  try {
    let jsonText: string;
    if (typeof atob === 'function') {
      const bin = atob(encoded.trim());
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) {
        bytes[i] = bin.charCodeAt(i);
      }
      jsonText = new TextDecoder('utf-8').decode(bytes);
    } else if (typeof Buffer !== 'undefined') {
      jsonText = Buffer.from(encoded.trim(), 'base64').toString('utf-8');
    } else {
      return undefined;
    }

    const parsed = JSON.parse(jsonText);
    if (!Array.isArray(parsed) || parsed.length === 0) return undefined;

    const out: PiperWordTimestamp[] = [];
    for (const row of parsed) {
      if (!Array.isArray(row) || row.length < 4) continue;
      const charStart = Number(row[0]);
      const charEnd = Number(row[1]);
      const startMs = Number(row[2]);
      const endMs = Number(row[3]);
      if (
        !Number.isFinite(charStart) ||
        !Number.isFinite(charEnd) ||
        !Number.isFinite(startMs) ||
        !Number.isFinite(endMs) ||
        charEnd <= charStart ||
        endMs < startMs
      ) {
        continue;
      }
      out.push({ charStart, charEnd, startMs, endMs });
    }
    return out.length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

export function resolvePiperWordIndexAtTime(
  timestamps: readonly PiperWordTimestamp[],
  currentMs: number
): number {
  if (timestamps.length === 0 || !Number.isFinite(currentMs) || currentMs < 0) {
    return -1;
  }
  if (currentMs < timestamps[0].startMs) {
    return -1;
  }

  let lo = 0;
  let hi = timestamps.length - 1;
  let candidate = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (timestamps[mid].startMs <= currentMs) {
      candidate = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (candidate === -1) return -1;

  const current = timestamps[candidate];
  if (currentMs < current.endMs) {
    return candidate;
  }
  const next = timestamps[candidate + 1];
  if (next) {
    // Sustain active word cleanly across short inter-word articulation gaps (<120ms),
    // but release highlight cleanly during longer punctuation pauses.
    const gapMs = next.startMs - current.endMs;
    if (gapMs <= 120 || currentMs <= current.endMs + 80) {
      return candidate;
    }
    return -1;
  }
  return currentMs <= current.endMs + 40 ? candidate : -1;
}

async function readWavInfo(blob: Blob): Promise<{ durationSec: number; sampleRate: number }> {
  try {
    if (!blob || blob.size < 44 || typeof blob.slice !== 'function') {
      return { durationSec: 0, sampleRate: 22050 };
    }
    const headerBuf = await blob.slice(0, Math.min(44, blob.size)).arrayBuffer();
    if (headerBuf.byteLength < 36) return { durationSec: 0, sampleRate: 22050 };
    const view = new DataView(headerBuf);
    const sampleRate = view.getUint32(24, true) || 22050;
    const byteRate = view.getUint32(28, true) || sampleRate * 2;
    const dataBytes = Math.max(0, blob.size - 44);
    const durationSec = byteRate > 0 ? dataBytes / byteRate : 0;
    return {
      durationSec: Number.isFinite(durationSec) && durationSec > 0 ? Number(durationSec.toFixed(3)) : 0,
      sampleRate,
    };
  } catch {
    return { durationSec: 0, sampleRate: 22050 };
  }
}

async function readWavDurationSec(blob: Blob): Promise<number> {
  return (await readWavInfo(blob)).durationSec;
}

export interface PiperUnavailableModel {
  id: string;
  reason: string;
  missing_files: string[];
}

export interface TrainingHardwareInfo {
  can_train_locally: boolean;
  can_prepare_dataset: boolean;
  can_export_bundle: boolean;
  hardware_tier: 'gpu_ready' | 'unsupported_cpu_only' | 'insufficient_vram';
  os_name: string;
  cpu_count: number;
  total_ram_gb: number;
  available_ram_gb: number;
  cuda_available: boolean;
  gpu_name: string;
  vram_gb: number;
  torch_installed: boolean;
  piper_train_installed: boolean;
  blocking_reasons: string[];
  recommended_machine: string;
  summary: string;
  approved_dataset_licenses: string[];
  approved_base_model_licenses: string[];
}

export interface TrainingClipDiagnostics {
  clip_id: string;
  filename: string;
  transcript: string;
  valid: boolean;
  sample_rate: number;
  channels: number;
  duration_sec: number;
  peak_amplitude: number;
  rms_level: number;
  clipped_ratio: number;
  estimated_snr_db: number;
  issues: string[];
  warnings: string[];
}

export interface TrainingProjectSummary {
  project_id: string;
  speaker_name: string;
  base_voice_id: string;
  base_model_version: string;
  target_sample_rate: number;
  language_code: string;
  consent_verified: boolean;
  license_verified: boolean;
  total_clips: number;
  valid_clips: number;
  invalid_clips: number;
  total_valid_duration_sec: number;
  missing_audio_transcripts: string[];
  train_count: number;
  val_count: number;
  split_ready: boolean;
  clips: TrainingClipDiagnostics[];
}

export interface TrainingJobInfo {
  job_id: string;
  project_id: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'blocked';
  progress_pct: number;
  current_epoch: number;
  total_epochs: number;
  step: number;
  loss?: number | null;
  output_voice_id?: string | null;
  error?: string | null;
  hardware_blocked?: boolean;
}

export interface PiperHealthStatus {
  available: boolean;
  defaultVoice: string;
  voicesAvailable: number;
  diskAudioCacheEnabled?: boolean;
  externalNetworkAllowed?: boolean;
  unavailableModels?: PiperUnavailableModel[];
}

const CACHED_PIPER_VOICES_KEY = 'smartpdf_cached_piper_voices_v1';
const PIPER_API_KEY_STORAGE_KEY = 'smartpdf_piper_api_key_v1';

/**
 * Strips HTTP-header-unsafe control characters and trims surrounding whitespace.
 */
export function sanitizePiperApiKey(rawKey: string): string {
  return rawKey.replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 512);
}

export function loadPiperApiKey(): string {
  const envVal =
    (typeof import.meta !== 'undefined' &&
      (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_PIPER_API_KEY) ||
    '';
  const cleanEnv = envVal ? sanitizePiperApiKey(envVal) : '';
  if (cleanEnv) return cleanEnv;
  if (typeof window === 'undefined' || !window.localStorage) return '';
  try {
    return sanitizePiperApiKey(window.localStorage.getItem(PIPER_API_KEY_STORAGE_KEY) || '');
  } catch {
    return '';
  }
}

export function savePiperApiKey(apiKey: string): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    const clean = sanitizePiperApiKey(apiKey);
    if (clean) {
      window.localStorage.setItem(PIPER_API_KEY_STORAGE_KEY, clean);
    } else {
      window.localStorage.removeItem(PIPER_API_KEY_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors
  }
}

export function loadCachedPiperVoices(): PiperVoiceOption[] {
  if (typeof window === 'undefined' || !window.localStorage) return [];
  try {
    const raw = window.localStorage.getItem(CACHED_PIPER_VOICES_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is PiperVoiceOption =>
        Boolean(item) &&
        typeof item === 'object' &&
        !Array.isArray(item) &&
        typeof (item as { id?: unknown }).id === 'string' &&
        (item as { id: string }).id.trim().length > 0
    );
  } catch {
    return [];
  }
}

export function saveCachedPiperVoices(voices: PiperVoiceOption[]): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(CACHED_PIPER_VOICES_KEY, JSON.stringify(voices));
  } catch {
    // Ignore storage quota errors
  }
}

interface ExtendedAudioElement extends HTMLAudioElement {
  mozPreservesPitch?: boolean;
  webkitPreservesPitch?: boolean;
}

function hashText(input: string): string {
  let h1 = 2166136261;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 16777619);
    h2 ^= ch + i;
    h2 = Math.imul(h2, 2246822519);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}_${input.length}`;
}

interface MemoryCacheEntry {
  blob: Blob;
  timestamps?: PiperWordTimestamp[];
  voiceId: string;
  modelVersion: string;
  settingsSignature: string;
  rawText: string;
  sizeBytes: number;
  createdAt: number;
  expiresAt: number;
}

function toBackendPreprocessing(cfg: SpeechPreprocessorConfig): Record<string, unknown> {
  return {
    enabled: cfg.enabled,
    urls_and_emails: cfg.urlsAndEmails,
    tables: cfg.tables,
    programming_code: cfg.programmingCode,
    headings_and_subheadings: cfg.headingsAndSubheadings,
    bullet_points: cfg.bulletPoints,
    dates_and_times: cfg.datesAndTimes,
    math_expressions: cfg.mathExpressions,
    numbers_and_currency: cfg.numbersAndCurrency,
    technical_terminology: cfg.technicalTerminology,
    abbreviations: cfg.abbreviations,
    url_mode: cfg.urlMode,
    code_mode: cfg.codeMode,
    table_mode: cfg.tableMode,
  };
}

function getDefaultPiperBaseUrl(): string {
  const envUrl =
    typeof import.meta !== 'undefined' &&
    (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_PIPER_API_URL;
  return (envUrl || 'http://127.0.0.1:8000').replace(/\/$/, '');
}

async function parseApiError(response: Response): Promise<string> {
  try {
    const data = (await response.json()) as { detail?: unknown; error?: unknown };
    if (typeof data.detail === 'string' && data.detail.trim()) {
      return data.detail;
    }
    if (typeof data.error === 'string' && data.error.trim()) {
      return data.error;
    }
  } catch {
    // Ignore non-JSON bodies
  }
  return `Local Piper TTS request failed (${response.status}).`;
}

export interface PiperEngineOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  audioFactory?: (src: string) => HTMLAudioElement;
  useIndexedDbCache?: boolean;
  cacheTtlMs?: number;
  maxMemoryEntries?: number;
  maxMemoryBytes?: number;
  prefetchLookahead?: number;
  prefetchDelayMs?: number;
  sentencePauseMs?: number;
  paragraphPauseMs?: number;
  speakerId?: number | null;
  apiKey?: string;
  preprocessingConfig?: Partial<SpeechPreprocessorConfig>;
}

export class PiperVoiceEngine implements TTSProvider {
  readonly id = 'piper' as const;
  readonly label = 'Local Piper TTS';
  readonly isCloudNeural = false;

  private readonly baseUrl: string;
  private readonly rawFetchFn: typeof fetch;
  private readonly fetchFn: typeof fetch;
  private apiKey: string;
  private readonly createAudio: (src: string) => ExtendedAudioElement;
  private readonly useIndexedDbCache: boolean;
  private readonly cacheTtlMs: number;
  private readonly maxMemoryEntries: number;
  private readonly maxMemoryBytes: number;
  private readonly sentencePauseMs: number;
  private readonly paragraphPauseMs: number;
  private readonly speakerId: number | null;
  private readonly preprocessor: SpeechPreprocessor;
  private readonly prefetchQueue: OrderedPrefetchQueue;

  private sessionToken = 0;
  private activeAudio: ExtendedAudioElement | null = null;
  private activeObjectUrl: string | null = null;
  private abortController: AbortController | null = null;
  private activeDocumentId: string | null = null;
  private inflightRequests = new Map<
    string,
    Promise<{ blob: Blob; timestamps?: PiperWordTimestamp[] }>
  >();
  private memoryCache = new Map<string, MemoryCacheEntry>();
  private memoryCacheBytes = 0;
  private voiceVersions = new Map<string, string>();
  public cacheHits = 0;
  public cacheMisses = 0;
  public cacheCorruptionsDetected = 0;
  public totalFailures = 0;
  private latencySamples: PiperLatencySample[] = [];
  private onTelemetryChangeListeners = new Set<() => void>();

  private targetVolume = 1;
  private isPausedState = false;
  private isFadingOutToPause = false;
  private isFadingOutForParagraphEnd = false;
  private endedDuringPause = false;
  private pendingOnEnd: ((durationMs?: number) => void) | null = null;
  private lastKnownDurationMs = 0;
  private activeSyncHandler: ((forceReemit?: boolean) => void) | null = null;
  private syncRafId: number | null = null;
  private startSyncLoopFn: (() => void) | null = null;

  private stopSyncLoop(): void {
    if (this.syncRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.syncRafId);
      this.syncRafId = null;
    }
  }

  private fadeController = new VolumeFadeController({
    readVolume: () => this.activeAudio?.volume ?? this.targetVolume,
    applyVolume: (vol) => {
      if (this.activeAudio) {
        this.activeAudio.volume = clampAudioVolume(vol);
      }
    },
  });

  constructor(options: PiperEngineOptions = {}) {
    this.baseUrl = (options.baseUrl ?? getDefaultPiperBaseUrl()).replace(/\/$/, '');
    this.apiKey = sanitizePiperApiKey(options.apiKey ?? loadPiperApiKey());
    this.rawFetchFn = options.fetchImpl ?? ((...args) => fetch(...args));
    this.fetchFn = (input, init) => {
      if (!this.apiKey) return this.rawFetchFn(input, init);
      const headers = new Headers(init?.headers ?? undefined);
      if (!headers.has('X-API-Key') && !headers.has('Authorization')) {
        headers.set('X-API-Key', this.apiKey);
      }
      return this.rawFetchFn(input, { ...init, headers });
    };
    this.createAudio =
      options.audioFactory ?? ((src) => new Audio(src) as ExtendedAudioElement);
    this.useIndexedDbCache = options.useIndexedDbCache ?? true;
    this.cacheTtlMs = Math.max(50, options.cacheTtlMs ?? DEFAULT_AUDIO_CACHE_TTL_MS);
    this.maxMemoryEntries = Math.max(1, options.maxMemoryEntries ?? 40);
    this.maxMemoryBytes = Math.max(1024, options.maxMemoryBytes ?? 16 * 1024 * 1024);
    this.sentencePauseMs = Math.max(0, options.sentencePauseMs ?? 120);
    this.paragraphPauseMs = Math.max(0, options.paragraphPauseMs ?? 380);
    this.speakerId = options.speakerId ?? null;
    this.preprocessor = new SpeechPreprocessor(options.preprocessingConfig);
    this.prefetchQueue = new OrderedPrefetchQueue({
      maxQueued: options.prefetchLookahead ?? 3,
      startDelayMs: options.prefetchDelayMs ?? 0,
      errorCooldownMs: 1200,
      onCancelStale: ({ documentId, activeDocumentId }) => {
        if (documentId && documentId !== activeDocumentId) {
          void this.cancelServerPrefetches({ excludeDocumentId: activeDocumentId });
        }
      },
    });
    for (const v of loadCachedPiperVoices()) {
      if (v.id && v.model_version) {
        this.voiceVersions.set(v.id, v.model_version);
      }
    }
  }

  getPreprocessorConfig(): SpeechPreprocessorConfig {
    return this.preprocessor.getConfig();
  }

  setPreprocessorConfig(partial: Partial<SpeechPreprocessorConfig>): void {
    this.preprocessor.updateConfig(partial);
  }

  getApiKey(): string {
    return this.apiKey;
  }

  setApiKey(apiKey: string, persist = true): void {
    this.apiKey = sanitizePiperApiKey(apiKey);
    if (persist) {
      savePiperApiKey(this.apiKey);
    }
  }

  isSupported(): boolean {
    return (
      typeof window !== 'undefined' &&
      typeof Audio !== 'undefined' &&
      typeof this.fetchFn === 'function'
    );
  }

  async checkHealth(timeoutMs = 2000): Promise<PiperHealthStatus> {
    const controller = new AbortController();
    const timer =
      typeof window !== 'undefined'
        ? window.setTimeout(() => controller.abort(), timeoutMs)
        : null;
    try {
      const response = await this.fetchFn(`${this.baseUrl}/api/health`, {
        method: 'GET',
        signal: controller.signal,
      });
      if (!response.ok) {
        return { available: false, defaultVoice: 'en_US-lessac-medium', voicesAvailable: 0 };
      }
      const data = (await response.json()) as {
        status?: string;
        model_ready?: boolean;
        default_voice?: string;
        voices_available?: number;
        disk_audio_cache_enabled?: boolean;
        external_network_allowed?: boolean;
        unavailable_models?: PiperUnavailableModel[];
      };
      return {
        available: data.status === 'ok' && Boolean(data.model_ready),
        defaultVoice: data.default_voice || 'en_US-lessac-medium',
        voicesAvailable: Number(data.voices_available ?? 0),
        diskAudioCacheEnabled: data.disk_audio_cache_enabled,
        externalNetworkAllowed: data.external_network_allowed ?? false,
        unavailableModels: Array.isArray(data.unavailable_models) ? data.unavailable_models : [],
      };
    } catch {
      return { available: false, defaultVoice: 'en_US-lessac-medium', voicesAvailable: 0 };
    } finally {
      if (timer !== null) {
        window.clearTimeout(timer);
      }
    }
  }

  async fetchVoices(timeoutMs = 2500): Promise<{
    defaultVoice: string;
    voices: PiperVoiceOption[];
    unavailable?: PiperUnavailableModel[];
  }> {
    const controller = new AbortController();
    const timer =
      typeof window !== 'undefined'
        ? window.setTimeout(() => controller.abort(), timeoutMs)
        : null;
    try {
      const response = await this.fetchFn(`${this.baseUrl}/api/voices`, {
        method: 'GET',
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(await parseApiError(response));
      }
      const data = (await response.json()) as {
        default_voice?: string;
        voices?: PiperVoiceOption[];
        unavailable?: PiperUnavailableModel[];
      };
      const voices = Array.isArray(data.voices) ? data.voices : [];
      for (const v of voices) {
        if (v.id && v.model_version) {
          this.voiceVersions.set(v.id, v.model_version);
        }
      }
      if (voices.length > 0) {
        saveCachedPiperVoices(voices);
      }
      return {
        defaultVoice: data.default_voice || 'en_US-lessac-medium',
        voices,
        unavailable: Array.isArray(data.unavailable) ? data.unavailable : [],
      };
    } finally {
      if (timer !== null) {
        window.clearTimeout(timer);
      }
    }
  }

  async fetchVoiceCatalog(remote = false): Promise<{
    defaultVoice: string;
    remoteLoaded: boolean;
    remoteError: string | null;
    voices: PiperVoiceCatalogItem[];
  }> {
    const response = await this.fetchFn(
      `${this.baseUrl}/api/voices/catalog?remote=${remote ? 'true' : 'false'}`,
      { method: 'GET' }
    );
    if (!response.ok) {
      throw new Error(await parseApiError(response));
    }
    const data = (await response.json()) as {
      default_voice?: string;
      remote_loaded?: boolean;
      remote_error?: string | null;
      voices?: PiperVoiceCatalogItem[];
    };
    return {
      defaultVoice: data.default_voice || 'en_US-lessac-medium',
      remoteLoaded: Boolean(data.remote_loaded),
      remoteError: data.remote_error ?? null,
      voices: Array.isArray(data.voices) ? data.voices : [],
    };
  }

  async installVoice(
    voiceId: string,
    forceRedownload = false
  ): Promise<PiperVoiceValidationResult> {
    const response = await this.fetchFn(`${this.baseUrl}/api/voices/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        voice_id: voiceId.trim(),
        force_redownload: forceRedownload,
      }),
    });
    if (!response.ok) {
      throw new Error(await parseApiError(response));
    }
    return (await response.json()) as PiperVoiceValidationResult;
  }

  async validateVoice(voiceId: string): Promise<PiperVoiceValidationResult> {
    const response = await this.fetchFn(
      `${this.baseUrl}/api/voices/${encodeURIComponent(voiceId)}/validate`,
      { method: 'POST' }
    );
    if (!response.ok) {
      throw new Error(await parseApiError(response));
    }
    return (await response.json()) as PiperVoiceValidationResult;
  }

  async setDefaultVoice(voiceId: string): Promise<{ defaultVoice: string }> {
    const response = await this.fetchFn(`${this.baseUrl}/api/voices/default`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ voice_id: voiceId }),
    });
    if (!response.ok) {
      throw new Error(await parseApiError(response));
    }
    const data = (await response.json()) as { default_voice?: string };
    return { defaultVoice: data.default_voice || voiceId };
  }

  async removeVoice(voiceId: string): Promise<{ removed: string; freedBytes: number }> {
    const response = await this.fetchFn(
      `${this.baseUrl}/api/voices/${encodeURIComponent(voiceId)}`,
      { method: 'DELETE' }
    );
    if (!response.ok) {
      throw new Error(await parseApiError(response));
    }
    const data = (await response.json()) as { removed?: string; freed_bytes?: number };
    return {
      removed: data.removed || voiceId,
      freedBytes: Number(data.freed_bytes ?? 0),
    };
  }

  async fetchTrainingHardware(): Promise<TrainingHardwareInfo> {
    const response = await this.fetchFn(`${this.baseUrl}/api/training/hardware`, {
      method: 'GET',
    });
    if (!response.ok) {
      throw new Error(await parseApiError(response));
    }
    return (await response.json()) as TrainingHardwareInfo;
  }

  async listTrainingProjects(): Promise<TrainingProjectSummary[]> {
    const response = await this.fetchFn(`${this.baseUrl}/api/training/projects`, {
      method: 'GET',
    });
    if (!response.ok) {
      throw new Error(await parseApiError(response));
    }
    const data = (await response.json()) as { projects?: TrainingProjectSummary[] };
    return Array.isArray(data.projects) ? data.projects : [];
  }

  async createTrainingProject(params: {
    projectId: string;
    speakerName: string;
    baseVoiceId: string;
    languageCode: string;
  }): Promise<TrainingProjectSummary> {
    const response = await this.fetchFn(`${this.baseUrl}/api/training/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        project_id: params.projectId,
        speaker_name: params.speakerName,
        base_voice_id: params.baseVoiceId,
        language_code: params.languageCode,
      }),
    });
    if (!response.ok) {
      throw new Error(await parseApiError(response));
    }
    return (await response.json()) as TrainingProjectSummary;
  }

  async setTrainingConsent(
    projectId: string,
    params: {
      speakerName: string;
      speakerConsentConfirmed: boolean;
      consentStatement: string;
      datasetLicense: string;
      baseModelLicense: string;
      licenseVerifiedConfirmed: boolean;
    }
  ): Promise<TrainingProjectSummary> {
    const response = await this.fetchFn(
      `${this.baseUrl}/api/training/projects/${encodeURIComponent(projectId)}/consent`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          speaker_name: params.speakerName,
          speaker_consent_confirmed: params.speakerConsentConfirmed,
          consent_statement: params.consentStatement,
          dataset_license: params.datasetLicense,
          base_model_license: params.baseModelLicense,
          license_verified_confirmed: params.licenseVerifiedConfirmed,
        }),
      }
    );
    if (!response.ok) {
      throw new Error(await parseApiError(response));
    }
    return (await response.json()) as TrainingProjectSummary;
  }

  async importTrainingRecordings(
    projectId: string,
    recordings: Array<{
      clip_id?: string;
      filename?: string;
      wav_base64: string;
      transcript?: string;
    }>,
    metadataCsvText?: string
  ): Promise<TrainingProjectSummary> {
    const response = await this.fetchFn(
      `${this.baseUrl}/api/training/projects/${encodeURIComponent(projectId)}/import`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recordings,
          metadata_csv_text: metadataCsvText ?? null,
        }),
      }
    );
    if (!response.ok) {
      throw new Error(await parseApiError(response));
    }
    return (await response.json()) as TrainingProjectSummary;
  }

  async validateTrainingDataset(projectId: string): Promise<TrainingProjectSummary> {
    const response = await this.fetchFn(
      `${this.baseUrl}/api/training/projects/${encodeURIComponent(projectId)}/validate`,
      { method: 'POST' }
    );
    if (!response.ok) {
      throw new Error(await parseApiError(response));
    }
    return (await response.json()) as TrainingProjectSummary;
  }

  async splitTrainingDataset(
    projectId: string,
    trainRatio = 0.85,
    seed = 42
  ): Promise<TrainingProjectSummary> {
    const response = await this.fetchFn(
      `${this.baseUrl}/api/training/projects/${encodeURIComponent(projectId)}/split`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ train_ratio: trainRatio, seed }),
      }
    );
    if (!response.ok) {
      throw new Error(await parseApiError(response));
    }
    return (await response.json()) as TrainingProjectSummary;
  }

  async downloadTrainingBundle(projectId: string): Promise<Blob> {
    const response = await this.fetchFn(
      `${this.baseUrl}/api/training/projects/${encodeURIComponent(projectId)}/bundle`,
      { method: 'GET' }
    );
    if (!response.ok) {
      throw new Error(await parseApiError(response));
    }
    return await response.blob();
  }

  async startFineTuning(
    projectId: string,
    params: { outputVoiceId: string; epochs?: number; batchSize?: number }
  ): Promise<TrainingJobInfo> {
    const response = await this.fetchFn(
      `${this.baseUrl}/api/training/projects/${encodeURIComponent(projectId)}/start`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          output_voice_id: params.outputVoiceId,
          epochs: params.epochs ?? 25,
          batch_size: params.batchSize ?? 8,
        }),
      }
    );
    if (!response.ok) {
      throw new Error(await parseApiError(response));
    }
    return (await response.json()) as TrainingJobInfo;
  }

  async getTrainingJob(jobId: string): Promise<TrainingJobInfo> {
    const response = await this.fetchFn(
      `${this.baseUrl}/api/training/jobs/${encodeURIComponent(jobId)}`,
      { method: 'GET' }
    );
    if (!response.ok) {
      throw new Error(await parseApiError(response));
    }
    return (await response.json()) as TrainingJobInfo;
  }

  async listStagedTrainedModels(): Promise<PiperVoiceValidationResult[]> {
    const response = await this.fetchFn(`${this.baseUrl}/api/training/staged`, {
      method: 'GET',
    });
    if (!response.ok) {
      throw new Error(await parseApiError(response));
    }
    const data = (await response.json()) as { staged_voices?: PiperVoiceValidationResult[] };
    return Array.isArray(data.staged_voices) ? data.staged_voices : [];
  }

  async importStagedTrainedModel(
    voiceId: string,
    onnxBase64: string,
    configJson: string
  ): Promise<PiperVoiceValidationResult> {
    const response = await this.fetchFn(`${this.baseUrl}/api/training/import-trained-model`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        voice_id: voiceId,
        onnx_base64: onnxBase64,
        config_json: configJson,
      }),
    });
    if (!response.ok) {
      throw new Error(await parseApiError(response));
    }
    return (await response.json()) as PiperVoiceValidationResult;
  }

  async previewStagedTrainedVoice(
    voiceId: string,
    text: string,
    speed = 1.0
  ): Promise<Blob> {
    const response = await this.fetchFn(
      `${this.baseUrl}/api/training/staged/${encodeURIComponent(voiceId)}/preview`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'audio/wav, application/json',
        },
        body: JSON.stringify({ text, speed }),
      }
    );
    if (!response.ok) {
      throw new Error(await parseApiError(response));
    }
    return await response.blob();
  }

  async activateStagedTrainedVoice(voiceId: string): Promise<PiperVoiceValidationResult> {
    const response = await this.fetchFn(
      `${this.baseUrl}/api/training/staged/${encodeURIComponent(voiceId)}/activate`,
      { method: 'POST' }
    );
    if (!response.ok) {
      throw new Error(await parseApiError(response));
    }
    return (await response.json()) as PiperVoiceValidationResult;
  }

  setVoiceVersion(voiceId: string, modelVersion: string): void {
    if (voiceId) {
      this.voiceVersions.set(voiceId, modelVersion);
    }
  }

  private resolveVoiceVersion(voiceId: string): string {
    return this.voiceVersions.get(voiceId) ?? '';
  }

  private buildSettingsSignature(
    voiceId: string,
    modelVersion: string,
    prepConfig: SpeechPreprocessorConfig,
    overrides?: {
      speakerId?: number | null;
      sentencePauseMs?: number;
      paragraphPauseMs?: number;
    }
  ): string {
    return JSON.stringify({
      voiceId: voiceId || 'default',
      modelVersion,
      synthesisSpeed: 1.0,
      speakerId: overrides?.speakerId ?? this.speakerId,
      sentencePauseMs: overrides?.sentencePauseMs ?? this.sentencePauseMs,
      paragraphPauseMs: overrides?.paragraphPauseMs ?? this.paragraphPauseMs,
      preprocessing: toBackendPreprocessing(prepConfig),
    });
  }

  private buildCacheKey(voiceId: string, settingsSignature: string, text: string): string {
    const trimmed = text.trim();
    return `piper:${voiceId || 'default'}:${hashText(settingsSignature)}:${hashText(trimmed)}`;
  }

  private deleteMemoryEntry(key: string): void {
    const existing = this.memoryCache.get(key);
    if (existing) {
      this.memoryCacheBytes = Math.max(0, this.memoryCacheBytes - existing.sizeBytes);
      this.memoryCache.delete(key);
    }
  }

  private rememberInMemory(key: string, entry: MemoryCacheEntry): void {
    this.deleteMemoryEntry(key);
    if (entry.sizeBytes > this.maxMemoryBytes) {
      return;
    }
    while (
      this.memoryCache.size > 0 &&
      (this.memoryCache.size >= this.maxMemoryEntries ||
        this.memoryCacheBytes + entry.sizeBytes > this.maxMemoryBytes)
    ) {
      const oldestKey = this.memoryCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.deleteMemoryEntry(oldestKey);
    }
    this.memoryCache.set(key, entry);
    this.memoryCacheBytes += entry.sizeBytes;
  }

  async clearCache(options: { includeServer?: boolean } = {}): Promise<{
    memoryCleared: number;
    indexedDbCleared: number;
    serverCleared: number;
  }> {
    const memoryCleared = this.memoryCache.size;
    this.memoryCache.clear();
    this.memoryCacheBytes = 0;

    let indexedDbCleared = 0;
    if (this.useIndexedDbCache) {
      indexedDbCleared = await clearAllCachedAudio();
    }

    let serverCleared = 0;
    if (options.includeServer) {
      try {
        const resp = await this.fetchFn(`${this.baseUrl}/api/cache?expired_only=false`, {
          method: 'DELETE',
        });
        if (resp.ok) {
          const data = (await resp.json()) as {
            cleared_memory_entries?: number;
            cleared_disk_entries?: number;
          };
          serverCleared = Math.max(
            Number(data.cleared_memory_entries ?? 0),
            Number(data.cleared_disk_entries ?? 0)
          );
        }
      } catch {
        // Offline / server unavailable -> browser cache still cleared cleanly
      }
    }

    return { memoryCleared, indexedDbCleared, serverCleared };
  }

  async purgeExpiredCache(): Promise<number> {
    const now = Date.now();
    let purged = 0;
    for (const [key, entry] of this.memoryCache.entries()) {
      if (now >= entry.expiresAt) {
        this.deleteMemoryEntry(key);
        purged++;
      }
    }
    if (this.useIndexedDbCache) {
      purged += await purgeExpiredCachedAudio();
    }
    return purged;
  }

  async getCacheStats(): Promise<{
    memoryEntries: number;
    memoryBytes: number;
    indexedDbEntries: number;
    indexedDbBytes: number;
    hits: number;
    misses: number;
    corruptionsDetected: number;
  }> {
    await this.purgeExpiredCache();
    const idb = this.useIndexedDbCache
      ? await getAudioCacheStats()
      : { count: 0, totalBytes: 0 };
    return {
      memoryEntries: this.memoryCache.size,
      memoryBytes: this.memoryCacheBytes,
      indexedDbEntries: idb.count,
      indexedDbBytes: idb.totalBytes,
      hits: this.cacheHits,
      misses: this.cacheMisses,
      corruptionsDetected: this.cacheCorruptionsDetected,
    };
  }

  private async cancelServerPrefetches(options?: {
    documentId?: string;
    excludeDocumentId?: string;
  }): Promise<void> {
    try {
      await this.fetchFn(`${this.baseUrl}/api/tts/prefetch/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(options?.documentId ? { document_id: options.documentId } : {}),
          ...(options?.excludeDocumentId ? { exclude_document_id: options.excludeDocumentId } : {}),
          priority_min: 'normal',
        }),
      });
    } catch {
      // Non-fatal offline cancellation cleanup
    }
  }

  getPrefetchStats(): PrefetchQueueStats {
    return this.prefetchQueue.getStats();
  }

  subscribeTelemetry(listener: () => void): () => void {
    this.onTelemetryChangeListeners.add(listener);
    return () => {
      this.onTelemetryChangeListeners.delete(listener);
    };
  }

  private emitTelemetryChange(): void {
    for (const listener of this.onTelemetryChangeListeners) {
      try {
        listener();
      } catch {
        // Ignore subscriber failure
      }
    }
  }

  private recordTelemetrySample(sample: PiperLatencySample): void {
    this.latencySamples = [sample, ...this.latencySamples].slice(0, 40);
    this.emitTelemetryChange();
  }

  getTelemetrySnapshot(): {
    totalRequests: number;
    cacheHits: number;
    cacheMisses: number;
    corruptionsDetected: number;
    totalFailures: number;
    cacheHitRatePercent: number;
    avgSynthMs: number;
    avgRtf: number;
    totalGeneratedAudioSec: number;
    charsPerSec: number;
    activeInflightRequests: number;
    recentSamples: PiperLatencySample[];
  } {
    const totalRequests = this.cacheHits + this.cacheMisses;
    const hitRate = totalRequests > 0 ? Math.round((this.cacheHits / totalRequests) * 100) : 0;
    const freshSamples = this.latencySamples.filter((s) => !s.cached);
    const totalSynthMs = freshSamples.reduce((acc, s) => acc + s.synthMs, 0);
    const totalChars = freshSamples.reduce((acc, s) => acc + s.textLength, 0);
    const avgSynthMs =
      freshSamples.length > 0 ? Math.round(totalSynthMs / freshSamples.length) : 0;
    const withRtf = freshSamples.filter((s) => s.rtf > 0);
    const avgRtf =
      withRtf.length > 0
        ? Number((withRtf.reduce((acc, s) => acc + s.rtf, 0) / withRtf.length).toFixed(3))
        : 0;
    const totalGeneratedAudioSec = Number(
      (this.latencySamples.reduce((acc, s) => acc + s.audioDurationMs, 0) / 1000).toFixed(2)
    );
    const charsPerSec =
      totalSynthMs > 0 ? Number((totalChars / (totalSynthMs / 1000)).toFixed(1)) : 0;
    return {
      totalRequests,
      cacheHits: this.cacheHits,
      cacheMisses: this.cacheMisses,
      corruptionsDetected: this.cacheCorruptionsDetected,
      totalFailures: this.totalFailures,
      cacheHitRatePercent: hitRate,
      avgSynthMs,
      avgRtf,
      totalGeneratedAudioSec,
      charsPerSec,
      activeInflightRequests: this.inflightRequests.size,
      recentSamples: [...this.latencySamples],
    };
  }

  resetTelemetry(): void {
    this.cacheHits = 0;
    this.cacheMisses = 0;
    this.cacheCorruptionsDetected = 0;
    this.totalFailures = 0;
    this.latencySamples = [];
    this.emitTelemetryChange();
  }

  async fetchBackendMetrics(timeoutMs = 2500): Promise<PiperBackendMetrics | null> {
    const controller = new AbortController();
    const timer =
      typeof window !== 'undefined'
        ? window.setTimeout(() => controller.abort(), timeoutMs)
        : null;
    try {
      const response = await this.fetchFn(`${this.baseUrl}/api/metrics`, {
        method: 'GET',
        signal: controller.signal,
      });
      if (!response.ok) return null;
      return (await response.json()) as PiperBackendMetrics;
    } catch {
      return null;
    } finally {
      if (timer !== null) {
        window.clearTimeout(timer);
      }
    }
  }

  async clearBackendCache(expiredOnly = false): Promise<{
    clearedMemoryEntries: number;
    clearedDiskEntries: number;
    freedBytes: number;
  }> {
    const response = await this.fetchFn(
      `${this.baseUrl}/api/cache?expired_only=${expiredOnly ? 'true' : 'false'}`,
      { method: 'DELETE' }
    );
    if (!response.ok) {
      throw new Error(await parseApiError(response));
    }
    const data = (await response.json()) as {
      cleared_memory_entries?: number;
      cleared_disk_entries?: number;
      freed_bytes?: number;
    };
    return {
      clearedMemoryEntries: Number(data.cleared_memory_entries ?? 0),
      clearedDiskEntries: Number(data.cleared_disk_entries ?? 0),
      freedBytes: Number(data.freed_bytes ?? 0),
    };
  }

  async synthesizeClip(params: {
    text: string;
    voiceId?: string;
    speed?: number;
    preprocessing?: Partial<SpeechPreprocessorConfig>;
    signal?: AbortSignal;
  }): Promise<{
    blob: Blob;
    voiceId: string;
    sampleRate: number;
    durationSec: number;
    synthMs: number;
    rtf: number;
    cached: boolean;
    alignmentMode: 'piper-phoneme-duration' | 'sentence-only';
    wordTimestamps: PiperWordTimestamp[];
    originalText: string;
    spokenText: string;
    appliedRules: string[];
    cacheKey: string;
  }> {
    const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const processed = this.preprocessor.process(params.text, undefined, params.preprocessing);
    const cleanText = processed.spokenText;
    if (!cleanText || !/[\p{L}\p{N}]/u.test(cleanText)) {
      throw new Error('Please enter speakable text before generating speech.');
    }

    const voiceId = params.voiceId || 'en_US-lessac-medium';
    const effectivePrep: SpeechPreprocessorConfig = params.preprocessing
      ? { ...this.preprocessor.getConfig(), ...params.preprocessing }
      : this.preprocessor.getConfig();
    const modelVersion = this.resolveVoiceVersion(voiceId);
    const settingsSignature = this.buildSettingsSignature(voiceId, modelVersion, effectivePrep);
    const cacheKey = this.buildCacheKey(voiceId, settingsSignature, cleanText);

    const prevHits = this.cacheHits;
    const { blob, timestamps } = await this.fetchOrLoadAudioBlob(
      cleanText,
      voiceId,
      params.signal,
      params.preprocessing,
      { priority: 'high', documentId: 'tts-studio' }
    );
    const cached = this.cacheHits > prevHits;
    const synthMs = Math.max(
      1,
      Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - started)
    );
    const mappedTimestamps =
      this.mapTimestampsToOriginalText(timestamps, processed, params.text) ?? [];
    const wavInfo = await readWavInfo(blob);
    const durationSec = wavInfo.durationSec;
    const audioDurationMs = durationSec * 1000;
    const rtf = audioDurationMs > 0 ? Number((synthMs / audioDurationMs).toFixed(3)) : 0;

    return {
      blob,
      voiceId,
      sampleRate: wavInfo.sampleRate,
      durationSec,
      synthMs,
      rtf,
      cached,
      alignmentMode: mappedTimestamps.length > 0 ? 'piper-phoneme-duration' : 'sentence-only',
      wordTimestamps: mappedTimestamps,
      originalText: params.text,
      spokenText: cleanText,
      appliedRules: processed.appliedRules,
      cacheKey,
    };
  }

  private async tryReadMemoryCache(
    cacheKey: string,
    voiceId: string,
    modelVersion: string,
    settingsSignature: string,
    cleanText: string
  ): Promise<{ blob: Blob; timestamps?: PiperWordTimestamp[] } | null> {
    const memHit = this.memoryCache.get(cacheKey);
    if (!memHit) return null;
    const now = Date.now();
    const expired = now >= memHit.expiresAt;
    const settingsMatch =
      memHit.voiceId === voiceId &&
      memHit.modelVersion === modelVersion &&
      memHit.settingsSignature === settingsSignature &&
      memHit.rawText === cleanText;
    if (!expired && settingsMatch && (await isValidWavBlob(memHit.blob, memHit.sizeBytes))) {
      this.memoryCache.delete(cacheKey);
      this.memoryCache.set(cacheKey, memHit);
      this.cacheHits++;
      return { blob: memHit.blob, timestamps: memHit.timestamps };
    }
    if (!expired && settingsMatch) {
      this.cacheCorruptionsDetected++;
      if (this.useIndexedDbCache) {
        void deleteCachedAudioEntry(cacheKey);
      }
    }
    this.deleteMemoryEntry(cacheKey);
    return null;
  }

  private async tryReadIdbCache(
    cacheKey: string,
    voiceId: string,
    modelVersion: string,
    settingsSignature: string,
    cleanText: string
  ): Promise<{ blob: Blob; timestamps?: PiperWordTimestamp[] } | null> {
    if (!this.useIndexedDbCache) return null;
    try {
      const cached = await getCachedAudio(cacheKey, {
        provider: this.id,
        voiceId: voiceId || 'default',
        modelVersion,
        settingsSignature,
      });
      if (cached?.blob) {
        const now = Date.now();
        const cachedTimestamps =
          cached.wordTimestamps && cached.wordTimestamps.length > 0
            ? cached.wordTimestamps
            : undefined;
        this.rememberInMemory(cacheKey, {
          blob: cached.blob,
          timestamps: cachedTimestamps,
          voiceId: voiceId || 'default',
          modelVersion,
          settingsSignature,
          rawText: cleanText,
          sizeBytes: cached.sizeBytes ?? cached.blob.size,
          createdAt: cached.createdAt,
          expiresAt: cached.expiresAt ?? cached.createdAt + this.cacheTtlMs,
        });
        if (now < (cached.expiresAt ?? cached.createdAt + this.cacheTtlMs)) {
          this.cacheHits++;
          return { blob: cached.blob, timestamps: cachedTimestamps };
        }
      }
    } catch {
      // IndexedDB unavailable (e.g. unit tests) -> fall through to HTTP fetch
    }
    return null;
  }

  private async persistAudioResult(params: {
    cacheKey: string;
    voiceId: string;
    modelVersion: string;
    settingsSignature: string;
    cleanText: string;
    blob: Blob;
    timestamps?: PiperWordTimestamp[];
    audioDurationMs: number;
    synthElapsedMs: number;
    alignmentMode: 'piper-phoneme-duration' | 'sentence-only';
    recordSample?: boolean;
  }): Promise<void> {
    const now = Date.now();
    const rtf =
      params.audioDurationMs > 0
        ? Number((params.synthElapsedMs / params.audioDurationMs).toFixed(3))
        : 0;
    if (params.recordSample !== false) {
      this.recordTelemetrySample({
        id: `${now}-${Math.random().toString(36).slice(2, 7)}`,
        timestamp: now,
        voiceId: params.voiceId || 'default',
        textPreview: params.cleanText.slice(0, 72),
        textLength: params.cleanText.length,
        synthMs: params.synthElapsedMs,
        audioDurationMs: Math.round(params.audioDurationMs),
        rtf,
        cached: false,
      });
    }

    this.rememberInMemory(params.cacheKey, {
      blob: params.blob,
      timestamps: params.timestamps,
      voiceId: params.voiceId || 'default',
      modelVersion: params.modelVersion,
      settingsSignature: params.settingsSignature,
      rawText: params.cleanText,
      sizeBytes: params.blob.size,
      createdAt: now,
      expiresAt: now + this.cacheTtlMs,
    });

    if (this.useIndexedDbCache) {
      try {
        await putCachedAudio({
          cacheKey: params.cacheKey,
          provider: this.id,
          voiceId: params.voiceId || 'default',
          modelVersion: params.modelVersion,
          settingsSignature: params.settingsSignature,
          sourceText: params.cleanText,
          displayName: buildDefaultAudioFilename(params.cleanText, params.voiceId || 'default', now),
          folder: DEFAULT_AUDIO_FOLDER,
          durationSec: Number((params.audioDurationMs / 1000).toFixed(2)),
          alignmentMode: params.alignmentMode,
          ...(params.timestamps ? { wordTimestamps: params.timestamps } : {}),
          mimeType: 'audio/wav',
          blob: params.blob,
          sizeBytes: params.blob.size,
          createdAt: now,
          expiresAt: now + this.cacheTtlMs,
          lastAccessedAt: now,
        });
      } catch {
        // Non-fatal cache write failure
      }
    }
  }

  async synthesizeClipStream(params: {
    text: string;
    voiceId?: string;
    speed?: number;
    preprocessing?: Partial<SpeechPreprocessorConfig>;
    signal?: AbortSignal;
    onChunk?: (chunk: PiperStreamChunkEvent) => void | Promise<void>;
  }): Promise<{
    blob: Blob;
    voiceId: string;
    sampleRate: number;
    durationSec: number;
    synthMs: number;
    rtf: number;
    cached: boolean;
    alignmentMode: 'piper-phoneme-duration' | 'sentence-only';
    wordTimestamps: PiperWordTimestamp[];
    originalText: string;
    spokenText: string;
    appliedRules: string[];
    cacheKey: string;
  }> {
    const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const processed = this.preprocessor.process(params.text, undefined, params.preprocessing);
    const cleanText = processed.spokenText;
    if (!cleanText || !/[\p{L}\p{N}]/u.test(cleanText)) {
      throw new Error('Please enter speakable text before generating speech.');
    }

    const voiceId = params.voiceId || 'en_US-lessac-medium';
    const effectivePrep: SpeechPreprocessorConfig = params.preprocessing
      ? { ...this.preprocessor.getConfig(), ...params.preprocessing }
      : this.preprocessor.getConfig();
    const modelVersion = this.resolveVoiceVersion(voiceId);
    const settingsSignature = this.buildSettingsSignature(voiceId, modelVersion, effectivePrep);
    const cacheKey = this.buildCacheKey(voiceId, settingsSignature, cleanText);

    const localHit =
      (this.memoryCache.has(cacheKey)
        ? await this.tryReadMemoryCache(cacheKey, voiceId, modelVersion, settingsSignature, cleanText)
        : null) ??
      (this.useIndexedDbCache
        ? await this.tryReadIdbCache(cacheKey, voiceId, modelVersion, settingsSignature, cleanText)
        : null);
    if (localHit) {
      const wavInfo = await readWavInfo(localHit.blob);
      const mapped =
        this.mapTimestampsToOriginalText(localHit.timestamps, processed, params.text) ?? [];
      await params.onChunk?.({
        chunkIndex: 0,
        totalChunks: 1,
        text: params.text,
        blob: localHit.blob,
        sampleRate: wavInfo.sampleRate,
        durationSec: wavInfo.durationSec,
        wordTimestamps: mapped,
        cacheHit: true,
      });
      const synthMs = Math.max(
        1,
        Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - started)
      );
      return {
        blob: localHit.blob,
        voiceId,
        sampleRate: wavInfo.sampleRate,
        durationSec: wavInfo.durationSec,
        synthMs,
        rtf: wavInfo.durationSec > 0 ? Number((synthMs / (wavInfo.durationSec * 1000)).toFixed(3)) : 0,
        cached: true,
        alignmentMode: mapped.length > 0 ? 'piper-phoneme-duration' : 'sentence-only',
        wordTimestamps: mapped,
        originalText: params.text,
        spokenText: cleanText,
        appliedRules: processed.appliedRules,
        cacheKey,
      };
    }

    this.cacheMisses++;
    const fetchStartedAt =
      typeof performance !== 'undefined' ? performance.now() : Date.now();
    const response = await this.fetchFn(`${this.baseUrl}/api/tts/stream`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/x-ndjson, application/json',
      },
      body: JSON.stringify({
        text: cleanText,
        voice: voiceId || null,
        speed: 1.0,
        priority: 'high',
        document_id: 'tts-studio',
        ...(this.speakerId !== null ? { speaker_id: this.speakerId } : {}),
        sentence_pause_ms: this.sentencePauseMs,
        paragraph_pause_ms: this.paragraphPauseMs,
        ...(params.preprocessing ? { preprocessing: toBackendPreprocessing(effectivePrep) } : {}),
      }),
      signal: params.signal,
    });

    if (response.status === 404 || !response.body) {
      this.cacheMisses = Math.max(0, this.cacheMisses - 1);
      const fallback = await this.synthesizeClip(params);
      await params.onChunk?.({
        chunkIndex: 0,
        totalChunks: 1,
        text: params.text,
        blob: fallback.blob,
        sampleRate: fallback.sampleRate,
        durationSec: fallback.durationSec,
        wordTimestamps: fallback.wordTimestamps,
        cacheHit: fallback.cached,
      });
      return fallback;
    }

    if (!response.ok) {
      this.totalFailures++;
      this.emitTelemetryChange();
      throw new Error(await parseApiError(response));
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const chunkBlobs: Blob[] = [];
    const cleanWordTimestamps: PiperWordTimestamp[] = [];
    let resolvedVersion = response.headers.get('x-model-version') ?? modelVersion;
    let totalDurationSec = 0;
    let sampleRate = 22050;
    let allChunksCacheHit = true;
    let chunkCursor = 0;

    const handleLine = async (rawLine: string) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      const item = JSON.parse(trimmed) as {
        error?: string;
        chunk_index?: number;
        total_chunks?: number;
        text?: string;
        audio_base64?: string;
        sample_rate?: number;
        audio_duration_sec?: number;
        model_version?: string;
        cache_hit?: boolean;
        word_timestamps?: Array<{
          char_start: number;
          char_end: number;
          start_ms: number;
          end_ms: number;
        }>;
      };
      if (item.error) {
        throw new Error(item.error);
      }
      if (!item.audio_base64) return;
      const chunkBlob = decodeBase64WavToBlob(item.audio_base64);
      if (!(await isValidWavBlob(chunkBlob))) {
        throw new Error('Local Piper stream emitted an invalid WAV audio chunk.');
      }

      const chunkSr = Math.max(8000, Number(item.sample_rate ?? 22050));
      const chunkDur = Math.max(0, Number(item.audio_duration_sec ?? 0));
      const chunkText = String(item.text ?? '');
      const chunkCacheHit = Boolean(item.cache_hit);
      if (!chunkCacheHit) allChunksCacheHit = false;
      if (item.model_version) {
        resolvedVersion = item.model_version;
      }
      sampleRate = chunkSr;

      const foundIdx = chunkText ? cleanText.indexOf(chunkText, chunkCursor) : chunkCursor;
      const charBase = foundIdx >= 0 ? foundIdx : chunkCursor;
      if (foundIdx >= 0) {
        chunkCursor = foundIdx + chunkText.length;
      }

      const chunkOffsetMs = Math.round(totalDurationSec * 1000);
      const localMapped: PiperWordTimestamp[] = [];
      if (Array.isArray(item.word_timestamps)) {
        for (const w of item.word_timestamps) {
          if (
            Number.isFinite(w.char_start) &&
            Number.isFinite(w.char_end) &&
            Number.isFinite(w.start_ms) &&
            Number.isFinite(w.end_ms) &&
            w.char_end > w.char_start &&
            w.end_ms >= w.start_ms
          ) {
            localMapped.push({
              charStart: w.char_start,
              charEnd: w.char_end,
              startMs: w.start_ms,
              endMs: w.end_ms,
            });
            cleanWordTimestamps.push({
              charStart: charBase + w.char_start,
              charEnd: charBase + w.char_end,
              startMs: chunkOffsetMs + w.start_ms,
              endMs: chunkOffsetMs + w.end_ms,
            });
          }
        }
      }

      chunkBlobs.push(chunkBlob);
      totalDurationSec += chunkDur;

      await params.onChunk?.({
        chunkIndex: Number(item.chunk_index ?? chunkBlobs.length - 1),
        totalChunks: Math.max(1, Number(item.total_chunks ?? chunkBlobs.length)),
        text: chunkText,
        blob: chunkBlob,
        sampleRate: chunkSr,
        durationSec: chunkDur,
        wordTimestamps: localMapped,
        cacheHit: chunkCacheHit,
      });
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newlineIdx = buffer.indexOf('\n');
        while (newlineIdx !== -1) {
          const line = buffer.slice(0, newlineIdx);
          buffer = buffer.slice(newlineIdx + 1);
          await handleLine(line);
          newlineIdx = buffer.indexOf('\n');
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        await handleLine(buffer);
      }
    } finally {
      reader.releaseLock();
    }

    if (chunkBlobs.length === 0) {
      throw new Error('Local Piper stream returned zero audio chunks.');
    }

    const mergedBlob = await mergePcm16WavBlobs(chunkBlobs);
    if (voiceId && resolvedVersion) {
      this.voiceVersions.set(voiceId, resolvedVersion);
    }
    const effectiveSignature =
      resolvedVersion === modelVersion
        ? settingsSignature
        : this.buildSettingsSignature(voiceId, resolvedVersion, effectivePrep);
    const effectiveKey =
      resolvedVersion === modelVersion
        ? cacheKey
        : this.buildCacheKey(voiceId, effectiveSignature, cleanText);

    const synthMs = Math.max(
      1,
      Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - fetchStartedAt)
    );
    const wavInfo = await readWavInfo(mergedBlob);
    const resolvedDurationSec = totalDurationSec > 0 ? totalDurationSec : wavInfo.durationSec;
    const mappedTimestamps =
      this.mapTimestampsToOriginalText(cleanWordTimestamps, processed, params.text) ?? [];
    const alignmentMode: 'piper-phoneme-duration' | 'sentence-only' =
      mappedTimestamps.length > 0 ? 'piper-phoneme-duration' : 'sentence-only';

    if (allChunksCacheHit) {
      this.cacheHits++;
      this.cacheMisses = Math.max(0, this.cacheMisses - 1);
    }

    await this.persistAudioResult({
      cacheKey: effectiveKey,
      voiceId,
      modelVersion: resolvedVersion,
      settingsSignature: effectiveSignature,
      cleanText,
      blob: mergedBlob,
      timestamps: cleanWordTimestamps.length > 0 ? cleanWordTimestamps : undefined,
      audioDurationMs: resolvedDurationSec * 1000,
      synthElapsedMs: synthMs,
      alignmentMode,
      recordSample: !allChunksCacheHit,
    });

    return {
      blob: mergedBlob,
      voiceId,
      sampleRate: wavInfo.sampleRate || sampleRate,
      durationSec: resolvedDurationSec,
      synthMs,
      rtf:
        resolvedDurationSec > 0
          ? Number((synthMs / (resolvedDurationSec * 1000)).toFixed(3))
          : 0,
      cached: allChunksCacheHit,
      alignmentMode,
      wordTimestamps: mappedTimestamps,
      originalText: params.text,
      spokenText: cleanText,
      appliedRules: processed.appliedRules,
      cacheKey: effectiveKey,
    };
  }

  cancelPrefetches(documentId?: string, keepActiveKey?: string): number {
    const cancelled = this.prefetchQueue.cancelAll(false, keepActiveKey);
    if (cancelled > 0) {
      void this.cancelServerPrefetches(documentId ? { documentId } : undefined);
    }
    return cancelled;
  }

  private async fetchOrLoadAudioBlob(
    cleanText: string,
    voiceId: string,
    signal?: AbortSignal,
    preprocessingOverrides?: Partial<SpeechPreprocessorConfig>,
    requestMeta?: {
      priority?: 'high' | 'normal' | 'low';
      documentId?: string;
    }
  ): Promise<{ blob: Blob; timestamps?: PiperWordTimestamp[] }> {
    const prepConfig: SpeechPreprocessorConfig = {
      ...this.preprocessor.getConfig(),
      ...preprocessingOverrides,
    };
    const modelVersion = this.resolveVoiceVersion(voiceId);
    const settingsSignature = this.buildSettingsSignature(voiceId, modelVersion, prepConfig);
    const cacheKey = this.buildCacheKey(voiceId, settingsSignature, cleanText);

    if (this.memoryCache.has(cacheKey)) {
      const cached = await this.tryReadMemoryCache(
        cacheKey,
        voiceId,
        modelVersion,
        settingsSignature,
        cleanText
      );
      if (cached) {
        return cached;
      }
    }

    const inflight = this.inflightRequests.get(cacheKey);
    if (inflight) {
      return await inflight;
    }

    const loadPromise = (async () => {
      if (this.useIndexedDbCache) {
        const idbHit = await this.tryReadIdbCache(
          cacheKey,
          voiceId,
          modelVersion,
          settingsSignature,
          cleanText
        );
        if (idbHit) {
          return idbHit;
        }
      }

      this.cacheMisses++;
      const fetchStartedAt =
        typeof performance !== 'undefined' ? performance.now() : Date.now();

      // Generate at speed=1.0 and vary playbackRate locally so changing reading speed mid-sentence
      // stays synchronized to actual hardware audio timing with zero re-fetch drift.
      const response = await this.fetchFn(`${this.baseUrl}/api/tts`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'audio/wav, application/json',
        },
        body: JSON.stringify({
          text: cleanText,
          voice: voiceId || null,
          speed: 1.0,
          priority: requestMeta?.priority ?? 'high',
          ...(requestMeta?.documentId ? { document_id: requestMeta.documentId } : {}),
          ...(this.speakerId !== null ? { speaker_id: this.speakerId } : {}),
          sentence_pause_ms: this.sentencePauseMs,
          paragraph_pause_ms: this.paragraphPauseMs,
          ...(preprocessingOverrides ? { preprocessing: toBackendPreprocessing(prepConfig) } : {}),
        }),
        signal,
      });

      if (!response.ok) {
        throw new Error(await parseApiError(response));
      }

      const blob = await response.blob();
      if (!blob || blob.size === 0 || !(await isValidWavBlob(blob))) {
        throw new Error('Local Piper TTS returned an empty or corrupted WAV audio clip.');
      }

      const responseVersion = response.headers.get('x-model-version') ?? modelVersion;
      if (voiceId && responseVersion) {
        this.voiceVersions.set(voiceId, responseVersion);
      }

      let wordTimestamps = decodeWordTimestampsHeader(
        response.headers.get('x-word-timestamps')
      );
      const alignmentId = response.headers.get('x-alignment-id');
      if (!wordTimestamps && alignmentId) {
        try {
          const alignResp = await this.fetchFn(
            `${this.baseUrl}/api/tts/alignments/${encodeURIComponent(alignmentId)}`,
            { method: 'GET', signal }
          );
          if (alignResp.ok) {
            const alignJson = (await alignResp.json()) as {
              word_timestamps?: Array<{
                char_start: number;
                char_end: number;
                start_ms: number;
                end_ms: number;
              }>;
            };
            if (Array.isArray(alignJson.word_timestamps) && alignJson.word_timestamps.length > 0) {
              wordTimestamps = alignJson.word_timestamps
                .filter(
                  (w) =>
                    Number.isFinite(w.char_start) &&
                    Number.isFinite(w.char_end) &&
                    Number.isFinite(w.start_ms) &&
                    Number.isFinite(w.end_ms) &&
                    w.char_end > w.char_start &&
                    w.end_ms >= w.start_ms
                )
                .map((w) => ({
                  charStart: w.char_start,
                  charEnd: w.char_end,
                  startMs: w.start_ms,
                  endMs: w.end_ms,
                }));
            }
          }
        } catch {
          // Non-fatal alignment lookup failure -> falls back cleanly to sentence highlight
        }
      }

      const alignmentModeHeader = response.headers.get('x-alignment-mode');
      const resolvedAlignmentMode: 'piper-phoneme-duration' | 'sentence-only' =
        alignmentModeHeader === 'piper-phoneme-duration' ||
          (wordTimestamps && wordTimestamps.length > 0)
          ? 'piper-phoneme-duration'
          : 'sentence-only';

      const effectiveSignature =
        responseVersion === modelVersion
          ? settingsSignature
          : this.buildSettingsSignature(voiceId, responseVersion, prepConfig);
      const effectiveKey =
        responseVersion === modelVersion
          ? cacheKey
          : this.buildCacheKey(voiceId, effectiveSignature, cleanText);

      const now = Date.now();
      const synthElapsedMs = Math.max(
        1,
        Math.round((typeof performance !== 'undefined' ? performance.now() : now) - fetchStartedAt)
      );
      const durationSecHeader = Number(response.headers.get('x-audio-duration-sec') ?? 0);
      const audioDurationMs =
        Number.isFinite(durationSecHeader) && durationSecHeader > 0
          ? durationSecHeader * 1000
          : (await readWavDurationSec(blob)) * 1000;

      await this.persistAudioResult({
        cacheKey: effectiveKey,
        voiceId,
        modelVersion: responseVersion,
        settingsSignature: effectiveSignature,
        cleanText,
        blob,
        timestamps: wordTimestamps,
        audioDurationMs,
        synthElapsedMs,
        alignmentMode: resolvedAlignmentMode,
      });

      return { blob, timestamps: wordTimestamps };
    })();

    this.inflightRequests.set(cacheKey, loadPromise);
    try {
      return await loadPromise;
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        this.totalFailures++;
        this.emitTelemetryChange();
      }
      throw err;
    } finally {
      this.inflightRequests.delete(cacheKey);
    }
  }

  private prefetchInBackground(
    items: PrefetchCandidateItem[],
    voiceId: string,
    documentId: string,
    defaultPreprocessing?: Partial<SpeechPreprocessorConfig>
  ): void {
    const prepConfig: SpeechPreprocessorConfig = {
      ...this.preprocessor.getConfig(),
      ...defaultPreprocessing,
    };
    const modelVersion = this.resolveVoiceVersion(voiceId);

    const tasks: BoundedPrefetchTask[] = [];
    for (let idx = 0; idx < items.length; idx++) {
      const candidate = items[idx];
      const itemPrep = candidate.preprocessing ?? defaultPreprocessing;
      const effectivePrep: SpeechPreprocessorConfig = itemPrep
        ? { ...this.preprocessor.getConfig(), ...itemPrep }
        : prepConfig;
      const clean = this.preprocessor.process(
        candidate.text,
        candidate.preprocessContext,
        itemPrep
      ).spokenText;
      if (!clean || !/[\p{L}\p{N}]/u.test(clean)) continue;

      const settingsSignature = this.buildSettingsSignature(voiceId, modelVersion, effectivePrep);
      const cacheKey = this.buildCacheKey(voiceId, settingsSignature, clean);
      if (this.memoryCache.has(cacheKey)) continue;

      tasks.push({
        key: cacheKey,
        documentId,
        orderIndex: candidate.sequenceIndex ?? idx,
        run: async (signal: AbortSignal) => {
          await this.fetchOrLoadAudioBlob(clean, voiceId, signal, itemPrep, {
            priority: 'normal',
            documentId,
          });
        },
      });
    }

    if (tasks.length === 0) {
      this.prefetchQueue.cancelAll(false);
      return;
    }
    this.prefetchQueue.scheduleWindow(documentId, tasks);
  }

  private mapTimestampsToOriginalText(
    timestamps: readonly PiperWordTimestamp[] | undefined,
    processed: PreprocessedSpeechResult,
    originalText: string
  ): PiperWordTimestamp[] | undefined {
    if (!timestamps || timestamps.length === 0) return undefined;
    if (processed.spokenText === originalText) {
      return timestamps.map((t) => ({ ...t }));
    }

    const mapped: PiperWordTimestamp[] = [];
    for (const ts of timestamps) {
      const len = Math.max(1, ts.charEnd - ts.charStart);
      const origRange = this.preprocessor.mapBackToOriginal(processed, ts.charStart, len);
      const safeStart = Math.max(0, Math.min(origRange.start, originalText.length));
      const safeEnd = Math.max(safeStart, Math.min(origRange.end, originalText.length));
      if (safeEnd <= safeStart) continue;

      const prev = mapped[mapped.length - 1];
      if (prev && prev.charStart === safeStart && prev.charEnd === safeEnd) {
        prev.endMs = Math.max(prev.endMs, ts.endMs);
      } else {
        mapped.push({
          charStart: safeStart,
          charEnd: safeEnd,
          startMs: ts.startMs,
          endMs: ts.endMs,
        });
      }
    }
    return mapped.length > 0 ? mapped : undefined;
  }

  private cleanupAudio(): void {
    this.stopSyncLoop();
    this.startSyncLoopFn = null;
    this.fadeController.cancel();
    this.activeSyncHandler = null;
    if (this.activeAudio) {
      this.activeAudio.onloadedmetadata = null;
      this.activeAudio.onplaying = null;
      this.activeAudio.ontimeupdate = null;
      this.activeAudio.onseeked = null;
      this.activeAudio.onended = null;
      this.activeAudio.onerror = null;
      try {
        this.activeAudio.pause();
        this.activeAudio.src = '';
      } catch {
        // Ignore cleanup errors
      }
      this.activeAudio = null;
    }
    if (this.activeObjectUrl) {
      if (typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(this.activeObjectUrl);
      }
      this.activeObjectUrl = null;
    }
  }

  stop(keepPrefetchKey?: string): void {
    this.sessionToken++;
    this.isPausedState = false;
    this.isFadingOutToPause = false;
    this.isFadingOutForParagraphEnd = false;
    this.endedDuringPause = false;
    this.pendingOnEnd = null;
    this.lastKnownDurationMs = 0;
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.cancelPrefetches(this.activeDocumentId ?? undefined, keepPrefetchKey);
    this.cleanupAudio();
  }

  pause(): void {
    this.prefetchQueue.pause();
    this.stopSyncLoop();
    if (!this.activeAudio) {
      this.isPausedState = true;
      return;
    }
    if (this.isPausedState && (this.isFadingOutToPause || this.activeAudio.paused)) {
      return;
    }

    this.isPausedState = true;
    this.isFadingOutForParagraphEnd = false;
    const audio = this.activeAudio;
    if (audio.paused) return;

    this.isFadingOutToPause = true;
    const token = this.sessionToken;
    this.fadeController.fadeTo({
      toVolume: 0,
      durationMs: DEFAULT_PAUSE_FADE_OUT_MS,
      onComplete: () => {
        if (token !== this.sessionToken) return;
        this.isFadingOutToPause = false;
        if (this.isPausedState && this.activeAudio === audio && !audio.paused) {
          audio.pause();
        }
      },
    });
  }

  resume(): void {
    this.isPausedState = false;
    this.isFadingOutToPause = false;
    this.isFadingOutForParagraphEnd = false;
    this.prefetchQueue.resume();

    if (this.endedDuringPause) {
      this.endedDuringPause = false;
      const onEnd = this.pendingOnEnd;
      const finishedDurationMs = this.lastKnownDurationMs;
      this.pendingOnEnd = null;
      this.cleanupAudio();
      onEnd?.(finishedDurationMs > 0 ? finishedDurationMs : undefined);
      return;
    }

    const audio = this.activeAudio;
    if (!audio) return;

    const target = this.targetVolume;
    const wasPaused = audio.paused;
    if (wasPaused) {
      this.fadeController.cancel();
      audio.volume = 0;
      void audio.play().catch(() => {
        // Handled on next interaction
      });
    }

    this.fadeController.fadeTo({
      fromVolume: wasPaused ? 0 : audio.volume,
      toVolume: target,
      durationMs: DEFAULT_RESUME_FADE_IN_MS,
    });
    this.activeSyncHandler?.(true);
    this.startSyncLoopFn?.();
  }

  syncNow(): void {
    this.activeSyncHandler?.(true);
  }

  setVolume(volume: number): void {
    const nextVolume = clampAudioVolume(volume);
    this.targetVolume = nextVolume;
    if (!this.activeAudio) return;
    if (
      this.isPausedState ||
      this.isFadingOutToPause ||
      this.isFadingOutForParagraphEnd ||
      this.activeAudio.paused
    ) {
      return;
    }
    if (this.fadeController.isActive()) {
      this.fadeController.fadeTo({
        toVolume: nextVolume,
        durationMs: DEFAULT_RESUME_FADE_IN_MS,
      });
      return;
    }
    this.activeAudio.volume = nextVolume;
  }

  setRate(rate: number): void {
    if (this.activeAudio) {
      this.activeAudio.playbackRate = Math.max(0.5, Math.min(2.0, rate));
    }
  }

  seekAudio(timeMs: number): void {
    const audio = this.activeAudio;
    if (!audio || !Number.isFinite(timeMs)) return;
    const rawTargetSec = Math.max(0, timeMs / 1000);
    const maxSec =
      Number.isFinite(audio.duration) && audio.duration > 0
        ? Math.max(0, audio.duration - 0.05)
        : rawTargetSec;
    audio.currentTime = Math.min(rawTargetSec, maxSec);
    this.activeSyncHandler?.(true);
  }

  getPlaybackPosition(): { currentTimeMs: number; durationMs: number } | null {
    const audio = this.activeAudio;
    if (!audio) return null;
    const durationMs =
      Number.isFinite(audio.duration) && audio.duration > 0
        ? audio.duration * 1000
        : this.lastKnownDurationMs;
    const currentTimeMs = Number.isFinite(audio.currentTime)
      ? Math.max(0, audio.currentTime * 1000)
      : 0;
    return { currentTimeMs, durationMs };
  }

  async speak(request: SpeakRequest, callbacks: SpeakCallbacks): Promise<void> {
    const processed = this.preprocessor.process(
      request.text,
      request.preprocessContext,
      request.preprocessing
    );
    const cleanText = processed.spokenText;
    if (!cleanText || !/[\p{L}\p{N}]/u.test(cleanText)) {
      if (callbacks.onSkipped) {
        callbacks.onSkipped('No speakable text');
      } else {
        callbacks.onEnd?.();
      }
      return;
    }

    const voiceId = request.voiceId || 'en_US-lessac-medium';
    const docId = request.documentId || 'active-doc';
    const effectivePrep: SpeechPreprocessorConfig = request.preprocessing
      ? { ...this.preprocessor.getConfig(), ...request.preprocessing }
      : this.preprocessor.getConfig();
    const targetCacheKey = this.buildCacheKey(
      voiceId,
      this.buildSettingsSignature(voiceId, this.resolveVoiceVersion(voiceId), effectivePrep),
      cleanText
    );

    this.stop(targetCacheKey);
    const token = this.sessionToken;
    const controller = new AbortController();
    this.abortController = controller;
    this.targetVolume = clampAudioVolume(request.volume ?? 1.0);
    this.pendingOnEnd = callbacks.onEnd ?? null;
    this.lastKnownDurationMs = 0;

    this.activeDocumentId = docId;

    const prefetchCandidates: PrefetchCandidateItem[] =
      request.prefetchNextItems && request.prefetchNextItems.length > 0
        ? request.prefetchNextItems
        : (request.prefetchNextTexts ?? []).map((text, idx) => ({
          text,
          sequenceIndex: idx,
        }));

    try {
      const { blob, timestamps } = await this.fetchOrLoadAudioBlob(
        cleanText,
        voiceId,
        controller.signal,
        request.preprocessing,
        { priority: 'high', documentId: docId }
      );
      if (token !== this.sessionToken) return;

      const objectUrl =
        typeof URL.createObjectURL === 'function' ? URL.createObjectURL(blob) : '';
      const audio = this.createAudio(objectUrl);
      audio.preservesPitch = true;
      audio.mozPreservesPitch = true;
      audio.webkitPreservesPitch = true;
      audio.playbackRate = Math.max(0.5, Math.min(2.0, request.rate || 1.0));
      audio.volume = request.isParagraphStart ? 0 : this.targetVolume;

      this.activeObjectUrl = objectUrl || null;
      this.activeAudio = audio;

      const mappedTimestamps = this.mapTimestampsToOriginalText(
        timestamps,
        processed,
        request.text
      );
      const hasRealWordTimestamps = Boolean(mappedTimestamps && mappedTimestamps.length > 0);
      const verifiedAlignmentWords: VerifiedWordAlignment[] = hasRealWordTimestamps
        ? mappedTimestamps!.map((ts) => ({
          word: request.text.slice(ts.charStart, ts.charEnd),
          charStart: ts.charStart,
          charEnd: ts.charEnd,
          startMs: ts.startMs,
          endMs: ts.endMs,
        }))
        : [];
      let hasStarted = false;
      let paragraphFadeInStarted = false;
      let paragraphFadeOutTriggered = false;
      let lastWordIdx = -1;
      let pendingSeekMs =
        typeof request.startTimeMs === 'number' &&
          Number.isFinite(request.startTimeMs) &&
          request.startTimeMs > 0
          ? request.startTimeMs
          : 0;

      const readDurationMs = (): number => {
        if (Number.isFinite(audio.duration) && audio.duration > 0) {
          this.lastKnownDurationMs = audio.duration * 1000;
          return this.lastKnownDurationMs;
        }
        return this.lastKnownDurationMs;
      };

      const applyPendingSeek = () => {
        if (pendingSeekMs <= 0) return;
        const durationMs = readDurationMs();
        if (durationMs > 0) {
          const clampedMs = Math.min(pendingSeekMs, Math.max(0, durationMs - 50));
          audio.currentTime = clampedMs / 1000;
          pendingSeekMs = 0;
        } else {
          // Audio element mock or streaming source without loadedmetadata duration yet
          audio.currentTime = pendingSeekMs / 1000;
          pendingSeekMs = 0;
        }
      };

      let lastTimeEmitMs = -1;
      const emitTimeUpdate = (force = false) => {
        if (token !== this.sessionToken || this.activeAudio !== audio) return;
        const durationMs = readDurationMs();
        const currentTimeMs = Number.isFinite(audio.currentTime)
          ? Math.max(0, audio.currentTime * 1000)
          : 0;
        if (!force && lastTimeEmitMs >= 0 && Math.abs(currentTimeMs - lastTimeEmitMs) < 90) {
          return;
        }
        lastTimeEmitMs = currentTimeMs;
        callbacks.onTimeUpdate?.(currentTimeMs, durationMs);
      };

      const handleRealTimestampSync = (forceReemit = false) => {
        if (!hasRealWordTimestamps || !mappedTimestamps || token !== this.sessionToken) return;
        const currentMs = Number.isFinite(audio.currentTime)
          ? Math.max(0, audio.currentTime * 1000)
          : 0;
        const idx = resolvePiperWordIndexAtTime(mappedTimestamps, currentMs);
        if (idx !== -1 && (forceReemit || idx !== lastWordIdx)) {
          lastWordIdx = idx;
          const span = mappedTimestamps[idx];
          callbacks.onWordBoundary?.(
            span.charStart,
            Math.max(1, span.charEnd - span.charStart)
          );
        } else if (idx === -1 && forceReemit) {
          lastWordIdx = -1;
        }
      };

      this.activeSyncHandler = (forceReemit = false) => {
        if (token !== this.sessionToken || this.activeAudio !== audio) return;
        emitTimeUpdate(true);
        handleRealTimestampSync(forceReemit);
      };

      const startSyncLoop = () => {
        if (typeof requestAnimationFrame !== 'function') return;
        if (this.syncRafId !== null) return;
        const tick = () => {
          this.syncRafId = null;
          if (
            token !== this.sessionToken ||
            this.activeAudio !== audio ||
            this.isPausedState ||
            audio.paused ||
            audio.ended
          ) {
            return;
          }
          emitTimeUpdate(false);
          handleRealTimestampSync(false);
          checkParagraphFadeOut();
          this.syncRafId = requestAnimationFrame(tick);
        };
        this.syncRafId = requestAnimationFrame(tick);
      };
      this.startSyncLoopFn = startSyncLoop;

      const checkParagraphFadeOut = () => {
        if (
          !request.isParagraphEnd ||
          paragraphFadeOutTriggered ||
          this.isPausedState ||
          this.isFadingOutToPause
        ) {
          return;
        }
        const remainingMs = getRemainingWallClockMs(
          audio.currentTime,
          audio.duration,
          audio.playbackRate
        );
        if (remainingMs === null) return;
        const totalWallMs = (audio.duration * 1000) / Math.max(0.5, audio.playbackRate);
        const fadePlan = computeParagraphFadePlan(
          totalWallMs,
          Boolean(request.isParagraphStart),
          true
        );
        if (fadePlan.fadeOutMs > 0 && remainingMs <= fadePlan.fadeOutMs + 15) {
          paragraphFadeOutTriggered = true;
          this.isFadingOutForParagraphEnd = true;
          this.fadeController.fadeTo({
            toVolume: 0,
            durationMs: Math.max(40, Math.min(fadePlan.fadeOutMs, remainingMs)),
            onComplete: () => {
              if (token !== this.sessionToken) return;
              this.isFadingOutForParagraphEnd = false;
            },
          });
        }
      };

      audio.onloadedmetadata = () => {
        if (token !== this.sessionToken || this.activeAudio !== audio) return;
        readDurationMs();
        applyPendingSeek();
      };

      audio.onplaying = () => {
        if (token !== this.sessionToken || this.activeAudio !== audio) return;
        applyPendingSeek();
        if (!hasStarted) {
          hasStarted = true;
          callbacks.onBoundaryModeChange?.(hasRealWordTimestamps ? 'word' : 'sentence');
          if (hasRealWordTimestamps) {
            callbacks.onAlignmentReady?.(verifiedAlignmentWords, 'word');
          }

          if (
            request.isParagraphStart &&
            !paragraphFadeInStarted &&
            !this.isPausedState &&
            !this.isFadingOutToPause
          ) {
            paragraphFadeInStarted = true;
            const durationMs = readDurationMs();
            const totalWallMs =
              durationMs > 0
                ? durationMs / Math.max(0.5, audio.playbackRate)
                : 0;
            const fadePlan = computeParagraphFadePlan(
              totalWallMs,
              true,
              Boolean(request.isParagraphEnd)
            );
            if (fadePlan.fadeInMs > 0) {
              this.fadeController.fadeTo({
                fromVolume: 0,
                toVolume: this.targetVolume,
                durationMs: fadePlan.fadeInMs,
              });
            } else {
              audio.volume = this.targetVolume;
            }
          }

          const durationMs = readDurationMs();
          callbacks.onStart?.(durationMs > 0 ? durationMs : undefined);

          // Schedule bounded, ordered background lookahead ONLY after current sentence starts playing cleanly.
          if (!this.isPausedState) {
            if (prefetchCandidates.length > 0) {
              this.prefetchInBackground(prefetchCandidates, voiceId, docId, request.preprocessing);
            } else {
              this.prefetchQueue.cancelAll(false);
            }
          }
        }
        emitTimeUpdate(true);
        handleRealTimestampSync();
        startSyncLoop();
      };

      audio.ontimeupdate = () => {
        if (token !== this.sessionToken || this.activeAudio !== audio) return;
        if (audio.paused || audio.ended) return;
        emitTimeUpdate(true);
        handleRealTimestampSync();
        checkParagraphFadeOut();
      };

      audio.onseeked = () => {
        if (token !== this.sessionToken || this.activeAudio !== audio) return;
        emitTimeUpdate(true);
        handleRealTimestampSync(true);
      };

      audio.onended = () => {
        if (token !== this.sessionToken) return;
        this.stopSyncLoop();
        const durationMs = readDurationMs();
        emitTimeUpdate(true);
        this.isFadingOutForParagraphEnd = false;
        if (this.isPausedState || this.isFadingOutToPause) {
          this.isFadingOutToPause = false;
          this.endedDuringPause = true;
          this.cleanupAudio();
          return;
        }
        const onEnd = this.pendingOnEnd;
        this.pendingOnEnd = null;
        this.cleanupAudio();
        onEnd?.(durationMs > 0 ? durationMs : undefined);
      };

      audio.onerror = () => {
        if (token !== this.sessionToken) return;
        this.pendingOnEnd = null;
        this.cleanupAudio();
        callbacks.onError?.('Failed to decode WAV audio from local Piper TTS server.');
      };

      applyPendingSeek();
      if (this.isPausedState || token !== this.sessionToken) return;
      await audio.play();
    } catch (err) {
      if (token !== this.sessionToken) return;
      if (err instanceof DOMException && err.name === 'AbortError') return;
      this.pendingOnEnd = null;
      this.cleanupAudio();
      const msg =
        err instanceof Error
          ? err.message
          : 'Unable to reach local Piper TTS server at http://127.0.0.1:8000.';
      callbacks.onError?.(msg);
    }
  }

  async previewVoice(
    voiceId: string,
    rate: number,
    volume: number,
    options?: {
      pitch?: number;
      styleId?: NarrationStyleId;
      stylePrompt?: string;
      sampleText?: string;
    }
  ): Promise<void> {
    const sampleText =
      options?.sampleText ??
      'Welcome to SmartPDF. Reading aloud locally with your offline Piper voice.';
    await new Promise<void>((resolve, reject) => {
      void this.speak(
        {
          text: sampleText,
          rate,
          volume,
          voiceId,
        },
        {
          onEnd: () => resolve(),
          onError: (msg) => reject(new Error(msg)),
        }
      );
    });
  }
}
