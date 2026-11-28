import React, { useMemo, useState } from 'react';
import {
  Check,
  Copy,
  History,
  Play,
  Search,
  Trash2,
} from 'lucide-react';
import type { GenerationHistoryEntry } from '../../types';

interface GenerationHistorySectionProps {
  entries: GenerationHistoryEntry[];
  onReplayEntry: (entry: GenerationHistoryEntry) => void;
  onDeleteEntry: (id: string) => void;
  onClearHistory: () => void;
  onGoToTts: () => void;
}

export function GenerationHistorySection({
  entries,
  onReplayEntry,
  onDeleteEntry,
  onClearHistory,
  onGoToTts,
}: GenerationHistorySectionProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [sourceFilter, setSourceFilter] = useState<'all' | 'tts' | 'reader'>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'completed' | 'error'>('all');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return entries.filter((item) => {
      if (sourceFilter !== 'all' && item.source !== sourceFilter) return false;
      if (statusFilter !== 'all' && item.status !== statusFilter) return false;
      if (!q) return true;
      return (
        item.inputText.toLowerCase().includes(q) ||
        item.voiceId.toLowerCase().includes(q) ||
        (item.documentTitle ?? '').toLowerCase().includes(q)
      );
    });
  }, [entries, searchQuery, sourceFilter, statusFilter]);

  const counts = useMemo(() => {
    let completed = 0;
    let errors = 0;
    let cached = 0;
    for (const e of entries) {
      if (e.status === 'error') errors++;
      else completed++;
      if (e.cached) cached++;
    }
    return { completed, errors, cached };
  }, [entries]);

  const handleCopy = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      window.setTimeout(() => {
        setCopiedId((cur) => (cur === id ? null : cur));
      }, 1600);
    } catch {
      // Clipboard blocked in restricted browser contexts
    }
  };

  return (
    <div className="mx-auto flex h-full w-full max-w-5xl flex-col gap-6 px-4 py-6 sm:px-8 sm:py-8">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-semibold tracking-tight text-slate-950 dark:text-white">
            Generation History
          </h1>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
            Log of speech syntheses from Text-to-Speech and PDF Reader with timings and replay controls.
          </p>
        </div>

        <button
          type="button"
          onClick={onClearHistory}
          disabled={entries.length === 0}
          className="inline-flex items-center gap-1.5 rounded-lg border border-red-200 bg-white px-3 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50 disabled:opacity-40 dark:border-red-900/60 dark:bg-slate-900 dark:text-red-300 dark:hover:bg-red-950/40"
        >
          <Trash2 className="h-3.5 w-3.5" />
          <span>Clear History</span>
        </button>
      </div>

      {/* Summary & Filters */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center gap-4 text-xs text-slate-600 dark:text-slate-400">
          <span>
            <strong className="font-mono text-slate-900 tabular-nums dark:text-white">
              {entries.length}
            </strong>{' '}
            total
          </span>
          <span>
            <strong className="font-mono text-emerald-700 tabular-nums dark:text-emerald-400">
              {counts.completed}
            </strong>{' '}
            completed
          </span>
          <span>
            <strong className="font-mono text-blue-700 tabular-nums dark:text-blue-400">
              {counts.cached}
            </strong>{' '}
            cache hits
          </span>
          {counts.errors > 0 && (
            <span>
              <strong className="font-mono text-red-600 tabular-nums">{counts.errors}</strong>{' '}
              errors
            </span>
          )}
        </div>

        <div className="flex flex-1 flex-wrap items-center justify-end gap-2">
          <div className="relative min-w-[200px] flex-1 sm:max-w-xs">
            <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-400" />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search text, voice, or PDF..."
              aria-label="Search generation history"
              className="w-full rounded-lg border border-slate-200 bg-slate-50 pl-8 pr-3 py-1.5 text-xs text-slate-900 placeholder-slate-400 focus:border-blue-600 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            />
          </div>
          <select
            aria-label="Filter by source"
            value={sourceFilter}
            onChange={(e) => setSourceFilter(e.target.value as 'all' | 'tts' | 'reader')}
            className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-800 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
          >
            <option value="all">All sources</option>
            <option value="tts">Text-to-Speech</option>
            <option value="reader">PDF Reader</option>
          </select>
          <select
            aria-label="Filter by status"
            value={statusFilter}
            onChange={(e) =>
              setStatusFilter(e.target.value as 'all' | 'completed' | 'error')
            }
            className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-800 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
          >
            <option value="all">All statuses</option>
            <option value="completed">Completed</option>
            <option value="error">Errors</option>
          </select>
        </div>
      </div>

      {filtered.length > 0 ? (
        <div className="overflow-hidden rounded-xl border border-slate-200 bg-white divide-y divide-slate-100 dark:border-slate-800 dark:bg-slate-900 dark:divide-slate-800">
          {filtered.map((item) => (
            <div
              key={item.id}
              className="flex flex-wrap items-start justify-between gap-3 px-4 py-3.5"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2 text-[11px]">
                  <span
                    className={`rounded px-1.5 py-0.5 font-medium ${
                      item.source === 'tts'
                        ? 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
                        : 'bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300'
                    }`}
                  >
                    {item.source === 'tts'
                      ? 'Text-to-Speech'
                      : `PDF${item.pageNumber ? ` · P.${item.pageNumber}` : ''}`}
                  </span>
                  <span className="font-mono text-slate-500 dark:text-slate-400">
                    {item.voiceId}
                  </span>
                  <span className="font-mono text-slate-500 tabular-nums">
                    {item.speed.toFixed(2)}x
                  </span>
                  {item.status === 'error' ? (
                    <span className="rounded bg-red-50 px-1.5 py-0.5 font-medium text-red-700 dark:bg-red-950/60 dark:text-red-300">
                      Error
                    </span>
                  ) : (
                    <>
                      <span className="font-mono text-slate-500 tabular-nums">
                        {item.durationSec.toFixed(2)}s audio
                      </span>
                      <span className="font-mono text-slate-500 tabular-nums">
                        {item.cached ? 'Cached' : `${item.synthMs} ms (${item.rtf}x RTF)`}
                      </span>
                    </>
                  )}
                  <span className="text-slate-400 dark:text-slate-500">
                    {new Date(item.createdAt).toLocaleString()}
                  </span>
                </div>

                <p className="mt-1.5 line-clamp-2 text-sm text-slate-900 dark:text-slate-100">
                  {item.inputText}
                </p>

                {item.errorMessage && (
                  <p className="mt-1 text-xs text-red-700 dark:text-red-300">
                    {item.errorMessage}
                  </p>
                )}
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => onReplayEntry(item)}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  <Play className="h-3 w-3" />
                  <span>Replay</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleCopy(item.id, item.inputText)}
                  aria-label="Copy text"
                  title="Copy text"
                  className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-slate-200 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  {copiedId === item.id ? (
                    <Check className="h-3.5 w-3.5 text-emerald-600" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => onDeleteEntry(item.id)}
                  aria-label="Delete history entry"
                  title="Delete entry"
                  className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-slate-200 text-slate-500 hover:border-red-300 hover:text-red-600 dark:border-slate-700 dark:text-slate-400"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="rounded-xl border border-dashed border-slate-200 px-4 py-12 text-center text-sm text-slate-500 dark:border-slate-800 dark:text-slate-400">
          <History className="mx-auto mb-2 h-6 w-6 opacity-50" />
          <p>
            {entries.length === 0
              ? 'No generation history recorded yet. Synthesized clips from Text-to-Speech and PDF Reader appear here.'
              : 'No history entries match your filters.'}
          </p>
          {entries.length === 0 && (
            <button
              type="button"
              onClick={onGoToTts}
              className="mt-3 rounded-lg bg-slate-900 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-slate-800 dark:bg-white dark:text-slate-950"
            >
              Generate Speech
            </button>
          )}
        </div>
      )}
    </div>
  );
}
