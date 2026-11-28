import { Loader2, RefreshCw, Sparkles, Trash2, Volume2, XCircle } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  clearAudioCache,
  DEFAULT_API_BASE,
  fetchHealth,
  fetchVoices,
  synthesizeSpeech,
  type GeneratedAudio,
  type HealthResponse,
  type VoiceInfo,
} from './api/piperClient';
import { AudioPlayer } from './components/AudioPlayer';
import { StatusBanner, type GenerationState } from './components/StatusBanner';

const MAX_TEXT_CHARS = 10_000;
const CACHED_VOICES_STORAGE_KEY = 'piper_local_voices_cache_v1';
const SAMPLE_TEXT =
  'Hello! Welcome to my own offline text-to-speech engine. ' +
  'Every sentence is synthesized locally on your CPU without any cloud API.';
const SPEED_PRESETS = [0.75, 1.0, 1.25, 1.5] as const;

function readCachedVoices(): VoiceInfo[] {
  if (typeof window === 'undefined' || !window.localStorage) return [];
  try {
    const raw = window.localStorage.getItem(CACHED_VOICES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as VoiceInfo[]) : [];
  } catch {
    return [];
  }
}

function writeCachedVoices(voices: VoiceInfo[]): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(CACHED_VOICES_STORAGE_KEY, JSON.stringify(voices));
  } catch {
    // Ignore storage errors
  }
}

export interface AppProps {
  apiBaseUrl?: string;
}

export function App({ apiBaseUrl = DEFAULT_API_BASE }: AppProps) {
  const [text, setText] = useState(
    'Hello! Welcome to my own offline text-to-speech engine.'
  );
  const [voices, setVoices] = useState<VoiceInfo[]>(() => readCachedVoices());
  const [selectedVoice, setSelectedVoice] = useState(() => readCachedVoices()[0]?.id ?? '');
  const [speed, setSpeed] = useState(1.0);
  const [isOnline, setIsOnline] = useState(
    typeof navigator === 'undefined' ? true : navigator.onLine
  );

  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [checkingHealth, setCheckingHealth] = useState(false);
  const [loadingVoices, setLoadingVoices] = useState(false);

  const [generationState, setGenerationState] = useState<GenerationState>('idle');
  const [statusDetail, setStatusDetail] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [audio, setAudio] = useState<GeneratedAudio | null>(null);

  const activeAbortRef = useRef<AbortController | null>(null);
  const audioUrlRef = useRef<string | null>(null);

  const wordCount = useMemo(() => {
    const trimmed = text.trim();
    return trimmed ? trimmed.split(/\s+/).length : 0;
  }, [text]);

  const charCount = text.length;
  const isOverLimit = charCount > MAX_TEXT_CHARS;

  const revokeCurrentAudioUrl = useCallback(() => {
    if (audioUrlRef.current) {
      URL.revokeObjectURL(audioUrlRef.current);
      audioUrlRef.current = null;
    }
  }, []);

  const loadBackendState = useCallback(async () => {
    setCheckingHealth(true);
    setLoadingVoices(true);
    try {
      const [healthData, voicesData] = await Promise.all([
        fetchHealth(apiBaseUrl),
        fetchVoices(apiBaseUrl),
      ]);
      setHealth(healthData);
      setVoices(voicesData.voices);
      if (voicesData.voices.length > 0) {
        writeCachedVoices(voicesData.voices);
      }
      setSelectedVoice((current) => {
        if (current && voicesData.voices.some((v) => v.id === current)) {
          return current;
        }
        if (voicesData.voices.some((v) => v.id === voicesData.default_voice)) {
          return voicesData.default_voice;
        }
        return voicesData.voices[0]?.id ?? '';
      });
      if (!healthData.model_ready && healthData.unavailable_models?.length) {
        const missing = healthData.unavailable_models
          .map((m) => `${m.id} (${m.reason}: ${m.missing_files.join(', ')})`)
          .join('; ');
        setErrorMessage(`Local voice model unavailable: ${missing}`);
      } else {
        setErrorMessage((prev) =>
          prev && prev.includes('Cannot connect to local Piper API') ? null : prev
        );
      }
    } catch (err) {
      setHealth(null);
      setErrorMessage(
        err instanceof Error ? err.message : 'Unable to reach local Piper TTS server.'
      );
    } finally {
      setCheckingHealth(false);
      setLoadingVoices(false);
    }
  }, [apiBaseUrl]);

  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  useEffect(() => {
    void loadBackendState();
    return () => {
      activeAbortRef.current?.abort();
      revokeCurrentAudioUrl();
    };
  }, [isOnline, loadBackendState, revokeCurrentAudioUrl]);

  const handleRefreshVoices = async () => {
    setLoadingVoices(true);
    try {
      const voicesData = await fetchVoices(apiBaseUrl);
      setVoices(voicesData.voices);
      if (!voicesData.voices.some((v) => v.id === selectedVoice)) {
        setSelectedVoice(voicesData.default_voice || voicesData.voices[0]?.id || '');
      }
      setErrorMessage(null);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to load local voices.');
    } finally {
      setLoadingVoices(false);
    }
  };

  const handleGenerate = async () => {
    const trimmed = text.trim();
    if (!trimmed) {
      setGenerationState('error');
      setStatusDetail('Text status: Input cannot be empty');
      setErrorMessage('Please enter some text before generating speech.');
      return;
    }
    if (isOverLimit) {
      setGenerationState('error');
      setStatusDetail('Text status: Exceeds character limit');
      setErrorMessage(
        `Text exceeds the ${MAX_TEXT_CHARS.toLocaleString()} character limit (${charCount.toLocaleString()} entered).`
      );
      return;
    }

    activeAbortRef.current?.abort();
    const controller = new AbortController();
    activeAbortRef.current = controller;

    setErrorMessage(null);
    setGenerationState('generating');
    setStatusDetail(`Synthesizing ${wordCount} word(s) at ${speed.toFixed(2)}x...`);

    try {
      const generated = await synthesizeSpeech(
        {
          text: trimmed,
          voice: selectedVoice || undefined,
          speed,
        },
        apiBaseUrl,
        controller.signal
      );

      revokeCurrentAudioUrl();
      audioUrlRef.current = generated.url;
      setAudio(generated);
      setGenerationState('ready');
      setStatusDetail(
        `WAV ready (${generated.durationSec.toFixed(2)}s audio in ${generated.generationMs} ms)`
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        setGenerationState(audio ? 'ready' : 'idle');
        setStatusDetail('Generation cancelled');
        return;
      }
      setGenerationState('error');
      setStatusDetail('Audio status: Generation failed');
      setErrorMessage(
        err instanceof Error ? err.message : 'Speech synthesis failed unexpectedly.'
      );
    } finally {
      if (activeAbortRef.current === controller) {
        activeAbortRef.current = null;
      }
    }
  };

  const handleCancelGeneration = () => {
    activeAbortRef.current?.abort();
  };

  const handleClearText = () => {
    setText('');
    setErrorMessage(null);
    if (generationState !== 'generating') {
      setGenerationState(audio ? 'ready' : 'idle');
      setStatusDetail(audio ? `WAV ready (${audio.durationSec.toFixed(2)}s)` : 'Text cleared');
    }
  };

  const handleLoadSample = () => {
    setText(SAMPLE_TEXT);
    setErrorMessage(null);
    if (generationState === 'error' || generationState === 'idle') {
      setGenerationState('idle');
      setStatusDetail('Sample text loaded');
    }
  };

  const isGenerating = generationState === 'generating';

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">
            <Volume2 size={20} />
          </div>
          <div>
            <h1 className="brand-title">Piper Local TTS</h1>
            <p className="brand-subtitle">
              100% offline CPU speech synthesis via your local FastAPI backend
            </p>
          </div>
        </div>
      </header>

      <main className="card">
        <StatusBanner
          health={health}
          checkingHealth={checkingHealth}
          isOnline={isOnline}
          generationState={generationState}
          statusDetail={statusDetail}
          errorMessage={errorMessage}
          onRefreshHealth={() => void loadBackendState()}
          onDismissError={() => setErrorMessage(null)}
        />

        <div>
          <div className="editor-header">
            <label htmlFor="tts-text-input" className="section-label">
              Text to Speak
            </label>
            <div className="editor-actions">
              <button type="button" className="icon-btn" onClick={handleLoadSample}>
                <Sparkles size={14} />
                <span>Sample</span>
              </button>
              <button
                type="button"
                className="icon-btn"
                onClick={handleClearText}
                disabled={!text}
              >
                <Trash2 size={14} />
                <span>Clear</span>
              </button>
            </div>
          </div>

          <textarea
            id="tts-text-input"
            className={`text-input ${isOverLimit ? 'invalid' : ''}`}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              if (generationState === 'idle' || generationState === 'error') {
                setStatusDetail('');
              }
            }}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !isGenerating) {
                e.preventDefault();
                void handleGenerate();
              }
            }}
            placeholder="Enter or paste text to convert into speech locally..."
            rows={7}
          />

          <div className="editor-footer">
            <span>
              {wordCount} {wordCount === 1 ? 'word' : 'words'} · Tip: Press Ctrl+Enter to
              generate
            </span>
            <span className={isOverLimit ? 'char-count-over' : ''}>
              {charCount.toLocaleString()} / {MAX_TEXT_CHARS.toLocaleString()} chars
            </span>
          </div>
        </div>

        <div className="controls-grid">
          <div className="control-group">
            <label htmlFor="voice-select" className="section-label">
              Local Voice Model
            </label>
            <div className="voice-row">
              <select
                id="voice-select"
                className="select-input"
                value={selectedVoice}
                onChange={(e) => setSelectedVoice(e.target.value)}
                disabled={loadingVoices || voices.length === 0}
              >
                {voices.length === 0 ? (
                  <option value="">
                    {loadingVoices ? 'Loading local voices...' : 'No local voices found'}
                  </option>
                ) : (
                  voices.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.id} ({v.language || 'en'}, {(v.sample_rate / 1000).toFixed(2)} kHz)
                    </option>
                  ))
                )}
              </select>
              <button
                type="button"
                className="icon-btn"
                onClick={() => void handleRefreshVoices()}
                disabled={loadingVoices}
                aria-label="Refresh voice list"
                title="Refresh local voices"
              >
                <RefreshCw size={15} className={loadingVoices ? 'spin' : ''} />
              </button>
              <button
                type="button"
                className="icon-btn"
                onClick={async () => {
                  try {
                    const cleared = await clearAudioCache(apiBaseUrl);
                    setStatusDetail(
                      `Cleared ${cleared.cleared_disk_entries} disk / ${cleared.cleared_memory_entries} RAM cached audio clip(s)`
                    );
                  } catch (err) {
                    setErrorMessage(
                      err instanceof Error ? err.message : 'Failed to clear cached audio.'
                    );
                  }
                }}
                aria-label="Purge stored audio"
                title="Purge cached audio files"
              >
                <Trash2 size={15} />
              </button>
            </div>
          </div>

          <div className="control-group">
            <div className="speed-header">
              <label htmlFor="speed-slider" className="section-label">
                Speech Speed
              </label>
              <span className="speed-badge" data-testid="speed-value">
                {speed.toFixed(2)}x
              </span>
            </div>
            <input
              id="speed-slider"
              type="range"
              className="range-input"
              min={0.5}
              max={2.0}
              step={0.05}
              value={speed}
              onChange={(e) => setSpeed(Number(e.target.value))}
            />
            <div className="preset-row" aria-label="Speech speed presets">
              {SPEED_PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  className={`preset-btn ${Math.abs(speed - preset) < 0.01 ? 'active' : ''}`}
                  onClick={() => setSpeed(preset)}
                >
                  {preset.toFixed(2).replace(/\.00$/, '.0')}x
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="primary-actions">
          <button
            type="button"
            className="btn-primary"
            onClick={() => void handleGenerate()}
            disabled={isGenerating}
          >
            {isGenerating ? (
              <>
                <Loader2 size={18} className="spin" />
                <span>Generating Speech...</span>
              </>
            ) : (
              <>
                <Volume2 size={18} />
                <span>Generate Speech</span>
              </>
            )}
          </button>

          {isGenerating ? (
            <button
              type="button"
              className="btn-secondary"
              onClick={handleCancelGeneration}
              aria-label="Cancel generation"
            >
              <XCircle size={17} />
              <span>Cancel</span>
            </button>
          ) : null}
        </div>

        <AudioPlayer
          audio={audio}
          onPlaybackStatusChange={(nextStatus) => {
            setGenerationState(nextStatus);
            setStatusDetail('');
          }}
          onPlaybackError={(msg) => {
            setGenerationState('error');
            setErrorMessage(msg);
          }}
        />
      </main>
    </div>
  );
}

export default App;
