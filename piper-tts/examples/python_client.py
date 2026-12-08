"""Reusable zero-dependency Python client for the Local Piper TTS Platform API."""

from __future__ import annotations

import base64
import json
import os
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Iterator, Optional


class PiperPlatformError(RuntimeError):
    """Raised when the Local Piper TTS Platform returns an HTTP or network error."""

    def __init__(self, status_code: int, error: str, detail: str) -> None:
        super().__init__(f"[{status_code}] {error}: {detail}")
        self.status_code = status_code
        self.error = error
        self.detail = detail


class PiperTTSClient:
    """Reusable client for single-request, batch, and async-job synthesis against Piper Platform."""

    def __init__(
        self,
        base_url: str = "http://127.0.0.1:8000",
        api_key: Optional[str] = None,
        timeout_sec: float = 30.0,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key
        self.timeout_sec = timeout_sec

    def _headers(self, extra: Optional[dict[str, str]] = None) -> dict[str, str]:
        headers = {"Accept": "application/json"}
        if self.api_key:
            headers["X-API-Key"] = self.api_key
        if extra:
            headers.update(extra)
        return headers

    def _request(
        self,
        method: str,
        path: str,
        payload: Optional[dict[str, Any]] = None,
        accept: str = "application/json",
    ) -> tuple[bytes, dict[str, str]]:
        body = json.dumps(payload).encode("utf-8") if payload is not None else None
        headers = self._headers({"Accept": accept})
        if body is not None:
            headers["Content-Type"] = "application/json"

        req = urllib.request.Request(
            f"{self.base_url}{path}",
            data=body,
            headers=headers,
            method=method,
        )
        try:
            with urllib.request.urlopen(req, timeout=self.timeout_sec) as resp:
                return resp.read(), {k.lower(): v for k, v in resp.headers.items()}
        except urllib.error.HTTPError as exc:
            raw = exc.read().decode("utf-8", errors="replace")
            try:
                parsed = json.loads(raw)
                err = str(parsed.get("error", f"http_{exc.code}"))
                detail = str(parsed.get("detail", raw))
            except Exception:
                err = f"http_{exc.code}"
                detail = raw or str(exc)
            raise PiperPlatformError(exc.code, err, detail) from exc

    def health(self) -> dict[str, Any]:
        raw, _ = self._request("GET", "/api/health")
        return json.loads(raw.decode("utf-8"))

    def metrics(self) -> dict[str, Any]:
        raw, _ = self._request("GET", "/api/metrics")
        return json.loads(raw.decode("utf-8"))

    def list_voices(self) -> dict[str, Any]:
        raw, _ = self._request("GET", "/api/voices")
        return json.loads(raw.decode("utf-8"))

    def voice_catalog(self, include_remote: bool = False) -> dict[str, Any]:
        suffix = "true" if include_remote else "false"
        raw, _ = self._request("GET", f"/api/voices/catalog?include_remote={suffix}")
        return json.loads(raw.decode("utf-8"))

    def synthesize(
        self,
        text: str,
        voice: Optional[str] = None,
        speed: float = 1.0,
        auto_detect_language: bool = False,
        manual_voice_override: bool = False,
    ) -> tuple[bytes, dict[str, str]]:
        payload: dict[str, Any] = {
            "text": text,
            "speed": speed,
            "auto_detect_language": auto_detect_language,
            "manual_voice_override": manual_voice_override,
        }
        if voice:
            payload["voice"] = voice
        return self._request("POST", "/api/tts", payload=payload, accept="audio/wav, application/json")

    def synthesize_aligned(
        self,
        text: str,
        voice: Optional[str] = None,
        speed: float = 1.0,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {"text": text, "speed": speed}
        if voice:
            payload["voice"] = voice
        raw, _ = self._request("POST", "/api/tts/aligned", payload=payload)
        return json.loads(raw.decode("utf-8"))

    def synthesize_batch(
        self,
        sentences: list[str],
        voice: Optional[str] = None,
        speed: float = 1.0,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {"sentences": sentences, "speed": speed}
        if voice:
            payload["voice"] = voice
        raw, _ = self._request("POST", "/api/tts/batch", payload=payload)
        return json.loads(raw.decode("utf-8"))

    def synthesize_stream(
        self,
        text: str,
        voice: Optional[str] = None,
        speed: float = 1.0,
    ) -> Iterator[tuple[dict[str, Any], bytes]]:
        """Stream NDJSON audio chunks from `/api/tts/stream`, yielding (metadata, wav_bytes)."""
        payload: dict[str, Any] = {"text": text, "speed": speed}
        if voice:
            payload["voice"] = voice

        def _parse_line(raw_line: bytes) -> Optional[tuple[dict[str, Any], bytes]]:
            line_str = raw_line.decode("utf-8", errors="replace").strip()
            if not line_str:
                return None
            item = json.loads(line_str)
            if item.get("error"):
                raise PiperPlatformError(500, "stream_error", str(item["error"]))
            wav_b64 = item.get("audio_base64")
            if not wav_b64:
                return None
            return item, base64.b64decode(wav_b64)

        # Allow unit tests overriding `sdk._request` cleanly without breaking live streaming
        if getattr(self._request, "__func__", None) is not PiperTTSClient._request:
            raw, _ = self._request(
                "POST",
                "/api/tts/stream",
                payload=payload,
                accept="application/x-ndjson, application/json",
            )
            for line in raw.splitlines():
                parsed = _parse_line(line)
                if parsed is not None:
                    yield parsed
            return

        body = json.dumps(payload).encode("utf-8")
        headers = self._headers(
            {
                "Accept": "application/x-ndjson, application/json",
                "Content-Type": "application/json",
            }
        )
        req = urllib.request.Request(
            f"{self.base_url}/api/tts/stream",
            data=body,
            headers=headers,
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=self.timeout_sec) as resp:
                for raw_line in resp:
                    parsed = _parse_line(raw_line)
                    if parsed is not None:
                        yield parsed
        except urllib.error.HTTPError as exc:
            raw = exc.read().decode("utf-8", errors="replace")
            try:
                parsed_err = json.loads(raw)
                err = str(parsed_err.get("error", f"http_{exc.code}"))
                detail = str(parsed_err.get("detail", raw))
            except Exception:
                err = f"http_{exc.code}"
                detail = raw or str(exc)
            raise PiperPlatformError(exc.code, err, detail) from exc

    def download_clip(self, clip_id: str, as_attachment: bool = True) -> bytes:
        suffix = "?download=true" if as_attachment else ""
        raw, _ = self._request("GET", f"/api/tts/audio/{clip_id}{suffix}", accept="audio/wav")
        return raw

    def submit_job(
        self,
        text: str,
        voice: Optional[str] = None,
        speed: float = 1.0,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {"text": text, "speed": speed}
        if voice:
            payload["voice"] = voice
        raw, _ = self._request("POST", "/api/tts/jobs", payload=payload)
        return json.loads(raw.decode("utf-8"))

    def list_jobs(self, limit: int = 25, offset: int = 0) -> dict[str, Any]:
        raw, _ = self._request(
            "GET", f"/api/tts/jobs?limit={int(limit)}&offset={max(0, int(offset))}"
        )
        return json.loads(raw.decode("utf-8"))

    def get_job_status(self, job_id: str) -> dict[str, Any]:
        raw, _ = self._request("GET", f"/api/tts/jobs/{job_id}")
        return json.loads(raw.decode("utf-8"))

    def wait_for_job(self, job_id: str, poll_interval_sec: float = 0.25, timeout_sec: float = 60.0) -> dict[str, Any]:
        deadline = time.monotonic() + timeout_sec
        while True:
            job = self.get_job_status(job_id)
            if job["status"] in ("completed", "failed", "cancelled"):
                return job
            if time.monotonic() >= deadline:
                raise TimeoutError(f"TTS job '{job_id}' did not finish within {timeout_sec}s.")
            time.sleep(poll_interval_sec)


def main() -> None:
    client = PiperTTSClient(
        base_url=os.environ.get("PIPER_API_URL", "http://127.0.0.1:8000"),
        api_key=os.environ.get("PIPER_API_KEY"),
    )

    health = client.health()
    print("Health:", health["status"], "| Default voice:", health["default_voice"])

    voices = client.list_voices()
    print("Installed local voices:", [v["id"] for v in voices["voices"]])

    wav_bytes, headers = client.synthesize(
        "Hello from the reusable Python Piper TTS client.",
        voice=health["default_voice"],
        speed=1.0,
    )
    out_dir = Path("output")
    out_dir.mkdir(exist_ok=True)
    out_file = out_dir / "python_example.wav"
    out_file.write_bytes(wav_bytes)
    print(f"Saved {out_file} ({len(wav_bytes)} bytes, cache={headers.get('x-cache')})")

    batch = client.synthesize_batch(
        ["First batch sentence.", "Second batch sentence."],
        voice=health["default_voice"],
    )
    print("Batch duration:", batch["total_duration_sec"], "sec")
    first_clip = client.download_clip(batch["items"][0]["clip_id"])
    print("Downloaded clip 0 size:", len(first_clip), "bytes")

    job = client.submit_job("Long background synthesis job example sentence.")
    completed = client.wait_for_job(job["job_id"])
    print("Background job status:", completed["status"], "| audio_url:", completed["audio_url"])


if __name__ == "__main__":
    main()
