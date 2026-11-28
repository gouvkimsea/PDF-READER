"""Comprehensive production-readiness, security, reliability, and leak tests."""

from __future__ import annotations

import ctypes
import ctypes.wintypes
import io
import shutil
import subprocess
import sys
import tempfile
import unittest
import wave
from pathlib import Path
from unittest.mock import patch

import numpy as np
from fastapi.testclient import TestClient

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from src.api import create_app  # noqa: E402
from src.audio_store import BoundedAudioStore, SynthesisAudioCache  # noqa: E402
from src.errors import TTSConfigurationError, TTSSynthesisError  # noqa: E402
from src.model_cache import (  # noqa: E402
    InferenceConcurrencyLimiter,
    VoiceModelCache,
    resolve_voice_paths,
)
from src.tts_engine import DEFAULT_MODELS_DIR, OfflinePiperEngine  # noqa: E402


class _PROCESS_MEMORY_COUNTERS(ctypes.Structure):
    _fields_ = [
        ("cb", ctypes.wintypes.DWORD),
        ("PageFaultCount", ctypes.wintypes.DWORD),
        ("PeakWorkingSetSize", ctypes.c_size_t),
        ("WorkingSetSize", ctypes.c_size_t),
        ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
        ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
        ("PagefileUsage", ctypes.c_size_t),
        ("PeakPagefileUsage", ctypes.c_size_t),
    ]


def _get_rss_mb() -> float:
    counters = _PROCESS_MEMORY_COUNTERS()
    counters.cb = ctypes.sizeof(_PROCESS_MEMORY_COUNTERS)
    kernel32 = ctypes.windll.kernel32
    kernel32.GetCurrentProcess.restype = ctypes.wintypes.HANDLE
    fn = kernel32.K32GetProcessMemoryInfo
    fn.argtypes = [
        ctypes.wintypes.HANDLE,
        ctypes.POINTER(_PROCESS_MEMORY_COUNTERS),
        ctypes.wintypes.DWORD,
    ]
    fn.restype = ctypes.wintypes.BOOL
    if not fn(kernel32.GetCurrentProcess(), ctypes.byref(counters), counters.cb):
        return 0.0
    return counters.WorkingSetSize / (1024 * 1024)


class TestProductionReadiness(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = Path(tempfile.mkdtemp(prefix="piper_prod_"))
        self.cache = VoiceModelCache(max_cached_models=2)
        self.store = BoundedAudioStore(max_items=64, max_total_bytes=16 * 1024 * 1024)
        self.audio_cache = SynthesisAudioCache(max_items=32, max_total_bytes=8 * 1024 * 1024)
        self.limiter = InferenceConcurrencyLimiter(max_concurrent=2, max_waiting=4, acquire_timeout_sec=5.0)

    def tearDown(self) -> None:
        self.audio_cache.clear()
        self.store.clear()
        self.cache.clear()
        shutil.rmtree(self.temp_dir, ignore_errors=True)

    def test_missing_voice_model_health_degraded_and_sanitized_404(self) -> None:
        empty_models = self.temp_dir / "empty_models"
        empty_models.mkdir()
        app = create_app(
            models_dir=empty_models,
            voice_cache=self.cache,
            audio_store=self.store,
            audio_cache=self.audio_cache,
            limiter=self.limiter,
        )
        with TestClient(app) as client:
            health = client.get("/api/health")
            self.assertEqual(health.status_code, 200)
            body = health.json()
            self.assertEqual(body["status"], "degraded")
            self.assertFalse(body["model_ready"])
            self.assertEqual(body["voices_available"], 0)
            self.assertNotIn(str(empty_models), health.text)

            for endpoint, payload in (
                ("/api/tts", {"text": "Hello", "voice": "en_US-lessac-medium"}),
                ("/api/tts/batch", {"sentences": ["Hello"], "voice": "en_US-lessac-medium"}),
                ("/api/tts/jobs", {"text": "Hello", "voice": "en_US-lessac-medium"}),
            ):
                resp = client.post(endpoint, json=payload)
                self.assertEqual(resp.status_code, 404)
                self.assertNotIn(":\\", resp.text)
                self.assertNotIn(":/", resp.text)

    def test_security_path_traversal_invalid_inputs_and_headers(self) -> None:
        for bad_voice in ("../secret", "..\\secret", "models/evil", "voice:bad"):
            with self.assertRaises(TTSConfigurationError):
                resolve_voice_paths(DEFAULT_MODELS_DIR, voice_name=bad_voice)

        app = create_app(
            models_dir=DEFAULT_MODELS_DIR,
            voice_cache=self.cache,
            audio_store=self.store,
            audio_cache=self.audio_cache,
            limiter=self.limiter,
        )
        with TestClient(app) as client:
            # Valid WAV includes X-Content-Type-Options: nosniff
            ok_resp = client.post("/api/tts", json={"text": "Security header check."})
            self.assertEqual(ok_resp.status_code, 200)
            self.assertEqual(ok_resp.headers.get("x-content-type-options"), "nosniff")

            # Extra fields rejected (422)
            extra = client.post("/api/tts", json={"text": "Hi", "unexpected": True})
            self.assertEqual(extra.status_code, 422)

            # Symbols/control-only rejected cleanly (400)
            ctrl = client.post("/api/tts", json={"text": "\x00\x07 --- !!!"})
            self.assertEqual(ctrl.status_code, 400)

            # Malformed clip & job IDs blocked with 404
            self.assertEqual(client.get("/api/tts/audio/not-a-valid-hex-id").status_code, 404)
            self.assertEqual(client.get("/api/tts/jobs/not-a-valid-hex-id").status_code, 404)
            self.assertEqual(client.delete("/api/tts/jobs/not-a-valid-hex-id").status_code, 404)

    def test_busy_limiter_returns_429_with_retry_after(self) -> None:
        tight_limiter = InferenceConcurrencyLimiter(
            max_concurrent=1, max_waiting=0, acquire_timeout_sec=0.05
        )
        app = create_app(
            models_dir=DEFAULT_MODELS_DIR,
            voice_cache=self.cache,
            audio_store=self.store,
            audio_cache=SynthesisAudioCache(),
            limiter=tight_limiter,
        )
        with TestClient(app) as client:
            with tight_limiter.slot():
                resp = client.post("/api/tts", json={"text": "Should be rate limited cleanly."})
                self.assertEqual(resp.status_code, 429)
                self.assertEqual(resp.headers.get("retry-after"), "2")
                self.assertEqual(resp.json()["error"], "engine_busy")

    def test_empty_document_cli_and_temp_file_cleanup_on_failure(self) -> None:
        empty_txt = self.temp_dir / "empty.txt"
        empty_txt.write_text("   \n\t  \ufeff ", encoding="utf-8")
        out_wav = self.temp_dir / "should_not_exist.wav"

        proc = subprocess.run(
            [
                sys.executable,
                str(PROJECT_ROOT / "src" / "tts_engine.py"),
                "--text-file",
                str(empty_txt),
                "--out",
                str(out_wav),
            ],
            capture_output=True,
            text=True,
            timeout=30,
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertFalse(out_wav.exists())

        # Failure mid-synthesis cleans up temporary .tmp.wav files
        engine = OfflinePiperEngine(voice_name="en_US-lessac-medium", cache=self.cache)
        fail_wav = self.temp_dir / "failed_output.wav"
        with patch.object(engine.voice, "synthesize", side_effect=RuntimeError("C:\\secret\\boom")):
            with self.assertRaises(TTSSynthesisError):
                engine.synthesize_to_wav("Fail safely.", output_path=fail_wav)

        leftover_tmps = list(self.temp_dir.glob("*.tmp.wav"))
        self.assertEqual(leftover_tmps, [])
        self.assertFalse(fail_wav.exists())

    def test_extremely_long_document_and_audio_quality(self) -> None:
        engine = OfflinePiperEngine(voice_name="en_US-lessac-medium", cache=self.cache)
        para = (
            "Offline neural narration reads long documents reliably on Windows laptops. "
            "Sentence batching keeps memory flat while preserving natural punctuation. "
        )
        # ~1,800 words (>12,000 chars, well above API single-request limit via CLI/file streaming)
        long_doc = "\n\n".join([para * 5] * 15)
        out_wav = self.temp_dir / "long_2000w.wav"

        result = engine.synthesize_to_wav(long_doc, output_path=out_wav, batch_size=16)
        self.assertGreater(result.audio_duration_sec, 300.0)
        self.assertGreater(result.peak_amplitude, 5000)

        with wave.open(str(out_wav), "rb") as wf:
            self.assertEqual(wf.getnchannels(), 1)
            self.assertEqual(wf.getsampwidth(), 2)
            self.assertEqual(wf.getframerate(), 22050)
            frames = wf.readframes(min(44100, wf.getnframes()))
            samples = np.frombuffer(frames, dtype=np.int16)
            rms = float(np.sqrt(np.mean(samples.astype(np.float64) ** 2)))
            self.assertGreater(rms, 200.0)

        self.assertEqual(list(self.temp_dir.glob("*.tmp.wav")), [])

    def test_consecutive_requests_memory_stability_and_failure_sanitization(self) -> None:
        app = create_app(
            models_dir=DEFAULT_MODELS_DIR,
            voice_cache=self.cache,
            audio_store=self.store,
            audio_cache=self.audio_cache,
            limiter=self.limiter,
        )
        with TestClient(app) as client:
            rss_after_5 = 0.0
            for idx in range(20):
                text = f"Consecutive request iteration {idx % 5} verifies memory stability."
                resp = client.post("/api/tts", json={"text": text})
                self.assertEqual(resp.status_code, 200)
                with wave.open(io.BytesIO(resp.content), "rb") as wf:
                    self.assertGreater(wf.getnframes(), 0)
                if idx == 4:
                    rss_after_5 = _get_rss_mb()

            rss_after_20 = _get_rss_mb()
            # Ensure memory stays stable (no linear leak across 20 consecutive syntheses)
            self.assertLess(rss_after_20 - rss_after_5, 40.0)

            # Force internal synthesis exception and ensure API redacts any Windows path
            with patch.object(
                OfflinePiperEngine,
                "synthesize_to_bytes",
                side_effect=TTSSynthesisError("Synthetic failure at D:\\secret\\path.onnx"),
            ):
                err_resp = client.post("/api/tts", json={"text": "Unique uncaching text 999."})
                self.assertEqual(err_resp.status_code, 500)
                self.assertNotIn("D:\\", err_resp.text)
                self.assertIn("[redacted]", err_resp.text)


if __name__ == "__main__":
    unittest.main(verbosity=2)
