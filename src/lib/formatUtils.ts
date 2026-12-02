export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatClock(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '0:00';
  const total = Math.floor(sec);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/**
 * Computes an unsigned 32-bit FNV-1a hash over UTF-16 code units.
 */
export function fnv1aHash32(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

const VOICE_MODEL_ID_PATTERN = /^[A-Za-z0-9_.-]{3,80}$/;

/**
 * Validates that a Piper voice identifier contains only safe filename/URL characters.
 */
export function isValidVoiceModelId(voiceId: string): boolean {
  const cleaned = voiceId.trim();
  return Boolean(cleaned) && !cleaned.includes('..') && VOICE_MODEL_ID_PATTERN.test(cleaned);
}
