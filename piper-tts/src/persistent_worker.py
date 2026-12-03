"""Priority-ordered persistent Piper worker pool with request coalescing and bounded queue."""

from __future__ import annotations

import itertools
import queue
import threading
from concurrent.futures import Future
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Optional, TypeVar

try:
    from .audio_store import (
        GLOBAL_AUDIO_CACHE,
        BoundedAudioStore,
        SynthesisAudioCache,
    )
    from .errors import TTSBusyError, TTSCancelledError, sanitize_public_error
    from .model_cache import (
        DEFAULT_INTRA_OP_THREADS,
        GLOBAL_VOICE_CACHE,
        VoiceModelCache,
        resolve_voice_paths,
    )
except ImportError:
    from audio_store import (
        GLOBAL_AUDIO_CACHE,
        BoundedAudioStore,
        SynthesisAudioCache,
    )
    from errors import TTSBusyError, TTSCancelledError, sanitize_public_error
    from model_cache import (
        DEFAULT_INTRA_OP_THREADS,
        GLOBAL_VOICE_CACHE,
        VoiceModelCache,
        resolve_voice_paths,
    )

T = TypeVar("T")

PRIORITY_HIGH = 0     # Live interactive /api/tts playback
PRIORITY_NORMAL = 1   # Batch sentence requests / default submit
PRIORITY_LOW = 2      # Background long-doc jobs / prefetch
_PRIORITY_SHUTDOWN = 999


@dataclass(order=True)
class _PrioritizedItem:
    priority: int
    seq: int
    task: Optional[_QueuedTask]


@dataclass
class _QueuedTask:
    future: Future[Any]
    fn: Callable[[], Any]
    seq: int = 0
    priority: int = PRIORITY_NORMAL
    document_id: Optional[str] = None
    cancel_event: Optional[threading.Event] = None
    dedupe_key: Optional[str] = None
    cancelled: bool = False


class PersistentPiperService:
    """
    Manages persistent in-process Piper inference workers fed by a bounded priority queue.

    - Zero subprocess launches per sentence.
    - Interactive requests preempt background/low-priority work cleanly.
    - Duplicate concurrent requests sharing `dedupe_key` coalesce onto one synthesis run.
    - Controlled worker concurrency prevents CPU/RAM exhaustion on hybrid Intel CPUs.
    """

    def __init__(
        self,
        models_dir: Path,
        default_voice: str = "en_US-lessac-medium",
        intra_op_threads: int = DEFAULT_INTRA_OP_THREADS,
        max_workers: int = 1,
        max_queue_size: int = 24,
        voice_cache: Optional[VoiceModelCache] = None,
        audio_cache: Optional[SynthesisAudioCache] = None,
        audio_store: Optional[BoundedAudioStore] = None,
    ) -> None:
        if max_workers < 1:
            raise ValueError("max_workers must be >= 1.")
        if max_queue_size < 1:
            raise ValueError("max_queue_size must be >= 1.")

        self.models_dir = Path(models_dir)
        self.default_voice = default_voice
        self.intra_op_threads = intra_op_threads
        self.max_workers = max_workers
        self.max_queue_size = max_queue_size

        self.voice_cache = voice_cache if voice_cache is not None else GLOBAL_VOICE_CACHE
        self.audio_cache = audio_cache if audio_cache is not None else GLOBAL_AUDIO_CACHE
        self.audio_store = audio_store if audio_store is not None else BoundedAudioStore()

        self._queue: queue.PriorityQueue[_PrioritizedItem] = queue.PriorityQueue(
            maxsize=max_queue_size
        )
        self._seq_counter = itertools.count()
        self._state_lock = threading.Lock()
        self._inflight_futures: dict[str, Future[Any]] = {}
        self._queued_tasks: dict[int, _QueuedTask] = {}
        self._shutting_down = False
        self._active_workers = 0
        self._completed_tasks = 0
        self._rejected_tasks = 0
        self._coalesced_tasks = 0
        self._cancelled_tasks = 0
        self.startup_error: Optional[str] = None

        self._workers: list[threading.Thread] = []
        for idx in range(max_workers):
            worker = threading.Thread(
                target=self._worker_loop,
                name=f"piper-persistent-worker-{idx}",
                daemon=True,
            )
            worker.start()
            self._workers.append(worker)

    def _worker_loop(self) -> None:
        while True:
            item = self._queue.get()
            task = item.task
            if task is None:
                self._queue.task_done()
                return

            with self._state_lock:
                self._queued_tasks.pop(task.seq, None)
                if task.cancelled:
                    self._cancelled_tasks += 1
                    self._queue.task_done()
                    continue
                self._active_workers += 1

            was_executed = False
            was_cancelled = False
            try:
                if task.cancel_event is not None and task.cancel_event.is_set():
                    was_cancelled = True
                    if not task.future.done():
                        task.future.set_exception(
                            TTSCancelledError("Queued synthesis task was cancelled.")
                        )
                elif task.future.set_running_or_notify_cancel():
                    was_executed = True
                    try:
                        result = task.fn()
                    except BaseException as exc:
                        if not task.future.done():
                            task.future.set_exception(exc)
                    else:
                        if not task.future.done():
                            task.future.set_result(result)
                else:
                    was_cancelled = True
            finally:
                with self._state_lock:
                    if task.dedupe_key is not None:
                        existing = self._inflight_futures.get(task.dedupe_key)
                        if existing is task.future:
                            self._inflight_futures.pop(task.dedupe_key, None)
                    self._active_workers -= 1
                    if was_cancelled:
                        self._cancelled_tasks += 1
                    elif was_executed:
                        self._completed_tasks += 1
                self._queue.task_done()

    def warmup(self, voice_id: Optional[str] = None) -> bool:
        """Load and warm the target voice model once inside the persistent service."""
        target = voice_id or self.default_voice
        try:
            model_path, config_path = resolve_voice_paths(
                models_dir=self.models_dir, voice_name=target
            )
            self.voice_cache.get_or_load(
                model_path=model_path,
                config_path=config_path,
                intra_op_threads=self.intra_op_threads,
            )
            self.startup_error = None
            return True
        except Exception as exc:
            self.startup_error = sanitize_public_error(
                str(exc), "Voice model warmup failed."
            )
            return False

    def submit(
        self,
        fn: Callable[[], T],
        cancel_event: Optional[threading.Event] = None,
        priority: int = PRIORITY_NORMAL,
        dedupe_key: Optional[str] = None,
        document_id: Optional[str] = None,
    ) -> Future[T]:
        """Enqueue a synthesis task onto the priority-ordered bounded worker pool."""
        clamped_priority = max(0, int(priority))
        with self._state_lock:
            if self._shutting_down:
                raise TTSCancelledError(
                    "Piper TTS service is shutting down and cannot accept new requests."
                )

            if dedupe_key is not None:
                inflight = self._inflight_futures.get(dedupe_key)
                if inflight is not None and not inflight.done():
                    self._coalesced_tasks += 1
                    return inflight  # type: ignore[return-value]

            seq = next(self._seq_counter)
            future: Future[T] = Future()
            task = _QueuedTask(
                future=future,
                fn=fn,
                seq=seq,
                priority=clamped_priority,
                document_id=document_id,
                cancel_event=cancel_event,
                dedupe_key=dedupe_key,
            )
            p_item = _PrioritizedItem(
                priority=clamped_priority,
                seq=seq,
                task=task,
            )
            try:
                self._queue.put_nowait(p_item)
            except queue.Full as exc:
                self._rejected_tasks += 1
                raise TTSBusyError(
                    "Piper TTS worker queue is full. Please retry shortly."
                ) from exc

            self._queued_tasks[seq] = task
            if dedupe_key is not None:
                self._inflight_futures[dedupe_key] = future
            return future

    def cancel_tasks(
        self,
        document_id: Optional[str] = None,
        exclude_document_id: Optional[str] = None,
        priority_min: Optional[int] = None,
    ) -> int:
        """
        Cancel unstarted queued tasks matching optional document/priority filters.
        Returns the number of queued tasks cancelled cleanly before synthesis ran.
        """
        cancelled = 0
        with self._state_lock:
            for seq, task in list(self._queued_tasks.items()):
                if priority_min is not None and task.priority < priority_min:
                    continue
                if document_id is not None and task.document_id != document_id:
                    continue
                if exclude_document_id is not None and task.document_id == exclude_document_id:
                    continue

                task.cancelled = True
                self._queued_tasks.pop(seq, None)
                if task.dedupe_key is not None:
                    existing = self._inflight_futures.get(task.dedupe_key)
                    if existing is task.future:
                        self._inflight_futures.pop(task.dedupe_key, None)
                if task.cancel_event is not None:
                    task.cancel_event.set()
                if not task.future.done():
                    task.future.set_exception(
                        TTSCancelledError("Queued background synthesis task was cancelled.")
                    )
                cancelled += 1
        return cancelled

    def run(
        self,
        fn: Callable[[], T],
        timeout_sec: Optional[float] = 120.0,
        cancel_event: Optional[threading.Event] = None,
        priority: int = PRIORITY_NORMAL,
        document_id: Optional[str] = None,
    ) -> T:
        """Enqueue work onto the persistent worker pool and wait for completion."""
        fut = self.submit(
            fn,
            cancel_event=cancel_event,
            priority=priority,
            document_id=document_id,
        )
        return fut.result(timeout=timeout_sec)

    @property
    def stats(self) -> dict[str, Any]:
        with self._state_lock:
            return {
                "workers": self.max_workers,
                "active_workers": self._active_workers,
                "queued_requests": self._queue.qsize(),
                "max_queue_size": self.max_queue_size,
                "completed_requests": self._completed_tasks,
                "rejected_requests": self._rejected_tasks,
                "coalesced_requests": self._coalesced_tasks,
                "cancelled_requests": self._cancelled_tasks,
                "shutting_down": self._shutting_down,
                "intra_op_threads": self.intra_op_threads,
                "voice_loads": self.voice_cache.load_count,
                "voice_cache_hits": self.voice_cache.cache_hits,
                "failed_model_loads": self.voice_cache.failed_loads,
                "loaded_voices": self.voice_cache.cached_model_names,
                "audio_cache_hits": self.audio_cache.hits,
            }

    def shutdown(self, wait: bool = True, timeout_sec: float = 5.0) -> None:
        """Reject new requests, cancel unstarted queued work, and stop workers gracefully."""
        with self._state_lock:
            if self._shutting_down:
                return
            self._shutting_down = True
            self._queued_tasks.clear()

        # Cancel queued-but-not-started tasks promptly so waiting callers fail fast.
        while True:
            try:
                item = self._queue.get_nowait()
            except queue.Empty:
                break
            task = item.task
            if task is not None:
                if task.dedupe_key is not None:
                    with self._state_lock:
                        self._inflight_futures.pop(task.dedupe_key, None)
                if task.cancel_event is not None:
                    task.cancel_event.set()
                if not task.future.done():
                    task.future.set_exception(
                        TTSCancelledError("Piper TTS service is shutting down.")
                    )
            self._queue.task_done()

        for _ in self._workers:
            try:
                self._queue.put(
                    _PrioritizedItem(
                        priority=_PRIORITY_SHUTDOWN,
                        seq=next(self._seq_counter),
                        task=None,
                    ),
                    timeout=1.0,
                )
            except queue.Full:
                pass

        if wait:
            for worker in self._workers:
                worker.join(timeout=timeout_sec)

        self.voice_cache.clear()
        self.audio_cache.clear()
        self.audio_store.clear()
