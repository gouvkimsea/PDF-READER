"""Tests for offline language detection and compatible local voice routing."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

from fastapi.testclient import TestClient

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from src.api import create_app  # noqa: E402
from src.audio_store import BoundedAudioStore, SynthesisAudioCache  # noqa: E402
from src.language_detection import detect_text_language, pick_compatible_voice_id  # noqa: E402
from src.model_cache import InferenceConcurrencyLimiter, VoiceModelCache  # noqa: E402
from src.tts_engine import DEFAULT_MODELS_DIR  # noqa: E402


class TestLanguageDetectionAndRouting(unittest.TestCase):
    def setUp(self) -> None:
        self.cache = VoiceModelCache(max_cached_models=2)
        self.audio_store = BoundedAudioStore(max_items=32, max_total_bytes=8 * 1024 * 1024)
        self.audio_cache = SynthesisAudioCache(max_items=16, max_total_bytes=4 * 1024 * 1024)
        self.limiter = InferenceConcurrencyLimiter(max_concurrent=2, max_waiting=4, acquire_timeout_sec=5.0)
        self.app = create_app(
            models_dir=DEFAULT_MODELS_DIR,
            voice_cache=self.cache,
            audio_store=self.audio_store,
            audio_cache=self.audio_cache,
            limiter=self.limiter,
        )

    def tearDown(self) -> None:
        self.audio_cache.clear()
        self.audio_store.clear()
        self.cache.clear()

    def test_offline_language_detection_and_compatible_voice_picker(self) -> None:
        self.assertEqual(
            detect_text_language("This paper validates offline neural speech synthesis.").language_code,
            "en",
        )
        self.assertEqual(
            detect_text_language("Bonjour, voici un document scientifique en français.").language_code,
            "fr",
        )
        self.assertEqual(
            detect_text_language("Das ist ein deutscher Text für das lokale Modell.").language_code,
            "de",
        )
        self.assertEqual(
            detect_text_language("こんにちは、テストです。").language_code,
            "ja",
        )

        voices = [
            ("en_US-lessac-medium", "en_US", "medium"),
            ("fr_FR-siwis-medium", "fr_FR", "medium"),
        ]
        self.assertEqual(pick_compatible_voice_id("fr", voices), "fr_FR-siwis-medium")
        self.assertIsNone(pick_compatible_voice_id("ja", voices))

    def test_api_resolve_and_tts_reject_incompatible_language_without_silent_fallback(self) -> None:
        with TestClient(self.app) as client:
            resolved_en = client.post(
                "/api/language/resolve",
                json={"text": "Hello! This sentence is written in clear English."},
            )
            self.assertEqual(resolved_en.status_code, 200)
            self.assertEqual(resolved_en.json()["detected_language"], "en")
            self.assertTrue(resolved_en.json()["is_supported"])
            self.assertEqual(resolved_en.json()["selected_voice"], "en_US-lessac-medium")

            # Japanese has no local Piper voice installed here
            resolved_ja = client.post(
                "/api/language/resolve",
                json={"text": "こんにちは、これは日本語のテストです。"},
            )
            self.assertEqual(resolved_ja.status_code, 200)
            jdata = resolved_ja.json()
            self.assertEqual(jdata["detected_language"], "ja")
            self.assertFalse(jdata["is_supported"])
            self.assertIsNone(jdata["selected_voice"])
            self.assertIn("unsupported", jdata["reason"].lower())

            # Auto-detect refuses to silently run incompatible English voice on Japanese text
            blocked = client.post(
                "/api/tts",
                json={
                    "text": "こんにちは、これは日本語のテストです。",
                    "auto_detect_language": True,
                    "manual_voice_override": False,
                },
            )
            self.assertEqual(blocked.status_code, 422)
            self.assertEqual(blocked.json()["error"], "unsupported_language")

            # Aligned endpoint enforces the exact same auto-detect language gate
            blocked_aligned = client.post(
                "/api/tts/aligned",
                json={
                    "text": "こんにちは、これは日本語のテストです。",
                    "auto_detect_language": True,
                    "manual_voice_override": False,
                },
            )
            self.assertEqual(blocked_aligned.status_code, 422)
            self.assertEqual(blocked_aligned.json()["error"], "unsupported_language")

            # Explicit manual override works locally on English text with header metadata
            ok_override = client.post(
                "/api/tts",
                json={
                    "text": "Hello! Explicit manual override test.",
                    "voice": "en_US-lessac-medium",
                    "auto_detect_language": True,
                    "manual_voice_override": True,
                },
            )
            self.assertEqual(ok_override.status_code, 200)
            self.assertEqual(ok_override.headers.get("x-voice-selection-mode"), "manual")
            self.assertEqual(ok_override.headers.get("x-detected-language"), "en")


if __name__ == "__main__":
    unittest.main(verbosity=2)
