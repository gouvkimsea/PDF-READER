"""Comprehensive tests for intelligent offline audio caching: keys, corruption, TTL, clearing, dedupe, and LRU."""

from __future__ import annotations

import json
import shutil
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

from fastapi.testclient import TestClient

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from src.api import create_app  # noqa: E402
from src.audio_store import BoundedAudioStore, SynthesisAudioCache  # noqa: E402
from src.model_cache import VoiceModelCache, compute_model_version  # noqa: E402
from src.speech_preprocessor import PreprocessorConfig  # noqa: E402
from src.tts_engine import DEFAULT_MODELS_DIR, DEFAULT_VOICE_NAME, OfflinePiperEngine  # noqa: E402


class TestIntelligentAudioCache(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = Path(tempfile.mkdtemp(prefix="piper_audio_cache_test_"))
        self.voice_cache = VoiceModelCache(max_cached_models=2)
        self.audio_store = BoundedAudioStore(max_items=16, max_total_bytes=4 * 1024 * 1024)

    def tearDown(self) -> None:
        self.audio_store.clear()
        self.voice_cache.clear()
        shutil.rmtree(self.temp_dir, ignore_errors=True)

    def test_cache_key_isolates_voice_model_version_and_settings(self) -> None:
        disk_dir = self.temp_dir / "disk_cache"
        audio_cache = SynthesisAudioCache(
            max_items=16,
            max_total_bytes=4 * 1024 * 1024,
            disk_cache_dir=disk_dir,
        )

        models_dir = self.temp_dir / "models"
        models_dir.mkdir()
        src_onnx = DEFAULT_MODELS_DIR / f"{DEFAULT_VOICE_NAME}.onnx"
        src_cfg = DEFAULT_MODELS_DIR / f"{DEFAULT_VOICE_NAME}.onnx.json"
        for name in ("voice_v1", "voice_alt"):
            shutil.copy2(src_onnx, models_dir / f"{name}.onnx")
            shutil.copy2(src_cfg, models_dir / f"{name}.onnx.json")

        engine1 = OfflinePiperEngine(
            voice_name="voice_v1",
            models_dir=models_dir,
            cache=self.voice_cache,
            audio_cache=audio_cache,
        )

        # 1. Initial synthesis -> MISS, repeat -> HIT without re-synthesis
        with mock.patch.object(
            OfflinePiperEngine, "_stream_to_wave", wraps=engine1._stream_to_wave
        ) as spy_stream:
            w1, r1 = engine1.synthesize_to_bytes("Testing exact cache keys cleanly.", speed=1.0)
            w2, r2 = engine1.synthesize_to_bytes("Testing exact cache keys cleanly.", speed=1.0)
            self.assertFalse(r1.cache_hit)
            self.assertTrue(r2.cache_hit)
            self.assertEqual(w1, w2)
            self.assertEqual(spy_stream.call_count, 1)

            # 2. Different speed must miss and never return speed=1.0 audio
            w_fast, r_fast = engine1.synthesize_to_bytes("Testing exact cache keys cleanly.", speed=1.35)
            self.assertFalse(r_fast.cache_hit)
            self.assertNotEqual(len(w_fast), len(w1))
            self.assertEqual(spy_stream.call_count, 2)

            # 3. Different pause settings must miss
            _w_pause, r_pause = engine1.synthesize_to_bytes(
                "Testing exact cache keys cleanly.",
                speed=1.0,
                sentence_pause_ms=300,
            )
            self.assertFalse(r_pause.cache_hit)
            self.assertEqual(spy_stream.call_count, 3)

            # 4. Different preprocessing config must miss
            _w_prep, r_prep = engine1.synthesize_to_bytes(
                "Dr. Lee paid $100 today.",
                speed=1.0,
                preprocessing=PreprocessorConfig(enabled=True),
            )
            _w_prep2, r_prep2 = engine1.synthesize_to_bytes(
                "Dr. Lee paid $100 today.",
                speed=1.0,
                preprocessing=PreprocessorConfig(abbreviations=False, numbers_and_currency=False),
            )
            self.assertFalse(r_prep.cache_hit)
            self.assertFalse(r_prep2.cache_hit)

            # 5. Different voice_id must miss even with identical weights
            engine_alt = OfflinePiperEngine(
                voice_name="voice_alt",
                models_dir=models_dir,
                cache=self.voice_cache,
                audio_cache=audio_cache,
            )
            _w_alt, r_alt = engine_alt.synthesize_to_bytes("Testing exact cache keys cleanly.", speed=1.0)
            self.assertFalse(r_alt.cache_hit)

        # 6. Model version change (modifying voice_v1 config file) must invalidate & miss
        cfg_path = models_dir / "voice_v1.onnx.json"
        cfg_data = json.loads(cfg_path.read_text(encoding="utf-8"))
        old_version = compute_model_version(models_dir / "voice_v1.onnx", cfg_path)
        cfg_data["piper_version"] = "2.0.0-custom"
        cfg_path.write_text(json.dumps(cfg_data), encoding="utf-8")
        new_version = compute_model_version(models_dir / "voice_v1.onnx", cfg_path)
        self.assertNotEqual(old_version, new_version)

        engine1_updated = OfflinePiperEngine(
            voice_name="voice_v1",
            models_dir=models_dir,
            cache=self.voice_cache,
            audio_cache=audio_cache,
        )
        self.assertEqual(engine1_updated.model_version, new_version)
        _w_newver, r_newver = engine1_updated.synthesize_to_bytes(
            "Testing exact cache keys cleanly.", speed=1.0
        )
        self.assertFalse(r_newver.cache_hit)

        # 7. Explicit expected_settings mismatch guard refuses to return mismatched entry
        sig_a = SynthesisAudioCache.build_settings_signature(
            model_id="voice_v1",
            text="Manual guard check",
            speed=1.0,
            speaker_id=None,
            max_chunk_chars=360,
            sentence_pause_ms=120,
            paragraph_pause_ms=380,
            model_version="v1",
            preprocessing_fingerprint="default",
        )
        sig_b = dict(sig_a, speed=1.5)
        key_a = SynthesisAudioCache.build_key(
            model_id="voice_v1",
            text="Manual guard check",
            speed=1.0,
            speaker_id=None,
            max_chunk_chars=360,
            sentence_pause_ms=120,
            paragraph_pause_ms=380,
            model_version="v1",
            preprocessing_fingerprint="default",
        )
        audio_cache.put(key_a, w1, r1, settings=sig_a)
        self.assertIsNone(audio_cache.get(key_a, expected_settings=sig_b))
        self.assertGreaterEqual(audio_cache.settings_mismatches, 1)

    def test_corruption_detection_heals_and_regenerates(self) -> None:
        disk_dir = self.temp_dir / "corrupt_cache"
        audio_cache = SynthesisAudioCache(
            max_items=8,
            max_total_bytes=4 * 1024 * 1024,
            disk_cache_dir=disk_dir,
        )
        app = create_app(
            models_dir=DEFAULT_MODELS_DIR,
            default_voice=DEFAULT_VOICE_NAME,
            voice_cache=self.voice_cache,
            audio_store=self.audio_store,
            audio_cache=audio_cache,
            disk_cache_dir=disk_dir,
        )

        sentence = "Checksum verification catches damaged WAV files offline."
        with TestClient(app) as client:
            r1 = client.post("/api/tts", json={"text": sentence, "voice": DEFAULT_VOICE_NAME, "speed": 1.0})
            self.assertEqual(r1.status_code, 200)
            self.assertEqual(r1.headers.get("X-Cache"), "MISS")
            good_wav = r1.content

            # Case 1: Drop memory cache & corrupt disk .wav with random garbage bytes
            audio_cache.clear(include_disk=False)
            wav_files = list(disk_dir.glob("*.wav"))
            self.assertEqual(len(wav_files), 1)
            wav_files[0].write_bytes(b"NOT_A_VALID_RIFF_WAV_FILE_CORRUPTED" * 4)

            r2 = client.post("/api/tts", json={"text": sentence, "voice": DEFAULT_VOICE_NAME, "speed": 1.0})
            self.assertEqual(r2.status_code, 200)
            self.assertEqual(r2.headers.get("X-Cache"), "MISS")
            self.assertEqual(r2.content[:4], b"RIFF")
            self.assertEqual(r2.content[8:12], b"WAVE")
            self.assertGreater(len(r2.content), 10000)

            # Case 2: Flip 1 byte inside valid WAV PCM payload -> SHA-256 mismatch catches silent corruption
            audio_cache.clear(include_disk=False)
            wav_files = list(disk_dir.glob("*.wav"))
            tampered = bytearray(wav_files[0].read_bytes())
            tampered[-5] ^= 0xFF
            wav_files[0].write_bytes(bytes(tampered))

            r3 = client.post("/api/tts", json={"text": sentence, "voice": DEFAULT_VOICE_NAME, "speed": 1.0})
            self.assertEqual(r3.status_code, 200)
            self.assertEqual(r3.headers.get("X-Cache"), "MISS")
            self.assertEqual(r3.content[:4], b"RIFF")
            self.assertEqual(r3.content[8:12], b"WAVE")
            self.assertGreater(len(r3.content), 10000)

            # Subsequent repeat hits healed cache identically
            r4 = client.post("/api/tts", json={"text": sentence, "voice": DEFAULT_VOICE_NAME, "speed": 1.0})
            self.assertEqual(r4.headers.get("X-Cache"), "HIT")
            self.assertEqual(r4.content, r3.content)

            stats = client.get("/api/cache").json()
            self.assertGreaterEqual(stats["corruptions_detected"], 2)

    def test_cache_expiration_and_user_clear_endpoints(self) -> None:
        disk_dir = self.temp_dir / "ttl_cache"
        audio_cache = SynthesisAudioCache(
            max_items=8,
            max_total_bytes=4 * 1024 * 1024,
            ttl_seconds=0.25,
            disk_ttl_seconds=0.25,
            disk_cache_dir=disk_dir,
        )
        app = create_app(
            models_dir=DEFAULT_MODELS_DIR,
            default_voice=DEFAULT_VOICE_NAME,
            voice_cache=self.voice_cache,
            audio_store=self.audio_store,
            audio_cache=audio_cache,
            disk_cache_dir=disk_dir,
        )

        with TestClient(app) as client:
            r1 = client.post("/api/tts", json={"text": "Expiring cached sentence.", "speed": 1.0})
            self.assertEqual(r1.headers.get("X-Cache"), "MISS")
            r2 = client.post("/api/tts", json={"text": "Expiring cached sentence.", "speed": 1.0})
            self.assertEqual(r2.headers.get("X-Cache"), "HIT")

            # Wait for both memory + disk TTL to expire
            time.sleep(0.35)
            r3 = client.post("/api/tts", json={"text": "Expiring cached sentence.", "speed": 1.0})
            self.assertEqual(r3.headers.get("X-Cache"), "MISS")
            stats_after_exp = client.get("/api/cache").json()
            self.assertGreaterEqual(stats_after_exp["expirations"], 1)
            self.assertEqual(stats_after_exp["disk_entries"], 1)

            # User explicitly clears all cached files via REST endpoint
            cleared = client.delete("/api/cache?expired_only=false")
            self.assertEqual(cleared.status_code, 200)
            c_body = cleared.json()
            self.assertEqual(c_body["cleared_disk_entries"], 1)
            self.assertGreater(c_body["freed_bytes"], 1000)

            after_clear = client.get("/api/cache").json()
            self.assertEqual(after_clear["memory_entries"], 0)
            self.assertEqual(after_clear["disk_entries"], 0)
            self.assertEqual(list(disk_dir.glob("*.wav")), [])

    def test_concurrent_duplicate_synthesis_requests_coalesced(self) -> None:
        disk_dir = self.temp_dir / "coalesce_cache"
        audio_cache = SynthesisAudioCache(
            max_items=8,
            max_total_bytes=4 * 1024 * 1024,
            disk_cache_dir=disk_dir,
        )
        engine = OfflinePiperEngine(
            voice_name=DEFAULT_VOICE_NAME,
            models_dir=DEFAULT_MODELS_DIR,
            cache=self.voice_cache,
            audio_cache=audio_cache,
        )

        call_count = 0
        count_lock = threading.Lock()
        orig_stream = engine._stream_to_wave

        def tracked_stream(*args, **kwargs):
            nonlocal call_count
            time.sleep(0.05)  # Force concurrent threads to collide inside flight window
            with count_lock:
                call_count += 1
            return orig_stream(*args, **kwargs)

        results: list[bytes] = []
        errors: list[BaseException] = []
        barrier = threading.Barrier(4)

        def worker() -> None:
            try:
                barrier.wait(timeout=3.0)
                wav, _res = engine.synthesize_to_bytes("Coalesce duplicate requests.", speed=1.0)
                results.append(wav)
            except BaseException as exc:
                errors.append(exc)

        with mock.patch.object(engine, "_stream_to_wave", side_effect=tracked_stream):
            threads = [threading.Thread(target=worker) for _ in range(4)]
            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=15.0)

        self.assertEqual(errors, [])
        self.assertEqual(len(results), 4)
        self.assertEqual(call_count, 1)
        self.assertTrue(all(w == results[0] for w in results))

    def test_storage_budget_lru_eviction(self) -> None:
        disk_dir = self.temp_dir / "lru_disk"
        audio_cache = SynthesisAudioCache(
            max_items=2,
            max_total_bytes=4 * 1024 * 1024,
            max_disk_items=2,
            max_disk_bytes=4 * 1024 * 1024,
            disk_cache_dir=disk_dir,
        )
        engine = OfflinePiperEngine(
            voice_name=DEFAULT_VOICE_NAME,
            models_dir=DEFAULT_MODELS_DIR,
            cache=self.voice_cache,
            audio_cache=audio_cache,
        )

        engine.synthesize_to_bytes("Sentence one stays hot.", speed=1.0)
        time.sleep(0.02)
        engine.synthesize_to_bytes("Sentence two gets cold.", speed=1.0)
        time.sleep(0.02)
        # Re-read sentence one so it becomes MRU in both memory & disk
        _, hit_res = engine.synthesize_to_bytes("Sentence one stays hot.", speed=1.0)
        self.assertTrue(hit_res.cache_hit)
        time.sleep(0.02)
        # Writing sentence three must evict sentence two while retaining sentence one
        engine.synthesize_to_bytes("Sentence three enters cache.", speed=1.0)

        stats = audio_cache.stats()
        self.assertEqual(stats["memory_entries"], 2)
        self.assertEqual(stats["disk_entries"], 2)

        _, res1 = engine.synthesize_to_bytes("Sentence one stays hot.", speed=1.0)
        self.assertTrue(res1.cache_hit)

    def test_sqlite_persistent_index_rebuilds_across_restart_and_self_heals(self) -> None:
        disk_dir = self.temp_dir / "sqlite_index_cache"
        cache_a = SynthesisAudioCache(
            max_items=2,
            max_total_bytes=4 * 1024 * 1024,
            max_disk_items=10,
            max_disk_bytes=4 * 1024 * 1024,
            disk_cache_dir=disk_dir,
        )
        eng_a = OfflinePiperEngine(
            voice_name=DEFAULT_VOICE_NAME,
            models_dir=DEFAULT_MODELS_DIR,
            cache=self.voice_cache,
            audio_cache=cache_a,
        )
        eng_a.synthesize_to_bytes("First persistent SQLite sentence.", speed=1.0)
        eng_a.synthesize_to_bytes("Second persistent SQLite sentence.", speed=1.0)

        db_file = disk_dir / ".cache_index.sqlite3"
        self.assertTrue(db_file.is_file())

        # Reopen fresh instance: must populate _disk_index from SQLite without reading .meta.json files
        with mock.patch.object(
            json,
            "loads",
            side_effect=AssertionError("Cold restart with warm SQLite index must not parse .meta.json"),
        ):
            cache_b = SynthesisAudioCache(
                max_items=2,
                max_total_bytes=4 * 1024 * 1024,
                max_disk_items=10,
                max_disk_bytes=4 * 1024 * 1024,
                disk_cache_dir=disk_dir,
            )
            stats_b = cache_b.stats()
            self.assertEqual(stats_b["disk_entries"], 2)

        # Corrupt SQLite DB file intentionally: next startup must self-heal by scanning JSON files
        db_file.write_bytes(b"NOT_A_VALID_SQLITE_DB_HEADER")
        cache_c = SynthesisAudioCache(
            max_items=2,
            max_total_bytes=4 * 1024 * 1024,
            max_disk_items=10,
            max_disk_bytes=4 * 1024 * 1024,
            disk_cache_dir=disk_dir,
        )
        self.assertEqual(cache_c.stats()["disk_entries"], 2)


if __name__ == "__main__":
    unittest.main(verbosity=2)
