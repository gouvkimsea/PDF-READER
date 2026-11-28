import {
  mapSpokenRangeToOriginal,
  MappedTextBuilder,
  type SourceRange,
  type SpeechTextMap,
} from '../textNormalization';

export type UrlSpokenMode = 'summary' | 'full';
export type CodeSpokenMode = 'natural' | 'literal';
export type TableSpokenMode = 'structured' | 'compact';
export type DetectedContentKind = 'prose' | 'heading' | 'list' | 'table' | 'code';

export interface SpeechPreprocessorConfig {
  enabled: boolean;
  urlsAndEmails: boolean;
  tables: boolean;
  programmingCode: boolean;
  headingsAndSubheadings: boolean;
  bulletPoints: boolean;
  datesAndTimes: boolean;
  numbersAndCurrency: boolean;
  mathExpressions: boolean;
  technicalTerminology: boolean;
  abbreviations: boolean;
  urlMode: UrlSpokenMode;
  codeMode: CodeSpokenMode;
  tableMode: TableSpokenMode;
}

export const DEFAULT_SPEECH_PREPROCESSOR_CONFIG: SpeechPreprocessorConfig = {
  enabled: true,
  urlsAndEmails: true,
  tables: true,
  programmingCode: true,
  headingsAndSubheadings: true,
  bulletPoints: true,
  datesAndTimes: true,
  numbersAndCurrency: true,
  mathExpressions: true,
  technicalTerminology: true,
  abbreviations: true,
  urlMode: 'summary',
  codeMode: 'natural',
  tableMode: 'structured',
};

export interface PreprocessContext {
  isHeading?: boolean;
  isListItem?: boolean;
  isTableRow?: boolean;
  isCodeBlock?: boolean;
  tableHeaders?: string[];
  tableCells?: string[];
}

export interface PreprocessedSpeechResult extends SpeechTextMap {
  /** Exact untouched source string preserved for PDF highlight coordinate mapping. */
  originalText: string;
  /** Context-aware normalized text passed to Piper TTS. */
  spokenText: string;
  /** Mapping from every character in spokenText back to [start, end) in originalText. */
  charToOriginal: SourceRange[];
  /** Ordered names of normalization modules that modified the text. */
  appliedRules: string[];
  /** Structural classification detected for context-aware handling. */
  detectedKind: DetectedContentKind;
}

const MONTH_NAMES = [
  '',
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

const MONTH_ABBREVS: Record<string, string> = {
  jan: 'January',
  feb: 'February',
  mar: 'March',
  apr: 'April',
  aug: 'August',
  sep: 'September',
  sept: 'September',
  oct: 'October',
  nov: 'November',
  dec: 'December',
};

const KNOWN_ACRONYMS =
  /^(PDF|OCR|AI|API|TTS|CPU|GPU|RAM|SSD|USB|URL|HTTP|HTTPS|HTML|CSS|SQL|JSON|YAML|REST|ONNX|WAV|PCM|UI|CLI|USA|UK)$/i;

const FRACTIONS: Record<string, string> = {
  '1/2': 'one half',
  '1/3': 'one third',
  '2/3': 'two thirds',
  '1/4': 'one quarter',
  '3/4': 'three quarters',
};

function looksLikeTableRow(text: string): boolean {
  const s = text.trim();
  if (s.includes('\t')) {
    return s.split('\t').filter((c) => c.trim().length > 0).length >= 2;
  }
  const pipeCount = (s.match(/\|/g) ?? []).length;
  return pipeCount >= 2 || (s.startsWith('|') && s.endsWith('|') && pipeCount >= 2);
}

function looksLikeCode(text: string): boolean {
  if (
    /(?:`[^`]+`|\b(?:def|class|const|let|var|import|from|return|async|await|function)\b|===|!==|=>|::|--[a-z][a-z0-9-]*)/.test(
      text
    )
  ) {
    return true;
  }
  if (/\b[a-z]{2,}_[a-z0-9_]{2,}\b|\b[a-z]{2,}[A-Z][A-Za-z0-9]{2,}\b/.test(text)) {
    return true;
  }
  const fnCall = /\b([A-Za-z_][A-Za-z0-9_]{1,})\([^)]*\)/.exec(text);
  if (
    fnCall &&
    !/^(?:Eq|Fig|Sec|Ref|log|exp|sin|cos|tan|min|max|avg|sum|lim)$/i.test(fnCall[1])
  ) {
    return true;
  }
  return false;
}

function looksLikeBullet(text: string): boolean {
  return /^(?:[•▪◦●■◆▶➤*-]\s+|\(\d+\)\s+|\([a-zA-Z]\)\s+)/.test(text.trim());
}

function looksLikeHeading(text: string): boolean {
  const s = text.trim();
  if (/^#{1,6}\s+/.test(s)) return true;
  if (/^\d+(?:\.\d+)+\s+[A-Z]/.test(s) && s.length <= 100) return true;
  const letters = s.replace(/[^A-Za-z]/g, '');
  return letters.length >= 8 && letters === letters.toUpperCase() && /\s/.test(s) && !/[.!?]$/.test(s);
}

/**
 * Modular, configurable context-aware speech preprocessor.
 * Always preserves originalText & character-level alignment separately from spokenText.
 */
export class SpeechPreprocessor {
  private config: SpeechPreprocessorConfig;

  constructor(config?: Partial<SpeechPreprocessorConfig>) {
    this.config = { ...DEFAULT_SPEECH_PREPROCESSOR_CONFIG, ...config };
  }

  getConfig(): SpeechPreprocessorConfig {
    return { ...this.config };
  }

  updateConfig(partial: Partial<SpeechPreprocessorConfig>): void {
    this.config = { ...this.config, ...partial };
  }

  process(
    rawText: string,
    context?: PreprocessContext,
    configOverride?: Partial<SpeechPreprocessorConfig>
  ): PreprocessedSpeechResult {
    const cfg = configOverride ? { ...this.config, ...configOverride } : this.config;
    if (!rawText || !rawText.trim()) {
      return {
        originalText: rawText,
        spokenText: '',
        charToOriginal: [],
        appliedRules: [],
        detectedKind: 'prose',
      };
    }

    const builder = new MappedTextBuilder(rawText);
    builder.trim();

    if (!cfg.enabled) {
      builder.collapseSpaces();
      const built = builder.build(rawText);
      return {
        ...built,
        appliedRules: [],
        detectedKind: 'prose',
      };
    }

    const appliedRules: string[] = [];
    let detectedKind: DetectedContentKind = 'prose';

    const trackStep = (ruleName: string, fn: () => void) => {
      const prev = builder.getText();
      fn();
      if (builder.getText() !== prev) {
        appliedRules.push(ruleName);
      }
    };

    // 1. URLs and email addresses first (protects query ?, =, slashes, domain dots)
    if (cfg.urlsAndEmails) {
      trackStep('urlsAndEmails', () => {
        builder.replaceAll(/\b(https?:\/\/[^\s<>()"']+)/i, (m) => {
          const rawUrl = m[1];
          const trimmedUrl = rawUrl.replace(/[.,);\]]+$/, '');
          const trail = rawUrl.slice(trimmedUrl.length);
          const sepIdx = trimmedUrl.indexOf('://');
          const scheme = sepIdx >= 0 ? trimmedUrl.slice(0, sepIdx) : 'https';
          const rest = sepIdx >= 0 ? trimmedUrl.slice(sepIdx + 3) : trimmedUrl;
          const cleanRest = rest.split('?')[0].split('#')[0];
          const parts = cleanRest.split('/').filter(Boolean);
          const host = (parts[0] ?? '').replace(/\./g, ' dot ').replace(/-/g, ' dash ');
          if (cfg.urlMode === 'full' && parts.length > 1) {
            const pathPart = parts.slice(1).join(' slash ').replace(/\./g, ' dot ');
            return `${scheme} ${host} slash ${pathPart}${trail}`;
          }
          if (parts.length > 1) {
            const pathPreview = parts.slice(1, 3).join(' ').replace(/[-_]/g, ' ');
            return `${scheme} ${host}, path ${pathPreview}${trail}`;
          }
          return `${scheme} ${host}${trail}`;
        });

        builder.replaceAll(/\b([A-Za-z0-9._%+-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/, (m) => {
          const user = m[1].replace(/\./g, ' dot ').replace(/_/g, ' underscore ');
          const domain = m[2].replace(/\./g, ' dot ');
          return `${user} at ${domain}`;
        });
      });
    }

    // 2. Context detection: Tables -> Code -> Bullets -> Headings
    const curAfterUrl = builder.getText();
    if (cfg.tables && (context?.isTableRow || looksLikeTableRow(curAfterUrl))) {
      detectedKind = 'table';
      trackStep('tables', () => {
        if (/^[\s|:\-+]+$/.test(curAfterUrl.trim())) {
          builder.replaceAll(/^[\s\S]+$/, () => '');
          return;
        }
        if (context?.tableHeaders && context.tableHeaders.length > 0 && cfg.tableMode === 'structured') {
          const sep = curAfterUrl.includes('\t') ? '\t' : '|';
          const cells =
            context.tableCells && context.tableCells.length === context.tableHeaders.length
              ? context.tableCells
              : curAfterUrl
                .trim()
                .replace(/^\|+|\|+$/g, '')
                .split(sep)
                .map((c) => c.trim())
                .filter(Boolean);
          if (cells.length === context.tableHeaders.length) {
            const structured = context.tableHeaders
              .map((h, i) => `${h}: ${cells[i]}`)
              .join('; ');
            builder.replaceAll(/^[\s\S]+$/, () =>
              /[.!?]$/.test(structured) ? structured : `${structured}.`
            );
            return;
          }
        }
        builder.replaceAll(/^\s*\|\s*/, () => '');
        builder.replaceAll(/\s*\|\s*$/, () => '.');
        builder.replaceAll(/\s*(?:\||\t)+\s*/, () => ', ');
      });
    } else if (cfg.programmingCode && (context?.isCodeBlock || looksLikeCode(curAfterUrl))) {
      detectedKind = 'code';
      trackStep('programmingCode', () => {
        builder.replaceAll(/```|`/, () => '');
        if (cfg.codeMode === 'natural') {
          builder.replaceAll(/===/, () => ' strictly equals ');
          builder.replaceAll(/!==/, () => ' strictly not equal to ');
          builder.replaceAll(/==/, () => ' equals ');
          builder.replaceAll(/!=/, () => ' not equal to ');
          builder.replaceAll(/=>/, () => ' arrow ');
          builder.replaceAll(/::/, () => ' scope ');
          builder.replaceAll(/&&/, () => ' and ');
          builder.replaceAll(/\|\|/, () => ' or ');
          builder.replaceAll(/--([A-Za-z][A-Za-z0-9-]*)/, (m) => `dash dash ${m[1].replace(/-/g, ' ')}`);
          builder.replaceAll(/\(\s*\)/, () => '');
          builder.replaceAll(/([A-Za-z0-9_]+)\(([^()]+)\)/, (m) => `${m[1]} of ${m[2]}`);
          builder.replaceAll(/[{}]/, () => ' ');
          builder.replaceAll(/;/, () => '. ');
          builder.replaceAll(/\b([a-z]+(?:_[a-z0-9]+)+)\b/, (m) => m[1].replace(/_/g, ' '));
          builder.replaceAll(/\b([a-z]+[A-Z][A-Za-z0-9]*)\b/, (m) =>
            m[1].replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase()
          );
          builder.replaceAll(/\bdef\s+/, () => 'function ');
        }
      });
    } else if (cfg.bulletPoints && (context?.isListItem || looksLikeBullet(curAfterUrl))) {
      detectedKind = 'list';
      trackStep('bulletPoints', () => {
        builder.replaceAll(/^[•▪◦●■◆▶➤*-]\s+/, () => '');
        builder.replaceAll(/^\((\d+|[a-zA-Z])\)\s+/, (m) => `${m[1]}: `);
      });
    } else if (cfg.headingsAndSubheadings && (context?.isHeading || looksLikeHeading(curAfterUrl))) {
      detectedKind = 'heading';
      trackStep('headingsAndSubheadings', () => {
        builder.replaceAll(/^#{1,6}\s+/, () => '');
        const preLetters = builder.getText().replace(/[^A-Za-z]/g, '');
        if (preLetters.length >= 8 && preLetters === preLetters.toUpperCase()) {
          let wIdx = 0;
          builder.replaceAll(/\S+/, (m) => {
            const w = m[0];
            const idx = wIdx++;
            const bare = w.replace(/[^A-Za-z]/g, '');
            if (KNOWN_ACRONYMS.test(bare)) return w.toUpperCase();
            const lower = w.toLowerCase();
            return idx === 0 ? lower.charAt(0).toUpperCase() + lower.slice(1) : lower;
          });
        }
        builder.replaceAll(/^(\d+(?:\.\d+)+)\s+/, (m) => `Section ${m[1]}, `);
      });
    }

    // 3. Dates & Times
    if (cfg.datesAndTimes) {
      trackStep('datesAndTimes', () => {
        builder.replaceAll(/\b((?:19|20)\d{2})-(0?[1-9]|1[0-2])-(0?[1-9]|[12]\d|3[01])\b/, (m) => {
          const month = MONTH_NAMES[Number(m[2])];
          return month ? `${month} ${Number(m[3])}, ${m[1]}` : m[0];
        });
        builder.replaceAll(
          /\b(0?[1-9]|[12]\d|3[01])\/(0?[1-9]|[12]\d|3[01])\/((?:19|20)\d{2})\b/,
          (m) => {
            const a = Number(m[1]);
            const b = Number(m[2]);
            if (a >= 1 && a <= 12 && b >= 1 && b <= 31) {
              return `${MONTH_NAMES[a]} ${b}, ${m[3]}`;
            }
            if (a >= 13 && a <= 31 && b >= 1 && b <= 12) {
              return `${MONTH_NAMES[b]} ${a}, ${m[3]}`;
            }
            return m[0];
          }
        );
        builder.replaceAll(
          /\b(Jan|Feb|Mar|Apr|Aug|Sept?|Oct|Nov|Dec)\.?\s+(\d{1,2})(?:,\s*((?:19|20)\d{2}))?\b/i,
          (m) => {
            const month = MONTH_ABBREVS[m[1].toLowerCase()];
            if (!month) return m[0];
            return m[3] ? `${month} ${Number(m[2])}, ${m[3]}` : `${month} ${Number(m[2])}`;
          }
        );
        builder.replaceAll(/\b([01]?\d|2[0-3]):([0-5]\d):([0-5]\d)\b/, (m) => {
          return `${Number(m[1])} hours ${Number(m[2])} minutes and ${Number(m[3])} seconds`;
        });
        builder.replaceAll(/\b(1[0-2]|0?[1-9]):([0-5]\d)\s*(a\.?m\.?|p\.?m\.?)(?!\w)/i, (m) => {
          const min = m[2];
          const minSpoken =
            min === '00' ? '' : min.startsWith('0') ? ` oh ${min[1]}` : ` ${min}`;
          const ap = m[3].toLowerCase().includes('a') ? 'AM' : 'PM';
          return `${Number(m[1])}${minSpoken} ${ap}`;
        });
      });
    }

    // 4. Technical terminology & units
    if (cfg.technicalTerminology) {
      trackStep('technicalTerminology', () => {
        builder.replaceAll(/\bv(\d+\.\d+(?:\.\d+)*)\b/, (m) => `version ${m[1]}`);
        builder.replaceAll(/(\d+(?:\.\d+)?)\s*kHz\b/i, (m) => `${m[1]} kilohertz`);
        builder.replaceAll(/(\d+(?:\.\d+)?)\s*MHz\b/, (m) => `${m[1]} megahertz`);
        builder.replaceAll(/(\d+(?:\.\d+)?)\s*GHz\b/, (m) => `${m[1]} gigahertz`);
        builder.replaceAll(/(\d+(?:\.\d+)?)\s*Hz\b/, (m) => `${m[1]} hertz`);
        builder.replaceAll(/(\d+(?:\.\d+)?)\s*ms\b/, (m) => `${m[1]} milliseconds`);
        builder.replaceAll(/(\d+(?:\.\d+)?)\s*(?:µs|us)\b/, (m) => `${m[1]} microseconds`);
        builder.replaceAll(/(\d+(?:\.\d+)?)\s*GiB\b/, (m) => `${m[1]} gibibytes`);
        builder.replaceAll(/(\d+(?:\.\d+)?)\s*MiB\b/, (m) => `${m[1]} mebibytes`);
        builder.replaceAll(/(\d+(?:\.\d+)?)\s*GB\b/, (m) => `${m[1]} gigabytes`);
        builder.replaceAll(/(\d+(?:\.\d+)?)\s*MB\b/, (m) => `${m[1]} megabytes`);
        builder.replaceAll(/(\d+(?:\.\d+)?)\s*KB\b/, (m) => `${m[1]} kilobytes`);
        builder.replaceAll(
          /(\d+(?:\.\d+)?)\s*°\s*([CFcf])\b/,
          (m) => `${m[1]} degrees ${m[2].toUpperCase() === 'C' ? 'Celsius' : 'Fahrenheit'}`
        );
        builder.replaceAll(/\bONNX\b/, () => 'on ex');
        builder.replaceAll(/\bPyTorch\b/, () => 'pie torch');
        builder.replaceAll(/\bstdin\b/, () => 'standard in');
        builder.replaceAll(/\bstdout\b/, () => 'standard out');
        builder.replaceAll(/\bstderr\b/, () => 'standard error');
        builder.replaceAll(/\blocalhost\b/, () => 'local host');
      });
    }

    // 5. Numbers, Currency, Fractions & Numeric Ranges (before general arithmetic math)
    if (cfg.numbersAndCurrency) {
      trackStep('numbersAndCurrency', () => {
        builder.replaceAll(/([€£$])\s*(\d{1,3}(?:,\d{3})*|\d+)(?:\.(\d{2}))?\b/, (m) => {
          const sym = m[1];
          const wholeRaw = m[2];
          const centsRaw = m[3];
          const wholeNum = Number(wholeRaw.replace(/,/g, ''));
          const units =
            sym === '$'
              ? ['dollar', 'dollars', 'cent', 'cents']
              : sym === '€'
                ? ['euro', 'euros', 'cent', 'cents']
                : ['pound', 'pounds', 'penny', 'pence'];
          let out = `${wholeRaw} ${wholeNum === 1 ? units[0] : units[1]}`;
          if (centsRaw !== undefined) {
            const c = Number(centsRaw);
            if (c > 0) {
              out += ` and ${c} ${c === 1 ? units[2] : units[3]}`;
            }
          }
          return out;
        });
        builder.replaceAll(/\b24\/7\b/, () => 'twenty-four seven');
        builder.replaceAll(/\b(1\/2|1\/3|2\/3|1\/4|3\/4)\b/, (m) => FRACTIONS[m[1]] ?? m[0]);
        builder.replaceAll(/\b(\d+(?:\.\d+)?)(?:–|-(?!\s)|\s+–\s+)(\d+(?:\.\d+)?)\b/, (m) => {
          return `${m[1]} to ${m[2]}`;
        });
        builder.replaceAll(/(?:(?<=^)|(?<=[\s(,=]))-(\d+(?:\.\d+)?)\b/, (m) => `minus ${m[1]}`);
      });
    }

    // 6. Mathematical expressions (context-gated, skipped inside programming code mode)
    if (cfg.mathExpressions && detectedKind !== 'code') {
      trackStep('mathExpressions', () => {
        // Expand Greek letters & big calculus symbols before superscript/subscript rules so α^T -> alpha transpose
        builder.replaceAll(/(?<=[A-Za-z0-9)])[αβγδΔεθΘλΛμπσΣτφΦωΩ∞]/, (m) => {
          const map: Record<string, string> = {
            '\u03b1': ' alpha', '\u03b2': ' beta', '\u03b3': ' gamma', '\u03b4': ' delta', '\u0394': ' delta',
            '\u03b5': ' epsilon', '\u03b8': ' theta', '\u0398': ' theta', '\u03bb': ' lambda', '\u039b': ' lambda',
            '\u03bc': ' mu', '\u03c0': ' pi', '\u03c3': ' sigma', '\u03a3': ' sigma', '\u03c4': ' tau',
            '\u03c6': ' phi', '\u03a6': ' phi', '\u03c9': ' omega', '\u03a9': ' omega', '\u221e': ' infinity',
          };
          return map[m[0]] ?? m[0];
        });
        builder.replaceAll(/[αβγδΔεθΘλΛμπσΣτφΦωΩ∞]/, (m) => {
          const map: Record<string, string> = {
            '\u03b1': 'alpha', '\u03b2': 'beta', '\u03b3': 'gamma', '\u03b4': 'delta', '\u0394': 'delta',
            '\u03b5': 'epsilon', '\u03b8': 'theta', '\u0398': 'theta', '\u03bb': 'lambda', '\u039b': 'lambda',
            '\u03bc': 'mu', '\u03c0': 'pi', '\u03c3': 'sigma', '\u03a3': 'sigma', '\u03c4': 'tau',
            '\u03c6': 'phi', '\u03a6': 'phi', '\u03c9': 'omega', '\u03a9': 'omega', '\u221e': 'infinity',
          };
          return map[m[0]] ?? m[0];
        });
        builder.replaceAll(/\bO\(([^()]{1,40})\)/, (m) => `big O of ${m[1]}`);
        builder.replaceAll(/([A-Za-z0-9)\]])\s*\^\s*\{?-1\}?(?![0-9A-Za-z])/, (m) => `${m[1]} inverse`);
        builder.replaceAll(/([A-Za-z0-9)\]])\s*\^\s*T\b/, (m) => `${m[1]} transpose`);
        builder.replaceAll(/([A-Za-z0-9)\]])\s*\^\s*2\b/, (m) => `${m[1]} squared`);
        builder.replaceAll(/([A-Za-z0-9)\]])\s*\^\s*3\b/, (m) => `${m[1]} cubed`);
        builder.replaceAll(/([A-Za-z0-9)\]])²/, (m) => `${m[1]} squared`);
        builder.replaceAll(/([A-Za-z0-9)\]])³/, (m) => `${m[1]} cubed`);
        builder.replaceAll(
          /([A-Za-z0-9)\]])\s*\^\s*([A-Za-z0-9]+)/,
          (m) => `${m[1]} to the power of ${m[2]}`
        );
        builder.replaceAll(/\b([A-Za-z])_([A-Za-z0-9]{1,3})\b/, (m) => `${m[1]} sub ${m[2]}`);
        builder.replaceAll(/√\s*([A-Za-z0-9]+)/, (m) => `square root of ${m[1]}`);
        builder.replaceAll(/\bsqrt\(\s*([^)]+)\s*\)/, (m) => `square root of ${m[1]}`);
        builder.replaceAll(/\s*×\s*/, () => ' times ');
        builder.replaceAll(/\s*÷\s*/, () => ' divided by ');
        builder.replaceAll(/\s*≈\s*/, () => ' is approximately equal to ');
        builder.replaceAll(/\s*≠\s*/, () => ' is not equal to ');
        builder.replaceAll(/\s*(?:<=|≤)\s*/, () => ' is less than or equal to ');
        builder.replaceAll(/\s*(?:>=|≥)\s*/, () => ' is greater than or equal to ');
        builder.replaceAll(/(?<=[A-Za-z0-9)\]])\s*<\s*(?=[A-Za-z0-9(-])/, () => ' is less than ');
        builder.replaceAll(/(?<=[A-Za-z0-9)\]])\s*>\s*(?=[A-Za-z0-9(-])/, () => ' is greater than ');
        builder.replaceAll(/\s*(?:\+\/-|±)\s*/, () => ' plus or minus ');
        builder.replaceAll(/\s*≡\s*/, () => ' is congruent to ');
        builder.replaceAll(/\s*∝\s*/, () => ' is proportional to ');
        builder.replaceAll(/\s*(?:⇒|⟹)\s*/, () => ' implies ');
        builder.replaceAll(/\s*(?:⇔|⟺)\s*/, () => ' if and only if ');
        builder.replaceAll(/\s*∈\s*/, () => ' in ');
        builder.replaceAll(/\s*∉\s*/, () => ' not in ');
        builder.replaceAll(/\s*[⊂⊆]\s*/, () => ' subset of ');
        builder.replaceAll(/\s*∪\s*/, () => ' union ');
        builder.replaceAll(/\s*∩\s*/, () => ' intersection ');
        builder.replaceAll(/∀\s*/, () => ' for all ');
        builder.replaceAll(/∃\s*/, () => ' there exists ');
        builder.replaceAll(/∑\s*/, () => ' sum ');
        builder.replaceAll(/∏\s*/, () => ' product ');
        builder.replaceAll(/∫\s*/, () => ' integral ');
        builder.replaceAll(/∂\s*/, () => ' partial ');
        builder.replaceAll(/∇\s*/, () => ' nabla ');
        builder.replaceAll(/(?<=[A-Za-z0-9)])\s*\+\s*(?=[A-Za-z0-9(])/, () => ' plus ');
        builder.replaceAll(/(?<=[0-9A-Za-z)])\s*\*\s*(?=[0-9A-Za-z(])/, () => ' times ');
        builder.replaceAll(/(?<=[0-9)])\s*-\s+(?=[0-9(])/, () => ' minus ');
        builder.replaceAll(/(?<=[A-Za-z0-9)])\s*=\s*(?=[A-Za-z0-9(-])/, () => ' equals ');
        builder.replaceAll(/(?<=\d)\s*\/\s*(?=\d)/, () => ' divided by ');
      });
    }

    // 7. Context-aware abbreviations & titles
    if (cfg.abbreviations) {
      trackStep('abbreviations', () => {
        builder.replaceAll(/\bDr\.(?=\s)/i, () => 'Doctor');
        builder.replaceAll(/\bProf\.(?=\s)/i, () => 'Professor');
        builder.replaceAll(/\bMr\.(?=\s)/i, () => 'Mister');
        builder.replaceAll(/\bMrs\.(?=\s)/i, () => 'Misses');
        builder.replaceAll(/\bSt\.(?=\s+[A-Z][a-z])/, () => 'Saint');
        builder.replaceAll(/(?<=[A-Za-z]\s)\bSt\.(?=$|[,;!?\s])/, () => 'Street');
        builder.replaceAll(/\be\.g\.,?\s*/i, () => 'for example, ');
        builder.replaceAll(/\bi\.e\.,?\s*/i, () => 'that is, ');
        builder.replaceAll(/\bw\.r\.t\.?(?=\s)/i, () => 'with respect to');
        builder.replaceAll(/\bi\.i\.d\./i, () => 'independent and identically distributed');
        builder.replaceAll(/\bet\s+al\./i, () => 'et al');
        builder.replaceAll(/\bcf\.(?=\s)/i, () => 'compare');
        builder.replaceAll(/\bresp\./i, () => 'respectively');
        builder.replaceAll(/\bvs\.?(?=\s)/i, () => 'versus');
        builder.replaceAll(/\betc\./i, () => 'etcetera');
        builder.replaceAll(/\bapprox\.?(?=\s)/i, () => 'approximately');
        builder.replaceAll(/\bFigs\.\s*(\d+\s*(?:–|-)\s*\d+|\d+)/i, (m) => `Figures ${m[1]}`);
        builder.replaceAll(/\bFig\.\s*(\d+)/i, (m) => `Figure ${m[1]}`);
        builder.replaceAll(/\bEqs\.\s*\(?(\d+)\)?/i, (m) => `Equations ${m[1]}`);
        builder.replaceAll(/\bEq\.\s*\(?(\d+)\)?/i, (m) => `Equation ${m[1]}`);
        builder.replaceAll(/\bTab\.\s*(\d+)/i, (m) => `Table ${m[1]}`);
        builder.replaceAll(/\bThm\.\s*(\d+)/i, (m) => `Theorem ${m[1]}`);
        builder.replaceAll(/\bDef\.\s*(\d+)/i, (m) => `Definition ${m[1]}`);
        builder.replaceAll(/\bAlg\.\s*(\d+)/i, (m) => `Algorithm ${m[1]}`);
        builder.replaceAll(/\b(?:Sec|Sect)\.\s*(\d+(?:\.\d+)*)/i, (m) => `Section ${m[1]}`);
        builder.replaceAll(/\b(?:Ch|Chap)\.\s*(\d+)/i, (m) => `Chapter ${m[1]}`);
        builder.replaceAll(/\bRef\.\s*\[?(\d+)\]?/i, (m) => `Reference ${m[1]}`);
        builder.replaceAll(/\bNo\.\s*(\d+)/i, (m) => `Number ${m[1]}`);
        builder.replaceAll(/\bVol\.\s*(\d+)/i, (m) => `Volume ${m[1]}`);
        builder.replaceAll(/\bpp\.\s*(\d+)\s*(?:–|-|to)\s*(\d+)/i, (m) => `pages ${m[1]} to ${m[2]}`);
      });
    }

    // 8. Smooth punctuation, pipes, dashes, ellipses, ampersands, and spacing
    builder.replaceAll(/\band\/or\b/i, () => 'and or');
    builder.replaceAll(/(?<=[A-Za-z0-9])\s*&\s*(?=[A-Za-z0-9])/, () => ' and ');
    builder.replaceAll(/\s*(?:->|=>|→)\s*/, () => ' to ');
    builder.replaceAll(/\s*\|\s*/, () => ', ');
    builder.replaceAll(/\s+--\s+/, () => ', ');
    builder.replaceAll(/\s*—\s*/, () => ', ');
    builder.replaceAll(/\s*–\s*/, () => ' to ');
    builder.replaceAll(/(?<=\w)\s*\.{3}\s*(?=\w)/, () => ', ');
    builder.replaceAll(/(?:\?!|!\?)+/, () => '?');
    builder.replaceAll(/\s*,\s*,+/, () => ',');
    builder.collapseSpaces();
    builder.replaceAll(/\s+(?=[,.;:!?])/, () => '');

    const built = builder.build(rawText);
    return {
      ...built,
      appliedRules,
      detectedKind,
    };
  }

  mapBackToOriginal(result: PreprocessedSpeechResult, spokenStart: number, spokenLen?: number): SourceRange {
    return mapSpokenRangeToOriginal(result, spokenStart, spokenLen);
  }
}
