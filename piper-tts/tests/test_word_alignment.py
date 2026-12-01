"""Unit and API tests for verified VITS phoneme-duration word alignment."""

from __future__ import annotations

import base64
import json
import sys
import tempfile
import unittest
from pathlib import Path

from fastapi.testclient import TestClient

PROJECT_ROOT = Path(__file__).resolve().parent.parent
MODELS_DIR = PROJECT_ROOT / "models"
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from src.api import create_app
from src.model_cache import (
    VoiceModelCache,
    patch_onnx_model_bytes_for_alignment,
)
from src.tts_engine import OfflinePiperEngine


class TestPiperWordAlignment(unittest.TestCase):
    def setUp(self) -> None:
        self.cache = VoiceModelCache(max_cached_models=1)
        self.engine = OfflinePiperEngine(voice_name="en_US-lessac-medium", cache=self.cache)

    def tearDown(self) -> None:
        self.cache.clear()

    def test_onnx_model_bytes_patched_for_alignment(self) -> None:
        model_path = MODELS_DIR / "en_US-lessac-medium.onnx"
        raw = model_path.read_bytes()
        patched, ok = patch_onnx_model_bytes_for_alignment(raw)
        self.assertTrue(ok)
        self.assertGreater(len(patched), len(raw))

    def test_engine_produces_verified_monotonic_non_uniform_word_timings(self) -> None:
        self.assertTrue(self.engine.supports_word_alignments)

        text = "The monumental encyclopedia describes an oak."
        wav_bytes, res = self.engine.synthesize_to_bytes(text, use_cache=False)
        self.assertGreater(len(wav_bytes), 44)
        self.assertEqual(res.alignment_mode, "piper-phoneme-duration")
        timings = res.word_timestamps
        self.assertEqual(len(timings), 6)

        total_ms = res.audio_duration_sec * 1000.0
        for idx, wt in enumerate(timings):
            self.assertTrue(0 <= wt["char_start"] < wt["char_end"] <= len(text))
            self.assertGreaterEqual(wt["start_ms"], 0.0)
            self.assertGreaterEqual(wt["end_ms"], wt["start_ms"])
            self.assertLessEqual(wt["end_ms"], total_ms + 1.0)
            if idx > 0:
                self.assertGreaterEqual(wt["start_ms"], timings[idx - 1]["end_ms"] - 0.1)

        # Durations come from actual VITS phoneme sample counts, NOT equal division
        durations = [wt["end_ms"] - wt["start_ms"] for wt in timings]
        self.assertGreater(durations[1], durations[0] * 2.0)  # "monumental" >> "The"
        self.assertGreater(len({round(d, 1) for d in durations}), 2)

        # Repeated identical words resolve to separate character offsets
        rep_text = "the cat saw the dog near the tree."
        _, rep_res = self.engine.synthesize_to_bytes(rep_text, use_cache=False)
        the_offsets = [
            (w["char_start"], w["char_end"])
            for w in rep_res.word_timestamps
            if rep_text[w["char_start"] : w["char_end"]].lower() == "the"
        ]
        self.assertEqual(the_offsets, [(0, 3), (12, 15), (25, 28)])

    def test_engine_maps_normalized_punctuation_and_numbers_back_to_source(self) -> None:
        raw = "In 2026, Dr. Smith paid $5.00 for COVID-19 testing."
        _, res = self.engine.synthesize_to_bytes(raw, use_cache=False)
        self.assertEqual(res.alignment_mode, "piper-phoneme-duration")
        slices = [raw[w["char_start"] : w["char_end"]] for w in res.word_timestamps]
        self.assertIn("In", slices)
        self.assertIn("2026,", slices)
        self.assertIn("Dr.", slices)
        self.assertIn("$5.00", slices)
        self.assertIn("COVID-19", slices)

    def test_api_tts_and_aligned_endpoints_return_word_timestamps(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_dir:
            app = create_app(
                models_dir=MODELS_DIR,
                disk_cache_dir=Path(tmp_dir) / "cache",
                max_workers=1,
            )
            with TestClient(app) as client:
                resp = client.post(
                    "/api/tts",
                    json={"text": "Accurate word highlighting stays locked to audio.", "speed": 1.0},
                )
                self.assertEqual(resp.status_code, 200)
                self.assertEqual(resp.headers.get("x-alignment-mode"), "piper-phoneme-duration")
                encoded = resp.headers.get("x-word-timestamps")
                self.assertTrue(bool(encoded))
                compact = json.loads(base64.b64decode(encoded).decode("utf-8"))
                self.assertIsInstance(compact, list)
                self.assertEqual(len(compact), 7)
                for row in compact:
                    char_start, char_end, start_ms, end_ms = row
                    self.assertGreater(char_end, char_start)
                    self.assertGreaterEqual(end_ms, start_ms)

                aligned_resp = client.post(
                    "/api/tts/aligned",
                    json={"text": "Synchronized offline synthesis.", "speed": 1.25},
                )
                self.assertEqual(aligned_resp.status_code, 200)
                body = aligned_resp.json()
                self.assertEqual(body["alignment_mode"], "piper-phoneme-duration")
                self.assertEqual(len(body["word_timestamps"]), 3)
                self.assertEqual(body["word_timestamps"][0]["word"], "Synchronized")

    def test_academic_abbreviations_and_multi_token_replace_preserve_all_source_words(self) -> None:
        raw = "We evaluate O(n^2) vs. O(n log n) in Sec. 3.1, pp. 12–15."
        _, res = self.engine.synthesize_to_bytes(raw, use_cache=False)
        self.assertEqual(res.alignment_mode, "piper-phoneme-duration")
        slices = [raw[w["char_start"] : w["char_end"]] for w in res.word_timestamps]
        self.assertIn("We", slices)
        self.assertIn("evaluate", slices)
        self.assertIn("Sec.", slices)
        self.assertIn("3.1,", slices)
        # Ensure trailing page range "12–15." is never dropped during chunk-level mapping
        self.assertTrue(any("12–15" in s for s in slices), f"Expected 12–15 in {slices}")
        # Ensure "O(n^2)" and "vs." are not collapsed into a single blob
        self.assertTrue(any("O(n^2)" in s for s in slices), f"Expected O(n^2) in {slices}")
        self.assertTrue(any("vs." in s for s in slices), f"Expected vs. in {slices}")
