import type {
  ChapterItem,
  NormalizedRect,
  PageTextModel,
  ParagraphContentKind,
  ParagraphItem,
  RawTextSpan,
  SentenceItem,
  SkipReason,
  SourceSpanSlice,
  TextPositionSegment,
  WordBox,
} from '../types';
import { normalizePdfSpanText } from './textNormalization';

interface PositionedChar {
  char: string;
  rect: NormalizedRect;
  spanIndex?: number;
  sourceStart?: number;
  sourceEnd?: number;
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
  /** Individual cell strings detected when wide horizontal column gaps separate spans on this line. */
  cells?: string[];
  cellXStarts?: number[];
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
  'al',
  'cf',
  'resp',
  'fig',
  'figs',
  'eq',
  'eqs',
  'tab',
  'thm',
  'def',
  'lem',
  'cor',
  'prop',
  'alg',
  'ref',
  'refs',
  'no',
  'vol',
  'pp',
  'ch',
  'chap',
  'sec',
  'sect',
  'inc',
  'ltd',
  'st',
  'dept',
  'est',
  'approx',
  'eds',
  'ed',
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

function estimateCharWidthWeight(ch: string): number {
  if (ch === ' ') return 0.52;
  if ('ilI.,:;|\'`!'.includes(ch)) return 0.38;
  if ('jtrf()[]{}'.includes(ch)) return 0.54;
  if ('mwMW@%&—'.includes(ch)) return 1.48;
  if (/[A-Z0-9]/.test(ch)) return 1.05;
  return 0.94;
}

function computeRawCharRects(
  span: RawTextSpan,
  pageWidth: number,
  pageHeight: number
): NormalizedRect[] {
  const rawLen = span.text.length;
  if (rawLen === 0) return [];

  const weights: number[] = [];
  let totalWeight = 0;
  for (let i = 0; i < rawLen; i++) {
    const w = estimateCharWidthWeight(span.text[i]);
    weights.push(w);
    totalWeight += w;
  }
  if (totalWeight <= 0) totalWeight = rawLen;

  const angle = span.angle ?? 0;
  const isRotated =
    Math.abs(angle) >= 0.05 &&
    typeof span.originX === 'number' &&
    typeof span.originY === 'number' &&
    typeof span.advanceWidth === 'number';

  const rects: NormalizedRect[] = [];
  let accWeight = 0;

  if (isRotated) {
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const advance = span.advanceWidth!;
    const ascent = span.fontSize * 0.88;
    const descent = span.fontSize * 0.25;
    const ox = span.originX!;
    const oy = span.originY!;

    for (let i = 0; i < rawLen; i++) {
      const s0 = (accWeight / totalWeight) * advance;
      accWeight += weights[i];
      const s1 = (accWeight / totalWeight) * advance;

      // Project the 4 corners of the rotated character cell into viewport coordinates
      const ptsX = [
        ox + s0 * cos + ascent * sin,
        ox + s1 * cos + ascent * sin,
        ox + s0 * cos - descent * sin,
        ox + s1 * cos - descent * sin,
      ];
      const ptsY = [
        oy + s0 * sin - ascent * cos,
        oy + s1 * sin - ascent * cos,
        oy + s0 * sin + descent * cos,
        oy + s1 * sin + descent * cos,
      ];
      const minX = Math.min(...ptsX);
      const maxX = Math.max(...ptsX);
      const minY = Math.min(...ptsY);
      const maxY = Math.max(...ptsY);

      rects.push({
        x: clamp01(minX / pageWidth),
        y: clamp01(minY / pageHeight),
        w: clamp01(Math.max(1, maxX - minX) / pageWidth),
        h: clamp01(Math.max(1, maxY - minY) / pageHeight),
      });
    }
    return rects;
  }

  for (let i = 0; i < rawLen; i++) {
    const startFrac = accWeight / totalWeight;
    accWeight += weights[i];
    const endFrac = accWeight / totalWeight;
    const x0 = span.x + startFrac * span.width;
    const wPx = Math.max(0.5, (endFrac - startFrac) * span.width);
    rects.push({
      x: clamp01(x0 / pageWidth),
      y: clamp01(span.y / pageHeight),
      w: clamp01(wPx / pageWidth),
      h: clamp01(span.height / pageHeight),
    });
  }
  return rects;
}

function unionRects(rects: NormalizedRect[]): NormalizedRect {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const r of rects) {
    minX = Math.min(minX, r.x);
    minY = Math.min(minY, r.y);
    maxX = Math.max(maxX, r.x + r.w);
    maxY = Math.max(maxY, r.y + r.h);
  }
  if (!Number.isFinite(minX)) {
    return { x: 0, y: 0, w: 0, h: 0 };
  }
  return {
    x: clamp01(minX),
    y: clamp01(minY),
    w: clamp01(maxX - minX),
    h: clamp01(maxY - minY),
  };
}

function buildSourceSpansFromChars(chars: readonly PositionedChar[]): SourceSpanSlice[] {
  const slices: SourceSpanSlice[] = [];
  for (const c of chars) {
    if (typeof c.spanIndex !== 'number' || typeof c.sourceStart !== 'number' || typeof c.sourceEnd !== 'number') {
      continue;
    }
    const last = slices[slices.length - 1];
    if (last && last.spanIndex === c.spanIndex && c.sourceStart <= last.end) {
      last.end = Math.max(last.end, c.sourceEnd);
    } else {
      slices.push({
        spanIndex: c.spanIndex,
        start: c.sourceStart,
        end: c.sourceEnd,
      });
    }
  }
  return slices;
}

interface SpanZoneBucket {
  columnIndex: number;
  spans: RawTextSpan[];
}

/**
 * Partition spans into ordered layout zones (full-width banners/abstracts vs multi-column
 * vertical columns vs bottom margin blocks) so academic reading order stays faithful across
 * mixed single-column + multi-column pages.
 */
function partitionSpansIntoOrderedBuckets(
  spans: RawTextSpan[],
  pageWidth: number,
  pageHeight: number
): SpanZoneBucket[] {
  if (spans.length < 10 || pageWidth <= 0 || pageHeight <= 0) {
    return [{ columnIndex: 0, spans: [...spans] }];
  }

  const BINS = 50;
  const binOccupied = new Array<number>(BINS).fill(0);
  const bodySpans = spans.filter((s) => {
    const midY = s.y + s.height / 2;
    return (
      s.width < pageWidth * 0.45 &&
      midY >= pageHeight * 0.075 &&
      midY <= pageHeight * 0.925
    );
  });

  if (bodySpans.length < 10) {
    return [{ columnIndex: 0, spans: [...spans] }];
  }

  for (const s of bodySpans) {
    const b0 = Math.max(0, Math.min(BINS - 1, Math.floor((s.x / pageWidth) * BINS)));
    const b1 = Math.max(b0, Math.min(BINS - 1, Math.floor(((s.x + s.width) / pageWidth) * BINS)));
    for (let b = b0; b <= b1; b++) {
      binOccupied[b]++;
    }
  }

  // Find interior empty/near-empty gutter runs (>= 2 bins wide, inside 18%..82% of page width),
  // allowing low-density valleys (< 15% of body spans & <= 25% of peak bin) such as a centered table column.
  const minBin = Math.floor(BINS * 0.18);
  const maxBin = Math.ceil(BINS * 0.82);
  const peakBin = Math.max(1, ...binOccupied.slice(minBin, maxBin + 1));
  const maxGutterBinLoad = Math.min(
    Math.max(1, Math.floor(bodySpans.length * 0.12)),
    Math.floor(peakBin * 0.3)
  );
  const gutterCenters: number[] = [];
  let runStart = -1;

  for (let b = minBin; b <= maxBin; b++) {
    if (binOccupied[b] <= maxGutterBinLoad) {
      if (runStart === -1) runStart = b;
    } else {
      if (runStart !== -1 && b - runStart >= 2) {
        gutterCenters.push(((runStart + b) / 2 / BINS) * pageWidth);
      }
      runStart = -1;
    }
  }
  if (runStart !== -1 && maxBin + 1 - runStart >= 2) {
    gutterCenters.push(((runStart + maxBin + 1) / 2 / BINS) * pageWidth);
  }

  if (gutterCenters.length === 0) {
    return [{ columnIndex: 0, spans: [...spans] }];
  }

  const validGutters: number[] = [];
  const mainBodySpans = spans.filter((s) => {
    const midY = s.y + s.height / 2;
    return midY >= pageHeight * 0.075 && midY <= pageHeight * 0.925;
  });
  for (const gX of gutterCenters) {
    const tol = pageWidth * 0.02;
    let left = 0;
    let right = 0;
    let crossing = 0;
    for (const s of mainBodySpans) {
      if (s.x + s.width <= gX + tol) left++;
      else if (s.x >= gX - tol) right++;
      else if (s.width > pageWidth * 0.22) crossing++;
    }
    if (left >= 4 && right >= 4 && crossing <= Math.max(4, Math.floor((left + right) * 0.45))) {
      validGutters.push(gX);
    }
  }

  if (validGutters.length === 0) {
    return [{ columnIndex: 0, spans: [...spans] }];
  }

  const getColIdx = (s: RawTextSpan): number => {
    const center = s.x + s.width / 2;
    let col = 0;
    while (col < validGutters.length && center >= validGutters[col]) {
      col++;
    }
    return col;
  };

  const crossesGutter = (s: RawTextSpan): boolean =>
    validGutters.some((gX) => s.x < gX - pageWidth * 0.02 && s.x + s.width > gX + pageWidth * 0.02);

  // Cluster spans into horizontal rows first so a wide single span or middle-bridging table row
  // stays intact instead of being torn apart across separate columns.
  const sorted = [...spans].sort((a, b) => a.y - b.y || a.x - b.x);
  const topMarginSpans: RawTextSpan[] = [];
  const bottomMarginSpans: RawTextSpan[] = [];
  const mainSpans: RawTextSpan[] = [];

  for (const s of sorted) {
    const midY = s.y + s.height / 2;
    if (midY < pageHeight * 0.075) topMarginSpans.push(s);
    else if (midY > pageHeight * 0.925) bottomMarginSpans.push(s);
    else mainSpans.push(s);
  }

  const visualRows: RawTextSpan[][] = [];
  for (const s of mainSpans) {
    const lastRow = visualRows[visualRows.length - 1];
    if (!lastRow) {
      visualRows.push([s]);
      continue;
    }
    const ref = lastRow[0];
    const tol = Math.max(4, Math.max(ref.height, s.height) * 0.5);
    if (Math.abs(s.y + s.height / 2 - (ref.y + ref.height / 2)) <= tol) {
      lastRow.push(s);
    } else {
      visualRows.push([s]);
    }
  }

  const isRowWide = (row: RawTextSpan[]): boolean => {
    if (row.some((s) => crossesGutter(s) && s.width > pageWidth * 0.35)) {
      return true;
    }
    // On a 2-column page, a full-width multi-column table row bridges the single central gutter
    if (validGutters.length === 1 && row.length >= 3) {
      const gX = validGutters[0];
      const minX = Math.min(...row.map((s) => s.x));
      const maxX = Math.max(...row.map((s) => s.x + s.width));
      const bridgesGutter = row.some(
        (s) => s.x <= gX + pageWidth * 0.02 && s.x + s.width >= gX - pageWidth * 0.03
      );
      if (maxX - minX > pageWidth * 0.5 && bridgesGutter) {
        return true;
      }
    }
    return false;
  };

  let firstPairedY = Infinity;
  for (const row of visualRows) {
    if (isRowWide(row)) continue;
    const hasCol0 = row.some((s) => !crossesGutter(s) && getColIdx(s) === 0);
    const hasColRight = row.some((s) => !crossesGutter(s) && getColIdx(s) >= 1);
    if (hasCol0 && hasColRight) {
      firstPairedY = Math.min(...row.map((s) => s.y)) - 4;
      break;
    }
  }
  if (!Number.isFinite(firstPairedY)) {
    const leftYs: number[] = [];
    const rightYs: number[] = [];
    for (const row of visualRows) {
      if (isRowWide(row)) continue;
      for (const s of row) {
        if (crossesGutter(s)) continue;
        if (getColIdx(s) === 0) leftYs.push(s.y);
        else rightYs.push(s.y);
      }
    }
    for (const ly of leftYs) {
      if (rightYs.some((ry) => Math.abs(ry - ly) <= pageHeight * 0.06)) {
        firstPairedY = ly - 4;
        break;
      }
    }
  }

  // Group visualRows into alternating wide bands vs columnar bands
  const buckets: SpanZoneBucket[] = [];
  if (topMarginSpans.length > 0) {
    buckets.push({ columnIndex: 0, spans: topMarginSpans });
  }

  let prePairedWide: RawTextSpan[] = [];
  let activeColumns: Map<number, RawTextSpan[]> = new Map();
  let activeWide: RawTextSpan[] = [];

  const flushColumns = () => {
    if (activeColumns.size === 0) return;
    const cols = [...activeColumns.keys()].sort((a, b) => a - b);
    for (const c of cols) {
      buckets.push({ columnIndex: c, spans: activeColumns.get(c)! });
    }
    activeColumns = new Map();
  };

  const flushWide = () => {
    if (activeWide.length === 0) return;
    buckets.push({ columnIndex: 0, spans: activeWide });
    activeWide = [];
  };

  for (const row of visualRows) {
    const rowTopY = Math.min(...row.map((s) => s.y));
    if (rowTopY < firstPairedY) {
      prePairedWide.push(...row);
      continue;
    }
    if (prePairedWide.length > 0) {
      buckets.push({ columnIndex: 0, spans: prePairedWide });
      prePairedWide = [];
    }
    if (isRowWide(row)) {
      flushColumns();
      activeWide.push(...row);
    } else {
      flushWide();
      for (const s of row) {
        const col = getColIdx(s);
        const arr = activeColumns.get(col) ?? [];
        arr.push(s);
        activeColumns.set(col, arr);
      }
    }
  }

  if (prePairedWide.length > 0) {
    buckets.push({ columnIndex: 0, spans: prePairedWide });
  }
  flushWide();
  flushColumns();

  if (bottomMarginSpans.length > 0) {
    buckets.push({ columnIndex: 0, spans: bottomMarginSpans });
  }

  return buckets;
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

  const zoneBuckets = partitionSpansIntoOrderedBuckets(cleanSpans, pageWidth, pageHeight);
  const allLines: TextLine[] = [];

  for (const bucket of zoneBuckets) {
    const col = bucket.columnIndex;
    const colSpans = [...bucket.spans];
    // Sort top-to-bottom first, then horizontal reading order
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
      const prev = lastGroup[lastGroup.length - 1];
      const refMid = ref.y + ref.height / 2;
      const spanMid = span.y + span.height / 2;
      const tol = Math.max(3, Math.max(ref.height, span.height) * 0.5);
      const wrappedAfterEOL = Boolean(prev.hasEOL) && span.x < prev.x;
      if (!wrappedAfterEOL && Math.abs(refMid - spanMid) <= tol) {
        lastGroup.push(span);
      } else {
        grouped.push([span]);
      }
    }

    for (const group of grouped) {
      const rtlCount = group.filter((s) => s.dir === 'rtl').length;
      const isRtlLine = rtlCount > group.length / 2;
      group.sort((a, b) => (isRtlLine ? b.x - a.x : a.x - b.x));
      let lineText = '';
      const chars: PositionedChar[] = [];
      let yTop = Infinity;
      let yBottom = -Infinity;
      let xLeft = Infinity;
      let xRight = -Infinity;
      let weightedFontSum = 0;
      let weightTotal = 0;
      const cells: string[] = [];
      const cellXStarts: number[] = [];
      let currentCellText = '';
      let currentCellX = group[0]?.x ?? 0;

      for (let i = 0; i < group.length; i++) {
        const span = group[i];
        const prev = i > 0 ? group[i - 1] : null;
        const rawCharRects = computeRawCharRects(span, pageWidth, pageHeight);
        const normalized = normalizePdfSpanText(span.text);
        if (!normalized.text) continue;

        let startOffset = 0;
        let endOffset = normalized.text.length;
        if (i === 0) {
          while (startOffset < endOffset && normalized.text[startOffset] === ' ') startOffset++;
        }
        if (i === group.length - 1) {
          while (endOffset > startOffset && normalized.text[endOffset - 1] === ' ') endOffset--;
        }
        if (startOffset >= endOffset) continue;

        const spanStr = normalized.text.slice(startOffset, endOffset);

        yTop = Math.min(yTop, span.y);
        yBottom = Math.max(yBottom, span.y + span.height);
        xLeft = Math.min(xLeft, span.x);
        xRight = Math.max(xRight, span.x + span.width);
        weightedFontSum += span.fontSize * spanStr.length;
        weightTotal += spanStr.length;

        if (prev && lineText.length > 0) {
          const gap = isRtlLine
            ? prev.x - (span.x + span.width)
            : span.x - (prev.x + prev.width);
          const avgCharW = span.width / Math.max(1, span.text.length);
          const spaceThreshold = Math.max(
            1.5,
            Math.min(span.fontSize * 0.28, Math.max(span.fontSize * 0.14, avgCharW * 0.42))
          );
          const tableGapThreshold = Math.max(14, span.fontSize * 1.45);
          if (gap >= tableGapThreshold && currentCellText.trim().length > 0) {
            cells.push(currentCellText.trim());
            cellXStarts.push(currentCellX);
            currentCellText = '';
            currentCellX = span.x;
          }
          const needsSpace =
            !lineText.endsWith(' ') && !spanStr.startsWith(' ') && gap > spaceThreshold;
          if (needsSpace) {
            const spaceX = isRtlLine ? span.x + span.width : prev.x + prev.width;
            const spaceRect: NormalizedRect = {
              x: clamp01(spaceX / pageWidth),
              y: clamp01(span.y / pageHeight),
              w: clamp01(Math.max(1, gap) / pageWidth),
              h: clamp01(span.height / pageHeight),
            };
            lineText += ' ';
            if (currentCellText.length > 0 && !currentCellText.endsWith(' ')) {
              currentCellText += ' ';
            }
            chars.push({ char: ' ', rect: spaceRect });
          }
        }

        for (let c = startOffset; c < endOffset; c++) {
          const ch = normalized.text[c];
          // Collapse duplicate spaces across adjacent spans
          if (ch === ' ' && lineText.endsWith(' ')) continue;
          const srcRange = normalized.sourceRanges[c];
          const rectSlice = rawCharRects.slice(srcRange.start, srcRange.end);
          const rect = rectSlice.length > 0 ? unionRects(rectSlice) : {
            x: clamp01(span.x / pageWidth),
            y: clamp01(span.y / pageHeight),
            w: clamp01(span.width / pageWidth),
            h: clamp01(span.height / pageHeight),
          };
          lineText += ch;
          currentCellText += ch;
          chars.push({
            char: ch,
            rect,
            spanIndex: span.spanIndex,
            sourceStart: srcRange.start,
            sourceEnd: srcRange.end,
          });
        }
      }

      if (currentCellText.trim().length > 0) {
        cells.push(currentCellText.trim());
        cellXStarts.push(currentCellX);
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
        ...(cells.length >= 2 ? { cells, cellXStarts } : {}),
      });
    }
  }

  return allLines;
}

export function mergeRectsByLine(rects: NormalizedRect[]): NormalizedRect[] {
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
      const prefixBeforeDot = text.slice(start, i).trim();
      const isLeadingNumberedHeading =
        /^(?:\d+(?:\.\d+)*|[IVXLCDM]{1,5})$/.test(prefixBeforeDot) && nextWordChar.length > 0;
      const isEtAl = token === 'al' && /\bet\s+$/i.test(text.slice(start, wStart + 1));
      if (
        isLeadingNumberedHeading ||
        isEtAl ||
        (token !== 'al' && ABBREVIATIONS.has(token)) ||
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

function buildPositionMapFromChars(
  sentenceText: string,
  sentenceChars: readonly PositionedChar[]
): TextPositionSegment[] {
  const segments: TextPositionSegment[] = [];
  const len = Math.min(sentenceText.length, sentenceChars.length);
  let i = 0;

  while (i < len) {
    if (/\s/.test(sentenceText[i])) {
      i++;
      continue;
    }

    const first = sentenceChars[i];
    const segSpanIndex = first.spanIndex;
    const firstMidY = first.rect.y + first.rect.h / 2;
    const lineTol = Math.max(0.004, first.rect.h * 0.65);

    let end = i + 1;
    let sourceEnd = first.sourceEnd;
    const rects: NormalizedRect[] = [first.rect];

    while (end < len && !/\s/.test(sentenceText[end])) {
      const ch = sentenceChars[end];
      const chMidY = ch.rect.y + ch.rect.h / 2;
      const sameSpan = ch.spanIndex === segSpanIndex;
      const sameLine = Math.abs(chMidY - firstMidY) <= lineTol;
      if (!sameSpan || !sameLine) break;
      rects.push(ch.rect);
      if (typeof ch.sourceEnd === 'number') {
        sourceEnd = typeof sourceEnd === 'number' ? Math.max(sourceEnd, ch.sourceEnd) : ch.sourceEnd;
      }
      end++;
    }

    segments.push({
      normStart: i,
      normEnd: end,
      rect: unionRects(rects),
      ...(typeof segSpanIndex === 'number' ? { spanIndex: segSpanIndex } : {}),
      ...(typeof first.sourceStart === 'number' ? { sourceStart: first.sourceStart } : {}),
      ...(typeof sourceEnd === 'number' ? { sourceEnd } : {}),
    });

    i = end;
  }

  return segments;
}

/**
 * Locate ANY extracted character range [startChar, endChar) inside a SentenceItem
 * directly to normalized page rectangles and PDF.js source span slices without string search.
 */
export function locateSentenceRange(
  sentence: SentenceItem,
  startChar: number,
  endChar: number
): { rects: NormalizedRect[]; sourceSpans: SourceSpanSlice[] } {
  const safeStart = Math.max(0, Math.min(startChar, sentence.text.length));
  const safeEnd = Math.max(safeStart, Math.min(endChar, sentence.text.length));
  if (safeEnd <= safeStart) {
    return { rects: [], sourceSpans: [] };
  }

  const map = sentence.positionMap;
  if (map && map.length > 0) {
    const rects: NormalizedRect[] = [];
    const sourceSpans: SourceSpanSlice[] = [];

    for (const seg of map) {
      const ovStart = Math.max(safeStart, seg.normStart);
      const ovEnd = Math.min(safeEnd, seg.normEnd);
      if (ovEnd <= ovStart) continue;

      const segLen = Math.max(1, seg.normEnd - seg.normStart);
      if (ovStart === seg.normStart && ovEnd === seg.normEnd) {
        rects.push(seg.rect);
        if (
          typeof seg.spanIndex === 'number' &&
          typeof seg.sourceStart === 'number' &&
          typeof seg.sourceEnd === 'number'
        ) {
          sourceSpans.push({ spanIndex: seg.spanIndex, start: seg.sourceStart, end: seg.sourceEnd });
        }
      } else {
        const f0 = (ovStart - seg.normStart) / segLen;
        const f1 = (ovEnd - seg.normStart) / segLen;
        rects.push({
          x: clamp01(seg.rect.x + f0 * seg.rect.w),
          y: seg.rect.y,
          w: clamp01(Math.max(0.001, (f1 - f0) * seg.rect.w)),
          h: seg.rect.h,
        });
        if (
          typeof seg.spanIndex === 'number' &&
          typeof seg.sourceStart === 'number' &&
          typeof seg.sourceEnd === 'number'
        ) {
          const srcLen = Math.max(1, seg.sourceEnd - seg.sourceStart);
          const s0 = seg.sourceStart + Math.floor(f0 * srcLen);
          const s1 = Math.max(s0 + 1, seg.sourceStart + Math.ceil(f1 * srcLen));
          sourceSpans.push({
            spanIndex: seg.spanIndex,
            start: s0,
            end: Math.min(seg.sourceEnd, s1),
          });
        }
      }
    }

    if (rects.length > 0) {
      // Coalesce contiguous sourceSpan slices
      const mergedSpans: SourceSpanSlice[] = [];
      for (const s of sourceSpans) {
        const last = mergedSpans[mergedSpans.length - 1];
        if (last && last.spanIndex === s.spanIndex && s.start <= last.end) {
          last.end = Math.max(last.end, s.end);
        } else {
          mergedSpans.push({ ...s });
        }
      }
      return { rects: mergeRectsByLine(rects), sourceSpans: mergedSpans };
    }
  }

  // Fallback to overlapping WordBox rects when positionMap is absent (e.g. legacy cached models)
  const matchingWords = sentence.words.filter((w) => w.endChar > safeStart && w.startChar < safeEnd);
  if (matchingWords.length > 0) {
    const rects = matchingWords.flatMap((w) => (w.rects && w.rects.length > 0 ? w.rects : [w.rect]));
    const sourceSpans = matchingWords.flatMap((w) => w.sourceSpans ?? []);
    return { rects: mergeRectsByLine(rects), sourceSpans };
  }

  return { rects: sentence.rects, sourceSpans: sentence.sourceSpans ?? [] };
}

/**
 * Locate any page-level character range [pageCharStart, pageCharEnd) inside PageTextModel.rawText
 * directly to its PDF page rects and source spans without string searching.
 */
export function locatePageCharRange(
  pageModel: PageTextModel,
  pageCharStart: number,
  pageCharEnd: number
): { pageNumber: number; rects: NormalizedRect[]; sourceSpans: SourceSpanSlice[]; sentenceIds: string[] } {
  const rects: NormalizedRect[] = [];
  const sourceSpans: SourceSpanSlice[] = [];
  const sentenceIds: string[] = [];

  for (const s of pageModel.sentences) {
    if (typeof s.pageCharStart !== 'number' || typeof s.pageCharEnd !== 'number') continue;
    const ovStart = Math.max(pageCharStart, s.pageCharStart);
    const ovEnd = Math.min(pageCharEnd, s.pageCharEnd);
    if (ovEnd <= ovStart) continue;

    const local = locateSentenceRange(s, ovStart - s.pageCharStart, ovEnd - s.pageCharStart);
    rects.push(...local.rects);
    sourceSpans.push(...local.sourceSpans);
    sentenceIds.push(s.id);
  }

  return {
    pageNumber: pageModel.pageNumber,
    rects: mergeRectsByLine(rects),
    sourceSpans,
    sentenceIds,
  };
}

function buildWordsForSentence(sentenceText: string, sentenceChars: PositionedChar[]): WordBox[] {
  const words: WordBox[] = [];
  const wordRegex = /\S+/g;
  let match: RegExpExecArray | null;

  while ((match = wordRegex.exec(sentenceText)) !== null) {
    const startChar = match.index;
    const endChar = startChar + match[0].length;
    const sliceChars = sentenceChars.slice(startChar, endChar);
    const charRects = sliceChars.map((c) => c.rect);
    const merged = mergeRectsByLine(charRects);
    if (merged.length > 0) {
      const sourceSpans = buildSourceSpansFromChars(sliceChars);
      words.push({
        text: match[0],
        startChar,
        endChar,
        rect: merged[0],
        rects: merged,
        ...(sourceSpans.length > 0 ? { sourceSpans } : {}),
      });
    }
  }
  return words;
}

export interface PdfTextItemLike {
  str: string;
  dir?: string;
  transform: number[];
  width: number;
  height: number;
  fontName: string;
  hasEOL?: boolean;
}

export interface PdfTextStyleLike {
  ascent?: number;
  vertical?: boolean;
}

/**
 * Convert raw PDF.js `getTextContent()` items and viewport transforms into ordered
 * `RawTextSpan[]` while preserving `spanIndex` 1-to-1 with `TextLayer.textDivs`.
 */
export function buildSpansFromPdfTextContent(
  items: ReadonlyArray<PdfTextItemLike | Record<string, unknown>>,
  styles: Record<string, PdfTextStyleLike | undefined> | undefined,
  viewportTransform: number[],
  viewportScale: number,
  multiplyTransform: (m1: number[], m2: number[]) => number[]
): RawTextSpan[] {
  const spans: RawTextSpan[] = [];
  let textItemIdx = 0;

  for (const rawItem of items) {
    if (!rawItem || typeof rawItem !== 'object' || !('str' in rawItem)) continue;
    const item = rawItem as PdfTextItemLike;
    const currentSpanIndex = textItemIdx++;

    if (!item.str) {
      if (item.hasEOL && spans.length > 0) {
        spans[spans.length - 1].hasEOL = true;
      }
      continue;
    }

    const tx = multiplyTransform(viewportTransform, item.transform);
    const style = styles?.[item.fontName];
    let angle = Math.atan2(tx[1], tx[0]);
    if (style?.vertical) {
      angle += Math.PI / 2;
    }

    const fontHeight = Math.hypot(tx[2], tx[3]) || Math.hypot(tx[0], tx[1]) || 12;
    const rawAdvance = style?.vertical ? item.height : item.width;
    const advanceWidth =
      Math.abs(rawAdvance * viewportScale) ||
      Math.max(fontHeight * 0.5, item.str.length * fontHeight * 0.45);
    const ascentRatio =
      style && typeof style.ascent === 'number' && style.ascent > 0 && style.ascent <= 1.2
        ? style.ascent
        : 0.88;
    const ascent = fontHeight * ascentRatio;
    const descent = fontHeight * 0.25;

    let x: number;
    let y: number;
    let width: number;
    let height: number;

    if (Math.abs(angle) < 0.05) {
      x = tx[4];
      y = tx[5] - ascent;
      width = advanceWidth;
      height = Math.max(5, ascent + descent);
    } else {
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const ox = tx[4];
      const oy = tx[5];
      const ptsX = [
        ox + ascent * sin,
        ox + advanceWidth * cos + ascent * sin,
        ox - descent * sin,
        ox + advanceWidth * cos - descent * sin,
      ];
      const ptsY = [
        oy - ascent * cos,
        oy + advanceWidth * sin - ascent * cos,
        oy + descent * cos,
        oy + advanceWidth * sin + descent * cos,
      ];
      const minX = Math.min(...ptsX);
      const maxX = Math.max(...ptsX);
      const minY = Math.min(...ptsY);
      const maxY = Math.max(...ptsY);
      x = minX;
      y = minY;
      width = Math.max(4, maxX - minX);
      height = Math.max(4, maxY - minY);
    }

    spans.push({
      text: item.str,
      x,
      y,
      width,
      height,
      fontSize: fontHeight,
      hasEOL: Boolean(item.hasEOL),
      spanIndex: currentSpanIndex,
      angle,
      originX: tx[4],
      originY: tx[5],
      advanceWidth,
      dir: item.dir === 'rtl' || item.dir === 'ttb' ? item.dir : 'ltr',
    });
  }

  return spans;
}

function classifyHeading(
  trimmed: string,
  avgFontSize: number,
  medianFontSize: number,
  lineCount: number
): { isHeading: boolean; headingLevel?: number } {
  if (!trimmed || trimmed.length > 130) {
    return { isHeading: false };
  }
  const hasSentencePunctEnd = /[.!?]["')\]”’]?$/.test(trimmed);

  // Explicit structural chapters / numbered academic headings
  if (/^(?:Chapter|Part|Appendix)\s+(?:\d+|[IVXLCDM]+|[A-Z])\b/i.test(trimmed) && lineCount <= 2) {
    return { isHeading: true, headingLevel: 1 };
  }
  const numSectionMatch = /^(\d+(?:\.\d+){0,3})\.?\s+[A-Z]/.exec(trimmed);
  if (
    numSectionMatch &&
    !hasSentencePunctEnd &&
    trimmed.length <= 100 &&
    trimmed.split(/\s+/).length <= 14 &&
    avgFontSize >= medianFontSize * 0.96
  ) {
    const depth = Math.min(3, numSectionMatch[1].split('.').length);
    return { isHeading: true, headingLevel: depth };
  }
  if (/^[IVXLCDM]{1,6}\.\s+[A-Z]/.test(trimmed) && !hasSentencePunctEnd && trimmed.length <= 95 && lineCount <= 2) {
    return { isHeading: true, headingLevel: 1 };
  }
  if (
    /^(?:Abstract|Introduction|Background|Related Work|Literature Review|Methodology|Methods|Materials and Methods|Experiments|Experimental Setup|Evaluation|Results|Discussion|Conclusion|Conclusions|Future Work|Acknowledgments|Acknowledgements|References|Bibliography)$/i.test(
      trimmed.replace(/:$/, '')
    ) &&
    lineCount === 1
  ) {
    return { isHeading: true, headingLevel: 1 };
  }

  // Font-enlarged heading detection
  if (avgFontSize >= medianFontSize * 1.15 && (lineCount <= 3 || !hasSentencePunctEnd)) {
    const level = avgFontSize >= medianFontSize * 1.35 ? 1 : 2;
    return { isHeading: true, headingLevel: level };
  }

  // Slightly emphasized all-caps section header line
  const letters = trimmed.replace(/[^A-Za-z]/g, '');
  if (
    lineCount === 1 &&
    letters.length >= 6 &&
    letters.length <= 60 &&
    letters === letters.toUpperCase() &&
    !hasSentencePunctEnd &&
    avgFontSize >= medianFontSize * 0.98
  ) {
    return { isHeading: true, headingLevel: 2 };
  }

  return { isHeading: false };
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

  // Character-weighted median body font size so titles/subheadings on sparse pages don't skew body font detection
  const linesByFont = [...lines].sort((a, b) => a.fontSize - b.fontSize);
  const totalTextLen = linesByFont.reduce((acc, l) => acc + Math.max(1, l.text.trim().length), 0);
  let accLen = 0;
  let medianFontSize = 12;
  for (const l of linesByFont) {
    accLen += Math.max(1, l.text.trim().length);
    if (accLen >= totalTextLen * 0.5) {
      medianFontSize = l.fontSize;
      break;
    }
  }

  // Group lines into paragraphs while isolating headings, tabular blocks, lists, and footnotes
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

    const prevIsHeading = prevLine.fontSize >= medianFontSize * 1.15 && prevLine.text.length < 110;
    const currIsHeading = line.fontSize >= medianFontSize * 1.15 && line.text.length < 110;
    const prevTabular = Boolean(prevLine.cells && prevLine.cells.length >= 2);
    const currTabular = Boolean(line.cells && line.cells.length >= 2);
    const largeVerticalGap = verticalGap > avgHeight * 0.95;
    const significantFontShift = fontDelta > Math.max(1.6, medianFontSize * 0.14);
    const strongIndentStart =
      line.xLeft - prevLine.xLeft > avgHeight * 1.1 &&
      /[.!?]["')\]”’]?$/.test(prevLine.text.trim());
    const bulletStart = /^([•▪◦●■◆▶➤\-–—*]|\d+[.)])\s+/.test(line.text.trim());
    const currIsFootnoteStart =
      line.yTop >= pageHeight * 0.65 &&
      line.fontSize <= medianFontSize * 0.92 &&
      /^(?:\[\d{1,3}\]|\^\d{1,3}|[*†‡§]\s*|\d{1,2}\s+[A-Z"'(])/.test(line.text.trim());

    if (
      columnChanged ||
      largeVerticalGap ||
      significantFontShift ||
      prevTabular !== currTabular ||
      (prevIsHeading && !currIsHeading) ||
      (!prevIsHeading && currIsHeading) ||
      strongIndentStart ||
      bulletStart ||
      currIsFootnoteStart
    ) {
      paragraphLines.push([line]);
    } else {
      currentPara.push(line);
    }
  }

  const paragraphs: ParagraphItem[] = [];
  const allSentences: SentenceItem[] = [];
  let pageRawCursor = 0;

  for (const pLines of paragraphLines) {
    let paraText = '';
    const paraChars: PositionedChar[] = [];
    const lineCharSpans: Array<{ start: number; end: number; line: TextLine }> = [];
    let fontWeighted = 0;
    let totalChars = 0;

    for (let li = 0; li < pLines.length; li++) {
      const line = pLines[li];
      fontWeighted += line.fontSize * line.text.length;
      totalChars += line.text.length;

      if (li > 0 && paraText.length > 0) {
        // De-hyphenate wrapped words like "compre-" + "hension" or soft-hyphen wraps -> "comprehension"
        const endsWithSoftHyphen = /[A-Za-z]\u00AD$/.test(paraText);
        const endsWithHardHyphen = /[A-Za-z]-$/.test(paraText);
        const nextStartsLower = /^[a-z]/.test(line.text);
        const nextStartsAlpha = /^[A-Za-z]/.test(line.text);
        if ((endsWithSoftHyphen && nextStartsAlpha) || (endsWithHardHyphen && nextStartsLower)) {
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

      const lineStart = paraText.length;
      for (let ci = 0; ci < line.chars.length; ci++) {
        const entry = line.chars[ci];
        if (entry.char === '\u00AD' && ci < line.chars.length - 1) continue;
        if (entry.char === ' ' && paraText.endsWith(' ')) continue;
        paraText += entry.char;
        paraChars.push(entry);
      }
      lineCharSpans.push({ start: lineStart, end: paraText.length, line });
    }

    // Strip any trailing leftover soft hyphen
    if (paraText.endsWith('\u00AD')) {
      paraText = paraText.slice(0, -1);
      paraChars.pop();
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
    const colIndex = pLines[0]?.column ?? 0;

    // Table detection: consecutive multi-cell coordinate rows
    const multiCellRows = pLines.filter((l) => l.cells && l.cells.length >= 2);
    const isTabularBlock =
      (pLines.length >= 2 && multiCellRows.length / pLines.length >= 0.7) ||
      pLines.every((l) => /\t/.test(l.text) || (l.text.match(/\|/g)?.length ?? 0) >= 2);

    const headingInfo = isTabularBlock
      ? { isHeading: false }
      : classifyHeading(trimmed, avgFontSize, medianFontSize, pLines.length);
    const isHeading = headingInfo.isHeading;

    const minParaYFrac = pageHeight > 0 ? Math.min(...pLines.map((l) => l.yTop / pageHeight)) : 0;
    const isFootnote =
      !isHeading &&
      !isTabularBlock &&
      minParaYFrac >= 0.65 &&
      ((avgFontSize <= medianFontSize * 0.90 && trimmed.length >= 8) ||
        (/^(?:\[\d{1,3}\]|\^\d{1,3}|[*†‡§]\s+|(?:Note|Footnote)\s*\d*:|\d{1,2}\s+[A-Z"'(])/.test(
          trimmed
        ) &&
          avgFontSize <= medianFontSize * 0.96));

    const isList =
      !isHeading &&
      !isTabularBlock &&
      !isFootnote &&
      /^([•▪◦●■◆▶➤*-]|\(\d+\)|\d+[.)])\s+/.test(trimmed);
    const isCode =
      !isHeading &&
      !isTabularBlock &&
      !isFootnote &&
      /(?:\b(?:def|class|function|const|let|var|import|return)\b|===|!==|=>|\{[^}]+\})/.test(
        trimmed
      );

    let tableHeaders: string[] | undefined;
    if (isTabularBlock && multiCellRows.length >= 2 && multiCellRows[0].cells) {
      const hdrCells = multiCellRows[0].cells;
      const numericCells = hdrCells.filter((c) => /^[-+]?\d+(?:[.,]\d+)?%?$/.test(c.trim())).length;
      if (hdrCells.length >= 2 && numericCells === 0) {
        tableHeaders = hdrCells;
      }
    }

    const contentKind: ParagraphContentKind = isHeading
      ? 'heading'
      : isTabularBlock
        ? 'table'
        : isFootnote
          ? 'footnote'
          : isList
            ? 'list'
            : isCode
              ? 'code'
              : 'body';

    // Tabular blocks emit one SentenceItem per row so header:value speaking & highlighting match exact rows
    const sentenceRanges = isTabularBlock
      ? lineCharSpans
          .map((ls) => ({
            start: Math.max(0, ls.start - leadingTrim),
            end: Math.min(trimmed.length, ls.end - leadingTrim),
            cells: ls.line.cells,
          }))
          .filter((r) => r.end > r.start)
      : splitSentenceRanges(trimmed).map((r) => ({ ...r, cells: undefined as string[] | undefined }));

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
      const sourceSpans = buildSourceSpansFromChars(sentenceChars);
      const positionMap = buildPositionMapFromChars(sentenceText, sentenceChars);
      const isDataTableRow =
        isTabularBlock && Boolean(tableHeaders) && si > 0 && Boolean(range.cells?.length);

      const sentenceItem: SentenceItem = {
        id: `${paragraphId}-s-${paraSentences.length}`,
        pageNumber,
        paragraphId,
        paragraphIndex: paraIndex,
        sentenceIndex: paraSentences.length,
        text: sentenceText,
        rects: sentenceRects,
        words,
        pageCharStart: pageRawCursor + sStart,
        pageCharEnd: pageRawCursor + sEnd,
        contentKind,
        columnIndex: colIndex,
        ...(isFootnote ? { isFootnote: true } : {}),
        ...(isTabularBlock ? { isTableRow: true } : {}),
        ...(isDataTableRow && tableHeaders ? { tableHeaders } : {}),
        ...(isDataTableRow && range.cells ? { tableCells: range.cells } : {}),
        ...(positionMap.length > 0 ? { positionMap } : {}),
        ...(sourceSpans.length > 0 ? { sourceSpans } : {}),
      };
      paraSentences.push(sentenceItem);
      allSentences.push(sentenceItem);
    }

    if (paraSentences.length === 0) continue;

    pageRawCursor += trimmed.length + 2; // matches paragraphs.map(p => p.text).join('\n\n')

    paragraphs.push({
      id: paragraphId,
      pageNumber,
      paragraphIndex: paraIndex,
      text: trimmed,
      isHeading,
      fontSize: avgFontSize,
      rects: mergeRectsByLine(cleanChars.map((c) => c.rect)),
      sentences: paraSentences,
      contentKind,
      columnIndex: colIndex,
      ...(headingInfo.headingLevel ? { headingLevel: headingInfo.headingLevel } : {}),
      ...(isFootnote ? { isFootnote: true } : {}),
      ...(isTabularBlock ? { isTable: true } : {}),
      ...(tableHeaders ? { tableHeaders } : {}),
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

function isStandalonePageNumberText(text: string): boolean {
  const clean = text.trim();
  if (!clean || clean.length > 36) return false;
  return (
    /^(?:page\s+)?\d{1,4}(?:\s*(?:of|\/)\s*\d{1,4})?$/i.test(clean) ||
    /^[-–—|[\]()]\s*\d{1,4}\s*[-–—|[\]()]$/.test(clean) ||
    /^(?:\d{1,4}\s*\|\s*[^|]{1,30}|[^|]{1,30}\s*\|\s*\d{1,4})$/.test(clean) ||
    /^p\.?\s*\d{1,4}$/i.test(clean) ||
    /^[ivxlcdm]{1,6}$/i.test(clean)
  );
}

/**
 * Identify running headers, footers, and standalone margin page numbers across extracted pages.
 * Marks matching paragraphs and sentences with `isHeaderFooter: true` and explicit `skipReason`
 * while preserving the unaltered original extracted text.
 */
export function markHeadersAndFooters(pages: PageTextModel[]): void {
  if (pages.length === 0) return;

  const topMarginCounts = new Map<string, number>();
  const bottomMarginCounts = new Map<string, number>();

  const normalizeMarginKey = (text: string): string =>
    text
      .trim()
      .toLowerCase()
      .replace(/\d+/g, '#')
      .replace(/\s+/g, ' ');

  for (const page of pages) {
    if (page.paragraphs.length <= 1) continue;
    const seenTopOnPage = new Set<string>();
    const seenBottomOnPage = new Set<string>();

    for (const para of page.paragraphs) {
      if (para.isOcr || para.isFootnote || para.text.length > 110 || para.rects.length === 0) continue;
      const minY = Math.min(...para.rects.map((r) => r.y));
      const maxY = Math.max(...para.rects.map((r) => r.y + r.h));

      if (maxY <= 0.12) {
        const key = normalizeMarginKey(para.text);
        if (key && !seenTopOnPage.has(key)) {
          seenTopOnPage.add(key);
          topMarginCounts.set(key, (topMarginCounts.get(key) ?? 0) + 1);
        }
      } else if (minY >= 0.88) {
        const key = normalizeMarginKey(para.text);
        if (key && !seenBottomOnPage.has(key)) {
          seenBottomOnPage.add(key);
          bottomMarginCounts.set(key, (bottomMarginCounts.get(key) ?? 0) + 1);
        }
      }
    }
  }

  for (const page of pages) {
    // Never mark every paragraph on a page as header/footer
    const nonMarginExists = page.paragraphs.some((para) => {
      if (para.rects.length === 0) return true;
      const minY = Math.min(...para.rects.map((r) => r.y));
      const maxY = Math.max(...para.rects.map((r) => r.y + r.h));
      return maxY > 0.12 && minY < 0.88;
    });
    if (!nonMarginExists || page.paragraphs.length <= 1) continue;

    for (const para of page.paragraphs) {
      if (para.isOcr || para.isFootnote || para.text.length > 110 || para.rects.length === 0) continue;
      const minY = Math.min(...para.rects.map((r) => r.y));
      const maxY = Math.max(...para.rects.map((r) => r.y + r.h));
      const inTopMargin = maxY <= 0.12;
      const inBottomMargin = minY >= 0.88;
      if (!inTopMargin && !inBottomMargin) continue;

      const key = normalizeMarginKey(para.text);
      const repeatedHeader =
        pages.length >= 2 && inTopMargin && (topMarginCounts.get(key) ?? 0) >= 2;
      const repeatedFooter =
        pages.length >= 2 && inBottomMargin && (bottomMarginCounts.get(key) ?? 0) >= 2;
      const pageNum = isStandalonePageNumberText(para.text);

      if (pageNum || repeatedHeader || repeatedFooter) {
        const reason: SkipReason = pageNum
          ? 'page_number'
          : inTopMargin
            ? 'running_header'
            : 'running_footer';
        para.isHeaderFooter = true;
        para.isHeading = false;
        para.contentKind = 'header_footer';
        para.skipReason = reason;
        for (const s of para.sentences) {
          s.isHeaderFooter = true;
          s.contentKind = 'header_footer';
          s.skipReason = reason;
        }
      }
    }
  }
}

/**
 * Detect chapter/section headings across extracted pages when PDF outline is absent or sparse.
 */
export function detectChaptersFromPages(pages: PageTextModel[]): ChapterItem[] {
  const chapters: ChapterItem[] = [];
  for (const page of pages) {
    for (const para of page.paragraphs) {
      if (
        para.isHeading &&
        !para.isHeaderFooter &&
        !para.isFootnote &&
        para.text.length >= 3 &&
        para.text.length <= 130
      ) {
        chapters.push({
          id: `ch-${page.pageNumber}-${para.paragraphIndex}`,
          title: para.text,
          pageNumber: page.pageNumber,
          level: Math.max(0, (para.headingLevel ?? (para.paragraphIndex === 0 ? 1 : 2)) - 1),
          paragraphId: para.id,
        });
      }
    }
  }
  return chapters;
}
