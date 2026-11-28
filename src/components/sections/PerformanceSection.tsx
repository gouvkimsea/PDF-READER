import React, { useEffect, useState } from 'react';
import { Activity, RefreshCw, RotateCcw, StopCircle } from 'lucide-react';
import { formatBytes } from '../../lib/formatUtils';
import type { PrefetchQueueStats } from '../../lib/tts/prefetchQueue';
import type { PiperBackendMetrics, PiperLatencySample } from '../../types';

interface ClientTelemetrySnapshot {
  totalRequests: number;
  cacheHits: number;
  cacheMisses: number;
  corruptionsDetected: number;
  totalFailures: number;
  cacheHitRatePercent: number;
  avgSynthMs: number;
  avgRtf: number;
  totalGeneratedAudioSec: number;
  charsPerSec: number;
  activeInflightRequests: number;
  recentSamples: PiperLatencySample[];
}

interface PerformanceSectionProps {
  piperAvailable: boolean;
  selectedVoiceId: string;
  activeFrontendTasks: number;
  appStartedAt: number;
  estimatedQueueRemainingSec: number;
  historyTotalAudioSec: number;
  backendMetrics: PiperBackendMetrics | null;
  clientTelemetry: ClientTelemetrySnapshot;
  prefetchStats: PrefetchQueueStats;
  localCacheBytes: number;
  localCacheCount: number;
  refreshing: boolean;
  autoRefresh: boolean;
  onToggleAutoRefresh: (enabled: boolean) => void;
  onRefresh: () => void;
  onResetCounters: () => void;
  onCancelPrefetches: () => void;
}

function formatUptime(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hrs > 0) return `${hrs}h ${mins}m ${secs}s`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

function formatAudioDuration(totalSec: number): string {
  if (!Number.isFinite(totalSec) || totalSec <= 0) return '0.0s';
  if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = Math.round(totalSec % 60);
  return `${mins}m ${secs}s`;
}

function MetricKindBadge({ kind }: { kind: 'measured' | 'estimated' }) {
  return (
    <span
      className={`inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide ${
        kind === 'measured'
          ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
          : 'bg-amber-50 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300'
      }`}
    >
      {kind}
    </span>
  );
}

function readBrowserHeapMb(): number | null {
  if (typeof performance === 'undefined') return null;
  const mem = (performance as Performance & { memory?: { usedJSHeapSize?: number } }).memory;
  if (mem && typeof mem.usedJSHeapSize === 'number' && mem.usedJSHeapSize > 0) {
    return Number((mem.usedJSHeapSize / (1024 * 1024)).toFixed(1));
  }
  return null;
}

export function PerformanceSection({
  piperAvailable,
  selectedVoiceId,
  activeFrontendTasks,
  appStartedAt,
  estimatedQueueRemainingSec,
  historyTotalAudioSec,
  backendMetrics,
  clientTelemetry,
  prefetchStats,
  localCacheBytes,
  localCacheCount,
  refreshing,
  autoRefresh,
  onToggleAutoRefresh,
  onRefresh,
  onResetCounters,
  onCancelPrefetches,
}: PerformanceSectionProps) {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const appSessionUptimeSec = Math.max(0, (nowMs - appStartedAt) / 1000);
  const samples = clientTelemetry.recentSamples.slice(0, 14);
  const maxSampleMs = Math.max(100, ...samples.map((s) => s.synthMs));

  const backendHasSpeed =
    Boolean(backendMetrics) && backendMetrics!.speed_metric_kind === 'measured';
  const clientHasSpeed = clientTelemetry.avgRtf > 0;
  const speedKind: 'measured' | 'estimated' =
    backendHasSpeed || clientHasSpeed ? 'measured' : 'estimated';

  const displayRtf = backendHasSpeed
    ? backendMetrics!.avg_rtf
    : clientHasSpeed
      ? clientTelemetry.avgRtf
      : (backendMetrics?.avg_rtf ?? 0.18);

  const displayRealtimeX = backendHasSpeed
    ? backendMetrics!.generation_speed_realtime_x
    : clientHasSpeed
      ? Number((1 / Math.max(0.01, clientTelemetry.avgRtf)).toFixed(2))
      : (backendMetrics?.generation_speed_realtime_x ?? 5.5);

  const displayCharsPerSec = backendHasSpeed
    ? backendMetrics!.generation_speed_chars_per_sec
    : clientTelemetry.charsPerSec > 0
      ? clientTelemetry.charsPerSec
      : (backendMetrics?.generation_speed_chars_per_sec ?? 85);

  const currentVoice = backendMetrics?.current_voice || selectedVoiceId || 'en_US-lessac-medium';

  const modelStatusLabel = !piperAvailable
    ? 'Offline'
    : backendMetrics?.model_loading_status === 'ready'
      ? 'Loaded in RAM'
      : backendMetrics?.model_loading_status === 'loading'
        ? 'Loading Model'
        : backendMetrics?.model_loading_status === 'error'
          ? 'Load Error'
          : 'Unloaded (Standby)';

  const activeTasksCount =
    (backendMetrics?.active_inferences ?? 0) +
    (prefetchStats.running ? 1 : 0) +
    Math.max(activeFrontendTasks, clientTelemetry.activeInflightRequests > 0 ? 1 : 0);

  const totalQueueLength = (backendMetrics?.queued_requests ?? 0) + prefetchStats.queued;

  const backendCacheBytes = backendMetrics
    ? backendMetrics.audio_cache.memory_bytes + backendMetrics.audio_cache.disk_bytes
    : 0;
  const totalCacheBytes = localCacheBytes + backendCacheBytes;

  const backendTotalAudioSec = backendMetrics?.total_audio_sec ?? 0;
  const totalGeneratedAudioSec = Math.max(
    backendTotalAudioSec,
    clientTelemetry.totalGeneratedAudioSec,
    historyTotalAudioSec
  );

  const browserHeapMb = readBrowserHeapMb();
  const cpuKind: 'measured' | 'estimated' =
    backendMetrics?.cpu_metric_kind === 'measured' ? 'measured' : 'estimated';
  const ramKind: 'measured' | 'estimated' =
    backendMetrics?.ram_metric_kind === 'measured' || browserHeapMb !== null
      ? 'measured'
      : 'estimated';

  return (
    <div className="mx-auto flex h-full w-full max-w-5xl flex-col gap-5 px-4 py-6 sm:px-8 sm:py-8">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-semibold tracking-tight text-slate-950 dark:text-white">
            Performance Monitoring
          </h1>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
            Lightweight OS &amp; ONNX runtime telemetry with zero background inference overhead.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300">
            <input
              type="checkbox"
              checked={autoRefresh}
              onChange={(e) => onToggleAutoRefresh(e.target.checked)}
              className="accent-blue-600"
            />
            <span>Poll 5s</span>
          </label>

          <button
            type="button"
            onClick={onRefresh}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>

          <button
            type="button"
            onClick={onResetCounters}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            <span>Reset Client</span>
          </button>
        </div>
      </div>

      {/* Measured vs Estimated Legend */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs text-slate-600 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
        <span className="flex items-center gap-1.5">
          <MetricKindBadge kind="measured" />
          <span>Direct OS kernel, ONNX session, cache byte, and synthesis clock counters</span>
        </span>
        <span className="flex items-center gap-1.5">
          <MetricKindBadge kind="estimated" />
          <span>Baseline heuristics or remaining-queue duration projections</span>
        </span>
      </div>

      {/* Compact Structured Metrics Grid (all 11 metrics, zero clutter) */}
      <section
        aria-label="Runtime telemetry metrics"
        className="grid grid-cols-1 gap-px overflow-hidden rounded-xl border border-slate-200 bg-slate-200 sm:grid-cols-2 lg:grid-cols-3 dark:border-slate-800 dark:bg-slate-800"
      >
        {/* 1. CPU Usage */}
        <div className="bg-white p-4 dark:bg-slate-900">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">CPU Usage</span>
            <MetricKindBadge kind={cpuKind} />
          </div>
          <div className="mt-1.5 font-mono text-xl font-semibold text-slate-950 tabular-nums dark:text-white">
            {backendMetrics ? `${backendMetrics.process_cpu_percent.toFixed(1)}%` : '0.0%'}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            {backendMetrics
              ? `${backendMetrics.intra_op_threads} ONNX threads / ${backendMetrics.cpu_count} logical CPUs`
              : 'Piper CPU server offline'}
          </div>
        </div>

        {/* 2. RAM Usage */}
        <div className="bg-white p-4 dark:bg-slate-900">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">RAM Usage</span>
            <MetricKindBadge kind={ramKind} />
          </div>
          <div className="mt-1.5 font-mono text-xl font-semibold text-slate-950 tabular-nums dark:text-white">
            {backendMetrics
              ? `${backendMetrics.process_rss_mb.toFixed(1)} MB`
              : browserHeapMb !== null
                ? `${browserHeapMb} MB`
                : '—'}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            {backendMetrics && backendMetrics.system_total_ram_mb > 0
              ? `System ${(backendMetrics.system_total_ram_mb / 1024).toFixed(1)} GB (${backendMetrics.system_ram_used_percent.toFixed(0)}% used)`
              : browserHeapMb !== null
                ? `Browser JS Heap ${browserHeapMb} MB`
                : 'OS memory counters unavailable'}
          </div>
        </div>

        {/* 3 & 4. Current Voice Model & Model Loading Status */}
        <div className="bg-white p-4 dark:bg-slate-900">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
              Voice Model &amp; Status
            </span>
            <MetricKindBadge kind="measured" />
          </div>
          <div className="mt-1.5 truncate font-mono text-base font-semibold text-slate-950 dark:text-white">
            {currentVoice}
          </div>
          <div className="mt-1 flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
            <span
              className={`h-2 w-2 rounded-full ${
                modelStatusLabel === 'Loaded in RAM'
                  ? 'bg-emerald-500'
                  : modelStatusLabel === 'Loading Model'
                    ? 'bg-blue-500'
                    : modelStatusLabel === 'Load Error' || modelStatusLabel === 'Offline'
                      ? 'bg-red-500'
                      : 'bg-amber-500'
              }`}
            />
            <span>{modelStatusLabel}</span>
            {backendMetrics && (
              <span>· {backendMetrics.cached_models_loaded} cached</span>
            )}
          </div>
        </div>

        {/* 5. Active Generation Tasks */}
        <div className="bg-white p-4 dark:bg-slate-900">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
              Active Generation Tasks
            </span>
            <MetricKindBadge kind="measured" />
          </div>
          <div className="mt-1.5 font-mono text-xl font-semibold text-slate-950 tabular-nums dark:text-white">
            {activeTasksCount}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Server {backendMetrics?.active_inferences ?? 0} active · Prefetch{' '}
            {prefetchStats.running ? 'running' : 'idle'}
          </div>
        </div>

        {/* 6. Queue Length */}
        <div className="bg-white p-4 dark:bg-slate-900">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
              Queue Length
            </span>
            <MetricKindBadge kind="measured" />
          </div>
          <div className="mt-1.5 font-mono text-xl font-semibold text-slate-950 tabular-nums dark:text-white">
            {totalQueueLength}
          </div>
          <div className="mt-1 flex items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
            <span>
              Worker {backendMetrics?.queued_requests ?? 0} · Prefetch {prefetchStats.queued}
            </span>
            {(prefetchStats.queued > 0 || prefetchStats.running) && (
              <button
                type="button"
                onClick={onCancelPrefetches}
                className="inline-flex items-center gap-1 text-blue-600 hover:underline dark:text-blue-400"
              >
                <StopCircle className="h-3 w-3" />
                <span>Cancel</span>
              </button>
            )}
          </div>
        </div>

        {/* 7. Generation Speed */}
        <div className="bg-white p-4 dark:bg-slate-900">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
              Generation Speed
            </span>
            <MetricKindBadge kind={speedKind} />
          </div>
          <div className="mt-1.5 font-mono text-xl font-semibold text-slate-950 tabular-nums dark:text-white">
            {displayRealtimeX.toFixed(1)}x realtime
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            ~{displayCharsPerSec.toFixed(0)} chars/sec
            {speedKind === 'estimated' ? ' (CPU baseline)' : ''}
          </div>
        </div>

        {/* 8. Real-Time Factor */}
        <div className="bg-white p-4 dark:bg-slate-900">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
              Real-Time Factor (RTF)
            </span>
            <MetricKindBadge kind={speedKind} />
          </div>
          <div className="mt-1.5 font-mono text-xl font-semibold text-slate-950 tabular-nums dark:text-white">
            {displayRtf.toFixed(3)}x
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            {backendMetrics && backendMetrics.last_synthesis_ms > 0
              ? `Last run ${backendMetrics.last_synthesis_ms.toFixed(0)} ms (RTF ${backendMetrics.last_rtf.toFixed(3)}x)`
              : speedKind === 'measured'
                ? `Avg ${clientTelemetry.avgSynthMs} ms synthesis`
                : 'Estimated baseline before first synthesis'}
          </div>
        </div>

        {/* 9. Audio Cache Size */}
        <div className="bg-white p-4 dark:bg-slate-900">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
              Audio Cache Size
            </span>
            <MetricKindBadge kind="measured" />
          </div>
          <div className="mt-1.5 font-mono text-xl font-semibold text-slate-950 tabular-nums dark:text-white">
            {formatBytes(totalCacheBytes)}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Browser {formatBytes(localCacheBytes)} ({localCacheCount}) · Server{' '}
            {formatBytes(backendCacheBytes)}
          </div>
        </div>

        {/* 10. Total Generated Audio */}
        <div className="bg-white p-4 dark:bg-slate-900">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
              Total Generated Audio
            </span>
            <MetricKindBadge kind="measured" />
          </div>
          <div className="mt-1.5 font-mono text-xl font-semibold text-slate-950 tabular-nums dark:text-white">
            {formatAudioDuration(totalGeneratedAudioSec)}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            {backendMetrics ? `${backendMetrics.total_syntheses} server runs · ` : ''}
            {clientTelemetry.cacheHitRatePercent}% cache hit rate
          </div>
        </div>

        {/* 11. Application Uptime */}
        <div className="bg-white p-4 dark:bg-slate-900">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
              Application Uptime
            </span>
            <MetricKindBadge kind="measured" />
          </div>
          <div className="mt-1.5 font-mono text-xl font-semibold text-slate-950 tabular-nums dark:text-white">
            {backendMetrics ? formatUptime(backendMetrics.uptime_sec) : formatUptime(appSessionUptimeSec)}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            {backendMetrics
              ? `Backend ${formatUptime(backendMetrics.uptime_sec)} · UI ${formatUptime(appSessionUptimeSec)}`
              : `Web session ${formatUptime(appSessionUptimeSec)}`}
          </div>
        </div>

        {/* Explicit Estimated Projection Tile (contrast clearly with Measured counters) */}
        <div className="bg-white p-4 sm:col-span-2 dark:bg-slate-900">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
              PDF Queue Audio Projection
            </span>
            <MetricKindBadge kind="estimated" />
          </div>
          <div className="mt-1.5 font-mono text-xl font-semibold text-slate-950 tabular-nums dark:text-white">
            {estimatedQueueRemainingSec > 0
              ? `~${formatAudioDuration(estimatedQueueRemainingSec)} remaining`
              : 'No active PDF queue'}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Computed from unread word counts and playback speed; replaces with measured duration as segments synthesize.
          </div>
        </div>
      </section>

      {/* Latency Timeline Chart & Recent Samples */}
      <section className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-slate-950 dark:text-white">
            Recent Synthesis Latency History
          </h2>
          <MetricKindBadge kind="measured" />
        </div>

        {samples.length > 0 ? (
          <div className="mt-4 space-y-4">
            <div
              className="flex h-24 items-end gap-1.5 border-b border-slate-100 pb-2 dark:border-slate-800"
              aria-label="Recent synthesis latency bar chart"
            >
              {samples
                .slice()
                .reverse()
                .map((s) => {
                  const pct = Math.max(8, Math.round((s.synthMs / maxSampleMs) * 100));
                  return (
                    <div
                      key={s.id}
                      title={`${s.textPreview} — ${s.synthMs} ms (${s.rtf}x RTF)`}
                      className="flex h-full flex-1 flex-col items-center justify-end"
                    >
                      <div
                        className="w-full max-w-[32px] rounded-t bg-blue-600/85 dark:bg-blue-500"
                        style={{ height: `${pct}%` }}
                      />
                    </div>
                  );
                })}
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="text-slate-500 dark:text-slate-400">
                  <tr className="border-b border-slate-100 dark:border-slate-800">
                    <th className="py-2 pr-3 font-medium">Passage</th>
                    <th className="py-2 pr-3 font-medium">Voice</th>
                    <th className="py-2 pr-3 font-medium">Synth Time</th>
                    <th className="py-2 pr-3 font-medium">Audio</th>
                    <th className="py-2 font-medium">RTF</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {samples.map((s) => (
                    <tr key={s.id}>
                      <td className="max-w-[260px] truncate py-2 pr-3 text-slate-800 dark:text-slate-200">
                        {s.textPreview}
                      </td>
                      <td className="py-2 pr-3 font-mono text-slate-500 dark:text-slate-400">
                        {s.voiceId}
                      </td>
                      <td className="py-2 pr-3 font-mono tabular-nums text-slate-900 dark:text-slate-100">
                        {s.synthMs} ms
                      </td>
                      <td className="py-2 pr-3 font-mono tabular-nums text-slate-500 dark:text-slate-400">
                        {(s.audioDurationMs / 1000).toFixed(2)}s
                      </td>
                      <td className="py-2 font-mono tabular-nums text-slate-700 dark:text-slate-300">
                        {s.rtf.toFixed(3)}x
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : (
          <div className="mt-4 rounded-lg border border-dashed border-slate-200 px-4 py-8 text-center text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
            <Activity className="mx-auto mb-2 h-5 w-5 opacity-50" />
            <p>
              No fresh synthesis runs recorded in this browser session yet. Generate speech in Text-to-Speech or PDF Reader to measure CPU latency and RTF.
            </p>
          </div>
        )}
      </section>
    </div>
  );
}
