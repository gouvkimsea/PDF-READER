"""Unit and integration tests for the offline Piper TTS core processing engine."""

from __future__ import annotations

import shutil
import sys
import tempfile
import unittest
import wave
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from src.audio_store import SynthesisAudioCache  # noqa: E402
from src.errors import (  # noqa: E402
    TTSBusyError,
    TTSConfigurationError,
    TTSInputError,
    TTSModelNotFoundError,
)
from src.model_cache import (  # noqa: E402
    InferenceConcurrencyLimiter,
    VoiceModelCache,
    discover_local_voices,
)
from src.text_processing import (  # noqa: E402
    SpeechChunk,
    batched_chunks,
    clean_text,
    normalize_for_natural_speech,
    prepare_speech_chunks,
    split_paragraph_into_sentences,
)
from src.tts_engine import DEFAULT_MODELS_DIR, OfflinePiperEngine  # noqa: E402


class TestTextProcessing(unittest.TestCase):
    def test_clean_text_removes_noise_and_keeps_paragraphs(self) -> None:
        raw = "\ufeff  Hello\u200b   world!\r\n  This   is   a wrap-\nped\tword.\n\n\n   Second   paragraph  !  "
        cleaned = clean_text(raw)
        self.assertEqual(
            cleaned,
            "Hello world! This is a wrapped word.\n\nSecond paragraph!",
        )

    def test_sentence_splitting_preserves_abbreviations_decimals_and_quotes(self) -> None:
        text = (
            'Dr. Smith measured 3.14 seconds at 2 p.m. in the U.S. lab! '
            '“Did it work?” he asked. Yes, e.g. for local TTS.'
        )
        sentences = split_paragraph_into_sentences(text)
        self.assertEqual(len(sentences), 3)
        self.assertIn("Dr. Smith measured 3.14 seconds", sentences[0])
        self.assertTrue(sentences[0].endswith("!"))
        self.assertIn("he asked.", sentences[1])
        self.assertIn("e.g.", sentences[2])

    def test_oversized_sentence_splits_cleanly_at_clause_or_word(self) -> None:
        long_sentence = (
            "First clause explaining local inference on Intel CPUs, "
            "second clause detailing low memory usage with batching; "
            "third clause continuing with clear punctuation and balanced pacing across a very long explanation."
        )
        chunks = split_paragraph_into_sentences(long_sentence, max_chunk_chars=80)
        self.assertGreaterEqual(len(chunks), 2)
        for chunk in chunks:
            self.assertLessEqual(len(chunk), 80)

    def test_paragraph_boundaries_and_batching(self) -> None:
        doc = "First sentence. Second sentence.\n\nThird sentence in paragraph two."
        chunks = prepare_speech_chunks(doc)
        self.assertEqual([c.paragraph_index for c in chunks], [0, 0, 1])
        self.assertEqual([c.is_paragraph_end for c in chunks], [False, True, True])

        batches = list(batched_chunks(chunks, batch_size=2))
        self.assertEqual([len(b) for b in batches], [2, 1])

    def test_invalid_inputs_raise_clear_errors(self) -> None:
        for bad in ("", "   \n\t\r  ", "\u200b\ufeff", "... --- !!!"):
            with self.assertRaises(TTSInputError):
                prepare_speech_chunks(bad)

        with self.assertRaises(TTSInputError):
            clean_text(123)  # type: ignore[arg-type]


class TestOfflinePiperEngine(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = Path(tempfile.mkdtemp(prefix="piper_core_test_"))
        self.cache = VoiceModelCache(max_cached_models=2)

    def tearDown(self) -> None:
        self.cache.clear()
        shutil.rmtree(self.temp_dir, ignore_errors=True)

    def test_discover_local_voices_finds_cached_lessac(self) -> None:
        voices = discover_local_voices(DEFAULT_MODELS_DIR)
        names = [v.name for v in voices]
        self.assertIn("en_US-lessac-medium", names)

    def test_missing_model_and_invalid_parameters_raise_clear_errors(self) -> None:
        with self.assertRaises(TTSModelNotFoundError) as ctx:
            OfflinePiperEngine(voice_name="missing_voice_xyz", cache=self.cache)
        self.assertIn("not found", str(ctx.exception).lower())

        engine = OfflinePiperEngine(voice_name="en_US-lessac-medium", cache=self.cache)
        for bad_speed in (0, -1.0, 0.1, 4.0, float("nan"), float("inf"), True):
            with self.assertRaises(TTSInputError):
                engine.synthesize_to_wav(
                    "Hello.",
                    output_path=self.temp_dir / "bad.wav",
                    speed=bad_speed,  # type: ignore[arg-type]
                )

        with self.assertRaises(TTSInputError):
            engine.synthesize_to_wav("Hello.", output_path=self.temp_dir / "bad.mp3")

        with self.assertRaises(TTSInputError):
            engine.synthesize_to_wav("   ", output_path=self.temp_dir / "empty.wav")

        with self.assertRaises(TTSConfigurationError):
            OfflinePiperEngine(
                voice_name="en_US-lessac-medium",
                intra_op_threads=999,
                cache=self.cache,
            )

    def test_model_cache_prevents_repeated_initialization(self) -> None:
        e1 = OfflinePiperEngine(voice_name="en_US-lessac-medium", cache=self.cache)
        e2 = OfflinePiperEngine(voice_name="en_US-lessac-medium", cache=self.cache)
        self.assertIs(e1.session, e2.session)
        self.assertIs(e1.voice, e2.voice)
        self.assertEqual(self.cache.load_count, 1)
        self.assertEqual(self.cache.cache_hits, 1)
        self.assertEqual(e1.active_providers, ["CPUExecutionProvider"])

    def test_configurable_speed_changes_output_duration(self) -> None:
        engine = OfflinePiperEngine(voice_name="en_US-lessac-medium", cache=self.cache)
        sample = "This offline sentence verifies configurable speaking speed."

        slow_wav = self.temp_dir / "slow.wav"
        fast_wav = self.temp_dir / "fast.wav"

        slow = engine.synthesize_to_wav(sample, output_path=slow_wav, speed=0.75)
        fast = engine.synthesize_to_wav(sample, output_path=fast_wav, speed=1.5)

        self.assertGreater(slow.audio_duration_sec, fast.audio_duration_sec * 1.4)
        self.assertGreater(slow.peak_amplitude, 0)
        self.assertGreater(fast.peak_amplitude, 0)

    def test_long_multi_paragraph_document_batching_and_wav_validity(self) -> None:
        engine = OfflinePiperEngine(voice_name="en_US-lessac-medium", cache=self.cache)
        document = "\n\n".join(
            [
                "Paragraph one introduces offline speech synthesis. Sentences flow naturally.",
                "Paragraph two tests batching! Does Dr. Lee recommend CPU inference? Yes, 100%.",
                "Paragraph three ensures clean punctuation; pauses stay accurate across sections.",
            ]
        )
        out_wav = self.temp_dir / "long_doc.wav"
        result = engine.synthesize_to_wav(
            document,
            output_path=out_wav,
            speed=1.0,
            batch_size=2,
            sentence_pause_ms=150,
            paragraph_pause_ms=420,
        )

        self.assertEqual(result.num_paragraphs, 3)
        self.assertGreaterEqual(result.num_chunks, 6)
        self.assertEqual(result.providers, ["CPUExecutionProvider"])
        self.assertTrue(out_wav.is_file())

        with wave.open(str(out_wav), "rb") as wf:
            self.assertEqual(wf.getnchannels(), 1)
            self.assertEqual(wf.getsampwidth(), 2)
            self.assertEqual(wf.getframerate(), 22050)
            self.assertEqual(wf.getnframes(), result.num_frames)

    def test_audio_cache_and_concurrency_limiter(self) -> None:
        audio_cache = SynthesisAudioCache(max_items=8, max_total_bytes=4 * 1024 * 1024)
        limiter = InferenceConcurrencyLimiter(max_concurrent=1, max_waiting=0, acquire_timeout_sec=0.05)
        engine = OfflinePiperEngine(
            voice_name="en_US-lessac-medium",
            cache=self.cache,
            audio_cache=audio_cache,
            limiter=limiter,
        )

        wav1, res1 = engine.synthesize_to_bytes("Repeated phrase for cache verification.")
        self.assertFalse(res1.cache_hit)
        wav2, res2 = engine.synthesize_to_bytes("Repeated   phrase  for cache verification.")
        self.assertTrue(res2.cache_hit)
        self.assertEqual(wav1, wav2)
        self.assertEqual(audio_cache.hits, 1)

        with limiter.slot():
            with self.assertRaises(TTSBusyError):
                engine.synthesize_to_bytes("Uncached phrase should be rejected when saturated.")

    def test_natural_prosody_normalization_headroom_and_pauses(self) -> None:
        raw = (
            "On 2026-11-28, Dr. Smith paid $1,250.50 (up 15% vs. 11/28/2025) "
            "\u2014 e.g., at 22\u00b0C, 24/7. Wait... really?!"
        )
        spoken = normalize_for_natural_speech(raw)
        self.assertIn("November 28, 2026", spoken)
        self.assertIn("Doctor Smith", spoken)
        self.assertIn("1,250 dollars and 50 cents", spoken)
        self.assertIn("versus November 28, 2025", spoken)
        self.assertIn("for example, at 22 degrees Celsius", spoken)
        self.assertIn("twenty-four seven", spoken)
        self.assertIn("Wait, really?", spoken)

        engine = OfflinePiperEngine(voice_name="en_US-lessac-medium", cache=self.cache)
        # Phonemizer should no longer split "Doctor Smith" into two hard sentence breaks
        phoneme_sentences = engine.voice.phonemize("Doctor Smith reviewed Figure 2.")
        self.assertEqual(len(phoneme_sentences), 1)

        # Punctuation-aware pause durations avoid awkward mid-sentence gaps on commas
        clause_pause = engine._compute_chunk_pause_ms(
            SpeechChunk(text="First clause,", paragraph_index=0, sentence_index=0, is_paragraph_end=False),
            "First clause,",
            120,
            380,
            1.0,
        )
        period_pause = engine._compute_chunk_pause_ms(
            SpeechChunk(text="Done.", paragraph_index=0, sentence_index=0, is_paragraph_end=False),
            "Done.",
            120,
            380,
            1.0,
        )
        question_pause = engine._compute_chunk_pause_ms(
            SpeechChunk(text="Ready?", paragraph_index=0, sentence_index=0, is_paragraph_end=False),
            "Ready?",
            120,
            380,
            1.0,
        )
        para_pause = engine._compute_chunk_pause_ms(
            SpeechChunk(text="End of para.", paragraph_index=0, sentence_index=1, is_paragraph_end=True),
            "End of para.",
            120,
            380,
            1.0,
        )
        self.assertEqual(clause_pause, 0)
        self.assertGreater(question_pause, period_pause)
        self.assertGreater(para_pause, question_pause)

        # Verify synthesis leaves clean headroom (< 32767) avoiding int16 peak clipping
        base_cfg = engine._build_synthesis_config(speed=1.0)
        q_cfg = engine._chunk_synthesis_config(base_cfg, "How does this sound?")
        self.assertGreater(float(q_cfg.noise_scale or 0), float(base_cfg.noise_scale or 0))
        _wav, res = engine.synthesize_to_bytes("Doctor Smith tested $50 on 2026-11-28. Wait... really?!")
        self.assertGreater(res.peak_amplitude, 5000)
        self.assertLess(res.peak_amplitude, 32767)

    def test_broadcast_mastering_balances_rms_caps_peaks_and_fades_edges(self) -> None:
        import numpy as np

        sr = 22050
        t = np.linspace(0.0, 0.5, sr // 2, endpoint=False, dtype=np.float32)
        # Simulate soft quiet speech with DC offset and a sharp plosive spike
        quiet = 0.08 * np.sin(2.0 * np.pi * 220.0 * t) + 0.03
        quiet[2000] = 0.95
        mastered_quiet = OfflinePiperEngine._master_voice_audio(quiet, sr)

        loud = 0.45 * np.sin(2.0 * np.pi * 220.0 * t) - 0.02
        mastered_loud = OfflinePiperEngine._master_voice_audio(loud, sr)

        # Boundary samples start/end near zero via 5 ms cosine fades
        self.assertLessEqual(abs(int(mastered_quiet[0])), 2)
        self.assertLessEqual(abs(int(mastered_quiet[-1])), 2)
        self.assertLessEqual(abs(int(mastered_loud[0])), 2)
        self.assertLessEqual(abs(int(mastered_loud[-1])), 2)

        # Peak strictly limited below int16 max (no hard clipping)
        self.assertLess(int(np.max(np.abs(mastered_quiet))), 32767)
        self.assertLess(int(np.max(np.abs(mastered_loud))), 32767)

        # Quiet and loud inputs converge closely on target narration RMS
        q_rms = float(np.sqrt(np.mean((mastered_quiet.astype(np.float32) / 32767.0) ** 2)))
        l_rms = float(np.sqrt(np.mean((mastered_loud.astype(np.float32) / 32767.0) ** 2)))
        self.assertLess(abs(q_rms - l_rms), 0.03)


if __name__ == "__main__":
    unittest.main(verbosity=2)
