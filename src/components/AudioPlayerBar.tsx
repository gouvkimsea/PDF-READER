import React, { useState } from 'react';
import {
  ChevronFirst,
  ChevronLast,
  Flag,
  Headphones,
  Loader2,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  Square,
  Volume2,
  VolumeX,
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
  PlaybackStatus,
  ReadingCheckpoint,
  ReadingMode,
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
  aiAvailable: boolean;
  isOnline: boolean;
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
  onPlayPause: () => void;
  onStop: () => void;
  onPrevParagraph: () => void;
  onNextParagraph: () => void;
  onPrevPage: () => void;
  onNextPage: () => void;
  onSeekIndex: (index: number) => void;
  onSpeedChange: (speed: number) => void;
  onVolumeChange: (volume: number) => void;
  onPitchChange: (pitch: number) => void;
  onNarrationStyleChange: (style: NarrationStyleId) => void;
  onReadingModeChange: (mode: ReadingMode) => void;
  onProviderChange: (provider: TTSProviderId) => void;
  onSelectBrowserVoice: (uri: string) => void;
  onSelectAiVoice: (id: string) => void;
  onLanguageFilterChange: (lang: string) => void;
  onGenderFilterChange: (gender: VoiceGender) => void;
  onPreviewVoice: () => void;
  onDismissError: () => void;
  onJumpToCheckpoint: () => void;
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
  aiAvailable,
  isOnline,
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
  onPlayPause,
  onStop,
  onPrevParagraph,
  onNextParagraph,
  onPrevPage,
  onNextPage,
  onSeekIndex,
  onSpeedChange,
  onVolumeChange,
  onPitchChange,
  onNarrationStyleChange,
  onReadingModeChange,
  onProviderChange,
  onSelectBrowserVoice,
  onSelectAiVoice,
  onLanguageFilterChange,
  onGenderFilterChange,
  onPreviewVoice,
  onDismissError,
  onJumpToCheckpoint,
}: AudioPlayerBarProps) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [lastNonZeroVolume, setLastNonZeroVolume] = useState(1);

  const languages = getAvailableLanguages(browserVoices);
  const filteredBrowserVoices = filterBrowserVoices(browserVoices, languageFilter, genderFilter);

  const activeBrowserVoice = browserVoices.find((v) => v.voiceURI === selectedBrowserVoiceURI);
  const activeAiVoiceObj = aiVoices.find((v) => v.id === selectedAiVoice);

  const cloudVoiceReady = aiAvailable && isOnline;
  const effectiveProvider: TTSProviderId =
    ttsProvider === 'gemini' && !isOnline ? 'browser' : ttsProvider;

  const activeVoiceLabel =
    effectiveProvider === 'gemini'
      ? `AI · ${activeAiVoiceObj?.name ?? selectedAiVoice}`
      : activeBrowserVoice
        ? activeBrowserVoice.name
        : browserVoices.length === 0
          ? 'Offline voice ready'
          : 'System default';

  const progressRatio = queueLength > 1 ? Math.max(0, activeQueueIndex) / (queueLength - 1) : 0;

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
            {ttsProvider === 'browser' && cloudVoiceReady && (
              <button
                type="button"
                onClick={() => onProviderChange('gemini')}
                className="rounded-md bg-amber-800 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-amber-900 dark:bg-amber-600 dark:hover:bg-amber-500"
              >
                Use AI Neural Voice
              </button>
            )}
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
                <div className="grid grid-cols-2 gap-1 rounded-lg bg-slate-200/80 p-1 dark:bg-slate-800">
                  <button
                    type="button"
                    onClick={() => onProviderChange('browser')}
                    className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                      ttsProvider === 'browser'
                        ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-white'
                        : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                    }`}
                  >
                    Browser Speech
                  </button>
                  <button
                    type="button"
                    onClick={() => onProviderChange('gemini')}
                    className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                      ttsProvider === 'gemini'
                        ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-white'
                        : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                    }`}
                  >
                    AI Neural Voice
                  </button>
                </div>
                <p className="mt-1.5 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                  {ttsProvider === 'browser'
                    ? 'Uses built-in browser Web Speech synthesis (local/OS voices — works offline with zero network dependency).'
                    : !isOnline
                      ? 'Offline mode active: automatically falling back to Browser Speech until connection returns.'
                      : aiAvailable
                        ? 'Uses cloud Gemini Neural TTS with natural studio pacing and local IndexedDB audio caching.'
                        : 'Cloud neural TTS is not configured on this server. Browser Web Speech remains fully available offline.'}
                </p>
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
            </div>

            {/* Column 2: Voice Selection & Filters */}
            <div className="space-y-2.5 md:col-span-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs font-semibold text-slate-800 dark:text-slate-100">
                  {ttsProvider === 'browser' ? 'Browser Voice Settings' : 'Neural Studio Voices'}
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={onPreviewVoice}
                    disabled={previewingVoice || (effectiveProvider === 'gemini' && !cloudVoiceReady)}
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

              {ttsProvider === 'browser' ? (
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

                    {cloudVoiceReady && (
                      <button
                        type="button"
                        onClick={() => onProviderChange('gemini')}
                        className="text-[11px] font-semibold text-blue-700 hover:underline dark:text-blue-400"
                      >
                        Switch to AI Neural Voice for studio narration →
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
                <span>Preferences &amp; reading position save automatically.</span>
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
            title="Previous paragraph"
            className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-slate-700 transition-colors hover:bg-slate-100 hover:text-slate-950 disabled:opacity-35 dark:text-slate-200 dark:hover:bg-slate-800 dark:hover:text-white"
          >
            <SkipBack className="h-4 w-4" />
          </button>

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
            title="Stop"
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 disabled:opacity-35 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
          >
            <Square className="h-3.5 w-3.5 fill-current" />
          </button>

          <button
            type="button"
            onClick={onNextParagraph}
            disabled={!hasReadableContent}
            aria-label="Next paragraph"
            title="Next paragraph"
            className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-slate-700 transition-colors hover:bg-slate-100 hover:text-slate-950 disabled:opacity-35 dark:text-slate-200 dark:hover:bg-slate-800 dark:hover:text-white"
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
              <span className="hidden sm:inline" aria-hidden="true">
                ·
              </span>
              <span className="hidden capitalize sm:inline">{readingMode} mode</span>
              {checkpoint && (
                <button
                  type="button"
                  onClick={onJumpToCheckpoint}
                  aria-label={`Jump to stop checkpoint on page ${checkpoint.pageNumber}`}
                  title={`Stopped at Page ${checkpoint.pageNumber}, Para ${checkpoint.paragraphIndex + 1} — Click to jump`}
                  className="ml-1 inline-flex shrink-0 items-center gap-1 rounded bg-emerald-50 px-1.5 py-0.5 font-medium text-emerald-800 transition-colors hover:bg-emerald-100 dark:bg-emerald-950/70 dark:text-emerald-300 dark:hover:bg-emerald-900/70"
                >
                  <Flag className="h-2.5 w-2.5 fill-current" />
                  <span className="tabular-nums">Checkpoint · P.{checkpoint.pageNumber}</span>
                </button>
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
