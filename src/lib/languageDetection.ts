import type { PiperVoiceCatalogItem, PiperVoiceOption } from '../types';

export interface DetectedLanguageResult {
  languageCode: string;
  languageName: string;
  confidence: number;
  isSupportedByPiperCatalog: boolean;
}

export interface MixedLanguageSegment {
  text: string;
  charStart: number;
  charEnd: number;
  detected: DetectedLanguageResult;
  voiceResolution: VoiceLanguageResolution;
}

export type VoiceLanguageResolution =
  | {
      status: 'matched' | 'manual_override' | 'ambiguous_fallback';
      voiceId: string;
      detectedLanguageCode: string;
      detectedLanguageName: string;
      confidence: number;
      warning?: string;
    }
  | {
      status: 'incompatible_missing_voice' | 'unsupported_language';
      voiceId: null;
      detectedLanguageCode: string;
      detectedLanguageName: string;
      confidence: number;
      error: string;
      suggestedVoiceId?: string;
    };

export const LANGUAGE_NAMES: Record<string, string> = {
  en: 'English',
  fr: 'French',
  de: 'German',
  es: 'Spanish',
  it: 'Italian',
  pt: 'Portuguese',
  nl: 'Dutch',
  pl: 'Polish',
  ru: 'Russian',
  uk: 'Ukrainian',
  vi: 'Vietnamese',
  zh: 'Chinese',
  ja: 'Japanese',
  ko: 'Korean',
  ar: 'Arabic',
  hi: 'Hindi',
  tr: 'Turkish',
  sv: 'Swedish',
  da: 'Danish',
  no: 'Norwegian',
  fi: 'Finnish',
  cs: 'Czech',
  el: 'Greek',
  he: 'Hebrew',
  th: 'Thai',
};

export const SUGGESTED_PIPER_VOICES: Record<string, string> = {
  en: 'en_US-lessac-medium',
  fr: 'fr_FR-siwis-medium',
  de: 'de_DE-thorsten-medium',
  es: 'es_ES-davefx-medium',
  it: 'it_IT-riccardo-x_low',
  pt: 'pt_BR-faber-medium',
  nl: 'nl_NL-mls-medium',
  pl: 'pl_PL-gosia-medium',
  ru: 'ru_RU-dmitri-medium',
  uk: 'uk_UA-lada-x_low',
  vi: 'vi_VN-vais1000-medium',
  zh: 'zh_CN-huayan-medium',
  ar: 'ar_JO-kareem-medium',
  tr: 'tr_TR-dfki-medium',
  sv: 'sv_SE-nst-medium',
  da: 'da_DK-talesyntese-medium',
  no: 'no_NO-talesyntese-medium',
  fi: 'fi_FI-harri-medium',
  cs: 'cs_CZ-jirka-medium',
  el: 'el_GR-rapunzelina-low',
};

const STOPWORDS: Record<string, readonly string[]> = {
  en: [
    'the', 'and', 'is', 'are', 'was', 'were', 'have', 'has', 'with', 'that',
    'this', 'from', 'for', 'not', 'you', 'your', 'can', 'will', 'about',
    'into', 'which', 'their', 'they', 'would', 'there', 'these', 'because',
    'hello', 'welcome', 'speech', 'reading', 'document', 'paper', 'model',
  ],
  fr: [
    'le', 'la', 'les', 'des', 'une', 'est', 'sont', 'avec', 'pour', 'dans',
    'qui', 'que', 'sur', 'pas', 'vous', 'nous', 'mais', 'comme', 'cette',
    'bonjour', 'merci', 'aussi', 'aux', 'tout', 'faire', 'nous', 'cest',
  ],
  de: [
    'der', 'die', 'das', 'und', 'ist', 'sind', 'mit', 'für', 'auf', 'nicht',
    'ein', 'eine', 'einen', 'einem', 'dem', 'den', 'des', 'auch', 'wie',
    'über', 'nach', 'wenn', 'werden', 'wurde', 'kann', 'hier', 'guten', 'hallo',
  ],
  es: [
    'el', 'la', 'los', 'las', 'una', 'con', 'para', 'por', 'que', 'como',
    'pero', 'más', 'sus', 'entre', 'sobre', 'desde', 'esta', 'este',
    'hola', 'gracias', 'también', 'cuando', 'donde', 'muy', 'buenos',
  ],
  it: [
    'il', 'lo', 'gli', 'una', 'con', 'per', 'che', 'non', 'sono', 'come',
    'anche', 'questo', 'questa', 'della', 'delle', 'degli', 'ciao', 'grazie',
  ],
  pt: [
    'não', 'com', 'para', 'uma', 'por', 'como', 'mais', 'dos', 'das',
    'que', 'isso', 'este', 'esta', 'muito', 'obrigado', 'olá', 'também',
  ],
  nl: [
    'het', 'een', 'van', 'en', 'dat', 'voor', 'met', 'zijn', 'niet',
    'maar', 'ook', 'aan', 'door', 'wordt', 'deze', 'dit', 'als',
  ],
  vi: [
    'của', 'và', 'là', 'các', 'trong', 'cho', 'với', 'những', 'được',
    'không', 'một', 'người', 'này', 'khi', 'về', 'xin', 'chào',
  ],
};

const CHAR_HINTS: Record<string, readonly string[]> = {
  de: ['ä', 'ö', 'ü', 'ß'],
  fr: ['é', 'è', 'ê', 'ë', 'ç', 'à', 'â', 'ù', 'û', 'ô', 'œ'],
  es: ['ñ', '¡', '¿', 'á', 'í', 'ó', 'ú'],
  pt: ['ã', 'õ', 'ç', 'ê', 'ô'],
  pl: ['ą', 'ć', 'ę', 'ł', 'ń', 'ó', 'ś', 'ź', 'ż'],
  tr: ['ğ', 'ı', 'ş', 'ç', 'ö', 'ü'],
  vi: ['ă', 'â', 'đ', 'ê', 'ô', 'ơ', 'ư', 'ạ', 'ả', 'ấ', 'ầ', 'ậ', 'ế', 'ề', 'ệ', 'ố', 'ồ', 'ộ'],
};

const QUALITY_RANK: Record<string, number> = {
  high: 3,
  medium: 2,
  low: 1,
  x_low: 0,
};

export function normalizeLanguageBase(lang: string | undefined): string {
  if (!lang) return '';
  return lang.trim().toLowerCase().split(/[-_]/)[0] || '';
}

export function getVoiceLanguageBase(voice: Pick<PiperVoiceOption, 'id' | 'language'>): string {
  const fromField = normalizeLanguageBase(voice.language);
  if (fromField) return fromField;
  return normalizeLanguageBase(voice.id);
}

export function detectTextLanguage(text: string): DetectedLanguageResult {
  const sample = (text || '').trim();
  if (!sample) {
    return {
      languageCode: 'unknown',
      languageName: 'Unknown',
      confidence: 0,
      isSupportedByPiperCatalog: false,
    };
  }

  const kana = (sample.match(/[\u3040-\u30ff]/g) ?? []).length;
  const cjk = (sample.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const hangul = (sample.match(/[\uac00-\ud7af]/g) ?? []).length;
  const cyrillic = (sample.match(/[\u0400-\u04ff]/g) ?? []).length;
  const arabic = (sample.match(/[\u0600-\u06ff]/g) ?? []).length;
  const deva = (sample.match(/[\u0900-\u097f]/g) ?? []).length;
  const thai = (sample.match(/[\u0e00-\u0e7f]/g) ?? []).length;
  const greek = (sample.match(/[\u0370-\u03ff]/g) ?? []).length;
  const hebrew = (sample.match(/[\u0590-\u05ff]/g) ?? []).length;
  const latinWords = (sample.toLowerCase().match(/[a-z\u00c0-\u024f\u1e00-\u1eff]+/g) ?? []);

  const nonLatinCandidates: Array<[string, number]> = [
    ['ja', kana + (kana > 0 ? cjk : 0)],
    ['ko', hangul],
    ['zh', kana === 0 ? cjk : 0],
    ['ru', cyrillic],
    ['ar', arabic],
    ['hi', deva],
    ['th', thai],
    ['el', greek],
    ['he', hebrew],
  ];
  nonLatinCandidates.sort((a, b) => b[1] - a[1]);
  const [topCode, topCount] = nonLatinCandidates[0];
  if (topCount >= 2 && topCount >= latinWords.length) {
    const finalCode =
      topCode === 'ru' && /[іїєґ]/i.test(sample) ? 'uk' : topCode;
    return {
      languageCode: finalCode,
      languageName: LANGUAGE_NAMES[finalCode] ?? finalCode.toUpperCase(),
      confidence: 0.94,
      isSupportedByPiperCatalog: finalCode in SUGGESTED_PIPER_VOICES,
    };
  }

  if (latinWords.length === 0) {
    return {
      languageCode: 'unknown',
      languageName: 'Unknown',
      confidence: 0,
      isSupportedByPiperCatalog: false,
    };
  }

  const lower = sample.toLowerCase();
  const scores: Record<string, number> = {};
  const uniqueWords = new Set(latinWords);

  for (const [code, swList] of Object.entries(STOPWORDS)) {
    const swSet = new Set(swList);
    let hits = 0;
    for (const w of latinWords) {
      if (swSet.has(w)) hits++;
    }
    let uniqHits = 0;
    for (const sw of swList) {
      if (uniqueWords.has(sw)) uniqHits++;
    }
    scores[code] = hits * 1.4 + uniqHits * 0.6;
  }

  for (const [code, hints] of Object.entries(CHAR_HINTS)) {
    let charHits = 0;
    for (const h of hints) {
      if (lower.includes(h)) charHits++;
    }
    if (charHits > 0) {
      scores[code] = (scores[code] ?? 0) + Math.min(6, charHits * 1.6);
    }
  }

  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  const [bestCode, bestScore] = ranked[0] ?? ['unknown', 0];
  const secondScore = ranked[1]?.[1] ?? 0;

  if (bestScore <= 0) {
    return {
      languageCode: 'unknown',
      languageName: 'Unknown',
      confidence: 0.15,
      isSupportedByPiperCatalog: false,
    };
  }

  const margin = bestScore - secondScore;
  let confidence = Math.min(
    0.98,
    Number((0.45 + Math.min(bestScore, 8) * 0.04 + Math.min(margin, 5) * 0.05).toFixed(2))
  );
  if (bestCode !== 'en' && bestScore < 2.5 && latinWords.length < 4) {
    confidence = Math.min(confidence, 0.42);
  }

  return {
    languageCode: bestCode,
    languageName: LANGUAGE_NAMES[bestCode] ?? bestCode.toUpperCase(),
    confidence,
    isSupportedByPiperCatalog: bestCode in SUGGESTED_PIPER_VOICES,
  };
}

export function resolveLocalVoiceSelection(params: {
  text: string;
  installedVoices: readonly PiperVoiceOption[];
  preferredVoiceId: string;
  defaultVoiceId?: string;
  mode: 'auto' | 'manual';
  catalog?: readonly PiperVoiceCatalogItem[];
}): VoiceLanguageResolution {
  const { text, installedVoices, preferredVoiceId, defaultVoiceId, mode, catalog = [] } = params;
  const detected = detectTextLanguage(text);

  if (mode === 'manual') {
    const manualVoice =
      installedVoices.find((v) => v.id === preferredVoiceId) ??
      installedVoices.find((v) => v.id === defaultVoiceId) ??
      installedVoices[0];
    const resolvedId = manualVoice?.id || preferredVoiceId || defaultVoiceId || '';
    if (!resolvedId) {
      return {
        status: 'incompatible_missing_voice',
        voiceId: null,
        detectedLanguageCode: detected.languageCode,
        detectedLanguageName: detected.languageName,
        confidence: detected.confidence,
        error: 'No local Piper voice models are installed. Install a voice in Voice Library.',
      };
    }
    const voiceBase = manualVoice
      ? getVoiceLanguageBase(manualVoice)
      : normalizeLanguageBase(resolvedId);
    const mismatch =
      detected.languageCode !== 'unknown' &&
      detected.confidence >= 0.6 &&
      voiceBase &&
      voiceBase !== detected.languageCode;
    return {
      status: 'manual_override',
      voiceId: resolvedId,
      detectedLanguageCode: detected.languageCode,
      detectedLanguageName: detected.languageName,
      confidence: detected.confidence,
      ...(mismatch
        ? {
            warning: `Manual voice override active: speaking detected ${detected.languageName} text with '${resolvedId}' (${voiceBase}).`,
          }
        : {}),
    };
  }

  // Auto mode: ambiguous short/numeric/acronym text safely keeps preferred installed voice
  if (detected.languageCode === 'unknown' || detected.confidence < 0.45) {
    const fallbackVoice =
      installedVoices.find((v) => v.id === preferredVoiceId)?.id ??
      installedVoices.find((v) => v.id === defaultVoiceId)?.id ??
      installedVoices[0]?.id ??
      preferredVoiceId;
    return {
      status: 'ambiguous_fallback',
      voiceId: fallbackVoice,
      detectedLanguageCode: detected.languageCode,
      detectedLanguageName: detected.languageName,
      confidence: detected.confidence,
    };
  }

  const matchingInstalled = installedVoices
    .filter((v) => getVoiceLanguageBase(v) === detected.languageCode && v.compatible !== false)
    .sort((a, b) => {
      const qr = (QUALITY_RANK[b.quality?.toLowerCase()] ?? 1) - (QUALITY_RANK[a.quality?.toLowerCase()] ?? 1);
      if (qr !== 0) return qr;
      return a.id.localeCompare(b.id);
    });

  if (matchingInstalled.length > 0) {
    const preferredMatch = matchingInstalled.find((v) => v.id === preferredVoiceId);
    const defaultMatch = matchingInstalled.find((v) => v.id === defaultVoiceId || v.is_default);
    const chosen = preferredMatch ?? defaultMatch ?? matchingInstalled[0];
    return {
      status: 'matched',
      voiceId: chosen.id,
      detectedLanguageCode: detected.languageCode,
      detectedLanguageName: detected.languageName,
      confidence: detected.confidence,
    };
  }

  // If installedVoices hasn't loaded metadata yet (offline unit test mock / minimal array), check ID prefix safely
  if (installedVoices.length === 0 && preferredVoiceId) {
    const prefBase = normalizeLanguageBase(preferredVoiceId);
    if (prefBase === detected.languageCode) {
      return {
        status: 'matched',
        voiceId: preferredVoiceId,
        detectedLanguageCode: detected.languageCode,
        detectedLanguageName: detected.languageName,
        confidence: detected.confidence,
      };
    }
  }

  const catalogMatch = catalog.find(
    (c) => normalizeLanguageBase(c.language_code) === detected.languageCode
  );
  const suggestedVoiceId =
    catalogMatch?.id ?? SUGGESTED_PIPER_VOICES[detected.languageCode];

  if (suggestedVoiceId) {
    return {
      status: 'incompatible_missing_voice',
      voiceId: null,
      detectedLanguageCode: detected.languageCode,
      detectedLanguageName: detected.languageName,
      confidence: detected.confidence,
      suggestedVoiceId,
      error: `Detected ${detected.languageName} (${detected.languageCode}), which has no compatible installed local Piper voice. Install '${suggestedVoiceId}' in Voice Library or enable Manual Voice Override.`,
    };
  }

  return {
    status: 'unsupported_language',
    voiceId: null,
    detectedLanguageCode: detected.languageCode,
    detectedLanguageName: detected.languageName,
    confidence: detected.confidence,
    error: `Detected language ${detected.languageName} (${detected.languageCode}) is unsupported by offline Piper voice models. Original text is preserved; choose Manual Voice Override only if intentional, and cloud fallback remains disabled.`,
  };
}

/**
 * Segment potentially mixed-language text along sentence boundaries without mutating original text,
 * resolving a compatible local Piper voice per segment while coalescing adjacent same-voice spans.
 */
export function segmentMixedLanguageText(params: {
  text: string;
  installedVoices: readonly PiperVoiceOption[];
  preferredVoiceId: string;
  defaultVoiceId?: string;
  mode: 'auto' | 'manual';
  catalog?: readonly PiperVoiceCatalogItem[];
}): {
  primaryDetected: DetectedLanguageResult;
  segments: MixedLanguageSegment[];
  hasMixedLanguages: boolean;
  unsupportedSegments: MixedLanguageSegment[];
} {
  const { text } = params;
  const primaryDetected = detectTextLanguage(text);
  if (!text.trim()) {
    return {
      primaryDetected,
      segments: [],
      hasMixedLanguages: false,
      unsupportedSegments: [],
    };
  }

  // Split by sentence-ending punctuation or newlines while preserving exact char offsets
  const rawSegments: Array<{ text: string; charStart: number; charEnd: number }> = [];
  const matcher = /[^\n.!?。！？]+[\n.!?。！？]*/g;
  let m: RegExpExecArray | null;
  while ((m = matcher.exec(text)) !== null) {
    const piece = m[0];
    if (!piece.trim()) continue;
    const leadingWs = piece.length - piece.trimStart().length;
    const trailingWs = piece.length - piece.trimEnd().length;
    rawSegments.push({
      text: piece.trim(),
      charStart: m.index + leadingWs,
      charEnd: m.index + piece.length - trailingWs,
    });
  }

  if (rawSegments.length === 0) {
    rawSegments.push({ text: text.trim(), charStart: 0, charEnd: text.length });
  }

  const perSentence: MixedLanguageSegment[] = rawSegments.map((seg) => {
    const det = detectTextLanguage(seg.text);
    const res = resolveLocalVoiceSelection({
      text: seg.text,
      installedVoices: params.installedVoices,
      preferredVoiceId: params.preferredVoiceId,
      defaultVoiceId: params.defaultVoiceId,
      mode: params.mode,
      catalog: params.catalog,
    });
    return {
      text: seg.text,
      charStart: seg.charStart,
      charEnd: seg.charEnd,
      detected: det,
      voiceResolution: res,
    };
  });

  // Merge adjacent segments that resolve to the exact same compatible voice ID and status
  const merged: MixedLanguageSegment[] = [];
  for (const seg of perSentence) {
    const prev = merged[merged.length - 1];
    const sameVoice =
      prev &&
      prev.voiceResolution.voiceId !== null &&
      prev.voiceResolution.voiceId === seg.voiceResolution.voiceId &&
      prev.voiceResolution.status === seg.voiceResolution.status &&
      prev.detected.languageCode === seg.detected.languageCode;
    if (sameVoice) {
      prev.text = text.slice(prev.charStart, seg.charEnd);
      prev.charEnd = seg.charEnd;
    } else {
      merged.push({ ...seg });
    }
  }

  const distinctLangs = new Set(
    perSentence
      .filter((s) => s.detected.languageCode !== 'unknown' && s.detected.confidence >= 0.5)
      .map((s) => s.detected.languageCode)
  );
  const unsupportedSegments = merged.filter((s) => s.voiceResolution.voiceId === null);

  return {
    primaryDetected,
    segments: merged,
    hasMixedLanguages: distinctLangs.size > 1,
    unsupportedSegments,
  };
}
