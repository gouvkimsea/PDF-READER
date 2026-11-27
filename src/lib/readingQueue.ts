import type {
  ChapterItem,
  PageTextModel,
  ReadingCheckpoint,
  ReadingMode,
  ReadingQueueEntry,
  SearchMatch,
} from '../types';
import { locateSentenceRange } from './textExtraction';

const BASE_WORDS_PER_MINUTE = 165;

export const DEFAULT_DESKTOP_ZOOM = 1.5;
export const DEFAULT_MOBILE_ZOOM = 0.62;

/**
 * Default page zoom level: 150% on desktop/tablet viewports for effortless legibility,
 * and compact 62% fit on narrow mobile viewports.
 */
export function getDefaultZoom(viewportWidth: number): number {
  return viewportWidth < 640 ? DEFAULT_MOBILE_ZOOM : DEFAULT_DESKTOP_ZOOM;
}

/**
 * Create a clean visual checkpoint object from the exact queue entry where narration stopped.
 */
export function createCheckpointFromEntry(
  entry: ReadingQueueEntry,
  stoppedAt: number = Date.now()
): ReadingCheckpoint {
  const clean = entry.text.trim().replace(/\s+/g, ' ');
  const excerpt = clean.length > 84 ? `${clean.slice(0, 81).trimEnd()}…` : clean;
  return {
    sentenceId: entry.sentenceId,
    paragraphId: entry.paragraphId,
    pageNumber: entry.pageNumber,
    paragraphIndex: entry.paragraphIndex,
    queueIndex: entry.index,
    excerpt,
    stoppedAt,
  };
}

export function countWords(text: string): number {
  const matches = text.trim().match(/\S+/g);
  return matches ? matches.length : 0;
}

export function estimateSecondsForText(text: string, speed = 1): number {
  const words = countWords(text);
  if (words === 0) return 0;
  const safeSpeed = Math.max(0.5, Math.min(2.0, speed || 1));
  // Add small natural pause (~0.35s) per sentence
  return (words / (BASE_WORDS_PER_MINUTE / 60) + 0.35) / safeSpeed;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0:00';
  const totalSec = Math.round(seconds);
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

/**
 * Build an ordered flat reading queue across all pages & paragraphs, skipping empty blocks.
 */
export function buildReadingQueue(
  pages: PageTextModel[],
  chapters: ChapterItem[] = [],
  options?: { includeHeadersFooters?: boolean }
): ReadingQueueEntry[] {
  const sortedPages = [...pages].sort((a, b) => a.pageNumber - b.pageNumber);
  const sortedChapters = [...chapters].sort((a, b) => a.pageNumber - b.pageNumber);
  const includeHeadersFooters = Boolean(options?.includeHeadersFooters);

  const queue: ReadingQueueEntry[] = [];
  let cumulative = 0;

  for (const page of sortedPages) {
    const hasBodySentences = page.sentences.some((s) => !s.isHeaderFooter && s.text.trim().length > 0);
    for (const para of page.paragraphs) {
      if (!includeHeadersFooters && para.isHeaderFooter && hasBodySentences) continue;
      for (const sentence of para.sentences) {
        if (!includeHeadersFooters && sentence.isHeaderFooter && hasBodySentences) continue;
        const clean = sentence.text.trim();
        if (!clean) continue;

        let activeChapterId: string | undefined;
        for (const ch of sortedChapters) {
          if (ch.pageNumber <= page.pageNumber) {
            activeChapterId = ch.id;
          } else {
            break;
          }
        }

        const wc = countWords(clean);
        const est = estimateSecondsForText(clean, 1);

        queue.push({
          index: queue.length,
          sentenceId: sentence.id,
          paragraphId: para.id,
          pageNumber: page.pageNumber,
          paragraphIndex: para.paragraphIndex,
          sentenceIndex: sentence.sentenceIndex,
          text: clean,
          wordCount: wc,
          estimatedSecondsAt1x: est,
          cumulativeStartSecondsAt1x: cumulative,
          chapterId: activeChapterId,
        });

        cumulative += est;
      }
    }
  }

  return queue;
}

export function getTotalDurationSeconds(queue: ReadingQueueEntry[], speed = 1): number {
  const safeSpeed = Math.max(0.5, Math.min(2.0, speed || 1));
  if (queue.length === 0) return 0;
  const last = queue[queue.length - 1];
  return (last.cumulativeStartSecondsAt1x + last.estimatedSecondsAt1x) / safeSpeed;
}

export function getElapsedSeconds(
  queue: ReadingQueueEntry[],
  currentIndex: number,
  speed = 1
): number {
  const safeSpeed = Math.max(0.5, Math.min(2.0, speed || 1));
  if (queue.length === 0 || currentIndex <= 0) return 0;
  const clamped = Math.min(currentIndex, queue.length - 1);
  return queue[clamped].cumulativeStartSecondsAt1x / safeSpeed;
}

export function computeReadingProgress(queueLength: number, currentIndex: number): number {
  if (queueLength <= 0) return 0;
  if (currentIndex < 0) return 0;
  return Math.min(100, Math.round(((currentIndex + 1) / queueLength) * 100));
}

/**
 * Find the queue index of the first sentence in the NEXT paragraph after currentIndex.
 */
export function getNextParagraphIndex(queue: ReadingQueueEntry[], currentIndex: number): number {
  if (queue.length === 0) return -1;
  const clamped = Math.max(0, Math.min(currentIndex, queue.length - 1));
  const currentParaId = queue[clamped].paragraphId;
  for (let i = clamped + 1; i < queue.length; i++) {
    if (queue[i].paragraphId !== currentParaId) {
      return i;
    }
  }
  return -1;
}

/**
 * Find the queue index of the first sentence in the PREVIOUS paragraph before currentIndex.
 * If already mid-paragraph (sentenceIndex > 0), jumps to the start of the current paragraph first.
 */
export function getPrevParagraphIndex(queue: ReadingQueueEntry[], currentIndex: number): number {
  if (queue.length === 0) return -1;
  const clamped = Math.max(0, Math.min(currentIndex, queue.length - 1));
  const current = queue[clamped];

  // If past sentence 0 of current paragraph, jump to start of current paragraph
  if (current.sentenceIndex > 0) {
    for (let i = clamped; i >= 0; i--) {
      if (queue[i].paragraphId !== current.paragraphId) {
        return i + 1;
      }
    }
    return 0;
  }

  // Otherwise find the start of the immediately preceding paragraph
  let prevParaId: string | null = null;
  for (let i = clamped - 1; i >= 0; i--) {
    if (prevParaId === null) {
      prevParaId = queue[i].paragraphId;
    } else if (queue[i].paragraphId !== prevParaId) {
      return i + 1;
    }
  }
  return prevParaId !== null ? 0 : 0;
}

export function findQueueIndexByPage(queue: ReadingQueueEntry[], pageNumber: number): number {
  return queue.findIndex((item) => item.pageNumber === pageNumber);
}

export function findQueueIndexBySentence(queue: ReadingQueueEntry[], sentenceId: string): number {
  return queue.findIndex((item) => item.sentenceId === sentenceId);
}

export function findQueueIndexByParagraph(queue: ReadingQueueEntry[], paragraphId: string): number {
  return queue.findIndex((item) => item.paragraphId === paragraphId);
}

/**
 * Determine the end-index boundary (inclusive) when playing in a scoped reading mode.
 */
export function getModeEndIndex(
  queue: ReadingQueueEntry[],
  startIndex: number,
  mode: ReadingMode,
  chapters: ChapterItem[] = []
): number {
  if (queue.length === 0 || startIndex < 0 || startIndex >= queue.length) return -1;
  if (mode === 'document') return queue.length - 1;

  const startItem = queue[startIndex];
  if (mode === 'page') {
    let end = startIndex;
    while (end + 1 < queue.length && queue[end + 1].pageNumber === startItem.pageNumber) {
      end++;
    }
    return end;
  }

  if (mode === 'chapter' && chapters.length > 0) {
    const sorted = [...chapters].sort((a, b) => a.pageNumber - b.pageNumber);
    const nextChapter = sorted.find((c) => c.pageNumber > startItem.pageNumber);
    if (!nextChapter) return queue.length - 1;
    let end = startIndex;
    while (end + 1 < queue.length && queue[end + 1].pageNumber < nextChapter.pageNumber) {
      end++;
    }
    return end;
  }

  return queue.length - 1;
}

/**
 * Search across all extracted PDF pages and return match snippets + exact sentence rects.
 */
export function searchInPages(pages: PageTextModel[], query: string): SearchMatch[] {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return [];

  const matches: SearchMatch[] = [];
  for (const page of pages) {
    for (const sentence of page.sentences) {
      const lower = sentence.text.toLowerCase();
      let fromIndex = 0;
      let foundAt = lower.indexOf(normalizedQuery, fromIndex);
      while (foundAt !== -1) {
        const matchEnd = foundAt + normalizedQuery.length;
        const snippetStart = Math.max(0, foundAt - 36);
        const snippetEnd = Math.min(sentence.text.length, matchEnd + 54);
        const prefix = snippetStart > 0 ? '…' : '';
        const suffix = snippetEnd < sentence.text.length ? '…' : '';
        const snippet = `${prefix}${sentence.text.slice(snippetStart, snippetEnd)}${suffix}`;

        const located = locateSentenceRange(sentence, foundAt, matchEnd);

        matches.push({
          id: `m-${page.pageNumber}-${sentence.id}-${foundAt}`,
          pageNumber: page.pageNumber,
          sentenceId: sentence.id,
          paragraphId: sentence.paragraphId,
          snippet,
          matchStart: foundAt,
          matchEnd,
          rects: located.rects.length > 0 ? located.rects : sentence.rects,
        });

        fromIndex = matchEnd;
        foundAt = lower.indexOf(normalizedQuery, fromIndex);
      }
    }
  }
  return matches;
}
