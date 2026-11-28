"""Tests for document-scoped prioritization, bounded background queueing, and prefetch cancellation."""

from __future__ import annotations

import shutil
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

from fastapi.testclient import TestClient

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from src.api import create_app  # noqa: E402
from src.audio_store import BoundedAudioStore, SynthesisAudioCache  # noqa: E402
from src.errors import TTSCancelledError  # noqa: E402
from src.model_cache import VoiceModelCache  # noqa: E402
from src.persistent_worker import (  # noqa: E402
    PRIORITY_HIGH,
    PRIORITY_NORMAL,
    PersistentPiperService,
)
from src.tts_engine import DEFAULT_MODELS_DIR, DEFAULT_VOICE_NAME  # noqa: E402


class TestBackgroundPrefetchArchitecture(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = Path(tempfile.mkdtemp(prefix="piper_bg_prefetch_"))
        self.voice_cache = VoiceModelCache(max_cached_models=1)
        self.audio_cache = SynthesisAudioCache(max_items=16, max_total_bytes=4 * 1024 * 1024)
        self.audio_store = BoundedAudioStore(
            max_items=16,
            max_total_bytes=2 * 1024 * 1024,
            spill_dir=self.temp_dir / "jobs",
            spill_threshold_bytes=16 * 1024,
        )

    def tearDown(self) -> None:
        self.audio_cache.clear()
        self.audio_store.clear()
        self.voice_cache.clear()
        shutil.rmtree(self.temp_dir, ignore_errors=True)

    def test_document_prioritization_and_cancellation_of_stale_prefetches(self) -> None:
        service = PersistentPiperService(
            models_dir=DEFAULT_MODELS_DIR,
            max_workers=1,
            max_queue_size=8,
            voice_cache=self.voice_cache,
            audio_cache=self.audio_cache,
            audio_store=self.audio_store,
        )
        gate = threading.Event()
        executed: list[str] = []

        def blocker() -> str:
            gate.wait(timeout=2.0)
            return "blocker-done"

        try:
            f_block = service.submit(blocker, priority=PRIORITY_HIGH, document_id="doc-a")
            time.sleep(0.05)

            f_pref1 = service.submit(
                lambda: executed.append("doc-a-pref-1") or "a1",
                priority=PRIORITY_NORMAL,
                document_id="doc-a",
            )
            f_pref2 = service.submit(
                lambda: executed.append("doc-a-pref-2") or "a2",
                priority=PRIORITY_NORMAL,
                document_id="doc-a",
            )
            # Active user switches to doc-b -> cancel stale doc-a prefetches & prioritize doc-b
            cancelled = service.cancel_tasks(exclude_document_id="doc-b", priority_min=PRIORITY_NORMAL)
            self.assertEqual(cancelled, 2)

            f_doc_b = service.submit(
                lambda: executed.append("doc-b-live") or "b1",
                priority=PRIORITY_HIGH,
                document_id="doc-b",
            )
            gate.set()

            self.assertEqual(f_block.result(timeout=3.0), "blocker-done")
            self.assertEqual(f_doc_b.result(timeout=3.0), "b1")
            with self.assertRaises(TTSCancelledError):
                f_pref1.result(timeout=2.0)
            with self.assertRaises(TTSCancelledError):
                f_pref2.result(timeout=2.0)

            self.assertEqual(executed, ["doc-b-live"])
            self.assertGreaterEqual(service.stats["cancelled_requests"], 2)
        finally:
            gate.set()
            service.shutdown(wait=True, timeout_sec=2.0)

    def test_api_accepts_priority_document_id_and_cancel_endpoint(self) -> None:
        app = create_app(
            models_dir=DEFAULT_MODELS_DIR,
            default_voice=DEFAULT_VOICE_NAME,
            voice_cache=self.voice_cache,
            audio_store=self.audio_store,
            audio_cache=self.audio_cache,
            disk_cache_dir=self.temp_dir / "audio",
        )
        with TestClient(app) as client:
            r_pref = client.post(
                "/api/tts",
                json={
                    "text": "Prefetched sentence for active document.",
                    "voice": DEFAULT_VOICE_NAME,
                    "speed": 1.0,
                    "priority": "normal",
                    "document_id": "pdf-long-doc-1",
                },
            )
            self.assertEqual(r_pref.status_code, 200)
            self.assertEqual(r_pref.content[:4], b"RIFF")

            # Live interactive hit from prefetch cache
            r_live = client.post(
                "/api/tts",
                json={
                    "text": "Prefetched sentence for active document.",
                    "voice": DEFAULT_VOICE_NAME,
                    "speed": 1.0,
                    "priority": "high",
                    "document_id": "pdf-long-doc-1",
                },
            )
            self.assertEqual(r_live.status_code, 200)
            self.assertEqual(r_live.headers.get("X-Cache"), "HIT")

            cancel_resp = client.post(
                "/api/tts/prefetch/cancel",
                json={"document_id": "pdf-long-doc-1", "priority_min": "normal"},
            )
            self.assertEqual(cancel_resp.status_code, 200)
            self.assertIn("cancelled_count", cancel_resp.json())


if __name__ == "__main__":
    unittest.main(verbosity=2)
