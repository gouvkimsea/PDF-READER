import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  AlertTriangle,
  BookOpen,
  FileUp,
  Flag,
  Loader2,
  Play,
  ScanText,
  StickyNote,
  Volume2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { LoadedPdfDocument, RenderedTextLayerHandle } from '../lib/pdfService';
import { releasePageResources, renderPageTextLayer, renderPageToCanvas } from '../lib/pdfService';
import { mergeRectsByLine } from '../lib/textExtraction';
import type { WordHighlightStore } from '../lib/tts/wordHighlightStore';
import { DEFAULT_RENDER_WINDOW_RADIUS, shouldRenderPdfPage } from '../lib/viewportWindow';
import type {
  NormalizedRect,
  PageTextModel,
  ParagraphItem,
  ReadingCheckpoint,
  SearchMatch,
  SentenceItem,
  SourceSpanSlice,
  StoredDocumentMeta,
} from '../types';

const EMPTY_SEARCH_MATCHES: SearchMatch[] = [];
const NOOP_SUBSCRIBE = () => () => { };

function collectTextNodes(root: Node): Text[] {
  if (root.nodeType === Node.TEXT_NODE) return [root as Text];
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let cur: Node | null = walker.nextNode();
  while (cur) {
    nodes.push(cur as Text);
    cur = walker.nextNode();
  }
  return nodes;
}

function measureSourceSpansInTextLayer(
  sourceSpans: readonly SourceSpanSlice[],
  textDivs: readonly HTMLElement[],
  surfaceEl: HTMLElement
): NormalizedRect[] | null {
  if (sourceSpans.length === 0 || textDivs.length === 0) return null;
  const surfaceRect = surfaceEl.getBoundingClientRect();
  if (surfaceRect.width <= 0 || surfaceRect.height <= 0) return null;

  const rects: NormalizedRect[] = [];
  const range = document.createRange();

  for (const slice of sourceSpans) {
    const div = textDivs[slice.spanIndex];
    if (!div || !div.isConnected) continue;
    const textNodes = collectTextNodes(div);
    if (textNodes.length === 0) continue;

    let offset = 0;
    for (const textNode of textNodes) {
      const nodeLen = textNode.textContent?.length ?? 0;
      const nodeStart = offset;
      const nodeEnd = offset + nodeLen;
      offset = nodeEnd;

      const localStart = Math.max(0, slice.start - nodeStart);
      const localEnd = Math.min(nodeLen, slice.end - nodeStart);
      if (localEnd <= localStart) continue;

      try {
        range.setStart(textNode, localStart);
        range.setEnd(textNode, localEnd);
        const clientRects = range.getClientRects();
        for (let i = 0; i < clientRects.length; i++) {
          const r = clientRects[i];
          if (r.width <= 0.5 || r.height <= 0.5) continue;
          const nx = Math.max(0, Math.min(1, (r.left - surfaceRect.left) / surfaceRect.width));
          const ny = Math.max(0, Math.min(1, (r.top - surfaceRect.top) / surfaceRect.height));
          const nw = Math.max(0, Math.min(1 - nx, r.width / surfaceRect.width));
          const nh = Math.max(0, Math.min(1 - ny, r.height / surfaceRect.height));
          if (nw > 0 && nh > 0) {
            rects.push({ x: nx, y: ny, w: nw, h: nh });
          }
        }
      } catch {
        // Ignore transient Range errors during layer updates
      }
    }
  }

  range.detach?.();
  if (rects.length === 0) return null;
  return mergeRectsByLine(rects);
}

function findSentenceAtNormalizedPoint(
  sentences: readonly SentenceItem[],
  nx: number,
  ny: number
): SentenceItem | null {
  const padX = 0.008;
  const padY = 0.006;
  for (const s of sentences) {
    for (const r of s.rects) {
      if (
        nx >= r.x - padX &&
        nx <= r.x + r.w + padX &&
        ny >= r.y - padY &&
        ny <= r.y + r.h + padY
      ) {
        return s;
      }
    }
  }
  return null;
}

interface PageSentenceOverlayProps {
  sentences: readonly SentenceItem[];
  activeSentenceId: string | null;
  checkpointSentenceId: string | null;
  hoveredSentenceId: string | null;
  calibratedActiveSentenceRects: readonly NormalizedRect[] | null;
  wordModeActive: boolean;
  onClickSentence: (sentence: SentenceItem) => void;
}

const PageSentenceOverlay = React.memo(function PageSentenceOverlay({
  sentences,
  activeSentenceId,
  checkpointSentenceId,
  hoveredSentenceId,
  calibratedActiveSentenceRects,
  wordModeActive,
  onClickSentence,
}: PageSentenceOverlayProps) {
  return (
    <>
      {sentences.map((sentence) => {
        const isCheckpoint = checkpointSentenceId === sentence.id;
        const isActive = sentence.id === activeSentenceId && !isCheckpoint;
        const isHovered = sentence.id === hoveredSentenceId;
        const rectsToRender =
          isActive && calibratedActiveSentenceRects
            ? calibratedActiveSentenceRects
            : sentence.rects;
        const activeClass = wordModeActive
          ? 'pdf-sentence-active-word-mode'
          : 'pdf-sentence-active';

        return (
          <React.Fragment key={sentence.id}>
            {rectsToRender.map((rect, rIdx) => (
              <span
                key={`${sentence.id}-r-${rIdx}`}
                data-sentence-anchor={rIdx === 0 ? sentence.id : undefined}
                data-active-sentence={isActive ? 'true' : undefined}
                data-checkpoint-sentence={isCheckpoint ? 'true' : undefined}
                role="button"
                tabIndex={rIdx === 0 ? 0 : -1}
                aria-label={`Read sentence: ${sentence.text.slice(0, 72)}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onClickSentence(sentence);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onClickSentence(sentence);
                  }
                }}
                className={`absolute ${isCheckpoint
                  ? 'pdf-sentence-checkpoint'
                  : isActive
                    ? activeClass
                    : isHovered
                      ? 'bg-blue-600/12 rounded-[3px]'
                      : 'bg-transparent'
                  }`}
                style={{
                  left: `${rect.x * 100}%`,
                  top: `${rect.y * 100}%`,
                  width: `${rect.w * 100}%`,
                  height: `${rect.h * 100}%`,
                }}
              />
            ))}
          </React.Fragment>
        );
      })}
    </>
  );
});

const ActiveWordHighlightOverlay = React.memo(function ActiveWordHighlightOverlay({
  rects,
}: {
  rects: readonly NormalizedRect[] | null;
}) {
  if (!rects || rects.length === 0) return null;
  return (
    <>
      {rects.map((wordRect, wIdx) => (
        <div
          key={`active-word-${wIdx}`}
          aria-hidden="true"
          data-testid={wIdx === 0 ? 'active-word-highlight' : undefined}
          className="pdf-word-active pointer-events-none absolute"
          style={{
            left: `${wordRect.x * 100}%`,
            top: `${wordRect.y * 100}%`,
            width: `${wordRect.w * 100}%`,
            height: `${wordRect.h * 100}%`,
          }}
        />
      ))}
    </>
  );
});

interface PageWordHighlightLayerProps {
  wordHighlightStore: WordHighlightStore;
  activeSentence: SentenceItem;
  isPlaying: boolean;
  textLayerHandleRef: React.MutableRefObject<RenderedTextLayerHandle | null>;
  surfaceRef: React.MutableRefObject<HTMLDivElement | null>;
  containerRef: React.MutableRefObject<HTMLDivElement | null>;
  textLayerReadySeq: number;
  zoom: number;
  renderedSize: { width: number; height: number };
  onProgrammaticScroll: () => void;
}

/**
 * Isolated subscriber component mounted ONLY on the currently active page.
 * Updates only the word highlight element(s) on each spoken boundary without
 * re-rendering PdfPageView, PdfViewer, or sibling pages.
 */
const PageWordHighlightLayer = React.memo(function PageWordHighlightLayer({
  wordHighlightStore,
  activeSentence,
  isPlaying,
  textLayerHandleRef,
  surfaceRef,
  containerRef,
  textLayerReadySeq,
  zoom,
  renderedSize,
  onProgrammaticScroll,
}: PageWordHighlightLayerProps) {
  const snap = useSyncExternalStore(wordHighlightStore.subscribe, wordHighlightStore.getSnapshot);
  const isForThisSentence = snap.sentenceId === activeSentence.id;

  const calibratedWordRects = useMemo(() => {
    if (!isForThisSentence || !snap.rects || snap.rects.length === 0) return null;
    const handle = textLayerHandleRef.current;
    const surfaceEl = surfaceRef.current;
    if (handle && surfaceEl && snap.sourceSpans && snap.sourceSpans.length > 0) {
      const measured = measureSourceSpansInTextLayer(
        snap.sourceSpans,
        handle.textDivs,
        surfaceEl
      );
      if (measured && measured.length > 0) return measured;
    }
    return snap.rects;
  }, [isForThisSentence, snap.rects, snap.sourceSpans, textLayerReadySeq, zoom, renderedSize, textLayerHandleRef, surfaceRef]);

  // Keep spoken word comfortably visible on multi-line sentences or zoomed pages
  useEffect(() => {
    if (!isPlaying || !calibratedWordRects || calibratedWordRects.length === 0) return;
    const wordEl = containerRef.current?.querySelector('[data-testid="active-word-highlight"]');
    if (!wordEl) return;
    const scroller = wordEl.closest('[data-pdf-scroll-container="true"]');
    if (scroller) {
      const sRect = scroller.getBoundingClientRect();
      const wRect = wordEl.getBoundingClientRect();
      const topBound = sRect.top + sRect.height * 0.14;
      const bottomBound = sRect.bottom - sRect.height * 0.18;
      if (wRect.top >= topBound && wRect.bottom <= bottomBound) {
        return;
      }
    }
    onProgrammaticScroll();
    wordEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [calibratedWordRects, isPlaying, containerRef, onProgrammaticScroll]);

  return <ActiveWordHighlightOverlay rects={calibratedWordRects} />;
});

interface OcrSentenceButtonProps {
  sentence: SentenceItem;
  isActive: boolean;
  isCheckpoint: boolean;
  wordHighlightActive: boolean;
  wordHighlightStore: WordHighlightStore;
  onClickSentence: (sentence: SentenceItem) => void;
}

const OcrSentenceButton = React.memo(function OcrSentenceButton({
  sentence,
  isActive,
  isCheckpoint,
  wordHighlightActive,
  wordHighlightStore,
  onClickSentence,
}: OcrSentenceButtonProps) {
  const snap = useSyncExternalStore(
    isActive && wordHighlightActive ? wordHighlightStore.subscribe : NOOP_SUBSCRIBE,
    wordHighlightStore.getSnapshot
  );
  const activeWordRange =
    isActive && wordHighlightActive && snap.sentenceId === sentence.id ? snap.range : null;
  const showWordSpan =
    Boolean(activeWordRange) &&
    activeWordRange!.endChar > activeWordRange!.startChar &&
    activeWordRange!.startChar < sentence.text.length;

  return (
    <button
      type="button"
      data-sentence-anchor={sentence.id}
      data-checkpoint-sentence={isCheckpoint ? 'true' : undefined}
      onClick={() => onClickSentence(sentence)}
      className={`mr-1 inline rounded px-0.5 text-left transition-colors ${isCheckpoint
        ? 'pdf-sentence-checkpoint font-medium text-slate-950 dark:text-white'
        : isActive
          ? `${showWordSpan ? 'pdf-sentence-active-word-mode' : 'pdf-sentence-active'} font-medium text-slate-950 dark:text-white`
          : 'hover:bg-blue-50 dark:hover:bg-blue-950/40'
        }`}
    >
      {showWordSpan && activeWordRange ? (
        <>
          {sentence.text.slice(0, activeWordRange.startChar)}
          <span
            data-testid="active-word-highlight"
            className="pdf-word-active inline-block px-0.5 text-slate-950 dark:text-white"
          >
            {sentence.text.slice(activeWordRange.startChar, activeWordRange.endChar)}
          </span>
          {sentence.text.slice(activeWordRange.endChar)}
        </>
      ) : (
        sentence.text
      )}
    </button>
  );
});

interface PdfViewerProps {
  pdfDoc: LoadedPdfDocument | null;
  activeDocMeta: StoredDocumentMeta | null;
  pageModels: PageTextModel[];
  zoom: number;
  currentPage: number;
  jumpToPageRequest: { page: number; nonce: number } | null;
  jumpToSentenceRequest: { sentenceId: string; pageNumber: number; nonce: number } | null;
  activeSentenceId: string | null;
  activeSentencePage: number | null;
  wordHighlightStore: WordHighlightStore;
  wordHighlightActive: boolean;
  isPlaying: boolean;
  isPaused: boolean;
  isLoadingAudio: boolean;
  checkpoint: ReadingCheckpoint | null;
  searchMatches: SearchMatch[];
  activeSearchMatchId: string | null;
  resumePrompt: { page: number; progressPercent: number } | null;
  ocrLoadingPages: Record<number, boolean>;
  ocrError: string | null;
  extractionProgress: { extracted: number; total: number } | null;
  sampleDocs: StoredDocumentMeta[];
  onVisiblePageChange: (page: number) => void;
  onZoomChange: (zoom: number) => void;
  onClickSentence: (sentence: SentenceItem) => void;
  onReadParagraph: (paragraph: ParagraphItem) => void;
  onReadPage: (pageNumber: number) => void;
  onReadSelection: (text: string) => void;
  onQuoteToNote: (quote: string, pageNumber: number) => void;
  onRunOcr: (pageNumber: number) => void;
  onResumeReading: () => void;
  onDismissResume: () => void;
  onJumpToCheckpoint: () => void;
  onResumeFromCheckpoint: () => void;
  onClearCheckpoint: () => void;
  onUploadFile: (file: File) => void;
  onOpenSampleDoc: (docId: string) => void;
}

interface PdfPageCanvasProps {
  pdfDoc: LoadedPdfDocument;
  pageNumber: number;
  isWithinWindow: boolean;
  isNearViewport: boolean;
  pageModel?: PageTextModel;
  zoom: number;
  activeSentenceId: string | null;
  wordHighlightStore: WordHighlightStore;
  wordHighlightActive: boolean;
  isPlaying: boolean;
  isPaused: boolean;
  isLoadingAudio: boolean;
  checkpoint: ReadingCheckpoint | null;
  pageSearchMatches: SearchMatch[];
  activeSearchMatchId: string | null;
  ocrLoading: boolean;
  onClickSentence: (sentence: SentenceItem) => void;
  onReadParagraph: (paragraph: ParagraphItem) => void;
  onReadPage: (pageNumber: number) => void;
  onRunOcr: (pageNumber: number) => void;
  onResumeFromCheckpoint: () => void;
  onClearCheckpoint: () => void;
  onProgrammaticScroll: () => void;
  registerPageElement: (pageNumber: number, el: HTMLDivElement | null) => void;
}

const PdfPageView = React.memo(function PdfPageView({
  pdfDoc,
  pageNumber,
  isWithinWindow,
  isNearViewport,
  pageModel,
  zoom = 1.5,
  activeSentenceId,
  wordHighlightStore,
  wordHighlightActive,
  isPlaying,
  isPaused,
  isLoadingAudio,
  checkpoint,
  pageSearchMatches,
  activeSearchMatchId,
  ocrLoading,
  onClickSentence,
  onReadParagraph,
  onReadPage,
  onRunOcr,
  onResumeFromCheckpoint,
  onClearCheckpoint,
  onProgrammaticScroll,
  registerPageElement,
}: PdfPageCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textLayerRef = useRef<HTMLDivElement | null>(null);
  const textLayerHandleRef = useRef<RenderedTextLayerHandle | null>(null);
  const [textLayerReadySeq, setTextLayerReadySeq] = useState(0);
  const [renderedSize, setRenderedSize] = useState<{ width: number; height: number }>(() => ({
    width: Math.round((pageModel?.width || 612) * zoom),
    height: Math.round((pageModel?.height || 792) * zoom),
  }));
  const [hoveredSentenceId, setHoveredSentenceId] = useState<string | null>(null);

  // Immediately sync page frame dimensions with zoom scale factor (including offscreen pages)
  useEffect(() => {
    setRenderedSize({
      width: Math.round((pageModel?.width || 612) * zoom),
      height: Math.round((pageModel?.height || 792) * zoom),
    });
  }, [zoom, pageModel?.width, pageModel?.height]);

  useEffect(() => {
    const el = containerRef.current;
    registerPageElement(pageNumber, el);
    return () => registerPageElement(pageNumber, null);
  }, [pageNumber, registerPageElement]);

  const shouldRenderCanvas = isWithinWindow || isNearViewport;

  useEffect(() => {
    const canvas = canvasRef.current;
    const textLayerEl = textLayerRef.current;
    if (!canvas) return;

    if (!shouldRenderCanvas) {
      // Release GPU/canvas backing store and PDF.js page objects outside active window
      if (canvas.width > 0 || canvas.height > 0) {
        canvas.width = 0;
        canvas.height = 0;
      }
      textLayerHandleRef.current?.cancel();
      textLayerHandleRef.current = null;
      if (textLayerEl) {
        textLayerEl.replaceChildren();
      }
      void releasePageResources(pdfDoc, pageNumber);
      return;
    }

    let cancelled = false;
    let cancelRender: (() => void) | null = null;
    let textHandle: RenderedTextLayerHandle | null = null;

    void renderPageToCanvas(pdfDoc, pageNumber, canvas, zoom)
      .then((res) => {
        cancelRender = res.cancel;
        if (!cancelled) {
          setRenderedSize({ width: Math.round(res.width), height: Math.round(res.height) });
        }
      })
      .catch(() => {
        // Cancelled render task on rapid zoom or window shift is expected
      });

    if (textLayerEl) {
      void renderPageTextLayer(pdfDoc, pageNumber, textLayerEl, zoom)
        .then((handle) => {
          if (cancelled) {
            handle.cancel();
            return;
          }
          textHandle = handle;
          textLayerHandleRef.current = handle;
          setTextLayerReadySeq((s) => s + 1);
        })
        .catch(() => {
          // Cancelled TextLayer render on rapid zoom/scroll is expected
        });
    }

    return () => {
      cancelled = true;
      cancelRender?.();
      textHandle?.cancel();
      if (textLayerHandleRef.current === textHandle) {
        textLayerHandleRef.current = null;
      }
    };
  }, [pdfDoc, pageNumber, zoom, shouldRenderCanvas]);

  const hasText = Boolean(pageModel?.hasExtractableText);
  const isOcrDerived = Boolean(pageModel?.isOcrDerived);
  const activeSentenceOnThisPage = useMemo(
    () => pageModel?.sentences.find((s) => s.id === activeSentenceId) ?? null,
    [pageModel, activeSentenceId]
  );

  const checkpointSentenceOnThisPage = useMemo(() => {
    if (!checkpoint || checkpoint.pageNumber !== pageNumber) return null;
    return pageModel?.sentences.find((s) => s.id === checkpoint.sentenceId) ?? null;
  }, [pageModel, checkpoint, pageNumber]);

  // Keep blue highlight visible while paused; show emerald stop-checkpoint only when stopped (idle)
  const showCheckpointMarker = Boolean(
    checkpointSentenceOnThisPage && !isPlaying && !isLoadingAudio && !isPaused
  );

  // Calibrate active sentence and word highlights against live DOM TextLayer when mounted
  const calibratedActiveSentenceRects = useMemo(() => {
    if (!activeSentenceOnThisPage) return null;
    const handle = textLayerHandleRef.current;
    const surfaceEl = surfaceRef.current;
    if (
      handle &&
      surfaceEl &&
      activeSentenceOnThisPage.sourceSpans &&
      activeSentenceOnThisPage.sourceSpans.length > 0
    ) {
      const measured = measureSourceSpansInTextLayer(
        activeSentenceOnThisPage.sourceSpans,
        handle.textDivs,
        surfaceEl
      );
      if (measured && measured.length > 0) return measured;
    }
    return activeSentenceOnThisPage.rects;
  }, [activeSentenceOnThisPage, textLayerReadySeq, zoom, renderedSize]);

  // Smoothly scroll active sentence into view on sentence transition if outside visible band
  useEffect(() => {
    if (!activeSentenceOnThisPage || !isPlaying) return;
    const targetEl = containerRef.current?.querySelector(
      `[data-sentence-anchor="${activeSentenceOnThisPage.id}"]`
    );
    if (!targetEl) return;

    const scroller = targetEl.closest('[data-pdf-scroll-container="true"]');
    if (scroller) {
      const sRect = scroller.getBoundingClientRect();
      const tRect = targetEl.getBoundingClientRect();
      const topBound = sRect.top + sRect.height * 0.14;
      const bottomBound = sRect.bottom - sRect.height * 0.18;
      if (tRect.top >= topBound && tRect.bottom <= bottomBound) {
        return;
      }
    }

    onProgrammaticScroll();
    targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [activeSentenceOnThisPage, isPlaying, onProgrammaticScroll]);

  const handleSurfaceMouseMove = React.useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (!pageModel || !hasText || isOcrDerived || !surfaceRef.current) return;
      const rect = surfaceRef.current.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const nx = (e.clientX - rect.left) / rect.width;
      const ny = (e.clientY - rect.top) / rect.height;
      const hit = findSentenceAtNormalizedPoint(pageModel.sentences, nx, ny);
      const nextId = hit?.id ?? null;
      setHoveredSentenceId((prev) => (prev === nextId ? prev : nextId));
    },
    [hasText, isOcrDerived, pageModel]
  );

  const handleSurfaceClick = React.useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (!pageModel || !hasText || isOcrDerived || !surfaceRef.current) return;
      const selection = window.getSelection()?.toString().trim();
      if (selection && selection.length > 1) return;
      const rect = surfaceRef.current.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const nx = (e.clientX - rect.left) / rect.width;
      const ny = (e.clientY - rect.top) / rect.height;
      const hit = findSentenceAtNormalizedPoint(pageModel.sentences, nx, ny);
      if (hit) {
        onClickSentence(hit);
      }
    },
    [hasText, isOcrDerived, onClickSentence, pageModel]
  );

  return (
    <div
      ref={containerRef}
      data-page-number={pageNumber}
      className="mx-auto flex flex-col items-center"
    >
      {/* Page Header Bar */}
      <div
        className="mb-2 flex w-full flex-wrap items-center justify-between gap-2 text-xs text-slate-600 dark:text-slate-400"
        style={{ maxWidth: `${renderedSize.width}px` }}
      >
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono font-medium tabular-nums">Page {pageNumber}</span>
          {showCheckpointMarker && (
            <div
              data-testid="tts-checkpoint-flag"
              className="inline-flex items-center gap-1.5 rounded-md bg-emerald-700 px-2 py-0.5 text-[11px] font-medium text-white shadow-xs dark:bg-emerald-600"
            >
              <Flag className="h-2.5 w-2.5 shrink-0 fill-current" />
              <span className="whitespace-nowrap">Stopped here</span>
              <button
                type="button"
                onClick={onResumeFromCheckpoint}
                aria-label="Resume reading from checkpoint"
                className="ml-0.5 inline-flex items-center gap-0.5 rounded bg-white/20 px-1.5 py-0.5 text-[10px] font-semibold text-white transition-colors hover:bg-white/30"
              >
                <Play className="h-2.5 w-2.5 fill-current" />
                <span>Resume</span>
              </button>
              <button
                type="button"
                onClick={onClearCheckpoint}
                aria-label="Clear stop checkpoint"
                className="inline-flex h-4 w-4 items-center justify-center rounded text-white/80 transition-colors hover:bg-white/20 hover:text-white"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          )}
        </div>
        {hasText && (
          <button
            type="button"
            onClick={() => onReadPage(pageNumber)}
            aria-label={`Read page ${pageNumber} aloud`}
            className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium text-slate-600 transition-colors hover:bg-slate-200/80 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
          >
            <Volume2 className="h-3 w-3" />
            <span>Read page</span>
          </button>
        )}
      </div>

      {/* Scanned / Image-Only Warning Banner */}
      {pageModel && !hasText && (
        <div
          role="status"
          className="mb-3 flex w-full flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-xs text-amber-950 dark:border-amber-800/80 dark:bg-amber-950/50 dark:text-amber-200"
          style={{ maxWidth: `${renderedSize.width}px` }}
        >
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <div>
              <p className="font-semibold">No extractable text found on Page {pageNumber}</p>
              <p className="mt-0.5 text-[11px] opacity-90">
                This appears to be a scanned or image-only PDF page. Run OCR to extract readable paragraphs for text-to-speech.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => onRunOcr(pageNumber)}
            disabled={ocrLoading}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-amber-700 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-amber-800 disabled:opacity-50 dark:bg-amber-600 dark:hover:bg-amber-500"
          >
            {ocrLoading ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <ScanText className="h-3.5 w-3.5" />
            )}
            <span>{ocrLoading ? 'Extracting text…' : 'Extract Text with OCR'}</span>
          </button>
        </div>
      )}

      {/* Rendered PDF Page Canvas + Synchronized Highlight Overlay + Official PDF.js TextLayer */}
      <div
        ref={surfaceRef}
        onMouseMove={handleSurfaceMouseMove}
        onMouseLeave={() => setHoveredSentenceId(null)}
        onClick={handleSurfaceClick}
        className="group relative overflow-hidden rounded-lg bg-white ring-1 ring-slate-300/80 shadow-[0_6px_28px_rgba(15,23,42,0.10)] dark:ring-slate-700/80 dark:shadow-[0_8px_32px_rgba(0,0,0,0.48)]"
        style={{ width: `${renderedSize.width}px`, height: `${renderedSize.height}px` }}
      >
        <canvas
          ref={canvasRef}
          data-testid={`pdf-canvas-page-${pageNumber}`}
          className="block h-full w-full"
        />

        {/* Search match highlights */}
        {pageSearchMatches.length > 0 && (
          <div className="pointer-events-none absolute inset-0 z-[1]" aria-hidden="true">
            {pageSearchMatches.map((match) =>
              match.rects.map((rect, rIdx) => (
                <div
                  key={`${match.id}-${rIdx}`}
                  className={
                    match.id === activeSearchMatchId
                      ? 'pdf-search-match-current absolute'
                      : 'pdf-search-match absolute'
                  }
                  style={{
                    left: `${rect.x * 100}%`,
                    top: `${rect.y * 100}%`,
                    width: `${rect.w * 100}%`,
                    height: `${rect.h * 100}%`,
                  }}
                />
              ))
            )}
          </div>
        )}

        {/* Synchronized Sentence & Word Highlight Layer (virtualized to rendered viewport window) */}
        {shouldRenderCanvas && pageModel && hasText && !isOcrDerived && (
          <div className="pointer-events-none absolute inset-0 z-[2]">
            <PageSentenceOverlay
              sentences={pageModel.sentences}
              activeSentenceId={activeSentenceId}
              checkpointSentenceId={
                showCheckpointMarker ? (checkpointSentenceOnThisPage?.id ?? null) : null
              }
              hoveredSentenceId={hoveredSentenceId}
              calibratedActiveSentenceRects={calibratedActiveSentenceRects}
              wordModeActive={wordHighlightActive && Boolean(activeSentenceOnThisPage)}
              onClickSentence={onClickSentence}
            />

            {/* Isolated Word-Level Blue Highlight mounted ONLY on the active page */}
            {activeSentenceOnThisPage && (
              <PageWordHighlightLayer
                wordHighlightStore={wordHighlightStore}
                activeSentence={activeSentenceOnThisPage}
                isPlaying={isPlaying}
                textLayerHandleRef={textLayerHandleRef}
                surfaceRef={surfaceRef}
                containerRef={containerRef}
                textLayerReadySeq={textLayerReadySeq}
                zoom={zoom}
                renderedSize={renderedSize}
                onProgrammaticScroll={onProgrammaticScroll}
              />
            )}
          </div>
        )}

        {/* Official PDF.js TextLayer for exact glyph drag-selection across lines & columns */}
        <div
          ref={textLayerRef}
          className="textLayer absolute inset-0 z-[3]"
          aria-hidden={!hasText}
        />

        {/* Paragraph Play Controls (hover/focus left margin) & Non-occluding Stop Checkpoint Pin */}
        {shouldRenderCanvas && pageModel && hasText && !isOcrDerived && (
          <div className="pointer-events-none absolute inset-0 z-[4]">
            {pageModel.paragraphs.map((para) => {
              const firstRect = para.rects[0];
              if (!firstRect || para.isHeaderFooter) return null;
              const topPct = Math.min(Math.max((firstRect.y + firstRect.h / 2) * 100, 2.5), 97.5);
              return (
                <button
                  key={`play-para-${para.id}`}
                  type="button"
                  data-testid={`read-paragraph-${para.id}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onReadParagraph(para);
                  }}
                  title={`Read paragraph ${para.paragraphIndex + 1} aloud`}
                  aria-label={`Read paragraph ${para.paragraphIndex + 1} on page ${pageNumber}`}
                  className="pointer-events-auto absolute left-1.5 inline-flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded-full bg-white/90 text-slate-500 opacity-0 shadow-xs ring-1 ring-slate-300/80 transition-opacity group-hover:opacity-100 focus:opacity-100 hover:bg-blue-600 hover:text-white hover:ring-blue-600 dark:bg-slate-900/90 dark:text-slate-300 dark:ring-slate-700 dark:hover:bg-blue-500 dark:hover:text-white"
                  style={{ top: `${topPct}%` }}
                >
                  <Play className="ml-0.5 h-2.5 w-2.5 fill-current" />
                </button>
              );
            })}

            {showCheckpointMarker &&
              checkpointSentenceOnThisPage &&
              checkpointSentenceOnThisPage.rects[0] &&
              (() => {
                const anchorRect = checkpointSentenceOnThisPage.rects[0];
                const centerTopPercent = Math.min(
                  Math.max((anchorRect.y + anchorRect.h / 2) * 100, 2.5),
                  97.5
                );

                return (
                  <button
                    type="button"
                    data-testid="tts-checkpoint-pin"
                    onClick={(e) => {
                      e.stopPropagation();
                      onResumeFromCheckpoint();
                    }}
                    title="Narration stopped on this line — Click to resume"
                    aria-label="Resume narration from stopped line"
                    className="pointer-events-auto absolute left-2 inline-flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-full border border-emerald-700/25 bg-emerald-700 text-white shadow-sm transition-transform hover:scale-110 hover:bg-emerald-800 dark:border-emerald-400/30 dark:bg-emerald-600 dark:hover:bg-emerald-500"
                    style={{ top: `${centerTopPercent}%` }}
                  >
                    <Flag className="h-3 w-3 fill-current" />
                  </button>
                );
              })()}
          </div>
        )}
      </div>

      {/* OCR Transcript Panel (shown below scanned page after OCR succeeds for exact sentence sync) */}
      {pageModel && isOcrDerived && pageModel.paragraphs.length > 0 && (
        <div
          className="mt-3 w-full rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900"
          style={{ maxWidth: `${renderedSize.width}px` }}
        >
          <div className="mb-2 flex items-center justify-between text-xs font-semibold text-slate-700 dark:text-slate-200">
            <span>OCR Extracted Text — Page {pageNumber}</span>
            <span className="font-normal text-slate-500 dark:text-slate-400">
              Click any sentence to read aloud
            </span>
          </div>
          <div className="space-y-2.5 text-sm leading-relaxed text-slate-800 dark:text-slate-200">
            {pageModel.paragraphs.map((para) => (
              <div key={para.id} className="group flex items-start gap-2">
                <button
                  type="button"
                  onClick={() => onReadParagraph(para)}
                  aria-label={`Read paragraph ${para.paragraphIndex + 1} on page ${pageNumber}`}
                  className="mt-1 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-slate-400 opacity-0 transition-opacity group-hover:opacity-100 hover:bg-blue-50 hover:text-blue-700 dark:hover:bg-blue-950/60 dark:hover:text-blue-400"
                >
                  <Play className="h-3 w-3" />
                </button>
                <p className="flex-1">
                  {para.sentences.map((s) => {
                    const isCheckpoint = Boolean(
                      showCheckpointMarker && checkpointSentenceOnThisPage?.id === s.id
                    );
                    const isActive = s.id === activeSentenceId && !isCheckpoint;
                    return (
                      <OcrSentenceButton
                        key={s.id}
                        sentence={s}
                        isActive={isActive}
                        isCheckpoint={isCheckpoint}
                        wordHighlightActive={wordHighlightActive}
                        wordHighlightStore={wordHighlightStore}
                        onClickSentence={onClickSentence}
                      />
                    );
                  })}
                </p>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
});

export function PdfViewer({
  pdfDoc,
  activeDocMeta,
  pageModels,
  zoom = 1.5,
  currentPage,
  jumpToPageRequest,
  jumpToSentenceRequest,
  activeSentenceId,
  activeSentencePage,
  wordHighlightStore,
  wordHighlightActive,
  isPlaying,
  isPaused,
  isLoadingAudio,
  checkpoint,
  searchMatches,
  activeSearchMatchId,
  resumePrompt,
  ocrLoadingPages,
  ocrError,
  extractionProgress,
  sampleDocs,
  onVisiblePageChange,
  onZoomChange,
  onClickSentence,
  onReadParagraph,
  onReadPage,
  onReadSelection,
  onQuoteToNote,
  onRunOcr,
  onResumeReading,
  onDismissResume,
  onJumpToCheckpoint,
  onResumeFromCheckpoint,
  onClearCheckpoint,
  onUploadFile,
  onOpenSampleDoc,
}: PdfViewerProps) {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const pageElementsRef = useRef<Map<number, HTMLDivElement>>(new Map());
  const sharedObserverRef = useRef<IntersectionObserver | null>(null);
  const nearPagesSetRef = useRef<Set<number>>(new Set([1, 2, 3]));
  const [nearPagesSet, setNearPagesSet] = useState<Set<number>>(() => new Set([1, 2, 3]));
  const suppressScrollSyncUntilRef = useRef<number>(0);
  const [selectedTextInfo, setSelectedTextInfo] = useState<{
    text: string;
    pageNumber: number;
  } | null>(null);

  const markProgrammaticScroll = React.useCallback(() => {
    suppressScrollSyncUntilRef.current = performance.now() + 600;
  }, []);

  // O(1) page model lookup instead of O(N) array.find on every page render
  const pageModelByNumber = useMemo(() => {
    const map = new Map<number, PageTextModel>();
    for (const pm of pageModels) {
      map.set(pm.pageNumber, pm);
    }
    return map;
  }, [pageModels]);

  // Single shared IntersectionObserver across all pages (scales cleanly to 500+ page PDFs)
  useEffect(() => {
    const scroller = scrollContainerRef.current;
    if (typeof IntersectionObserver === 'undefined') {
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        let changed = false;
        const next = new Set(nearPagesSetRef.current);
        for (const entry of entries) {
          const pageNum = Number(entry.target.getAttribute('data-page-number'));
          if (!pageNum) continue;
          if (entry.isIntersecting) {
            if (!next.has(pageNum)) {
              next.add(pageNum);
              changed = true;
            }
          } else if (next.has(pageNum)) {
            next.delete(pageNum);
            changed = true;
          }
        }
        if (changed) {
          nearPagesSetRef.current = next;
          setNearPagesSet(next);
        }
      },
      { root: scroller, rootMargin: '700px 0px' }
    );

    sharedObserverRef.current = observer;
    for (const el of pageElementsRef.current.values()) {
      observer.observe(el);
    }

    return () => {
      observer.disconnect();
      if (sharedObserverRef.current === observer) {
        sharedObserverRef.current = null;
      }
    };
  }, [pdfDoc, activeDocMeta?.id]);

  const registerPageElement = React.useCallback(
    (pageNumber: number, el: HTMLDivElement | null) => {
      const prevEl = pageElementsRef.current.get(pageNumber);
      if (prevEl && prevEl !== el) {
        sharedObserverRef.current?.unobserve(prevEl);
      }
      if (el) {
        pageElementsRef.current.set(pageNumber, el);
        sharedObserverRef.current?.observe(el);
      } else {
        pageElementsRef.current.delete(pageNumber);
      }
    },
    []
  );

  // Reset scroll viewport to top whenever a new document opens
  useEffect(() => {
    if (scrollContainerRef.current && !resumePrompt) {
      scrollContainerRef.current.scrollTop = 0;
    }
  }, [activeDocMeta?.id]);

  // Scroll to explicitly requested page
  useEffect(() => {
    if (!jumpToPageRequest) return;
    const targetEl = pageElementsRef.current.get(jumpToPageRequest.page);
    if (targetEl) {
      markProgrammaticScroll();
      targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [jumpToPageRequest, markProgrammaticScroll]);

  // Scroll directly to a specific sentence (e.g., jumping to the TTS stop checkpoint)
  useEffect(() => {
    if (!jumpToSentenceRequest) return;
    const pageEl = pageElementsRef.current.get(jumpToSentenceRequest.pageNumber);
    const sentenceEl = pageEl?.querySelector(
      `[data-sentence-anchor="${jumpToSentenceRequest.sentenceId}"]`
    );
    if (sentenceEl) {
      markProgrammaticScroll();
      sentenceEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } else if (pageEl) {
      markProgrammaticScroll();
      pageEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [jumpToSentenceRequest, markProgrammaticScroll]);

  // Track visible page on scroll without interfering with playback or programmatic scroll animations
  useEffect(() => {
    const scroller = scrollContainerRef.current;
    if (!scroller || !pdfDoc) return;

    let rafId = 0;
    const handleScroll = () => {
      if (performance.now() < suppressScrollSyncUntilRef.current) return;
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        if (performance.now() < suppressScrollSyncUntilRef.current) return;
        const containerRect = scroller.getBoundingClientRect();
        const centerLine = containerRect.top + containerRect.height * 0.36;
        let bestPage = currentPage;
        let bestDist = Infinity;

        const candidatePages =
          nearPagesSetRef.current.size > 0
            ? nearPagesSetRef.current
            : pageElementsRef.current.keys();

        for (const pageNum of candidatePages) {
          const el = pageElementsRef.current.get(pageNum);
          if (!el) continue;
          const rect = el.getBoundingClientRect();
          const dist = Math.abs((rect.top + rect.bottom) / 2 - centerLine);
          if (dist < bestDist) {
            bestDist = dist;
            bestPage = pageNum;
          }
        }
        if (bestPage !== currentPage) {
          onVisiblePageChange(bestPage);
        }
      });
    };

    scroller.addEventListener('scroll', handleScroll, { passive: true });
    return () => {
      scroller.removeEventListener('scroll', handleScroll);
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [pdfDoc, currentPage, onVisiblePageChange]);

  // Detect native text selection inside the PDF viewer to offer "Read Selection" & "Save Note"
  useEffect(() => {
    const handleSelectionChange = () => {
      const sel = window.getSelection();
      const text = sel?.toString().trim() ?? '';
      if (!text || text.length < 3 || !scrollContainerRef.current) {
        setSelectedTextInfo(null);
        return;
      }
      const anchorNode = sel?.anchorNode;
      if (anchorNode && scrollContainerRef.current.contains(anchorNode)) {
        const pageEl =
          (anchorNode instanceof Element ? anchorNode : anchorNode.parentElement)?.closest(
            '[data-page-number]'
          );
        const pageNum = Number(pageEl?.getAttribute('data-page-number')) || currentPage;
        setSelectedTextInfo({ text: text.slice(0, 1200), pageNumber: pageNum });
      } else {
        setSelectedTextInfo(null);
      }
    };

    document.addEventListener('selectionchange', handleSelectionChange);
    return () => document.removeEventListener('selectionchange', handleSelectionChange);
  }, [currentPage]);

  const matchesByPage = useMemo(() => {
    const map = new Map<number, SearchMatch[]>();
    for (const m of searchMatches) {
      const list = map.get(m.pageNumber) ?? [];
      list.push(m);
      map.set(m.pageNumber, list);
    }
    return map;
  }, [searchMatches]);

  // Empty state when no document is loaded
  if (!pdfDoc || !activeDocMeta) {
    return (
      <main className="flex flex-1 flex-col items-center justify-center overflow-y-auto bg-[#EAEFF5] p-6 dark:bg-[#080E1A]">
        <div className="w-full max-w-xl rounded-xl border border-slate-200 bg-white p-8 text-center shadow-sm dark:border-slate-800 dark:bg-slate-900">
          <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-400">
            <FileUp className="h-6 w-6" />
          </div>
          <h2 className="font-display text-xl font-bold text-slate-900 dark:text-white">
            Open a PDF to read and listen
          </h2>
          <p className="mx-auto mt-2 max-w-md text-sm text-slate-600 dark:text-slate-400">
            Drag and drop any PDF anywhere on this page, upload from your device, or explore a built-in sample monograph.
          </p>

          <label className="mt-5 inline-flex cursor-pointer items-center gap-2 rounded-lg bg-blue-700 px-5 py-2.5 text-sm font-medium text-white transition-colors hover:bg-blue-800 dark:bg-blue-600 dark:hover:bg-blue-500">
            <FileUp className="h-4 w-4" />
            <span>Choose PDF File</span>
            <input
              type="file"
              accept="application/pdf,.pdf"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) onUploadFile(f);
              }}
            />
          </label>

          {sampleDocs.length > 0 && (
            <div className="mt-7 border-t border-slate-200 pt-5 text-left dark:border-slate-800">
              <div className="mb-2.5 text-xs font-semibold text-slate-500 dark:text-slate-400">
                Sample Documents
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {sampleDocs.map((doc) => (
                  <button
                    key={doc.id}
                    type="button"
                    onClick={() => onOpenSampleDoc(doc.id)}
                    className="flex items-start gap-2.5 rounded-lg border border-slate-200 p-3 text-left transition-colors hover:border-blue-500 hover:bg-blue-50/40 dark:border-slate-800 dark:hover:border-blue-500 dark:hover:bg-blue-950/30"
                  >
                    <BookOpen className="mt-0.5 h-4 w-4 shrink-0 text-blue-700 dark:text-blue-400" />
                    <div className="min-w-0">
                      <div className="truncate text-xs font-semibold text-slate-900 dark:text-slate-100">
                        {doc.title}
                      </div>
                      <div className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                        {doc.pageCount} {doc.pageCount === 1 ? 'page' : 'pages'} ·{' '}
                        {doc.hasTextLayer === false ? 'Image-only (OCR test)' : 'Multi-chapter PDF'}
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </main>
    );
  }

  return (
    <main className="relative flex min-w-0 flex-1 flex-col overflow-hidden bg-[#EAEFF5] dark:bg-[#080E1A]">
      {/* Resume Position Banner (shown when reopening a document with saved progress) */}
      {resumePrompt && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-blue-200 bg-blue-50/90 px-4 py-2 text-xs text-blue-950 dark:border-blue-900/60 dark:bg-blue-950/60 dark:text-blue-100">
          <span>
            Saved position found on <strong>Page {resumePrompt.page}</strong> ({resumePrompt.progressPercent}% through document).
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onResumeReading}
              className="inline-flex items-center gap-1 rounded-md bg-blue-700 px-2.5 py-1 text-xs font-medium text-white hover:bg-blue-800 dark:bg-blue-600 dark:hover:bg-blue-500"
            >
              <Play className="h-3 w-3" />
              <span>Resume Reading</span>
            </button>
            <button
              type="button"
              onClick={onDismissResume}
              className="rounded-md px-2 py-1 text-xs font-medium text-blue-800 hover:bg-blue-100 dark:text-blue-200 dark:hover:bg-blue-900/60"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* Off-page TTS Stop Checkpoint Jump Bar (shown when browsing away from where narration stopped) */}
      {checkpoint && !resumePrompt && !isPlaying && checkpoint.pageNumber !== currentPage && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-emerald-200 bg-emerald-50/95 px-4 py-2 text-xs text-emerald-950 dark:border-emerald-900/60 dark:bg-emerald-950/60 dark:text-emerald-100">
          <div className="flex min-w-0 items-center gap-2">
            <Flag className="h-3.5 w-3.5 shrink-0 fill-current text-emerald-700 dark:text-emerald-400" />
            <span className="truncate">
              Narration stopped at <strong>Page {checkpoint.pageNumber}, Para {checkpoint.paragraphIndex + 1}</strong>
              {checkpoint.excerpt ? ` — “${checkpoint.excerpt}”` : ''}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={onJumpToCheckpoint}
              className="rounded-md border border-emerald-300 bg-white px-2.5 py-1 text-xs font-medium text-emerald-900 transition-colors hover:bg-emerald-100 dark:border-emerald-700 dark:bg-emerald-900/50 dark:text-emerald-100 dark:hover:bg-emerald-900"
            >
              Go to Checkpoint
            </button>
            <button
              type="button"
              onClick={onResumeFromCheckpoint}
              className="inline-flex items-center gap-1 rounded-md bg-emerald-700 px-2.5 py-1 text-xs font-medium text-white transition-colors hover:bg-emerald-800 dark:bg-emerald-600 dark:hover:bg-emerald-500"
            >
              <Play className="h-3 w-3 fill-current" />
              <span>Resume</span>
            </button>
          </div>
        </div>
      )}

      {/* OCR Error Banner if server OCR failed */}
      {ocrError && (
        <div
          role="alert"
          className="border-b border-red-200 bg-red-50 px-4 py-2 text-xs text-red-800 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-200"
        >
          {ocrError}
        </div>
      )}

      {/* Background text extraction progress indicator for large PDFs */}
      {extractionProgress && extractionProgress.extracted < extractionProgress.total && (
        <div
          role="status"
          className="flex items-center justify-between gap-2 border-b border-slate-200 bg-white/90 px-4 py-1.5 text-[11px] text-slate-600 dark:border-slate-800 dark:bg-slate-900/90 dark:text-slate-300"
        >
          <span className="inline-flex items-center gap-1.5">
            <Loader2 className="h-3 w-3 animate-spin text-blue-600 dark:text-blue-400" />
            <span>
              Indexing document text locally ({extractionProgress.extracted} / {extractionProgress.total} pages)…
            </span>
          </span>
          <span className="font-mono tabular-nums">
            {Math.round((extractionProgress.extracted / Math.max(1, extractionProgress.total)) * 100)}%
          </span>
        </div>
      )}

      {/* Floating Selection Action Bar (Read Selected Text / Save Note) */}
      {selectedTextInfo && (
        <div className="absolute top-3 left-1/2 z-20 flex -translate-x-1/2 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 shadow-md dark:border-slate-700 dark:bg-slate-900">
          <button
            type="button"
            onClick={() => {
              onReadSelection(selectedTextInfo.text);
              window.getSelection()?.removeAllRanges();
              setSelectedTextInfo(null);
            }}
            className="inline-flex items-center gap-1.5 rounded-md bg-blue-700 px-2.5 py-1 text-xs font-medium text-white hover:bg-blue-800 dark:bg-blue-600 dark:hover:bg-blue-500"
          >
            <Volume2 className="h-3.5 w-3.5" />
            <span>Read Selected Text</span>
          </button>
          <button
            type="button"
            onClick={() => {
              onQuoteToNote(selectedTextInfo.text, selectedTextInfo.pageNumber);
              window.getSelection()?.removeAllRanges();
              setSelectedTextInfo(null);
            }}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <StickyNote className="h-3.5 w-3.5" />
            <span>Save Note</span>
          </button>
        </div>
      )}

      {/* Main Scrollable Document Surface */}
      <div
        ref={scrollContainerRef}
        data-pdf-scroll-container="true"
        className="flex-1 space-y-7 overflow-auto px-3 py-5 sm:px-4"
      >
        {Array.from({ length: pdfDoc.numPages }, (_, idx) => {
          const pageNumber = idx + 1;
          const pageModel = pageModelByNumber.get(pageNumber);
          const isWithinWindow = shouldRenderPdfPage(
            pageNumber,
            currentPage,
            pdfDoc.numPages,
            DEFAULT_RENDER_WINDOW_RADIUS
          );
          const isNear = typeof IntersectionObserver === 'undefined' || nearPagesSet.has(pageNumber);
          const isActivePage = activeSentencePage === pageNumber;
          return (
            <PdfPageView
              key={`${activeDocMeta.id}-page-${pageNumber}`}
              pdfDoc={pdfDoc}
              pageNumber={pageNumber}
              isWithinWindow={isWithinWindow}
              isNearViewport={isNear}
              pageModel={pageModel}
              zoom={zoom}
              activeSentenceId={isActivePage ? activeSentenceId : null}
              wordHighlightStore={wordHighlightStore}
              wordHighlightActive={wordHighlightActive}
              isPlaying={isPlaying}
              isPaused={isPaused}
              isLoadingAudio={isLoadingAudio}
              checkpoint={checkpoint?.pageNumber === pageNumber ? checkpoint : null}
              pageSearchMatches={matchesByPage.get(pageNumber) ?? EMPTY_SEARCH_MATCHES}
              activeSearchMatchId={activeSearchMatchId}
              ocrLoading={Boolean(ocrLoadingPages[pageNumber])}
              onClickSentence={onClickSentence}
              onReadParagraph={onReadParagraph}
              onReadPage={onReadPage}
              onRunOcr={onRunOcr}
              onResumeFromCheckpoint={onResumeFromCheckpoint}
              onClearCheckpoint={onClearCheckpoint}
              onProgrammaticScroll={markProgrammaticScroll}
              registerPageElement={registerPageElement}
            />
          );
        })}
      </div>

      {/* Mobile-only compact zoom control above player */}
      <div className="absolute right-3 bottom-3 z-10 flex items-center gap-0.5 rounded-lg border border-slate-300/90 bg-white/95 p-0.5 shadow-md backdrop-blur-xs sm:hidden dark:border-slate-700 dark:bg-slate-900/95">
        <button
          type="button"
          onClick={() => onZoomChange(Math.max(0.6, Number((zoom - 0.15).toFixed(2))))}
          aria-label="Zoom out mobile"
          className="inline-flex h-7 w-7 items-center justify-center rounded-md text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800"
        >
          <ZoomOut className="h-3.5 w-3.5" />
        </button>
        <span className="min-w-[38px] px-1 text-center font-mono text-[11px] font-medium text-slate-700 tabular-nums dark:text-slate-200">
          {Math.round(zoom * 100)}%
        </span>
        <button
          type="button"
          onClick={() => onZoomChange(Math.min(2.5, Number((zoom + 0.15).toFixed(2))))}
          aria-label="Zoom in mobile"
          className="inline-flex h-7 w-7 items-center justify-center rounded-md text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800"
        >
          <ZoomIn className="h-3.5 w-3.5" />
        </button>
      </div>
    </main>
  );
}
