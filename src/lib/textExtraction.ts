import type {
  ChapterItem,
  NormalizedRect,
  PageTextModel,
  ParagraphItem,
  RawTextSpan,
  SentenceItem,
  WordBox,
} from '../types';

interface PositionedChar {
  char: string;
  rect: NormalizedRect;
}

interface TextLine {
  spans: RawTextSpan[];
  text: string;
  chars: PositionedChar[];
  yTop: number;
  yBottom: number;
  xLeft: number;
  xRight: number;
  fontSize: number;
  column: number;
}

const ABBREVIATIONS = new Set([
  'mr',
  'mrs',
  'ms',
  'dr',
  'prof',
  'sr',
  'jr',
  'vs',
  'etc',
  'eg',
  'ie',
  'fig',
  'no',
  'vol',
  'pp',
  'ch',
  'sec',
  'inc',
  'ltd',
  'st',
  'dept',
  'est',
  'approx',
  'jan',
  'feb',
  'mar',
  'apr',
  'jun',
  'jul',
  'aug',
  'sep',
  'sept',
  'oct',
  'nov',
  'dec',
]);

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

/**
 * Detect whether a page uses a clean 2-column layout by checking if a vertical gutter
 * around the horizontal center cleanly separates left and right text spans.
 */
function assignColumns(spans: RawTextSpan[], pageWidth: number): Map<RawTextSpan, number> {
  const columnMap = new Map<RawTextSpan, number>();
  if (spans.length < 12 || pageWidth <= 0) {
    for (const s of spans) columnMap.set(s, 0);
    return columnMap;
  }

  const centerMin = pageWidth * 0.44;
  const centerMax = pageWidth * 0.56;
  let leftCount = 0;
  let rightCount = 0;
  let crossingCenter = 0;

  for (const s of spans) {
    const startX = s.x;
    const endX = s.x + s.width;
    if (endX <= centerMax && startX < centerMin) {
      leftCount++;
    } else if (startX >= centerMin && endX > centerMax) {
      rightCount++;
    } else if (startX < centerMin && endX > centerMax && s.width > pageWidth * 0.25) {
      crossingCenter++;
    }
  }

  const isTwoColumn =
    leftCount >= 6 &&
    rightCount >= 6 &&
    crossingCenter <= Math.max(2, Math.floor((leftCount + rightCount) * 0.08));

  if (!isTwoColumn) {
    for (const s of spans) columnMap.set(s, 0);
    return columnMap;
  }

  const mid = pageWidth * 0.5;
  for (const s of spans) {
    const spanCenter = s.x + s.width / 2;
    if (s.x < centerMin && s.x + s.width > centerMax) {
      // Wide header/footer spanning both columns
      columnMap.set(s, s.y < pageWidth * 0.22 ? -1 : 2);
    } else {
      columnMap.set(s, spanCenter < mid ? 0 : 1);
    }
  }
  return columnMap;
}

function buildLinesFromSpans(
  spans: RawTextSpan[],
  pageWidth: number,
  pageHeight: number
): TextLine[] {
  const cleanSpans = spans.filter((s) => s.text && s.text.replace(/\u00a0/g, ' ').trim().length > 0);
  if (cleanSpans.length === 0 || pageWidth <= 0 || pageHeight <= 0) {
    return [];
  }

  const colMap = assignColumns(cleanSpans, pageWidth);
  const buckets = new Map<number, RawTextSpan[]>();
  for (const s of cleanSpans) {
    const col = colMap.get(s) ?? 0;
    const arr = buckets.get(col) ?? [];
    arr.push(s);
    buckets.set(col, arr);
  }

  const orderedCols = [...buckets.keys()].sort((a, b) => a - b);
  const allLines: TextLine[] = [];

  for (const col of orderedCols) {
    const colSpans = buckets.get(col)!;
    // Sort top-to-bottom first, then left-to-right
    colSpans.sort((a, b) => {
      const yDiff = a.y - b.y;
      const tol = Math.max(2, Math.min(a.height, b.height) * 0.45);
      if (Math.abs(yDiff) <= tol) {
        return a.x - b.x;
      }
      return yDiff;
    });

    const grouped: RawTextSpan[][] = [];
    for (const span of colSpans) {
      const lastGroup = grouped[grouped.length - 1];
      if (!lastGroup) {
        grouped.push([span]);
        continue;
      }
      const ref = lastGroup[0];
      const refMid = ref.y + ref.height / 2;
      const spanMid = span.y + span.height / 2;
      const tol = Math.max(3, Math.max(ref.height, span.height) * 0.5);
      if (Math.abs(refMid - spanMid) <= tol) {
        lastGroup.push(span);
      } else {
        grouped.push([span]);
      }
    }

    for (const group of grouped) {
      group.sort((a, b) => a.x - b.x);
      let lineText = '';
      const chars: PositionedChar[] = [];
      let yTop = Infinity;
      let yBottom = -Infinity;
      let xLeft = Infinity;
      let xRight = -Infinity;
      let weightedFontSum = 0;
      let weightTotal = 0;

      for (let i = 0; i < group.length; i++) {
        const span = group[i];
        const prev = i > 0 ? group[i - 1] : null;
        const normalizedStr = span.text.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ');
        const trimmedStart = i === 0 ? normalizedStr.trimStart() : normalizedStr;
        const spanStr = i === group.length - 1 ? trimmedStart.trimEnd() : trimmedStart;
        if (!spanStr) continue;

        yTop = Math.min(yTop, span.y);
        yBottom = Math.max(yBottom, span.y + span.height);
        xLeft = Math.min(xLeft, span.x);
        xRight = Math.max(xRight, span.x + span.width);
        weightedFontSum += span.fontSize * spanStr.length;
        weightTotal += spanStr.length;

        if (prev && lineText.length > 0) {
          const gap = span.x - (prev.x + prev.width);
          const spaceThreshold = Math.max(1.5, span.fontSize * 0.16);
          const needsSpace =
            !lineText.endsWith(' ') && !spanStr.startsWith(' ') && gap > spaceThreshold;
          if (needsSpace) {
            const spaceRect: NormalizedRect = {
              x: clamp01((prev.x + prev.width) / pageWidth),
              y: clamp01(span.y / pageHeight),
              w: clamp01(Math.max(1, gap) / pageWidth),
              h: clamp01(span.height / pageHeight),
            };
            lineText += ' ';
            chars.push({ char: ' ', rect: spaceRect });
          }
        }

        const charCount = spanStr.length;
        const charW = charCount > 0 ? span.width / charCount : 0;
        for (let c = 0; c < charCount; c++) {
          const ch = spanStr[c];
          // Collapse duplicate spaces across adjacent spans
          if (ch === ' ' && lineText.endsWith(' ')) continue;
          const rect: NormalizedRect = {
            x: clamp01((span.x + c * charW) / pageWidth),
            y: clamp01(span.y / pageHeight),
            w: clamp01(Math.max(0.5, charW) / pageWidth),
            h: clamp01(span.height / pageHeight),
          };
          lineText += ch;
          chars.push({ char: ch, rect });
        }
      }

      if (lineText.trim().length === 0) continue;

      allLines.push({
        spans: group,
        text: lineText,
        chars,
        yTop,
        yBottom,
        xLeft,
        xRight,
        fontSize: weightTotal > 0 ? weightedFontSum / weightTotal : group[0].fontSize,
        column: col,
      });
    }
  }

  return allLines;
}

function mergeRectsByLine(rects: NormalizedRect[]): NormalizedRect[] {
  if (rects.length === 0) return [];
  const lineGroups: NormalizedRect[][] = [];

  for (const rect of rects) {
    if (rect.w <= 0 || rect.h <= 0) continue;
    const midY = rect.y + rect.h / 2;
    let matched: NormalizedRect[] | null = null;
    for (const grp of lineGroups) {
      const ref = grp[0];
      const refMid = ref.y + ref.h / 2;
      const tol = Math.max(ref.h, rect.h) * 0.65;
      if (Math.abs(midY - refMid) <= tol) {
        matched = grp;
        break;
      }
    }
    if (matched) {
      matched.push(rect);
    } else {
      lineGroups.push([rect]);
    }
  }

  const merged: NormalizedRect[] = [];
  for (const grp of lineGroups) {
    grp.sort((a, b) => a.x - b.x);
    let current = { ...grp[0] };
    for (let i = 1; i < grp.length; i++) {
      const next = grp[i];
      const gap = next.x - (current.x + current.w);
      // Merge rects on the same visual line if they are contiguous or separated by normal spacing
      if (gap <= 0.045) {
        const right = Math.max(current.x + current.w, next.x + next.w);
        const top = Math.min(current.y, next.y);
        const bottom = Math.max(current.y + current.h, next.y + next.h);
        current = {
          x: current.x,
          y: top,
          w: right - current.x,
          h: bottom - top,
        };
      } else {
        merged.push(current);
        current = { ...next };
      }
    }
    merged.push(current);
  }

  return merged;
}

/**
 * Split paragraph text into sentence ranges [start, end) while respecting abbreviations and decimals.
 */
export function splitSentenceRanges(text: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  const len = text.length;
  let start = 0;

  while (start < len && /\s/.test(text[start])) start++;
  if (start >= len) return ranges;

  for (let i = start; i < len; i++) {
    const ch = text[i];
    if (ch !== '.' && ch !== '!' && ch !== '?') continue;

    // Skip ellipsis runs
    if (ch === '.' && (text[i + 1] === '.' || text[i - 1] === '.')) {
      continue;
    }

    // Skip decimal numbers like 3.14 or version numbers like 2.0
    if (ch === '.' && i > 0 && i + 1 < len && /\d/.test(text[i - 1]) && /\d/.test(text[i + 1])) {
      continue;
    }

    // Check abbreviation or dotted initialism (e.g. Dr., U.S., e.g., i.e.) before period
    if (ch === '.') {
      let wStart = i - 1;
      while (wStart >= start && /[A-Za-z.]/.test(text[wStart])) wStart--;
      const rawToken = text.slice(wStart + 1, i);
      const token = rawToken.replace(/\./g, '').toLowerCase();
      const isDottedInitialism = /^(?:[A-Za-z]\.)+[A-Za-z]$/.test(rawToken);
      const nextWordChar = text.slice(i + 1).trimStart()[0] ?? '';
      if (
        ABBREVIATIONS.has(token) ||
        (token.length === 1 && /[A-Z]/.test(text[i - 1] ?? '')) ||
        (isDottedInitialism && /^[a-z]/.test(nextWordChar))
      ) {
        continue;
      }
    }

    // Include trailing closing quotes / parentheses
    let end = i + 1;
    while (end < len && /["')\]”’]/.test(text[end])) {
      end++;
    }

    // Must be end of text or followed by whitespace
    if (end < len && !/\s/.test(text[end])) {
      continue;
    }

    const slice = text.slice(start, end).trim();
    if (slice.length > 0) {
      ranges.push({ start, end });
    }

    start = end;
    while (start < len && /\s/.test(text[start])) start++;
    i = start - 1;
  }

  if (start < len) {
    const tail = text.slice(start).trim();
    if (tail.length > 0) {
      ranges.push({ start, end: len });
    }
  }

  return ranges;
}

function buildWordsForSentence(sentenceText: string, sentenceChars: PositionedChar[]): WordBox[] {
  const words: WordBox[] = [];
  const wordRegex = /\S+/g;
  let match: RegExpExecArray | null;

  while ((match = wordRegex.exec(sentenceText)) !== null) {
    const startChar = match.index;
    const endChar = startChar + match[0].length;
    const charRects = sentenceChars.slice(startChar, endChar).map((c) => c.rect);
    const merged = mergeRectsByLine(charRects);
    if (merged.length > 0) {
      words.push({
        text: match[0],
        startChar,
        endChar,
        rect: merged[0],
      });
    }
  }
  return words;
}

/**
 * Pure extraction from viewport-space PDF.js spans into ordered paragraphs,
 * sentences, exact normalized highlight rectangles, and word boxes.
 */
export function extractPageStructure(
  pageNumber: number,
  spans: RawTextSpan[],
  pageWidth: number,
  pageHeight: number
): PageTextModel {
  const lines = buildLinesFromSpans(spans, pageWidth, pageHeight);
  if (lines.length === 0) {
    return {
      pageNumber,
      width: pageWidth,
      height: pageHeight,
      paragraphs: [],
      sentences: [],
      rawText: '',
      hasExtractableText: false,
    };
  }

  // Median body font size to help identify headings
  const sortedFonts = lines.map((l) => l.fontSize).sort((a, b) => a - b);
  const medianFontSize = sortedFonts[Math.floor(sortedFonts.length / 2)] || 12;

  // Group lines into paragraphs
  const paragraphLines: TextLine[][] = [];
  for (const line of lines) {
    const currentPara = paragraphLines[paragraphLines.length - 1];
    if (!currentPara) {
      paragraphLines.push([line]);
      continue;
    }

    const prevLine = currentPara[currentPara.length - 1];
    const avgHeight = Math.max(8, (prevLine.yBottom - prevLine.yTop + (line.yBottom - line.yTop)) / 2);
    const verticalGap = line.yTop - prevLine.yBottom;
    const fontDelta = Math.abs(line.fontSize - prevLine.fontSize);
    const columnChanged = line.column !== prevLine.column;

    const prevIsHeading = prevLine.fontSize >= medianFontSize * 1.18 && prevLine.text.length < 110;
    const currIsHeading = line.fontSize >= medianFontSize * 1.18 && line.text.length < 110;
    const largeVerticalGap = verticalGap > avgHeight * 0.95;
    const significantFontShift = fontDelta > Math.max(1.8, medianFontSize * 0.16);
    const strongIndentStart =
      line.xLeft - prevLine.xLeft > avgHeight * 1.1 &&
      /[.!?]["')\]”’]?$/.test(prevLine.text.trim());
    const bulletStart = /^([•\-–—*]|\d+[.)])\s+/.test(line.text.trim());

    if (
      columnChanged ||
      largeVerticalGap ||
      significantFontShift ||
      (prevIsHeading && !currIsHeading) ||
      (!prevIsHeading && currIsHeading) ||
      strongIndentStart ||
      bulletStart
    ) {
      paragraphLines.push([line]);
    } else {
      currentPara.push(line);
    }
  }

  const paragraphs: ParagraphItem[] = [];
  const allSentences: SentenceItem[] = [];

  for (const pLines of paragraphLines) {
    let paraText = '';
    const paraChars: PositionedChar[] = [];
    let fontWeighted = 0;
    let totalChars = 0;

    for (let li = 0; li < pLines.length; li++) {
      const line = pLines[li];
      fontWeighted += line.fontSize * line.text.length;
      totalChars += line.text.length;

      if (li > 0 && paraText.length > 0) {
        // De-hyphenate wrapped words like "compre-" + "hension" -> "comprehension"
        if (/[A-Za-z]-$/.test(paraText) && /^[a-z]/.test(line.text)) {
          paraText = paraText.slice(0, -1);
          paraChars.pop();
        } else if (!paraText.endsWith(' ')) {
          const lastRect = paraChars[paraChars.length - 1]?.rect ?? {
            x: 0,
            y: 0,
            w: 0,
            h: 0,
          };
          paraText += ' ';
          paraChars.push({ char: ' ', rect: lastRect });
        }
      }

      for (let ci = 0; ci < line.chars.length; ci++) {
        const entry = line.chars[ci];
        if (entry.char === ' ' && paraText.endsWith(' ')) continue;
        paraText += entry.char;
        paraChars.push(entry);
      }
    }

    const trimmed = paraText.trim();
    if (!trimmed) continue;

    // Trim leading/trailing whitespace from paraChars in lockstep
    const leadingTrim = paraText.length - paraText.trimStart().length;
    const trailingTrim = paraText.length - paraText.trimEnd().length;
    const cleanChars = paraChars.slice(leadingTrim, paraChars.length - trailingTrim);

    const paraIndex = paragraphs.length;
    const paragraphId = `p${pageNumber}-para-${paraIndex}`;
    const avgFontSize = totalChars > 0 ? fontWeighted / totalChars : medianFontSize;
    const isHeading =
      (avgFontSize >= medianFontSize * 1.18 && trimmed.length <= 130) ||
      (/^Chapter\s+\d+/i.test(trimmed) && trimmed.length <= 100);

    const sentenceRanges = splitSentenceRanges(trimmed);
    const paraSentences: SentenceItem[] = [];

    for (let si = 0; si < sentenceRanges.length; si++) {
      const range = sentenceRanges[si];
      const rawSlice = trimmed.slice(range.start, range.end);
      const leadDiff = rawSlice.length - rawSlice.trimStart().length;
      const trailDiff = rawSlice.length - rawSlice.trimEnd().length;
      const sStart = range.start + leadDiff;
      const sEnd = range.end - trailDiff;
      const sentenceText = trimmed.slice(sStart, sEnd);
      if (!sentenceText) continue;

      const sentenceChars = cleanChars.slice(sStart, sEnd);
      const sentenceRects = mergeRectsByLine(sentenceChars.map((c) => c.rect));
      const words = buildWordsForSentence(sentenceText, sentenceChars);

      const sentenceItem: SentenceItem = {
        id: `${paragraphId}-s-${paraSentences.length}`,
        pageNumber,
        paragraphId,
        paragraphIndex: paraIndex,
        sentenceIndex: paraSentences.length,
        text: sentenceText,
        rects: sentenceRects,
        words,
      };
      paraSentences.push(sentenceItem);
      allSentences.push(sentenceItem);
    }

    if (paraSentences.length === 0) continue;

    paragraphs.push({
      id: paragraphId,
      pageNumber,
      paragraphIndex: paraIndex,
      text: trimmed,
      isHeading,
      fontSize: avgFontSize,
      rects: mergeRectsByLine(cleanChars.map((c) => c.rect)),
      sentences: paraSentences,
    });
  }

  return {
    pageNumber,
    width: pageWidth,
    height: pageHeight,
    paragraphs,
    sentences: allSentences,
    rawText: paragraphs.map((p) => p.text).join('\n\n'),
    hasExtractableText: allSentences.length > 0,
  };
}

/**
 * Create a PageTextModel from OCR-extracted paragraphs when a PDF page is scanned/image-only.
 * Distributes paragraph bands cleanly down the page for synchronized reading progress.
 */
export function buildOcrPageModel(
  pageNumber: number,
  ocrParagraphs: string[],
  pageWidth: number,
  pageHeight: number
): PageTextModel {
  const cleanParas = ocrParagraphs.map((p) => p.trim()).filter(Boolean);
  if (cleanParas.length === 0) {
    return {
      pageNumber,
      width: pageWidth,
      height: pageHeight,
      paragraphs: [],
      sentences: [],
      rawText: '',
      hasExtractableText: false,
      isOcrDerived: true,
    };
  }

  const paragraphs: ParagraphItem[] = [];
  const allSentences: SentenceItem[] = [];
  const bandHeight = Math.min(0.12, 0.78 / Math.max(1, cleanParas.length));

  cleanParas.forEach((paraText, pIdx) => {
    const paragraphId = `p${pageNumber}-para-${pIdx}`;
    const yStart = 0.08 + pIdx * (bandHeight + 0.015);
    const paraRect: NormalizedRect = {
      x: 0.08,
      y: clamp01(yStart),
      w: 0.84,
      h: clamp01(Math.min(bandHeight, 0.94 - yStart)),
    };
    const ranges = splitSentenceRanges(paraText);
    const sentences: SentenceItem[] = ranges.map((r, sIdx) => {
      const sText = paraText.slice(r.start, r.end).trim();
      const sItem: SentenceItem = {
        id: `${paragraphId}-s-${sIdx}`,
        pageNumber,
        paragraphId,
        paragraphIndex: pIdx,
        sentenceIndex: sIdx,
        text: sText,
        rects: [paraRect],
        words: [],
        isOcr: true,
      };
      allSentences.push(sItem);
      return sItem;
    });

    paragraphs.push({
      id: paragraphId,
      pageNumber,
      paragraphIndex: pIdx,
      text: paraText,
      isHeading: pIdx === 0 && paraText.length < 95,
      fontSize: pIdx === 0 ? 16 : 12,
      rects: [paraRect],
      sentences,
      isOcr: true,
    });
  });

  return {
    pageNumber,
    width: pageWidth,
    height: pageHeight,
    paragraphs,
    sentences: allSentences,
    rawText: cleanParas.join('\n\n'),
    hasExtractableText: allSentences.length > 0,
    isOcrDerived: true,
  };
}

/**
 * Split long sentences into safe chunks (<= maxChars) for Web Speech API stability
 * while tracking the exact character offset inside the parent sentence.
 */
export function splitIntoSpeechChunks(
  text: string,
  maxChars = 220
): Array<{ text: string; offset: number }> {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChars) {
    return [{ text: trimmed, offset: 0 }];
  }

  const chunks: Array<{ text: string; offset: number }> = [];
  let cursor = 0;

  while (cursor < trimmed.length) {
    while (cursor < trimmed.length && /\s/.test(trimmed[cursor])) cursor++;
    if (cursor >= trimmed.length) break;

    if (trimmed.length - cursor <= maxChars) {
      chunks.push({ text: trimmed.slice(cursor), offset: cursor });
      break;
    }

    const windowEnd = cursor + maxChars;
    const slice = trimmed.slice(cursor, windowEnd);

    // Prefer splitting on clause boundary (comma, semicolon, colon, em-dash)
    let splitAt = -1;
    for (let i = slice.length - 1; i >= Math.floor(maxChars * 0.45); i--) {
      if (/[,;:—–]/.test(slice[i]) && (i + 1 === slice.length || /\s/.test(slice[i + 1]))) {
        splitAt = i + 1;
        break;
      }
    }

    // Fallback to whitespace boundary
    if (splitAt === -1) {
      const lastSpace = slice.lastIndexOf(' ');
      splitAt = lastSpace > Math.floor(maxChars * 0.3) ? lastSpace : slice.length;
    }

    const chunkText = trimmed.slice(cursor, cursor + splitAt).trim();
    if (chunkText) {
      chunks.push({ text: chunkText, offset: cursor });
    }
    cursor += splitAt;
  }

  return chunks;
}

/**
 * Detect chapter/section headings across extracted pages when PDF outline is absent or sparse.
 */
export function detectChaptersFromPages(pages: PageTextModel[]): ChapterItem[] {
  const chapters: ChapterItem[] = [];
  for (const page of pages) {
    for (const para of page.paragraphs) {
      if (para.isHeading && para.text.length >= 3 && para.text.length <= 120) {
        chapters.push({
          id: `ch-${page.pageNumber}-${para.paragraphIndex}`,
          title: para.text,
          pageNumber: page.pageNumber,
          level: para.paragraphIndex === 0 ? 0 : 1,
          paragraphId: para.id,
        });
      }
    }
  }
  return chapters;
}
