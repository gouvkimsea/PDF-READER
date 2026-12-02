import type {
  BookmarkItem,
  ChapterItem,
  PageTextModel,
  ReadingNoteItem,
  ReadingPositionState,
  StoredDocumentMeta,
  StoredDocumentRecord,
  UserPreferences,
} from '../types';
import { buildThumbnailCacheKey } from './viewportWindow';

const DB_NAME = 'SmartPDF_Studio_DB';
const DB_VERSION = 2;
const STORE_DOCS = 'documents';
const STORE_POSITIONS = 'readingPositions';
const STORE_BOOKMARKS = 'bookmarks';
const STORE_NOTES = 'notes';
const STORE_AUDIO_CACHE = 'audioCache';
const STORE_EXTRACTED_TEXT = 'extractedText';
const STORE_THUMBNAILS = 'thumbnails';
const STORE_PREFERENCES = 'preferences';

const PREFS_KEY = 'smartpdf_user_preferences_v1';
const LAST_DOC_KEY = 'smartpdf_last_doc_id_v1';

export const DEFAULT_SPOKEN_CONTENT_PREFERENCES = {
  includeHeadings: true,
  includeBody: true,
  includeTables: true,
  includeFootnotes: false,
  includeHeadersFooters: false,
  mathExpressions: true,
  abbreviations: true,
};

export const DEFAULT_PREFERENCES: UserPreferences = {
  theme: 'light',
  speed: 1.0,
  volume: 1.0,
  pitch: 0.98,
  ttsProvider: 'piper',
  userChosenProvider: false,
  allowExternalTtsProviders: false,
  narrationStyle: 'audiobook',
  selectedBrowserVoiceURI: '',
  selectedPiperVoice: 'en_US-lessac-medium',
  selectedAiVoice: 'Kore',
  languageFilter: 'all',
  genderFilter: 'all',
  voiceSelectionMode: 'auto',
  autoPageNavigation: true,
  spokenContent: { ...DEFAULT_SPOKEN_CONTENT_PREFERENCES },
};

let dbPromise: Promise<IDBDatabase> | null = null;

function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is unavailable in this browser environment.'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_DOCS)) {
        db.createObjectStore(STORE_DOCS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_POSITIONS)) {
        db.createObjectStore(STORE_POSITIONS, { keyPath: 'docId' });
      }
      if (!db.objectStoreNames.contains(STORE_BOOKMARKS)) {
        const store = db.createObjectStore(STORE_BOOKMARKS, { keyPath: 'id' });
        store.createIndex('byDocId', 'docId', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_NOTES)) {
        const store = db.createObjectStore(STORE_NOTES, { keyPath: 'id' });
        store.createIndex('byDocId', 'docId', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_AUDIO_CACHE)) {
        db.createObjectStore(STORE_AUDIO_CACHE, { keyPath: 'cacheKey' });
      }
      if (!db.objectStoreNames.contains(STORE_EXTRACTED_TEXT)) {
        db.createObjectStore(STORE_EXTRACTED_TEXT, { keyPath: 'docId' });
      }
      if (!db.objectStoreNames.contains(STORE_THUMBNAILS)) {
        const store = db.createObjectStore(STORE_THUMBNAILS, { keyPath: 'cacheKey' });
        store.createIndex('byDocId', 'docId', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_PREFERENCES)) {
        db.createObjectStore(STORE_PREFERENCES, { keyPath: 'key' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Failed to open IndexedDB.'));
  });
  return dbPromise;
}

function reqToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed.'));
  });
}

const VALID_TTS_PROVIDERS = ['browser', 'piper', 'gemini'] as const;
const VALID_NARRATION_STYLES = ['audiobook', 'conversational', 'documentary', 'academic'] as const;
const VALID_VOICE_GENDERS = ['all', 'female', 'male'] as const;

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function clampFiniteNumber(value: unknown, min: number, max: number, fallback: number): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function pickAllowedValue<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T
): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

export function normalizeLoadedPreferences(rawParsed: unknown): UserPreferences {
  const parsed = asPlainRecord(rawParsed);
  if (!parsed) {
    return {
      ...DEFAULT_PREFERENCES,
      spokenContent: { ...DEFAULT_SPOKEN_CONTENT_PREFERENCES },
    };
  }

  const allowExternal = parsed.allowExternalTtsProviders === true;
  const userChosenProvider = parsed.userChosenProvider === true;
  let provider = pickAllowedValue(
    parsed.ttsProvider,
    VALID_TTS_PROVIDERS,
    DEFAULT_PREFERENCES.ttsProvider
  );
  // Always make local Piper the automatic default unless the user explicitly chose another local/allowed provider.
  if (!userChosenProvider) {
    provider = 'piper';
  }
  if (!allowExternal && provider === 'gemini') {
    provider = 'piper';
  }

  const rawSpoken = asPlainRecord(parsed.spokenContent);

  return {
    theme: parsed.theme === 'dark' ? 'dark' : 'light',
    speed: clampFiniteNumber(parsed.speed, 0.25, 3.0, DEFAULT_PREFERENCES.speed),
    volume: clampFiniteNumber(parsed.volume, 0.0, 1.0, DEFAULT_PREFERENCES.volume),
    pitch: clampFiniteNumber(parsed.pitch, 0.5, 2.0, DEFAULT_PREFERENCES.pitch),
    ttsProvider: provider,
    userChosenProvider,
    allowExternalTtsProviders: allowExternal,
    narrationStyle: pickAllowedValue(
      parsed.narrationStyle,
      VALID_NARRATION_STYLES,
      DEFAULT_PREFERENCES.narrationStyle
    ),
    selectedBrowserVoiceURI:
      typeof parsed.selectedBrowserVoiceURI === 'string'
        ? parsed.selectedBrowserVoiceURI.slice(0, 240)
        : DEFAULT_PREFERENCES.selectedBrowserVoiceURI,
    selectedPiperVoice:
      typeof parsed.selectedPiperVoice === 'string' && parsed.selectedPiperVoice.trim()
        ? parsed.selectedPiperVoice.trim().slice(0, 120)
        : DEFAULT_PREFERENCES.selectedPiperVoice,
    selectedAiVoice:
      typeof parsed.selectedAiVoice === 'string' && parsed.selectedAiVoice.trim()
        ? parsed.selectedAiVoice.trim().slice(0, 64)
        : DEFAULT_PREFERENCES.selectedAiVoice,
    languageFilter:
      typeof parsed.languageFilter === 'string' && parsed.languageFilter.trim()
        ? parsed.languageFilter.trim().slice(0, 32)
        : DEFAULT_PREFERENCES.languageFilter,
    genderFilter: pickAllowedValue(
      parsed.genderFilter,
      VALID_VOICE_GENDERS,
      DEFAULT_PREFERENCES.genderFilter
    ),
    voiceSelectionMode: parsed.voiceSelectionMode === 'manual' ? 'manual' : 'auto',
    autoPageNavigation:
      typeof parsed.autoPageNavigation === 'boolean' ? parsed.autoPageNavigation : true,
    spokenContent: {
      includeHeadings:
        typeof rawSpoken?.includeHeadings === 'boolean'
          ? rawSpoken.includeHeadings
          : DEFAULT_SPOKEN_CONTENT_PREFERENCES.includeHeadings,
      includeBody:
        typeof rawSpoken?.includeBody === 'boolean'
          ? rawSpoken.includeBody
          : DEFAULT_SPOKEN_CONTENT_PREFERENCES.includeBody,
      includeTables:
        typeof rawSpoken?.includeTables === 'boolean'
          ? rawSpoken.includeTables
          : DEFAULT_SPOKEN_CONTENT_PREFERENCES.includeTables,
      includeFootnotes:
        typeof rawSpoken?.includeFootnotes === 'boolean'
          ? rawSpoken.includeFootnotes
          : DEFAULT_SPOKEN_CONTENT_PREFERENCES.includeFootnotes,
      includeHeadersFooters:
        typeof rawSpoken?.includeHeadersFooters === 'boolean'
          ? rawSpoken.includeHeadersFooters
          : DEFAULT_SPOKEN_CONTENT_PREFERENCES.includeHeadersFooters,
      mathExpressions:
        typeof rawSpoken?.mathExpressions === 'boolean'
          ? rawSpoken.mathExpressions
          : DEFAULT_SPOKEN_CONTENT_PREFERENCES.mathExpressions,
      abbreviations:
        typeof rawSpoken?.abbreviations === 'boolean'
          ? rawSpoken.abbreviations
          : DEFAULT_SPOKEN_CONTENT_PREFERENCES.abbreviations,
    },
  };
}

export function loadPreferences(): UserPreferences {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return { ...DEFAULT_PREFERENCES, spokenContent: { ...DEFAULT_SPOKEN_CONTENT_PREFERENCES } };
    const parsed: unknown = JSON.parse(raw);
    return normalizeLoadedPreferences(parsed);
  } catch {
    return { ...DEFAULT_PREFERENCES, spokenContent: { ...DEFAULT_SPOKEN_CONTENT_PREFERENCES } };
  }
}

export async function loadPreferencesFromDB(): Promise<UserPreferences | null> {
  try {
    const db = await openDB();
    const tx = db.transaction(STORE_PREFERENCES, 'readonly');
    const row = await reqToPromise<{ key: string; value: Partial<UserPreferences> } | undefined>(
      tx.objectStore(STORE_PREFERENCES).get('userPreferences')
    );
    if (!row?.value) return null;
    return normalizeLoadedPreferences(row.value);
  } catch {
    return null;
  }
}

export function savePreferences(prefs: UserPreferences): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore quota errors in private browsing
  }
  void openDB()
    .then((db) => {
      const tx = db.transaction(STORE_PREFERENCES, 'readwrite');
      tx.objectStore(STORE_PREFERENCES).put({ key: 'userPreferences', value: prefs });
    })
    .catch(() => {
      // Non-fatal IndexedDB preference mirror error
    });
}

export function getLastOpenedDocId(): string | null {
  try {
    return localStorage.getItem(LAST_DOC_KEY);
  } catch {
    return null;
  }
}

export function setLastOpenedDocId(docId: string | null): void {
  try {
    if (docId) {
      localStorage.setItem(LAST_DOC_KEY, docId);
    } else {
      localStorage.removeItem(LAST_DOC_KEY);
    }
  } catch {
    // Ignore storage errors
  }
}

export async function saveDocument(record: StoredDocumentRecord): Promise<void> {
  const db = await openDB();
  const tx = db.transaction(STORE_DOCS, 'readwrite');
  tx.objectStore(STORE_DOCS).put(record);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function updateDocumentMeta(
  id: string,
  patch: Partial<Omit<StoredDocumentRecord, 'id'>>
): Promise<void> {
  const existing = await getDocumentById(id);
  if (!existing) return;
  await saveDocument({ ...existing, ...patch });
}

export async function getDocumentById(id: string): Promise<StoredDocumentRecord | null> {
  const db = await openDB();
  const tx = db.transaction(STORE_DOCS, 'readonly');
  const res = await reqToPromise<StoredDocumentRecord | undefined>(tx.objectStore(STORE_DOCS).get(id));
  return res ?? null;
}

export async function listDocumentMetas(): Promise<StoredDocumentMeta[]> {
  const db = await openDB();
  const tx = db.transaction(STORE_DOCS, 'readonly');
  const all = await reqToPromise<StoredDocumentRecord[]>(tx.objectStore(STORE_DOCS).getAll());
  return all
    .map(({ pdfBytes: _ignored, ...meta }) => meta)
    .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt);
}

export async function deleteDocument(id: string): Promise<void> {
  const db = await openDB();
  const tx = db.transaction(
    [
      STORE_DOCS,
      STORE_POSITIONS,
      STORE_BOOKMARKS,
      STORE_NOTES,
      STORE_EXTRACTED_TEXT,
      STORE_THUMBNAILS,
    ],
    'readwrite'
  );
  tx.objectStore(STORE_DOCS).delete(id);
  tx.objectStore(STORE_POSITIONS).delete(id);
  tx.objectStore(STORE_EXTRACTED_TEXT).delete(id);

  // Clean associated bookmarks, notes, and cached thumbnails
  const bmIndex = tx.objectStore(STORE_BOOKMARKS).index('byDocId');
  const bmKeys = await reqToPromise<IDBValidKey[]>(bmIndex.getAllKeys(id));
  for (const k of bmKeys) tx.objectStore(STORE_BOOKMARKS).delete(k);

  const noteIndex = tx.objectStore(STORE_NOTES).index('byDocId');
  const noteKeys = await reqToPromise<IDBValidKey[]>(noteIndex.getAllKeys(id));
  for (const k of noteKeys) tx.objectStore(STORE_NOTES).delete(k);

  const thumbIndex = tx.objectStore(STORE_THUMBNAILS).index('byDocId');
  const thumbKeys = await reqToPromise<IDBValidKey[]>(thumbIndex.getAllKeys(id));
  for (const k of thumbKeys) tx.objectStore(STORE_THUMBNAILS).delete(k);

  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export const EXTRACTION_CACHE_VERSION = 4;

export interface StoredExtractedTextRecord {
  docId: string;
  schemaVersion?: number;
  pageCount: number;
  hasAnyExtractableText: boolean;
  pages: PageTextModel[];
  chapters: ChapterItem[];
  updatedAt: number;
}

export async function getCachedExtractedText(
  docId: string
): Promise<StoredExtractedTextRecord | null> {
  try {
    const db = await openDB();
    const tx = db.transaction(STORE_EXTRACTED_TEXT, 'readonly');
    const row = await reqToPromise<StoredExtractedTextRecord | undefined>(
      tx.objectStore(STORE_EXTRACTED_TEXT).get(docId)
    );
    return row ?? null;
  } catch {
    return null;
  }
}

export async function saveCachedExtractedText(record: StoredExtractedTextRecord): Promise<void> {
  try {
    const db = await openDB();
    const tx = db.transaction(STORE_EXTRACTED_TEXT, 'readwrite');
    tx.objectStore(STORE_EXTRACTED_TEXT).put(record);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Non-fatal IndexedDB cache write error
  }
}

export interface CachedThumbnailRecord {
  cacheKey: string;
  docId: string;
  pageNumber: number;
  dataUrl: string;
  updatedAt: number;
}

export async function getCachedThumbnail(
  docId: string,
  pageNumber: number
): Promise<string | null> {
  try {
    const db = await openDB();
    const tx = db.transaction(STORE_THUMBNAILS, 'readonly');
    const row = await reqToPromise<CachedThumbnailRecord | undefined>(
      tx.objectStore(STORE_THUMBNAILS).get(buildThumbnailCacheKey(docId, pageNumber))
    );
    return row?.dataUrl ?? null;
  } catch {
    return null;
  }
}

export async function putCachedThumbnail(
  docId: string,
  pageNumber: number,
  dataUrl: string
): Promise<void> {
  try {
    const db = await openDB();
    const tx = db.transaction(STORE_THUMBNAILS, 'readwrite');
    const record: CachedThumbnailRecord = {
      cacheKey: buildThumbnailCacheKey(docId, pageNumber),
      docId,
      pageNumber,
      dataUrl,
      updatedAt: Date.now(),
    };
    tx.objectStore(STORE_THUMBNAILS).put(record);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Non-fatal thumbnail cache quota error
  }
}

export async function saveReadingPosition(state: ReadingPositionState): Promise<void> {
  const db = await openDB();
  const tx = db.transaction(STORE_POSITIONS, 'readwrite');
  tx.objectStore(STORE_POSITIONS).put(state);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function getReadingPosition(docId: string): Promise<ReadingPositionState | null> {
  const db = await openDB();
  const tx = db.transaction(STORE_POSITIONS, 'readonly');
  const res = await reqToPromise<ReadingPositionState | undefined>(
    tx.objectStore(STORE_POSITIONS).get(docId)
  );
  return res ?? null;
}

export async function listAllReadingPositions(): Promise<Record<string, ReadingPositionState>> {
  const db = await openDB();
  const tx = db.transaction(STORE_POSITIONS, 'readonly');
  const all = await reqToPromise<ReadingPositionState[]>(tx.objectStore(STORE_POSITIONS).getAll());
  const map: Record<string, ReadingPositionState> = {};
  for (const item of all) {
    map[item.docId] = item;
  }
  return map;
}

export async function listBookmarks(docId: string): Promise<BookmarkItem[]> {
  const db = await openDB();
  const tx = db.transaction(STORE_BOOKMARKS, 'readonly');
  const index = tx.objectStore(STORE_BOOKMARKS).index('byDocId');
  const items = await reqToPromise<BookmarkItem[]>(index.getAll(docId));
  return items.sort((a, b) => a.page - b.page || b.createdAt - a.createdAt);
}

export async function saveBookmark(item: BookmarkItem): Promise<void> {
  const db = await openDB();
  const tx = db.transaction(STORE_BOOKMARKS, 'readwrite');
  tx.objectStore(STORE_BOOKMARKS).put(item);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function deleteBookmark(id: string): Promise<void> {
  const db = await openDB();
  const tx = db.transaction(STORE_BOOKMARKS, 'readwrite');
  tx.objectStore(STORE_BOOKMARKS).delete(id);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function listNotes(docId: string): Promise<ReadingNoteItem[]> {
  const db = await openDB();
  const tx = db.transaction(STORE_NOTES, 'readonly');
  const index = tx.objectStore(STORE_NOTES).index('byDocId');
  const items = await reqToPromise<ReadingNoteItem[]>(index.getAll(docId));
  return items.sort((a, b) => b.createdAt - a.createdAt);
}

export async function saveNote(item: ReadingNoteItem): Promise<void> {
  const db = await openDB();
  const tx = db.transaction(STORE_NOTES, 'readwrite');
  tx.objectStore(STORE_NOTES).put(item);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function deleteNote(id: string): Promise<void> {
  const db = await openDB();
  const tx = db.transaction(STORE_NOTES, 'readwrite');
  tx.objectStore(STORE_NOTES).delete(id);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export interface CachedAudioClip {
  cacheKey: string;
  provider: string;
  voiceId: string;
  modelVersion?: string;
  settingsSignature?: string;
  sourceText?: string;
  displayName?: string;
  folder?: string;
  durationSec?: number;
  pinned?: boolean;
  alignmentMode?: 'piper-phoneme-duration' | 'sentence-only';
  wordTimestamps?: Array<{
    startMs: number;
    endMs: number;
    charStart: number;
    charEnd: number;
  }>;
  mimeType: string;
  blob: Blob;
  sizeBytes?: number;
  createdAt: number;
  expiresAt?: number;
  lastAccessedAt?: number;
}

export interface AudioCacheMatchCriteria {
  provider?: string;
  voiceId?: string;
  modelVersion?: string;
  settingsSignature?: string;
}

export interface AudioCacheStatsSummary {
  count: number;
  totalBytes: number;
}

export const DEFAULT_AUDIO_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_AUDIO_CACHE_ENTRIES = 200;
export const MAX_AUDIO_CACHE_BYTES = 48 * 1024 * 1024;

function readBlobSliceBytes(blob: Blob, start: number, end: number): Promise<Uint8Array> {
  const slice = blob.slice(start, end);
  if (typeof slice.arrayBuffer === 'function') {
    return slice.arrayBuffer().then((buf) => new Uint8Array(buf));
  }
  return Promise.resolve(new Uint8Array(0));
}

export async function isValidWavBlob(
  blob: Blob,
  expectedSizeBytes?: number
): Promise<boolean> {
  if (!blob || blob.size < 4) return false;
  if (
    typeof expectedSizeBytes === 'number' &&
    expectedSizeBytes > 0 &&
    blob.size !== expectedSizeBytes
  ) {
    return false;
  }
  try {
    const header = await readBlobSliceBytes(blob, 0, Math.min(12, blob.size));
    if (header.length < 4) return false;
    const isRiff =
      header[0] === 0x52 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x46;
    if (!isRiff) return false;
    if (blob.size >= 12) {
      const isWave =
        header.length >= 12 &&
        header[8] === 0x57 &&
        header[9] === 0x41 &&
        header[10] === 0x56 &&
        header[11] === 0x45;
      if (!isWave) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function getCachedAudio(
  cacheKey: string,
  expectedMatch?: AudioCacheMatchCriteria
): Promise<CachedAudioClip | null> {
  try {
    const db = await openDB();
    const tx = db.transaction(STORE_AUDIO_CACHE, 'readonly');
    const item = await reqToPromise<CachedAudioClip | undefined>(
      tx.objectStore(STORE_AUDIO_CACHE).get(cacheKey)
    );
    if (!item) return null;

    const now = Date.now();
    const expiresAt = item.expiresAt ?? item.createdAt + DEFAULT_AUDIO_CACHE_TTL_MS;
    if (!item.pinned && now >= expiresAt) {
      void deleteCachedAudioEntry(cacheKey);
      return null;
    }

    if (expectedMatch) {
      if (expectedMatch.provider !== undefined && item.provider !== expectedMatch.provider) {
        return null;
      }
      if (expectedMatch.voiceId !== undefined && item.voiceId !== expectedMatch.voiceId) {
        return null;
      }
      if (
        expectedMatch.modelVersion !== undefined &&
        (item.modelVersion ?? '') !== expectedMatch.modelVersion
      ) {
        return null;
      }
      if (
        expectedMatch.settingsSignature !== undefined &&
        (item.settingsSignature ?? '') !== expectedMatch.settingsSignature
      ) {
        return null;
      }
    }

    const validWav = await isValidWavBlob(item.blob, item.sizeBytes);
    if (!validWav) {
      void deleteCachedAudioEntry(cacheKey);
      return null;
    }

    // Refresh LRU timestamp non-blockingly so hot clips resist eviction
    try {
      const wtx = db.transaction(STORE_AUDIO_CACHE, 'readwrite');
      wtx.objectStore(STORE_AUDIO_CACHE).put({ ...item, lastAccessedAt: now });
    } catch {
      // Non-fatal LRU touch failure
    }

    return item;
  } catch {
    return null;
  }
}

export async function deleteCachedAudioEntry(cacheKey: string): Promise<void> {
  try {
    const db = await openDB();
    const tx = db.transaction(STORE_AUDIO_CACHE, 'readwrite');
    tx.objectStore(STORE_AUDIO_CACHE).delete(cacheKey);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Ignore delete failure
  }
}

export async function putCachedAudio(clip: CachedAudioClip): Promise<void> {
  try {
    if (!(await isValidWavBlob(clip.blob))) {
      return;
    }
    const now = Date.now();
    const normalizedClip: CachedAudioClip = {
      ...clip,
      sizeBytes: clip.sizeBytes ?? clip.blob.size,
      expiresAt: clip.expiresAt ?? clip.createdAt + DEFAULT_AUDIO_CACHE_TTL_MS,
      lastAccessedAt: clip.lastAccessedAt ?? now,
    };
    const db = await openDB();
    const tx = db.transaction(STORE_AUDIO_CACHE, 'readwrite');
    const store = tx.objectStore(STORE_AUDIO_CACHE);
    store.put(normalizedClip);

    const records: Array<{
      cacheKey: string;
      accessAt: number;
      expiresAt: number;
      sizeBytes: number;
      pinned: boolean;
    }> = [];
    await new Promise<void>((resolve, reject) => {
      const cursorReq = store.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) {
          resolve();
          return;
        }
        const val = cursor.value as CachedAudioClip;
        const sizeBytes = val.sizeBytes ?? val.blob?.size ?? 0;
        const expiresAt = val.expiresAt ?? (val.createdAt ?? 0) + DEFAULT_AUDIO_CACHE_TTL_MS;
        if (!val.pinned && now >= expiresAt) {
          cursor.delete();
        } else {
          records.push({
            cacheKey: val.cacheKey,
            accessAt: val.lastAccessedAt ?? val.createdAt ?? 0,
            expiresAt,
            sizeBytes,
            pinned: Boolean(val.pinned),
          });
        }
        cursor.continue();
      };
      cursorReq.onerror = () => reject(cursorReq.error);
    });

    let totalBytes = records.reduce((sum, r) => sum + r.sizeBytes, 0);
    if (records.length > MAX_AUDIO_CACHE_ENTRIES || totalBytes > MAX_AUDIO_CACHE_BYTES) {
      records.sort((a, b) => a.accessAt - b.accessAt);
      let remainingCount = records.length;
      for (const rec of records) {
        if (remainingCount <= MAX_AUDIO_CACHE_ENTRIES && totalBytes <= MAX_AUDIO_CACHE_BYTES) {
          break;
        }
        if (rec.pinned) continue;
        store.delete(rec.cacheKey);
        remainingCount--;
        totalBytes = Math.max(0, totalBytes - rec.sizeBytes);
      }
    }

    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Ignore cache quota errors gracefully
  }
}

export async function purgeExpiredCachedAudio(): Promise<number> {
  try {
    const now = Date.now();
    const db = await openDB();
    const tx = db.transaction(STORE_AUDIO_CACHE, 'readwrite');
    const store = tx.objectStore(STORE_AUDIO_CACHE);
    let purged = 0;
    await new Promise<void>((resolve, reject) => {
      const cursorReq = store.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) {
          resolve();
          return;
        }
        const val = cursor.value as CachedAudioClip;
        const expiresAt = val.expiresAt ?? (val.createdAt ?? 0) + DEFAULT_AUDIO_CACHE_TTL_MS;
        if (!val.pinned && now >= expiresAt) {
          cursor.delete();
          purged++;
        }
        cursor.continue();
      };
      cursorReq.onerror = () => reject(cursorReq.error);
    });
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    return purged;
  } catch {
    return 0;
  }
}

export async function getAudioCacheStats(): Promise<AudioCacheStatsSummary> {
  try {
    const now = Date.now();
    const db = await openDB();
    const tx = db.transaction(STORE_AUDIO_CACHE, 'readonly');
    const store = tx.objectStore(STORE_AUDIO_CACHE);
    let count = 0;
    let totalBytes = 0;
    await new Promise<void>((resolve, reject) => {
      const cursorReq = store.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) {
          resolve();
          return;
        }
        const val = cursor.value as CachedAudioClip;
        const expiresAt = val.expiresAt ?? (val.createdAt ?? 0) + DEFAULT_AUDIO_CACHE_TTL_MS;
        if (val.pinned || now < expiresAt) {
          count++;
          totalBytes += val.sizeBytes ?? val.blob?.size ?? 0;
        }
        cursor.continue();
      };
      cursorReq.onerror = () => reject(cursorReq.error);
    });
    return { count, totalBytes };
  } catch {
    return { count: 0, totalBytes: 0 };
  }
}

export async function clearAllCachedAudio(): Promise<number> {
  try {
    const db = await openDB();
    const tx = db.transaction(STORE_AUDIO_CACHE, 'readwrite');
    const store = tx.objectStore(STORE_AUDIO_CACHE);
    const existingCount = await reqToPromise<number>(store.count());
    store.clear();
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    return existingCount;
  } catch {
    return 0;
  }
}

export async function listCachedAudioEntries(): Promise<CachedAudioClip[]> {
  try {
    const now = Date.now();
    const db = await openDB();
    const tx = db.transaction(STORE_AUDIO_CACHE, 'readonly');
    const store = tx.objectStore(STORE_AUDIO_CACHE);
    const all = await reqToPromise<CachedAudioClip[]>(store.getAll());
    const valid = all
      .filter((item) => {
        const expiresAt = item.expiresAt ?? (item.createdAt ?? 0) + DEFAULT_AUDIO_CACHE_TTL_MS;
        return Boolean(item.pinned) || now < expiresAt;
      })
      .sort((a, b) => (b.lastAccessedAt ?? b.createdAt ?? 0) - (a.lastAccessedAt ?? a.createdAt ?? 0));

    for (const item of valid) {
      if (
        (typeof item.durationSec !== 'number' || item.durationSec <= 0) &&
        item.blob &&
        typeof item.blob.slice === 'function'
      ) {
        try {
          const headerBytes = await readBlobSliceBytes(item.blob, 0, Math.min(44, item.blob.size));
          if (headerBytes.byteLength >= 36) {
            const view = new DataView(
              headerBytes.buffer,
              headerBytes.byteOffset,
              headerBytes.byteLength
            );
            const byteRate = view.getUint32(28, true);
            const dataBytes = Math.max(0, item.blob.size - 44);
            if (byteRate > 0) {
              item.durationSec = Number((dataBytes / byteRate).toFixed(2));
            }
          }
        } catch {
          // Ignore header read errors
        }
      }
    }
    return valid;
  } catch {
    return [];
  }
}

export async function updateCachedAudioMetadata(
  cacheKey: string,
  patch: {
    displayName?: string;
    folder?: string;
    pinned?: boolean;
    durationSec?: number;
  }
): Promise<CachedAudioClip | null> {
  try {
    const db = await openDB();
    const tx = db.transaction(STORE_AUDIO_CACHE, 'readwrite');
    const store = tx.objectStore(STORE_AUDIO_CACHE);
    const existing = await reqToPromise<CachedAudioClip | undefined>(store.get(cacheKey));
    if (!existing) return null;
    const updated: CachedAudioClip = {
      ...existing,
      ...patch,
    };
    store.put(updated);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    return updated;
  } catch {
    return null;
  }
}

export async function reassignAudioFolderInDB(fromFolder: string, toFolder: string): Promise<void> {
  try {
    const db = await openDB();
    const tx = db.transaction(STORE_AUDIO_CACHE, 'readwrite');
    const store = tx.objectStore(STORE_AUDIO_CACHE);
    await new Promise<void>((resolve, reject) => {
      const cursorReq = store.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) {
          resolve();
          return;
        }
        const val = cursor.value as CachedAudioClip;
        if ((val.folder || 'General') === fromFolder) {
          cursor.update({ ...val, folder: toFolder });
        }
        cursor.continue();
      };
      cursorReq.onerror = () => reject(cursorReq.error);
    });
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Ignore folder migration failure
  }
}

export async function getCachedAudioByKeyRaw(cacheKey: string): Promise<CachedAudioClip | null> {
  try {
    const db = await openDB();
    const tx = db.transaction(STORE_AUDIO_CACHE, 'readonly');
    const item = await reqToPromise<CachedAudioClip | undefined>(
      tx.objectStore(STORE_AUDIO_CACHE).get(cacheKey)
    );
    if (!item) return null;
    const now = Date.now();
    const expiresAt = item.expiresAt ?? (item.createdAt ?? 0) + DEFAULT_AUDIO_CACHE_TTL_MS;
    if (now >= expiresAt) return null;
    return item;
  } catch {
    return null;
  }
}

const HISTORY_STORAGE_KEY = 'smartpdf_generation_history_v1';
const MAX_HISTORY_ENTRIES = 250;

/**
 * Validates and bounds untrusted parsed generation history items from localStorage.
 */
export function sanitizeGenerationHistory(
  rawParsed: unknown
): import('../types').GenerationHistoryEntry[] {
  if (!Array.isArray(rawParsed)) {
    return [];
  }
  const results: import('../types').GenerationHistoryEntry[] = [];
  for (const item of rawParsed) {
    const rec = asPlainRecord(item);
    if (!rec || typeof rec.id !== 'string' || !rec.id.trim()) {
      continue;
    }
    const createdAt = clampFiniteNumber(rec.createdAt, 0, Number.MAX_SAFE_INTEGER, 0);
    if (createdAt <= 0) {
      continue;
    }
    results.push({
      id: rec.id.trim().slice(0, 128),
      createdAt,
      source: rec.source === 'reader' ? 'reader' : 'tts',
      ...(typeof rec.documentTitle === 'string' && rec.documentTitle.trim()
        ? { documentTitle: rec.documentTitle.slice(0, 200) }
        : {}),
      ...(typeof rec.pageNumber === 'number' &&
      Number.isFinite(rec.pageNumber) &&
      rec.pageNumber >= 1
        ? { pageNumber: Math.floor(rec.pageNumber) }
        : {}),
      inputText: typeof rec.inputText === 'string' ? rec.inputText : '',
      spokenText: typeof rec.spokenText === 'string' ? rec.spokenText : '',
      voiceId: typeof rec.voiceId === 'string' && rec.voiceId ? rec.voiceId.slice(0, 120) : 'en_US-lessac-medium',
      provider: pickAllowedValue(rec.provider, VALID_TTS_PROVIDERS, 'piper'),
      speed: clampFiniteNumber(rec.speed, 0.25, 3.0, 1.0),
      durationSec: clampFiniteNumber(rec.durationSec, 0, 86_400, 0),
      synthMs: clampFiniteNumber(rec.synthMs, 0, 600_000, 0),
      rtf: clampFiniteNumber(rec.rtf, 0, 1_000, 0),
      cached: Boolean(rec.cached),
      alignmentMode:
        rec.alignmentMode === 'piper-phoneme-duration' ? 'piper-phoneme-duration' : 'sentence-only',
      status: rec.status === 'error' ? 'error' : 'completed',
      ...(typeof rec.errorMessage === 'string' && rec.errorMessage
        ? { errorMessage: rec.errorMessage.slice(0, 400) }
        : {}),
      ...(typeof rec.cacheKey === 'string' && rec.cacheKey
        ? { cacheKey: rec.cacheKey.slice(0, 160) }
        : {}),
    });
    if (results.length >= MAX_HISTORY_ENTRIES) {
      break;
    }
  }
  return results;
}

export function loadGenerationHistory(): import('../types').GenerationHistoryEntry[] {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return sanitizeGenerationHistory(parsed);
  } catch {
    return [];
  }
}

function writeGenerationHistory(entries: import('../types').GenerationHistoryEntry[]): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(entries.slice(0, MAX_HISTORY_ENTRIES)));
  } catch {
    // Ignore storage quota issues
  }
}

export function appendGenerationHistory(
  entry: import('../types').GenerationHistoryEntry
): import('../types').GenerationHistoryEntry[] {
  const existing = loadGenerationHistory().filter((item) => item.id !== entry.id);
  const next = [entry, ...existing].slice(0, MAX_HISTORY_ENTRIES);
  writeGenerationHistory(next);
  return next;
}

export function deleteGenerationHistoryEntry(
  id: string
): import('../types').GenerationHistoryEntry[] {
  const next = loadGenerationHistory().filter((item) => item.id !== id);
  writeGenerationHistory(next);
  return next;
}

export function clearGenerationHistory(): void {
  writeGenerationHistory([]);
}
