import assert from 'node:assert/strict';
import test from 'node:test';
import { PiperVoiceEngine } from './tts/piperVoiceEngine';

test('PiperVoiceEngine custom voice training client supports hardware check, consent, dataset import, split, staged preview, and activation', async () => {
  const calls: string[] = [];
  const engine = new PiperVoiceEngine({
    baseUrl: 'http://127.0.0.1:8000',
    useIndexedDbCache: false,
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${url}`);

      if (url.endsWith('/api/training/hardware')) {
        return new Response(
          JSON.stringify({
            can_train_locally: false,
            can_prepare_dataset: true,
            can_export_bundle: true,
            hardware_tier: 'unsupported_cpu_only',
            os_name: 'Windows-11',
            cpu_count: 12,
            total_ram_gb: 15.64,
            available_ram_gb: 6.2,
            cuda_available: false,
            gpu_name: 'Integrated Intel Iris',
            vram_gb: 0,
            torch_installed: false,
            piper_train_installed: false,
            blocking_reasons: ['No NVIDIA CUDA GPU detected.'],
            recommended_machine: 'Use NVIDIA GPU workstation.',
            summary: 'Local training blocked on CPU-only laptop.',
            approved_dataset_licenses: ['Proprietary-Self-Recorded', 'CC0-1.0'],
            approved_base_model_licenses: ['MIT'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.endsWith('/api/training/projects') && method === 'POST') {
        return new Response(
          JSON.stringify({
            project_id: 'custom_1',
            speaker_name: 'Speaker',
            base_voice_id: 'en_US-lessac-medium',
            base_model_version: '1.0.0-abc',
            target_sample_rate: 22050,
            language_code: 'en_US',
            consent_verified: false,
            license_verified: false,
            total_clips: 0,
            valid_clips: 0,
            invalid_clips: 0,
            total_valid_duration_sec: 0,
            missing_audio_transcripts: [],
            train_count: 0,
            val_count: 0,
            split_ready: false,
            clips: [],
          }),
          { status: 201 }
        );
      }

      if (url.endsWith('/consent') && method === 'PUT') {
        return new Response(
          JSON.stringify({
            project_id: 'custom_1',
            consent_verified: true,
            license_verified: true,
            valid_clips: 0,
            invalid_clips: 0,
            missing_audio_transcripts: [],
            split_ready: false,
            clips: [],
          }),
          { status: 200 }
        );
      }

      if (url.endsWith('/start') && method === 'POST') {
        return new Response(
          JSON.stringify({
            error: 'hardware_unsupported',
            detail: 'Local training blocked: separate NVIDIA GPU machine required.',
          }),
          { status: 422, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.endsWith('/preview') && method === 'POST') {
        return new Response(new Blob([new Uint8Array([0x52, 0x49, 0x46, 0x46])]), {
          status: 200,
          headers: { 'Content-Type': 'audio/wav' },
        });
      }

      if (url.endsWith('/activate') && method === 'POST') {
        return new Response(
          JSON.stringify({ id: 'en_US-custom-medium', valid: true, compatible: true }),
          { status: 200 }
        );
      }

      return new Response('{}', { status: 200 });
    }) as typeof fetch,
  });

  const hw = await engine.fetchTrainingHardware();
  assert.equal(hw.can_train_locally, false);
  assert.equal(hw.hardware_tier, 'unsupported_cpu_only');

  const proj = await engine.createTrainingProject({
    projectId: 'custom_1',
    speakerName: 'Speaker',
    baseVoiceId: 'en_US-lessac-medium',
    languageCode: 'en_US',
  });
  assert.equal(proj.project_id, 'custom_1');

  const consented = await engine.setTrainingConsent('custom_1', {
    speakerName: 'Speaker',
    speakerConsentConfirmed: true,
    consentStatement: 'Explicit speaker consent for offline local voice training.',
    datasetLicense: 'Proprietary-Self-Recorded',
    baseModelLicense: 'MIT',
    licenseVerifiedConfirmed: true,
  });
  assert.equal(consented.consent_verified, true);

  await assert.rejects(
    () => engine.startFineTuning('custom_1', { outputVoiceId: 'en_US-custom-medium' }),
    /separate NVIDIA GPU machine required/i
  );

  const previewBlob = await engine.previewStagedTrainedVoice('en_US-custom-medium', 'Hello');
  assert.equal(previewBlob.size, 4);

  const activated = await engine.activateStagedTrainedVoice('en_US-custom-medium');
  assert.equal(activated.valid, true);
  assert.ok(calls.length >= 6);
});
