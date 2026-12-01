import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Download,
  FileText,
  Loader2,
  Pause,
  Play,
  SlidersHorizontal,
  Square,
  Trash2,
  Upload,
  Volume2,
} from 'lucide-react';
import { formatClock } from '../../lib/formatUtils';
import {
  segmentMixedLanguageText,
  type MixedLanguageSegment,
} from '../../lib/languageDetection';
import {
  resolvePiperWordIndexAtTime,
  type PiperVoiceEngine,
  type PiperWordTimestamp,
} from '../../lib/tts/piperVoiceEngine';
import { SpeechPreprocessor } from '../../lib/tts/speechPreprocessor';
import { SUPPORTED_SPEEDS } from '../../lib/voiceUtils';
import type {
  GenerationHistoryEntry,
  PiperVoiceCatalogItem,
  PiperVoiceOption,
  SpokenContentPreferences,
} from '../../types';

const MAX_INPUT_CHARS = 10_000;
const SAMPLE_TEXT =
  'On November 28, 2026 at 09:30 AM, Piper synthesized O(n log n) evaluations (see Sec. 3.2, Eq. (4) in Smith et al.) at 98.4% clarity using local CPU hardware.';

interface TextToSpeechSectionProps {
  piperEngine: PiperVoiceEngine;
  piperAvailable: boolean;
  piperVoices: PiperVoiceOption[];
  piperCatalog: PiperVoiceCatalogItem[];
  selectedPiperVoice: string;
  voiceSelectionMode: 'auto' | 'manual';
  speed: number;
  volume: number;
  spokenContent: SpokenContentPreferences;
  prefillRequest?: {
    nonce: number;
    text: string;
    voiceId?: string;
    speed?: number;
    autoPlay?: boolean;
  } | null;
  onSelectPiperVoice: (voiceId: string) => void;
  onChangeVoiceSelectionMode: (mode: 'auto' | 'manual') => void;
  onSpeedChange: (speed: number) => void;
  onVolumeChange: (volume: number) => void;
  onRetryConnection: () => void;
  onRecordHistory: (entry: GenerationHistoryEntry) => void;
  onOpenAudioLibrary: () => void;
  onGoToVoices: () => void;
}

interface DecodedWav {
  sampleRate: number;
  monoPcm16: Int16Array;
}

function parsePcm16MonoWav(buffer: ArrayBuffer): DecodedWav | null {
  if (buffer.byteLength < 44) return null;
  const view = new DataView(buffer);
  const tag = (offset: number) =>
    String.fromCharCode(
      view.getUint8(offset),
      view.getUint8(offset + 1),
      view.getUint8(offset + 2),
      view.getUint8(offset + 3)
    );
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;

  let sampleRate = 22050;
  let numChannels = 1;
  let bitsPerSample = 16;
  let audioFormat = 1;
  let dataOffset = -1;
  let dataBytes = 0;

  let cursor = 12;
  while (cursor + 8 <= buffer.byteLength) {
    const chunkId = tag(cursor);
    const chunkSize = view.getUint32(cursor + 4, true);
    const payloadStart = cursor + 8;
    const clampedSize = Math.min(chunkSize, buffer.byteLength - payloadStart);
    if (chunkId === 'fmt ' && clampedSize >= 16) {
      audioFormat = view.getUint16(payloadStart, true);
      numChannels = Math.max(1, view.getUint16(payloadStart + 2, true));
      sampleRate = Math.max(8000, view.getUint32(payloadStart + 4, true));
      bitsPerSample = view.getUint16(payloadStart + 14, true);
    } else if (chunkId === 'data' && clampedSize > 0) {
      dataOffset = payloadStart;
      dataBytes = clampedSize;
      break;
    }
    cursor = payloadStart + chunkSize + (chunkSize % 2);
  }

  if (dataOffset < 0 || audioFormat !== 1 || bitsPerSample !== 16) return null;
  const frameBytes = numChannels * 2;
  const frameCount = Math.floor(dataBytes / frameBytes);
  if (frameCount <= 0) return null;

  const monoPcm16 = new Int16Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    let sum = 0;
    const base = dataOffset + i * frameBytes;
    for (let ch = 0; ch < numChannels; ch++) {
      sum += view.getInt16(base + ch * 2, true);
    }
    monoPcm16[i] = Math.round(sum / numChannels);
  }
  return { sampleRate, monoPcm16 };
}

function resamplePcm16Linear(samples: Int16Array, fromRate: number, toRate: number): Int16Array {
  if (fromRate === toRate || samples.length <= 1) return samples;
  const outLength = Math.max(1, Math.round((samples.length * toRate) / fromRate));
  const out = new Int16Array(outLength);
  const ratio = fromRate / toRate;
  for (let i = 0; i < outLength; i++) {
    const srcPos = i * ratio;
    const idx0 = Math.floor(srcPos);
    const idx1 = Math.min(samples.length - 1, idx0 + 1);
    const frac = srcPos - idx0;
    const interpolated = samples[idx0] * (1 - frac) + samples[idx1] * frac;
    out[i] = Math.max(-32768, Math.min(32767, Math.round(interpolated)));
  }
  return out;
}

async function mergeWavClips(blobs: readonly Blob[]): Promise<Blob> {
  if (blobs.length === 1) return blobs[0];
  const buffers = await Promise.all(blobs.map((b) => b.arrayBuffer()));
  const decodedClips: DecodedWav[] = [];
  for (const buf of buffers) {
    const parsed = parsePcm16MonoWav(buf);
    if (parsed) decodedClips.push(parsed);
  }
  if (decodedClips.length === 0) return blobs[0];
  if (decodedClips.length === 1) return blobs[0];

  const targetSampleRate = decodedClips[0].sampleRate;
  const resampled = decodedClips.map((clip) =>
    resamplePcm16Linear(clip.monoPcm16, clip.sampleRate, targetSampleRate)
  );
  const totalSamples = resampled.reduce((sum, arr) => sum + arr.length, 0);
  const totalPcmBytes = totalSamples * 2;
  const outBuffer = new ArrayBuffer(44 + totalPcmBytes);
  const view = new DataView(outBuffer);
  const writeTag = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) {
      view.setUint8(offset + i, value.charCodeAt(i));
    }
  };
  writeTag(0, 'RIFF');
  view.setUint32(4, 36 + totalPcmBytes, true);
  writeTag(8, 'WAVE');
  writeTag(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, targetSampleRate, true);
  view.setUint32(28, targetSampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeTag(36, 'data');
  view.setUint32(40, totalPcmBytes, true);

  const pcmOut = new Int16Array(outBuffer, 44, totalSamples);
  let offset = 0;
  for (const chunk of resampled) {
    pcmOut.set(chunk, offset);
    offset += chunk.length;
  }
  return new Blob([outBuffer], { type: 'audio/wav' });
}

export function TextToSpeechSection({
  piperEngine,
  piperAvailable,
  piperVoices,
  piperCatalog,
  selectedPiperVoice,
  voiceSelectionMode,
  speed,
  volume,
  spokenContent,
  prefillRequest,
  onSelectPiperVoice,
  onChangeVoiceSelectionMode,
  onSpeedChange,
  onVolumeChange,
  onRetryConnection,
  onRecordHistory,
  onOpenAudioLibrary,
  onGoToVoices,
}: TextToSpeechSectionProps) {
  const [text, setText] = useState(
    'Welcome to Piper Studio. Type or paste any passage here to synthesize natural, word-aligned speech locally on your CPU.'
  );
  const [showNormalizedPreview, setShowNormalizedPreview] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);

  const [generatedClip, setGeneratedClip] = useState<{
    url: string;
    blob: Blob;
    voiceId: string;
    durationSec: number;
    synthMs: number;
    rtf: number;
    cached: boolean;
    alignmentMode: 'piper-phoneme-duration' | 'sentence-only';
    wordTimestamps: PiperWordTimestamp[];
    originalText: string;
  } | null>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTimeSec, setCurrentTimeSec] = useState(0);
  const [durationSec, setDurationSec] = useState(0);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const activeUrlRef = useRef<string | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const preprocessor = useMemo(() => new SpeechPreprocessor(), []);
  const languagePlan = useMemo(
    () =>
      segmentMixedLanguageText({
        text,
        installedVoices: piperVoices,
        preferredVoiceId: selectedPiperVoice,
        mode: voiceSelectionMode,
        catalog: piperCatalog,
      }),
    [text, piperVoices, selectedPiperVoice, voiceSelectionMode, piperCatalog]
  );
  const previewResult = useMemo(
    () =>
      preprocessor.process(text, undefined, {
        mathExpressions: spokenContent.mathExpressions,
        abbreviations: spokenContent.abbreviations,
      }),
    [preprocessor, text, spokenContent.mathExpressions, spokenContent.abbreviations]
  );

  const charCount = text.length;
  const wordCount = useMemo(() => {
    const trimmed = text.trim();
    return trimmed ? trimmed.split(/\s+/).length : 0;
  }, [text]);
  const isOverLimit = charCount > MAX_INPUT_CHARS;

  const activeWordIndex = useMemo(() => {
    if (!generatedClip || generatedClip.wordTimestamps.length === 0) return -1;
    return resolvePiperWordIndexAtTime(generatedClip.wordTimestamps, currentTimeSec * 1000);
  }, [generatedClip, currentTimeSec]);

  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current.src = '';
      }
      if (activeUrlRef.current) {
        URL.revokeObjectURL(activeUrlRef.current);
        activeUrlRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.playbackRate = Math.max(0.5, Math.min(2.0, speed));
      audioRef.current.volume = Math.max(0, Math.min(1, volume));
    }
  }, [speed, volume]);

  // 60Hz RAF loop while playing so the blue word highlight never lags behind ~250ms ontimeupdate ticks
  useEffect(() => {
    if (!isPlaying || typeof requestAnimationFrame !== 'function') return;
    let rafId = 0;
    const tick = () => {
      const audio = audioRef.current;
      if (!audio || audio.paused || audio.ended) return;
      setCurrentTimeSec(audio.currentTime);
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [isPlaying]);

  const runSynthesis = async (
    targetText: string,
    targetVoice: string,
    targetSpeed: number,
    autoPlay = true
  ) => {
    const trimmed = targetText.trim();
    if (!trimmed) {
      setErrorMessage('Enter or import some text before generating speech.');
      return;
    }
    if (targetText.length > MAX_INPUT_CHARS) {
      setErrorMessage(
        `Text exceeds the ${MAX_INPUT_CHARS.toLocaleString()} character limit.`
      );
      return;
    }

    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    if (audioRef.current) {
      audioRef.current.pause();
    }
    setIsPlaying(false);
    setGenerating(true);
    setErrorMessage(null);
    setStatusNote(null);

    try {
      const plan = segmentMixedLanguageText({
        text: targetText,
        installedVoices: piperVoices,
        preferredVoiceId: targetVoice,
        mode: voiceSelectionMode,
        catalog: piperCatalog,
      });

      if (plan.unsupportedSegments.length > 0) {
        const firstMissing = plan.unsupportedSegments[0];
        const msg =
          firstMissing.voiceResolution.voiceId === null
            ? firstMissing.voiceResolution.error
            : 'No compatible installed local voice found for the detected language.';
        setErrorMessage(msg);
        onRecordHistory({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          createdAt: Date.now(),
          source: 'tts',
          inputText: trimmed,
          spokenText: previewResult.spokenText,
          voiceId: targetVoice,
          provider: 'piper',
          speed: targetSpeed,
          durationSec: 0,
          synthMs: 0,
          rtf: 0,
          cached: false,
          alignmentMode: 'sentence-only',
          status: 'error',
          errorMessage: msg,
        });
        setGenerating(false);
        return;
      }

      const activeSegments: MixedLanguageSegment[] =
        plan.segments.length > 0
          ? plan.segments
          : [
              {
                text: trimmed,
                charStart: 0,
                charEnd: targetText.length,
                detected: plan.primaryDetected,
                voiceResolution: {
                  status: 'matched',
                  voiceId: targetVoice,
                  detectedLanguageCode: plan.primaryDetected.languageCode,
                  detectedLanguageName: plan.primaryDetected.languageName,
                  confidence: plan.primaryDetected.confidence,
                },
              },
            ];

      const segmentBlobs: Blob[] = [];
      const mergedTimestamps: PiperWordTimestamp[] = [];
      const usedVoices = new Set<string>();
      const spokenParts: string[] = [];
      let cumulativeDurationMs = 0;
      let totalSynthMs = 0;
      let allCached = true;
      let lastCacheKey = '';

      for (const seg of activeSegments) {
        const segVoiceId = seg.voiceResolution.voiceId || targetVoice;
        usedVoices.add(segVoiceId);
        const clip = await piperEngine.synthesizeClip({
          text: seg.text,
          voiceId: segVoiceId,
          speed: targetSpeed,
          preprocessing: {
            mathExpressions: spokenContent.mathExpressions,
            abbreviations: spokenContent.abbreviations,
          },
          signal: controller.signal,
        });
        segmentBlobs.push(clip.blob);
        spokenParts.push(clip.spokenText);
        totalSynthMs += clip.synthMs;
        if (!clip.cached) allCached = false;
        lastCacheKey = clip.cacheKey;
        for (const ts of clip.wordTimestamps) {
          mergedTimestamps.push({
            charStart: seg.charStart + ts.charStart,
            charEnd: seg.charStart + ts.charEnd,
            startMs: cumulativeDurationMs + ts.startMs,
            endMs: cumulativeDurationMs + ts.endMs,
          });
        }
        cumulativeDurationMs += clip.durationSec * 1000;
      }

      const finalBlob = await mergeWavClips(segmentBlobs);
      const totalDurationSec = Number((cumulativeDurationMs / 1000).toFixed(2));
      const finalRtf =
        cumulativeDurationMs > 0
          ? Number((totalSynthMs / cumulativeDurationMs).toFixed(3))
          : 0;
      const primaryVoiceLabel = Array.from(usedVoices).join(' + ');

      if (activeUrlRef.current) {
        URL.revokeObjectURL(activeUrlRef.current);
      }
      const url = URL.createObjectURL(finalBlob);
      activeUrlRef.current = url;

      setGeneratedClip({
        url,
        blob: finalBlob,
        voiceId: primaryVoiceLabel,
        durationSec: totalDurationSec,
        synthMs: totalSynthMs,
        rtf: finalRtf,
        cached: allCached,
        alignmentMode: mergedTimestamps.length > 0 ? 'piper-phoneme-duration' : 'sentence-only',
        wordTimestamps: mergedTimestamps,
        originalText: targetText,
      });
      setCurrentTimeSec(0);
      setDurationSec(totalDurationSec);
      setStatusNote(
        allCached
          ? `Loaded from local cache (${totalDurationSec.toFixed(2)}s · ${primaryVoiceLabel})`
          : `Synthesized ${totalDurationSec.toFixed(2)}s WAV in ${totalSynthMs} ms (${finalRtf}x RTF · ${primaryVoiceLabel})`
      );

      onRecordHistory({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        createdAt: Date.now(),
        source: 'tts',
        inputText: trimmed,
        spokenText: spokenParts.join(' '),
        voiceId: primaryVoiceLabel,
        provider: 'piper',
        speed: targetSpeed,
        durationSec: totalDurationSec,
        synthMs: totalSynthMs,
        rtf: finalRtf,
        cached: allCached,
        alignmentMode: mergedTimestamps.length > 0 ? 'piper-phoneme-duration' : 'sentence-only',
        status: 'completed',
        cacheKey: lastCacheKey,
      });

      if (autoPlay && audioRef.current) {
        const audio = audioRef.current;
        audio.src = url;
        audio.playbackRate = Math.max(0.5, Math.min(2.0, targetSpeed));
        audio.volume = Math.max(0, Math.min(1, volume));
        try {
          await audio.play();
          setIsPlaying(true);
        } catch {
          // User gesture fallback: player remains ready with Play button
        }
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        setStatusNote('Synthesis cancelled.');
        return;
      }
      const message =
        err instanceof Error ? err.message : 'Unable to generate speech with local Piper engine.';
      setErrorMessage(message);
      onRecordHistory({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        createdAt: Date.now(),
        source: 'tts',
        inputText: trimmed,
        spokenText: previewResult.spokenText,
        voiceId: targetVoice,
        provider: 'piper',
        speed: targetSpeed,
        durationSec: 0,
        synthMs: 0,
        rtf: 0,
        cached: false,
        alignmentMode: 'sentence-only',
        status: 'error',
        errorMessage: message,
      });
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      setGenerating(false);
    }
  };

  useEffect(() => {
    if (!prefillRequest || prefillRequest.nonce <= 0) return;
    setText(prefillRequest.text);
    const voice = prefillRequest.voiceId || selectedPiperVoice;
    const spd = prefillRequest.speed ?? speed;
    if (prefillRequest.voiceId) onSelectPiperVoice(prefillRequest.voiceId);
    if (prefillRequest.speed) onSpeedChange(prefillRequest.speed);
    if (prefillRequest.autoPlay) {
      void runSynthesis(prefillRequest.text, voice, spd, true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefillRequest?.nonce]);

  const handleTogglePlayPause = async () => {
    const audio = audioRef.current;
    if (!audio || !generatedClip) return;
    if (audio.paused) {
      if (!audio.src) audio.src = generatedClip.url;
      audio.playbackRate = Math.max(0.5, Math.min(2.0, speed));
      audio.volume = Math.max(0, Math.min(1, volume));
      try {
        await audio.play();
        setIsPlaying(true);
      } catch {
        setErrorMessage('Browser blocked audio playback. Click Play again.');
      }
    } else {
      audio.pause();
      setIsPlaying(false);
    }
  };

  const handleStopAudio = () => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.pause();
    audio.currentTime = 0;
    setCurrentTimeSec(0);
    setIsPlaying(false);
  };

  const handleDownloadWav = () => {
    if (!generatedClip) return;
    const link = document.createElement('a');
    link.href = generatedClip.url;
    link.download = `${generatedClip.voiceId}-speech.wav`;
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  const handleImportTextFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 512_000) {
      setErrorMessage('Imported text file must be under 500 KB.');
      return;
    }
    const content = await file.text();
    setText(content.slice(0, MAX_INPUT_CHARS));
    setErrorMessage(null);
    setStatusNote(`Imported text from ${file.name}`);
  };

  return (
    <div className="mx-auto flex h-full w-full max-w-4xl flex-col gap-6 px-4 py-6 sm:px-8 sm:py-8">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-semibold tracking-tight text-slate-950 dark:text-white">
            Text-to-Speech
          </h1>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
            Generate natural offline WAV speech locally using your selected Piper voice.
          </p>
        </div>

        <button
          type="button"
          onClick={onOpenAudioLibrary}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
        >
          <span>View Audio Library</span>
        </button>
      </div>

      {!piperAvailable && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/40 dark:text-amber-200"
        >
          <div className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>Local Piper server is not reachable at http://127.0.0.1:8000.</span>
          </div>
          <button
            type="button"
            onClick={onRetryConnection}
            className="rounded-md border border-amber-300 bg-white px-2.5 py-1 text-xs font-medium text-amber-900 hover:bg-amber-100 dark:border-amber-800 dark:bg-slate-900 dark:text-amber-200"
          >
            Retry Connection
          </button>
        </div>
      )}

      {errorMessage && (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-200"
        >
          <span>{errorMessage}</span>
          <button
            type="button"
            onClick={() => setErrorMessage(null)}
            className="text-xs font-medium underline"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Main Input Surface */}
      <section className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5 dark:border-slate-800 dark:bg-slate-900">
        <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
          <label
            htmlFor="tts-studio-textarea"
            className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400"
          >
            Input Text
          </label>
          <div className="flex items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept=".txt,.md,.csv,text/plain"
              className="hidden"
              onChange={(e) => void handleImportTextFile(e)}
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              <Upload className="h-3.5 w-3.5" />
              <span>Import .txt</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setText(SAMPLE_TEXT);
                setErrorMessage(null);
              }}
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              <FileText className="h-3.5 w-3.5" />
              <span>Sample</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setText('');
                setErrorMessage(null);
                setStatusNote(null);
              }}
              disabled={!text}
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-slate-600 hover:bg-slate-100 disabled:opacity-40 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>Clear</span>
            </button>
          </div>
        </div>

        <textarea
          id="tts-studio-textarea"
          rows={6}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !generating) {
              e.preventDefault();
              void runSynthesis(text, selectedPiperVoice, speed, true);
            }
          }}
          placeholder="Enter or paste text, equations, dates, or notes to synthesize..."
          className={`w-full resize-y rounded-lg border bg-slate-50/70 p-3.5 text-sm leading-relaxed text-slate-900 placeholder-slate-400 focus:border-blue-600 focus:bg-white focus:outline-none dark:bg-slate-950/60 dark:text-slate-100 dark:focus:bg-slate-950 ${
            isOverLimit
              ? 'border-red-500'
              : 'border-slate-200 dark:border-slate-800'
          }`}
        />

        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
          <div className="flex items-center gap-3">
            <span className="font-mono tabular-nums">{wordCount} words</span>
            <span>Ctrl+Enter to synthesize</span>
            <button
              type="button"
              onClick={() => setShowNormalizedPreview((v) => !v)}
              className="inline-flex items-center gap-1 font-medium text-slate-700 hover:text-blue-600 dark:text-slate-300 dark:hover:text-blue-400"
            >
              <SlidersHorizontal className="h-3 w-3" />
              <span>{showNormalizedPreview ? 'Hide speech preview' : 'Preview normalized speech'}</span>
            </button>
          </div>
          <span className={`font-mono tabular-nums ${isOverLimit ? 'text-red-600 font-semibold' : ''}`}>
            {charCount.toLocaleString()} / {MAX_INPUT_CHARS.toLocaleString()} chars
          </span>
        </div>

        {showNormalizedPreview && (
          <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs dark:border-slate-800 dark:bg-slate-950">
            <div className="mb-1 flex flex-wrap items-center justify-between gap-2 text-slate-500 dark:text-slate-400">
              <span className="font-medium">Spoken Normalization Preview</span>
              <span>
                Rules:{' '}
                {previewResult.appliedRules.length > 0
                  ? previewResult.appliedRules.join(', ')
                  : 'none'}
              </span>
            </div>
            <p className="font-mono text-slate-800 dark:text-slate-200">
              {previewResult.spokenText || '—'}
            </p>
          </div>
        )}

        {/* Language Detection & Voice Routing Status */}
        {text.trim() && (
          <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs dark:border-slate-800 dark:bg-slate-950/60">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 text-slate-700 dark:text-slate-300">
                <span className="font-medium">
                  Detected:{' '}
                  {languagePlan.hasMixedLanguages
                    ? 'Mixed Languages'
                    : `${languagePlan.primaryDetected.languageName} (${languagePlan.primaryDetected.languageCode})`}
                </span>
                {languagePlan.segments.map((seg, i) => (
                  <span
                    key={`${seg.charStart}-${i}`}
                    className={`rounded px-1.5 py-0.5 font-mono text-[11px] ${
                      seg.voiceResolution.voiceId
                        ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
                        : 'bg-red-50 text-red-700 dark:bg-red-950/60 dark:text-red-300'
                    }`}
                  >
                    {seg.detected.languageCode} →{' '}
                    {seg.voiceResolution.voiceId ?? 'missing voice'}
                  </span>
                ))}
              </div>

              <div className="inline-flex rounded-md border border-slate-200 bg-white p-0.5 dark:border-slate-700 dark:bg-slate-900">
                <button
                  type="button"
                  onClick={() => onChangeVoiceSelectionMode('auto')}
                  aria-pressed={voiceSelectionMode === 'auto'}
                  className={`rounded px-2 py-0.5 text-[11px] font-medium ${
                    voiceSelectionMode === 'auto'
                      ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-950'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  Auto Language
                </button>
                <button
                  type="button"
                  onClick={() => onChangeVoiceSelectionMode('manual')}
                  aria-pressed={voiceSelectionMode === 'manual'}
                  className={`rounded px-2 py-0.5 text-[11px] font-medium ${
                    voiceSelectionMode === 'manual'
                      ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-950'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  Manual Override
                </button>
              </div>
            </div>

            {languagePlan.unsupportedSegments.length > 0 && (
              <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 pt-2 text-red-700 dark:border-slate-800 dark:text-red-300">
                <span>
                  {languagePlan.unsupportedSegments[0].voiceResolution.voiceId === null
                    ? languagePlan.unsupportedSegments[0].voiceResolution.error
                    : ''}
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={onGoToVoices}
                    className="rounded border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-800 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                  >
                    Open Voice Library
                  </button>
                  <button
                    type="button"
                    onClick={() => onChangeVoiceSelectionMode('manual')}
                    className="rounded border border-amber-300 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-900 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-200"
                  >
                    Allow Manual Override
                  </button>
                </div>
              </div>
            )}

            {voiceSelectionMode === 'manual' &&
              languagePlan.segments[0]?.voiceResolution.status === 'manual_override' &&
              languagePlan.segments[0]?.voiceResolution.warning && (
                <div className="mt-1.5 text-[11px] text-amber-700 dark:text-amber-300">
                  {languagePlan.segments[0].voiceResolution.warning}
                </div>
              )}
          </div>
        )}

        {/* Controls Grid */}
        <div className="mt-5 grid grid-cols-1 gap-4 border-t border-slate-100 pt-4 sm:grid-cols-3 dark:border-slate-800">
          <div>
            <label
              htmlFor="tts-voice-select"
              className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300"
            >
              {voiceSelectionMode === 'manual' ? 'Manual Override Voice' : 'Preferred Local Voice'}
            </label>
            <select
              id="tts-voice-select"
              value={selectedPiperVoice}
              onChange={(e) => onSelectPiperVoice(e.target.value)}
              disabled={piperVoices.length === 0}
              className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            >
              {piperVoices.length === 0 ? (
                <option value={selectedPiperVoice}>
                  {selectedPiperVoice} (cached)
                </option>
              ) : (
                piperVoices.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.id} · {v.quality}
                  </option>
                ))
              )}
            </select>
          </div>

          <div>
            <div className="mb-1.5 flex items-center justify-between text-xs font-medium text-slate-700 dark:text-slate-300">
              <label htmlFor="tts-speed-select">Reading Speed</label>
              <span className="font-mono tabular-nums text-slate-500">{speed.toFixed(2)}x</span>
            </div>
            <select
              id="tts-speed-select"
              value={speed}
              onChange={(e) => onSpeedChange(Number(e.target.value))}
              className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            >
              {SUPPORTED_SPEEDS.map((s) => (
                <option key={s} value={s}>
                  {s.toFixed(2).replace(/\.00$/, '.0')}x
                </option>
              ))}
            </select>
          </div>

          <div>
            <div className="mb-1.5 flex items-center justify-between text-xs font-medium text-slate-700 dark:text-slate-300">
              <label htmlFor="tts-volume-range">Volume</label>
              <span className="font-mono tabular-nums text-slate-500">
                {Math.round(volume * 100)}%
              </span>
            </div>
            <input
              id="tts-volume-range"
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={volume}
              onChange={(e) => onVolumeChange(Number(e.target.value))}
              className="mt-2.5 w-full accent-blue-600"
            />
          </div>
        </div>

        <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void runSynthesis(text, selectedPiperVoice, speed, true)}
              disabled={generating || isOverLimit || !text.trim()}
              className="inline-flex items-center gap-2 rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-45 focus-visible:outline-2 focus-visible:outline-blue-600 dark:bg-white dark:text-slate-950 dark:hover:bg-slate-200"
            >
              {generating ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>Synthesizing...</span>
                </>
              ) : (
                <>
                  <Volume2 className="h-4 w-4" />
                  <span>Generate &amp; Play</span>
                </>
              )}
            </button>

            {generating && (
              <button
                type="button"
                onClick={() => abortControllerRef.current?.abort()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                <span>Cancel</span>
              </button>
            )}
          </div>

          {statusNote && (
            <span className="text-xs text-slate-600 dark:text-slate-400">{statusNote}</span>
          )}
        </div>
      </section>

      {/* Output Audio Player & Verified Word Transcript */}
      <audio
        ref={audioRef}
        onTimeUpdate={(e) => setCurrentTimeSec(e.currentTarget.currentTime)}
        onLoadedMetadata={(e) => {
          if (Number.isFinite(e.currentTarget.duration)) {
            setDurationSec(e.currentTarget.duration);
          }
        }}
        onEnded={() => setIsPlaying(false)}
        onPause={() => setIsPlaying(false)}
        onPlay={() => setIsPlaying(true)}
      />

      {generatedClip ? (
        <section className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleTogglePlayPause()}
                aria-label={isPlaying ? 'Pause audio' : 'Play audio'}
                className="inline-flex h-9 w-9 items-center justify-center rounded-lg bg-blue-600 text-white hover:bg-blue-700 focus-visible:outline-2 focus-visible:outline-blue-600"
              >
                {isPlaying ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
              </button>
              <button
                type="button"
                onClick={handleStopAudio}
                aria-label="Stop audio"
                className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <Square className="h-4 w-4" />
              </button>
              <div className="ml-2">
                <div className="text-xs font-medium text-slate-900 dark:text-slate-100">
                  {generatedClip.voiceId}
                </div>
                <div className="font-mono text-[11px] text-slate-500 tabular-nums dark:text-slate-400">
                  {formatClock(currentTimeSec)} / {formatClock(durationSec)} ·{' '}
                  {generatedClip.alignmentMode === 'piper-phoneme-duration'
                    ? 'Word-aligned'
                    : 'Sentence audio'}
                </div>
              </div>
            </div>

            <button
              type="button"
              onClick={handleDownloadWav}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <Download className="h-3.5 w-3.5" />
              <span>Download WAV</span>
            </button>
          </div>

          <input
            type="range"
            aria-label="Audio playback progress"
            min={0}
            max={Math.max(durationSec, 0.01)}
            step={0.05}
            value={Math.min(currentTimeSec, Math.max(durationSec, 0.01))}
            onChange={(e) => {
              const target = Number(e.target.value);
              setCurrentTimeSec(target);
              if (audioRef.current) audioRef.current.currentTime = target;
            }}
            className="mt-4 w-full accent-blue-600"
          />

          {generatedClip.wordTimestamps.length > 0 && (
            <div className="mt-4 border-t border-slate-100 pt-3 dark:border-slate-800">
              <div className="mb-1.5 text-[11px] font-medium uppercase tracking-wider text-slate-400 dark:text-slate-500">
                Synchronized Word Transcript
              </div>
              <p className="text-sm leading-relaxed text-slate-700 dark:text-slate-300">
                {generatedClip.wordTimestamps.map((ts, idx) => {
                  const wordText = generatedClip.originalText.slice(ts.charStart, ts.charEnd);
                  const isActive = idx === activeWordIndex;
                  return (
                    <React.Fragment key={`${ts.charStart}-${idx}`}>
                      <button
                        type="button"
                        onClick={() => {
                          const targetSec = ts.startMs / 1000;
                          setCurrentTimeSec(targetSec);
                          if (audioRef.current) audioRef.current.currentTime = targetSec;
                        }}
                        className={`rounded px-0.5 transition-colors ${
                          isActive
                            ? 'bg-blue-600 text-white font-medium'
                            : 'hover:bg-slate-100 dark:hover:bg-slate-800'
                        }`}
                      >
                        {wordText}
                      </button>{' '}
                    </React.Fragment>
                  );
                })}
              </p>
            </div>
          )}
        </section>
      ) : (
        <div className="rounded-xl border border-dashed border-slate-200 px-4 py-8 text-center text-sm text-slate-500 dark:border-slate-800 dark:text-slate-400">
          No audio synthesized in this session yet. Enter text above and click{' '}
          <span className="font-medium text-slate-700 dark:text-slate-200">
            Generate &amp; Play
          </span>{' '}
          to hear offline speech output.
        </div>
      )}
    </div>
  );
}
