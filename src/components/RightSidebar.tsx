import React, { useEffect, useMemo, useState } from 'react';
import {
  Bookmark,
  BookmarkPlus,
  Cpu,
  Eye,
  MessageSquare,
  Plus,
  Send,
  Trash2,
  X,
} from 'lucide-react';
import type { LocalAICapabilities } from '../lib/localAi';
import type {
  AssistantMessage,
  BookmarkItem,
  PreprocessingDecisionRecord,
  ReadingNoteItem,
  SpokenContentPreferences,
} from '../types';

type RightTab = 'bookmarks' | 'notes' | 'assistant' | 'inspector';

interface RightSidebarProps {
  open: boolean;
  onCloseMobile: () => void;
  activeDocTitle: string | null;
  currentPage: number;
  currentSentenceText: string;
  selectedQuote: string;
  onClearSelectedQuote: () => void;
  bookmarks: BookmarkItem[];
  notes: ReadingNoteItem[];
  aiAvailable: boolean;
  isOnline: boolean;
  localAiCapabilities: LocalAICapabilities | null;
  assistantMessages: AssistantMessage[];
  assistantLoading: boolean;
  assistantError: string | null;
  decisions?: PreprocessingDecisionRecord[];
  spokenContent?: SpokenContentPreferences;
  openInspectorNonce?: number;
  onUpdateSpokenContent?: (patch: Partial<SpokenContentPreferences>) => void;
  onAddBookmark: (title: string) => void;
  onDeleteBookmark: (id: string) => void;
  onJumpToPage: (page: number) => void;
  onAddNote: (content: string, quote?: string) => void;
  onDeleteNote: (id: string) => void;
  onAskAssistant: (question: string) => void;
}

export function RightSidebar({
  open,
  onCloseMobile,
  activeDocTitle,
  currentPage,
  currentSentenceText,
  selectedQuote,
  onClearSelectedQuote,
  bookmarks,
  notes,
  aiAvailable,
  isOnline,
  localAiCapabilities,
  assistantMessages,
  assistantLoading,
  assistantError,
  decisions = [],
  spokenContent,
  openInspectorNonce,
  onUpdateSpokenContent,
  onAddBookmark,
  onDeleteBookmark,
  onJumpToPage,
  onAddNote,
  onDeleteNote,
  onAskAssistant,
}: RightSidebarProps) {
  const [tab, setTab] = useState<RightTab>('bookmarks');
  const [bookmarkTitle, setBookmarkTitle] = useState('');
  const [noteInput, setNoteInput] = useState('');
  const [assistantInput, setAssistantInput] = useState('');
  const [inspectorFilter, setInspectorFilter] = useState<
    'all' | 'skipped' | 'transformed' | 'heading' | 'table' | 'footnote'
  >('all');
  const [inspectorCurrentPageOnly, setInspectorCurrentPageOnly] = useState(false);

  useEffect(() => {
    if (openInspectorNonce && openInspectorNonce > 0) {
      setTab('inspector');
    }
  }, [openInspectorNonce]);

  const inspectorCounts = useMemo(() => {
    let skipped = 0;
    let transformed = 0;
    let headings = 0;
    let tables = 0;
    let footnotes = 0;
    for (const d of decisions) {
      if (d.action === 'skipped') skipped++;
      if (d.action === 'transformed') transformed++;
      if (d.contentKind === 'heading') headings++;
      if (d.contentKind === 'table') tables++;
      if (d.contentKind === 'footnote') footnotes++;
    }
    return { skipped, transformed, headings, tables, footnotes };
  }, [decisions]);

  const filteredDecisions = useMemo(() => {
    return decisions.filter((d) => {
      if (inspectorCurrentPageOnly && d.pageNumber !== currentPage) return false;
      if (inspectorFilter === 'skipped') return d.action === 'skipped';
      if (inspectorFilter === 'transformed') return d.action === 'transformed';
      if (inspectorFilter === 'heading') return d.contentKind === 'heading';
      if (inspectorFilter === 'table') return d.contentKind === 'table';
      if (inspectorFilter === 'footnote') return d.contentKind === 'footnote';
      return true;
    });
  }, [decisions, inspectorFilter, inspectorCurrentPageOnly, currentPage]);

  if (!open) return null;

  const handleCreateBookmark = (e: React.FormEvent) => {
    e.preventDefault();
    const label = bookmarkTitle.trim() || `Page ${currentPage}`;
    onAddBookmark(label);
    setBookmarkTitle('');
  };

  const handleCreateNote = (e: React.FormEvent) => {
    e.preventDefault();
    if (!noteInput.trim()) return;
    onAddNote(noteInput.trim(), selectedQuote || undefined);
    setNoteInput('');
    onClearSelectedQuote();
  };

  const handleAssistantSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!assistantInput.trim() || assistantLoading) return;
    onAskAssistant(assistantInput.trim());
    setAssistantInput('');
  };

  return (
    <>
      <div
        className="fixed inset-0 z-30 bg-slate-950/40 xl:hidden"
        onClick={onCloseMobile}
        aria-hidden="true"
      />

      <aside
        aria-label="Bookmarks, notes, and reading assistant"
        className="fixed inset-y-13 right-0 z-40 flex w-72 shrink-0 flex-col border-l border-slate-200 bg-white xl:static xl:inset-auto xl:z-auto xl:w-68 dark:border-slate-800 dark:bg-slate-900"
      >
        {/* Tab Bar */}
        <div className="flex items-center justify-between gap-1 border-b border-slate-200 p-2 dark:border-slate-800">
          <div
            role="tablist"
            aria-label="Workspace tools"
            className="grid flex-1 grid-cols-4 gap-0.5 rounded-lg bg-slate-100 p-0.5 dark:bg-slate-800"
          >
            {(
              [
                { id: 'bookmarks', label: `Marks (${bookmarks.length})` },
                { id: 'notes', label: `Notes (${notes.length})` },
                { id: 'assistant', label: 'AI' },
                { id: 'inspector', label: 'Inspect' },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={tab === item.id}
                onClick={() => setTab(item.id)}
                className={`rounded-md px-1.5 py-1.5 text-[11px] font-medium transition-colors whitespace-nowrap ${
                  tab === item.id
                    ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-white'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={onCloseMobile}
            aria-label="Close right sidebar"
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 xl:hidden dark:text-slate-400 dark:hover:bg-slate-800"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Bookmarks Tab */}
        {tab === 'bookmarks' && (
          <div className="flex flex-1 flex-col overflow-hidden">
            <form
              onSubmit={handleCreateBookmark}
              className="border-b border-slate-200 p-3 dark:border-slate-800"
            >
              <label
                htmlFor="bookmark-label-input"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                Bookmark Page {currentPage}
              </label>
              <div className="mt-1.5 flex gap-1.5">
                <input
                  id="bookmark-label-input"
                  type="text"
                  maxLength={160}
                  value={bookmarkTitle}
                  onChange={(e) => setBookmarkTitle(e.target.value)}
                  placeholder={`Label (default: Page ${currentPage})`}
                  disabled={!activeDocTitle}
                  className="min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900 placeholder-slate-400 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                />
                <button
                  type="submit"
                  disabled={!activeDocTitle}
                  aria-label="Add bookmark for current page"
                  className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg bg-blue-700 px-2.5 text-xs font-medium text-white transition-colors hover:bg-blue-800 disabled:opacity-40 dark:bg-blue-600 dark:hover:bg-blue-500"
                >
                  <BookmarkPlus className="h-3.5 w-3.5" />
                  <span>Add</span>
                </button>
              </div>
            </form>

            <div className="flex-1 space-y-2 overflow-y-auto p-3">
              {bookmarks.length === 0 ? (
                <div className="py-10 text-center">
                  <Bookmark className="mx-auto mb-2 h-5 w-5 text-slate-400" />
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    No bookmarks saved for this document yet.
                  </p>
                </div>
              ) : (
                bookmarks.map((bm) => (
                  <div
                    key={bm.id}
                    className="group flex items-start justify-between gap-2 rounded-lg border border-slate-200 p-2.5 transition-colors hover:border-slate-300 dark:border-slate-800 dark:hover:border-slate-700"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        onJumpToPage(bm.page);
                        onCloseMobile();
                      }}
                      className="min-w-0 flex-1 text-left"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-xs font-semibold text-slate-900 dark:text-slate-100">
                          {bm.title}
                        </span>
                        <span className="font-mono text-[11px] text-blue-700 tabular-nums shrink-0 dark:text-blue-400">
                          P.{bm.page}
                        </span>
                      </div>
                      {bm.excerpt && (
                        <p className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                          {bm.excerpt}
                        </p>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => onDeleteBookmark(bm.id)}
                      aria-label={`Delete bookmark ${bm.title}`}
                      className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-slate-400 hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-950/50 dark:hover:text-red-400"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {/* Notes Tab */}
        {tab === 'notes' && (
          <div className="flex flex-1 flex-col overflow-hidden">
            <form
              onSubmit={handleCreateNote}
              className="border-b border-slate-200 p-3 dark:border-slate-800"
            >
              <div className="flex items-center justify-between text-xs text-slate-600 dark:text-slate-400">
                <label htmlFor="reading-note-textarea" className="font-medium text-slate-700 dark:text-slate-300">
                  Note on Page {currentPage}
                </label>
                {currentSentenceText && !selectedQuote && (
                  <button
                    type="button"
                    onClick={() => setNoteInput((prev) => (prev ? `${prev}\n"${currentSentenceText}"` : `"${currentSentenceText}"\n`))}
                    className="text-[11px] font-medium text-blue-700 hover:underline dark:text-blue-400"
                  >
                    Quote active line
                  </button>
                )}
              </div>

              {selectedQuote && (
                <div className="mt-1.5 flex items-start justify-between gap-2 rounded-md border border-slate-200 bg-slate-50 p-2 text-[11px] text-slate-600 dark:border-slate-700 dark:bg-slate-800/80 dark:text-slate-300">
                  <span className="line-clamp-2 italic">&ldquo;{selectedQuote}&rdquo;</span>
                  <button
                    type="button"
                    onClick={onClearSelectedQuote}
                    aria-label="Clear quoted passage"
                    className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}

              <textarea
                id="reading-note-textarea"
                rows={3}
                maxLength={5000}
                value={noteInput}
                onChange={(e) => setNoteInput(e.target.value)}
                placeholder="Write a margin note or insight..."
                disabled={!activeDocTitle}
                className="mt-1.5 w-full resize-none rounded-lg border border-slate-300 bg-white p-2 text-xs text-slate-900 placeholder-slate-400 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              />
              <button
                type="submit"
                disabled={!activeDocTitle || !noteInput.trim()}
                className="mt-2 inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-40 dark:bg-blue-600 dark:hover:bg-blue-500"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>Save Note</span>
              </button>
            </form>

            <div className="flex-1 space-y-2.5 overflow-y-auto p-3">
              {notes.length === 0 ? (
                <div className="py-10 text-center text-xs text-slate-500 dark:text-slate-400">
                  Capture reading notes tied to specific pages and quotes.
                </div>
              ) : (
                notes.map((note) => (
                  <div
                    key={note.id}
                    className="rounded-lg border border-slate-200 p-2.5 dark:border-slate-800"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          onJumpToPage(note.page);
                          onCloseMobile();
                        }}
                        className="font-mono text-[11px] font-medium text-blue-700 hover:underline tabular-nums dark:text-blue-400"
                      >
                        Page {note.page}
                      </button>
                      <button
                        type="button"
                        onClick={() => onDeleteNote(note.id)}
                        aria-label={`Delete note from page ${note.page}`}
                        className="inline-flex h-6 w-6 items-center justify-center rounded text-slate-400 hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-950/50 dark:hover:text-red-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                    {note.quote && (
                      <p className="mt-1.5 rounded bg-slate-50 px-2 py-1 text-[11px] italic text-slate-600 dark:bg-slate-800/80 dark:text-slate-300">
                        &ldquo;{note.quote}&rdquo;
                      </p>
                    )}
                    <p className="mt-1.5 whitespace-pre-wrap text-xs leading-relaxed text-slate-800 dark:text-slate-200">
                      {note.content}
                    </p>
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {/* Optional AI & Offline Local Reading Assistant Tab */}
        {tab === 'assistant' && (
          <div className="flex flex-1 flex-col overflow-hidden">
            <div className="border-b border-slate-200 px-3 py-2.5 dark:border-slate-800">
              <div className="flex items-center justify-between gap-2">
                <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                  Reading Assistant
                </div>
                <span className="inline-flex items-center gap-1 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                  <Cpu className="h-3 w-3" />
                  <span>
                    {aiAvailable && isOnline
                      ? 'Cloud AI'
                      : localAiCapabilities?.webGpuSupported
                        ? 'Local / WebGPU Ready'
                        : 'Offline Excerpt'}
                  </span>
                </span>
              </div>
              <p className="mt-0.5 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                {aiAvailable && isOnline
                  ? 'Ask questions or summarize the active page and document.'
                  : localAiCapabilities?.summary ||
                    'Offline mode active: answers use local keyword matching against extracted PDF text.'}
              </p>
              {activeDocTitle && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {[
                    `Summarize page ${currentPage}`,
                    'List key takeaways',
                    'Explain the main concept simply',
                  ].map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      disabled={assistantLoading}
                      onClick={() => onAskAssistant(preset)}
                      className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-medium text-slate-700 transition-colors hover:border-blue-400 hover:text-blue-700 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:border-blue-500 dark:hover:text-blue-300"
                    >
                      {preset}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="flex-1 space-y-2.5 overflow-y-auto p-3">
              {assistantMessages.length === 0 ? (
                <div className="py-10 text-center">
                  <MessageSquare className="mx-auto mb-2 h-5 w-5 text-slate-400" />
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Ask a question about {activeDocTitle || 'your open PDF'}.
                  </p>
                </div>
              ) : (
                assistantMessages.map((msg) => (
                  <div
                    key={msg.id}
                    className={`rounded-lg p-2.5 text-xs leading-relaxed ${
                      msg.role === 'user'
                        ? 'ml-4 bg-blue-700 text-white dark:bg-blue-600'
                        : 'mr-2 border border-slate-200 bg-slate-50 text-slate-800 dark:border-slate-800 dark:bg-slate-800/70 dark:text-slate-200'
                    }`}
                  >
                    <div className="whitespace-pre-wrap">{msg.content}</div>
                  </div>
                ))
              )}

              {assistantLoading && (
                <div className="mr-2 rounded-lg border border-slate-200 bg-slate-50 p-2.5 text-xs text-slate-500 dark:border-slate-800 dark:bg-slate-800/70 dark:text-slate-400">
                  Reading document context…
                </div>
              )}

              {assistantError && (
                <div
                  role="alert"
                  className="rounded-lg border border-red-200 bg-red-50 p-2.5 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
                >
                  {assistantError}
                </div>
              )}
            </div>

            <form
              onSubmit={handleAssistantSubmit}
              className="flex items-center gap-1.5 border-t border-slate-200 p-2.5 dark:border-slate-800"
            >
              <input
                type="text"
                maxLength={2000}
                value={assistantInput}
                onChange={(e) => setAssistantInput(e.target.value)}
                placeholder={
                  aiAvailable && isOnline
                    ? 'Ask about this PDF...'
                    : 'Search / summarize page offline...'
                }
                disabled={!activeDocTitle || assistantLoading}
                aria-label="Ask reading assistant"
                className="min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900 placeholder-slate-400 focus:border-blue-600 focus:outline-none disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              />
              <button
                type="submit"
                disabled={!activeDocTitle || !assistantInput.trim() || assistantLoading}
                aria-label="Send question to reading assistant"
                className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-blue-700 text-white transition-colors hover:bg-blue-800 disabled:opacity-40 dark:bg-blue-600 dark:hover:bg-blue-500"
              >
                <Send className="h-3.5 w-3.5" />
              </button>
            </form>
          </div>
        )}

        {/* Document Structure & Preprocessing Decision Inspector */}
        {tab === 'inspector' && (
          <div className="flex flex-1 flex-col overflow-hidden">
            <div className="space-y-2 border-b border-slate-200 p-2.5 dark:border-slate-800">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-900 dark:text-slate-100">
                  <Eye className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                  <span>Preprocessing Inspector</span>
                </div>
                <label className="flex cursor-pointer items-center gap-1 text-[10px] text-slate-600 dark:text-slate-400">
                  <input
                    type="checkbox"
                    checked={inspectorCurrentPageOnly}
                    onChange={(e) => setInspectorCurrentPageOnly(e.target.checked)}
                    className="h-3 w-3 rounded accent-blue-700"
                  />
                  <span>Page {currentPage}</span>
                </label>
              </div>

              <div className="grid grid-cols-3 gap-1 text-center text-[10px]">
                <div className="rounded bg-slate-100 px-1.5 py-1 dark:bg-slate-800">
                  <div className="font-mono font-semibold text-slate-900 dark:text-white">
                    {inspectorCounts.headings}
                  </div>
                  <div className="text-slate-500 dark:text-slate-400">Headings</div>
                </div>
                <div className="rounded bg-amber-50 px-1.5 py-1 dark:bg-amber-950/40">
                  <div className="font-mono font-semibold text-amber-800 dark:text-amber-300">
                    {inspectorCounts.skipped}
                  </div>
                  <div className="text-amber-700 dark:text-amber-400">Skipped</div>
                </div>
                <div className="rounded bg-blue-50 px-1.5 py-1 dark:bg-blue-950/40">
                  <div className="font-mono font-semibold text-blue-800 dark:text-blue-300">
                    {inspectorCounts.transformed}
                  </div>
                  <div className="text-blue-700 dark:text-blue-400">Normalized</div>
                </div>
              </div>

              {spokenContent && onUpdateSpokenContent && (
                <div className="flex flex-wrap gap-1 pt-0.5">
                  {(
                    [
                      { key: 'includeHeadings', label: 'Headings' },
                      { key: 'includeTables', label: 'Tables' },
                      { key: 'includeFootnotes', label: 'Footnotes' },
                      { key: 'includeHeadersFooters', label: 'Headers/Page#' },
                      { key: 'mathExpressions', label: 'Math' },
                      { key: 'abbreviations', label: 'Abbrev' },
                    ] as const
                  ).map((toggle) => {
                    const active = Boolean(spokenContent[toggle.key]);
                    return (
                      <button
                        key={toggle.key}
                        type="button"
                        onClick={() => onUpdateSpokenContent({ [toggle.key]: !active })}
                        aria-pressed={active}
                        className={`rounded border px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
                          active
                            ? 'border-blue-600 bg-blue-50 text-blue-800 dark:border-blue-500 dark:bg-blue-950/60 dark:text-blue-200'
                            : 'border-slate-300 bg-white text-slate-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-400'
                        }`}
                      >
                        {active ? '✓ ' : ''}
                        {toggle.label}
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="flex flex-wrap gap-1">
                {(
                  [
                    { id: 'all', label: `All (${decisions.length})` },
                    { id: 'skipped', label: `Skipped (${inspectorCounts.skipped})` },
                    { id: 'transformed', label: `Normalized (${inspectorCounts.transformed})` },
                    { id: 'heading', label: `Headings (${inspectorCounts.headings})` },
                    { id: 'table', label: `Tables (${inspectorCounts.tables})` },
                    { id: 'footnote', label: `Footnotes (${inspectorCounts.footnotes})` },
                  ] as const
                ).map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => setInspectorFilter(f.id)}
                    className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                      inspectorFilter === f.id
                        ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                        : 'bg-slate-100 text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700'
                    }`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex-1 space-y-2 overflow-y-auto p-2.5">
              {filteredDecisions.length === 0 ? (
                <div className="py-10 text-center text-xs text-slate-500 dark:text-slate-400">
                  No matching preprocessing decisions on this view.
                </div>
              ) : (
                filteredDecisions.slice(0, 120).map((item) => (
                  <div
                    key={item.id}
                    data-testid="preprocessing-decision-item"
                    className="rounded-lg border border-slate-200 bg-white p-2 text-[11px] dark:border-slate-800 dark:bg-slate-900/70"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1">
                      <button
                        type="button"
                        onClick={() => {
                          onJumpToPage(item.pageNumber);
                          onCloseMobile();
                        }}
                        className="font-mono text-[10px] font-semibold text-blue-700 hover:underline dark:text-blue-400"
                      >
                        P.{item.pageNumber}
                        {typeof item.columnIndex === 'number' ? ` · Col ${item.columnIndex + 1}` : ''}
                      </button>
                      <div className="flex items-center gap-1">
                        <span className="rounded bg-slate-100 px-1 py-0.5 text-[9px] font-medium uppercase text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                          {item.contentKind}
                        </span>
                        <span
                          className={`rounded px-1.5 py-0.5 text-[9px] font-semibold ${
                            item.action === 'skipped'
                              ? 'bg-amber-100 text-amber-800 dark:bg-amber-950/70 dark:text-amber-300'
                              : item.action === 'transformed'
                                ? 'bg-blue-100 text-blue-800 dark:bg-blue-950/70 dark:text-blue-300'
                                : 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300'
                          }`}
                        >
                          {item.action}
                        </span>
                      </div>
                    </div>
                    <div className="mt-1 text-[10px] text-slate-500 dark:text-slate-400">
                      {item.reason}
                    </div>
                    <div className="mt-1 rounded bg-slate-50 px-1.5 py-1 text-slate-800 dark:bg-slate-800/80 dark:text-slate-200">
                      <span className="font-semibold text-slate-500 dark:text-slate-400">Orig: </span>
                      <span>{item.originalText}</span>
                    </div>
                    {item.spokenText !== null && item.spokenText !== item.originalText && (
                      <div className="mt-1 rounded bg-blue-50/70 px-1.5 py-1 text-slate-800 dark:bg-blue-950/40 dark:text-slate-200">
                        <span className="font-semibold text-blue-700 dark:text-blue-300">Spoken: </span>
                        <span>{item.spokenText}</span>
                      </div>
                    )}
                  </div>
                ))
              )}
              {filteredDecisions.length > 120 && (
                <div className="py-1 text-center text-[10px] text-slate-500 dark:text-slate-400">
                  Showing first 120 of {filteredDecisions.length} entries (enable Page {currentPage} filter to narrow).
                </div>
              )}
            </div>
          </div>
        )}
      </aside>
    </>
  );
}
