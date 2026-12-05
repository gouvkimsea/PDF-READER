"""Comprehensive unit and API tests for the modular context-aware Python speech preprocessor."""

from __future__ import annotations

import shutil
import sys
import tempfile
import unittest
from pathlib import Path

from fastapi.testclient import TestClient

SRC_DIR = Path(__file__).resolve().parent.parent / "src"
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from api import create_app  # noqa: E402
from audio_store import BoundedAudioStore, SynthesisAudioCache  # noqa: E402
from model_cache import VoiceModelCache  # noqa: E402
from speech_preprocessor import (  # noqa: E402
    PreprocessContext,
    PreprocessorConfig,
    SpeechPreprocessor,
)
from tts_engine import DEFAULT_MODELS_DIR, DEFAULT_VOICE_NAME  # noqa: E402


class TestSpeechPreprocessorModules(unittest.TestCase):
    def test_numbers_currency_fractions_and_ranges(self) -> None:
        p = SpeechPreprocessor()
        res = p.process("Paid $1,250.50 (1/2 off) for items 10-20; balance -4.5.")
        self.assertEqual(
            res.original_text,
            "Paid $1,250.50 (1/2 off) for items 10-20; balance -4.5.",
        )
        self.assertIn("1,250 dollars and 50 cents", res.spoken_text)
        self.assertIn("one half", res.spoken_text)
        self.assertIn("10 to 20", res.spoken_text)
        self.assertIn("minus 4.5", res.spoken_text)

    def test_dates_and_times_before_math(self) -> None:
        p = SpeechPreprocessor()
        res = p.process("Meeting on 2026-11-28 or 11/28/2026 at 9:05 a.m. and 14:30:05.")
        self.assertIn("November 28, 2026", res.spoken_text)
        self.assertIn("9 oh 5 AM", res.spoken_text)
        self.assertIn("14 hours 30 minutes and 5 seconds", res.spoken_text)
        self.assertNotIn("divided by", res.spoken_text)

    def test_math_expressions_are_context_aware_and_preserve_hyphenated_prose(self) -> None:
        p = SpeechPreprocessor()
        math_res = p.process("Compute x^2 + 3 * 4 >= 10 and 10 / 2 = 5.")
        self.assertIn("x squared plus 3 times 4 is greater than or equal to 10", math_res.spoken_text)
        self.assertIn("10 divided by 2 equals 5", math_res.spoken_text)

        prose_res = p.process("We built a real-time, end-to-end offline engine.")
        self.assertIn("real-time", prose_res.spoken_text)
        self.assertIn("end-to-end", prose_res.spoken_text)
        self.assertNotIn("minus", prose_res.spoken_text)

    def test_abbreviations_context_aware_saint_vs_street(self) -> None:
        p = SpeechPreprocessor()
        res = p.process("Dr. Lee lives at 42 Main St. near St. Jude Hospital, e.g., pp. 10-15.")
        self.assertIn("Doctor Lee", res.spoken_text)
        self.assertIn("Main Street", res.spoken_text)
        self.assertIn("Saint Jude Hospital", res.spoken_text)
        self.assertIn("for example, pages 10 to 15", res.spoken_text)

        paren_res = p.process("Read chapter three (or skip to the summary) carefully.")
        self.assertEqual(paren_res.spoken_text, "Read chapter three, or skip to the summary, carefully.")

    def test_urls_and_emails_summary_vs_full(self) -> None:
        raw = "Docs at https://api.example.com/v2/users?page=3 or alice_b@example.com."
        summary = SpeechPreprocessor(PreprocessorConfig(url_mode="summary")).process(raw)
        self.assertIn("https api dot example dot com, path v2 users", summary.spoken_text)
        self.assertIn("alice underscore b at example dot com", summary.spoken_text)

        full = SpeechPreprocessor(PreprocessorConfig(url_mode="full")).process(raw)
        self.assertIn("slash v2 slash users", full.spoken_text)

    def test_technical_terminology_and_units(self) -> None:
        p = SpeechPreprocessor()
        res = p.process("ONNX v2.1.0 runs at 22.05kHz in 50ms using 16GB RAM via stdin.")
        self.assertIn("on ex version 2.1.0", res.spoken_text)
        self.assertIn("22.05 kilohertz", res.spoken_text)
        self.assertIn("50 milliseconds", res.spoken_text)
        self.assertIn("16 gigabytes", res.spoken_text)
        self.assertIn("standard in", res.spoken_text)

    def test_programming_code_identifiers_and_operators(self) -> None:
        p = SpeechPreprocessor()
        res = p.process("if max_queue_size === 24 && fetchAudio(url) !== null")
        self.assertEqual(res.detected_kind, "code")
        self.assertIn("max queue size", res.spoken_text)
        self.assertIn("strictly equals", res.spoken_text)
        self.assertIn("strictly not equal to", res.spoken_text)
        self.assertIn("fetch audio of url", res.spoken_text)

    def test_headings_bullets_and_tables(self) -> None:
        p = SpeechPreprocessor()
        h_res = p.process(
            "2.1 LOCAL CPU ARCHITECTURE",
            context=PreprocessContext(is_heading=True),
        )
        self.assertEqual(h_res.detected_kind, "heading")
        self.assertEqual(h_res.spoken_text, "Section 2.1, local CPU architecture.")

        b_res = p.process("• First bullet item runs offline")
        self.assertEqual(b_res.detected_kind, "list")
        self.assertEqual(b_res.spoken_text, "First bullet item runs offline")

        t_res = p.process(
            "| lessac-medium | 0.15 | 160MB |",
            context=PreprocessContext(is_table_row=True, table_headers=("Voice", "RTF", "RAM")),
        )
        self.assertEqual(t_res.detected_kind, "table")
        self.assertIn("Voice: lessac-medium; RTF: 0.15; RAM: 160 megabytes.", t_res.spoken_text)

        sep_res = p.process("|---|---|---|")
        self.assertEqual(sep_res.spoken_text, "")

    def test_modular_config_toggles_and_api_integration(self) -> None:
        # Individual toggle off leaves category untouched
        no_math = SpeechPreprocessor(PreprocessorConfig(math_expressions=False)).process("x^2 + 3 = 7")
        self.assertEqual(no_math.spoken_text, "x^2 + 3 = 7")

        bypass = SpeechPreprocessor(PreprocessorConfig(enabled=False)).process("Dr. Lee paid $50.")
        self.assertEqual(bypass.spoken_text, "Dr. Lee paid $50.")

        # REST API /api/tts accepts per-request preprocessing toggles cleanly
        with tempfile.TemporaryDirectory() as tmp:
            app = create_app(
                models_dir=DEFAULT_MODELS_DIR,
                default_voice=DEFAULT_VOICE_NAME,
                voice_cache=VoiceModelCache(max_cached_models=1),
                audio_store=BoundedAudioStore(),
                audio_cache=SynthesisAudioCache(disk_cache_dir=Path(tmp) / "cache"),
            )
            with TestClient(app) as client:
                r1 = client.post(
                    "/api/tts",
                    json={
                        "text": "Dr. Lee paid $50 on 2026-11-28.",
                        "preprocessing": {"dates_and_times": True, "numbers_and_currency": True},
                    },
                )
                self.assertEqual(r1.status_code, 200)
                self.assertEqual(r1.content[:4], b"RIFF")

                r2 = client.post(
                    "/api/tts",
                    json={
                        "text": "Dr. Lee paid $50 on 2026-11-28.",
                        "preprocessing": {"enabled": False},
                    },
                )
                self.assertEqual(r2.status_code, 200)
                # Different preprocessing config creates distinct cache key -> MISS and distinct audio
                self.assertEqual(r2.headers.get("X-Cache"), "MISS")


if __name__ == "__main__":
    unittest.main(verbosity=2)
