import {
  Download,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Square,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { GeneratedAudio } from '../api/piperClient';

export interface AudioPlayerProps {
  audio: GeneratedAudio | null;
  onPlaybackStatusChange?: (status: 'ready' | 'playing' | 'paused' | 'stopped') => void;
  onPlaybackError?: (message: string) => void;
}

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) {
    return '0:00';
  }
  const whole = Math.floor(seconds);
  const mins = Math.floor(whole / 60);
  const secs = whole % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export function AudioPlayer({
  audio,
  onPlaybackStatusChange,
  onPlaybackError,
}: AudioPlayerProps) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);

  useEffect(() => {
    setIsPlaying(false);
    setCurrentTime(0);
    setDuration(audio?.durationSec ?? 0);

    const el = audioRef.current;
    if (el) {
      el.pause();
      el.currentTime = 0;
    }
  }, [audio?.url, audio?.durationSec]);

  const handleTogglePlay = async () => {
    const el = audioRef.current;
    if (!el || !audio) {
      return;
    }

    if (isPlaying) {
      el.pause();
      setIsPlaying(false);
      onPlaybackStatusChange?.('paused');
      return;
    }

    try {
      await el.play();
      setIsPlaying(true);
      onPlaybackStatusChange?.('playing');
    } catch {
      setIsPlaying(false);
      onPlaybackError?.('Browser prevented audio playback. Click Play again to start audio.');
    }
  };

  const handleStop = () => {
    const el = audioRef.current;
    if (!el || !audio) {
      return;
    }
    el.pause();
    el.currentTime = 0;
    setCurrentTime(0);
    setIsPlaying(false);
    onPlaybackStatusChange?.('stopped');
  };

  const handleSeek = (nextTime: number) => {
    const el = audioRef.current;
    if (!el || !audio) {
      return;
    }
    const maxDuration = duration > 0 ? duration : audio.durationSec;
    const clamped = Math.max(0, Math.min(nextTime, maxDuration));
    el.currentTime = clamped;
    setCurrentTime(clamped);
  };

  const handleToggleMute = () => {
    const el = audioRef.current;
    const nextMuted = !isMuted;
    setIsMuted(nextMuted);
    if (el) {
      el.muted = nextMuted;
    }
  };

  const handleDownload = () => {
    if (!audio) {
      return;
    }
    const link = document.createElement('a');
    link.href = audio.url;
    link.download = audio.filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  const totalDuration = duration > 0 ? duration : audio?.durationSec ?? 0;

  return (
    <section className="player-card" aria-label="Audio playback controls">
      <audio
        ref={audioRef}
        src={audio?.url}
        preload="metadata"
        muted={isMuted}
        onLoadedMetadata={(e) => {
          const mediaDuration = e.currentTarget.duration;
          if (Number.isFinite(mediaDuration) && mediaDuration > 0) {
            setDuration(mediaDuration);
          }
        }}
        onTimeUpdate={(e) => {
          setCurrentTime(e.currentTarget.currentTime);
        }}
        onEnded={() => {
          setIsPlaying(false);
          setCurrentTime(0);
          onPlaybackStatusChange?.('stopped');
        }}
        onError={() => {
          setIsPlaying(false);
          onPlaybackError?.('Failed to decode generated WAV audio in browser.');
        }}
      />

      <div className="player-top">
        <div className="player-controls">
          <button
            type="button"
            className="btn-primary"
            onClick={() => void handleTogglePlay()}
            disabled={!audio}
            aria-label={isPlaying ? 'Pause audio' : 'Play audio'}
          >
            {isPlaying ? <Pause size={17} /> : <Play size={17} />}
            <span>{isPlaying ? 'Pause' : 'Play'}</span>
          </button>

          <button
            type="button"
            className="icon-btn"
            onClick={handleStop}
            disabled={!audio}
            aria-label="Stop audio"
            title="Stop and rewind"
          >
            <Square size={15} />
            <span>Stop</span>
          </button>

          <button
            type="button"
            className="icon-btn"
            onClick={() => handleSeek(currentTime - 5)}
            disabled={!audio}
            aria-label="Rewind 5 seconds"
            title="Back 5s"
          >
            <RotateCcw size={15} />
            <span>-5s</span>
          </button>

          <button
            type="button"
            className="icon-btn"
            onClick={() => handleSeek(currentTime + 5)}
            disabled={!audio}
            aria-label="Forward 5 seconds"
            title="Forward 5s"
          >
            <RotateCw size={15} />
            <span>+5s</span>
          </button>

          <button
            type="button"
            className="icon-btn"
            onClick={handleToggleMute}
            disabled={!audio}
            aria-label={isMuted ? 'Unmute audio' : 'Mute audio'}
            title={isMuted ? 'Unmute' : 'Mute'}
          >
            {isMuted ? <VolumeX size={16} /> : <Volume2 size={16} />}
          </button>
        </div>

        <button
          type="button"
          className="btn-secondary"
          onClick={handleDownload}
          disabled={!audio}
          aria-label="Download WAV"
        >
          <Download size={16} />
          <span>Download WAV</span>
        </button>
      </div>

      <div className="player-timeline">
        <span className="time-label" data-testid="audio-current-time">
          {formatTime(currentTime)}
        </span>
        <input
          type="range"
          className="range-input"
          aria-label="Audio timeline"
          min={0}
          max={totalDuration > 0 ? totalDuration : 1}
          step={0.05}
          value={Math.min(currentTime, totalDuration > 0 ? totalDuration : 1)}
          disabled={!audio}
          onChange={(e) => handleSeek(Number(e.target.value))}
        />
        <span className="time-label" data-testid="audio-total-time">
          {formatTime(totalDuration)}
        </span>
      </div>

      <div className="meta-strip">
        {audio ? (
          <>
            <span>Voice: {audio.voiceId}</span>
            <span>Speed: {audio.speed.toFixed(2)}x</span>
            <span>Rate: {audio.sampleRate} Hz</span>
            <span>Size: {(audio.sizeBytes / 1024).toFixed(1)} KB</span>
            <span>Generated in {audio.generationMs} ms</span>
          </>
        ) : (
          <span>No WAV generated yet. Enter text and click Generate Speech.</span>
        )}
      </div>
    </section>
  );
}
