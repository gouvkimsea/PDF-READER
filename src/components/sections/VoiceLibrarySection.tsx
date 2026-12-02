import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Loader2,
  Mic,
  Play,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Star,
  Trash2,
} from 'lucide-react';
import { isValidVoiceModelId } from '../../lib/formatUtils';
import type {
  PiperVoiceCatalogItem,
  PiperVoiceOption,
  PiperVoiceValidationResult,
} from '../../types';

interface VoiceLibrarySectionProps {
  piperVoices: PiperVoiceOption[];
  defaultPiperVoice: string;
  selectedPiperVoice: string;
  unavailableModels: Array<{ id: string; reason: string; missing_files: string[] }>;
  catalog: PiperVoiceCatalogItem[];
  loadingCatalog: boolean;
  installingVoiceId: string | null;
  validatingVoiceId: string | null;
  removingVoiceId: string | null;
  previewingVoice: boolean;
  validationResult: PiperVoiceValidationResult | null;
  notice: string | null;
  errorMessage: string | null;
  onRefreshVoices: () => void;
  onLoadCatalog: (remote?: boolean) => void;
  onSelectVoice: (voiceId: string) => void;
  onSetDefaultVoice: (voiceId: string) => void;
  onValidateVoice: (voiceId: string) => void;
  onPreviewVoice: (voiceId: string) => void;
  onInstallVoice: (voiceId: string, forceRedownload?: boolean) => void;
  onRemoveVoice: (voiceId: string) => void;
  onOpenVoiceTraining: () => void;
  onDismissError: () => void;
}

export function VoiceLibrarySection({
  piperVoices,
  defaultPiperVoice,
  selectedPiperVoice,
  unavailableModels,
  catalog,
  loadingCatalog,
  installingVoiceId,
  validatingVoiceId,
  removingVoiceId,
  previewingVoice,
  validationResult,
  notice,
  errorMessage,
  onRefreshVoices,
  onLoadCatalog,
  onSelectVoice,
  onSetDefaultVoice,
  onValidateVoice,
  onPreviewVoice,
  onInstallVoice,
  onRemoveVoice,
  onOpenVoiceTraining,
  onDismissError,
}: VoiceLibrarySectionProps) {
  const [tab, setTab] = useState<'installed' | 'catalog'>('installed');
  const [searchQuery, setSearchQuery] = useState('');
  const [qualityFilter, setQualityFilter] = useState<'all' | 'low' | 'medium' | 'high'>('all');
  const [customVoiceId, setCustomVoiceId] = useState('');

  const filteredInstalled = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return piperVoices.filter((v) => {
      if (qualityFilter !== 'all' && v.quality.toLowerCase() !== qualityFilter) return false;
      if (!q) return true;
      return (
        v.id.toLowerCase().includes(q) ||
        (v.language_name ?? v.language ?? '').toLowerCase().includes(q) ||
        (v.accent ?? '').toLowerCase().includes(q)
      );
    });
  }, [piperVoices, searchQuery, qualityFilter]);

  const filteredCatalog = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return catalog.filter((item) => {
      if (qualityFilter !== 'all' && item.quality.toLowerCase() !== qualityFilter) return false;
      if (!q) return true;
      return (
        item.id.toLowerCase().includes(q) ||
        item.name.toLowerCase().includes(q) ||
        item.language_name.toLowerCase().includes(q) ||
        item.accent.toLowerCase().includes(q)
      );
    });
  }, [catalog, searchQuery, qualityFilter]);

  return (
    <div className="mx-auto flex h-full w-full max-w-5xl flex-col gap-6 px-4 py-6 sm:px-8 sm:py-8">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-semibold tracking-tight text-slate-950 dark:text-white">
            Voice Library
          </h1>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
            Manage installed local Piper ONNX voices, inspect compatibility, install models, or train custom voices.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onOpenVoiceTraining}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <Sparkles className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
            <span>Custom Voice Training</span>
          </button>
          <button
            type="button"
            onClick={() => {
              onRefreshVoices();
              onLoadCatalog(false);
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loadingCatalog ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {errorMessage && (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-2.5 text-xs text-red-800 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-200"
        >
          <span>{errorMessage}</span>
          <button type="button" onClick={onDismissError} className="font-medium underline">
            Dismiss
          </button>
        </div>
      )}

      {notice && (
        <div className="flex items-center gap-2 rounded-lg border border-blue-200 bg-blue-50 px-4 py-2.5 text-xs text-blue-900 dark:border-blue-900/50 dark:bg-blue-950/40 dark:text-blue-200">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span>{notice}</span>
        </div>
      )}

      {validationResult && (
        <div
          className={`rounded-lg border px-4 py-3 text-xs ${
            validationResult.valid
              ? 'border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-900/50 dark:bg-emerald-950/40 dark:text-emerald-200'
              : 'border-red-200 bg-red-50 text-red-900 dark:border-red-900/50 dark:bg-red-950/40 dark:text-red-200'
          }`}
        >
          <div className="font-semibold">
            Validation · {validationResult.id}
          </div>
          <div className="mt-0.5">{validationResult.summary}</div>
          {validationResult.errors.length > 0 && (
            <div className="mt-1 text-red-700 dark:text-red-300">
              {validationResult.errors.join(' ')}
            </div>
          )}
        </div>
      )}

      {unavailableModels.length > 0 && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/40 dark:text-amber-200">
          <div className="flex items-center gap-1.5 font-semibold">
            <AlertTriangle className="h-4 w-4" />
            <span>Incomplete Local Voice Models</span>
          </div>
          <ul className="mt-1 space-y-0.5 pl-5 list-disc">
            {unavailableModels.map((u) => (
              <li key={u.id}>
                <span className="font-mono">{u.id}</span>: {u.reason} (missing{' '}
                {u.missing_files.join(', ')})
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Search + Tabs */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          role="tablist"
          aria-label="Voice views"
          className="inline-flex rounded-lg border border-slate-200 bg-slate-100 p-0.5 dark:border-slate-800 dark:bg-slate-900"
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'installed'}
            onClick={() => setTab('installed')}
            className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
              tab === 'installed'
                ? 'bg-white text-slate-950 shadow-xs dark:bg-slate-800 dark:text-white'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
            }`}
          >
            Installed ({piperVoices.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'catalog'}
            onClick={() => {
              setTab('catalog');
              if (catalog.length === 0) onLoadCatalog(false);
            }}
            className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
              tab === 'catalog'
                ? 'bg-white text-slate-950 shadow-xs dark:bg-slate-800 dark:text-white'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
            }`}
          >
            Download Catalog ({catalog.length})
          </button>
        </div>

        <div className="flex flex-1 flex-wrap items-center justify-end gap-2 sm:flex-initial">
          <div className="relative min-w-[200px]">
            <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-400" />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search voice or language..."
              aria-label="Search voices"
              className="w-full rounded-lg border border-slate-200 bg-white pl-8 pr-3 py-1.5 text-xs text-slate-900 placeholder-slate-400 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
            />
          </div>
          <select
            aria-label="Filter by quality"
            value={qualityFilter}
            onChange={(e) =>
              setQualityFilter(e.target.value as 'all' | 'low' | 'medium' | 'high')
            }
            className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-800 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
          >
            <option value="all">All qualities</option>
            <option value="high">High quality</option>
            <option value="medium">Medium quality</option>
            <option value="low">Low / fast</option>
          </select>
        </div>
      </div>

      {tab === 'installed' ? (
        filteredInstalled.length > 0 ? (
          <div className="overflow-hidden rounded-xl border border-slate-200 bg-white divide-y divide-slate-100 dark:border-slate-800 dark:bg-slate-900 dark:divide-slate-800">
            {filteredInstalled.map((voice) => {
              const isSelected = voice.id === selectedPiperVoice;
              const isDefault = voice.id === defaultPiperVoice || voice.is_default;
              const sizeLabel =
                typeof voice.size_mb === 'number'
                  ? `${voice.size_mb.toFixed(1)} MB`
                  : typeof voice.size_bytes === 'number' && voice.size_bytes > 0
                    ? `${(voice.size_bytes / (1024 * 1024)).toFixed(1)} MB`
                    : '—';
              const canRemove = !isDefault && piperVoices.length > 1;
              return (
                <div
                  key={voice.id}
                  className={`flex flex-wrap items-center justify-between gap-3 px-4 py-3.5 ${
                    isSelected ? 'bg-blue-50/40 dark:bg-blue-950/20' : ''
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-sm font-medium text-slate-950 dark:text-white">
                        {voice.id}
                      </span>
                      {isDefault && (
                        <span className="inline-flex items-center gap-1 rounded bg-emerald-50 px-1.5 py-0.5 text-[11px] font-medium text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">
                          <Star className="h-2.5 w-2.5 fill-current" />
                          Default
                        </span>
                      )}
                      {isSelected && (
                        <span className="rounded bg-blue-100 px-1.5 py-0.5 text-[11px] font-medium text-blue-800 dark:bg-blue-950 dark:text-blue-200">
                          Active
                        </span>
                      )}
                      {voice.compatible !== false && (
                        <span className="text-[11px] text-slate-500 dark:text-slate-400">
                          CPU Compatible
                        </span>
                      )}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
                      <span>
                        {voice.language_name || voice.language}
                        {voice.accent ? ` (${voice.accent})` : ''}
                      </span>
                      <span>Quality: {voice.quality}</span>
                      <span className="font-mono tabular-nums">
                        {(voice.sample_rate / 1000).toFixed(1)} kHz
                      </span>
                      <span className="font-mono tabular-nums">{sizeLabel}</span>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => onSelectVoice(voice.id)}
                      className={`rounded-md px-2.5 py-1.5 text-xs font-medium ${
                        isSelected
                          ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-950'
                          : 'border border-slate-200 text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800'
                      }`}
                    >
                      {isSelected ? 'Selected' : 'Use'}
                    </button>
                    <button
                      type="button"
                      onClick={() => onPreviewVoice(voice.id)}
                      disabled={previewingVoice}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                    >
                      <Play className="h-3 w-3" />
                      <span>Preview</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => onValidateVoice(voice.id)}
                      disabled={validatingVoiceId === voice.id}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                    >
                      {validatingVoiceId === voice.id ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <ShieldCheck className="h-3 w-3" />
                      )}
                      <span>Validate</span>
                    </button>
                    {!isDefault && (
                      <button
                        type="button"
                        onClick={() => onSetDefaultVoice(voice.id)}
                        className="rounded-md border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                      >
                        Set Default
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => onRemoveVoice(voice.id)}
                      disabled={!canRemove || removingVoiceId === voice.id}
                      title={
                        isDefault
                          ? 'Default voice cannot be removed'
                          : piperVoices.length <= 1
                            ? 'At least one local voice must remain installed'
                            : 'Remove unused local voice'
                      }
                      aria-label={`Remove voice ${voice.id}`}
                      className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-slate-200 text-slate-500 hover:border-red-300 hover:text-red-600 disabled:opacity-35 dark:border-slate-700 dark:text-slate-400"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="rounded-xl border border-dashed border-slate-200 px-4 py-10 text-center text-sm text-slate-500 dark:border-slate-800 dark:text-slate-400">
            <Mic className="mx-auto mb-2 h-6 w-6 opacity-50" />
            <p>
              {piperVoices.length === 0
                ? 'No local Piper voice models found. Switch to Download Catalog to install a voice.'
                : 'No installed voices match your current search or filter.'}
            </p>
          </div>
        )
      ) : (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const cleanedId = customVoiceId.trim();
                if (!isValidVoiceModelId(cleanedId)) return;
                onInstallVoice(cleanedId, false);
                setCustomVoiceId('');
              }}
              className="flex flex-1 flex-wrap items-center gap-2"
            >
              <input
                type="text"
                value={customVoiceId}
                maxLength={80}
                onChange={(e) => setCustomVoiceId(e.target.value)}
                placeholder="Install any Piper model ID (e.g. en_GB-alba-medium)"
                aria-label="Custom Piper voice model ID"
                className="min-w-[240px] flex-1 rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs text-slate-900 placeholder-slate-400 focus:border-blue-600 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              />
              <button
                type="submit"
                disabled={!isValidVoiceModelId(customVoiceId) || installingVoiceId !== null}
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-45 dark:bg-white dark:text-slate-950"
              >
                <Download className="h-3.5 w-3.5" />
                <span>Install Voice</span>
              </button>
            </form>
            <button
              type="button"
              onClick={() => onLoadCatalog(true)}
              disabled={loadingCatalog}
              className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              {loadingCatalog ? 'Syncing...' : 'Sync Remote Catalog'}
            </button>
          </div>

          {filteredCatalog.length > 0 ? (
            <div className="overflow-hidden rounded-xl border border-slate-200 bg-white divide-y divide-slate-100 dark:border-slate-800 dark:bg-slate-900 dark:divide-slate-800">
              {filteredCatalog.map((item) => {
                const isInstalling = installingVoiceId === item.id;
                return (
                  <div
                    key={item.id}
                    className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-sm font-medium text-slate-950 dark:text-white">
                          {item.id}
                        </span>
                        {item.installed && (
                          <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[11px] font-medium text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">
                            Installed
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-400">
                        {item.description}
                      </p>
                      <div className="mt-1 flex flex-wrap gap-3 text-[11px] text-slate-500 dark:text-slate-400">
                        <span>
                          {item.language_name} ({item.accent})
                        </span>
                        <span>Quality: {item.quality}</span>
                        <span className="font-mono tabular-nums">
                          ~{item.estimated_size_mb} MB
                        </span>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => onInstallVoice(item.id, item.installed)}
                      disabled={isInstalling || installingVoiceId !== null}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200 dark:hover:bg-slate-800"
                    >
                      {isInstalling ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          <span>Installing...</span>
                        </>
                      ) : (
                        <>
                          <Download className="h-3.5 w-3.5" />
                          <span>{item.installed ? 'Reinstall' : 'Install'}</span>
                        </>
                      )}
                    </button>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="rounded-xl border border-dashed border-slate-200 px-4 py-10 text-center text-sm text-slate-500 dark:border-slate-800 dark:text-slate-400">
              {loadingCatalog
                ? 'Loading voice catalog...'
                : 'No downloadable voices match your filter.'}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
