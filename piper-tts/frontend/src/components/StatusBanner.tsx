import { AlertCircle, CheckCircle2, Cpu, Loader2, RefreshCw, Wifi, WifiOff, X } from 'lucide-react';
import type { HealthResponse } from '../api/piperClient';

export type GenerationState =
  | 'idle'
  | 'generating'
  | 'ready'
  | 'playing'
  | 'paused'
  | 'stopped'
  | 'error';

export interface StatusBannerProps {
  health: HealthResponse | null;
  checkingHealth: boolean;
  isOnline: boolean;
  generationState: GenerationState;
  statusDetail: string;
  errorMessage: string | null;
  onRefreshHealth: () => void;
  onDismissError: () => void;
}

const GENERATION_LABELS: Record<GenerationState, string> = {
  idle: 'Text status: Ready for input',
  generating: 'Audio status: Synthesizing locally...',
  ready: 'Audio status: WAV ready',
  playing: 'Audio status: Playing',
  paused: 'Audio status: Paused',
  stopped: 'Audio status: Stopped',
  error: 'Audio status: Generation failed',
};

export function StatusBanner({
  health,
  checkingHealth,
  isOnline,
  generationState,
  statusDetail,
  errorMessage,
  onRefreshHealth,
  onDismissError,
}: StatusBannerProps) {
  const backendOnline = Boolean(health && health.status === 'ok' && health.model_ready);
  const missingVoiceNote =
    health && !health.model_ready && health.unavailable_models?.length
      ? ` (${health.unavailable_models.map((m) => `${m.id}: ${m.reason}`).join(', ')})`
      : '';
  const backendLabel = checkingHealth
    ? 'Checking local API...'
    : backendOnline
      ? `Offline CPU Ready (${health?.provider ?? 'CPU'})`
      : health
        ? `Backend Degraded${missingVoiceNote || ' (check local voice model)'}`
        : 'Backend Disconnected';

  const genTone =
    generationState === 'generating'
      ? 'busy'
      : generationState === 'error'
        ? 'error'
        : generationState === 'ready' || generationState === 'playing'
          ? 'ok'
          : '';

  return (
    <>
      <div className="status-row">
        <span
          className={`status-pill ${checkingHealth ? 'busy' : backendOnline ? 'ok' : 'error'}`}
          data-testid="backend-status"
        >
          {checkingHealth ? (
            <Loader2 size={14} className="spin" />
          ) : backendOnline ? (
            <Cpu size={14} />
          ) : (
            <AlertCircle size={14} />
          )}
          <span>{backendLabel}</span>
        </span>

        <span
          className={`status-pill ${isOnline ? '' : backendOnline ? 'ok' : 'busy'}`}
          data-testid="network-offline-indicator"
        >
          {isOnline ? <Wifi size={14} /> : <WifiOff size={14} />}
          <span>
            {isOnline
              ? 'Network: Online (Local CPU Only)'
              : 'Network: Offline (Local TTS Active)'}
          </span>
        </span>

        <span className={`status-pill ${genTone}`} data-testid="generation-status">
          {generationState === 'generating' ? (
            <Loader2 size={14} className="spin" />
          ) : generationState === 'ready' || generationState === 'playing' ? (
            <CheckCircle2 size={14} />
          ) : null}
          <span>{statusDetail || GENERATION_LABELS[generationState]}</span>
        </span>

        <button
          type="button"
          className="icon-btn"
          onClick={onRefreshHealth}
          disabled={checkingHealth}
          aria-label="Check backend health"
        >
          <RefreshCw size={14} className={checkingHealth ? 'spin' : ''} />
          <span>Check Connection</span>
        </button>
      </div>

      {errorMessage ? (
        <div className="alert-error" role="alert">
          <div className="alert-content">
            <AlertCircle size={18} style={{ flexShrink: 0, marginTop: 2 }} />
            <span>{errorMessage}</span>
          </div>
          <button
            type="button"
            className="alert-dismiss"
            onClick={onDismissError}
            aria-label="Dismiss error"
          >
            <X size={16} />
          </button>
        </div>
      ) : null}
    </>
  );
}
