import type { BrowserVoiceOption, NarrationStyleId, VoiceGender } from '../types';

export interface NarrationStylePreset {
  id: NarrationStyleId;
  label: string;
  description: string;
  stylePrompt: string;
}

export const NARRATION_STYLES: NarrationStylePreset[] = [
  {
    id: 'audiobook',
    label: 'Audiobook',
    description: 'Warm, expressive studio pacing with natural phrasing',
    stylePrompt:
      'Warm, expressive human audiobook narrator with natural conversational cadence, gentle pitch contour, subtle breath pauses at punctuation, and zero robotic flatness',
  },
  {
    id: 'conversational',
    label: 'Conversational',
    description: 'Friendly, relaxed tone like a thoughtful colleague',
    stylePrompt:
      'Friendly, relaxed, natural human voice speaking warmly as if explaining an interesting article to a close colleague, with lively authentic inflection',
  },
  {
    id: 'documentary',
    label: 'Documentary',
    description: 'Calm, resonant, measured storytelling',
    stylePrompt:
      'Calm, resonant, poised documentary narrator with unhurried delivery, thoughtful emphasis on key ideas, and smooth human phrasing',
  },
  {
    id: 'academic',
    label: 'Crisp Study',
    description: 'Clear articulation for dense technical reading',
    stylePrompt:
      'Articulate, clear, engaging university lecturer reading with crisp enunciation, helpful emphasis on technical terms, and natural human rhythm',
  },
];

export function getNarrationStylePrompt(styleId: NarrationStyleId): string {
  return (
    NARRATION_STYLES.find((s) => s.id === styleId)?.stylePrompt ??
    NARRATION_STYLES[0].stylePrompt
  );
}

const FEMALE_VOICE_HINTS = [
  'female',
  'woman',
  'samantha',
  'victoria',
  'karen',
  'moira',
  'tessa',
  'fiona',
  'veena',
  'allison',
  'ava',
  'susan',
  'zira',
  'aria',
  'jenny',
  'michelle',
  'ana',
  'sonia',
  'libby',
  'clara',
  'natasha',
  'amelie',
  'marie',
  'audrey',
  'helena',
  'monica',
  'paulina',
  'alice',
  'federica',
  'kyoko',
  'mei-jia',
  'sin-ji',
  'ting-ting',
  'yuna',
  'anna',
  'katja',
  'hedda',
  'hazel',
  'sara',
  'ellen',
  'nora',
  'kathy',
  'vicki',
  'shelley',
  'sandy',
  'flo',
  'emma',
  'olivia',
  'kore',
  'zephyr',
];

const MALE_VOICE_HINTS = [
  'male',
  'man',
  'alex',
  'daniel',
  'fred',
  'thomas',
  'oliver',
  'arthur',
  'aaron',
  'david',
  'mark',
  'guy',
  'christopher',
  'eric',
  'ryan',
  'steffan',
  'george',
  'james',
  'richard',
  'william',
  'jorge',
  'juan',
  'diego',
  'luca',
  'stefan',
  'markus',
  'martin',
  'nicolas',
  'otoya',
  'rishi',
  'gordon',
  'ralph',
  'bruce',
  'albert',
  'andrew',
  'brian',
  'davis',
  'puck',
  'charon',
  'fenrir',
];

// Voices known to sound heavily robotic / novelty across macOS, Windows, and Linux
const ROBOTIC_VOICE_PENALTIES = [
  'espeak',
  'festival',
  'flite',
  'mbrola',
  'fred',
  'albert',
  'bad news',
  'bahh',
  'bells',
  'boing',
  'bubbles',
  'cellos',
  'good news',
  'jester',
  'organ',
  'superstar',
  'trinoids',
  'whisper',
  'wobble',
  'zarvox',
  'ralph',
  'kathy',
  'junior',
  'bruce',
  'microsoft david',
  'microsoft mark',
  'microsoft zira',
];

export function inferVoiceGender(voiceName: string): 'female' | 'male' | 'neutral' {
  const normalized = voiceName.toLowerCase();
  if (/\bfemale\b/.test(normalized)) return 'female';
  if (/\bmale\b/.test(normalized)) return 'male';

  for (const hint of FEMALE_VOICE_HINTS) {
    const pattern = new RegExp(`\\b${hint.replace('-', '[-\\s]')}\\b`, 'i');
    if (pattern.test(normalized)) return 'female';
  }
  for (const hint of MALE_VOICE_HINTS) {
    const pattern = new RegExp(`\\b${hint.replace('-', '[-\\s]')}\\b`, 'i');
    if (pattern.test(normalized)) return 'male';
  }
  return 'neutral';
}

/**
 * Score browser Web Speech voices by naturalness so SmartPDF automatically picks
 * neural/natural/enhanced/Google voices instead of legacy robotic OS voices.
 */
export function rankBrowserVoiceQuality(voice: RawSpeechVoiceLike): number {
  const name = (voice.name || '').toLowerCase();
  const uri = (voice.voiceURI || '').toLowerCase();
  const combined = `${name} ${uri}`;
  let score = 40;

  // Strongly reward neural / natural / online / enhanced voices
  if (/\b(neural|natural|wavenet|chirp|studio)\b/.test(combined)) score += 60;
  if (/\bonline\b/.test(name) && /\bmicrosoft\b/.test(name)) score += 50;
  if (/\b(premium|enhanced|siri)\b/.test(combined)) score += 45;
  if (/\bgoogle\b/.test(name)) score += 38;
  if (/\b(ava|allison|samantha|aria|jenny|guy|andrew|brian|emma|sonia|ryan|daniel|moira|tessa|karen)\b/.test(name)) {
    score += 18;
  }

  // Non-local (cloud-backed browser) voices are generally much smoother than legacy local synths
  if (!voice.localService) score += 12;

  // Penalize known robotic/novelty legacy voices
  for (const penalty of ROBOTIC_VOICE_PENALTIES) {
    if (name.includes(penalty)) {
      score -= 42;
      break;
    }
  }

  // Slight preference for English when no explicit language filter is chosen
  if (/^en\b/i.test(voice.lang || '')) score += 6;

  return Math.max(0, score);
}

export function inferVoiceQualityTier(score: number): 'natural' | 'standard' {
  return score >= 75 ? 'natural' : 'standard';
}

export interface RawSpeechVoiceLike {
  voiceURI: string;
  name: string;
  lang: string;
  localService: boolean;
  default: boolean;
}

export function normalizeBrowserVoices(rawVoices: RawSpeechVoiceLike[]): BrowserVoiceOption[] {
  const seen = new Set<string>();
  const normalized: BrowserVoiceOption[] = [];

  for (const v of rawVoices) {
    const key = v.voiceURI || `${v.name}-${v.lang}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const qualityScore = rankBrowserVoiceQuality(v);
    normalized.push({
      voiceURI: v.voiceURI || key,
      name: v.name || 'System Voice',
      lang: v.lang || 'en-US',
      localService: Boolean(v.localService),
      default: Boolean(v.default),
      inferredGender: inferVoiceGender(v.name || ''),
      qualityTier: inferVoiceQualityTier(qualityScore),
      qualityScore,
    });
  }

  // Sort most natural voices first within each language group, putting top natural voices at top
  return normalized.sort((a, b) => {
    if (b.qualityScore !== a.qualityScore) return b.qualityScore - a.qualityScore;
    if (a.default !== b.default) return a.default ? -1 : 1;
    const langCmp = a.lang.localeCompare(b.lang);
    if (langCmp !== 0) return langCmp;
    return a.name.localeCompare(b.name);
  });
}

export function getAvailableLanguages(voices: BrowserVoiceOption[]): Array<{ code: string; label: string }> {
  const map = new Map<string, string>();
  let displayNames: Intl.DisplayNames | null = null;
  try {
    displayNames = new Intl.DisplayNames(['en'], { type: 'language' });
  } catch {
    displayNames = null;
  }

  for (const v of voices) {
    const base = v.lang.split(/[-_]/)[0]?.toLowerCase() || v.lang.toLowerCase();
    if (!base || map.has(base)) continue;
    let label = base.toUpperCase();
    try {
      const resolved = displayNames?.of(base);
      if (resolved) {
        label = `${resolved.charAt(0).toUpperCase()}${resolved.slice(1)} (${base})`;
      }
    } catch {
      label = base.toUpperCase();
    }
    map.set(base, label);
  }

  return [...map.entries()]
    .map(([code, label]) => ({ code, label }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

export function filterBrowserVoices(
  voices: BrowserVoiceOption[],
  languageFilter: string,
  genderFilter: VoiceGender
): BrowserVoiceOption[] {
  return voices.filter((v) => {
    if (languageFilter && languageFilter !== 'all') {
      const base = v.lang.split(/[-_]/)[0]?.toLowerCase();
      if (base !== languageFilter.toLowerCase() && v.lang.toLowerCase() !== languageFilter.toLowerCase()) {
        return false;
      }
    }
    if (genderFilter && genderFilter !== 'all') {
      if (v.inferredGender !== genderFilter) {
        return false;
      }
    }
    return true;
  });
}

/**
 * Resolve the best, most natural-sounding available browser voice URI, falling back safely
 * if a previously saved voice is no longer present on the current browser or OS.
 */
export function resolveSelectedVoiceURI(
  voices: BrowserVoiceOption[],
  preferredURI: string
): string {
  if (voices.length === 0) return '';
  if (preferredURI && voices.some((v) => v.voiceURI === preferredURI)) {
    return preferredURI;
  }

  // Voices are already sorted by qualityScore descending; prefer highest-scoring English natural voice
  const ranked = [...voices].sort((a, b) => b.qualityScore - a.qualityScore);
  const bestEnglish = ranked.find((v) => /^en\b/i.test(v.lang));
  if (bestEnglish) return bestEnglish.voiceURI;
  return ranked[0].voiceURI;
}

/**
 * Clean PDF text artifacts before speech synthesis so narration sounds fluid and human:
 * - Replaces pipe separators ("A | B") and double-hyphens with natural comma pauses
 * - Strips leading bullet symbols so TTS does not pronounce "bullet"
 * - Converts long ALL-CAPS headings into natural sentence case so TTS doesn't spell letters out
 * - Normalizes whitespace and redundant punctuation
 */
export function prepareTextForNaturalSpeech(rawText: string): string {
  let text = rawText.trim();
  if (!text) return '';

  // Remove decorative bullet prefixes at line/sentence start
  text = text.replace(/^[•▪◦●■◆▶➤-]\s+/, '');

  // Replace PDF metadata pipes and double-hyphens with soft spoken pauses
  text = text.replace(/\s*\|\s*/g, ', ');
  text = text.replace(/\s+--\s+/g, ', ');
  text = text.replace(/\s*—\s*/g, ', ');
  text = text.replace(/\s*–\s*/g, ' to ');

  // Replace ampersand between words with "and" for smoother phrasing
  text = text.replace(/(\w)\s*&\s*(\w)/g, '$1 and $2');

  // If an entire heading (> 12 chars, >= 2 words) is ALL CAPS, convert to natural case
  // while leaving short acronyms (PDF, OCR, AI, USA) intact
  const letters = text.replace(/[^A-Za-z]/g, '');
  if (letters.length >= 12 && letters === letters.toUpperCase() && /\s/.test(text)) {
    text = text
      .split(/\s+/)
      .map((word, idx) => {
        const bare = word.replace(/[^A-Za-z]/g, '');
        if (bare.length >= 2 && bare.length <= 4 && /^(PDF|OCR|AI|API|TTS|USA|UK|HTML|CSS|SQL|HTTP|URL)$/i.test(bare)) {
          return word;
        }
        const lower = word.toLowerCase();
        return idx === 0 ? lower.charAt(0).toUpperCase() + lower.slice(1) : lower;
      })
      .join(' ');
  }

  // Collapse repeated whitespace and tidy spacing before punctuation
  text = text.replace(/\s+/g, ' ').replace(/\s+([,.;:!?])/g, '$1').trim();

  return text;
}

/**
 * Natural human breathing pause between consecutive spoken sentences.
 * Paragraph breaks receive a slightly longer, unhurried pause than mid-paragraph sentences.
 */
export function getInterSentencePauseMs(
  isParagraphBreak: boolean,
  isPageBreak: boolean,
  speed = 1.0
): number {
  const safeSpeed = Math.max(0.5, Math.min(2.0, speed || 1.0));
  const baseMs = isPageBreak ? 420 : isParagraphBreak ? 300 : 120;
  return Math.round(baseMs / Math.sqrt(safeSpeed));
}

export const SUPPORTED_SPEEDS = [0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0] as const;

export function clampSpeed(speed: number): number {
  if (!Number.isFinite(speed)) return 1.0;
  let closest: number = SUPPORTED_SPEEDS[2];
  let bestDiff = Infinity;
  for (const s of SUPPORTED_SPEEDS) {
    const diff = Math.abs(s - speed);
    if (diff < bestDiff) {
      bestDiff = diff;
      closest = s;
    }
  }
  return closest;
}
