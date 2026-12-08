import React, { useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { formatBytes } from '../../lib/formatUtils';
import { NARRATION_STYLES, SUPPORTED_SPEEDS } from '../../lib/voiceUtils';
import type {
  NarrationStyleId,
  SpokenContentPreferences,
  TTSProviderId,
  UserPreferences,
} from '../../types';

interface SettingsSectionProps {
  prefs: UserPreferences;
  piperAvailable: boolean;
  piperApiKey: string;
  aiAvailable: boolean;
  isOnline: boolean;
  retryingConnection: boolean;
  localCacheCount: number;
  localCacheBytes: number;
  historyCount: number;
  onUpdatePrefs: (patch: Partial<UserPreferences>) => void;
  onUpdateSpokenContent: (patch: Partial<SpokenContentPreferences>) => void;
  onChangePiperApiKey: (apiKey: string) => void;
  onProviderChange: (provider: TTSProviderId) => void;
  onToggleExternalProviders: (enabled: boolean) => void;
  onRetryConnection: () => void;
  onClearLocalCache: () => Promise<void>;
  onClearServerCache: (expiredOnly: boolean) => Promise<void>;
  onClearHistory: () => void;
}

export function SettingsSection({
  prefs,
  piperAvailable,
  piperApiKey,
  aiAvailable,
  isOnline,
  retryingConnection,
  localCacheCount,
  localCacheBytes,
  historyCount,
  onUpdatePrefs,
  onUpdateSpokenContent,
  onChangePiperApiKey,
  onProviderChange,
  onToggleExternalProviders,
  onRetryConnection,
  onClearLocalCache,
  onClearServerCache,
  onClearHistory,
}: SettingsSectionProps) {
  const [clearingTarget, setClearingTarget] = useState<'local' | 'server' | null>(null);
  const [cacheFeedback, setCacheFeedback] = useState<string | null>(null);

  const handleClearCacheAction = async (target: 'local' | 'server') => {
    if (clearingTarget !== null) return;
    setClearingTarget(target);
    setCacheFeedback(null);
    try {
      if (target === 'local') {
        await onClearLocalCache();
        setCacheFeedback('Local browser audio cache cleared.');
      } else {
        await onClearServerCache(false);
        setCacheFeedback('Local Piper server audio cache cleared.');
      }
    } catch (err) {
      setCacheFeedback(
        err instanceof Error ? err.message : 'Unable to clear audio cache right now.'
      );
    } finally {
      setClearingTarget(null);
    }
  };

  return (
    <div className="mx-auto flex h-full w-full max-w-4xl flex-col gap-6 px-4 py-6 sm:px-8 sm:py-8">
      <div>
        <h1 className="font-display text-2xl font-semibold tracking-tight text-slate-950 dark:text-white">
          Settings
        </h1>
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
          Configure appearance, speech defaults, academic document parsing, and offline storage.
        </p>
      </div>

      {/* 1. Appearance & Reader */}
      <section className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
        <h2 className="text-sm font-semibold text-slate-950 dark:text-white">
          Appearance &amp; PDF Reader
        </h2>

        <div className="mt-4 divide-y divide-slate-100 dark:divide-slate-800">
          <div className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0">
            <div>
              <div className="text-sm font-medium text-slate-900 dark:text-slate-100">
                Color Theme
              </div>
              <div className="text-xs text-slate-500 dark:text-slate-400">
                Switch between clean light and low-glare dark workspace themes.
              </div>
            </div>
            <div className="inline-flex rounded-lg border border-slate-200 bg-slate-100 p-0.5 dark:border-slate-700 dark:bg-slate-950">
              {(['light', 'dark'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => onUpdatePrefs({ theme: mode })}
                  aria-pressed={prefs.theme === mode}
                  className={`rounded-md px-3 py-1 text-xs font-medium capitalize ${
                    prefs.theme === mode
                      ? 'bg-white text-slate-950 shadow-xs dark:bg-slate-800 dark:text-white'
                      : 'text-slate-600 hover:text-slate-900 dark:text-slate-400'
                  }`}
                >
                  {mode}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 py-3 last:pb-0">
            <div>
              <div className="text-sm font-medium text-slate-900 dark:text-slate-100">
                Automatic Page Navigation
              </div>
              <div className="text-xs text-slate-500 dark:text-slate-400">
                Follow along smoothly by turning PDF pages automatically as playback advances.
              </div>
            </div>
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-slate-700 dark:text-slate-300">
              <input
                type="checkbox"
                checked={prefs.autoPageNavigation}
                onChange={(e) => onUpdatePrefs({ autoPageNavigation: e.target.checked })}
                className="h-4 w-4 accent-blue-600"
              />
              <span>{prefs.autoPageNavigation ? 'Enabled' : 'Disabled'}</span>
            </label>
          </div>
        </div>
      </section>

      {/* 2. Speech Engine & Defaults */}
      <section className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-slate-950 dark:text-white">
            Speech Engine &amp; Defaults
          </h2>
          <button
            type="button"
            onClick={onRetryConnection}
            disabled={retryingConnection}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            <RefreshCw className={`h-3 w-3 ${retryingConnection ? 'animate-spin' : ''}`} />
            <span>{piperAvailable ? 'Piper Connected' : 'Reconnect Piper'}</span>
          </button>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <label
              htmlFor="settings-provider"
              className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300"
            >
              Primary TTS Provider
            </label>
            <select
              id="settings-provider"
              value={prefs.ttsProvider}
              onChange={(e) => onProviderChange(e.target.value as TTSProviderId)}
              className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            >
              <option value="piper">Piper Local Offline CPU</option>
              <option value="browser">Browser OS Speech</option>
              <option
                value="gemini"
                disabled={!prefs.allowExternalTtsProviders || !isOnline || !aiAvailable}
              >
                AI Cloud Voice (Opt-In Only)
              </option>
            </select>
          </div>

          <div>
            <label
              htmlFor="settings-speed"
              className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300"
            >
              Default Reading Speed
            </label>
            <select
              id="settings-speed"
              value={prefs.speed}
              onChange={(e) => onUpdatePrefs({ speed: Number(e.target.value) })}
              className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            >
              {SUPPORTED_SPEEDS.map((s) => (
                <option key={s} value={s}>
                  {s.toFixed(2).replace(/\.00$/, '.0')}x
                </option>
              ))}
            </select>
          </div>

          <div>
            <label
              htmlFor="settings-language-mode"
              className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300"
            >
              Language &amp; Voice Selection
            </label>
            <select
              id="settings-language-mode"
              value={prefs.voiceSelectionMode}
              onChange={(e) =>
                onUpdatePrefs({ voiceSelectionMode: e.target.value as 'auto' | 'manual' })
              }
              className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            >
              <option value="auto">Auto-detect language &amp; pick compatible local voice</option>
              <option value="manual">Manual voice override (always use selected voice)</option>
            </select>
          </div>

          <div>
            <label
              htmlFor="settings-style"
              className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300"
            >
              Narration Style
            </label>
            <select
              id="settings-style"
              value={prefs.narrationStyle}
              onChange={(e) =>
                onUpdatePrefs({ narrationStyle: e.target.value as NarrationStyleId })
              }
              className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            >
              {NARRATION_STYLES.map((style) => (
                <option key={style.id} value={style.id}>
                  {style.label}
                </option>
              ))}
            </select>
          </div>

          <div>
            <div className="mb-1.5 flex items-center justify-between text-xs font-medium text-slate-700 dark:text-slate-300">
              <label htmlFor="settings-volume">Output Volume</label>
              <span className="font-mono tabular-nums">{Math.round(prefs.volume * 100)}%</span>
            </div>
            <input
              id="settings-volume"
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={prefs.volume}
              onChange={(e) => onUpdatePrefs({ volume: Number(e.target.value) })}
              className="mt-2.5 w-full accent-blue-600"
            />
          </div>
        </div>

          <label className="mt-4 flex cursor-pointer items-center justify-between gap-3 border-t border-slate-100 pt-3 text-xs text-slate-700 dark:border-slate-800 dark:text-slate-300">
            <span>
              Allow optional external cloud AI voices when online (disabled by default for offline privacy)
            </span>
            <input
              type="checkbox"
              checked={prefs.allowExternalTtsProviders}
              onChange={(e) => onToggleExternalProviders(e.target.checked)}
              className="h-4 w-4 accent-blue-600"
            />
          </label>

          <div className="mt-4 border-t border-slate-100 pt-3 dark:border-slate-800">
            <label
              htmlFor="settings-piper-api-key"
              className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300"
            >
              Piper Platform API Key (Optional)
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <input
                id="settings-piper-api-key"
                type="password"
                value={piperApiKey}
                onChange={(e) => onChangePiperApiKey(e.target.value)}
                placeholder="Required only when PIPER_API_KEYS is set on server"
                autoComplete="off"
                className="min-w-[240px] flex-1 rounded-lg border border-slate-200 bg-white px-3 py-1.5 font-mono text-xs text-slate-900 placeholder-slate-400 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              />
              {piperApiKey && (
                <button
                  type="button"
                  onClick={() => onChangePiperApiKey('')}
                  className="rounded-md border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300"
                >
                  Clear
                </button>
              )}
            </div>
          </div>
      </section>

      {/* 3. Academic & Text Preprocessing */}
      <section className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
        <h2 className="text-sm font-semibold text-slate-950 dark:text-white">
          Document Content &amp; Normalization
        </h2>
        <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
          Original PDF text always stays untouched while these filters decide what gets spoken and how symbols normalize.
        </p>

        <div className="mt-4 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          {(
            [
              ['includeHeadings', 'Read headings & section titles'],
              ['includeBody', 'Read main body paragraphs'],
              ['includeTables', 'Read multi-column table rows'],
              ['includeFootnotes', 'Include page footnotes'],
              ['includeHeadersFooters', 'Include running headers & page numbers'],
              ['mathExpressions', 'Normalize math symbols & equations'],
              ['abbreviations', 'Expand scholarly abbreviations (et al., Sec., Fig.)'],
            ] as Array<[keyof SpokenContentPreferences, string]>
          ).map(([key, label]) => (
            <label
              key={key}
              className="flex cursor-pointer items-center justify-between gap-2 rounded-lg border border-slate-200 px-3 py-2 text-xs text-slate-800 dark:border-slate-800 dark:text-slate-200"
            >
              <span>{label}</span>
              <input
                type="checkbox"
                checked={Boolean(prefs.spokenContent[key])}
                onChange={(e) => onUpdateSpokenContent({ [key]: e.target.checked })}
                className="h-4 w-4 accent-blue-600"
              />
            </label>
          ))}
        </div>
      </section>

      {/* 4. Storage & Keyboard Shortcuts */}
      <section className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
        <h2 className="text-sm font-semibold text-slate-950 dark:text-white">
          Offline Storage &amp; Keyboard Shortcuts
        </h2>

        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg bg-slate-50 p-3.5 text-xs dark:bg-slate-950">
          <div className="space-y-0.5 text-slate-600 dark:text-slate-400">
            <div>
              Local IndexedDB audio cache:{' '}
              <strong className="font-mono text-slate-900 dark:text-white">
                {localCacheCount} clips ({formatBytes(localCacheBytes)})
              </strong>
            </div>
            <div>
              Recorded generation history:{' '}
              <strong className="font-mono text-slate-900 dark:text-white">
                {historyCount} entries
              </strong>
            </div>
          </div>

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={clearingTarget !== null}
              onClick={() => void handleClearCacheAction('local')}
              className="rounded-md border border-slate-200 bg-white px-2.5 py-1.5 font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
            >
              {clearingTarget === 'local' ? 'Clearing Local...' : 'Clear Local Cache'}
            </button>
            <button
              type="button"
              disabled={!piperAvailable || clearingTarget !== null}
              onClick={() => void handleClearCacheAction('server')}
              className="rounded-md border border-slate-200 bg-white px-2.5 py-1.5 font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
            >
              {clearingTarget === 'server' ? 'Clearing Server...' : 'Clear Server Cache'}
            </button>
            <button
              type="button"
              disabled={historyCount === 0}
              onClick={onClearHistory}
              className="rounded-md border border-red-200 bg-white px-2.5 py-1.5 font-medium text-red-700 hover:bg-red-50 disabled:opacity-40 dark:border-red-900/60 dark:bg-slate-900 dark:text-red-300"
            >
              Clear History
            </button>
          </div>
        </div>
        {cacheFeedback && (
          <p role="status" className="mt-2 text-xs text-slate-600 dark:text-slate-300">
            {cacheFeedback}
          </p>
        )}

        <div className="mt-4 grid grid-cols-2 gap-x-6 gap-y-1.5 text-xs text-slate-600 sm:grid-cols-3 dark:text-slate-400">
          <div><kbd className="font-mono text-slate-900 dark:text-slate-200">Space</kbd> Play / Pause</div>
          <div><kbd className="font-mono text-slate-900 dark:text-slate-200">← / →</kbd> Prev / Next Sentence</div>
          <div><kbd className="font-mono text-slate-900 dark:text-slate-200">J / L</kbd> Skip ±10s</div>
          <div><kbd className="font-mono text-slate-900 dark:text-slate-200">, / .</kbd> Prev / Next Paragraph</div>
          <div><kbd className="font-mono text-slate-900 dark:text-slate-200">[ / ]</kbd> Reading Speed</div>
          <div><kbd className="font-mono text-slate-900 dark:text-slate-200">R / T</kbd> Resume / Sleep Timer</div>
        </div>
      </section>
    </div>
  );
}
