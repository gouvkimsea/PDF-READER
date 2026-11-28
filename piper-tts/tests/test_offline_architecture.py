"""Offline-first architecture verification suite with outbound internet explicitly blocked."""

from __future__ import annotations

import shutil
import socket
import sys
import tempfile
import unittest
import urllib.request
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

SRC_DIR = Path(__file__).resolve().parent.parent / "src"
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from api import create_app  # noqa: E402
from audio_store import BoundedAudioStore, SynthesisAudioCache  # noqa: E402
from model_cache import (  # noqa: E402
    VoiceModelCache,
    discover_local_voices,
    inspect_local_models,
)
from tts_engine import DEFAULT_MODELS_DIR, DEFAULT_VOICE_NAME  # noqa: E402


def _block_external_internet():
    """Context helper raising OSError on any non-loopback network call."""
    orig_create_conn = socket.create_connection

    def guarded_create_connection(address, *args, **kwargs):
        host = address[0] if isinstance(address, tuple) else str(address)
        if host not in ("127.0.0.1", "localhost", "::1"):
            raise OSError(f"External network blocked in offline test: {host}")
        return orig_create_conn(address, *args, **kwargs)

    def blocked_urlopen(*_args, **_kwargs):
        raise OSError("urllib external access is blocked in offline mode.")

    return (
        patch("socket.create_connection", side_effect=guarded_create_connection),
        patch.object(urllib.request, "urlopen", side_effect=blocked_urlopen),
    )


class OfflineArchitectureTests(unittest.TestCase):
    def test_detects_missing_corrupt_and_incomplete_local_models(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            models_dir = Path(tmp) / "models"
            models_dir.mkdir(parents=True, exist_ok=True)

            # 1. Model missing .onnx.json config
            (models_dir / "voice_no_cfg.onnx").write_bytes(b"fake-onnx")
            # 2. Config missing .onnx binary
            (models_dir / "voice_no_bin.onnx.json").write_text("{}", encoding="utf-8")
            # 3. 0-byte broken .onnx file paired with valid-looking JSON
            (models_dir / "voice_empty.onnx").write_bytes(b"")
            (models_dir / "voice_empty.onnx.json").write_text("{}", encoding="utf-8")
            # 4. Corrupt JSON config
            (models_dir / "voice_bad_json.onnx").write_bytes(b"onnx-data")
            (models_dir / "voice_bad_json.onnx.json").write_text("{corrupt", encoding="utf-8")

            valid, unavailable = inspect_local_models(models_dir)
            self.assertEqual(valid, [])
            by_id = {u.name: u for u in unavailable}
            self.assertEqual(by_id["voice_no_cfg"].reason, "missing_config")
            self.assertEqual(by_id["voice_no_cfg"].missing_files, ["voice_no_cfg.onnx.json"])
            self.assertEqual(by_id["voice_no_bin"].reason, "missing_model")
            self.assertEqual(by_id["voice_no_bin"].missing_files, ["voice_no_bin.onnx"])
            self.assertEqual(by_id["voice_empty"].reason, "invalid_model")
            self.assertEqual(by_id["voice_bad_json"].reason, "invalid_config")

            app = create_app(
                models_dir=models_dir,
                default_voice=DEFAULT_VOICE_NAME,
                voice_cache=VoiceModelCache(max_cached_models=1),
                audio_store=BoundedAudioStore(),
                disk_cache_dir=Path(tmp) / "cache",
            )
            with TestClient(app) as client:
                resp = client.get("/api/health")
                self.assertEqual(resp.status_code, 200)
                body = resp.json()
                self.assertEqual(body["status"], "degraded")
                self.assertTrue(body["offline"])
                self.assertFalse(body["model_ready"])
                self.assertFalse(body["external_network_allowed"])
                self.assertTrue(body["disk_audio_cache_enabled"])
                unavailable_ids = {m["id"] for m in body["unavailable_models"]}
                self.assertIn(DEFAULT_VOICE_NAME, unavailable_ids)
                self.assertIn("voice_no_cfg", unavailable_ids)
                # Must never leak raw temporary directory filesystem paths
                self.assertNotIn(str(tmp), resp.text)

    def test_persistent_disk_audio_cache_and_synthesis_work_with_internet_blocked(self) -> None:
        p1, p2 = _block_external_internet()
        with p1, p2, tempfile.TemporaryDirectory() as tmp:
            disk_cache = Path(tmp) / "audio_cache"

            # First server run: synthesize locally with internet disconnected -> persisted to disk
            app1 = create_app(
                models_dir=DEFAULT_MODELS_DIR,
                default_voice=DEFAULT_VOICE_NAME,
                voice_cache=VoiceModelCache(max_cached_models=1),
                audio_store=BoundedAudioStore(),
                disk_cache_dir=disk_cache,
            )
            sample_text = "Offline architecture persists generated WAV audio on local disk."
            with TestClient(app1) as client1:
                health = client1.get("/api/health")
                self.assertEqual(health.status_code, 200)
                self.assertEqual(health.json()["status"], "ok")
                self.assertTrue(health.json()["disk_audio_cache_enabled"])
                self.assertFalse(health.json()["external_network_allowed"])

                voices_resp = client1.get("/api/voices")
                self.assertEqual(voices_resp.status_code, 200)
                self.assertGreaterEqual(voices_resp.json()["count"], 1)

                tts1 = client1.post(
                    "/api/tts",
                    json={"text": sample_text, "voice": DEFAULT_VOICE_NAME, "speed": 1.0},
                )
                self.assertEqual(tts1.status_code, 200)
                self.assertEqual(tts1.headers.get("X-Cache"), "MISS")
                self.assertEqual(tts1.content[:4], b"RIFF")
                first_wav = tts1.content

            wav_files = list(disk_cache.glob("*.wav"))
            meta_files = list(disk_cache.glob("*.meta.json"))
            self.assertEqual(len(wav_files), 1)
            self.assertEqual(len(meta_files), 1)

            # Second server run with empty memory cache (simulating app restart while offline)
            app2 = create_app(
                models_dir=DEFAULT_MODELS_DIR,
                default_voice=DEFAULT_VOICE_NAME,
                voice_cache=VoiceModelCache(max_cached_models=1),
                audio_store=BoundedAudioStore(),
                disk_cache_dir=disk_cache,
            )
            with TestClient(app2) as client2:
                tts2 = client2.post(
                    "/api/tts",
                    json={"text": sample_text, "voice": DEFAULT_VOICE_NAME, "speed": 1.0},
                )
                self.assertEqual(tts2.status_code, 200)
                self.assertEqual(tts2.headers.get("X-Cache"), "HIT")
                self.assertEqual(tts2.content, first_wav)

    def test_previously_downloaded_custom_voice_alias_works_offline(self) -> None:
        """Copy an existing local voice under a secondary downloaded name and verify offline switching."""
        src_onnx = DEFAULT_MODELS_DIR / f"{DEFAULT_VOICE_NAME}.onnx"
        src_cfg = DEFAULT_MODELS_DIR / f"{DEFAULT_VOICE_NAME}.onnx.json"
        if not src_onnx.is_file() or not src_cfg.is_file():
            self.skipTest("Default local Piper model files are missing.")

        p1, p2 = _block_external_internet()
        with p1, p2, tempfile.TemporaryDirectory() as tmp:
            models_dir = Path(tmp) / "models"
            models_dir.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src_onnx, models_dir / f"{DEFAULT_VOICE_NAME}.onnx")
            shutil.copy2(src_cfg, models_dir / f"{DEFAULT_VOICE_NAME}.onnx.json")
            shutil.copy2(src_onnx, models_dir / "en_US-offline-alt.onnx")
            shutil.copy2(src_cfg, models_dir / "en_US-offline-alt.onnx.json")

            discovered = discover_local_voices(models_dir)
            self.assertEqual(len(discovered), 2)

            app = create_app(
                models_dir=models_dir,
                default_voice=DEFAULT_VOICE_NAME,
                voice_cache=VoiceModelCache(max_cached_models=2),
                audio_store=BoundedAudioStore(),
                disk_cache_dir=Path(tmp) / "cache",
            )
            with TestClient(app) as client:
                voices_resp = client.get("/api/voices")
                ids = [v["id"] for v in voices_resp.json()["voices"]]
                self.assertIn("en_US-offline-alt", ids)

                tts = client.post(
                    "/api/tts",
                    json={"text": "Secondary local downloaded voice works offline.", "voice": "en_US-offline-alt"},
                )
                self.assertEqual(tts.status_code, 200)
                self.assertEqual(tts.content[:4], b"RIFF")
                self.assertEqual(tts.headers.get("X-Voice-Id"), "en_US-offline-alt")

    def test_startup_sweeps_orphan_tmp_files_and_supports_long_job_spill_storage(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            audio_cache_dir = tmp_dir / "cache" / "audio"
            spill_dir = tmp_dir / "cache" / "jobs"
            audio_cache_dir.mkdir(parents=True, exist_ok=True)
            spill_dir.mkdir(parents=True, exist_ok=True)

            # Simulate crashed server leftover orphaned temp files before restart
            orphan_wav = audio_cache_dir / ".deadbeef.1.tmp.wav"
            orphan_meta = audio_cache_dir / ".deadbeef.1.tmp.json"
            orphan_job = spill_dir / ".job-1234.tmp.wav"
            orphan_wav.write_bytes(b"corrupt")
            orphan_meta.write_text("{corrupt", encoding="utf-8")
            orphan_job.write_bytes(b"corrupt")

            app = create_app(
                models_dir=DEFAULT_MODELS_DIR,
                default_voice=DEFAULT_VOICE_NAME,
                voice_cache=VoiceModelCache(max_cached_models=1),
                disk_cache_dir=audio_cache_dir,
            )
            self.assertFalse(orphan_wav.exists())
            self.assertFalse(orphan_meta.exists())
            self.assertFalse(orphan_job.exists())

            # Verify >10,000 char document payload (10,000-word class) is accepted by /api/tts/jobs cleanly
            long_text = ("Long offline document narration sentence verified locally. " * 220).strip()
            self.assertGreater(len(long_text), 10_000)

            with TestClient(app) as client:
                job_resp = client.post("/api/tts/jobs", json={"text": long_text})
                self.assertEqual(job_resp.status_code, 202)
                job_id = job_resp.json()["job_id"]
                status_resp = client.get(f"/api/tts/jobs/{job_id}")
                self.assertEqual(status_resp.status_code, 200)
                # Cancel cleanly so test stays fast after proving ingestion & streaming job queueing
                client.delete(f"/api/tts/jobs/{job_id}")


if __name__ == "__main__":
    unittest.main()
