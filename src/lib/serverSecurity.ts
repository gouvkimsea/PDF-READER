/**
 * Security and request-validation helpers for the SmartPDF Node/Express server.
 */

export const MAX_OCR_IMAGE_BASE64_CHARS = 14_000_000;
export const MIN_OCR_IMAGE_BASE64_CHARS = 32;
export const MAX_ASSISTANT_QUESTION_CHARS = 2_000;
export const MAX_ASSISTANT_TITLE_CHARS = 160;
export const MAX_ASSISTANT_CONTEXT_CHARS = 28_000;

export const SERVER_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

/**
 * Bounded per-client sliding-window rate limiter that prunes expired timestamps
 * and evicts stale keys before falling back to oldest-bucket eviction.
 */
export class AiSlidingWindowRateLimiter {
  private readonly buckets = new Map<string, number[]>();

  constructor(
    private readonly maxRequests: number = 45,
    private readonly windowMs: number = 60_000,
    private readonly maxBuckets: number = 1_024
  ) {}

  consume(clientKey: string, now: number = Date.now()): RateLimitResult {
    const key = (clientKey || 'local').trim() || 'local';
    const existing = this.buckets.get(key) ?? [];
    const recent = existing.filter((ts) => now - ts < this.windowMs);

    if (recent.length >= this.maxRequests) {
      this.buckets.set(key, recent);
      const oldestTs = recent[0] ?? now;
      const waitMs = Math.max(1_000, this.windowMs - Math.max(0, now - oldestTs));
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.ceil(waitMs / 1_000),
      };
    }

    recent.push(now);
    // Re-insert so insertion order tracks most recently active clients.
    this.buckets.delete(key);
    this.buckets.set(key, recent);
    this.pruneIfNeeded(now);

    return {
      allowed: true,
      remaining: Math.max(0, this.maxRequests - recent.length),
      retryAfterSeconds: 0,
    };
  }

  get bucketCount(): number {
    return this.buckets.size;
  }

  private pruneIfNeeded(now: number): void {
    if (this.buckets.size <= this.maxBuckets) {
      return;
    }

    for (const [k, timestamps] of this.buckets.entries()) {
      if (timestamps.length === 0 || now - timestamps[timestamps.length - 1] >= this.windowMs) {
        this.buckets.delete(k);
      }
    }

    while (this.buckets.size > this.maxBuckets) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey === undefined) break;
      this.buckets.delete(oldestKey);
    }
  }
}

/**
 * Validates a raw base64 image payload from `/api/ai/ocr`, stripping internal whitespace.
 */
export function validateOcrImageBase64(
  raw: unknown,
  maxChars: number = MAX_OCR_IMAGE_BASE64_CHARS
): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const compact = raw.replace(/\s+/g, '');
  if (
    compact.length < MIN_OCR_IMAGE_BASE64_CHARS ||
    compact.length > maxChars ||
    compact.length % 4 !== 0 ||
    !BASE64_PATTERN.test(compact)
  ) {
    return null;
  }
  return compact;
}

export interface SanitizedAssistantInput {
  question: string;
  documentTitle: string;
  contextText: string;
  pageNumber: number;
}

export interface SanitizedTtsInput {
  text: string;
  voiceName: string;
  style: string;
}

const DEFAULT_TTS_STYLE =
  'Warm, expressive human audiobook narrator with natural conversational cadence, gentle pitch contour, subtle breath pauses at punctuation, and zero robotic flatness';

/**
 * Type guard checking whether a parsed JSON body is a non-null plain object.
 */
export function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeSingleLineText(raw: unknown, maxChars: number): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars);
}

/**
 * Sanitizes and validates `/api/ai/tts` request fields.
 */
export function sanitizeTtsInput(
  body: unknown,
  validVoiceIds: ReadonlySet<string>,
  defaultVoice = 'Kore'
): SanitizedTtsInput | null {
  if (!isPlainJsonObject(body)) {
    return null;
  }
  const text = typeof body.text === 'string' ? body.text.trim().slice(0, 2_400) : '';
  if (!text) {
    return null;
  }
  const requestedVoice = typeof body.voiceName === 'string' ? body.voiceName.trim() : defaultVoice;
  const voiceName = validVoiceIds.has(requestedVoice) ? requestedVoice : defaultVoice;
  const style = sanitizeSingleLineText(body.style, 260) || DEFAULT_TTS_STYLE;
  return { text, voiceName, style };
}

/**
 * Sanitizes and bounds user-supplied parameters sent to `/api/ai/assistant`.
 */
export function sanitizeAssistantInput(body: unknown): SanitizedAssistantInput | null {
  if (!isPlainJsonObject(body)) {
    return null;
  }
  const question =
    typeof body.question === 'string'
      ? body.question.trim().slice(0, MAX_ASSISTANT_QUESTION_CHARS)
      : '';
  if (!question) {
    return null;
  }

  const cleanedTitle = sanitizeSingleLineText(body.documentTitle, MAX_ASSISTANT_TITLE_CHARS);

  const contextText =
    typeof body.contextText === 'string'
      ? body.contextText.slice(0, MAX_ASSISTANT_CONTEXT_CHARS)
      : '';

  const rawPage = Number(body.pageNumber);
  const pageNumber = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;

  return {
    question,
    documentTitle: cleanedTitle || 'Document',
    contextText,
    pageNumber,
  };
}

/**
 * Safely extracts non-empty paragraph strings from JSON returned by Gemini OCR.
 */
export function parseOcrParagraphsResponse(rawText: string | undefined | null): string[] {
  const source = (rawText ?? '{"paragraphs":[]}').trim();
  const parsed = JSON.parse(source) as { paragraphs?: unknown };
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.paragraphs)) {
    return [];
  }
  return parsed.paragraphs.map((item) => String(item ?? '').trim()).filter(Boolean);
}

/**
 * Returns the Cache-Control header value for a static production file path, or null to inherit defaults.
 */
export function getStaticCacheControlHeader(filePath: string): string | null {
  const normalized = filePath.replace(/\\/g, '/').toLowerCase();
  if (
    normalized.endsWith('.html') ||
    normalized.endsWith('/sw.js') ||
    normalized.endsWith('/registersw.js') ||
    normalized.endsWith('.webmanifest')
  ) {
    return 'no-cache';
  }
  if (normalized.includes('/assets/')) {
    return 'public, max-age=31536000, immutable';
  }
  return null;
}
