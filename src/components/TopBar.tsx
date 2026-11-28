import React, { useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Maximize2,
  Minimize2,
  Moon,
  PanelLeft,
  PanelRight,
  Search,
  Sun,
  Upload,
  WifiOff,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { PWAInstallButton } from './PWAInstallButton';
import type { SearchMatch } from '../types';

interface TopBarProps {
  documentTitle: string | null;
  currentPage: number;
  pageCount: number;
  zoom: number;
  theme: 'light' | 'dark';
  isOnline: boolean;
  piperAvailable?: boolean;
  isFullscreen: boolean;
  leftSidebarOpen: boolean;
  rightSidebarOpen: boolean;
  searchOpen: boolean;
  searchQuery: string;
  searchMatches: SearchMatch[];
  activeSearchIndex: number;
  onToggleLeftSidebar: () => void;
  onToggleRightSidebar: () => void;
  onPageChange: (page: number) => void;
  onZoomChange: (zoom: number) => void;
  onFitWidth: () => void;
  onToggleSearch: () => void;
  onSearchQueryChange: (q: string) => void;
  onNextSearchMatch: () => void;
  onPrevSearchMatch: () => void;
  onToggleTheme: () => void;
  onToggleFullscreen: () => void;
  onUploadFile: (file: File) => void;
}

export function TopBar({
  documentTitle,
  currentPage,
  pageCount,
  zoom,
  theme,
  isOnline,
  piperAvailable = false,
  isFullscreen,
  leftSidebarOpen,
  rightSidebarOpen,
  searchOpen,
  searchQuery,
  searchMatches,
  activeSearchIndex,
  onToggleLeftSidebar,
  onToggleRightSidebar,
  onPageChange,
  onZoomChange,
  onFitWidth,
  onToggleSearch,
  onSearchQueryChange,
  onNextSearchMatch,
  onPrevSearchMatch,
  onToggleTheme,
  onToggleFullscreen,
  onUploadFile,
}: TopBarProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [pageInput, setPageInput] = useState<string>('');
  const [editingPage, setEditingPage] = useState(false);

  const handlePageSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = parseInt(pageInput, 10);
    if (!Number.isNaN(parsed) && pageCount > 0) {
      onPageChange(Math.max(1, Math.min(pageCount, parsed)));
    }
    setEditingPage(false);
  };

  return (
    <header className="relative z-30 flex h-13 shrink-0 items-center justify-between gap-2 border-b border-slate-200 bg-white px-2 sm:gap-3 sm:px-3 dark:border-slate-800 dark:bg-slate-900">
      {/* Left Zone: Panel toggle + Brand wordmark + Document context */}
      <div className="flex min-w-0 shrink-0 items-center gap-1 sm:gap-2.5">
        <button
          type="button"
          onClick={onToggleLeftSidebar}
          aria-label={leftSidebarOpen ? 'Hide document sidebar' : 'Show document sidebar'}
          aria-expanded={leftSidebarOpen}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-blue-600 sm:h-9 sm:w-9 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
        >
          <PanelLeft className="h-4 w-4 sm:h-4.5 sm:w-4.5" />
        </button>

        <span
          className={`font-display text-[13px] font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0 sm:text-base dark:text-white ${
            searchOpen ? 'hidden sm:inline' : ''
          }`}
        >
          SmartPDF
        </span>

        {documentTitle && (
          <>
            <span className="hidden text-slate-300 sm:inline dark:text-slate-700" aria-hidden="true">
              /
            </span>
            <h1
              className="hidden max-w-[180px] truncate text-sm font-medium text-slate-700 sm:block lg:max-w-[260px] dark:text-slate-200"
              title={documentTitle}
            >
              {documentTitle}
            </h1>
          </>
        )}
      </div>

      {/* Center Zone: Page navigation & Zoom controls (or active search bar) */}
      <div className="flex min-w-0 flex-1 items-center justify-center gap-1 sm:flex-none sm:gap-2">
        {searchOpen ? (
          <div className="flex min-w-0 flex-1 items-center gap-1 rounded-lg border border-slate-300 bg-slate-50 px-2 py-1 sm:flex-none dark:border-slate-700 dark:bg-slate-800">
            <Search className="h-3.5 w-3.5 shrink-0 text-slate-400" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => onSearchQueryChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  if (e.shiftKey) onPrevSearchMatch();
                  else onNextSearchMatch();
                } else if (e.key === 'Escape') {
                  onToggleSearch();
                }
              }}
              placeholder="Search in PDF..."
              aria-label="Search inside PDF"
              autoFocus
              className="min-w-0 flex-1 bg-transparent text-xs text-slate-900 placeholder-slate-400 focus:outline-none sm:w-48 sm:flex-none dark:text-slate-100"
            />
            <span className="font-mono text-[11px] text-slate-500 tabular-nums whitespace-nowrap dark:text-slate-400">
              {searchQuery.trim()
                ? searchMatches.length > 0
                  ? `${activeSearchIndex + 1}/${searchMatches.length}`
                  : '0/0'
                : ''}
            </span>
            <button
              type="button"
              onClick={onPrevSearchMatch}
              disabled={searchMatches.length === 0}
              aria-label="Previous search match"
              className="inline-flex h-6 w-6 items-center justify-center rounded text-slate-600 hover:bg-slate-200 disabled:opacity-40 dark:text-slate-300 dark:hover:bg-slate-700"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={onNextSearchMatch}
              disabled={searchMatches.length === 0}
              aria-label="Next search match"
              className="inline-flex h-6 w-6 items-center justify-center rounded text-slate-600 hover:bg-slate-200 disabled:opacity-40 dark:text-slate-300 dark:hover:bg-slate-700"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={onToggleSearch}
              aria-label="Close search"
              className="inline-flex h-6 w-6 items-center justify-center rounded text-slate-500 hover:bg-slate-200 dark:text-slate-400 dark:hover:bg-slate-700"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : (
          pageCount > 0 && (
            <>
              {/* Page Jumper */}
              <div className="flex items-center gap-0.5 rounded-lg border border-slate-200 bg-slate-50 p-0.5 dark:border-slate-700/80 dark:bg-slate-800/70">
                <button
                  type="button"
                  onClick={() => onPageChange(Math.max(1, currentPage - 1))}
                  disabled={currentPage <= 1}
                  aria-label="Previous page"
                  className="hidden h-7 w-7 items-center justify-center rounded-md text-slate-600 transition-colors hover:bg-white hover:text-slate-900 disabled:opacity-35 sm:inline-flex dark:text-slate-300 dark:hover:bg-slate-700 dark:hover:text-white"
                >
                  <ChevronLeft className="h-4 w-4" />
                </button>
                {editingPage ? (
                  <form onSubmit={handlePageSubmit} className="inline-flex items-center">
                    <input
                      type="number"
                      min={1}
                      max={pageCount}
                      value={pageInput}
                      onChange={(e) => setPageInput(e.target.value)}
                      onBlur={() => setEditingPage(false)}
                      aria-label="Jump to page number"
                      autoFocus
                      className="w-11 rounded bg-white px-1 py-0.5 text-center font-mono text-xs text-slate-900 focus:outline-none dark:bg-slate-900 dark:text-white"
                    />
                  </form>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setPageInput(String(currentPage));
                      setEditingPage(true);
                    }}
                    aria-label={`Current page ${currentPage} of ${pageCount}. Click to jump to page.`}
                    className="px-1.5 py-0.5 font-mono text-[11px] font-medium text-slate-700 tabular-nums whitespace-nowrap hover:text-slate-950 sm:px-2 sm:text-xs dark:text-slate-200 dark:hover:text-white"
                  >
                    {currentPage} / {pageCount}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onPageChange(Math.min(pageCount, currentPage + 1))}
                  disabled={currentPage >= pageCount}
                  aria-label="Next page"
                  className="hidden h-7 w-7 items-center justify-center rounded-md text-slate-600 transition-colors hover:bg-white hover:text-slate-900 disabled:opacity-35 sm:inline-flex dark:text-slate-300 dark:hover:bg-slate-700 dark:hover:text-white"
                >
                  <ChevronRight className="h-4 w-4" />
                </button>
              </div>

              {/* Zoom Controls (desktop/tablet in header; mobile uses canvas overlay control) */}
              <div className="hidden items-center gap-0.5 rounded-lg border border-slate-200 bg-slate-50 p-0.5 sm:flex dark:border-slate-700/80 dark:bg-slate-800/70">
                <button
                  type="button"
                  onClick={() => onZoomChange(Math.max(0.6, Number((zoom - 0.15).toFixed(2))))}
                  aria-label="Zoom out"
                  className="inline-flex h-6 w-6 items-center justify-center rounded-md text-slate-600 transition-colors hover:bg-white hover:text-slate-900 sm:h-7 sm:w-7 dark:text-slate-300 dark:hover:bg-slate-700 dark:hover:text-white"
                >
                  <ZoomOut className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={onFitWidth}
                  title="Reset zoom to 150%"
                  aria-label={`Zoom ${Math.round(zoom * 100)} percent. Click to reset zoom.`}
                  className="min-w-[38px] px-1 font-mono text-[11px] font-medium text-slate-700 tabular-nums whitespace-nowrap hover:text-slate-950 sm:min-w-[46px] sm:px-1.5 sm:text-xs dark:text-slate-200 dark:hover:text-white"
                >
                  {Math.round(zoom * 100)}%
                </button>
                <button
                  type="button"
                  onClick={() => onZoomChange(Math.min(2.5, Number((zoom + 0.15).toFixed(2))))}
                  aria-label="Zoom in"
                  className="inline-flex h-6 w-6 items-center justify-center rounded-md text-slate-600 transition-colors hover:bg-white hover:text-slate-900 sm:h-7 sm:w-7 dark:text-slate-300 dark:hover:bg-slate-700 dark:hover:text-white"
                >
                  <ZoomIn className="h-3.5 w-3.5" />
                </button>
              </div>
            </>
          )
        )}
      </div>

      {/* Right Zone: Offline status, Search, Install App, Upload PDF, Fullscreen, Theme, Right Panel */}
      <div className="flex items-center gap-1 shrink-0 sm:gap-1.5">
        {!isOnline && (
          <span
            data-testid="offline-status-badge"
            title={
              piperAvailable
                ? 'Offline mode — local Piper TTS, PDF reading, search, and notes remain active offline'
                : 'Offline mode — PDF reading, search, notes, and local OS voices remain active'
            }
            className={`h-8 items-center gap-1 rounded-lg border px-2 text-[11px] font-medium whitespace-nowrap sm:h-9 ${
              piperAvailable
                ? 'border-emerald-300/80 bg-emerald-50 text-emerald-900 dark:border-emerald-800/80 dark:bg-emerald-950/60 dark:text-emerald-200'
                : 'border-amber-300/80 bg-amber-50 text-amber-900 dark:border-amber-800/80 dark:bg-amber-950/60 dark:text-amber-200'
            } ${searchOpen ? 'hidden sm:inline-flex' : 'inline-flex'}`}
          >
            <WifiOff className="h-3.5 w-3.5 shrink-0" />
            <span className="hidden md:inline">
              {piperAvailable ? 'Offline · Local TTS Ready' : 'Offline · Local Mode'}
            </span>
          </span>
        )}

        {pageCount > 0 && !searchOpen && (
          <button
            type="button"
            onClick={onToggleSearch}
            aria-label="Search inside PDF"
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 sm:h-9 sm:w-9 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
          >
            <Search className="h-4 w-4" />
          </button>
        )}

        <div className={searchOpen ? 'hidden sm:block' : ''}>
          <PWAInstallButton />
        </div>

        <input
          ref={fileInputRef}
          type="file"
          accept="application/pdf,.pdf"
          className="hidden"
          aria-label="Upload PDF file"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) {
              onUploadFile(file);
              e.target.value = '';
            }
          }}
        />
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          aria-label="Upload PDF"
          className={`h-8 items-center gap-1.5 rounded-lg bg-blue-700 px-2.5 text-xs font-medium text-white transition-colors hover:bg-blue-800 whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 sm:h-9 sm:px-3 dark:bg-blue-600 dark:hover:bg-blue-500 ${
            searchOpen ? 'hidden sm:inline-flex' : 'inline-flex'
          }`}
        >
          <Upload className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">Upload PDF</span>
        </button>

        <button
          type="button"
          onClick={onToggleFullscreen}
          aria-label={isFullscreen ? 'Exit full screen' : 'Enter full screen'}
          className="hidden h-9 w-9 items-center justify-center rounded-lg text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 sm:inline-flex dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
        >
          {isFullscreen ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
        </button>

        <button
          type="button"
          onClick={onToggleTheme}
          aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
          className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 sm:h-9 sm:w-9 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
        >
          {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
        </button>

        <button
          type="button"
          onClick={onToggleRightSidebar}
          aria-label={rightSidebarOpen ? 'Hide notes and bookmarks panel' : 'Show notes and bookmarks panel'}
          aria-expanded={rightSidebarOpen}
          className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 sm:h-9 sm:w-9 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
        >
          <PanelRight className="h-4.5 w-4.5" />
        </button>
      </div>
    </header>
  );
}
