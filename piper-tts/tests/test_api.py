"""FastAPI REST API tests for offline Piper CPU Text-to-Speech."""

from __future__ import annotations

import io
import sys
import unittest
import wave
from pathlib import Path

from fastapi.testclient import TestClient

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from src.api import create_app  # noqa: E402
from src.audio_store import BoundedAudioStore, SynthesisAudioCache  # noqa: E402
from src.model_cache import InferenceConcurrencyLimiter, VoiceModelCache  # noqa: E402
from src.tts_engine import DEFAULT_MODELS_DIR  # noqa: E402


class TestPiperFastAPI(unittest.TestCase):
    def setUp(self) -> None:
        self.cache = VoiceModelCache(max_cached_models=2)
        self.audio_store = BoundedAudioStore(max_items=64, max_total_bytes=16 * 1024 * 1024)
        self.audio_cache = SynthesisAudioCache(max_items=32, max_total_bytes=8 * 1024 * 1024)
        self.limiter = InferenceConcurrencyLimiter(max_concurrent=2, max_waiting=4, acquire_timeout_sec=5.0)
        self.app = create_app(
            models_dir=DEFAULT_MODELS_DIR,
            voice_cache=self.cache,
            audio_store=self.audio_store,
            audio_cache=self.audio_cache,
            limiter=self.limiter,
            max_request_bytes=4096,
        )

    def tearDown(self) -> None:
        self.audio_cache.clear()
        self.audio_store.clear()
        self.cache.clear()

    def test_health_voices_and_swagger_docs_expose_no_internal_paths(self) -> None:
        with TestClient(self.app) as client:
            health = client.get("/api/health")
            self.assertEqual(health.status_code, 200)
            body = health.json()
            self.assertEqual(body["status"], "ok")
            self.assertTrue(body["offline"])
            self.assertEqual(body["provider"], "CPUExecutionProvider")
            self.assertTrue(body["model_ready"])
            self.assertGreaterEqual(body["voices_available"], 1)
            self.assertNotIn(":\\", health.text)
            self.assertNotIn("PDFREADER", health.text)

            voices = client.get("/api/voices")
            self.assertEqual(voices.status_code, 200)
            vdata = voices.json()
            self.assertGreaterEqual(vdata["count"], 1)
            self.assertIn("en_US-lessac-medium", [v["id"] for v in vdata["voices"]])
            self.assertNotIn(":\\", voices.text)
            self.assertNotIn("model_path", voices.text)

            docs = client.get("/docs")
            self.assertEqual(docs.status_code, 200)
            self.assertIn("SwaggerUIBundle", docs.text)

            schema = client.get("/openapi.json")
            self.assertEqual(schema.status_code, 200)
            paths = schema.json()["paths"]
            for expected in ("/api/tts", "/api/tts/batch", "/api/voices", "/api/health"):
                self.assertIn(expected, paths)

    def test_post_tts_returns_valid_wav_and_reuses_cached_model(self) -> None:
        with TestClient(self.app) as client:
            res1 = client.post(
                "/api/tts",
                json={"text": "Hello from local FastAPI Piper!", "voice": "en_US-lessac-medium"},
            )
            self.assertEqual(res1.status_code, 200)
            self.assertEqual(res1.headers["content-type"], "audio/wav")
            self.assertEqual(res1.headers["x-voice-id"], "en_US-lessac-medium")

            with wave.open(io.BytesIO(res1.content), "rb") as wf:
                self.assertEqual(wf.getnchannels(), 1)
                self.assertEqual(wf.getsampwidth(), 2)
                self.assertEqual(wf.getframerate(), 22050)
                self.assertGreater(wf.getnframes(), 0)

            res2 = client.post("/api/tts", json={"text": "Second request uses cached model.", "speed": 1.3})
            self.assertEqual(res2.status_code, 200)
            self.assertEqual(self.cache.load_count, 1)
            self.assertGreaterEqual(self.cache.cache_hits, 1)

    def test_post_tts_batch_preserves_order_and_serves_audio_references(self) -> None:
        sentences = [
            "Sentence zero comes first.",
            "Sentence one stays in second place.",
            "Sentence two closes cleanly.",
        ]
        with TestClient(self.app) as client:
            res = client.post(
                "/api/tts/batch",
                json={"sentences": sentences, "voice": "en_US-lessac-medium", "speed": 1.1},
            )
            self.assertEqual(res.status_code, 200)
            payload = res.json()
            self.assertEqual(payload["total_sentences"], 3)
            self.assertEqual([item["index"] for item in payload["items"]], [0, 1, 2])
            self.assertEqual([item["text"] for item in payload["items"]], sentences)
            self.assertGreater(payload["total_duration_sec"], 0.5)

            for item in payload["items"]:
                clip_resp = client.get(item["audio_url"])
                self.assertEqual(clip_resp.status_code, 200)
                self.assertEqual(clip_resp.headers["content-type"], "audio/wav")
                self.assertEqual(len(clip_resp.content), item["size_bytes"])
                with wave.open(io.BytesIO(clip_resp.content), "rb") as wf:
                    self.assertEqual(wf.getframerate(), item["sample_rate"])
                    self.assertGreater(wf.getnframes(), 0)

            missing_clip = client.get("/api/tts/audio/00000000000000000000000000000000")
            self.assertEqual(missing_clip.status_code, 404)

    def test_validation_cors_payload_limit_and_sanitized_errors(self) -> None:
        with TestClient(self.app) as client:
            # CORS preflight for local frontend
            cors = client.options(
                "/api/tts",
                headers={
                    "Origin": "http://localhost:3002",
                    "Access-Control-Request-Method": "POST",
                },
            )
            self.assertEqual(cors.status_code, 200)
            self.assertEqual(cors.headers.get("access-control-allow-origin"), "http://localhost:3002")

            # Missing local voice -> 404 without exposing filesystem paths
            not_found = client.post(
                "/api/tts",
                json={"text": "Test missing voice", "voice": "nonexistent_voice"},
            )
            self.assertEqual(not_found.status_code, 404)
            self.assertNotIn(":\\", not_found.text)
            self.assertNotIn("PDFREADER", not_found.text)

            # Path traversal voice -> 422 Pydantic validation failure
            traversal = client.post("/api/tts", json={"text": "Hello", "voice": "../secret"})
            self.assertEqual(traversal.status_code, 422)

            # Empty / punctuation-only text -> 422 / 400
            blank = client.post("/api/tts", json={"text": "   \n\t "})
            self.assertEqual(blank.status_code, 422)
            non_speakable = client.post("/api/tts", json={"text": "--- ... !!!"})
            self.assertEqual(non_speakable.status_code, 400)

            # Oversized body -> 413 Payload Too Large
            oversized = client.post("/api/tts", json={"text": "a " * 2500})
            self.assertEqual(oversized.status_code, 413)
            self.assertEqual(oversized.json()["error"], "payload_too_large")

    def test_audio_cache_hit_and_background_jobs(self) -> None:
        import time

        with TestClient(self.app) as client:
            first = client.post("/api/tts", json={"text": "Cache test phrase."})
            self.assertEqual(first.status_code, 200)
            self.assertEqual(first.headers.get("x-cache"), "MISS")

            second = client.post("/api/tts", json={"text": "Cache test phrase."})
            self.assertEqual(second.status_code, 200)
            self.assertEqual(second.headers.get("x-cache"), "HIT")
            self.assertEqual(first.content, second.content)

            # Submit background job and poll until completed
            job_res = client.post(
                "/api/tts/jobs",
                json={"text": "Background sentence one. Background sentence two."},
            )
            self.assertEqual(job_res.status_code, 202)
            job_id = job_res.json()["job_id"]

            final_job = None
            for _ in range(40):
                poll = client.get(f"/api/tts/jobs/{job_id}")
                self.assertEqual(poll.status_code, 200)
                final_job = poll.json()
                if final_job["status"] in ("completed", "failed", "cancelled"):
                    break
                time.sleep(0.05)

            self.assertIsNotNone(final_job)
            self.assertEqual(final_job["status"], "completed")
            self.assertEqual(final_job["progress_pct"], 100.0)
            self.assertTrue(final_job["audio_url"])

            audio_resp = client.get(final_job["audio_url"])
            self.assertEqual(audio_resp.status_code, 200)
            self.assertEqual(audio_resp.headers["content-type"], "audio/wav")

            missing_job = client.get("/api/tts/jobs/nonexistent")
            self.assertEqual(missing_job.status_code, 404)

            metrics = client.get("/api/metrics")
            self.assertEqual(metrics.status_code, 200)
            mdata = metrics.json()
            self.assertGreaterEqual(mdata["cpu_count"], 1)
            self.assertEqual(mdata["cpu_metric_kind"], "measured")
            self.assertGreater(mdata["process_rss_mb"], 0)
            self.assertEqual(mdata["ram_metric_kind"], "measured")
            self.assertIn(mdata["model_loading_status"], ("ready", "loading", "unloaded"))
            self.assertGreaterEqual(mdata["uptime_sec"], 0)
            self.assertGreaterEqual(mdata["total_syntheses"], 2)
            self.assertGreater(mdata["total_audio_sec"], 0.2)
            self.assertEqual(mdata["speed_metric_kind"], "measured")
            self.assertGreaterEqual(mdata["audio_cache"]["hits"], 1)
            self.assertNotIn(":\\", metrics.text)

    def test_cache_hit_bypasses_blocked_worker(self) -> None:
        import concurrent.futures
        import threading
        import time
        from unittest.mock import patch
        from src.tts_engine import OfflinePiperEngine

        entered_slow = threading.Event()
        release_slow = threading.Event()
        orig_synthesize = OfflinePiperEngine.synthesize_to_bytes

        def guarded_synthesize(self_eng, *args, **kwargs):
            text_arg = kwargs.get("text", args[0] if args else "")
            if text_arg == "SLOW_BLOCKING_JOB":
                entered_slow.set()
                release_slow.wait(timeout=5.0)
            return orig_synthesize(self_eng, *args, **kwargs)

        with TestClient(self.app) as client:
            warm = client.post("/api/tts", json={"text": "Warm fast-path sentence."})
            self.assertEqual(warm.status_code, 200)
            self.assertEqual(warm.headers.get("x-cache"), "MISS")

            with patch.object(OfflinePiperEngine, "synthesize_to_bytes", guarded_synthesize):
                with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
                    slow_future = pool.submit(
                        client.post, "/api/tts", json={"text": "SLOW_BLOCKING_JOB"}
                    )
                    self.assertTrue(
                        entered_slow.wait(timeout=3.0),
                        "Slow job did not enter worker thread",
                    )
                    try:
                        t0 = time.perf_counter()
                        fast_hit = client.post(
                            "/api/tts", json={"text": "Warm fast-path sentence."}
                        )
                        hit_ms = (time.perf_counter() - t0) * 1000.0
                        self.assertEqual(fast_hit.status_code, 200)
                        self.assertEqual(fast_hit.headers.get("x-cache"), "HIT")
                        self.assertEqual(fast_hit.content, warm.content)
                        self.assertLess(hit_ms, 500.0)
                    finally:
                        release_slow.set()
                    slow_res = slow_future.result(timeout=10.0)
                    self.assertEqual(slow_res.status_code, 200)

    def test_tts_jobs_pagination_limit_and_offset(self) -> None:
        with TestClient(self.app) as client:
            job_ids = []
            for idx in range(3):
                resp = client.post(
                    "/api/tts/jobs",
                    json={"text": f"Paginated background job {idx}."},
                )
                self.assertEqual(resp.status_code, 202)
                job_ids.append(resp.json()["job_id"])

            page_zero = client.get("/api/tts/jobs?limit=2&offset=0")
            self.assertEqual(page_zero.status_code, 200)
            p0_ids = [item["job_id"] for item in page_zero.json()["jobs"]]
            self.assertEqual(len(p0_ids), 2)

            page_two = client.get("/api/tts/jobs?limit=2&offset=2")
            self.assertEqual(page_two.status_code, 200)
            p2_ids = [item["job_id"] for item in page_two.json()["jobs"]]
            self.assertGreaterEqual(len(p2_ids), 1)
            self.assertTrue(set(p0_ids).isdisjoint(set(p2_ids)))

    def test_tts_stream_emits_ndjson_wav_chunks_and_populates_cache(self) -> None:
        import base64
        import json

        multi_text = "Streaming sentence one begins fast. Streaming sentence two follows smoothly."
        with TestClient(self.app) as client:
            resp = client.post("/api/tts/stream", json={"text": multi_text})
            self.assertEqual(resp.status_code, 200)
            self.assertEqual(resp.headers.get("x-cache"), "MISS")
            lines = [json.loads(line) for line in resp.text.strip().splitlines() if line.strip()]
            self.assertGreaterEqual(len(lines), 2)
            for expected_idx, item in enumerate(lines):
                self.assertEqual(item["chunk_index"], expected_idx)
                self.assertFalse(item["cache_hit"])
                chunk_wav = base64.b64decode(item["audio_base64"])
                self.assertEqual(chunk_wav[:4], b"RIFF")
                self.assertEqual(chunk_wav[8:12], b"WAVE")
                self.assertGreater(item["audio_duration_sec"], 0.1)

            # Full utterance was cached during streaming; replay should hit immediately
            replay_stream = client.post("/api/tts/stream", json={"text": multi_text})
            self.assertEqual(replay_stream.status_code, 200)
            self.assertEqual(replay_stream.headers.get("x-cache"), "HIT")
            replay_lines = [
                json.loads(line) for line in replay_stream.text.strip().splitlines() if line.strip()
            ]
            self.assertEqual(len(replay_lines), 1)
            self.assertTrue(replay_lines[0]["cache_hit"])
            replay_wav = base64.b64decode(replay_lines[0]["audio_base64"])
            self.assertEqual(replay_wav[:4], b"RIFF")

            # Also hits regular /api/tts endpoint
            full_hit = client.post("/api/tts", json={"text": multi_text})
            self.assertEqual(full_hit.status_code, 200)
            self.assertEqual(full_hit.headers.get("x-cache"), "HIT")
            self.assertEqual(full_hit.content, replay_wav)

    def test_batch_cache_hit_fast_path_and_catalog_high_voices(self) -> None:
        from unittest.mock import patch
        from src.tts_engine import OfflinePiperEngine

        sentences = ["Batch cache sentence A.", "Batch cache sentence B."]
        with TestClient(self.app) as client:
            first = client.post("/api/tts/batch", json={"sentences": sentences})
            self.assertEqual(first.status_code, 200)

            with patch.object(
                OfflinePiperEngine,
                "synthesize_to_bytes",
                side_effect=AssertionError("Cached batch must not call synthesize_to_bytes"),
            ):
                second = client.post("/api/tts/batch", json={"sentences": sentences})
            self.assertEqual(second.status_code, 200)
            self.assertEqual(second.json()["total_sentences"], 2)

            catalog = client.get("/api/voices/catalog?include_remote=false")
            self.assertEqual(catalog.status_code, 200)
            ids = {item["id"] for item in catalog.json()["voices"]}
            self.assertIn("en_US-ryan-high", ids)
            self.assertIn("en_GB-cori-high", ids)


if __name__ == "__main__":
    unittest.main(verbosity=2)
