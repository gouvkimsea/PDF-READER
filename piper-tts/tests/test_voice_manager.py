"""Comprehensive tests for local Piper voice management: multi-voice, metadata, compatibility, install/rollback, removal, and persisted defaults."""

from __future__ import annotations

import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from fastapi.testclient import TestClient

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from src.api import create_app  # noqa: E402
from src.audio_store import BoundedAudioStore, SynthesisAudioCache  # noqa: E402
from src.errors import TTSConfigurationError, TTSInputError  # noqa: E402
from src.model_cache import VoiceModelCache  # noqa: E402
from src.tts_engine import DEFAULT_MODELS_DIR, DEFAULT_VOICE_NAME  # noqa: E402
from src.voice_manager import (  # noqa: E402
    install_voice_model,
    remove_voice_model,
    validate_voice_files,
)


class TestLocalVoiceManager(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = Path(tempfile.mkdtemp(prefix="piper_voice_mgr_"))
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
        self.voice_cache = VoiceModelCache(max_cached_models=2)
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

    def test_rich_metadata_compatibility_and_deep_validation(self) -> None:
        app = create_app(
            models_dir=self.models_dir,
            default_voice=DEFAULT_VOICE_NAME,
            voice_cache=self.voice_cache,
            audio_store=self.audio_store,
            audio_cache=self.audio_cache,
            disk_cache_dir=self.temp_dir / "audio_cache",
            voice_prefs_path=self.temp_dir / "voice_preferences.json",
        )
        with TestClient(app) as client:
            resp = client.get("/api/voices")
            self.assertEqual(resp.status_code, 200)
            data = resp.json()
            self.assertEqual(data["primary_provider"], "piper")
            self.assertEqual(data["default_voice"], DEFAULT_VOICE_NAME)
            self.assertEqual(data["count"], 1)

            v = data["voices"][0]
            self.assertEqual(v["id"], DEFAULT_VOICE_NAME)
            self.assertEqual(v["language_name"], "English")
            self.assertEqual(v["accent"], "United States")
            self.assertEqual(v["quality"], "medium")
            self.assertGreater(v["size_bytes"], 1_000_000)
            self.assertGreater(v["size_mb"], 1.0)
            self.assertTrue(v["compatible"])
            self.assertIn("ONNX Runtime", v["compatibility_summary"])
            self.assertTrue(v["is_default"])

            # Deep endpoint validation passes on valid voice and detects broken config
            val_ok = client.post(f"/api/voices/{DEFAULT_VOICE_NAME}/validate")
            self.assertEqual(val_ok.status_code, 200)
            self.assertTrue(val_ok.json()["valid"])
            self.assertTrue(val_ok.json()["compatible"])

            (self.models_dir / "broken_voice.onnx").write_bytes(b"")
            (self.models_dir / "broken_voice.onnx.json").write_text("{bad-json", encoding="utf-8")
            val_bad = client.post("/api/voices/broken_voice/validate")
            self.assertEqual(val_bad.status_code, 200)
            self.assertFalse(val_bad.json()["valid"])
            self.assertGreater(len(val_bad.json()["errors"]), 0)

    def test_atomic_install_rollback_on_corrupt_download_and_safe_removal_and_persisted_default(self) -> None:
        # 1. Corrupt download into staging must roll back cleanly without leaving corrupt files
        def broken_downloader(vid: str, staging_dir: Path, _force: bool) -> None:
            (staging_dir / f"{vid}.onnx").write_bytes(b"CORRUPT_ONNX_HEADER")
            (staging_dir / f"{vid}.onnx.json").write_text("{corrupt", encoding="utf-8")

        with self.assertRaises(TTSConfigurationError):
            install_voice_model(
                self.models_dir,
                "en_US-amy-medium",
                download_fn=broken_downloader,
            )
        self.assertFalse((self.models_dir / "en_US-amy-medium.onnx").exists())
        self.assertFalse((self.models_dir / "en_US-amy-medium.onnx.json").exists())

        # 2. Valid install into staging (simulating downloaded en_GB-alba-medium)
        def valid_downloader(vid: str, staging_dir: Path, _force: bool) -> None:
            shutil.copy2(DEFAULT_MODELS_DIR / f"{DEFAULT_VOICE_NAME}.onnx", staging_dir / f"{vid}.onnx")
            cfg = json.loads((DEFAULT_MODELS_DIR / f"{DEFAULT_VOICE_NAME}.onnx.json").read_text(encoding="utf-8"))
            cfg["language"] = {
                "code": "en_GB",
                "family": "en",
                "region": "GB",
                "name_english": "English",
                "country_english": "United Kingdom",
            }
            (staging_dir / f"{vid}.onnx.json").write_text(json.dumps(cfg), encoding="utf-8")

        prefs_path = self.temp_dir / "prefs.json"
        app1 = create_app(
            models_dir=self.models_dir,
            default_voice=DEFAULT_VOICE_NAME,
            voice_cache=self.voice_cache,
            audio_store=self.audio_store,
            audio_cache=self.audio_cache,
            disk_cache_dir=self.temp_dir / "audio_cache",
            voice_prefs_path=prefs_path,
        )
        with mock.patch("src.voice_manager.download_voice", side_effect=valid_downloader):
            with TestClient(app1) as client1:
                inst = client1.post(
                    "/api/voices/install",
                    json={"voice_id": "en_GB-alba-medium", "force_redownload": False},
                )
                self.assertEqual(inst.status_code, 200)
                self.assertTrue(inst.json()["valid"])
                self.assertEqual(inst.json()["accent"], "United Kingdom")

                # Set newly installed British voice as persistent default
                set_def = client1.put("/api/voices/default", json={"voice_id": "en_GB-alba-medium"})
                self.assertEqual(set_def.status_code, 200)
                self.assertEqual(set_def.json()["default_voice"], "en_GB-alba-medium")
                self.assertEqual(set_def.json()["primary_provider"], "piper")

                # Synthesize using the new installed voice cleanly offline
                tts_resp = client1.post(
                    "/api/tts",
                    json={"text": "Testing newly installed British voice offline.", "speed": 1.0},
                )
                self.assertEqual(tts_resp.status_code, 200)
                self.assertEqual(tts_resp.headers.get("X-Voice-Id"), "en_GB-alba-medium")
                self.assertEqual(tts_resp.content[:4], b"RIFF")

                # Guardrail: cannot remove active default voice directly
                del_default = client1.delete("/api/voices/en_GB-alba-medium")
                self.assertEqual(del_default.status_code, 400)

        # 3. Simulated app restart: new create_app remembers persisted default voice ('en_GB-alba-medium')
        app2 = create_app(
            models_dir=self.models_dir,
            default_voice=DEFAULT_VOICE_NAME,
            voice_cache=VoiceModelCache(max_cached_models=1),
            audio_store=BoundedAudioStore(),
            disk_cache_dir=self.temp_dir / "audio_cache2",
            voice_prefs_path=prefs_path,
        )
        with TestClient(app2) as client2:
            health2 = client2.get("/api/health").json()
            self.assertEqual(health2["default_voice"], "en_GB-alba-medium")

            # Catalog offline shows both installed voices cleanly
            cat = client2.get("/api/voices/catalog?remote=false").json()
            by_id = {c["id"]: c for c in cat["voices"]}
            self.assertTrue(by_id["en_GB-alba-medium"]["installed"])
            self.assertTrue(by_id["en_GB-alba-medium"]["is_default"])
            self.assertFalse(by_id["en_US-amy-medium"]["installed"])

            # Removing unused non-default voice succeeds cleanly & frees disk space
            removed = client2.delete(f"/api/voices/{DEFAULT_VOICE_NAME}")
            self.assertEqual(removed.status_code, 200)
            self.assertEqual(removed.json()["removed"], DEFAULT_VOICE_NAME)
            self.assertGreater(removed.json()["freed_bytes"], 1_000_000)

            # Guardrail: cannot remove the very last remaining installed voice
            with self.assertRaises(TTSInputError):
                remove_voice_model(self.models_dir, "en_GB-alba-medium", default_voice="other")


if __name__ == "__main__":
    unittest.main(verbosity=2)
