import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildDefaultAudioFilename,
  createAudioFolder,
  DEFAULT_AUDIO_FOLDER,
  deleteAudioFolder,
  filterAudioClips,
  loadAudioFolders,
  parseWavDurationFromBytes,
  renameAudioFolder,
  sanitizeAudioFilename,
  sanitizeDownloadFilename,
  type FilterableAudioItem,
} from './audioLibraryUtils';

test('audio filename sanitization & WAV duration byte parsing', () => {
  assert.equal(sanitizeAudioFilename('My Recording: Test?'), 'My Recording Test .wav'.replace(' .wav', '.wav'));
  assert.equal(sanitizeAudioFilename('intro-note.wav'), 'intro-note.wav');
  assert.equal(sanitizeAudioFilename('   ', 'fallback-clip'), 'fallback-clip.wav');
  assert.equal(sanitizeDownloadFilename('../bad:name/bundle', '.zip', 'export'), '.. bad name bundle.zip');
  assert.equal(sanitizeDownloadFilename('bundle.ZIP', '.zip'), 'bundle.ZIP');

  const generated = buildDefaultAudioFilename('Welcome to Piper Studio!', 'en_US-lessac-medium', Date.UTC(2026, 10, 28));
  assert.ok(generated.startsWith('welcome-to-piper-studio-20261128'));
  assert.ok(generated.endsWith('.wav'));

  // Build valid 16-bit mono PCM WAV header for 1.5s @ 22050 Hz
  const sampleRate = 22050;
  const dataBytes = Math.round(sampleRate * 1.5) * 2;
  const bytes = new Uint8Array(44 + dataBytes);
  const view = new DataView(bytes.buffer);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  assert.equal(parseWavDurationFromBytes(bytes), 1.5);
});

test('audio folder CRUD manages offline folder list cleanly', () => {
  const store = new Map<string, string>();
  const prevLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  };

  try {
    assert.deepEqual(loadAudioFolders(), [DEFAULT_AUDIO_FOLDER]);
    assert.deepEqual(createAudioFolder('Lectures'), [DEFAULT_AUDIO_FOLDER, 'Lectures']);
    assert.deepEqual(createAudioFolder('Research'), [DEFAULT_AUDIO_FOLDER, 'Lectures', 'Research']);
    assert.deepEqual(renameAudioFolder('Lectures', 'Course Notes'), [
      DEFAULT_AUDIO_FOLDER,
      'Course Notes',
      'Research',
    ]);
    // Default folder cannot be deleted
    assert.deepEqual(deleteAudioFolder(DEFAULT_AUDIO_FOLDER), [
      DEFAULT_AUDIO_FOLDER,
      'Course Notes',
      'Research',
    ]);
    assert.deepEqual(deleteAudioFolder('Course Notes'), [DEFAULT_AUDIO_FOLDER, 'Research']);
  } finally {
    (globalThis as { localStorage?: unknown }).localStorage = prevLocalStorage;
  }
});

test('filterAudioClips filters by text, filename, voice, folder, and date cleanly', () => {
  const now = new Date(2026, 10, 28, 15, 0, 0).getTime();
  const clips: FilterableAudioItem[] = [
    {
      cacheKey: 'k1',
      voiceId: 'en_US-lessac-medium',
      displayName: 'abstract-summary.wav',
      sourceText: 'Neural speech synthesis summary.',
      folder: 'Research',
      createdAt: new Date(2026, 10, 28, 10, 0, 0).getTime(),
    },
    {
      cacheKey: 'k2',
      voiceId: 'en_GB-alba-medium',
      displayName: 'chapter-two.wav',
      sourceText: 'British narrator reading chapter two.',
      folder: 'Audiobooks',
      createdAt: new Date(2026, 10, 20, 12, 0, 0).getTime(),
    },
    {
      cacheKey: 'k3',
      voiceId: 'en_US-lessac-medium',
      displayName: 'archive-note.wav',
      sourceText: 'Old note from October.',
      folder: 'General',
      createdAt: new Date(2026, 9, 10, 12, 0, 0).getTime(),
    },
  ];

  // Filename search
  assert.deepEqual(
    filterAudioClips(clips, { searchQuery: 'chapter-two', now }).map((c) => c.cacheKey),
    ['k2']
  );

  // Text search + voice filter
  assert.deepEqual(
    filterAudioClips(clips, {
      searchQuery: 'neural',
      voiceFilter: 'en_US-lessac-medium',
      now,
    }).map((c) => c.cacheKey),
    ['k1']
  );

  // Folder filter
  assert.deepEqual(
    filterAudioClips(clips, { folderFilter: 'Audiobooks', now }).map((c) => c.cacheKey),
    ['k2']
  );

  // Today vs 7d vs 30d vs explicit custom date
  assert.deepEqual(
    filterAudioClips(clips, { dateFilter: 'today', now }).map((c) => c.cacheKey),
    ['k1']
  );
  assert.deepEqual(
    filterAudioClips(clips, { dateFilter: '7d', now }).map((c) => c.cacheKey),
    ['k1']
  );
  assert.deepEqual(
    filterAudioClips(clips, { dateFilter: '30d', now }).map((c) => c.cacheKey),
    ['k1', 'k2']
  );
  assert.deepEqual(
    filterAudioClips(clips, { dateFilter: 'custom', customDate: '2026-11-20', now }).map(
      (c) => c.cacheKey
    ),
    ['k2']
  );
});
