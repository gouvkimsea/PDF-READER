"""Tests for custom voice training: hardware gating, consent/licensing, WAV quality, transcript mismatches, splits, progress, and staged preview."""

from __future__ import annotations

import base64
import io
import json
import shutil
import sys
import tempfile
import time
import unittest
import wave
import zipfile
from pathlib import Path

import numpy as np
from fastapi.testclient import TestClient

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from src.api import create_app  # noqa: E402
from src.audio_store import BoundedAudioStore, SynthesisAudioCache  # noqa: E402
from src.errors import TTSInputError  # noqa: E402
from src.model_cache import VoiceModelCache  # noqa: E402
from src.tts_engine import DEFAULT_MODELS_DIR, DEFAULT_VOICE_NAME  # noqa: E402
from src.voice_training import (  # noqa: E402
    TrainingHardwareReport,
    VoiceTrainingManager,
    assess_training_hardware,
)


def _make_speech_like_wav(
    duration_sec: float = 2.0,
    sample_rate: int = 22050,
    amplitude: int = 12000,
    silence_only: bool = False,
    clipped: bool = False,
) -> bytes:
    nframes = int(duration_sec * sample_rate)
    t = np.linspace(0.0, duration_sec, nframes, endpoint=False)
    if silence_only:
        pcm = np.zeros(nframes, dtype=np.int16)
    elif clipped:
        pcm = np.where(np.sin(2 * np.pi * 220 * t) >= 0, 32767, -32768).astype(np.int16)
    else:
        # Modulate tone envelope so SNR estimator sees quiet pauses + active speech frames
        envelope = np.where((t % 0.6) < 0.45, 1.0, 0.02)
        pcm = (amplitude * envelope * np.sin(2 * np.pi * 220 * t)).astype(np.int16)

    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm.tobytes())
    return buf.getvalue()


class TestCustomVoiceTraining(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = Path(tempfile.mkdtemp(prefix="piper_train_test_"))
        self.models_dir = self.temp_dir / "models"
        self.models_dir.mkdir(parents=True, exist_ok=True)
        shutil.copy2(
            DEFAULT_MODELS_DIR / f"{DEFAULT_VOICE_NAME}.onnx",
            self.models_dir / f"{DEFAULT_VOICE_NAME}.onnx",
        )
        shutil.copy2(
            DEFAULT_MODELS_DIR / f"{DEFAULT_VOICE_NAME}.onnx.json",
            self.models_dir / f"{DEFAULT_VOICE_NAME}.onnx.json",
        )
        self.voice_cache = VoiceModelCache(max_cached_models=1)
        self.audio_store = BoundedAudioStore(max_items=16, max_total_bytes=4 * 1024 * 1024)
        self.audio_cache = SynthesisAudioCache(
            max_items=16,
            max_total_bytes=4 * 1024 * 1024,
            disk_cache_dir=self.temp_dir / "audio_cache",
        )

    def tearDown(self) -> None:
        self.audio_cache.clear(include_disk=True)
        self.audio_store.clear()
        self.voice_cache.clear()
        shutil.rmtree(self.temp_dir, ignore_errors=True)

    def test_hardware_check_blocks_unsupported_cpu_hardware_and_enforces_consent_and_quality(self) -> None:
        hw = assess_training_hardware()
        # On this CPU-only / Intel Iris host (no CUDA GPU / torch), training must be blocked cleanly
        self.assertFalse(hw.can_train_locally)
        self.assertTrue(hw.can_prepare_dataset)
        self.assertTrue(hw.can_export_bundle)
        self.assertEqual(hw.hardware_tier, "unsupported_cpu_only")
        self.assertGreater(len(hw.blocking_reasons), 0)
        self.assertIn("GPU", hw.recommended_machine)

        app = create_app(
            models_dir=self.models_dir,
            default_voice=DEFAULT_VOICE_NAME,
            voice_cache=self.voice_cache,
            audio_store=self.audio_store,
            audio_cache=self.audio_cache,
            disk_cache_dir=self.temp_dir / "audio_cache",
            training_dir=self.temp_dir / "training",
        )
        with TestClient(app) as client:
            hw_resp = client.get("/api/training/hardware")
            self.assertEqual(hw_resp.status_code, 200)
            self.assertFalse(hw_resp.json()["can_train_locally"])
            self.assertIn("Proprietary-Self-Recorded", hw_resp.json()["approved_dataset_licenses"])

            # 1. Create dataset project
            p_resp = client.post(
                "/api/training/projects",
                json={
                    "project_id": "speaker_alpha",
                    "speaker_name": "Alice Speaker",
                    "base_voice_id": DEFAULT_VOICE_NAME,
                    "language_code": "en_US",
                },
            )
            self.assertEqual(p_resp.status_code, 201)

            # 2. Consent & license gate rejects unverified / unapproved licenses
            bad_consent = client.put(
                "/api/training/projects/speaker_alpha/consent",
                json={
                    "speaker_name": "Alice Speaker",
                    "speaker_consent_confirmed": False,
                    "consent_statement": "Speaker consent statement long enough for test.",
                    "dataset_license": "Proprietary-Self-Recorded",
                    "base_model_license": "MIT",
                    "license_verified_confirmed": True,
                },
            )
            self.assertEqual(bad_consent.status_code, 400)

            bad_license = client.put(
                "/api/training/projects/speaker_alpha/consent",
                json={
                    "speaker_name": "Alice Speaker",
                    "speaker_consent_confirmed": True,
                    "consent_statement": "I am Alice and explicitly consent to local voice training.",
                    "dataset_license": "Unknown-Unverified",
                    "base_model_license": "MIT",
                    "license_verified_confirmed": True,
                },
            )
            self.assertEqual(bad_license.status_code, 400)

            good_consent = client.put(
                "/api/training/projects/speaker_alpha/consent",
                json={
                    "speaker_name": "Alice Speaker",
                    "speaker_consent_confirmed": True,
                    "consent_statement": "I am Alice Speaker and explicitly consent to offline Piper fine-tuning.",
                    "dataset_license": "Proprietary-Self-Recorded",
                    "base_model_license": "MIT",
                    "license_verified_confirmed": True,
                },
            )
            self.assertEqual(good_consent.status_code, 200)
            self.assertTrue(good_consent.json()["consent_verified"])
            self.assertTrue(good_consent.json()["license_verified"])

            # 3. Import valid WAVs alongside silent, clipped, low-sample-rate, and missing-transcript anomalies
            good_wav1 = _make_speech_like_wav(duration_sec=2.4, sample_rate=22050)
            good_wav2 = _make_speech_like_wav(duration_sec=2.6, sample_rate=22050)
            silent_wav = _make_speech_like_wav(duration_sec=2.0, sample_rate=22050, silence_only=True)
            clipped_wav = _make_speech_like_wav(duration_sec=2.0, sample_rate=22050, clipped=True)
            lowrate_wav = _make_speech_like_wav(duration_sec=2.0, sample_rate=8000)

            imp = client.post(
                "/api/training/projects/speaker_alpha/import",
                json={
                    "recordings": [
                        {
                            "filename": "clip_01.wav",
                            "wav_base64": base64.b64encode(good_wav1).decode("ascii"),
                            "transcript": "First clean sentence recorded for training.",
                        },
                        {
                            "filename": "clip_02.wav",
                            "wav_base64": base64.b64encode(good_wav2).decode("ascii"),
                            "transcript": "Second clear spoken utterance.",
                        },
                        {
                            "filename": "clip_silent.wav",
                            "wav_base64": base64.b64encode(silent_wav).decode("ascii"),
                            "transcript": "Silent clip should fail.",
                        },
                        {
                            "filename": "clip_clipped.wav",
                            "wav_base64": base64.b64encode(clipped_wav).decode("ascii"),
                            "transcript": "Clipped audio should fail.",
                        },
                        {
                            "filename": "clip_lowrate.wav",
                            "wav_base64": base64.b64encode(lowrate_wav).decode("ascii"),
                            "transcript": "Low sample rate should fail.",
                        },
                        {
                            "filename": "clip_missing_tx.wav",
                            "wav_base64": base64.b64encode(good_wav1).decode("ascii"),
                            "transcript": "",
                        },
                    ],
                    "metadata_csv_text": "orphan_row|Transcript with missing audio wav file.",
                },
            )
            self.assertEqual(imp.status_code, 200)
            body = imp.json()
            self.assertEqual(body["valid_clips"], 2)
            self.assertEqual(body["invalid_clips"], 4)
            self.assertEqual(body["missing_audio_transcripts"], ["orphan_row"])

            # Clear invalid clips & orphan transcript by creating a clean project for split/start gate test
            p2 = client.post(
                "/api/training/projects",
                json={
                    "project_id": "speaker_clean",
                    "speaker_name": "Bob",
                    "base_voice_id": DEFAULT_VOICE_NAME,
                },
            )
            self.assertEqual(p2.status_code, 201)
            client.put(
                "/api/training/projects/speaker_clean/consent",
                json={
                    "speaker_name": "Bob",
                    "speaker_consent_confirmed": True,
                    "consent_statement": "I am Bob and explicitly grant permission to train my voice offline.",
                    "dataset_license": "CC0-1.0",
                    "base_model_license": "MIT",
                    "license_verified_confirmed": True,
                },
            )
            client.post(
                "/api/training/projects/speaker_clean/import",
                json={
                    "recordings": [
                        {
                            "filename": f"utt_{i}.wav",
                            "wav_base64": base64.b64encode(good_wav1).decode("ascii"),
                            "transcript": f"Clean sentence number {i} for Piper training.",
                        }
                        for i in range(4)
                    ]
                },
            )
            split_resp = client.post(
                "/api/training/projects/speaker_clean/split",
                json={"train_ratio": 0.75, "seed": 42},
            )
            self.assertEqual(split_resp.status_code, 200)
            self.assertTrue(split_resp.json()["split_ready"])
            self.assertEqual(split_resp.json()["train_count"], 3)
            self.assertEqual(split_resp.json()["val_count"], 1)

            # Bundle export returns valid zip containing manifests, WAVs, consent, & GPU script
            bundle_resp = client.get("/api/training/projects/speaker_clean/bundle")
            self.assertEqual(bundle_resp.status_code, 200)
            with zipfile.ZipFile(io.BytesIO(bundle_resp.content), "r") as zf:
                names = set(zf.namelist())
                self.assertIn("metadata_train.csv", names)
                self.assertIn("metadata_val.csv", names)
                self.assertIn("consent_and_license.json", names)
                self.assertIn("train_on_gpu.sh", names)
                self.assertIn("wavs/utt_0.wav", names)

            # Hardware check BLOCKS expensive training cleanly on this CPU/Iris laptop (HTTP 422)
            start_blocked = client.post(
                "/api/training/projects/speaker_clean/start",
                json={"output_voice_id": "en_US-bob-medium", "epochs": 10, "batch_size": 4},
            )
            self.assertEqual(start_blocked.status_code, 422)
            self.assertEqual(start_blocked.json()["error"], "hardware_unsupported")
            self.assertIn("GPU", start_blocked.json()["detail"])

    def test_gpu_ready_finetuning_progress_staging_preview_and_activation(self) -> None:
        gpu_ready_hw = TrainingHardwareReport(
            can_train_locally=True,
            can_prepare_dataset=True,
            can_export_bundle=True,
            hardware_tier="gpu_ready",
            os_name="Linux-6.8-test",
            cpu_count=16,
            total_ram_gb=32.0,
            available_ram_gb=24.0,
            cuda_available=True,
            gpu_name="NVIDIA RTX 4070",
            vram_gb=12.0,
            torch_installed=True,
            piper_train_installed=True,
            blocking_reasons=[],
            recommended_machine="Current host meets GPU requirements.",
            summary="Hardware ready (NVIDIA RTX 4070, 12.0 GB VRAM).",
        )
        mgr = VoiceTrainingManager(
            training_root=self.temp_dir / "training_gpu",
            models_dir=self.models_dir,
            voice_cache=self.voice_cache,
            hardware_probe=lambda: gpu_ready_hw,
        )
        mgr.create_project("gpu_proj", "Alice", DEFAULT_VOICE_NAME, "en_US")
        mgr.set_consent_and_license(
            project_id="gpu_proj",
            speaker_name="Alice",
            speaker_consent_confirmed=True,
            consent_statement="I explicitly authorize fine-tuning this voice model locally.",
            dataset_license="CC0-1.0",
            base_model_license="MIT",
            license_verified_confirmed=True,
        )
        good_wav = _make_speech_like_wav(duration_sec=2.0, sample_rate=22050)
        mgr.import_recordings(
            "gpu_proj",
            [
                {
                    "filename": f"s_{i}.wav",
                    "wav_base64": base64.b64encode(good_wav).decode("ascii"),
                    "transcript": f"Training utterance number {i} spoken clearly.",
                }
                for i in range(4)
            ],
        )
        mgr.split_dataset("gpu_proj", train_ratio=0.75, seed=7)

        def fake_trainer(_cfg, on_progress):
            for ep in (1, 2, 3):
                on_progress(ep, ep * 10, 1.2 / ep)
                time.sleep(0.02)
            return (
                (DEFAULT_MODELS_DIR / f"{DEFAULT_VOICE_NAME}.onnx").read_bytes(),
                (DEFAULT_MODELS_DIR / f"{DEFAULT_VOICE_NAME}.onnx.json").read_bytes(),
            )

        job = mgr.start_finetuning(
            project_id="gpu_proj",
            output_voice_id="en_US-custom_alice-medium",
            epochs=3,
            batch_size=4,
            trainer_runner=fake_trainer,
        )
        for _ in range(150):
            cur = mgr.get_training_job(job.job_id)
            if cur and cur.status == "completed":
                break
            time.sleep(0.03)
        final_job = mgr.get_training_job(job.job_id)
        self.assertIsNotNone(final_job)
        self.assertEqual(final_job.status, "completed")
        self.assertEqual(final_job.progress_pct, 100.0)

        # Trained model saved into .staged ONLY (not live in models/ until explicitly activated)
        self.assertFalse((self.models_dir / "en_US-custom_alice-medium.onnx").exists())
        staged = mgr.list_staged_models()
        self.assertEqual([s["id"] for s in staged], ["en_US-custom_alice-medium"])

        # Preview synthesized audio BEFORE activation
        wav_preview, sr, dur = mgr.preview_staged_voice(
            "en_US-custom_alice-medium",
            "Testing staged trained voice before activation.",
        )
        self.assertEqual(wav_preview[:4], b"RIFF")
        self.assertGreater(len(wav_preview), 1000)
        self.assertEqual(sr, 22050)
        self.assertGreater(dur, 0.2)

        # Activate into live local models_dir
        activated = mgr.activate_staged_voice("en_US-custom_alice-medium")
        self.assertTrue(activated["valid"])
        self.assertTrue((self.models_dir / "en_US-custom_alice-medium.onnx").is_file())
        self.assertEqual(mgr.list_staged_models(), [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
