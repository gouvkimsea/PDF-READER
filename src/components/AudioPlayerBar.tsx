import React, { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronFirst,
  ChevronLast,
  ChevronLeft,
  ChevronRight,
  Download,
  Flag,
  HardDrive,
  Headphones,
  Keyboard,
  Loader2,
  Moon,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  RotateCw,
  ShieldCheck,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  Square,
  Star,
  Trash2,
  Volume2,
  VolumeX,
  WifiOff,
  X,
} from 'lucide-react';
import { formatDuration } from '../lib/readingQueue';
import {
  filterBrowserVoices,
  getAvailableLanguages,
  NARRATION_STYLES,
  SUPPORTED_SPEEDS,
} from '../lib/voiceUtils';
import type {
  AIVoiceOption,
  BrowserVoiceOption,
  NarrationStyleId,
  PiperVoiceCatalogItem,
  PiperVoiceOption,
  PiperVoiceValidationResult,
  PlaybackStatus,
  ReadingCheckpoint,
  ReadingMode,
  SpokenContentPreferences,
  TTSProviderId,
  VoiceGender,
} from '../types';

interface AudioPlayerBarProps {
  status: PlaybackStatus;
  hasReadableContent: boolean;
  currentPage: number;
  pageCount: number;
  activeParagraphNumber: number;
  activeQueueIndex: number;
  queueLength: number;
  elapsedSeconds: number;
  totalSeconds: number;
  speed: number;
  volume: number;
  pitch: number;
  narrationStyle: NarrationStyleId;
  readingMode: ReadingMode;
  ttsProvider: TTSProviderId;
  allowExternalTtsProviders: boolean;
  piperAvailable: boolean;
  piperVoices: PiperVoiceOption[];
  selectedPiperVoice: string;
  aiAvailable: boolean;
  isOnline: boolean;
  retryingProvider: boolean;
  browserVoices: BrowserVoiceOption[];
  selectedBrowserVoiceURI: string;
  aiVoices: AIVoiceOption[];
  selectedAiVoice: string;
  languageFilter: string;
  genderFilter: VoiceGender;
  previewingVoice: boolean;
  speechError: string | null;
  wordHighlightActive: boolean;
  checkpoint: ReadingCheckpoint | null;
  cachedAudioCount?: number;
  cachedAudioBytes?: number;
  clearingAudioCache?: boolean;
  onClearAudioCache?: () => void;
  defaultPiperVoice?: string;
  unavailablePiperModels?: Array<{ id: string; reason: string; missing_files: string[] }>;
  piperVoiceCatalog?: PiperVoiceCatalogItem[];
  loadingVoiceCatalog?: boolean;
  installingVoiceId?: string | null;
  validatingVoiceId?: string | null;
  removingVoiceId?: string | null;
  voiceValidationResult?: PiperVoiceValidationResult | null;
  voiceManagementNotice?: string | null;
  onLoadVoiceCatalog?: (remote?: boolean) => void;
  onInstallPiperVoice?: (voiceId: string, forceRedownload?: boolean) => void;
  onRemovePiperVoice?: (voiceId: string) => void;
  onSetDefaultPiperVoice?: (voiceId: string) => void;
  onValidatePiperVoice?: (voiceId: string) => void;
  onPreviewSpecificPiperVoice?: (voiceId: string) => void;
  onOpenVoiceTrainingStudio?: () => void;
  onPlayPause: () => void;
  onStop: () => void;
  onRestart: () => void;
  onPrevParagraph: () => void;
  onNextParagraph: () => void;
  onPrevSentence?: () => void;
  onNextSentence?: () => void;
  onSkipBackward?: () => void;
  onSkipForward?: () => void;
  onPrevPage: () => void;
  onNextPage: () => void;
  onSeekIndex: (index: number) => void;
  onSpeedChange: (speed: number) => void;
  onVolumeChange: (volume: number) => void;
  onPitchChange: (pitch: number) => void;
  onNarrationStyleChange: (style: NarrationStyleId) => void;
  onReadingModeChange: (mode: ReadingMode) => void;
  autoPageNavigation?: boolean;
  onToggleAutoPageNavigation?: (enabled: boolean) => void;
  sleepTimerMode?: 'off' | 'end_of_page' | number;
  sleepTimerRemainingSec?: number | null;
  onSelectSleepTimer?: (mode: 'off' | 'end_of_page' | number) => void;
  onResumeFromCheckpoint?: () => void;
  onProviderChange: (provider: TTSProviderId) => void;
  onToggleExternalProviders: (enabled: boolean) => void;
  onRetryProvider: () => void;
  onSelectBrowserVoice: (uri: string) => void;
  onSelectPiperVoice: (id: string) => void;
  onRefreshPiperVoices: () => void;
  onSelectAiVoice: (id: string) => void;
  onLanguageFilterChange: (lang: string) => void;
  onGenderFilterChange: (gender: VoiceGender) => void;
  onPreviewVoice: () => void;
  onDismissError: () => void;
  onJumpToCheckpoint: () => void;
  spokenContent?: SpokenContentPreferences;
  skippedDecisionCount?: number;
  transformedDecisionCount?: number;
  onUpdateSpokenContent?: (patch: Partial<SpokenContentPreferences>) => void;
  onOpenDecisionInspector?: () => void;
}

export function AudioPlayerBar({
  status,
  hasReadableContent,
  currentPage,
  pageCount,
  activeParagraphNumber,
  activeQueueIndex,
  queueLength,
  elapsedSeconds,
  totalSeconds,
  speed,
  volume,
  pitch,
  narrationStyle,
  readingMode,
  ttsProvider,
  allowExternalTtsProviders,
  piperAvailable,
  piperVoices,
  selectedPiperVoice,
  aiAvailable,
  isOnline,
  retryingProvider,
  browserVoices,
  selectedBrowserVoiceURI,
  aiVoices,
  selectedAiVoice,
  languageFilter,
  genderFilter,
  previewingVoice,
  speechError,
  wordHighlightActive,
  checkpoint,
  cachedAudioCount = 0,
  cachedAudioBytes = 0,
  clearingAudioCache = false,
  onClearAudioCache,
  defaultPiperVoice,
  unavailablePiperModels = [],
  piperVoiceCatalog = [],
  loadingVoiceCatalog = false,
  installingVoiceId = null,
  validatingVoiceId = null,
  removingVoiceId = null,
  voiceValidationResult = null,
  voiceManagementNotice = null,
  onLoadVoiceCatalog,
  onInstallPiperVoice,
  onRemovePiperVoice,
  onSetDefaultPiperVoice,
  onValidatePiperVoice,
  onPreviewSpecificPiperVoice,
  onOpenVoiceTrainingStudio,
  onPlayPause,
  onStop,
  onRestart,
  onPrevParagraph,
  onNextParagraph,
  onPrevSentence,
  onNextSentence,
  onSkipBackward,
  onSkipForward,
  onPrevPage,
  onNextPage,
  onSeekIndex,
  onSpeedChange,
  onVolumeChange,
  onPitchChange,
  onNarrationStyleChange,
  onReadingModeChange,
  autoPageNavigation = true,
  onToggleAutoPageNavigation,
  sleepTimerMode = 'off',
  sleepTimerRemainingSec = null,
  onSelectSleepTimer,
  onResumeFromCheckpoint,
  onProviderChange,
  onToggleExternalProviders,
  onRetryProvider,
  onSelectBrowserVoice,
  onSelectPiperVoice,
  onRefreshPiperVoices,
  onSelectAiVoice,
  onLanguageFilterChange,
  onGenderFilterChange,
  onPreviewVoice,
  onDismissError,
  onJumpToCheckpoint,
  spokenContent,
  skippedDecisionCount = 0,
  transformedDecisionCount = 0,
  onUpdateSpokenContent,
  onOpenDecisionInspector,
}: AudioPlayerBarProps) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [voiceManagerOpen, setVoiceManagerOpen] = useState(false);
  const [customVoiceIdInput, setCustomVoiceIdInput] = useState('');
  const [lastNonZeroVolume, setLastNonZeroVolume] = useState(1);

  const languages = getAvailableLanguages(browserVoices);
  const filteredBrowserVoices = filterBrowserVoices(browserVoices, languageFilter, genderFilter);

  const activeBrowserVoice = browserVoices.find((v) => v.voiceURI === selectedBrowserVoiceURI);
  const activePiperVoiceObj = piperVoices.find((v) => v.id === selectedPiperVoice);
  const activeAiVoiceObj = aiVoices.find((v) => v.id === selectedAiVoice);

  const cloudVoiceReady = allowExternalTtsProviders && aiAvailable && isOnline;

  const activeVoiceLabel =
    ttsProvider === 'piper'
      ? piperAvailable
        ? `Piper · ${activePiperVoiceObj?.id ?? selectedPiperVoice}`
        : 'Piper · Unavailable'
      : ttsProvider === 'gemini'
        ? cloudVoiceReady
          ? `AI · ${activeAiVoiceObj?.name ?? selectedAiVoice}`
          : 'AI · Unavailable'
        : activeBrowserVoice
          ? activeBrowserVoice.name
          : browserVoices.length === 0
            ? 'Browser voice ready'
            : 'System default';

  const progressRatio = queueLength > 1 ? Math.max(0, activeQueueIndex) / (queueLength - 1) : 0;
  const progressPercent =
    queueLength > 0
      ? Math.min(100, Math.round(((Math.max(0, activeQueueIndex) + 1) / queueLength) * 100))
      : 0;
  const formatSleepCountdown = (secs: number): string => {
    const safe = Math.max(0, Math.ceil(secs));
    const m = Math.floor(safe / 60);
    const s = safe % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  };
  const sleepTimerLabel =
    sleepTimerMode === 'off'
      ? 'Sleep'
      : sleepTimerMode === 'end_of_page'
        ? 'Page End'
        : sleepTimerRemainingSec !== null && sleepTimerRemainingSec >= 0
          ? formatSleepCountdown(sleepTimerRemainingSec)
          : `${sleepTimerMode}m`;

  return (
    <div className="relative z-30 shrink-0 border-t border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
      {/* Speech Error / Notice Toast anchored cleanly above player */}
      {speechError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/60 dark:text-amber-200"
        >
          <span className="min-w-0 flex-1">{speechError}</span>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onRetryProvider}
              disabled={retryingProvider}
              className="inline-flex items-center gap-1 rounded-md bg-amber-800 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-amber-900 disabled:opacity-50 dark:bg-amber-600 dark:hover:bg-amber-500"
            >
              <RefreshCw className={`h-3 w-3 ${retryingProvider ? 'spin animate-spin' : ''}`} />
              <span>{retryingProvider ? 'Retrying...' : 'Retry'}</span>
            </button>
            <button
              type="button"
              onClick={onDismissError}
              aria-label="Dismiss audio notice"
              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded hover:bg-amber-200/60 dark:hover:bg-amber-900/60"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Expandable Audio Settings Panel */}
      {settingsOpen && (
        <div
          role="region"
          aria-label="Audio and voice settings"
          className="border-b border-slate-200 bg-slate-50/95 px-4 py-4 dark:border-slate-800 dark:bg-slate-950/95"
        >
          <div className="mx-auto grid max-w-6xl grid-cols-1 gap-4 md:grid-cols-3">
            {/* Column 1: Engine Provider & Reading Scope */}
            <div className="space-y-3">
              <div>
                <div className="mb-1.5 text-xs font-semibold text-slate-800 dark:text-slate-100">
                  Speech Engine
                </div>
                <div
                  className={`grid gap-1 rounded-lg bg-slate-200/80 p-1 dark:bg-slate-800 ${
                    allowExternalTtsProviders ? 'grid-cols-3' : 'grid-cols-2'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => onProviderChange('piper')}
                    className={`rounded-md px-2 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                      ttsProvider === 'piper'
                        ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-white'
                        : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                    }`}
                  >
                    Piper Local
                  </button>
                  <button
                    type="button"
                    onClick={() => onProviderChange('browser')}
                    className={`rounded-md px-2 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                      ttsProvider === 'browser'
                        ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-white'
                        : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                    }`}
                  >
                    Browser
                  </button>
                  {allowExternalTtsProviders && (
                    <button
                      type="button"
                      onClick={() => onProviderChange('gemini')}
                      className={`rounded-md px-2 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                        ttsProvider === 'gemini'
                          ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-white'
                          : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                      }`}
                    >
                      AI Cloud
                    </button>
                  )}
                </div>
                <p className="mt-1.5 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                  {ttsProvider === 'piper'
                    ? piperAvailable
                      ? 'Primary local Piper CPU engine is active (100% offline, zero external API calls).'
                      : 'Local Piper server at 127.0.0.1:8000 is unavailable. Start the server and click Retry (no automatic fallback).'
                    : ttsProvider === 'browser'
                      ? 'Optional built-in browser speech engine (local OS voices, no network required).'
                      : !isOnline
                        ? 'External cloud TTS is offline. Switch to Piper Local or retry when online.'
                        : aiAvailable
                          ? 'Opt-in external Gemini Cloud TTS active.'
                          : 'External cloud TTS is not configured on this server.'}
                </p>
                <label className="mt-2 flex cursor-pointer items-center gap-2 text-[11px] text-slate-600 dark:text-slate-400">
                  <input
                    type="checkbox"
                    checked={allowExternalTtsProviders}
                    onChange={(e) => onToggleExternalProviders(e.target.checked)}
                    className="h-3.5 w-3.5 rounded border-slate-300 accent-blue-700"
                  />
                  <span>Allow optional external cloud TTS APIs</span>
                </label>
              </div>

              <div>
                <div className="mb-1.5 text-xs font-semibold text-slate-800 dark:text-slate-100">
                  Reading Scope
                </div>
                <div className="grid grid-cols-3 gap-1 rounded-lg bg-slate-200/80 p-1 dark:bg-slate-800">
                  {(
                    [
                      { id: 'document', label: 'Document' },
                      { id: 'page', label: 'This Page' },
                      { id: 'chapter', label: 'Chapter' },
                    ] as const
                  ).map((mode) => (
                    <button
                      key={mode.id}
                      type="button"
                      onClick={() => onReadingModeChange(mode.id)}
                      className={`rounded-md px-2 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                        readingMode === mode.id
                          ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-white'
                          : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                      }`}
                    >
                      {mode.label}
                    </button>
                  ))}
                </div>
              </div>

              {onToggleAutoPageNavigation && (
                <label className="flex cursor-pointer items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs text-slate-700 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300">
                  <div>
                    <div className="font-semibold text-slate-800 dark:text-slate-100">
                      Automatic Page Navigation
                    </div>
                    <div className="text-[10px] text-slate-500 dark:text-slate-400">
                      Turn PDF pages automatically as narration advances
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={autoPageNavigation}
                    onChange={(e) => onToggleAutoPageNavigation(e.target.checked)}
                    className="h-4 w-4 rounded border-slate-300 accent-blue-700"
                  />
                </label>
              )}

              {onSelectSleepTimer && (
                <div className="rounded-lg border border-slate-200 bg-white p-2.5 dark:border-slate-800 dark:bg-slate-900">
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-800 dark:text-slate-100">
                      <Moon className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                      <span>Sleep Timer</span>
                    </span>
                    {sleepTimerMode !== 'off' && (
                      <span className="font-mono text-[11px] font-semibold text-indigo-700 dark:text-indigo-300">
                        {sleepTimerLabel}
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {(
                      [
                        { id: 'off', label: 'Off' },
                        { id: 5, label: '5m' },
                        { id: 15, label: '15m' },
                        { id: 30, label: '30m' },
                        { id: 60, label: '60m' },
                        { id: 'end_of_page', label: 'Page End' },
                      ] as const
                    ).map((opt) => {
                      const active = sleepTimerMode === opt.id;
                      return (
                        <button
                          key={String(opt.id)}
                          type="button"
                          onClick={() => onSelectSleepTimer(opt.id)}
                          className={`rounded border px-2 py-0.5 text-[11px] font-medium ${
                            active
                              ? 'border-indigo-600 bg-indigo-50 text-indigo-800 dark:border-indigo-500 dark:bg-indigo-950/60 dark:text-indigo-200'
                              : 'border-slate-200 text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800'
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {spokenContent && onUpdateSpokenContent && (
                <div className="rounded-lg border border-slate-200 bg-white p-2.5 dark:border-slate-800 dark:bg-slate-900">
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-slate-800 dark:text-slate-100">
                      Spoken Document Elements
                    </span>
                    {onOpenDecisionInspector && (
                      <button
                        type="button"
                        onClick={() => {
                          onOpenDecisionInspector();
                          setSettingsOpen(false);
                        }}
                        className="text-[11px] font-semibold text-blue-700 hover:underline dark:text-blue-400"
                      >
                        Inspect Decisions
                      </button>
                    )}
                  </div>
                  <div className="grid grid-cols-2 gap-1.5 text-[11px]">
                    {(
                      [
                        { key: 'includeHeadings', label: 'Headings & Chapters' },
                        { key: 'includeBody', label: 'Body Text' },
                        { key: 'includeTables', label: 'Tables' },
                        { key: 'includeFootnotes', label: 'Footnotes' },
                        { key: 'includeHeadersFooters', label: 'Headers & Page #' },
                        { key: 'mathExpressions', label: 'Math Expressions' },
                        { key: 'abbreviations', label: 'Abbreviations' },
                      ] as const
                    ).map((opt) => (
                      <label
                        key={opt.key}
                        className="flex cursor-pointer items-center gap-1.5 text-slate-700 dark:text-slate-300"
                      >
                        <input
                          type="checkbox"
                          checked={Boolean(spokenContent[opt.key])}
                          onChange={(e) =>
                            onUpdateSpokenContent({ [opt.key]: e.target.checked })
                          }
                          className="h-3.5 w-3.5 rounded border-slate-300 accent-blue-700"
                        />
                        <span>{opt.label}</span>
                      </label>
                    ))}
                  </div>
                  <div className="mt-1.5 text-[10px] text-slate-500 dark:text-slate-400">
                    {skippedDecisionCount} skipped · {transformedDecisionCount} normalized (original text preserved)
                  </div>
                </div>
              )}
            </div>

            {/* Column 2: Voice Selection & Filters */}
            <div className="space-y-2.5 md:col-span-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs font-semibold text-slate-800 dark:text-slate-100">
                  {ttsProvider === 'browser'
                    ? 'Browser Voice Settings'
                    : ttsProvider === 'piper'
                      ? 'Local Piper Voices'
                      : 'Neural Studio Voices'}
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={onPreviewVoice}
                    disabled={
                      previewingVoice ||
                      (ttsProvider === 'gemini' && !cloudVoiceReady) ||
                      (ttsProvider === 'piper' && !piperAvailable)
                    }
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 transition-colors hover:bg-slate-100 disabled:opacity-45 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
                  >
                    {previewingVoice ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Headphones className="h-3.5 w-3.5" />
                    )}
                    <span>Preview Voice</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setSettingsOpen(false)}
                    aria-label="Close audio settings"
                    className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-200 dark:text-slate-400 dark:hover:bg-slate-800"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              </div>

              {ttsProvider === 'piper' ? (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-end gap-2.5">
                    <div className="min-w-[220px] flex-1">
                      <label
                        htmlFor="piper-voice-select"
                        className="mb-1 block text-[11px] font-medium text-slate-600 dark:text-slate-400"
                      >
                        Local Piper Voice Model ({piperVoices.length} installed)
                      </label>
                      <select
                        id="piper-voice-select"
                        value={selectedPiperVoice}
                        onChange={(e) => onSelectPiperVoice(e.target.value)}
                        disabled={!piperAvailable || piperVoices.length === 0}
                        className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                      >
                        {piperVoices.length === 0 ? (
                          <option value={selectedPiperVoice}>
                            {piperAvailable ? 'No voices returned' : `${selectedPiperVoice} (server offline)`}
                          </option>
                        ) : (
                          piperVoices.map((voice) => (
                            <option key={voice.id} value={voice.id}>
                              {voice.id} · {voice.language_name || voice.language || 'en'}
                              {voice.accent ? ` (${voice.accent})` : ''} · {voice.quality}
                              {voice.size_mb ? ` · ${voice.size_mb} MB` : ''}
                              {voice.is_default || voice.id === defaultPiperVoice ? ' ★ Default' : ''}
                            </option>
                          ))
                        )}
                      </select>
                    </div>
                    <button
                      type="button"
                      onClick={onRefreshPiperVoices}
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      <span>Refresh Local Voices</span>
                    </button>
                    {onLoadVoiceCatalog && (
                      <button
                        type="button"
                        onClick={() => {
                          const next = !voiceManagerOpen;
                          setVoiceManagerOpen(next);
                          if (next && piperVoiceCatalog.length === 0) {
                            onLoadVoiceCatalog(false);
                          }
                        }}
                        aria-expanded={voiceManagerOpen}
                        className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-xs font-medium transition-colors ${
                          voiceManagerOpen
                            ? 'border-blue-600 bg-blue-50 text-blue-800 dark:border-blue-500 dark:bg-blue-950/60 dark:text-blue-200'
                            : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700'
                        }`}
                      >
                        <HardDrive className="h-3.5 w-3.5" />
                        <span>Manage Voices</span>
                      </button>
                    )}
                  </div>

                  {/* Active Voice Metadata & Compatibility Bar */}
                  {activePiperVoiceObj && (
                    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-[11px] dark:border-slate-800 dark:bg-slate-900">
                      <span className="font-medium text-slate-800 dark:text-slate-200">
                        {activePiperVoiceObj.language_name || activePiperVoiceObj.language || 'English'}
                        {activePiperVoiceObj.accent ? ` · ${activePiperVoiceObj.accent}` : ''}
                      </span>
                      <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">|</span>
                      <span className="capitalize text-slate-600 dark:text-slate-400">
                        {activePiperVoiceObj.quality} · {(activePiperVoiceObj.sample_rate / 1000).toFixed(2)} kHz
                      </span>
                      {typeof activePiperVoiceObj.size_mb === 'number' && activePiperVoiceObj.size_mb > 0 && (
                        <>
                          <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">|</span>
                          <span className="tabular-nums text-slate-600 dark:text-slate-400">
                            {activePiperVoiceObj.size_mb.toFixed(1)} MB local
                          </span>
                        </>
                      )}
                      <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">|</span>
                      <span
                        className={`inline-flex items-center gap-1 font-medium ${
                          activePiperVoiceObj.compatible === false
                            ? 'text-amber-700 dark:text-amber-400'
                            : 'text-emerald-700 dark:text-emerald-400'
                        }`}
                      >
                        {activePiperVoiceObj.compatible === false ? (
                          <AlertTriangle className="h-3 w-3" />
                        ) : (
                          <ShieldCheck className="h-3 w-3" />
                        )}
                        <span>
                          {activePiperVoiceObj.compatibility_summary ||
                            'Compatible · Local CPU (ONNX Runtime)'}
                        </span>
                      </span>
                    </div>
                  )}

                  {voiceManagementNotice && (
                    <div className="rounded-md border border-blue-200 bg-blue-50 px-3 py-1.5 text-[11px] text-blue-900 dark:border-blue-900/60 dark:bg-blue-950/50 dark:text-blue-200">
                      {voiceManagementNotice}
                    </div>
                  )}

                  {unavailablePiperModels.length > 0 && (
                    <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-1.5 text-[11px] text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-200">
                      <span className="font-semibold">Validation issues detected: </span>
                      {unavailablePiperModels
                        .map((m) => `${m.id} (${m.reason}: ${m.missing_files.join(', ')})`)
                        .join('; ')}
                    </div>
                  )}

                  {/* Collapsible Local Voice Manager: Install, Validate, Preview, Set Default, Remove */}
                  {voiceManagerOpen && (
                    <div
                      data-testid="piper-voice-manager"
                      className="space-y-3 rounded-lg border border-slate-200 bg-white p-3 dark:border-slate-800 dark:bg-slate-900"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="text-xs font-semibold text-slate-800 dark:text-slate-100">
                          Installed Local Voices ({piperVoices.length})
                        </div>
                        <div className="flex items-center gap-1.5">
                          {onOpenVoiceTrainingStudio && (
                            <button
                              type="button"
                              onClick={onOpenVoiceTrainingStudio}
                              className="inline-flex items-center gap-1 rounded border border-blue-200 bg-blue-50 px-2 py-1 text-[11px] font-medium text-blue-800 hover:bg-blue-100 dark:border-blue-900/60 dark:bg-blue-950/60 dark:text-blue-200"
                            >
                              <Download className="h-3 w-3" />
                              <span>Custom Voice Training</span>
                            </button>
                          )}
                          {onValidatePiperVoice && activePiperVoiceObj && (
                          <button
                            type="button"
                            onClick={() => onValidatePiperVoice(activePiperVoiceObj.id)}
                            disabled={!piperAvailable || validatingVoiceId === activePiperVoiceObj.id}
                            className="inline-flex items-center gap-1 rounded border border-slate-300 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                          >
                            <ShieldCheck className="h-3 w-3" />
                            <span>
                              {validatingVoiceId === activePiperVoiceObj.id
                                ? 'Validating...'
                                : 'Validate Active Model'}
                            </span>
                          </button>
                          )}
                        </div>
                      </div>

                      {voiceValidationResult && (
                        <div
                          className={`rounded-md border px-2.5 py-2 text-[11px] ${
                            voiceValidationResult.valid
                              ? 'border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-200'
                              : 'border-rose-200 bg-rose-50 text-rose-900 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-200'
                          }`}
                        >
                          <div className="font-semibold">
                            {voiceValidationResult.id}: {voiceValidationResult.summary}
                          </div>
                          {voiceValidationResult.warnings.length > 0 && (
                            <div className="mt-0.5 text-[10px]">
                              Notes: {voiceValidationResult.warnings.join('; ')}
                            </div>
                          )}
                          {voiceValidationResult.errors.length > 0 && (
                            <div className="mt-0.5 text-[10px]">
                              Errors: {voiceValidationResult.errors.join('; ')}
                            </div>
                          )}
                        </div>
                      )}

                      <div className="max-h-40 space-y-1.5 overflow-y-auto pr-1">
                        {piperVoices.map((voice) => {
                          const isDefault = Boolean(voice.is_default || voice.id === defaultPiperVoice);
                          const isSelected = voice.id === selectedPiperVoice;
                          const canRemove = !isDefault && piperVoices.length > 1;
                          return (
                            <div
                              key={voice.id}
                              className={`flex flex-wrap items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-[11px] ${
                                isSelected
                                  ? 'border-blue-500 bg-blue-50/60 dark:border-blue-600 dark:bg-blue-950/30'
                                  : 'border-slate-200 dark:border-slate-800'
                              }`}
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5 font-medium text-slate-900 dark:text-slate-100">
                                  <span>{voice.id}</span>
                                  {isDefault && (
                                    <span className="inline-flex items-center gap-0.5 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800 dark:bg-amber-950/70 dark:text-amber-300">
                                      <Star className="h-2.5 w-2.5 fill-current" />
                                      Default
                                    </span>
                                  )}
                                  {voice.compatible !== false ? (
                                    <span className="inline-flex items-center gap-0.5 rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300">
                                      <CheckCircle2 className="h-2.5 w-2.5" />
                                      CPU Ready
                                    </span>
                                  ) : (
                                    <span className="rounded bg-rose-100 px-1.5 py-0.5 text-[10px] text-rose-800 dark:bg-rose-950/70 dark:text-rose-300">
                                      Incompatible
                                    </span>
                                  )}
                                </div>
                                <div className="mt-0.5 text-[10px] text-slate-500 dark:text-slate-400">
                                  {voice.language_name || voice.language || 'English'}
                                  {voice.accent ? ` (${voice.accent})` : ''} · {voice.quality} ·{' '}
                                  {(voice.sample_rate / 1000).toFixed(2)} kHz ·{' '}
                                  {typeof voice.size_mb === 'number' && voice.size_mb > 0
                                    ? `${voice.size_mb.toFixed(1)} MB`
                                    : 'Local model'}
                                </div>
                              </div>
                              <div className="flex items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => onSelectPiperVoice(voice.id)}
                                  className="rounded border border-slate-300 px-2 py-0.5 text-[10px] font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                                >
                                  {isSelected ? 'Selected' : 'Use'}
                                </button>
                                {onPreviewSpecificPiperVoice && (
                                  <button
                                    type="button"
                                    onClick={() => onPreviewSpecificPiperVoice(voice.id)}
                                    disabled={previewingVoice || !piperAvailable}
                                    className="rounded border border-slate-300 px-2 py-0.5 text-[10px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-45 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                                  >
                                    Preview
                                  </button>
                                )}
                                {onSetDefaultPiperVoice && !isDefault && (
                                  <button
                                    type="button"
                                    onClick={() => onSetDefaultPiperVoice(voice.id)}
                                    disabled={!piperAvailable}
                                    className="rounded border border-slate-300 px-2 py-0.5 text-[10px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-45 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                                  >
                                    Set Default
                                  </button>
                                )}
                                {onValidatePiperVoice && (
                                  <button
                                    type="button"
                                    onClick={() => onValidatePiperVoice(voice.id)}
                                    disabled={!piperAvailable || validatingVoiceId === voice.id}
                                    className="rounded border border-slate-300 px-2 py-0.5 text-[10px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-45 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                                  >
                                    {validatingVoiceId === voice.id ? '...' : 'Validate'}
                                  </button>
                                )}
                                {onRemovePiperVoice && (
                                  <button
                                    type="button"
                                    onClick={() => onRemovePiperVoice(voice.id)}
                                    disabled={!canRemove || !piperAvailable || removingVoiceId === voice.id}
                                    title={
                                      canRemove
                                        ? `Remove unused voice ${voice.id}`
                                        : 'Switch default voice before removing; at least one voice must remain'
                                    }
                                    className="rounded border border-rose-200 px-2 py-0.5 text-[10px] font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-40 dark:border-rose-900/60 dark:text-rose-300 dark:hover:bg-rose-950/40"
                                  >
                                    {removingVoiceId === voice.id ? '...' : 'Remove'}
                                  </button>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>

                      {onInstallPiperVoice && (
                        <div className="space-y-2 border-t border-slate-200 pt-2.5 dark:border-slate-800">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="text-xs font-semibold text-slate-800 dark:text-slate-100">
                              Download &amp; Install Additional Voices
                            </div>
                            <div className="flex items-center gap-1.5">
                              {onLoadVoiceCatalog && (
                                <button
                                  type="button"
                                  onClick={() => onLoadVoiceCatalog(isOnline)}
                                  disabled={!piperAvailable || loadingVoiceCatalog}
                                  className="rounded border border-slate-300 px-2 py-0.5 text-[10px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-45 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                                >
                                  {loadingVoiceCatalog
                                    ? 'Loading...'
                                    : isOnline
                                      ? 'Refresh Full Catalog'
                                      : 'Refresh Offline Catalog'}
                                </button>
                              )}
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center gap-2">
                            <input
                              type="text"
                              value={customVoiceIdInput}
                              onChange={(e) => setCustomVoiceIdInput(e.target.value)}
                              placeholder="Custom voice ID (e.g. en_US-amy-medium)"
                              aria-label="Custom Piper voice identifier"
                              className="min-w-[200px] flex-1 rounded border border-slate-300 bg-white px-2.5 py-1 text-[11px] text-slate-900 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                            />
                            <button
                              type="button"
                              disabled={
                                !isOnline ||
                                !piperAvailable ||
                                !customVoiceIdInput.trim() ||
                                Boolean(installingVoiceId)
                              }
                              onClick={() => {
                                onInstallPiperVoice(customVoiceIdInput.trim(), false);
                                setCustomVoiceIdInput('');
                              }}
                              className="inline-flex items-center gap-1 rounded bg-blue-700 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-blue-800 disabled:opacity-45 dark:bg-blue-600 dark:hover:bg-blue-500"
                            >
                              <Download className="h-3 w-3" />
                              <span>
                                {installingVoiceId ? `Installing ${installingVoiceId}...` : 'Download & Install'}
                              </span>
                            </button>
                          </div>

                          {!isOnline && (
                            <p className="text-[10px] text-amber-700 dark:text-amber-400">
                              Offline mode: new voice downloads require internet, while all installed voices run 100% offline.
                            </p>
                          )}

                          <div className="grid max-h-36 grid-cols-1 gap-1.5 overflow-y-auto pr-1 sm:grid-cols-2">
                            {piperVoiceCatalog
                              .filter((item) => !item.installed)
                              .slice(0, 12)
                              .map((item) => (
                                <div
                                  key={item.id}
                                  className="flex items-center justify-between gap-2 rounded border border-slate-200 px-2 py-1.5 text-[10px] dark:border-slate-800"
                                >
                                  <div className="min-w-0">
                                    <div className="truncate font-semibold text-slate-800 dark:text-slate-100">
                                      {item.name} · {item.id}
                                    </div>
                                    <div className="truncate text-slate-500 dark:text-slate-400">
                                      {item.language_name} ({item.accent}) · {item.quality} · ~{item.estimated_size_mb} MB
                                    </div>
                                  </div>
                                  <button
                                    type="button"
                                    disabled={!isOnline || !piperAvailable || Boolean(installingVoiceId)}
                                    onClick={() => onInstallPiperVoice(item.id, false)}
                                    className="inline-flex shrink-0 items-center gap-1 rounded border border-blue-200 bg-blue-50 px-2 py-1 text-[10px] font-medium text-blue-800 hover:bg-blue-100 disabled:opacity-45 dark:border-blue-900/60 dark:bg-blue-950/60 dark:text-blue-200"
                                  >
                                    <Download className="h-2.5 w-2.5" />
                                    <span>{installingVoiceId === item.id ? 'Installing...' : 'Install'}</span>
                                  </button>
                                </div>
                              ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      {piperAvailable
                        ? 'Audio is synthesized locally on CPU, cached offline with integrity validation, and synced via HTMLAudio timing.'
                        : 'Start your local Piper FastAPI server (piper-tts\\scripts\\serve.ps1) and click Refresh Local Voices.'}
                    </p>
                    {onClearAudioCache && (
                      <div className="flex items-center gap-2">
                        <span className="text-[11px] text-slate-500 tabular-nums dark:text-slate-400">
                          Cached clips: {cachedAudioCount} (
                          {(cachedAudioBytes / (1024 * 1024)).toFixed(1)} MB)
                        </span>
                        <button
                          type="button"
                          onClick={onClearAudioCache}
                          disabled={clearingAudioCache}
                          className="inline-flex h-7 items-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                        >
                          <Trash2 className="h-3 w-3" />
                          <span>{clearingAudioCache ? 'Clearing...' : 'Clear Audio Cache'}</span>
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              ) : ttsProvider === 'browser' ? (
                <div className="space-y-3">
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                    <div>
                      <label
                        htmlFor="voice-lang-select"
                        className="mb-1 block text-[11px] font-medium text-slate-600 dark:text-slate-400"
                      >
                        Language
                      </label>
                      <select
                        id="voice-lang-select"
                        value={languageFilter}
                        onChange={(e) => onLanguageFilterChange(e.target.value)}
                        className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                      >
                        <option value="all">All available ({languages.length})</option>
                        {languages.map((lang) => (
                          <option key={lang.code} value={lang.code}>
                            {lang.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label
                        htmlFor="voice-gender-select"
                        className="mb-1 block text-[11px] font-medium text-slate-600 dark:text-slate-400"
                      >
                        Voice Style
                      </label>
                      <select
                        id="voice-gender-select"
                        value={genderFilter}
                        onChange={(e) => onGenderFilterChange(e.target.value as VoiceGender)}
                        className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                      >
                        <option value="all">All voices</option>
                        <option value="female">Female-sounding (when available)</option>
                        <option value="male">Male-sounding (when available)</option>
                      </select>
                    </div>

                    <div>
                      <label
                        htmlFor="browser-voice-select"
                        className="mb-1 block text-[11px] font-medium text-slate-600 dark:text-slate-400"
                      >
                        Voice ({filteredBrowserVoices.length} · ranked by naturalness)
                      </label>
                      <select
                        id="browser-voice-select"
                        value={selectedBrowserVoiceURI}
                        onChange={(e) => onSelectBrowserVoice(e.target.value)}
                        disabled={filteredBrowserVoices.length === 0}
                        className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                      >
                        {filteredBrowserVoices.length === 0 ? (
                          <option value="">No matching voices in this browser</option>
                        ) : (
                          filteredBrowserVoices.map((voice) => (
                            <option key={voice.voiceURI} value={voice.voiceURI}>
                              {voice.name} ({voice.lang})
                              {voice.qualityTier === 'natural' ? ' — Natural' : ''}
                            </option>
                          ))
                        )}
                      </select>
                    </div>
                  </div>

                  {/* Tone / Pitch refinement & optional one-click switch to Neural Voice */}
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-white px-3 py-2 dark:border-slate-800 dark:bg-slate-900">
                    <div className="flex items-center gap-3">
                      <label
                        htmlFor="voice-pitch-slider"
                        className="text-[11px] font-medium text-slate-600 whitespace-nowrap dark:text-slate-400"
                      >
                        Voice Tone
                      </label>
                      <input
                        id="voice-pitch-slider"
                        type="range"
                        min={0.85}
                        max={1.15}
                        step={0.02}
                        value={pitch}
                        onChange={(e) => onPitchChange(Number(e.target.value))}
                        aria-label="Browser voice tone pitch"
                        className="h-1.5 w-28 cursor-pointer appearance-none rounded-full bg-slate-200 accent-blue-700 dark:bg-slate-700 dark:accent-blue-500"
                      />
                      <span className="font-mono text-[11px] text-slate-500 tabular-nums dark:text-slate-400">
                        {pitch < 0.94 ? 'Warm' : pitch > 1.04 ? 'Bright' : 'Natural'} ({pitch.toFixed(2)})
                      </span>
                    </div>

                    {allowExternalTtsProviders && cloudVoiceReady && (
                      <button
                        type="button"
                        onClick={() => onProviderChange('gemini')}
                        className="text-[11px] font-semibold text-blue-700 hover:underline dark:text-blue-400"
                      >
                        Switch to optional external AI voice →
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <div className="space-y-3">
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                    {aiVoices.map((voice) => {
                      const selected = voice.id === selectedAiVoice;
                      return (
                        <button
                          key={voice.id}
                          type="button"
                          onClick={() => onSelectAiVoice(voice.id)}
                          className={`rounded-lg border p-2.5 text-left transition-colors ${
                            selected
                              ? 'border-blue-600 bg-blue-50/70 dark:border-blue-500 dark:bg-blue-950/40'
                              : 'border-slate-200 bg-white hover:border-slate-300 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-slate-700'
                          }`}
                        >
                          <div className="flex items-center justify-between text-xs font-semibold text-slate-900 dark:text-slate-100">
                            <span>{voice.name}</span>
                            <span className="text-[11px] font-normal capitalize text-slate-500 dark:text-slate-400">
                              {voice.gender}
                            </span>
                          </div>
                          <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                            {voice.description}
                          </p>
                        </button>
                      );
                    })}
                  </div>

                  {/* Narration Style Presets for lifelike pacing & inflection */}
                  <div>
                    <div className="mb-1.5 text-[11px] font-medium text-slate-600 dark:text-slate-400">
                      Narration Delivery Style
                    </div>
                    <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                      {NARRATION_STYLES.map((preset) => {
                        const active = preset.id === narrationStyle;
                        return (
                          <button
                            key={preset.id}
                            type="button"
                            onClick={() => onNarrationStyleChange(preset.id)}
                            className={`rounded-lg border px-2.5 py-1.5 text-left transition-colors ${
                              active
                                ? 'border-blue-600 bg-blue-50/70 text-blue-900 dark:border-blue-500 dark:bg-blue-950/40 dark:text-blue-200'
                                : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300 dark:hover:border-slate-700'
                            }`}
                          >
                            <div className="text-xs font-semibold">{preset.label}</div>
                            <div className="mt-0.5 line-clamp-1 text-[10px] text-slate-500 dark:text-slate-400">
                              {preset.description}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[11px] text-slate-500 dark:text-slate-400">
                <span>
                  Highlight sync: {wordHighlightActive ? 'Sentence + word boundary active' : 'Sentence-level synchronized'}
                </span>
                <span className="inline-flex items-center gap-1">
                  <Keyboard className="h-3 w-3" />
                  <span>
                    Shortcuts: Space Play/Pause · S Stop · ←/→ Skip 10s · ,/. Sentence · Shift+←/→ Para · [/] Speed · M Mute · R Resume
                  </span>
                </span>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Main Persistent Audio Player Bar */}
      <div className="mx-auto flex max-w-[1600px] flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2 sm:flex-nowrap sm:px-4">
        {/* Left: Transport Controls */}
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={onPrevPage}
            disabled={!hasReadableContent || currentPage <= 1}
            aria-label="Previous page audio"
            title="Previous page"
            className="hidden h-8 w-8 items-center justify-center rounded-lg text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 disabled:opacity-35 sm:inline-flex dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
          >
            <ChevronFirst className="h-4 w-4" />
          </button>

          <button
            type="button"
            onClick={onPrevParagraph}
            disabled={!hasReadableContent}
            aria-label="Previous paragraph"
            title="Previous paragraph (Shift+Left)"
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-700 transition-colors hover:bg-slate-100 hover:text-slate-950 disabled:opacity-35 dark:text-slate-200 dark:hover:bg-slate-800 dark:hover:text-white"
          >
            <SkipBack className="h-4 w-4" />
          </button>

          {onSkipBackward && (
            <button
              type="button"
              onClick={onSkipBackward}
              disabled={!hasReadableContent}
              aria-label="Skip backward 10 seconds"
              title="Skip back 10s (Left Arrow / J)"
              className="inline-flex h-8 items-center gap-0.5 rounded-lg px-1.5 font-mono text-[10px] font-semibold text-slate-700 transition-colors hover:bg-slate-100 hover:text-slate-950 disabled:opacity-35 dark:text-slate-200 dark:hover:bg-slate-800 dark:hover:text-white"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span className="hidden md:inline">10s</span>
            </button>
          )}

          {onPrevSentence && (
            <button
              type="button"
              onClick={onPrevSentence}
              disabled={!hasReadableContent || activeQueueIndex <= 0}
              aria-label="Previous sentence"
              title="Previous sentence (,)"
              className="hidden h-8 w-7 items-center justify-center rounded-lg text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-950 disabled:opacity-35 sm:inline-flex dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
          )}

          <button
            type="button"
            onClick={onPlayPause}
            disabled={!hasReadableContent}
            aria-label={
              status === 'playing'
                ? 'Pause narration'
                : status === 'paused'
                  ? 'Resume narration'
                  : 'Play narration'
            }
            className="inline-flex h-10 w-10 items-center justify-center rounded-full bg-blue-700 text-white shadow-xs transition-colors hover:bg-blue-800 disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 dark:bg-blue-600 dark:hover:bg-blue-500"
          >
            {status === 'loading' ? (
              <Loader2 className="h-4.5 w-4.5 animate-spin" />
            ) : status === 'playing' ? (
              <Pause className="h-4.5 w-4.5" />
            ) : (
              <Play className="ml-0.5 h-4.5 w-4.5" />
            )}
          </button>

          <button
            type="button"
            onClick={onStop}
            disabled={status === 'idle'}
            aria-label="Stop narration"
            title="Stop (S)"
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 disabled:opacity-35 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
          >
            <Square className="h-3.5 w-3.5 fill-current" />
          </button>

          {onNextSentence && (
            <button
              type="button"
              onClick={onNextSentence}
              disabled={!hasReadableContent || activeQueueIndex >= queueLength - 1}
              aria-label="Next sentence"
              title="Next sentence (.)"
              className="hidden h-8 w-7 items-center justify-center rounded-lg text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-950 disabled:opacity-35 sm:inline-flex dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          )}

          {onSkipForward && (
            <button
              type="button"
              onClick={onSkipForward}
              disabled={!hasReadableContent}
              aria-label="Skip forward 10 seconds"
              title="Skip forward 10s (Right Arrow / L)"
              className="inline-flex h-8 items-center gap-0.5 rounded-lg px-1.5 font-mono text-[10px] font-semibold text-slate-700 transition-colors hover:bg-slate-100 hover:text-slate-950 disabled:opacity-35 dark:text-slate-200 dark:hover:bg-slate-800 dark:hover:text-white"
            >
              <RotateCw className="h-3.5 w-3.5" />
              <span className="hidden md:inline">10s</span>
            </button>
          )}

          <button
            type="button"
            onClick={onRestart}
            disabled={!hasReadableContent}
            aria-label="Restart narration"
            title="Restart from beginning"
            className="hidden h-8 w-8 items-center justify-center rounded-lg text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 disabled:opacity-35 lg:inline-flex dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={onNextParagraph}
            disabled={!hasReadableContent}
            aria-label="Next paragraph"
            title="Next paragraph (Shift+Right)"
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-700 transition-colors hover:bg-slate-100 hover:text-slate-950 disabled:opacity-35 dark:text-slate-200 dark:hover:bg-slate-800 dark:hover:text-white"
          >
            <SkipForward className="h-4 w-4" />
          </button>

          <button
            type="button"
            onClick={onNextPage}
            disabled={!hasReadableContent || currentPage >= pageCount}
            aria-label="Next page audio"
            title="Next page"
            className="hidden h-8 w-8 items-center justify-center rounded-lg text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 disabled:opacity-35 sm:inline-flex dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
          >
            <ChevronLast className="h-4 w-4" />
          </button>
        </div>

        {/* Center: Progress Scrub Bar & Metadata */}
        <div className="order-last flex basis-full min-w-0 flex-col gap-1 sm:order-none sm:basis-auto sm:flex-1">
          <div className="flex items-center justify-between gap-2 text-[11px] text-slate-600 dark:text-slate-400">
            <div className="flex min-w-0 items-center gap-1.5 truncate">
              <span className="font-mono font-medium text-slate-900 tabular-nums dark:text-slate-100">
                Page {pageCount > 0 ? currentPage : 0}/{pageCount}
              </span>
              {activeParagraphNumber > 0 && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="tabular-nums">Para {activeParagraphNumber}</span>
                </>
              )}
              {queueLength > 0 && (
                <>
                  <span aria-hidden="true">·</span>
                  <span data-testid="reading-progress-indicator" className="font-mono tabular-nums">
                    Sent {Math.max(0, activeQueueIndex) + 1}/{queueLength} ({progressPercent}%)
                  </span>
                </>
              )}
              {checkpoint && (
                <button
                  type="button"
                  onClick={status === 'idle' && onResumeFromCheckpoint ? onResumeFromCheckpoint : onJumpToCheckpoint}
                  aria-label={
                    status === 'idle' && onResumeFromCheckpoint
                      ? `Resume from last position on page ${checkpoint.pageNumber}`
                      : `Jump to stop checkpoint on page ${checkpoint.pageNumber}`
                  }
                  title={`Stopped at Page ${checkpoint.pageNumber}, Para ${checkpoint.paragraphIndex + 1} — Click to ${status === 'idle' && onResumeFromCheckpoint ? 'resume (R)' : 'jump'}`}
                  className="ml-1 inline-flex shrink-0 items-center gap-1 rounded bg-emerald-50 px-1.5 py-0.5 font-medium text-emerald-800 transition-colors hover:bg-emerald-100 dark:bg-emerald-950/70 dark:text-emerald-300 dark:hover:bg-emerald-900/70"
                >
                  <Flag className="h-2.5 w-2.5 fill-current" />
                  <span className="tabular-nums">
                    {status === 'idle' && onResumeFromCheckpoint ? 'Resume' : 'Checkpoint'} · P.{checkpoint.pageNumber}
                  </span>
                </button>
              )}
              <span className="hidden sm:inline" aria-hidden="true">
                ·
              </span>
              <span className="hidden capitalize sm:inline">{readingMode} mode</span>
              {!isOnline ? (
                <span
                  data-testid="player-offline-indicator"
                  className={`ml-1 inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                    piperAvailable
                      ? 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300'
                      : 'bg-amber-50 text-amber-800 dark:bg-amber-950/70 dark:text-amber-300'
                  }`}
                  title={
                    piperAvailable
                      ? 'Internet disconnected — Local Piper TTS continues offline using installed models'
                      : 'Internet disconnected — Running locally without cloud services'
                  }
                >
                  <WifiOff className="h-2.5 w-2.5 shrink-0" />
                  <span>{piperAvailable ? 'Offline · Local Piper Active' : 'Offline · Local Only'}</span>
                </span>
              ) : (
                ttsProvider === 'piper' && (
                  <span
                    data-testid="player-offline-indicator"
                    className={`ml-1 hidden shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium lg:inline-flex ${
                      piperAvailable
                        ? 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
                        : 'bg-amber-50 text-amber-800 dark:bg-amber-950/70 dark:text-amber-300'
                    }`}
                  >
                    <span>{piperAvailable ? 'Local Piper (Offline-Ready)' : 'Piper Unavailable'}</span>
                  </span>
                )
              )}
            </div>

            <div className="font-mono tabular-nums whitespace-nowrap shrink-0">
              {formatDuration(elapsedSeconds)} / {formatDuration(totalSeconds)}
            </div>
          </div>

          <div className="relative flex items-center">
            <input
              type="range"
              min={0}
              max={Math.max(0, queueLength - 1)}
              value={Math.max(0, activeQueueIndex)}
              disabled={queueLength <= 1}
              onChange={(e) => onSeekIndex(Number(e.target.value))}
              aria-label="Reading playback progress"
              aria-valuetext={`Sentence ${Math.max(0, activeQueueIndex) + 1} of ${queueLength}`}
              className="h-1.5 w-full cursor-pointer appearance-none rounded-full bg-slate-200 accent-blue-700 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-slate-700 dark:accent-blue-500"
              style={{
                background:
                  queueLength > 1
                    ? `linear-gradient(to right, #1D4ED8 ${progressRatio * 100}%, rgba(148,163,184,0.35) ${progressRatio * 100}%)`
                    : undefined,
              }}
            />
          </div>
        </div>

        {/* Right: Speed, Voice, Volume, Settings */}
        <div className="ml-auto flex items-center gap-2 shrink-0 sm:ml-0">
          {/* Speed selector */}
          <label className="sr-only" htmlFor="playback-speed-select">
            Reading speed
          </label>
          <select
            id="playback-speed-select"
            value={speed}
            onChange={(e) => onSpeedChange(Number(e.target.value))}
            aria-label="Reading speed"
            className="h-8 rounded-lg border border-slate-200 bg-slate-50 px-2 font-mono text-xs font-medium text-slate-800 tabular-nums focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
          >
            {SUPPORTED_SPEEDS.map((s) => (
              <option key={s} value={s}>
                {s === 1 || s === 2 ? `${s}.0x` : `${s}x`}
              </option>
            ))}
          </select>

          {/* Compact Voice trigger button */}
          <button
            type="button"
            onClick={() => setSettingsOpen((prev) => !prev)}
            aria-expanded={settingsOpen}
            aria-label="Select voice"
            className="hidden h-8 max-w-[155px] items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100 md:inline-flex dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
          >
            <Headphones className="h-3.5 w-3.5 shrink-0 text-blue-700 dark:text-blue-400" />
            <span className="truncate">{activeVoiceLabel}</span>
          </button>

          {/* Volume */}
          <div className="hidden items-center gap-1.5 lg:flex">
            <button
              type="button"
              onClick={() => {
                if (volume > 0) {
                  setLastNonZeroVolume(volume);
                  onVolumeChange(0);
                } else {
                  onVolumeChange(lastNonZeroVolume || 1);
                }
              }}
              aria-label={volume === 0 ? 'Unmute audio' : 'Mute audio'}
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              {volume === 0 ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
            </button>
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={volume}
              onChange={(e) => onVolumeChange(Number(e.target.value))}
              aria-label="Audio volume"
              className="h-1.5 w-18 cursor-pointer appearance-none rounded-full bg-slate-200 accent-blue-700 dark:bg-slate-700 dark:accent-blue-500"
            />
          </div>

              {onSelectSleepTimer && (
                <button
                  type="button"
                  onClick={() => {
                    const order: Array<'off' | 'end_of_page' | number> = [
                      'off',
                      5,
                      15,
                      30,
                      60,
                      'end_of_page',
                    ];
                    const curIdx = order.indexOf(sleepTimerMode);
                    onSelectSleepTimer(order[(curIdx + 1) % order.length]);
                  }}
                  aria-label="Sleep timer"
                  title="Cycle sleep timer (T)"
                  className={`hidden h-8 items-center gap-1 rounded-lg border px-2 font-mono text-[11px] font-medium transition-colors sm:inline-flex ${
                    sleepTimerMode !== 'off'
                      ? 'border-indigo-500 bg-indigo-50 text-indigo-800 dark:border-indigo-500 dark:bg-indigo-950/60 dark:text-indigo-200'
                      : 'border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700'
                  }`}
                >
                  <Moon className="h-3.5 w-3.5" />
                  <span>{sleepTimerLabel}</span>
                </button>
              )}

          {/* Expand Settings button */}
          <button
            type="button"
            onClick={() => setSettingsOpen((prev) => !prev)}
            aria-expanded={settingsOpen}
            aria-label="Audio settings"
            className={`inline-flex h-9 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors whitespace-nowrap ${
              settingsOpen
                ? 'border-blue-600 bg-blue-50 text-blue-700 dark:border-blue-500 dark:bg-blue-950/60 dark:text-blue-300'
                : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700'
            }`}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Settings</span>
          </button>
        </div>
      </div>
    </div>
  );
}
