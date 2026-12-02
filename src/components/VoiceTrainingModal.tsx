import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Download,
  FileAudio,
  Play,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Upload,
  X,
} from 'lucide-react';
import { triggerBlobDownload } from '../lib/audioLibraryUtils';
import type { PiperVoiceOption, PiperVoiceValidationResult } from '../types';
import type {
  PiperVoiceEngine,
  TrainingHardwareInfo,
  TrainingJobInfo,
  TrainingProjectSummary,
} from '../lib/tts/piperVoiceEngine';

interface VoiceTrainingModalProps {
  open: boolean;
  piperEngine: PiperVoiceEngine;
  installedVoices: PiperVoiceOption[];
  onClose: () => void;
  onVoiceActivated: () => Promise<void> | void;
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function VoiceTrainingModal({
  open,
  piperEngine,
  installedVoices,
  onClose,
  onVoiceActivated,
}: VoiceTrainingModalProps) {
  const [hardware, setHardware] = useState<TrainingHardwareInfo | null>(null);
  const [projects, setProjects] = useState<TrainingProjectSummary[]>([]);
  const [activeProject, setActiveProject] = useState<TrainingProjectSummary | null>(null);
  const [stagedVoices, setStagedVoices] = useState<PiperVoiceValidationResult[]>([]);
  const [activeJob, setActiveJob] = useState<TrainingJobInfo | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Create project fields
  const [newProjectId, setNewProjectId] = useState('custom-voice-1');
  const [speakerName, setSpeakerName] = useState('Self Speaker');
  const [baseVoiceId, setBaseVoiceId] = useState(
    installedVoices[0]?.id ?? 'en_US-lessac-medium'
  );
  const [languageCode, setLanguageCode] = useState('en_US');

  // Consent & license form
  const [consentConfirmed, setConsentConfirmed] = useState(false);
  const [consentStatement, setConsentStatement] = useState(
    'I confirm that I am the speaker (or hold explicit signed written consent from the speaker) authorizing local offline voice model fine-tuning.'
  );
  const [datasetLicense, setDatasetLicense] = useState('Proprietary-Self-Recorded');
  const [baseModelLicense, setBaseModelLicense] = useState('MIT');
  const [licenseConfirmed, setLicenseConfirmed] = useState(false);

  // Recording & transcript upload
  const [clipTranscript, setClipTranscript] = useState('');
  const [selectedWavFile, setSelectedWavFile] = useState<File | null>(null);
  const [metadataCsvText, setMetadataCsvText] = useState('');

  // Fine-tune / Staged preview
  const [outputVoiceId, setOutputVoiceId] = useState('en_US-custom-medium');
  const [previewText, setPreviewText] = useState(
    'Hello! Testing my custom trained local Piper voice before activating it.'
  );

  // External trained model import
  const [importVoiceId, setImportVoiceId] = useState('en_US-custom_gpu-medium');
  const [importOnnxFile, setImportOnnxFile] = useState<File | null>(null);
  const [importConfigFile, setImportConfigFile] = useState<File | null>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const previewUrlRef = useRef<string | null>(null);

  const cleanupPreviewAudio = useCallback(() => {
    if (previewAudioRef.current) {
      previewAudioRef.current.pause();
      previewAudioRef.current.src = '';
      previewAudioRef.current = null;
    }
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
  }, []);

  const loadWorkspace = useCallback(async () => {
    setErrorMessage(null);
    try {
      const [hw, projList, stagedList] = await Promise.all([
        piperEngine.fetchTrainingHardware(),
        piperEngine.listTrainingProjects(),
        piperEngine.listStagedTrainedModels(),
      ]);
      setHardware(hw);
      setProjects(projList);
      setStagedVoices(stagedList);
      if (projList.length > 0 && !activeProject) {
        setActiveProject(projList[0]);
      }
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Unable to reach local Piper training backend.'
      );
    }
  }, [activeProject, piperEngine]);

  useEffect(() => {
    if (open) {
      void loadWorkspace();
    } else {
      cleanupPreviewAudio();
    }
    return cleanupPreviewAudio;
  }, [open, loadWorkspace, cleanupPreviewAudio]);

  if (!open) return null;

  const handleCreateProject = async () => {
    setBusy(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const created = await piperEngine.createTrainingProject({
        projectId: newProjectId.trim(),
        speakerName: speakerName.trim(),
        baseVoiceId,
        languageCode,
      });
      setActiveProject(created);
      setProjects((prev) => [created, ...prev.filter((p) => p.project_id !== created.project_id)]);
      setStatusMessage(`Created dataset project '${created.project_id}'.`);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to create project.');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveConsent = async () => {
    if (!activeProject) return;
    setBusy(true);
    setErrorMessage(null);
    try {
      const updated = await piperEngine.setTrainingConsent(activeProject.project_id, {
        speakerName,
        speakerConsentConfirmed: consentConfirmed,
        consentStatement,
        datasetLicense,
        baseModelLicense,
        licenseVerifiedConfirmed: licenseConfirmed,
      });
      setActiveProject(updated);
      setStatusMessage('Speaker consent and license attestation verified and recorded locally.');
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Consent verification failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleImportRecording = async () => {
    if (!activeProject) return;
    if (selectedWavFile) {
      if (!selectedWavFile.name.toLowerCase().endsWith('.wav')) {
        setErrorMessage('Recording audio file must have a .wav extension.');
        return;
      }
      if (selectedWavFile.size <= 0 || selectedWavFile.size > 20 * 1024 * 1024) {
        setErrorMessage('WAV recording file must be between 1 byte and 20 MB.');
        return;
      }
    }
    if (metadataCsvText.length > 500_000) {
      setErrorMessage('Metadata CSV text exceeds the 500,000 character limit.');
      return;
    }
    setBusy(true);
    setErrorMessage(null);
    try {
      const recordings: Array<{ filename: string; wav_base64: string; transcript: string }> = [];
      if (selectedWavFile) {
        const buf = await selectedWavFile.arrayBuffer();
        recordings.push({
          filename: selectedWavFile.name,
          wav_base64: arrayBufferToBase64(buf),
          transcript: clipTranscript.trim(),
        });
      }
      const updated = await piperEngine.importTrainingRecordings(
        activeProject.project_id,
        recordings,
        metadataCsvText.trim() || undefined
      );
      setActiveProject(updated);
      setSelectedWavFile(null);
      setClipTranscript('');
      setStatusMessage(
        `Dataset updated: ${updated.valid_clips} valid clip(s), ${updated.invalid_clips} issue(s).`
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to import WAV recording.');
    } finally {
      setBusy(false);
    }
  };

  const handleSplitDataset = async () => {
    if (!activeProject) return;
    setBusy(true);
    setErrorMessage(null);
    try {
      const updated = await piperEngine.splitTrainingDataset(activeProject.project_id, 0.85, 42);
      setActiveProject(updated);
      setStatusMessage(
        `Generated train (${updated.train_count}) and validation (${updated.val_count}) manifests.`
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to split dataset.');
    } finally {
      setBusy(false);
    }
  };

  const handleExportBundle = async () => {
    if (!activeProject) return;
    setBusy(true);
    setErrorMessage(null);
    try {
      const blob = await piperEngine.downloadTrainingBundle(activeProject.project_id);
      triggerBlobDownload(blob, `${activeProject.project_id}-piper-bundle.zip`, '.zip');
      setStatusMessage('Exported portable GPU fine-tuning dataset bundle (.zip).');
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to export training bundle.');
    } finally {
      setBusy(false);
    }
  };

  const handleStartTraining = async () => {
    if (!activeProject) return;
    setBusy(true);
    setErrorMessage(null);
    try {
      const job = await piperEngine.startFineTuning(activeProject.project_id, {
        outputVoiceId: outputVoiceId.trim(),
        epochs: 25,
        batchSize: 8,
      });
      setActiveJob(job);
      setStatusMessage(`Started fine-tuning job ${job.job_id} (${job.status}).`);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Training blocked.');
    } finally {
      setBusy(false);
    }
  };

  const handleImportStagedModel = async () => {
    if (!importOnnxFile || !importConfigFile) {
      setErrorMessage('Select both trained .onnx weights and .onnx.json config files.');
      return;
    }
    if (!importOnnxFile.name.toLowerCase().endsWith('.onnx')) {
      setErrorMessage('Weights file must have a .onnx extension.');
      return;
    }
    if (importOnnxFile.size <= 0 || importOnnxFile.size > 110 * 1024 * 1024) {
      setErrorMessage('ONNX model weights must be between 1 byte and 110 MB.');
      return;
    }
    if (importConfigFile.size <= 0 || importConfigFile.size > 2_000_000) {
      setErrorMessage('Model config JSON must be between 1 byte and 2 MB.');
      return;
    }
    setBusy(true);
    setErrorMessage(null);
    try {
      const cfgText = await importConfigFile.text();
      let parsedConfig: unknown;
      try {
        parsedConfig = JSON.parse(cfgText);
      } catch {
        throw new Error('Model config file does not contain valid JSON.');
      }
      if (!parsedConfig || typeof parsedConfig !== 'object' || Array.isArray(parsedConfig)) {
        throw new Error('Model config file must be a JSON object.');
      }
      const onnxB64 = arrayBufferToBase64(await importOnnxFile.arrayBuffer());
      const validated = await piperEngine.importStagedTrainedModel(
        importVoiceId.trim(),
        onnxB64,
        cfgText
      );
      setStagedVoices((prev) => [validated, ...prev.filter((v) => v.id !== validated.id)]);
      setStatusMessage(
        `Saved trained voice '${validated.id}' in staging. Preview and test it before activating.`
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to import trained model.');
    } finally {
      setBusy(false);
    }
  };

  const handlePreviewStaged = async (voiceId: string) => {
    setBusy(true);
    setErrorMessage(null);
    cleanupPreviewAudio();
    try {
      const blob = await piperEngine.previewStagedTrainedVoice(voiceId, previewText, 1.0);
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      previewAudioRef.current = audio;
      previewUrlRef.current = url;
      const handleDone = () => {
        if (previewUrlRef.current === url) {
          cleanupPreviewAudio();
        } else {
          URL.revokeObjectURL(url);
        }
      };
      audio.onended = handleDone;
      audio.onerror = handleDone;
      await audio.play();
      setStatusMessage(`Playing pre-activation preview of '${voiceId}'.`);
    } catch (err) {
      cleanupPreviewAudio();
      setErrorMessage(err instanceof Error ? err.message : 'Staged voice preview failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleActivateStaged = async (voiceId: string) => {
    setBusy(true);
    setErrorMessage(null);
    try {
      await piperEngine.activateStagedTrainedVoice(voiceId);
      setStagedVoices((prev) => prev.filter((v) => v.id !== voiceId));
      await onVoiceActivated();
      setStatusMessage(`Activated local voice '${voiceId}'. Ready for offline PDF narration!`);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Activation failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Custom Piper Voice Training Studio"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs"
    >
      <div className="flex max-h-[90vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xl dark:border-slate-800 dark:bg-slate-900">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5 dark:border-slate-800">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4.5 w-4.5 text-blue-600 dark:text-blue-400" />
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Custom Local Voice Dataset &amp; Training Studio
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close voice training studio"
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-5 text-xs">
          {/* 1. Hardware Compatibility Check Banner */}
          {hardware && (
            <div
              data-testid="training-hardware-banner"
              className={`rounded-lg border p-3.5 ${
                hardware.can_train_locally
                  ? 'border-emerald-200 bg-emerald-50/70 text-emerald-950 dark:border-emerald-900/60 dark:bg-emerald-950/30 dark:text-emerald-200'
                  : 'border-amber-200 bg-amber-50/80 text-amber-950 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200'
              }`}
            >
              <div className="flex items-start gap-2.5">
                {hardware.can_train_locally ? (
                  <Cpu className="mt-0.5 h-4 w-4 shrink-0" />
                ) : (
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                )}
                <div className="space-y-1">
                  <div className="font-semibold">{hardware.summary}</div>
                  <div className="text-[11px] opacity-90">
                    Host: {hardware.cpu_count} CPU threads · {hardware.total_ram_gb.toFixed(1)} GB RAM · GPU:{' '}
                    {hardware.gpu_name}
                  </div>
                  {hardware.blocking_reasons.map((r, i) => (
                    <div key={i} className="text-[11px]">
                      • {r}
                    </div>
                  ))}
                  {!hardware.can_train_locally && (
                    <div className="pt-1 text-[11px] font-medium">
                      Separate GPU Machine Guidance: {hardware.recommended_machine}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {errorMessage && (
            <div className="rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-rose-900 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-200">
              {errorMessage}
            </div>
          )}
          {statusMessage && (
            <div className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-200">
              {statusMessage}
            </div>
          )}

          {/* 2. Create / Select Dataset Project */}
          <div className="rounded-lg border border-slate-200 p-3.5 dark:border-slate-800">
            <div className="mb-2 font-semibold text-slate-900 dark:text-slate-100">
              Step 1 · Select or Create Dataset Project
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-4">
              <input
                type="text"
                value={newProjectId}
                onChange={(e) => setNewProjectId(e.target.value)}
                placeholder="Project ID"
                className="rounded border border-slate-300 px-2.5 py-1.5 dark:border-slate-700 dark:bg-slate-800"
              />
              <input
                type="text"
                value={speakerName}
                onChange={(e) => setSpeakerName(e.target.value)}
                placeholder="Speaker Name"
                className="rounded border border-slate-300 px-2.5 py-1.5 dark:border-slate-700 dark:bg-slate-800"
              />
              <select
                value={baseVoiceId}
                onChange={(e) => setBaseVoiceId(e.target.value)}
                className="rounded border border-slate-300 px-2.5 py-1.5 dark:border-slate-700 dark:bg-slate-800"
              >
                {installedVoices.map((v) => (
                  <option key={v.id} value={v.id}>
                    Base: {v.id}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => void handleCreateProject()}
                disabled={busy}
                className="rounded bg-blue-700 px-3 py-1.5 font-medium text-white hover:bg-blue-800 disabled:opacity-50"
              >
                Create Project
              </button>
            </div>
            {projects.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {projects.map((p) => (
                  <button
                    key={p.project_id}
                    type="button"
                    onClick={() => setActiveProject(p)}
                    className={`rounded border px-2 py-1 text-[11px] ${
                      activeProject?.project_id === p.project_id
                        ? 'border-blue-600 bg-blue-50 font-semibold text-blue-800 dark:bg-blue-950/60 dark:text-blue-200'
                        : 'border-slate-200 dark:border-slate-700'
                    }`}
                  >
                    {p.project_id} ({p.valid_clips} clips)
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* 3. Explicit Consent & Licensing */}
          {activeProject && (
            <div className="rounded-lg border border-slate-200 p-3.5 dark:border-slate-800">
              <div className="mb-2 flex items-center gap-1.5 font-semibold text-slate-900 dark:text-slate-100">
                <ShieldAlert className="h-3.5 w-3.5 text-blue-600" />
                <span>Step 2 · Explicit Speaker Consent &amp; License Verification</span>
                {activeProject.consent_verified && activeProject.license_verified && (
                  <span className="ml-auto inline-flex items-center gap-1 text-[11px] text-emerald-700 dark:text-emerald-400">
                    <CheckCircle2 className="h-3.5 w-3.5" /> Verified
                  </span>
                )}
              </div>
              <div className="space-y-2">
                <textarea
                  rows={2}
                  value={consentStatement}
                  onChange={(e) => setConsentStatement(e.target.value)}
                  className="w-full rounded border border-slate-300 p-2 text-[11px] dark:border-slate-700 dark:bg-slate-800"
                />
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <select
                    value={datasetLicense}
                    onChange={(e) => setDatasetLicense(e.target.value)}
                    className="rounded border border-slate-300 px-2.5 py-1.5 dark:border-slate-700 dark:bg-slate-800"
                  >
                    {(hardware?.approved_dataset_licenses ?? ['Proprietary-Self-Recorded', 'CC0-1.0', 'CC-BY-4.0', 'MIT']).map((lic) => (
                      <option key={lic} value={lic}>
                        Dataset License: {lic}
                      </option>
                    ))}
                  </select>
                  <select
                    value={baseModelLicense}
                    onChange={(e) => setBaseModelLicense(e.target.value)}
                    className="rounded border border-slate-300 px-2.5 py-1.5 dark:border-slate-700 dark:bg-slate-800"
                  >
                    {(hardware?.approved_base_model_licenses ?? ['MIT', 'CC0-1.0', 'Apache-2.0']).map((lic) => (
                      <option key={lic} value={lic}>
                        Base Model License: {lic}
                      </option>
                    ))}
                  </select>
                </div>
                <label className="flex items-center gap-2 text-[11px]">
                  <input
                    type="checkbox"
                    checked={consentConfirmed}
                    onChange={(e) => setConsentConfirmed(e.target.checked)}
                  />
                  <span>I have explicit informed consent from the recorded speaker.</span>
                </label>
                <label className="flex items-center gap-2 text-[11px]">
                  <input
                    type="checkbox"
                    checked={licenseConfirmed}
                    onChange={(e) => setLicenseConfirmed(e.target.checked)}
                  />
                  <span>I confirm dataset and base model licenses permit fine-tuning and local offline use.</span>
                </label>
                <button
                  type="button"
                  onClick={() => void handleSaveConsent()}
                  disabled={busy}
                  className="rounded border border-slate-300 px-3 py-1 font-medium hover:bg-slate-100 dark:border-slate-700 dark:hover:bg-slate-800"
                >
                  Save Consent &amp; License Attestation
                </button>
              </div>
            </div>
          )}

          {/* 4. Import Recordings + Validation + Split */}
          {activeProject && (
            <div className="rounded-lg border border-slate-200 p-3.5 dark:border-slate-800">
              <div className="mb-2 flex items-center gap-1.5 font-semibold text-slate-900 dark:text-slate-100">
                <FileAudio className="h-3.5 w-3.5 text-blue-600" />
                <span>Step 3 · Import WAVs, Check Quality &amp; Transcripts, and Split</span>
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <input
                  type="file"
                  accept=".wav,audio/wav"
                  onChange={(e) => setSelectedWavFile(e.target.files?.[0] ?? null)}
                  className="text-[11px]"
                />
                <input
                  type="text"
                  value={clipTranscript}
                  onChange={(e) => setClipTranscript(e.target.value)}
                  placeholder="Exact spoken transcript for WAV clip"
                  className="rounded border border-slate-300 px-2.5 py-1 dark:border-slate-700 dark:bg-slate-800"
                />
              </div>
              <textarea
                rows={2}
                value={metadataCsvText}
                onChange={(e) => setMetadataCsvText(e.target.value)}
                placeholder="Optional LJSpeech metadata.csv lines (clip_id|transcript)"
                className="mt-2 w-full rounded border border-slate-300 p-2 font-mono text-[11px] dark:border-slate-700 dark:bg-slate-800"
              />
              <div className="mt-2 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => void handleImportRecording()}
                  disabled={busy || (!selectedWavFile && !metadataCsvText.trim())}
                  className="inline-flex items-center gap-1 rounded bg-slate-900 px-3 py-1 font-medium text-white disabled:opacity-45 dark:bg-slate-700"
                >
                  <Upload className="h-3 w-3" /> Import &amp; Validate
                </button>
                <button
                  type="button"
                  onClick={() => void handleSplitDataset()}
                  disabled={busy || activeProject.valid_clips < 2}
                  className="rounded border border-slate-300 px-3 py-1 font-medium disabled:opacity-45 dark:border-slate-700"
                >
                  Split Train / Val ({activeProject.train_count}/{activeProject.val_count})
                </button>
                <button
                  type="button"
                  onClick={() => void handleExportBundle()}
                  disabled={busy || !activeProject.split_ready}
                  className="inline-flex items-center gap-1 rounded border border-blue-300 bg-blue-50 px-3 py-1 font-medium text-blue-800 disabled:opacity-45 dark:border-blue-900 dark:bg-blue-950/60 dark:text-blue-200"
                >
                  <Download className="h-3 w-3" /> Export GPU Bundle (.zip)
                </button>
                <button
                  type="button"
                  onClick={() => void handleStartTraining()}
                  disabled={busy || !hardware?.can_train_locally}
                  title={
                    hardware?.can_train_locally
                      ? 'Start fine-tuning on local GPU'
                      : 'Blocked on CPU-only/unsupported hardware — export bundle to a separate CUDA GPU machine'
                  }
                  className="rounded bg-blue-700 px-3 py-1 font-medium text-white disabled:opacity-40"
                >
                  Start Fine-Tuning
                </button>
              </div>

              {activeJob && (
                <div className="mt-2 rounded bg-slate-100 p-2 text-[11px] dark:bg-slate-800">
                  Training Job {activeJob.job_id}: {activeJob.status} · {activeJob.progress_pct}% (Epoch{' '}
                  {activeJob.current_epoch}/{activeJob.total_epochs})
                </div>
              )}

              {activeProject.missing_audio_transcripts.length > 0 && (
                <div className="mt-2 text-[11px] text-rose-700 dark:text-rose-400">
                  Missing WAV files for transcripts: {activeProject.missing_audio_transcripts.join(', ')}
                </div>
              )}

              {activeProject.clips.length > 0 && (
                <div className="mt-2 max-h-28 space-y-1 overflow-y-auto">
                  {activeProject.clips.map((c) => (
                    <div
                      key={c.clip_id}
                      className="flex items-center justify-between rounded border border-slate-200 px-2 py-1 text-[10px] dark:border-slate-800"
                    >
                      <span>
                        {c.clip_id} ({c.duration_sec}s, {c.sample_rate} Hz, SNR ~{c.estimated_snr_db} dB)
                      </span>
                      <span className={c.valid ? 'text-emerald-700' : 'text-rose-600'}>
                        {c.valid ? 'Valid' : c.issues[0]}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* 5. Staged Trained Models: Import External GPU Output, Preview BEFORE Activation, & Activate */}
          <div className="rounded-lg border border-slate-200 p-3.5 dark:border-slate-800">
            <div className="mb-2 flex items-center gap-1.5 font-semibold text-slate-900 dark:text-slate-100">
              <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" />
              <span>Step 4 · Test &amp; Activate Trained Local Voice</span>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-4">
              <input
                type="text"
                value={importVoiceId}
                onChange={(e) => setImportVoiceId(e.target.value)}
                placeholder="Trained voice ID"
                className="rounded border border-slate-300 px-2 py-1 dark:border-slate-700 dark:bg-slate-800"
              />
              <input
                type="file"
                accept=".onnx"
                onChange={(e) => setImportOnnxFile(e.target.files?.[0] ?? null)}
                className="text-[10px]"
              />
              <input
                type="file"
                accept=".json"
                onChange={(e) => setImportConfigFile(e.target.files?.[0] ?? null)}
                className="text-[10px]"
              />
              <button
                type="button"
                onClick={() => void handleImportStagedModel()}
                disabled={busy}
                className="rounded border border-slate-300 px-2.5 py-1 font-medium hover:bg-slate-100 dark:border-slate-700 dark:hover:bg-slate-800"
              >
                Stage Trained Model
              </button>
            </div>
            <input
              type="text"
              value={previewText}
              onChange={(e) => setPreviewText(e.target.value)}
              placeholder="Preview test sentence before activation"
              className="mt-2 w-full rounded border border-slate-300 px-2.5 py-1 text-[11px] dark:border-slate-700 dark:bg-slate-800"
            />
            {stagedVoices.length > 0 && (
              <div className="mt-2 space-y-1.5">
                {stagedVoices.map((sv) => (
                  <div
                    key={sv.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded border border-slate-200 px-2.5 py-1.5 text-[11px] dark:border-slate-800"
                  >
                    <div>
                      <span className="font-semibold">{sv.id}</span> · {(sv.size_bytes / (1024 * 1024)).toFixed(1)} MB ·{' '}
                      {sv.summary}
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handlePreviewStaged(sv.id)}
                        disabled={busy || !sv.valid}
                        className="inline-flex items-center gap-1 rounded border border-slate-300 px-2 py-0.5 text-[10px] font-medium"
                      >
                        <Play className="h-2.5 w-2.5" /> Test Voice
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleActivateStaged(sv.id)}
                        disabled={busy || !sv.valid}
                        className="rounded bg-emerald-700 px-2 py-0.5 text-[10px] font-medium text-white hover:bg-emerald-800 disabled:opacity-45"
                      >
                        Activate
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
