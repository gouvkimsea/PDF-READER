import type {
  ChapterItem,
  PageTextModel,
  ParagraphContentKind,
  ParagraphItem,
  PreprocessingDecisionRecord,
  ReadingCheckpoint,
  ReadingMode,
  ReadingQueueEntry,
  SearchMatch,
  SentenceItem,
  SpokenContentPreferences,
} from '../types';
import { locateSentenceRange } from './textExtraction';
import { SpeechPreprocessor } from './tts/speechPreprocessor';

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

export interface ReadingQueueBuildResult {
  queue: ReadingQueueEntry[];
  decisions: PreprocessingDecisionRecord[];
}

function resolveParagraphKind(para: ParagraphItem, sentence: SentenceItem): ParagraphContentKind {
  if (para.isHeaderFooter || sentence.isHeaderFooter) return 'header_footer';
  if (para.isFootnote || sentence.isFootnote) return 'footnote';
  if (para.isTable || sentence.isTableRow) return 'table';
  if (para.isHeading) return 'heading';
  return sentence.contentKind ?? para.contentKind ?? 'body';
}

function describeSkipReason(kind: ParagraphContentKind, sentence: SentenceItem, para: ParagraphItem): string {
  const reason = sentence.skipReason ?? para.skipReason;
  if (reason === 'page_number') return 'Standalone page number skipped by header/footer filter';
  if (reason === 'running_header') return 'Repeated running header across pages skipped';
  if (reason === 'running_footer') return 'Repeated running footer across pages skipped';
  if (kind === 'footnote') return 'Footnote excluded by user content filter';
  if (kind === 'table') return 'Table excluded by user content filter';
  if (kind === 'heading') return 'Heading excluded by user content filter';
  if (kind === 'header_footer') return 'Page margin header/footer skipped';
  return 'Body prose excluded by user content filter';
}

/**
 * Build an ordered reading queue alongside an inspectable log of every preprocessing,
 * structural, and filtering decision while preserving all original extracted text untouched.
 */
export function buildIntelligentReadingQueue(
  pages: PageTextModel[],
  chapters: ChapterItem[] = [],
  preferences?: Partial<SpokenContentPreferences> & {
    includeHeadersFooters?: boolean;
    includeDecisions?: boolean;
  }
): ReadingQueueBuildResult {
  const sortedPages = [...pages].sort((a, b) => a.pageNumber - b.pageNumber);
  const sortedChapters = [...chapters].sort((a, b) => a.pageNumber - b.pageNumber);

  const includeHeadings = preferences?.includeHeadings ?? true;
  const includeBody = preferences?.includeBody ?? true;
  const includeTables = preferences?.includeTables ?? true;
  const includeFootnotes = preferences?.includeFootnotes ?? false;
  const includeHeadersFooters = preferences?.includeHeadersFooters ?? false;
  const mathExpressions = preferences?.mathExpressions ?? true;
  const abbreviations = preferences?.abbreviations ?? true;
  const includeDecisions = preferences?.includeDecisions ?? true;
  const totalSentenceCount = sortedPages.reduce((acc, p) => acc + p.sentences.length, 0);
  const computeSpokenPreviews = includeDecisions && totalSentenceCount <= 600;

  const inspectorPreprocessor = computeSpokenPreviews
    ? new SpeechPreprocessor({
      enabled: true,
      mathExpressions,
      abbreviations,
    })
    : null;

  const queue: ReadingQueueEntry[] = [];
  const decisions: PreprocessingDecisionRecord[] = [];
  let cumulative = 0;

  for (const page of sortedPages) {
    const hasNonMarginBody = page.sentences.some(
      (s) => !s.isHeaderFooter && s.text.trim().length > 0
    );

    for (const para of page.paragraphs) {
      for (const sentence of para.sentences) {
        const clean = sentence.text.trim();
        if (!clean) continue;

        const kind = resolveParagraphKind(para, sentence);
        let shouldSpeak = true;
        if (kind === 'header_footer') {
          shouldSpeak = includeHeadersFooters || !hasNonMarginBody;
        } else if (kind === 'footnote') {
          shouldSpeak = includeFootnotes;
        } else if (kind === 'table') {
          shouldSpeak = includeTables;
        } else if (kind === 'heading') {
          shouldSpeak = includeHeadings;
        } else {
          shouldSpeak = includeBody;
        }

        const preprocessContext = {
          ...(para.isHeading ? { isHeading: true } : {}),
          ...(kind === 'list' ? { isListItem: true } : {}),
          ...(kind === 'code' ? { isCodeBlock: true } : {}),
          ...(kind === 'table'
            ? {
              isTableRow: true,
              ...(sentence.tableHeaders ? { tableHeaders: sentence.tableHeaders } : {}),
              ...(sentence.tableCells ? { tableCells: sentence.tableCells } : {}),
            }
            : {}),
        };

        if (!shouldSpeak) {
          if (includeDecisions) {
            decisions.push({
              id: `dec-${sentence.id}`,
              pageNumber: page.pageNumber,
              paragraphId: para.id,
              sentenceId: sentence.id,
              contentKind: kind,
              action: 'skipped',
              reason: describeSkipReason(kind, sentence, para),
              originalText: clean,
              spokenText: null,
              appliedRules: [],
              ...(typeof (sentence.columnIndex ?? para.columnIndex) === 'number'
                ? { columnIndex: sentence.columnIndex ?? para.columnIndex }
                : {}),
              ...(para.headingLevel ? { headingLevel: para.headingLevel } : {}),
            });
          }
          continue;
        }

        let activeChapterId: string | undefined;
        for (const ch of sortedChapters) {
          if (ch.paragraphId === para.id) {
            activeChapterId = ch.id;
          } else if (ch.pageNumber < page.pageNumber) {
            activeChapterId = ch.id;
          } else if (ch.pageNumber === page.pageNumber && !ch.paragraphId) {
            activeChapterId = ch.id;
          } else if (ch.pageNumber === page.pageNumber && ch.paragraphId) {
            const chParaIdx = Number(ch.paragraphId.split('-para-')[1] ?? NaN);
            if (!Number.isNaN(chParaIdx) && chParaIdx <= para.paragraphIndex) {
              activeChapterId = ch.id;
            }
          } else if (ch.pageNumber > page.pageNumber) {
            break;
          }
        }

        const wc = countWords(clean);
        const est = estimateSecondsForText(clean, 1);
        const queueIdx = queue.length;

        queue.push({
          index: queueIdx,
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
          ...(para.isHeading ? { isHeading: true } : {}),
          contentKind: kind,
          ...(Object.keys(preprocessContext).length > 0 ? { preprocessContext } : {}),
        });

        cumulative += est;

        if (includeDecisions) {
          const processed = inspectorPreprocessor
            ? inspectorPreprocessor.process(clean, preprocessContext)
            : null;
          const hasMeaningfulChange =
            Boolean(processed) &&
            processed!.appliedRules.length > 0 &&
            processed!.spokenText !== clean;
          decisions.push({
            id: `dec-${sentence.id}`,
            pageNumber: page.pageNumber,
            paragraphId: para.id,
            sentenceId: sentence.id,
            contentKind: kind,
            action: hasMeaningfulChange ? 'transformed' : 'included',
            reason: hasMeaningfulChange
              ? `Normalized (${processed!.appliedRules.join(', ')}) for natural speech`
              : kind === 'heading'
                ? `Heading${para.headingLevel ? ` (L${para.headingLevel})` : ''} included in reading order`
                : kind === 'footnote'
                  ? 'Footnote included by user setting'
                  : kind === 'table'
                    ? 'Table row included in reading order'
                    : 'Included in reading order',
            originalText: clean,
            spokenText: processed ? processed.spokenText : clean,
            appliedRules: processed ? processed.appliedRules : [],
            ...(typeof (sentence.columnIndex ?? para.columnIndex) === 'number'
              ? { columnIndex: sentence.columnIndex ?? para.columnIndex }
              : {}),
            ...(para.headingLevel ? { headingLevel: para.headingLevel } : {}),
            queueIndex: queueIdx,
          });
        }
      }
    }
  }

  return { queue, decisions };
}

/**
 * Build an ordered flat reading queue across all pages & paragraphs, skipping empty blocks.
 */
export function buildReadingQueue(
  pages: PageTextModel[],
  chapters: ChapterItem[] = [],
  options?: { includeHeadersFooters?: boolean } & Partial<SpokenContentPreferences>
): ReadingQueueEntry[] {
  return buildIntelligentReadingQueue(pages, chapters, {
    ...options,
    includeDecisions: false,
  }).queue;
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

export interface SkipTargetResult {
  queueIndex: number;
  timeMs: number;
  changedSegment: boolean;
}

/**
 * Compute target (queueIndex, timeMs) when skipping forward/backward by `deltaSeconds`
 * across ordered sentences without losing intra-sentence timing alignment.
 */
export function resolveSkipTargetInQueue(params: {
  queue: readonly ReadingQueueEntry[];
  activeIndex: number;
  currentTimeMs: number;
  deltaSeconds: number;
  getDurationMs?: (queueIndex: number, entry: ReadingQueueEntry) => number | null;
  minIndex?: number;
  maxIndex?: number;
}): SkipTargetResult | null {
  const { queue, activeIndex, currentTimeMs, deltaSeconds, getDurationMs } = params;
  if (queue.length === 0) return null;

  const lo = Math.max(0, params.minIndex ?? 0);
  const hi = Math.min(queue.length - 1, params.maxIndex ?? queue.length - 1);
  if (hi < lo) return null;

  const startIdx = Math.max(lo, Math.min(hi, activeIndex));
  const readDurMs = (idx: number): number => {
    const measured = getDurationMs?.(idx, queue[idx]);
    if (typeof measured === 'number' && Number.isFinite(measured) && measured > 0) {
      return measured;
    }
    return Math.max(300, queue[idx].estimatedSecondsAt1x * 1000);
  };

  let remainingMs = deltaSeconds * 1000;
  let idx = startIdx;
  let posMs = Math.max(0, Number.isFinite(currentTimeMs) ? currentTimeMs : 0);

  if (remainingMs >= 0) {
    while (remainingMs > 0) {
      const curDur = readDurMs(idx);
      const room = Math.max(0, curDur - posMs);
      if (remainingMs < room || idx >= hi) {
        const nextPos = Math.min(Math.max(0, curDur - 60), posMs + remainingMs);
        return {
          queueIndex: idx,
          timeMs: Math.round(nextPos),
          changedSegment: idx !== startIdx,
        };
      }
      remainingMs -= room;
      idx += 1;
      posMs = 0;
    }
  } else {
    let backMs = Math.abs(remainingMs);
    while (backMs > 0) {
      if (backMs <= posMs) {
        return {
          queueIndex: idx,
          timeMs: Math.round(Math.max(0, posMs - backMs)),
          changedSegment: idx !== startIdx,
        };
      }
      backMs -= posMs;
      if (idx <= lo) {
        return {
          queueIndex: lo,
          timeMs: 0,
          changedSegment: lo !== startIdx,
        };
      }
      idx -= 1;
      posMs = readDurMs(idx);
    }
  }

  return {
    queueIndex: idx,
    timeMs: Math.round(posMs),
    changedSegment: idx !== startIdx,
  };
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
    if (startItem.chapterId) {
      let end = startIndex;
      while (end + 1 < queue.length && queue[end + 1].chapterId === startItem.chapterId) {
        end++;
      }
      return end;
    }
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
