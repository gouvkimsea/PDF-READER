import assert from 'node:assert/strict';
import test from 'node:test';
import {
  detectTextLanguage,
  resolveLocalVoiceSelection,
  segmentMixedLanguageText,
} from './languageDetection';
import type { PiperVoiceOption } from '../types';

const INSTALLED_EN_ONLY: PiperVoiceOption[] = [
  {
    id: 'en_US-lessac-medium',
    sample_rate: 22050,
    language: 'en_US',
    quality: 'medium',
    num_speakers: 1,
    compatible: true,
  },
];

const INSTALLED_MULTI: PiperVoiceOption[] = [
  ...INSTALLED_EN_ONLY,
  {
    id: 'fr_FR-siwis-medium',
    sample_rate: 22050,
    language: 'fr_FR',
    quality: 'medium',
    num_speakers: 1,
    compatible: true,
  },
  {
    id: 'de_DE-thorsten-medium',
    sample_rate: 22050,
    language: 'de_DE',
    quality: 'medium',
    num_speakers: 1,
    compatible: true,
  },
];

test('detectTextLanguage identifies English, European scripts, CJK, Cyrillic, and Arabic offline', () => {
  assert.equal(
    detectTextLanguage('The quick research paper validates that this approach works cleanly.').languageCode,
    'en'
  );
  assert.equal(
    detectTextLanguage('Bonjour, je suis très heureux de vous présenter ce document technique.').languageCode,
    'fr'
  );
  assert.equal(
    detectTextLanguage('Das ist eine sehr gute Beschreibung für das lokale Sprachmodell.').languageCode,
    'de'
  );
  assert.equal(
    detectTextLanguage('Hola amigos, esta es una prueba para el sistema de lectura.').languageCode,
    'es'
  );
  assert.equal(detectTextLanguage('こんにちは、ローカル音声合成のテストです。').languageCode, 'ja');
  assert.equal(detectTextLanguage('مرحبا بكم في اختبار نظام القراءة المحلي.').languageCode, 'ar');
  assert.equal(detectTextLanguage('Привет, это локальный тест синтеза речи.').languageCode, 'ru');
});

test('resolveLocalVoiceSelection refuses silent incompatible voice when no matching local voice is installed', () => {
  const res = resolveLocalVoiceSelection({
    text: 'Bonjour, je suis très heureux de vous présenter ce document.',
    installedVoices: INSTALLED_EN_ONLY,
    preferredVoiceId: 'en_US-lessac-medium',
    mode: 'auto',
  });

  assert.equal(res.voiceId, null);
  assert.equal(res.status, 'incompatible_missing_voice');
  assert.equal(res.detectedLanguageCode, 'fr');
  assert.equal(res.suggestedVoiceId, 'fr_FR-siwis-medium');
  assert.match(res.error, /French/i);
  assert.match(res.error, /fr_FR-siwis-medium/);
});

test('resolveLocalVoiceSelection identifies unsupported non-catalog language cleanly', () => {
  const res = resolveLocalVoiceSelection({
    text: 'こんにちは、ローカル音声合成のテストです。',
    installedVoices: INSTALLED_EN_ONLY,
    preferredVoiceId: 'en_US-lessac-medium',
    mode: 'auto',
  });

  assert.equal(res.voiceId, null);
  assert.equal(res.status, 'unsupported_language');
  assert.equal(res.detectedLanguageCode, 'ja');
  assert.match(res.error, /cloud fallback remains disabled/i);
});

test('resolveLocalVoiceSelection honors Manual Voice Override explicitly with mismatch warning', () => {
  const res = resolveLocalVoiceSelection({
    text: 'Das ist eine sehr gute Beschreibung für das lokale Sprachmodell.',
    installedVoices: INSTALLED_EN_ONLY,
    preferredVoiceId: 'en_US-lessac-medium',
    mode: 'manual',
  });

  assert.equal(res.status, 'manual_override');
  assert.equal(res.voiceId, 'en_US-lessac-medium');
  assert.match(res.warning ?? '', /Manual voice override active/i);
});

test('segmentMixedLanguageText routes mixed-language segments to compatible local voices while preserving original text', () => {
  const mixedText =
    'This paper introduces local speech synthesis for scientific reading. Bonjour, nous testons également la synthèse vocale locale en français. Das ist ein deutscher Absatz über Sprachqualität.';

  const plan = segmentMixedLanguageText({
    text: mixedText,
    installedVoices: INSTALLED_MULTI,
    preferredVoiceId: 'en_US-lessac-medium',
    mode: 'auto',
  });

  assert.equal(plan.hasMixedLanguages, true);
  assert.equal(plan.unsupportedSegments.length, 0);
  assert.equal(plan.segments.length, 3);
  assert.equal(plan.segments[0].voiceResolution.voiceId, 'en_US-lessac-medium');
  assert.equal(plan.segments[1].voiceResolution.voiceId, 'fr_FR-siwis-medium');
  assert.equal(plan.segments[2].voiceResolution.voiceId, 'de_DE-thorsten-medium');
  // Original text slices remain exact
  for (const seg of plan.segments) {
    assert.equal(mixedText.slice(seg.charStart, seg.charEnd), seg.text);
  }
});
