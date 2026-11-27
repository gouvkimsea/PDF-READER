import React, { useEffect, useRef, useState } from 'react';
import { BookOpen, FileText, Flag, Play, Trash2, Upload, Volume2, X } from 'lucide-react';
import type { LoadedPdfDocument } from '../lib/pdfService';
import { renderPageThumbnailDataUrl } from '../lib/pdfService';
import { getCachedThumbnail, putCachedThumbnail } from '../lib/storage';
import type { ChapterItem, ReadingPositionState, StoredDocumentMeta } from '../types';

type LeftTab = 'thumbnails' | 'chapters' | 'library';

interface LeftSidebarProps {
  open: boolean;
  onCloseMobile: () => void;
  pdfDoc: LoadedPdfDocument | null;
  pageCount: number;
  currentPage: number;
  speakingPage: number | null;
  checkpointPage: number | null;
  chapters: ChapterItem[];
  libraryDocs: StoredDocumentMeta[];
  activeDocId: string | null;
  positionsByDoc: Record<string, ReadingPositionState>;
  onSelectPage: (page: number) => void;
  onReadChapter: (chapter: ChapterItem) => void;
  onOpenDocument: (docId: string) => void;
  onDeleteDocument: (docId: string) => void;
  onUploadFile: (file: File) => void;
}

function ThumbnailItem({
  docId,
  pdfDoc,
  pageNumber,
  isActive,
  isSpeaking,
  hasCheckpoint,
  onClick,
}: {
  docId: string | null;
  pdfDoc: LoadedPdfDocument;
  pageNumber: number;
  isActive: boolean;
  isSpeaking: boolean;
  hasCheckpoint: boolean;
  onClick: () => void;
}) {
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const [isVisible, setIsVisible] = useState(pageNumber <= 6);
  const [dataUrl, setDataUrl] = useState<string>('');

  useEffect(() => {
    const el = buttonRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      setIsVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            setIsVisible(true);
            observer.disconnect();
            break;
          }
        }
      },
      { rootMargin: '250px 0px' }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!isVisible) return;
    let cancelled = false;

    const loadOrRender = async () => {
      if (docId) {
        const cached = await getCachedThumbnail(docId, pageNumber);
        if (cached && !cancelled) {
          setDataUrl(cached);
          return;
        }
      }
      const rendered = await renderPageThumbnailDataUrl(pdfDoc, pageNumber, 152);
      if (!rendered || cancelled) return;
      setDataUrl(rendered);
      if (docId) {
        void putCachedThumbnail(docId, pageNumber, rendered);
      }
    };

    void loadOrRender().catch(() => {
      // Non-fatal thumbnail error
    });

    return () => {
      cancelled = true;
    };
  }, [docId, pdfDoc, pageNumber, isVisible]);

  return (
    <button
      ref={buttonRef}
      type="button"
      onClick={onClick}
      aria-label={`Go to page ${pageNumber}${hasCheckpoint ? ' (reading checkpoint)' : ''}`}
      aria-current={isActive ? 'page' : undefined}
      className={`group flex w-full flex-col items-center rounded-lg p-2 transition-colors focus-visible:outline-2 focus-visible:outline-blue-600 ${
        isActive
          ? 'bg-blue-50/90 ring-1 ring-blue-600/40 dark:bg-blue-950/50 dark:ring-blue-500/50'
          : 'hover:bg-slate-100 dark:hover:bg-slate-800/70'
      }`}
    >
      <div className="relative flex aspect-[612/792] w-[116px] items-center justify-center overflow-hidden rounded border border-slate-200 bg-white shadow-xs dark:border-slate-700 dark:bg-slate-800">
        {dataUrl ? (
          <img
            src={dataUrl}
            alt={`Page ${pageNumber} preview`}
            className="h-full w-full object-contain"
          />
        ) : (
          <span className="font-mono text-xs text-slate-400">{pageNumber}</span>
        )}
        {isSpeaking ? (
          <span
            title="Currently reading this page"
            className="absolute right-1.5 bottom-1.5 inline-flex h-5 w-5 items-center justify-center rounded-full bg-blue-700 text-white shadow-xs"
          >
            <Volume2 className="h-3 w-3" />
          </span>
        ) : hasCheckpoint ? (
          <span
            data-testid={`thumbnail-checkpoint-page-${pageNumber}`}
            title="Reading stopped checkpoint on this page"
            className="absolute right-1.5 bottom-1.5 inline-flex h-5 w-5 items-center justify-center rounded-full bg-emerald-600 text-white shadow-xs"
          >
            <Flag className="h-2.5 w-2.5 fill-current" />
          </span>
        ) : null}
      </div>
      <span
        className={`mt-1.5 font-mono text-xs tabular-nums ${
          isActive
            ? 'font-semibold text-blue-700 dark:text-blue-400'
            : hasCheckpoint
              ? 'font-semibold text-emerald-700 dark:text-emerald-400'
              : 'text-slate-600 dark:text-slate-400'
        }`}
      >
        Page {pageNumber}
      </span>
    </button>
  );
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function LeftSidebar({
  open,
  onCloseMobile,
  pdfDoc,
  pageCount,
  currentPage,
  speakingPage,
  checkpointPage,
  chapters,
  libraryDocs,
  activeDocId,
  positionsByDoc,
  onSelectPage,
  onReadChapter,
  onOpenDocument,
  onDeleteDocument,
  onUploadFile,
}: LeftSidebarProps) {
  const [tab, setTab] = useState<LeftTab>('thumbnails');

  if (!open) return null;

  return (
    <>
      {/* Mobile backdrop */}
      <div
        className="fixed inset-0 z-30 bg-slate-950/40 lg:hidden"
        onClick={onCloseMobile}
        aria-hidden="true"
      />

      <aside
        aria-label="Document navigation"
        className="fixed inset-y-13 left-0 z-40 flex w-60 shrink-0 flex-col border-r border-slate-200 bg-white lg:static lg:inset-auto lg:z-auto lg:w-56 dark:border-slate-800 dark:bg-slate-900"
      >
        {/* Tab Bar */}
        <div className="flex items-center justify-between gap-1 border-b border-slate-200 p-2 dark:border-slate-800">
          <div
            role="tablist"
            aria-label="Navigation views"
            className="grid flex-1 grid-cols-3 gap-0.5 rounded-lg bg-slate-100 p-0.5 dark:bg-slate-800"
          >
            {(
              [
                { id: 'thumbnails', label: 'Pages' },
                { id: 'chapters', label: 'Chapters' },
                { id: 'library', label: 'Library' },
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
            aria-label="Close navigation sidebar"
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 lg:hidden dark:text-slate-400 dark:hover:bg-slate-800"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Tab Content */}
        <div className="flex-1 overflow-y-auto p-2.5">
          {tab === 'thumbnails' && (
            <div className="space-y-2">
              {pdfDoc && pageCount > 0 ? (
                Array.from({ length: pageCount }, (_, i) => i + 1).map((pageNum) => (
                  <ThumbnailItem
                    key={`${activeDocId}-${pageNum}`}
                    docId={activeDocId}
                    pdfDoc={pdfDoc}
                    pageNumber={pageNum}
                    isActive={currentPage === pageNum}
                    isSpeaking={speakingPage === pageNum}
                    hasCheckpoint={checkpointPage === pageNum}
                    onClick={() => {
                      onSelectPage(pageNum);
                      onCloseMobile();
                    }}
                  />
                ))
              ) : (
                <div className="py-10 text-center text-xs text-slate-500 dark:text-slate-400">
                  Open or upload a PDF to preview pages.
                </div>
              )}
            </div>
          )}

          {tab === 'chapters' && (
            <div className="space-y-1.5">
              {chapters.length > 0 ? (
                chapters.map((chapter) => {
                  const isCurrent = chapter.pageNumber === currentPage;
                  return (
                    <div
                      key={chapter.id}
                      className={`group flex items-start justify-between gap-2 rounded-lg p-2 transition-colors ${
                        isCurrent
                          ? 'bg-blue-50/90 text-blue-900 dark:bg-blue-950/50 dark:text-blue-200'
                          : 'hover:bg-slate-100 dark:hover:bg-slate-800/70'
                      }`}
                      style={{ paddingLeft: `${8 + Math.min(chapter.level, 2) * 12}px` }}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          onSelectPage(chapter.pageNumber);
                          onCloseMobile();
                        }}
                        className="min-w-0 flex-1 text-left"
                      >
                        <div className="line-clamp-2 text-xs font-medium text-slate-800 dark:text-slate-100">
                          {chapter.title}
                        </div>
                        <div className="mt-0.5 font-mono text-[11px] text-slate-500 tabular-nums dark:text-slate-400">
                          Page {chapter.pageNumber}
                        </div>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          onReadChapter(chapter);
                          onCloseMobile();
                        }}
                        aria-label={`Read chapter ${chapter.title}`}
                        title="Read this chapter aloud"
                        className="mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-slate-500 transition-colors hover:bg-blue-600 hover:text-white dark:text-slate-400 dark:hover:bg-blue-500 dark:hover:text-white"
                      >
                        <Play className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  );
                })
              ) : (
                <div className="py-10 text-center text-xs text-slate-500 dark:text-slate-400">
                  No chapters or section headings detected in this document.
                </div>
              )}
            </div>
          )}

          {tab === 'library' && (
            <div className="space-y-3">
              <label className="flex cursor-pointer flex-col items-center justify-center rounded-lg border border-dashed border-slate-300 bg-slate-50 px-3 py-4 text-center transition-colors hover:border-blue-500 hover:bg-blue-50/40 dark:border-slate-700 dark:bg-slate-800/50 dark:hover:border-blue-500">
                <Upload className="mb-1.5 h-4 w-4 text-blue-600 dark:text-blue-400" />
                <span className="text-xs font-medium text-slate-700 dark:text-slate-200">
                  Add PDF to Library
                </span>
                <span className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                  Saved locally in IndexedDB
                </span>
                <input
                  type="file"
                  accept="application/pdf,.pdf"
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) {
                      onUploadFile(file);
                      e.target.value = '';
                    }
                  }}
                />
              </label>

              <div className="space-y-1.5">
                <div className="px-1 text-xs font-medium text-slate-500 dark:text-slate-400">
                  Reading History ({libraryDocs.length})
                </div>
                {libraryDocs.map((doc) => {
                  const isActive = doc.id === activeDocId;
                  const pos = positionsByDoc[doc.id];
                  return (
                    <div
                      key={doc.id}
                      className={`group rounded-lg border p-2.5 transition-colors ${
                        isActive
                          ? 'border-blue-600/40 bg-blue-50/60 dark:border-blue-500/40 dark:bg-blue-950/35'
                          : 'border-slate-200 bg-white hover:border-slate-300 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-slate-700'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            onOpenDocument(doc.id);
                            onCloseMobile();
                          }}
                          className="min-w-0 flex-1 text-left"
                        >
                          <div className="flex items-center gap-1.5">
                            {doc.isSample ? (
                              <BookOpen className="h-3.5 w-3.5 shrink-0 text-blue-600 dark:text-blue-400" />
                            ) : (
                              <FileText className="h-3.5 w-3.5 shrink-0 text-slate-500 dark:text-slate-400" />
                            )}
                            <span className="truncate text-xs font-semibold text-slate-900 dark:text-slate-100">
                              {doc.title}
                            </span>
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500 tabular-nums dark:text-slate-400">
                            <span>{doc.pageCount} {doc.pageCount === 1 ? 'page' : 'pages'}</span>
                            <span aria-hidden="true">·</span>
                            <span>{formatFileSize(doc.fileSize)}</span>
                            {pos && pos.progressPercent > 0 && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="font-medium text-blue-700 dark:text-blue-400">
                                  P.{pos.currentPage} ({pos.progressPercent}%)
                                </span>
                              </>
                            )}
                          </div>
                        </button>

                        {!doc.isSample && (
                          <button
                            type="button"
                            onClick={() => onDeleteDocument(doc.id)}
                            aria-label={`Remove ${doc.title} from library`}
                            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-950/50 dark:hover:text-red-400"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </aside>
    </>
  );
}
