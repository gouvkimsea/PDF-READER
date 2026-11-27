import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist/types/src/display/api';
import type { ChapterItem, PageTextModel, RawTextSpan } from '../types';
import type {
  ExtractionWorkerRequest,
  ExtractionWorkerResponse,
} from '../workers/textExtraction.worker';
import { buildOcrPageModel, detectChaptersFromPages, extractPageStructure } from './textExtraction';

// Bundle PDF.js worker locally with Vite so it works hermetically without external CDN fetches
pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/build/pdf.worker.min.mjs',
  import.meta.url
).toString();

export type LoadedPdfDocument = PDFDocumentProxy;

// Lazy-initialized Web Worker pool for offloading text structuring off the main thread
let extractionWorker: Worker | null = null;
let workerUnavailable = false;
let workerMsgSeq = 1;
const pendingWorkerRequests = new Map<
  number,
  {
    resolve: (res: ExtractionWorkerResponse) => void;
    reject: (err: Error) => void;
  }
>();

function getExtractionWorker(): Worker | null {
  if (workerUnavailable || typeof Worker === 'undefined') return null;
  if (extractionWorker) return extractionWorker;
  try {
    const w = new Worker(new URL('../workers/textExtraction.worker.ts', import.meta.url), {
      type: 'module',
    });
    w.onmessage = (ev: MessageEvent<ExtractionWorkerResponse>) => {
      const data = ev.data;
      const pending = pendingWorkerRequests.get(data.id);
      if (!pending) return;
      pendingWorkerRequests.delete(data.id);
      if (data.type === 'error') {
        pending.reject(new Error(data.error));
      } else {
        pending.resolve(data);
      }
    };
    w.onerror = () => {
      workerUnavailable = true;
      for (const [, p] of pendingWorkerRequests) {
        p.reject(new Error('Text extraction worker encountered an error.'));
      }
      pendingWorkerRequests.clear();
      w.terminate();
      extractionWorker = null;
    };
    extractionWorker = w;
    return extractionWorker;
  } catch {
    workerUnavailable = true;
    return null;
  }
}

async function runExtractionWorker(
  payload: Omit<ExtractionWorkerRequest, 'id'>
): Promise<ExtractionWorkerResponse | null> {
  const worker = getExtractionWorker();
  if (!worker) return null;
  const id = workerMsgSeq++;
  return new Promise<ExtractionWorkerResponse>((resolve, reject) => {
    pendingWorkerRequests.set(id, { resolve, reject });
    worker.postMessage({ ...payload, id });
  }).catch(() => null);
}

/**
 * Yield briefly to the browser event loop between heavy pages so large PDF extraction never freezes the UI.
 */
function yieldToMainThread(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
      (
        window as Window & {
          requestIdleCallback: (cb: () => void, opts?: { timeout: number }) => number;
        }
      ).requestIdleCallback(() => resolve(), { timeout: 24 });
    } else {
      setTimeout(resolve, 0);
    }
  });
}

export async function loadPdfFromArrayBuffer(buffer: ArrayBuffer): Promise<LoadedPdfDocument> {
  // Always clone a Uint8Array copy so PDF.js worker transfer never detaches caller's ArrayBuffer
  const data = new Uint8Array(buffer.slice(0));
  const loadingTask = pdfjsLib.getDocument({
    data,
    useSystemFonts: true,
    // Never fetch external standard fonts or CMaps over the network when offline
    disableAutoFetch: false,
    disableStream: true,
  });
  return await loadingTask.promise;
}

/**
 * Release PDF.js internal page resources when scrolled far outside the active viewport window.
 */
export async function releasePageResources(
  pdfDoc: LoadedPdfDocument,
  pageNumber: number
): Promise<void> {
  try {
    const page = await pdfDoc.getPage(pageNumber);
    page.cleanup();
  } catch {
    // Non-fatal cleanup error if document already destroyed
  }
}

export async function renderPageToCanvas(
  pdfDoc: LoadedPdfDocument,
  pageNumber: number,
  canvas: HTMLCanvasElement,
  scale: number
): Promise<{ width: number; height: number; cancel: () => void }> {
  const page: PDFPageProxy = await pdfDoc.getPage(pageNumber);
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const viewport = page.getViewport({ scale });
  const hiDpiViewport = page.getViewport({ scale: scale * dpr });

  canvas.width = Math.max(1, Math.floor(hiDpiViewport.width));
  canvas.height = Math.max(1, Math.floor(hiDpiViewport.height));
  canvas.style.width = `${Math.floor(viewport.width)}px`;
  canvas.style.height = `${Math.floor(viewport.height)}px`;

  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Canvas 2D rendering context unavailable.');
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  const renderTask: RenderTask = page.render({
    canvasContext: ctx,
    viewport: hiDpiViewport,
    canvas,
  });

  await renderTask.promise;

  return {
    width: viewport.width,
    height: viewport.height,
    cancel: () => {
      try {
        renderTask.cancel();
      } catch {
        // Ignore already finished tasks
      }
    },
  };
}

export async function renderPageThumbnailDataUrl(
  pdfDoc: LoadedPdfDocument,
  pageNumber: number,
  targetWidth = 148
): Promise<string> {
  const page = await pdfDoc.getPage(pageNumber);
  const baseViewport = page.getViewport({ scale: 1 });
  const scale = targetWidth / Math.max(1, baseViewport.width);
  const viewport = page.getViewport({ scale });

  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.floor(viewport.width));
  canvas.height = Math.max(1, Math.floor(viewport.height));
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';

  await page.render({
    canvasContext: ctx,
    viewport,
    canvas,
  }).promise;

  const dataUrl = canvas.toDataURL('image/jpeg', 0.8);
  // Immediately release temporary thumbnail canvas pixel memory
  canvas.width = 0;
  canvas.height = 0;
  return dataUrl;
}

/**
 * Render a PDF page at high resolution to a base64 JPEG payload for optional OCR on scanned PDFs.
 */
export async function renderPageForOcr(
  pdfDoc: LoadedPdfDocument,
  pageNumber: number
): Promise<{ imageBase64: string; mimeType: string; width: number; height: number }> {
  const page = await pdfDoc.getPage(pageNumber);
  const baseViewport = page.getViewport({ scale: 1 });
  const scale = Math.min(2.0, 1400 / Math.max(1, baseViewport.width));
  const viewport = page.getViewport({ scale });

  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.floor(viewport.width));
  canvas.height = Math.max(1, Math.floor(viewport.height));
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Could not initialize offscreen canvas for OCR.');
  }

  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  await page.render({
    canvasContext: ctx,
    viewport,
    canvas,
  }).promise;

  const dataUrl = canvas.toDataURL('image/jpeg', 0.88);
  canvas.width = 0;
  canvas.height = 0;
  const imageBase64 = dataUrl.replace(/^data:image\/jpeg;base64,/, '');
  return {
    imageBase64,
    mimeType: 'image/jpeg',
    width: baseViewport.width,
    height: baseViewport.height,
  };
}

/**
 * Extract viewport-aligned text spans from a PDF.js page and structure them in a background Web Worker.
 */
export async function extractTextModelForPage(
  pdfDoc: LoadedPdfDocument,
  pageNumber: number,
  ocrParagraphs?: string[]
): Promise<PageTextModel> {
  const page = await pdfDoc.getPage(pageNumber);
  const viewport = page.getViewport({ scale: 1.0 });
  const textContent = await page.getTextContent();

  const spans: RawTextSpan[] = [];
  for (const item of textContent.items) {
    if (!('str' in item) || !item.str) continue;
    const tx = pdfjsLib.Util.transform(viewport.transform, item.transform);
    const fontHeight = Math.hypot(tx[2], tx[3]) || Math.hypot(tx[0], tx[1]) || 12;
    const width =
      Math.abs(item.width * viewport.scale) ||
      Math.max(fontHeight * 0.5, item.str.length * fontHeight * 0.45);
    const height = Math.max(6, fontHeight * 1.15);
    const x = tx[4];
    const y = tx[5] - fontHeight * 0.88;

    spans.push({
      text: item.str,
      x,
      y,
      width,
      height,
      fontSize: fontHeight,
      hasEOL: Boolean(item.hasEOL),
    });
  }

  const workerRes = await runExtractionWorker({
    type: 'extractPage',
    pageNumber,
    spans,
    pageWidth: viewport.width,
    pageHeight: viewport.height,
    ocrParagraphs,
  } as Omit<ExtractionWorkerRequest, 'id'>);

  if (workerRes && workerRes.type === 'extractPageResult') {
    return workerRes.model;
  }

  const extracted = extractPageStructure(pageNumber, spans, viewport.width, viewport.height);
  if (!extracted.hasExtractableText && ocrParagraphs && ocrParagraphs.length > 0) {
    return buildOcrPageModel(pageNumber, ocrParagraphs, viewport.width, viewport.height);
  }
  return extracted;
}

export async function extractAllPagesAndChapters(
  pdfDoc: LoadedPdfDocument,
  ocrPages?: Record<number, string[]>,
  onProgress?: (extractedPages: number, totalPages: number) => void
): Promise<{ pages: PageTextModel[]; chapters: ChapterItem[]; hasAnyExtractableText: boolean }> {
  const pages: PageTextModel[] = [];
  const total = pdfDoc.numPages;

  for (let p = 1; p <= total; p++) {
    const model = await extractTextModelForPage(pdfDoc, p, ocrPages?.[p]);
    pages.push(model);
    onProgress?.(p, total);

    // Yield periodically so large multi-hundred-page PDFs never freeze the UI
    if (p % 4 === 0 && p < total) {
      await yieldToMainThread();
    }
  }

  const outlineChapters = await extractOutlineChapters(pdfDoc);
  let chapters = outlineChapters;
  if (chapters.length === 0) {
    const workerRes = await runExtractionWorker({
      type: 'detectChapters',
      pages,
    } as Omit<ExtractionWorkerRequest, 'id'>);
    chapters =
      workerRes && workerRes.type === 'detectChaptersResult'
        ? workerRes.chapters
        : detectChaptersFromPages(pages);
  }
  const hasAnyExtractableText = pages.some((p) => p.hasExtractableText);

  return { pages, chapters, hasAnyExtractableText };
}

async function extractOutlineChapters(pdfDoc: LoadedPdfDocument): Promise<ChapterItem[]> {
  try {
    const outline = await pdfDoc.getOutline();
    if (!outline || outline.length === 0) return [];

    const chapters: ChapterItem[] = [];
    const walk = async (
      items: NonNullable<Awaited<ReturnType<PDFDocumentProxy['getOutline']>>>,
      level: number
    ) => {
      for (const item of items) {
        let pageNumber = 1;
        try {
          let dest = item.dest;
          if (typeof dest === 'string') {
            dest = await pdfDoc.getDestination(dest);
          }
          if (Array.isArray(dest) && dest[0]) {
            const ref = dest[0];
            if (typeof ref === 'number') {
              pageNumber = ref + 1;
            } else {
              const pageIdx = await pdfDoc.getPageIndex(ref);
              pageNumber = pageIdx + 1;
            }
          }
        } catch {
          pageNumber = 1;
        }

        const cleanTitle = (item.title || '').trim();
        if (cleanTitle) {
          chapters.push({
            id: `outline-${chapters.length}-p${pageNumber}`,
            title: cleanTitle,
            pageNumber: Math.max(1, Math.min(pdfDoc.numPages, pageNumber)),
            level,
          });
        }
        if (item.items && item.items.length > 0) {
          await walk(item.items, level + 1);
        }
      }
    };

    await walk(outline, 0);
    return chapters;
  } catch {
    return [];
  }
}
