"""Platform API tests: API key authentication, rate limiting, download headers, job list, and SDK example."""

from __future__ import annotations

import json
import sys
import time
import unittest
from pathlib import Path

from fastapi.testclient import TestClient

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from examples.python_client import PiperTTSClient  # noqa: E402
from src.api import create_app  # noqa: E402
from src.errors import sanitize_public_error  # noqa: E402
from src.platform_security import SlidingWindowRateLimiter  # noqa: E402
from src.audio_store import BoundedAudioStore, SynthesisAudioCache  # noqa: E402
from src.model_cache import InferenceConcurrencyLimiter, VoiceModelCache  # noqa: E402
from src.tts_engine import DEFAULT_MODELS_DIR  # noqa: E402


class TestPiperDeveloperPlatform(unittest.TestCase):
    def setUp(self) -> None:
        self.cache = VoiceModelCache(max_cached_models=1)
        self.audio_store = BoundedAudioStore(max_items=32, max_total_bytes=8 * 1024 * 1024)
        self.audio_cache = SynthesisAudioCache(max_items=16, max_total_bytes=4 * 1024 * 1024)
        self.limiter = InferenceConcurrencyLimiter(max_concurrent=2, max_waiting=4, acquire_timeout_sec=5.0)
        self.app = create_app(
            models_dir=DEFAULT_MODELS_DIR,
            voice_cache=self.cache,
            audio_store=self.audio_store,
            audio_cache=self.audio_cache,
            limiter=self.limiter,
            api_keys=["smartpdf:secret-key-1", "mobile-app:secret-key-2"],
            rate_limit_requests=6,
            rate_limit_window_sec=60,
        )

    def tearDown(self) -> None:
        self.audio_cache.clear()
        self.audio_store.clear()
        self.cache.clear()

    def test_api_key_authentication_and_public_health_and_docs(self) -> None:
        with TestClient(self.app) as client:
            health = client.get("/api/health")
            self.assertEqual(health.status_code, 200)
            self.assertTrue(health.json()["auth_required"])
            self.assertEqual(health.json()["rate_limit_rpm"], 6)

            docs = client.get("/docs")
            self.assertEqual(docs.status_code, 200)

            unauth = client.post("/api/tts", json={"text": "Unauthorized check"})
            self.assertEqual(unauth.status_code, 401)
            self.assertEqual(unauth.json()["error"], "unauthorized")

            bad_key = client.get("/api/voices", headers={"X-API-Key": "wrong-key"})
            self.assertEqual(bad_key.status_code, 401)

            ok_x_key = client.get("/api/voices", headers={"X-API-Key": "secret-key-1"})
            self.assertEqual(ok_x_key.status_code, 200)
            self.assertIn("x-ratelimit-remaining", {k.lower() for k in ok_x_key.headers.keys()})

            ok_bearer = client.get(
                "/api/metrics",
                headers={"Authorization": "Bearer secret-key-2"},
            )
            self.assertEqual(ok_bearer.status_code, 200)

    def test_sliding_window_rate_limit_returns_429_and_retry_after(self) -> None:
        with TestClient(self.app) as client:
            headers = {"X-API-Key": "secret-key-1"}
            for idx in range(6):
                res = client.get("/api/voices", headers=headers)
                self.assertEqual(res.status_code, 200, msg=f"Request {idx} unexpectedly rejected")
            blocked = client.get("/api/voices", headers=headers)
            self.assertEqual(blocked.status_code, 429)
            self.assertEqual(blocked.json()["error"], "rate_limit_exceeded")
            self.assertIn("retry-after", {k.lower() for k in blocked.headers.keys()})

    def test_download_header_and_job_status_list_and_python_sdk_workflow(self) -> None:
        # Use separate app instance with generous rate limit to test full batch + jobs + SDK client
        app = create_app(
            models_dir=DEFAULT_MODELS_DIR,
            voice_cache=self.cache,
            audio_store=self.audio_store,
            audio_cache=self.audio_cache,
            limiter=self.limiter,
            api_keys=["sdk-test:sdk-secret"],
            rate_limit_requests=60,
        )
        with TestClient(app) as client:
            headers = {"X-API-Key": "sdk-secret"}

            batch = client.post(
                "/api/tts/batch",
                headers=headers,
                json={"sentences": ["Batch line one.", "Batch line two."]},
            )
            self.assertEqual(batch.status_code, 200)
            clip_id = batch.json()["items"][0]["clip_id"]

            inline_resp = client.get(f"/api/tts/audio/{clip_id}", headers=headers)
            self.assertEqual(inline_resp.status_code, 200)
            self.assertTrue(inline_resp.headers["content-disposition"].startswith("inline;"))

            dl_resp = client.get(f"/api/tts/audio/{clip_id}?download=true", headers=headers)
            self.assertEqual(dl_resp.status_code, 200)
            self.assertTrue(dl_resp.headers["content-disposition"].startswith("attachment;"))

            job_submit = client.post(
                "/api/tts/jobs",
                headers=headers,
                json={"text": "Platform job listing check."},
            )
            self.assertEqual(job_submit.status_code, 202)
            job_id = job_submit.json()["job_id"]

            jobs_list = client.get("/api/tts/jobs", headers=headers)
            self.assertEqual(jobs_list.status_code, 200)
            self.assertGreaterEqual(jobs_list.json()["count"], 1)
            self.assertIn(job_id, [j["job_id"] for j in jobs_list.json()["jobs"]])

            # Wait for job completion
            for _ in range(40):
                poll = client.get(f"/api/tts/jobs/{job_id}", headers=headers)
                if poll.json()["status"] in ("completed", "failed"):
                    break
                time.sleep(0.05)
            self.assertEqual(poll.json()["status"], "completed")

            # Verify reusable PiperTTSClient adapter seamlessly delegates HTTP calls
            sdk = PiperTTSClient(api_key="sdk-secret")

            def _testclient_request(
                method: str,
                path: str,
                payload=None,
                accept: str = "application/json",
            ):
                req_headers = sdk._headers({"Accept": accept})
                if payload is not None:
                    req_headers["Content-Type"] = "application/json"
                resp = client.request(method, path, json=payload, headers=req_headers)
                return resp.content, {k.lower(): v for k, v in resp.headers.items()}

            sdk._request = _testclient_request  # type: ignore[method-assign]
            self.assertEqual(sdk.health()["status"], "ok")
            self.assertGreaterEqual(sdk.list_voices()["count"], 1)
            self.assertGreaterEqual(len(sdk.voice_catalog(include_remote=False)["voices"]), 1)
            self.assertGreaterEqual(sdk.list_jobs(limit=5, offset=0)["count"], 1)
            wav_bytes, _ = sdk.synthesize("Hello SDK test.")
            self.assertGreater(len(wav_bytes), 44)
            stream_chunks = list(sdk.synthesize_stream("Stream SDK one. Stream SDK two."))
            self.assertGreaterEqual(len(stream_chunks), 2)
            self.assertEqual(stream_chunks[0][1][:4], b"RIFF")

    def test_security_headers_applied_across_responses(self) -> None:
        with TestClient(self.app) as client:
            health = client.get("/api/health")
            self.assertEqual(health.status_code, 200)
            self.assertEqual(health.headers.get("x-content-type-options"), "nosniff")
            self.assertEqual(health.headers.get("x-frame-options"), "DENY")
            self.assertEqual(health.headers.get("referrer-policy"), "no-referrer")
            self.assertEqual(health.headers.get("cache-control"), "no-store")

            unauth = client.get("/api/voices")
            self.assertEqual(unauth.status_code, 401)
            self.assertEqual(unauth.headers.get("x-content-type-options"), "nosniff")
            self.assertEqual(unauth.headers.get("cache-control"), "no-store")

            docs = client.get("/docs")
            self.assertEqual(docs.status_code, 200)
            self.assertEqual(docs.headers.get("x-content-type-options"), "nosniff")
            self.assertEqual(docs.headers.get("x-frame-options"), "DENY")

            bad_limit = client.get(
                "/api/tts/jobs?limit=9999",
                headers={"X-API-Key": "secret-key-1"},
            )
            self.assertEqual(bad_limit.status_code, 422)

            bad_align = client.get(
                "/api/tts/alignments/not-valid-hex",
                headers={"X-API-Key": "secret-key-1"},
            )
            self.assertEqual(bad_align.status_code, 404)

    def test_sanitize_public_error_redacts_internal_paths(self) -> None:
        self.assertEqual(
            sanitize_public_error(r"Failed opening C:\Users\User\secret\model.onnx"),
            "Failed opening [redacted]",
        )
        self.assertEqual(
            sanitize_public_error("Error reading /var/lib/piper/secret.wav"),
            "Error reading [redacted]",
        )
        self.assertEqual(sanitize_public_error("   ", "Fallback error."), "Fallback error.")

    def test_sliding_window_rate_limiter_bounds_unique_clients(self) -> None:
        limiter = SlidingWindowRateLimiter(max_requests=5, window_seconds=60, max_buckets=3)
        for idx in range(6):
            allowed, _, _, _ = limiter.check_and_record(f"client-{idx}")
            self.assertTrue(allowed)
        self.assertLessEqual(len(limiter._buckets), 3)


if __name__ == "__main__":
    unittest.main(verbosity=2)
