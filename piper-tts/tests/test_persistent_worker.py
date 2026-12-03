"""Tests for PersistentPiperService, bounded queueing, graceful shutdown, and safe voice switching."""

from __future__ import annotations

import os
import shutil
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

import onnxruntime as ort

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from src.audio_store import BoundedAudioStore, SynthesisAudioCache  # noqa: E402
from src.errors import TTSBusyError, TTSCancelledError, TTSConfigurationError  # noqa: E402
from src.model_cache import (  # noqa: E402
    DEFAULT_INTRA_OP_THREADS,
    GLOBAL_VOICE_CACHE,
    VoiceModelCache,
    _build_session_options,
    resolve_default_intra_op_threads,
)
from src.persistent_worker import (  # noqa: E402
    PRIORITY_HIGH,
    PRIORITY_LOW,
    PRIORITY_NORMAL,
    PersistentPiperService,
)
from src.tts_engine import DEFAULT_MODELS_DIR, OfflinePiperEngine  # noqa: E402


class TestPersistentWorkerArchitecture(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = Path(tempfile.mkdtemp(prefix="piper_persist_test_"))
        self.voice_cache = VoiceModelCache(max_cached_models=2)
        self.audio_cache = SynthesisAudioCache(max_items=16, max_total_bytes=4 * 1024 * 1024)
        self.audio_store = BoundedAudioStore(max_items=16, max_total_bytes=4 * 1024 * 1024)

    def tearDown(self) -> None:
        self.audio_cache.clear()
        self.audio_store.clear()
        self.voice_cache.clear()
        shutil.rmtree(self.temp_dir, ignore_errors=True)

    def test_controlled_worker_concurrency_and_bounded_queue(self) -> None:
        service = PersistentPiperService(
            models_dir=DEFAULT_MODELS_DIR,
            max_workers=1,
            max_queue_size=1,
            voice_cache=self.voice_cache,
            audio_cache=self.audio_cache,
            audio_store=self.audio_store,
        )
        try:
            gate = threading.Event()
            entered = threading.Event()
            max_observed_active = 0

            def blocking_task() -> str:
                nonlocal max_observed_active
                entered.set()
                max_observed_active = max(max_observed_active, service.stats["active_workers"])
                gate.wait(timeout=5.0)
                return "done"

            fut1 = service.submit(blocking_task)
            self.assertTrue(entered.wait(timeout=2.0))

            # Queue size is 1: fut2 fits in queue, fut3 exceeds queue capacity -> TTSBusyError
            fut2 = service.submit(lambda: "second")
            with self.assertRaises(TTSBusyError):
                service.submit(lambda: "overflow")

            gate.set()
            self.assertEqual(fut1.result(timeout=2.0), "done")
            self.assertEqual(fut2.result(timeout=2.0), "second")
            self.assertEqual(max_observed_active, 1)
            self.assertEqual(service.stats["rejected_requests"], 1)
        finally:
            service.shutdown(wait=True, timeout_sec=2.0)

    def test_graceful_shutdown_cancels_queued_and_rejects_new_tasks(self) -> None:
        service = PersistentPiperService(
            models_dir=DEFAULT_MODELS_DIR,
            max_workers=1,
            max_queue_size=4,
            voice_cache=self.voice_cache,
            audio_cache=self.audio_cache,
            audio_store=self.audio_store,
        )
        gate = threading.Event()
        started = threading.Event()

        def inflight() -> str:
            started.set()
            gate.wait(timeout=2.0)
            return "finished-cleanly"

        fut_active = service.submit(inflight)
        self.assertTrue(started.wait(timeout=2.0))
        fut_queued = service.submit(lambda: "should-cancel")

        # Release in-flight task slightly after calling shutdown in another thread
        threading.Timer(0.05, gate.set).start()
        service.shutdown(wait=True, timeout_sec=3.0)

        self.assertEqual(fut_active.result(timeout=1.0), "finished-cleanly")
        with self.assertRaises(TTSCancelledError):
            fut_queued.result(timeout=1.0)
        with self.assertRaises(TTSCancelledError):
            service.submit(lambda: "after-shutdown")
        self.assertTrue(service.stats["shutting_down"])

    def test_model_initialization_failure_isolation(self) -> None:
        bad_dir = self.temp_dir / "bad_models"
        bad_dir.mkdir()
        (bad_dir / "broken_voice.onnx").write_bytes(b"not-a-valid-onnx-model")
        (bad_dir / "broken_voice.onnx.json").write_text("{bad json", encoding="utf-8")

        service = PersistentPiperService(
            models_dir=bad_dir,
            default_voice="broken_voice",
            max_workers=1,
            max_queue_size=2,
            voice_cache=self.voice_cache,
            audio_cache=self.audio_cache,
            audio_store=self.audio_store,
        )
        try:
            self.assertFalse(service.warmup("broken_voice"))
            self.assertIsNotNone(service.startup_error)
            self.assertEqual(self.voice_cache.failed_loads, 1)
            self.assertEqual(self.voice_cache.cached_model_names, [])

            with self.assertRaises(TTSConfigurationError):
                self.voice_cache.get_or_load(bad_dir / "broken_voice.onnx")
        finally:
            service.shutdown(wait=True, timeout_sec=2.0)

    def test_safe_voice_switching_respects_active_leases(self) -> None:
        # Prepare a second isolated voice alias via symlink/copy of the local lessac voice
        alt_dir = self.temp_dir / "voices"
        alt_dir.mkdir()
        src_onnx = DEFAULT_MODELS_DIR / "en_US-lessac-medium.onnx"
        src_json = DEFAULT_MODELS_DIR / "en_US-lessac-medium.onnx.json"
        for name in ("voice_alpha", "voice_beta"):
            shutil.copy2(src_onnx, alt_dir / f"{name}.onnx")
            shutil.copy2(src_json, alt_dir / f"{name}.onnx.json")

        # Cache max 1 idle model: while alpha holds an active lease, loading beta must not evict alpha
        tight_cache = VoiceModelCache(max_cached_models=1)
        with tight_cache.acquire_lease(alt_dir / "voice_alpha.onnx") as lease_alpha:
            self.assertEqual(lease_alpha.active_leases, 1)
            with tight_cache.acquire_lease(alt_dir / "voice_beta.onnx") as lease_beta:
                self.assertEqual(lease_beta.active_leases, 1)
                self.assertIn("voice_alpha", tight_cache.cached_model_names)
                self.assertIn("voice_beta", tight_cache.cached_model_names)

        # Once both leases exit, switching cleanly evicts idle entries down to capacity
        engine_a = OfflinePiperEngine(voice_name="voice_alpha", models_dir=alt_dir, cache=tight_cache)
        wav_a, res_a = engine_a.synthesize_to_bytes("Voice alpha offline check.", use_cache=False)
        engine_b = OfflinePiperEngine(voice_name="voice_beta", models_dir=alt_dir, cache=tight_cache)
        wav_b, res_b = engine_b.synthesize_to_bytes("Voice beta offline check.", use_cache=False)
        self.assertGreater(len(wav_a), 1000)
        self.assertGreater(len(wav_b), 1000)
        self.assertEqual(res_a.providers, ["CPUExecutionProvider"])
        self.assertEqual(res_b.providers, ["CPUExecutionProvider"])
        tight_cache.clear()

    def test_priority_queue_executes_high_ahead_of_low(self) -> None:
        service = PersistentPiperService(
            models_dir=DEFAULT_MODELS_DIR,
            max_workers=1,
            max_queue_size=8,
            voice_cache=self.voice_cache,
            audio_cache=self.audio_cache,
            audio_store=self.audio_store,
        )
        gate = threading.Event()
        order: list[str] = []

        def blocking_head() -> str:
            gate.wait(timeout=2.0)
            return "blocker"

        def record(tag: str) -> str:
            order.append(tag)
            return tag

        try:
            f_block = service.submit(blocking_head, priority=PRIORITY_NORMAL)
            time.sleep(0.05)  # Ensure worker is inside blocking_head before queuing remainder
            f_low1 = service.submit(lambda: record("low-1"), priority=PRIORITY_LOW)
            f_low2 = service.submit(lambda: record("low-2"), priority=PRIORITY_LOW)
            f_norm = service.submit(lambda: record("normal"), priority=PRIORITY_NORMAL)
            f_high = service.submit(lambda: record("high"), priority=PRIORITY_HIGH)

            gate.set()
            self.assertEqual(f_block.result(timeout=3.0), "blocker")
            self.assertEqual(f_high.result(timeout=3.0), "high")
            self.assertEqual(f_norm.result(timeout=3.0), "normal")
            self.assertEqual(f_low1.result(timeout=3.0), "low-1")
            self.assertEqual(f_low2.result(timeout=3.0), "low-2")

            self.assertEqual(order, ["high", "normal", "low-1", "low-2"])
        finally:
            gate.set()
            service.shutdown(wait=True, timeout_sec=2.0)

    def test_inflight_dedupe_coalesces_identical_requests(self) -> None:
        service = PersistentPiperService(
            models_dir=DEFAULT_MODELS_DIR,
            max_workers=1,
            max_queue_size=6,
            voice_cache=self.voice_cache,
            audio_cache=self.audio_cache,
            audio_store=self.audio_store,
        )
        gate = threading.Event()
        call_count = 0
        count_lock = threading.Lock()

        def expensive_synthesis() -> str:
            nonlocal call_count
            gate.wait(timeout=2.0)
            with count_lock:
                call_count += 1
            return "shared-wav-result"

        try:
            f1 = service.submit(expensive_synthesis, dedupe_key="lessac:1.0:hello")
            f2 = service.submit(expensive_synthesis, dedupe_key="lessac:1.0:hello")
            f3 = service.submit(expensive_synthesis, dedupe_key="lessac:1.0:hello")
            self.assertIs(f1, f2)
            self.assertIs(f2, f3)

            gate.set()
            self.assertEqual(f1.result(timeout=3.0), "shared-wav-result")
            self.assertEqual(f2.result(timeout=3.0), "shared-wav-result")
            self.assertEqual(f3.result(timeout=3.0), "shared-wav-result")
            self.assertEqual(call_count, 1)

            stats = service.stats
            self.assertEqual(stats["coalesced_requests"], 2)
            self.assertEqual(stats["completed_requests"], 1)

            # Once completed, a new submission with the same key executes fresh
            f4 = service.submit(expensive_synthesis, dedupe_key="lessac:1.0:hello")
            self.assertIsNot(f4, f1)
            self.assertEqual(f4.result(timeout=3.0), "shared-wav-result")
            self.assertEqual(call_count, 2)
        finally:
            gate.set()
            service.shutdown(wait=True, timeout_sec=2.0)

    def test_low_resource_ort_and_cache_defaults(self) -> None:
        opts = _build_session_options(
            DEFAULT_INTRA_OP_THREADS,
            ort.GraphOptimizationLevel.ORT_ENABLE_ALL,
        )
        self.assertFalse(opts.enable_cpu_mem_arena)
        self.assertTrue(opts.enable_mem_pattern)
        self.assertEqual(opts.intra_op_num_threads, DEFAULT_INTRA_OP_THREADS)

        if not os.environ.get("PIPER_CPU_THREADS"):
            cpu_count = os.cpu_count() or 4
            if cpu_count >= 8:
                self.assertLessEqual(DEFAULT_INTRA_OP_THREADS, 4)

        if not os.environ.get("PIPER_MAX_CACHED_MODELS"):
            self.assertEqual(GLOBAL_VOICE_CACHE._max_cached, 1)

        with mock.patch.dict(os.environ, {}, clear=True):
            with mock.patch("os.cpu_count", return_value=12):
                self.assertEqual(resolve_default_intra_op_threads(), 4)
            with mock.patch("os.cpu_count", return_value=4):
                self.assertEqual(resolve_default_intra_op_threads(), 2)
            with mock.patch.dict(os.environ, {"PIPER_CPU_THREADS": "2"}):
                self.assertEqual(resolve_default_intra_op_threads(), 2)

    def test_cancelled_tasks_do_not_inflate_completed_count(self) -> None:
        service = PersistentPiperService(
            models_dir=DEFAULT_MODELS_DIR,
            max_workers=1,
            max_queue_size=4,
            voice_cache=self.voice_cache,
            audio_cache=self.audio_cache,
            audio_store=self.audio_store,
        )
        try:
            gate = threading.Event()
            entered = threading.Event()

            def blocking_task() -> str:
                entered.set()
                gate.wait(timeout=5.0)
                return "ok"

            f1 = service.submit(blocking_task)
            self.assertTrue(entered.wait(timeout=2.0))

            cancel_evt = threading.Event()
            cancel_evt.set()
            f_cancelled = service.submit(lambda: "never", cancel_event=cancel_evt)

            gate.set()
            self.assertEqual(f1.result(timeout=2.0), "ok")
            with self.assertRaises(TTSCancelledError):
                f_cancelled.result(timeout=2.0)

            stats = service.stats
            self.assertEqual(stats["completed_requests"], 1)
            self.assertEqual(stats["cancelled_requests"], 1)
        finally:
            service.shutdown(wait=True, timeout_sec=2.0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
