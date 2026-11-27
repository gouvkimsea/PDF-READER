export interface SourceRange {
  start: number;
  end: number;
}

export interface NormalizedSpanResult {
  text: string;
  /** For each character in `text`, the [start, end) range in the original raw span string */
  sourceRanges: SourceRange[];
}

export interface SpeechTextMap {
  originalText: string;
  spokenText: string;
  /** For each character in `spokenText`, the [start, end) range in `originalText` */
  charToOriginal: SourceRange[];
}

const LIGATURE_MAP: Record<string, string> = {
  '\uFB00': 'ff',
  '\uFB01': 'fi',
  '\uFB02': 'fl',
  '\uFB03': 'ffi',
  '\uFB04': 'ffl',
  '\uFB05': 'ft',
  '\uFB06': 'st',
  '\u0132': 'IJ',
  '\u0133': 'ij',
};

const ZERO_WIDTH_CHARS = new Set([
  '\u200B',
  '\u200C',
  '\u200D',
  '\u2060',
  '\uFEFF',
]);

const UNICODE_SPACES = /[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000\t\r\n]/;

function normalizePdfChar(ch: string): string {
  if (ch in LIGATURE_MAP) return LIGATURE_MAP[ch];
  if (ZERO_WIDTH_CHARS.has(ch)) return '';
  if (UNICODE_SPACES.test(ch)) return ' ';

  // Normalize fullwidth ASCII (U+FF01..U+FF5E) to standard ASCII
  const code = ch.charCodeAt(0);
  if (code >= 0xff01 && code <= 0xff5e) {
    return String.fromCharCode(code - 0xfee0);
  }

  switch (ch) {
    case '\u2018':
    case '\u2019':
    case '\u201B':
    case '\u02BC':
    case '\u2032':
    case '\u2039':
    case '\u203A':
      return "'";
    case '\u201C':
    case '\u201D':
    case '\u201E':
    case '\u201F':
    case '\u00AB':
    case '\u00BB':
    case '\u2033':
      return '"';
    case '\u2010':
    case '\u2011':
    case '\u2012':
    case '\u2212':
      return '-';
    case '\u2026':
      return '...';
    default:
      return ch;
  }
}

/**
 * Normalize a raw PDF.js text span (ligatures, Unicode spaces, curly quotes, apostrophes,
 * zero-width characters, consecutive spaces) while preserving an exact character-level
 * mapping back to the raw PDF string indices.
 */
export function normalizePdfSpanText(raw: string): NormalizedSpanResult {
  if (!raw) return { text: '', sourceRanges: [] };

  let text = '';
  const sourceRanges: SourceRange[] = [];

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    // Preserve soft hyphen (\u00AD) only if at the end of the span (line-break cue)
    if (ch === '\u00AD') {
      const restHasNonSpace = raw.slice(i + 1).trim().length > 0;
      if (!restHasNonSpace) {
        text += '\u00AD';
        sourceRanges.push({ start: i, end: i + 1 });
      }
      continue;
    }

    const mapped = normalizePdfChar(ch);
    if (!mapped) continue;

    for (let k = 0; k < mapped.length; k++) {
      const outCh = mapped[k];
      if (outCh === ' ' && text.endsWith(' ')) {
        continue;
      }
      text += outCh;
      sourceRanges.push({ start: i, end: i + 1 });
    }
  }

  return { text, sourceRanges };
}

interface MappedSegment {
  text: string;
  origStart: number;
  origEnd: number;
}

class MappedTextBuilder {
  private segments: MappedSegment[];

  constructor(initialText: string) {
    this.segments = [];
    for (let i = 0; i < initialText.length; i++) {
      this.segments.push({ text: initialText[i], origStart: i, origEnd: i + 1 });
    }
  }

  getText(): string {
    return this.segments.map((s) => s.text).join('');
  }

  replaceAll(
    pattern: RegExp,
    replacer: (match: RegExpExecArray, origStart: number, origEnd: number) => string
  ): void {
    const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
    const regex = new RegExp(pattern.source, flags);
    const full = this.getText();
    if (!full) return;

    const next: MappedSegment[] = [];
    let cursor = 0;
    let m: RegExpExecArray | null;

    while ((m = regex.exec(full)) !== null) {
      const matchStart = m.index;
      const matchEnd = matchStart + m[0].length;
      if (matchEnd === matchStart) {
        regex.lastIndex++;
        continue;
      }

      if (matchStart > cursor) {
        next.push(...this.segments.slice(cursor, matchStart));
      }

      const slice = this.segments.slice(matchStart, matchEnd);
      const origStart = slice[0]?.origStart ?? 0;
      const origEnd = slice[slice.length - 1]?.origEnd ?? origStart;
      const replacement = replacer(m, origStart, origEnd);

      if (replacement.length === slice.length) {
        for (let i = 0; i < replacement.length; i++) {
          next.push({
            text: replacement[i],
            origStart: slice[i].origStart,
            origEnd: slice[i].origEnd,
          });
        }
      } else {
        for (let i = 0; i < replacement.length; i++) {
          next.push({ text: replacement[i], origStart, origEnd });
        }
      }

      cursor = matchEnd;
    }

    if (cursor < this.segments.length) {
      next.push(...this.segments.slice(cursor));
    }
    this.segments = next;
  }

  trim(): void {
    let start = 0;
    let end = this.segments.length;
    while (start < end && /\s/.test(this.segments[start].text)) start++;
    while (end > start && /\s/.test(this.segments[end - 1].text)) end--;
    if (start > 0 || end < this.segments.length) {
      this.segments = this.segments.slice(start, end);
    }
  }

  collapseSpaces(): void {
    const next: MappedSegment[] = [];
    for (const seg of this.segments) {
      const isSpace = /\s/.test(seg.text);
      if (isSpace) {
        if (next.length > 0 && next[next.length - 1].text !== ' ') {
          next.push({ text: ' ', origStart: seg.origStart, origEnd: seg.origEnd });
        }
      } else {
        next.push(seg);
      }
    }
    this.segments = next;
  }

  build(originalText: string): SpeechTextMap {
    this.trim();
    const spokenText = this.getText();
    const charToOriginal = this.segments.map((s) => ({
      start: s.origStart,
      end: s.origEnd,
    }));
    return { originalText, spokenText, charToOriginal };
  }
}

/**
 * Transform sentence text into natural spoken text while maintaining an exact
 * character-level source map back to `rawText`.
 */
export function buildNaturalSpeechMap(rawText: string): SpeechTextMap {
  if (!rawText || !rawText.trim()) {
    return { originalText: rawText, spokenText: '', charToOriginal: [] };
  }

  const builder = new MappedTextBuilder(rawText);
  builder.trim();

  // Strip leading decorative bullet prefix so TTS does not pronounce "bullet"
  builder.replaceAll(/^[•▪◦●■◆▶➤-]\s+/, () => '');

  // Replace PDF metadata pipes, double hyphens, em-dashes, and en-dashes cleanly
  builder.replaceAll(/\s*\|\s*/, () => ', ');
  builder.replaceAll(/\s+--\s+/, () => ', ');
  builder.replaceAll(/\s*—\s*/, () => ', ');
  builder.replaceAll(/\s*–\s*/, () => ' to ');

  // Replace ampersand between words with "and" without overwriting adjacent word characters
  builder.replaceAll(
    /(?<=[A-Za-z0-9])\s*&\s*(?=[A-Za-z0-9])/,
    () => ' and '
  );

  // Convert long ALL-CAPS headings to sentence case (preserving short acronyms)
  const currentText = builder.getText();
  const letters = currentText.replace(/[^A-Za-z]/g, '');
  if (letters.length >= 12 && letters === letters.toUpperCase() && /\s/.test(currentText)) {
    let wordIdx = 0;
    builder.replaceAll(/\S+/, (m) => {
      const word = m[0];
      const idx = wordIdx++;
      const bare = word.replace(/[^A-Za-z]/g, '');
      if (
        bare.length >= 2 &&
        bare.length <= 4 &&
        /^(PDF|OCR|AI|API|TTS|USA|UK|HTML|CSS|SQL|HTTP|URL)$/i.test(bare)
      ) {
        return word;
      }
      const lower = word.toLowerCase();
      return idx === 0 ? lower.charAt(0).toUpperCase() + lower.slice(1) : lower;
    });
  }

  builder.collapseSpaces();
  builder.replaceAll(/\s+(?=[,.;:!?])/, () => '');

  return builder.build(rawText);
}

/**
 * Map a character range [spokenStart, spokenStart + spokenLength) inside `map.spokenText`
 * back to the exact character range [start, end) in `map.originalText`.
 */
export function mapSpokenRangeToOriginal(
  map: SpeechTextMap,
  spokenStart: number,
  spokenLength?: number
): SourceRange {
  const len = map.charToOriginal.length;
  if (len === 0) return { start: 0, end: 0 };

  const clampedStart = Math.max(0, Math.min(spokenStart, len - 1));
  const rawEnd =
    typeof spokenLength === 'number' && spokenLength > 0
      ? Math.min(len, clampedStart + spokenLength)
      : clampedStart + 1;

  const first = map.charToOriginal[clampedStart];
  const last = map.charToOriginal[Math.max(clampedStart, rawEnd - 1)];
  const start = first.start;
  const end = Math.max(start, last.end);
  return { start, end };
}
