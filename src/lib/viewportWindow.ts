/**
 * Pure viewport-windowing and memory-management helpers for large PDF documents.
 * Keeps only nearby pages actively rendered on GPU/canvas while releasing distant pages.
 */

export const DEFAULT_RENDER_WINDOW_RADIUS = 2;

export function getVisiblePageRange(
  currentPage: number,
  totalPages: number,
  radius: number = DEFAULT_RENDER_WINDOW_RADIUS
): { start: number; end: number } {
  if (totalPages <= 0) return { start: 1, end: 0 };
  const safeRadius = Math.max(0, Math.floor(radius));
  const clampedCurrent = Math.max(1, Math.min(totalPages, Math.floor(currentPage)));
  return {
    start: Math.max(1, clampedCurrent - safeRadius),
    end: Math.min(totalPages, clampedCurrent + safeRadius),
  };
}

export function shouldRenderPdfPage(
  pageNumber: number,
  currentPage: number,
  totalPages: number,
  radius: number = DEFAULT_RENDER_WINDOW_RADIUS
): boolean {
  const { start, end } = getVisiblePageRange(currentPage, totalPages, radius);
  return pageNumber >= start && pageNumber <= end;
}

export function buildThumbnailCacheKey(docId: string, pageNumber: number): string {
  return `${docId}::p${pageNumber}`;
}
