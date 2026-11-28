import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Download,
  Folder,
  FolderPlus,
  HardDrive,
  Pause,
  Pencil,
  Play,
  RefreshCw,
  Search,
  Send,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { formatBytes, formatClock } from '../../lib/formatUtils';
import {
  buildDefaultAudioFilename,
  createAudioFolder,
  DEFAULT_AUDIO_FOLDER,
  deleteAudioFolder,
  filterAudioClips,
  loadAudioFolders,
  renameAudioFolder,
  sanitizeAudioFilename,
  type AudioDateFilter,
} from '../../lib/audioLibraryUtils';
import {
  deleteCachedAudioEntry,
  listCachedAudioEntries,
  MAX_AUDIO_CACHE_BYTES,
  purgeExpiredCachedAudio,
  reassignAudioFolderInDB,
  updateCachedAudioMetadata,
  type CachedAudioClip,
} from '../../lib/storage';
import type { PiperBackendMetrics } from '../../types';

interface AudioLibrarySectionProps {
  backendMetrics: PiperBackendMetrics | null;
  clearingCache: boolean;
  onClearLocalCache: () => Promise<void>;
  onClearServerCache: (expiredOnly: boolean) => Promise<void>;
  onSendToTts: (clipText: string, voiceId: string) => void;
  onGoToTts: () => void;
  onCacheUpdated: () => void;
}

function formatDuration(sec: number | undefined): string {
  if (!sec || !Number.isFinite(sec) || sec <= 0) return '0.0s';
  if (sec < 60) return `${sec.toFixed(2)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function AudioLibrarySection({
  backendMetrics,
  clearingCache,
  onClearLocalCache,
  onClearServerCache,
  onSendToTts,
  onGoToTts,
  onCacheUpdated,
}: AudioLibrarySectionProps) {
  const [clips, setClips] = useState<CachedAudioClip[]>([]);
  const [folders, setFolders] = useState<string[]>(() => loadAudioFolders());
  const [activeFolder, setActiveFolder] = useState<string>('all');
  const [newFolderName, setNewFolderName] = useState('');
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [renamingFolderName, setRenamingFolderName] = useState<string | null>(null);
  const [renameFolderInput, setRenameFolderInput] = useState('');

  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [voiceFilter, setVoiceFilter] = useState('all');
  const [dateFilter, setDateFilter] = useState<AudioDateFilter>('all');
  const [customDate, setCustomDate] = useState('');

  const [editingClipKey, setEditingClipKey] = useState<string | null>(null);
  const [editFilenameInput, setEditFilenameInput] = useState('');

  const [activeClipKey, setActiveClipKey] = useState<string | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTimeSec, setCurrentTimeSec] = useState(0);
  const [durationSec, setDurationSec] = useState(0);

  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const activeUrlRef = useRef<string | null>(null);

  const refreshClips = useCallback(async () => {
    setLoading(true);
    try {
      const items = await listCachedAudioEntries();
      // Merge any custom folder tags found on IndexedDB records cleanly
      let nextFolders = loadAudioFolders();
      for (const item of items) {
        if (item.folder && !nextFolders.includes(item.folder)) {
          nextFolders = createAudioFolder(item.folder);
        }
      }
      setFolders(nextFolders);
      setClips(items);
    } catch {
      setErrorMsg('Unable to read local IndexedDB audio library.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshClips();
    return () => {
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current.src = '';
      }
      if (activeUrlRef.current) {
        URL.revokeObjectURL(activeUrlRef.current);
        activeUrlRef.current = null;
      }
    };
  }, [refreshClips]);

  const voiceOptions = useMemo(() => {
    const set = new Set<string>();
    for (const c of clips) {
      if (c.voiceId) set.add(c.voiceId);
    }
    return Array.from(set).sort();
  }, [clips]);

  const folderCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const f of folders) map.set(f, 0);
    for (const c of clips) {
      const f = c.folder || DEFAULT_AUDIO_FOLDER;
      map.set(f, (map.get(f) ?? 0) + 1);
    }
    return map;
  }, [clips, folders]);

  const filteredClips = useMemo(
    () =>
      filterAudioClips(clips, {
        searchQuery,
        voiceFilter,
        folderFilter: activeFolder,
        dateFilter,
        customDate,
      }),
    [clips, searchQuery, voiceFilter, activeFolder, dateFilter, customDate]
  );

  const totalLocalBytes = useMemo(
    () => clips.reduce((sum, c) => sum + (c.sizeBytes ?? c.blob?.size ?? 0), 0),
    [clips]
  );

  const activeClip = useMemo(
    () => clips.find((c) => c.cacheKey === activeClipKey) ?? null,
    [clips, activeClipKey]
  );

  const handlePlayToggle = async (clip: CachedAudioClip) => {
    const audio = audioRef.current;
    if (!audio) return;
    setErrorMsg(null);

    if (activeClipKey === clip.cacheKey) {
      if (audio.paused) {
        try {
          await audio.play();
          setIsPlaying(true);
        } catch {
          setErrorMsg('Browser blocked playback or WAV clip could not be played.');
        }
      } else {
        audio.pause();
        setIsPlaying(false);
      }
      return;
    }

    if (activeUrlRef.current) {
      URL.revokeObjectURL(activeUrlRef.current);
    }
    const url = URL.createObjectURL(clip.blob);
    activeUrlRef.current = url;
    audio.src = url;
    setActiveClipKey(clip.cacheKey);
    setCurrentTimeSec(0);
    setDurationSec(clip.durationSec ?? 0);

    try {
      await audio.play();
      setIsPlaying(true);
    } catch {
      setIsPlaying(false);
      setErrorMsg('Unable to play WAV audio clip locally.');
    }
  };

  const handleStopPlayer = () => {
    const audio = audioRef.current;
    if (audio) {
      audio.pause();
      audio.currentTime = 0;
    }
    setCurrentTimeSec(0);
    setIsPlaying(false);
  };

  const handleDownloadClip = (clip: CachedAudioClip) => {
    const filename =
      clip.displayName || buildDefaultAudioFilename(clip.sourceText, clip.voiceId, clip.createdAt);
    const url = URL.createObjectURL(clip.blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = sanitizeAudioFilename(filename);
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const handleDeleteClip = async (cacheKey: string) => {
    if (activeClipKey === cacheKey && audioRef.current) {
      audioRef.current.pause();
      audioRef.current.src = '';
      setActiveClipKey(null);
      setIsPlaying(false);
    }
    await deleteCachedAudioEntry(cacheKey);
    await refreshClips();
    onCacheUpdated();
  };

  const handleRenameClipSubmit = async (clip: CachedAudioClip) => {
    const fallback = buildDefaultAudioFilename(clip.sourceText, clip.voiceId, clip.createdAt);
    const cleaned = sanitizeAudioFilename(editFilenameInput, fallback);
    await updateCachedAudioMetadata(clip.cacheKey, {
      displayName: cleaned,
      pinned: true,
    });
    setEditingClipKey(null);
    setEditFilenameInput('');
    await refreshClips();
    setNotice(`Renamed file to ${cleaned}`);
  };

  const handleMoveToFolder = async (clip: CachedAudioClip, folder: string) => {
    await updateCachedAudioMetadata(clip.cacheKey, {
      folder,
      pinned: true,
    });
    await refreshClips();
    setNotice(`Moved to folder "${folder}".`);
  };

  const handleCreateFolderSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const updated = createAudioFolder(newFolderName);
    setFolders(updated);
    if (newFolderName.trim()) {
      setActiveFolder(updated[updated.length - 1]);
    }
    setNewFolderName('');
    setCreatingFolder(false);
  };

  const handleRenameFolderSubmit = async (oldName: string) => {
    if (!renameFolderInput.trim() || oldName === DEFAULT_AUDIO_FOLDER) {
      setRenamingFolderName(null);
      return;
    }
    const nextFolders = renameAudioFolder(oldName, renameFolderInput);
    const cleanNew = renameFolderInput.trim();
    await reassignAudioFolderInDB(oldName, cleanNew);
    setFolders(nextFolders);
    if (activeFolder === oldName) {
      setActiveFolder(cleanNew);
    }
    setRenamingFolderName(null);
    setRenameFolderInput('');
    await refreshClips();
  };

  const handleDeleteFolder = async (folderName: string) => {
    if (folderName === DEFAULT_AUDIO_FOLDER) return;
    await reassignAudioFolderInDB(folderName, DEFAULT_AUDIO_FOLDER);
    const next = deleteAudioFolder(folderName);
    setFolders(next);
    if (activeFolder === folderName) {
      setActiveFolder('all');
    }
    await refreshClips();
    setNotice(`Folder "${folderName}" removed; audio files moved to ${DEFAULT_AUDIO_FOLDER}.`);
  };

  return (
    <div className="mx-auto flex h-full w-full max-w-6xl flex-col gap-5 px-4 py-6 sm:px-8 sm:py-8">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-semibold tracking-tight text-slate-950 dark:text-white">
            Audio Library
          </h1>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
            Offline WAV library stored locally in your browser. Organize into folders, rename, play, and download anytime.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void refreshClips()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {/* Offline Storage Bar */}
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-slate-200 bg-white px-4 py-3 text-xs dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
          <span>
            Local Library:{' '}
            <strong className="font-mono text-slate-950 tabular-nums dark:text-white">
              {clips.length} files
            </strong>{' '}
            <span className="font-mono text-slate-500 tabular-nums">
              ({formatBytes(totalLocalBytes)} / {formatBytes(MAX_AUDIO_CACHE_BYTES)})
            </span>
          </span>
          {backendMetrics && (
            <span className="text-slate-500 dark:text-slate-400">
              Server Cache:{' '}
              <strong className="font-mono text-slate-800 tabular-nums dark:text-slate-200">
                {backendMetrics.audio_cache.disk_entries} disk ·{' '}
                {backendMetrics.audio_cache.memory_entries} RAM
              </strong>
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={async () => {
              const purged = await purgeExpiredCachedAudio();
              await refreshClips();
              onCacheUpdated();
              setNotice(`Purged ${purged} expired unpinned clip(s).`);
            }}
            className="rounded-md border border-slate-200 px-2.5 py-1 font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            Purge Expired
          </button>
          {backendMetrics && (
            <button
              type="button"
              onClick={async () => {
                await onClearServerCache(false);
                setNotice('Cleared server Piper cache.');
              }}
              className="rounded-md border border-slate-200 px-2.5 py-1 font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              Clear Server Cache
            </button>
          )}
          <button
            type="button"
            onClick={async () => {
              handleStopPlayer();
              setActiveClipKey(null);
              await onClearLocalCache();
              await refreshClips();
              setNotice('Cleared all local audio library entries.');
            }}
            disabled={clearingCache || clips.length === 0}
            className="rounded-md border border-red-200 px-2.5 py-1 font-medium text-red-700 hover:bg-red-50 disabled:opacity-40 dark:border-red-900/60 dark:text-red-300 dark:hover:bg-red-950/40"
          >
            Delete All
          </button>
        </div>
      </div>

      {errorMsg && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-2 text-xs text-red-800 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-200"
        >
          <span>{errorMsg}</span>
          <button type="button" onClick={() => setErrorMsg(null)} className="underline">
            Dismiss
          </button>
        </div>
      )}

      {notice && (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-blue-200 bg-blue-50 px-4 py-2 text-xs text-blue-900 dark:border-blue-900/50 dark:bg-blue-950/40 dark:text-blue-200">
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice(null)} className="underline">
            Dismiss
          </button>
        </div>
      )}

      {/* Hidden HTMLAudio element driving offline playback */}
      <audio
        ref={audioRef}
        onTimeUpdate={(e) => setCurrentTimeSec(e.currentTarget.currentTime)}
        onLoadedMetadata={(e) => {
          if (Number.isFinite(e.currentTarget.duration)) {
            setDurationSec(e.currentTarget.duration);
          }
        }}
        onEnded={() => setIsPlaying(false)}
        onPause={() => setIsPlaying(false)}
        onPlay={() => setIsPlaying(true)}
      />

      {/* Persistent Active Clip Player when an item is selected */}
      {activeClip && (
        <section
          aria-label="Audio Library Player"
          className="flex flex-wrap items-center gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 dark:border-slate-800 dark:bg-slate-900"
        >
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void handlePlayToggle(activeClip)}
              aria-label={isPlaying ? 'Pause selected audio' : 'Play selected audio'}
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-blue-600 text-white hover:bg-blue-700"
            >
              {isPlaying ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
            </button>
            <button
              type="button"
              onClick={handleStopPlayer}
              aria-label="Stop selected audio"
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              <Square className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="min-w-0 flex-1">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="truncate font-mono font-medium text-slate-900 dark:text-slate-100">
                {activeClip.displayName ||
                  buildDefaultAudioFilename(
                    activeClip.sourceText,
                    activeClip.voiceId,
                    activeClip.createdAt
                  )}
              </span>
              <span className="font-mono text-slate-500 tabular-nums whitespace-nowrap">
                {formatClock(currentTimeSec)} / {formatClock(durationSec)}
              </span>
            </div>
            <input
              type="range"
              aria-label="Scrub audio playback"
              min={0}
              max={Math.max(durationSec, 0.01)}
              step={0.05}
              value={Math.min(currentTimeSec, Math.max(durationSec, 0.01))}
              onChange={(e) => {
                const sec = Number(e.target.value);
                setCurrentTimeSec(sec);
                if (audioRef.current) audioRef.current.currentTime = sec;
              }}
              className="mt-1.5 w-full accent-blue-600"
            />
          </div>

          <button
            type="button"
            onClick={() => handleDownloadClip(activeClip)}
            className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <Download className="h-3.5 w-3.5" />
            <span>WAV</span>
          </button>
        </section>
      )}

      {/* Main Layout: Folders Sidebar + Clips List */}
      <div className="flex flex-col gap-5 lg:flex-row lg:items-start">
        {/* Folders Column */}
        <aside
          aria-label="Audio folders"
          className="w-full shrink-0 rounded-xl border border-slate-200 bg-white p-3 lg:w-56 dark:border-slate-800 dark:bg-slate-900"
        >
          <div className="mb-2 flex items-center justify-between px-1">
            <span className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Folders
            </span>
            <button
              type="button"
              onClick={() => setCreatingFolder((v) => !v)}
              aria-label="Create new folder"
              title="New folder"
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium text-blue-600 hover:bg-blue-50 dark:text-blue-400 dark:hover:bg-blue-950/50"
            >
              <FolderPlus className="h-3.5 w-3.5" />
              <span>New</span>
            </button>
          </div>

          {creatingFolder && (
            <form onSubmit={handleCreateFolderSubmit} className="mb-2 flex items-center gap-1">
              <input
                type="text"
                value={newFolderName}
                onChange={(e) => setNewFolderName(e.target.value)}
                placeholder="Folder name..."
                aria-label="New folder name"
                autoFocus
                className="min-w-0 flex-1 rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-xs text-slate-900 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              />
              <button
                type="submit"
                aria-label="Save folder"
                className="inline-flex h-6 w-6 items-center justify-center rounded bg-slate-900 text-white dark:bg-white dark:text-slate-950"
              >
                <Check className="h-3 w-3" />
              </button>
            </form>
          )}

          <div className="flex gap-1 overflow-x-auto lg:flex-col lg:overflow-visible">
            <button
              type="button"
              onClick={() => setActiveFolder('all')}
              className={`flex shrink-0 items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors ${
                activeFolder === 'all'
                  ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-950'
                  : 'text-slate-700 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800'
              }`}
            >
              <span className="flex items-center gap-2">
                <Folder className="h-3.5 w-3.5" />
                <span>All Audio</span>
              </span>
              <span className="font-mono text-[11px] opacity-75 tabular-nums">{clips.length}</span>
            </button>

            {folders.map((folderName) => {
              const count = folderCounts.get(folderName) ?? 0;
              const isSelected = activeFolder === folderName;
              const isEditingThis = renamingFolderName === folderName;
              return (
                <div key={folderName} className="group flex shrink-0 items-center gap-1">
                  {isEditingThis ? (
                    <div className="flex flex-1 items-center gap-1 px-1 py-0.5">
                      <input
                        type="text"
                        value={renameFolderInput}
                        onChange={(e) => setRenameFolderInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void handleRenameFolderSubmit(folderName);
                          if (e.key === 'Escape') setRenamingFolderName(null);
                        }}
                        aria-label="Rename folder"
                        autoFocus
                        className="min-w-0 flex-1 rounded border border-blue-500 bg-white px-2 py-0.5 text-xs dark:bg-slate-950"
                      />
                      <button
                        type="button"
                        onClick={() => void handleRenameFolderSubmit(folderName)}
                        aria-label="Confirm rename folder"
                        className="text-emerald-600"
                      >
                        <Check className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() => setActiveFolder(folderName)}
                        className={`flex flex-1 items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors ${
                          isSelected
                            ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-950'
                            : 'text-slate-700 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800'
                        }`}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <Folder className="h-3.5 w-3.5 shrink-0" />
                          <span className="truncate">{folderName}</span>
                        </span>
                        <span className="font-mono text-[11px] opacity-75 tabular-nums">
                          {count}
                        </span>
                      </button>
                      {folderName !== DEFAULT_AUDIO_FOLDER && (
                        <div className="hidden items-center gap-0.5 group-hover:flex">
                          <button
                            type="button"
                            onClick={() => {
                              setRenamingFolderName(folderName);
                              setRenameFolderInput(folderName);
                            }}
                            aria-label={`Rename folder ${folderName}`}
                            className="inline-flex h-6 w-6 items-center justify-center rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                          >
                            <Pencil className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDeleteFolder(folderName)}
                            aria-label={`Delete folder ${folderName}`}
                            className="inline-flex h-6 w-6 items-center justify-center rounded text-slate-400 hover:text-red-600"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </div>
              );
            })}
          </div>
        </aside>

        {/* Main Clips Area */}
        <div className="min-w-0 flex-1 space-y-4">
          {/* Search & Multi-Criteria Filters */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-[200px] flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-400" />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search by text or filename..."
                aria-label="Search audio library by text or filename"
                className="w-full rounded-lg border border-slate-200 bg-white pl-8 pr-3 py-1.5 text-xs text-slate-900 placeholder-slate-400 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
              />
            </div>

            <select
              aria-label="Filter by voice"
              value={voiceFilter}
              onChange={(e) => setVoiceFilter(e.target.value)}
              className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-800 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
            >
              <option value="all">All voices</option>
              {voiceOptions.map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </select>

            <select
              aria-label="Filter by generation date"
              value={dateFilter}
              onChange={(e) => setDateFilter(e.target.value as AudioDateFilter)}
              className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-800 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
            >
              <option value="all">Any date</option>
              <option value="today">Today</option>
              <option value="7d">Last 7 days</option>
              <option value="30d">Last 30 days</option>
              <option value="custom">Specific date...</option>
            </select>

            {dateFilter === 'custom' && (
              <input
                type="date"
                aria-label="Choose generation date"
                value={customDate}
                onChange={(e) => setCustomDate(e.target.value)}
                className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-800 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
              />
            )}
          </div>

          {filteredClips.length > 0 ? (
            <div className="overflow-hidden rounded-xl border border-slate-200 bg-white divide-y divide-slate-100 dark:border-slate-800 dark:bg-slate-900 dark:divide-slate-800">
              {filteredClips.map((clip) => {
                const isClipActive = activeClipKey === clip.cacheKey;
                const isClipPlaying = isClipActive && isPlaying;
                const size = clip.sizeBytes ?? clip.blob?.size ?? 0;
                const filename =
                  clip.displayName ||
                  buildDefaultAudioFilename(clip.sourceText, clip.voiceId, clip.createdAt);
                const folderName = clip.folder || DEFAULT_AUDIO_FOLDER;
                const isEditingName = editingClipKey === clip.cacheKey;

                return (
                  <div
                    key={clip.cacheKey}
                    className={`flex flex-wrap items-start justify-between gap-3 px-4 py-3.5 ${
                      isClipActive ? 'bg-blue-50/40 dark:bg-blue-950/20' : ''
                    }`}
                  >
                    <div className="flex min-w-0 flex-1 items-start gap-3">
                      <button
                        type="button"
                        onClick={() => void handlePlayToggle(clip)}
                        aria-label={isClipPlaying ? `Pause ${filename}` : `Play ${filename}`}
                        className={`mt-0.5 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors ${
                          isClipPlaying
                            ? 'bg-blue-600 text-white'
                            : 'bg-slate-100 text-slate-800 hover:bg-blue-600 hover:text-white dark:bg-slate-800 dark:text-slate-200'
                        }`}
                      >
                        {isClipPlaying ? (
                          <Pause className="h-3.5 w-3.5" />
                        ) : (
                          <Play className="h-3.5 w-3.5" />
                        )}
                      </button>

                      <div className="min-w-0 flex-1">
                        {isEditingName ? (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <input
                              type="text"
                              value={editFilenameInput}
                              onChange={(e) => setEditFilenameInput(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') void handleRenameClipSubmit(clip);
                                if (e.key === 'Escape') setEditingClipKey(null);
                              }}
                              aria-label="Edit audio filename"
                              autoFocus
                              className="min-w-[200px] flex-1 rounded-md border border-blue-500 bg-white px-2.5 py-1 font-mono text-xs text-slate-900 focus:outline-none dark:bg-slate-950 dark:text-slate-100"
                            />
                            <button
                              type="button"
                              onClick={() => void handleRenameClipSubmit(clip)}
                              aria-label="Save filename"
                              className="inline-flex h-7 w-7 items-center justify-center rounded-md bg-slate-900 text-white dark:bg-white dark:text-slate-950"
                            >
                              <Check className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingClipKey(null)}
                              aria-label="Cancel rename"
                              className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-slate-200 text-slate-500 dark:border-slate-700"
                            >
                              <X className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        ) : (
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="truncate font-mono text-xs font-semibold text-slate-950 dark:text-white">
                              {filename}
                            </span>
                            <button
                              type="button"
                              onClick={() => {
                                setEditingClipKey(clip.cacheKey);
                                setEditFilenameInput(filename);
                              }}
                              aria-label={`Rename ${filename}`}
                              title="Rename WAV file"
                              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                            >
                              <Pencil className="h-2.5 w-2.5" />
                              <span>Rename</span>
                            </button>
                          </div>
                        )}

                        {clip.sourceText && (
                          <p className="mt-1 line-clamp-2 text-xs text-slate-600 dark:text-slate-300">
                            {clip.sourceText}
                          </p>
                        )}

                        <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500 dark:text-slate-400">
                          <span className="font-mono">{clip.voiceId}</span>
                          <span className="font-mono tabular-nums">
                            {formatDuration(clip.durationSec)}
                          </span>
                          <span className="font-mono tabular-nums">{formatBytes(size)}</span>
                          <span>{new Date(clip.createdAt).toLocaleString()}</span>
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <select
                        aria-label={`Folder for ${filename}`}
                        value={folderName}
                        onChange={(e) => void handleMoveToFolder(clip, e.target.value)}
                        className="rounded-md border border-slate-200 bg-white px-2 py-1 text-xs text-slate-700 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200"
                      >
                        {folders.map((f) => (
                          <option key={f} value={f}>
                            Folder: {f}
                          </option>
                        ))}
                      </select>

                      {clip.sourceText && (
                        <button
                          type="button"
                          onClick={() => onSendToTts(clip.sourceText!, clip.voiceId)}
                          title="Open text in Text-to-Speech"
                          className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                        >
                          <Send className="h-3 w-3" />
                          <span>TTS</span>
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => handleDownloadClip(clip)}
                        aria-label={`Download ${filename}`}
                        title="Download WAV"
                        className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-slate-200 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                      >
                        <Download className="h-3.5 w-3.5" />
                      </button>

                      <button
                        type="button"
                        onClick={() => void handleDeleteClip(clip.cacheKey)}
                        aria-label={`Delete ${filename}`}
                        title="Delete audio file"
                        className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-slate-200 text-slate-500 hover:border-red-300 hover:text-red-600 dark:border-slate-700 dark:text-slate-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="rounded-xl border border-dashed border-slate-200 px-4 py-12 text-center text-sm text-slate-500 dark:border-slate-800 dark:text-slate-400">
              <HardDrive className="mx-auto mb-2 h-6 w-6 opacity-50" />
              <p>
                {clips.length === 0
                  ? 'Your offline audio library is empty. Synthesize speech or listen to a PDF to store reusable WAV files here.'
                  : activeFolder !== 'all'
                    ? `No audio files in folder "${activeFolder}" match your current filters.`
                    : 'No audio files match your search, voice, or date filter.'}
              </p>
              {clips.length === 0 && (
                <button
                  type="button"
                  onClick={onGoToTts}
                  className="mt-3 rounded-lg bg-slate-900 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-slate-800 dark:bg-white dark:text-slate-950"
                >
                  Go to Text-to-Speech
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
