export const DEFAULT_AUDIO_FOLDER = 'General';
const AUDIO_FOLDERS_STORAGE_KEY = 'smartpdf_audio_folders_v1';

export type AudioDateFilter = 'all' | 'today' | '7d' | '30d' | 'custom';

export interface FilterableAudioItem {
  cacheKey: string;
  voiceId: string;
  sourceText?: string;
  displayName?: string;
  folder?: string;
  createdAt: number;
}

function stripUnsafeFilenameChars(raw: string): string {
  return raw.replace(/[<>:"/\\|?*\x00-\x1F]/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Sanitizes a user- or model-derived filename and ensures a safe extension suffix.
 */
export function sanitizeDownloadFilename(
  rawName: string,
  defaultExtension = '.wav',
  fallback = 'download'
): string {
  const ext = defaultExtension.startsWith('.') ? defaultExtension : `.${defaultExtension}`;
  const cleaned = stripUnsafeFilenameChars(rawName);
  const base = cleaned || stripUnsafeFilenameChars(fallback) || 'download';
  return base.toLowerCase().endsWith(ext.toLowerCase()) ? base : `${base}${ext}`;
}

export function sanitizeAudioFilename(rawName: string, fallback = 'piper-speech.wav'): string {
  return sanitizeDownloadFilename(rawName, '.wav', fallback);
}

/**
 * Triggers a browser file download from a Blob with sanitized filename and immediate URL cleanup.
 */
export function triggerBlobDownload(
  blob: Blob,
  filename: string,
  defaultExtension = '.wav'
): void {
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = sanitizeDownloadFilename(filename, defaultExtension);
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function buildDefaultAudioFilename(
  sourceText: string | undefined,
  voiceId: string,
  createdAt: number
): string {
  const words = (sourceText ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 5)
    .join('-');
  const d = new Date(createdAt);
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(
    d.getDate()
  ).padStart(2, '0')}`;
  const base = words || voiceId || 'speech';
  return sanitizeAudioFilename(`${base}-${stamp}.wav`);
}

export function parseWavDurationFromBytes(bytes: Uint8Array): number {
  if (bytes.byteLength < 44) return 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const byteRate = view.getUint32(28, true);
  if (!byteRate || byteRate <= 0) return 0;
  const dataBytes = Math.max(0, bytes.byteLength - 44);
  const sec = dataBytes / byteRate;
  return Number.isFinite(sec) && sec > 0 ? Number(sec.toFixed(2)) : 0;
}

export function sanitizeFolderName(name: string): string {
  return stripUnsafeFilenameChars(name).slice(0, 48);
}

export function loadAudioFolders(): string[] {
  try {
    if (typeof localStorage === 'undefined') return [DEFAULT_AUDIO_FOLDER];
    const raw = localStorage.getItem(AUDIO_FOLDERS_STORAGE_KEY);
    if (!raw) return [DEFAULT_AUDIO_FOLDER];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [DEFAULT_AUDIO_FOLDER];
    const set = new Set<string>([DEFAULT_AUDIO_FOLDER]);
    for (const item of parsed) {
      if (typeof item === 'string') {
        const clean = sanitizeFolderName(item);
        if (clean) set.add(clean);
      }
    }
    return Array.from(set);
  } catch {
    return [DEFAULT_AUDIO_FOLDER];
  }
}

function saveAudioFolders(folders: string[]): string[] {
  const unique = Array.from(
    new Set([DEFAULT_AUDIO_FOLDER, ...folders.map(sanitizeFolderName).filter(Boolean)])
  );
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(AUDIO_FOLDERS_STORAGE_KEY, JSON.stringify(unique));
    }
  } catch {
    // Ignore storage quota errors
  }
  return unique;
}

export function createAudioFolder(name: string): string[] {
  const clean = sanitizeFolderName(name);
  const current = loadAudioFolders();
  if (!clean || current.includes(clean)) return current;
  return saveAudioFolders([...current, clean]);
}

export function renameAudioFolder(oldName: string, newName: string): string[] {
  if (!oldName || oldName === DEFAULT_AUDIO_FOLDER) return loadAudioFolders();
  const cleanNew = sanitizeFolderName(newName);
  if (!cleanNew) return loadAudioFolders();
  const current = loadAudioFolders();
  const next = current.map((f) => (f === oldName ? cleanNew : f));
  return saveAudioFolders(next);
}

export function deleteAudioFolder(name: string): string[] {
  if (!name || name === DEFAULT_AUDIO_FOLDER) return loadAudioFolders();
  const current = loadAudioFolders();
  return saveAudioFolders(current.filter((f) => f !== name));
}

function toLocalYmd(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate()
  ).padStart(2, '0')}`;
}

export function filterAudioClips<T extends FilterableAudioItem>(
  clips: readonly T[],
  options: {
    searchQuery?: string;
    voiceFilter?: string;
    folderFilter?: string;
    dateFilter?: AudioDateFilter;
    customDate?: string;
    now?: number;
  }
): T[] {
  const q = (options.searchQuery ?? '').trim().toLowerCase();
  const voice = options.voiceFilter ?? 'all';
  const folder = options.folderFilter ?? 'all';
  const dateFilter = options.dateFilter ?? 'all';
  const customDate = options.customDate ?? '';
  const now = options.now ?? Date.now();
  const todayStart = new Date(now);
  todayStart.setHours(0, 0, 0, 0);

  return clips.filter((clip) => {
    const clipFolder = clip.folder || DEFAULT_AUDIO_FOLDER;
    if (folder !== 'all' && clipFolder !== folder) return false;
    if (voice !== 'all' && clip.voiceId !== voice) return false;

    if (dateFilter === 'today') {
      if (clip.createdAt < todayStart.getTime()) return false;
    } else if (dateFilter === '7d') {
      if (clip.createdAt < now - 7 * 24 * 60 * 60 * 1000) return false;
    } else if (dateFilter === '30d') {
      if (clip.createdAt < now - 30 * 24 * 60 * 60 * 1000) return false;
    } else if (dateFilter === 'custom' && customDate) {
      if (toLocalYmd(clip.createdAt) !== customDate) return false;
    }

    if (q) {
      const hay = [
        clip.displayName ?? '',
        clip.sourceText ?? '',
        clip.voiceId,
        clipFolder,
        clip.cacheKey,
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}
