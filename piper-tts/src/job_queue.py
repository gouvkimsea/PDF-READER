"""Bounded single-worker background job manager for long-form TTS synthesis."""

from __future__ import annotations

import threading
import time
import uuid
from collections import OrderedDict
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Any, Callable, Literal, Optional

try:
    from .audio_store import BoundedAudioStore
    from .errors import TTSBusyError, TTSCancelledError, sanitize_public_error
except ImportError:
    from audio_store import BoundedAudioStore
    from errors import TTSBusyError, TTSCancelledError, sanitize_public_error

JobStatus = Literal["queued", "running", "completed", "failed", "cancelled"]


@dataclass
class TTSJobRecord:
    job_id: str
    voice: str
    speed: float
    status: JobStatus = "queued"
    completed_chunks: int = 0
    total_chunks: int = 0
    progress_pct: float = 0.0
    duration_sec: Optional[float] = None
    clip_id: Optional[str] = None
    audio_url: Optional[str] = None
    error: Optional[str] = None
    created_at: float = field(default_factory=time.monotonic)
    cancel_event: threading.Event = field(default_factory=threading.Event, repr=False)


class BackgroundTTSJobManager:
    """Executes background synthesis on a bounded worker pool without flooding CPU/RAM."""

    def __init__(
        self,
        audio_store: BoundedAudioStore,
        max_workers: int = 1,
        max_active_jobs: int = 12,
        max_history: int = 64,
        submit_fn: Optional[Callable[[Callable[[], Any], Optional[threading.Event]], Future[Any]]] = None,
    ) -> None:
        self._audio_store = audio_store
        self._max_active_jobs = max(1, max_active_jobs)
        self._max_history = max(4, max_history)
        self._submit_fn = submit_fn
        self._executor = (
            None
            if submit_fn is not None
            else ThreadPoolExecutor(
                max_workers=max(1, max_workers),
                thread_name_prefix="piper-bg-tts",
            )
        )
        self._lock = threading.Lock()
        self._jobs: OrderedDict[str, TTSJobRecord] = OrderedDict()

    def submit(
        self,
        voice: str,
        speed: float,
        synthesize_fn: Callable[[Callable[[int, int], None], threading.Event], tuple[Optional[bytes], int, float, Optional[Any]]],
    ) -> TTSJobRecord:
        with self._lock:
            active_count = sum(
                1 for j in self._jobs.values() if j.status in ("queued", "running")
            )
            if active_count >= self._max_active_jobs:
                raise TTSBusyError(
                    "Background TTS job queue is full. Wait for active jobs to finish."
                )

            job_id = uuid.uuid4().hex
            record = TTSJobRecord(job_id=job_id, voice=voice, speed=speed)
            while len(self._jobs) >= self._max_history:
                self._jobs.popitem(last=False)
            self._jobs[job_id] = record

        def _on_progress(completed: int, total: int) -> None:
            pct = round((completed / max(1, total)) * 100.0, 1)
            with self._lock:
                record.completed_chunks = completed
                record.total_chunks = total
                record.progress_pct = pct

        def _runner() -> None:
            with self._lock:
                if record.cancel_event.is_set() or record.status == "cancelled":
                    record.status = "cancelled"
                    return
                record.status = "running"

            try:
                res = synthesize_fn(_on_progress, record.cancel_event)
                if len(res) == 4:
                    wav_bytes, sample_rate, duration_sec, source_path = res
                else:
                    wav_bytes, sample_rate, duration_sec = res  # type: ignore[misc]
                    source_path = None
                clip = self._audio_store.put(
                    wav_bytes=wav_bytes,
                    voice=voice,
                    sample_rate=sample_rate,
                    duration_sec=duration_sec,
                    source_wav_path=source_path,
                )
                with self._lock:
                    record.status = "completed"
                    record.progress_pct = 100.0
                    record.duration_sec = round(duration_sec, 4)
                    record.clip_id = clip.clip_id
                    record.audio_url = f"/api/tts/audio/{clip.clip_id}"
            except TTSCancelledError:
                with self._lock:
                    record.status = "cancelled"
            except Exception as exc:
                with self._lock:
                    record.status = "failed"
                    record.error = sanitize_public_error(
                        str(exc), "Background synthesis job failed."
                    )

        if self._submit_fn is not None:
            try:
                self._submit_fn(_runner, record.cancel_event)
            except Exception:
                with self._lock:
                    self._jobs.pop(job_id, None)
                raise
        elif self._executor is not None:
            self._executor.submit(_runner)
        return record

    def get(self, job_id: str) -> Optional[TTSJobRecord]:
        with self._lock:
            return self._jobs.get(job_id)

    def list_jobs(self, limit: int = 50, offset: int = 0) -> list[TTSJobRecord]:
        with self._lock:
            records = list(self._jobs.values())
        records.reverse()
        start = max(0, int(offset))
        count = max(1, int(limit))
        return records[start : start + count]

    def cancel(self, job_id: str) -> Optional[TTSJobRecord]:
        with self._lock:
            record = self._jobs.get(job_id)
            if record is None:
                return None
            if record.status in ("queued", "running"):
                record.cancel_event.set()
                if record.status == "queued":
                    record.status = "cancelled"
            return record

    def shutdown(self, wait: bool = False) -> None:
        with self._lock:
            for record in self._jobs.values():
                if record.status in ("queued", "running"):
                    record.cancel_event.set()
        if self._executor is not None:
            self._executor.shutdown(wait=wait)
