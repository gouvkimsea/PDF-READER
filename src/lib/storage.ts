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

export const DEFAULT_PREFERENCES: UserPreferences = {
  theme: 'light',
  speed: 1.0,
  volume: 1.0,
  pitch: 0.98,
  ttsProvider: 'browser',
  userChosenProvider: false,
  narrationStyle: 'audiobook',
  selectedBrowserVoiceURI: '',
  selectedAiVoice: 'Kore',
  languageFilter: 'all',
  genderFilter: 'all',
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

export function loadPreferences(): UserPreferences {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return { ...DEFAULT_PREFERENCES };
    const parsed = JSON.parse(raw) as Partial<UserPreferences>;
    return {
      ...DEFAULT_PREFERENCES,
      ...parsed,
    };
  } catch {
    return { ...DEFAULT_PREFERENCES };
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
    return {
      ...DEFAULT_PREFERENCES,
      ...row.value,
    };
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

export const EXTRACTION_CACHE_VERSION = 3;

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
  mimeType: string;
  blob: Blob;
  createdAt: number;
}

export async function getCachedAudio(cacheKey: string): Promise<CachedAudioClip | null> {
  try {
    const db = await openDB();
    const tx = db.transaction(STORE_AUDIO_CACHE, 'readonly');
    const item = await reqToPromise<CachedAudioClip | undefined>(
      tx.objectStore(STORE_AUDIO_CACHE).get(cacheKey)
    );
    return item ?? null;
  } catch {
    return null;
  }
}

export async function putCachedAudio(clip: CachedAudioClip): Promise<void> {
  try {
    const db = await openDB();
    const tx = db.transaction(STORE_AUDIO_CACHE, 'readwrite');
    tx.objectStore(STORE_AUDIO_CACHE).put(clip);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Ignore cache quota errors gracefully
  }
}
