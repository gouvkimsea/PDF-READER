"""Bounded in-memory and persistent local disk WAV storage and synthesis audio cache."""

from __future__ import annotations

import hashlib
import io
import json
import os
import re
import sqlite3
import tempfile
import threading
import time
import uuid
import wave
from collections import OrderedDict
from concurrent.futures import Future
from dataclasses import asdict, dataclass, is_dataclass
from pathlib import Path
from typing import Any, Callable, Optional, TypeVar

_T = TypeVar("_T")

_CLIP_ID_RE = re.compile(r"^[a-f0-9]{32}$")
_CACHE_KEY_RE = re.compile(r"^[a-f0-9]{64}$")
DEFAULT_AUDIO_DISK_CACHE_DIR = Path(__file__).resolve().parent.parent / "cache" / "audio"
DEFAULT_JOB_SPILL_DIR = Path(__file__).resolve().parent.parent / "cache" / "jobs"


def cleanup_orphaned_temps(directory: Optional[Path]) -> int:
    """Remove leftover crash/restart temporary files (`*.tmp.wav`, `*.tmp.json`) safely."""
    if directory is None:
        return 0
    target = Path(directory)
    if not target.is_dir():
        return 0
    removed = 0
    for pattern in ("*.tmp.wav", "*.tmp.json"):
        for candidate in target.glob(pattern):
            if candidate.is_file():
                try:
                    candidate.unlink(missing_ok=True)
                    removed += 1
                except OSError:
                    pass
    return removed


@dataclass(frozen=True)
class StoredAudioClip:
    clip_id: str
    wav_bytes: Optional[bytes]
    voice: str
    sample_rate: int
    duration_sec: float
    created_at: float
    wav_path: Optional[Path] = None
    size_bytes: int = 0


class BoundedAudioStore:
    """
    Thread-safe LRU + TTL WAV clip store supporting both fast in-memory clips
    and bounded disk-spilled large job WAVs (e.g. 10,000-word documents) without OOM.
    """

    def __init__(
        self,
        max_items: int = 96,
        max_total_bytes: int = 24 * 1024 * 1024,
        ttl_seconds: float = 600.0,
        spill_dir: Optional[Path] = None,
        max_disk_bytes: int = 512 * 1024 * 1024,
        spill_threshold_bytes: int = 2 * 1024 * 1024,
    ) -> None:
        self._max_items = max(1, max_items)
        self._max_total_bytes = max(1024, max_total_bytes)
        self._ttl_seconds = max(1.0, ttl_seconds)
        self._spill_dir = Path(spill_dir).resolve() if spill_dir is not None else None
        self._max_disk_bytes = max(1024 * 1024, max_disk_bytes)
        self._spill_threshold_bytes = max(1024, spill_threshold_bytes)
        self._lock = threading.Lock()
        self._clips: OrderedDict[str, StoredAudioClip] = OrderedDict()
        self._total_bytes = 0
        self._total_disk_bytes = 0
        if self._spill_dir is not None:
            cleanup_orphaned_temps(self._spill_dir)

    @property
    def spill_dir(self) -> Optional[Path]:
        return self._spill_dir

    def _delete_clip_file(self, clip: StoredAudioClip) -> None:
        if clip.wav_path is not None:
            self._total_disk_bytes = max(0, self._total_disk_bytes - clip.size_bytes)
            try:
                clip.wav_path.unlink(missing_ok=True)
            except OSError:
                pass
        elif clip.wav_bytes is not None:
            self._total_bytes = max(0, self._total_bytes - len(clip.wav_bytes))

    def _purge_expired_locked(self, now: float) -> None:
        expired = [
            key
            for key, clip in self._clips.items()
            if (now - clip.created_at) >= self._ttl_seconds
        ]
        for key in expired:
            removed = self._clips.pop(key)
            self._delete_clip_file(removed)

    def put(
        self,
        wav_bytes: Optional[bytes],
        voice: str,
        sample_rate: int,
        duration_sec: float,
        source_wav_path: Optional[Path] = None,
    ) -> StoredAudioClip:
        now = time.monotonic()
        clip_id = uuid.uuid4().hex

        if source_wav_path is not None:
            resolved_src = Path(source_wav_path).resolve()
            size = resolved_src.stat().st_size
            if size > self._max_disk_bytes:
                raise ValueError("Generated WAV file exceeds disk audio store capacity.")
            if self._spill_dir is not None:
                self._spill_dir.mkdir(parents=True, exist_ok=True)
                dest_path = (self._spill_dir / f"{clip_id}.wav").resolve()
                if not dest_path.is_relative_to(self._spill_dir):
                    raise ValueError("Invalid audio clip target path.")
                if resolved_src != dest_path:
                    os.replace(resolved_src, dest_path)
            else:
                dest_path = resolved_src

            clip = StoredAudioClip(
                clip_id=clip_id,
                wav_bytes=None,
                voice=voice,
                sample_rate=sample_rate,
                duration_sec=duration_sec,
                created_at=now,
                wav_path=dest_path,
                size_bytes=size,
            )
            with self._lock:
                self._purge_expired_locked(now)
                while self._clips and (
                    len(self._clips) >= self._max_items
                    or (self._total_disk_bytes + size) > self._max_disk_bytes
                ):
                    _, evicted = self._clips.popitem(last=False)
                    self._delete_clip_file(evicted)
                self._clips[clip_id] = clip
                self._total_disk_bytes += size
            return clip

        if wav_bytes is None:
            raise ValueError("Either wav_bytes or source_wav_path must be provided.")

        size = len(wav_bytes)
        # Automatically spill oversized clips to disk when spill_dir is configured
        if (size > self._spill_threshold_bytes or size > self._max_total_bytes) and self._spill_dir is not None:
            if size > self._max_disk_bytes:
                raise ValueError("Generated WAV clip exceeds audio store capacity.")
            self._spill_dir.mkdir(parents=True, exist_ok=True)
            dest_path = (self._spill_dir / f"{clip_id}.wav").resolve()
            if not dest_path.is_relative_to(self._spill_dir):
                raise ValueError("Invalid audio clip target path.")
            with tempfile.NamedTemporaryFile(
                mode="wb",
                dir=str(self._spill_dir),
                prefix=f".{clip_id}.",
                suffix=".tmp.wav",
                delete=False,
            ) as tmp_f:
                tmp_f.write(wav_bytes)
                tmp_path = Path(tmp_f.name)
            os.replace(tmp_path, dest_path)
            return self.put(
                wav_bytes=None,
                voice=voice,
                sample_rate=sample_rate,
                duration_sec=duration_sec,
                source_wav_path=dest_path,
            )

        if size > self._max_total_bytes:
            raise ValueError("Generated WAV clip exceeds audio store capacity.")

        clip = StoredAudioClip(
            clip_id=clip_id,
            wav_bytes=wav_bytes,
            voice=voice,
            sample_rate=sample_rate,
            duration_sec=duration_sec,
            created_at=now,
            wav_path=None,
            size_bytes=size,
        )

        with self._lock:
            self._purge_expired_locked(now)
            while self._clips and (
                len(self._clips) >= self._max_items
                or (self._total_bytes + size) > self._max_total_bytes
            ):
                _, evicted = self._clips.popitem(last=False)
                self._delete_clip_file(evicted)

            self._clips[clip_id] = clip
            self._total_bytes += size

        return clip

    def get(self, clip_id: str) -> Optional[StoredAudioClip]:
        if not _CLIP_ID_RE.match(clip_id):
            return None
        now = time.monotonic()
        with self._lock:
            self._purge_expired_locked(now)
            clip = self._clips.get(clip_id)
            if clip is not None:
                if clip.wav_path is not None and not clip.wav_path.is_file():
                    self._clips.pop(clip_id, None)
                    return None
                self._clips.move_to_end(clip_id)
            return clip

    def clear(self) -> None:
        with self._lock:
            for clip in self._clips.values():
                self._delete_clip_file(clip)
            self._clips.clear()
            self._total_bytes = 0
            self._total_disk_bytes = 0


def validate_wav_integrity(
    wav_bytes: bytes,
    expected_sha256: Optional[str] = None,
    expected_frames: Optional[int] = None,
    expected_sample_rate: Optional[int] = None,
) -> tuple[bool, str]:
    """Verify RIFF/WAVE headers, readable non-empty PCM frames, and optional digest/metadata."""
    if not wav_bytes or len(wav_bytes) < 44:
        return False, "empty_or_truncated_header"
    if wav_bytes[:4] != b"RIFF" or wav_bytes[8:12] != b"WAVE":
        return False, "invalid_riff_wave_signature"
    if expected_sha256:
        actual_sha = hashlib.sha256(wav_bytes).hexdigest()
        if actual_sha != expected_sha256:
            return False, "checksum_mismatch"
    try:
        with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
            channels = wf.getnchannels()
            sampwidth = wf.getsampwidth()
            framerate = wf.getframerate()
            nframes = wf.getnframes()
            if channels < 1 or sampwidth not in (1, 2, 4) or framerate <= 0 or nframes <= 0:
                return False, "invalid_wav_format"
            if expected_frames is not None and nframes != expected_frames:
                return False, "frame_count_mismatch"
            if expected_sample_rate is not None and framerate != expected_sample_rate:
                return False, "sample_rate_mismatch"
            frames = wf.readframes(nframes)
            expected_pcm_len = nframes * channels * sampwidth
            if len(frames) != expected_pcm_len:
                return False, "truncated_pcm_frames"
    except Exception:
        return False, "corrupt_wav_container"
    return True, ""


class InflightSynthesisCoalescer:
    """Thread-safe flight table ensuring duplicate simultaneous synthesis requests run once."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._inflight: dict[str, Future[Any]] = {}
        self.coalesced_count = 0

    def run_once(self, key: str, fn: Callable[[], _T]) -> _T:
        with self._lock:
            existing = self._inflight.get(key)
            if existing is not None:
                self.coalesced_count += 1
                leader = False
                fut = existing
            else:
                fut = Future()
                self._inflight[key] = fut
                leader = True

        if not leader:
            return fut.result()  # type: ignore[return-value]

        try:
            value = fn()
            fut.set_result(value)
            return value
        except BaseException as exc:
            fut.set_exception(exc)
            raise
        finally:
            with self._lock:
                if self._inflight.get(key) is fut:
                    self._inflight.pop(key, None)


@dataclass(frozen=True)
class CachedSynthesisOutput:
    wav_bytes: bytes
    result: Any
    created_at: float
    expires_at: float
    wav_sha256: str
    settings: dict[str, Any]


def _resolve_env_audio_ttl(default_sec: float = 86400.0) -> float:
    raw = os.environ.get("PIPER_AUDIO_CACHE_TTL_SEC", "").strip()
    if raw:
        try:
            val = float(raw)
            if val >= 1.0:
                return val
        except ValueError:
            pass
    return default_sec


class SynthesisAudioCache:
    """
    Thread-safe intelligent LRU + TTL cache for generated sentence/clip WAVs:
    - Keys on voice ID, model version, text, and full synthesis/preprocessing settings.
    - Enforces strict metadata matching (never returns mismatched voice or settings).
    - Validates WAV container + SHA-256 integrity on read and self-heals corrupted entries.
    - Persists offline on local disk with bounded LRU byte/item budgets and expiration sweeps.
    """

    def __init__(
        self,
        max_items: int = 96,
        max_total_bytes: int = 16 * 1024 * 1024,
        ttl_seconds: float = 1800.0,
        disk_cache_dir: Optional[Path] = None,
        max_disk_bytes: int = 128 * 1024 * 1024,
        max_disk_items: int = 1000,
        disk_ttl_seconds: Optional[float] = None,
    ) -> None:
        self._max_items = max(1, max_items)
        self._max_total_bytes = max(1024, max_total_bytes)
        self._ttl_seconds = max(0.05, float(ttl_seconds))
        self._disk_ttl_seconds = max(
            0.05,
            float(disk_ttl_seconds)
            if disk_ttl_seconds is not None
            else (
                float(ttl_seconds) * 48.0
                if ttl_seconds != 1800.0
                else _resolve_env_audio_ttl(86400.0)
            ),
        )
        self._disk_cache_dir = Path(disk_cache_dir).resolve() if disk_cache_dir else None
        self._index_db_path = (
            (self._disk_cache_dir / ".cache_index.sqlite3").resolve()
            if self._disk_cache_dir is not None
            else None
        )
        self._max_disk_bytes = max(64 * 1024, max_disk_bytes)
        self._max_disk_items = max(1, max_disk_items)
        self._lock = threading.Lock()
        self._db_lock = threading.Lock()
        self._entries: OrderedDict[str, CachedSynthesisOutput] = OrderedDict()
        self._total_bytes = 0
        self._disk_index: OrderedDict[str, tuple[int, float]] = OrderedDict()
        self._disk_total_bytes = 0
        self._disk_index_initialized = False
        self.hits = 0
        self.misses = 0
        self.corruptions_detected = 0
        self.expirations = 0
        self.settings_mismatches = 0
        if self._disk_cache_dir is not None:
            cleanup_orphaned_temps(self._disk_cache_dir)
            self._rebuild_disk_index()

    @property
    def disk_cache_enabled(self) -> bool:
        return self._disk_cache_dir is not None

    @property
    def ttl_seconds(self) -> float:
        return self._ttl_seconds

    @property
    def disk_ttl_seconds(self) -> float:
        return self._disk_ttl_seconds

    @staticmethod
    def build_settings_signature(
        model_id: str,
        text: str,
        speed: float,
        speaker_id: Optional[int],
        max_chunk_chars: int,
        sentence_pause_ms: int,
        paragraph_pause_ms: int,
        model_version: str = "",
        preprocessing_fingerprint: str = "",
    ) -> dict[str, Any]:
        return {
            "model_id": str(model_id),
            "model_version": str(model_version),
            "speed": round(float(speed), 4),
            "speaker_id": speaker_id,
            "max_chunk_chars": int(max_chunk_chars),
            "sentence_pause_ms": int(sentence_pause_ms),
            "paragraph_pause_ms": int(paragraph_pause_ms),
            "preprocessing_fingerprint": str(preprocessing_fingerprint),
            "text_sha256": hashlib.sha256(text.encode("utf-8")).hexdigest(),
        }

    @staticmethod
    def build_key(
        model_id: str,
        text: str,
        speed: float,
        speaker_id: Optional[int],
        max_chunk_chars: int,
        sentence_pause_ms: int,
        paragraph_pause_ms: int,
        model_version: str = "",
        preprocessing_fingerprint: str = "",
    ) -> str:
        sig = SynthesisAudioCache.build_settings_signature(
            model_id=model_id,
            text=text,
            speed=speed,
            speaker_id=speaker_id,
            max_chunk_chars=max_chunk_chars,
            sentence_pause_ms=sentence_pause_ms,
            paragraph_pause_ms=paragraph_pause_ms,
            model_version=model_version,
            preprocessing_fingerprint=preprocessing_fingerprint,
        )
        canonical = json.dumps(sig, sort_keys=True, separators=(",", ":"))
        return hashlib.sha256(canonical.encode("utf-8")).hexdigest()

    def _disk_paths(self, key: str) -> Optional[tuple[Path, Path]]:
        if self._disk_cache_dir is None or not _CACHE_KEY_RE.match(key):
            return None
        wav_path = (self._disk_cache_dir / f"{key}.wav").resolve()
        meta_path = (self._disk_cache_dir / f"{key}.meta.json").resolve()
        if not wav_path.is_relative_to(self._disk_cache_dir) or not meta_path.is_relative_to(
            self._disk_cache_dir
        ):
            return None
        return wav_path, meta_path

    @staticmethod
    def _unlink_pair(wav_path: Optional[Path], meta_path: Optional[Path]) -> int:
        freed = 0
        for p in (wav_path, meta_path):
            if p is not None and p.is_file():
                try:
                    freed += p.stat().st_size
                    p.unlink(missing_ok=True)
                except OSError:
                    pass
        return freed

    def _delete_disk_key(self, key: str) -> int:
        paths = self._disk_paths(key)
        if paths is not None:
            return self._unlink_pair(paths[0], paths[1])
        return 0

    def _purge_expired_locked(self, now_mono: float) -> int:
        expired = [
            key
            for key, item in self._entries.items()
            if now_mono >= item.expires_at
        ]
        for key in expired:
            removed = self._entries.pop(key)
            self._total_bytes = max(0, self._total_bytes - len(removed.wav_bytes))
            self.expirations += 1
        return len(expired)

    def _remove_disk_index_locked(self, key: str) -> None:
        prev = self._disk_index.pop(key, None)
        if prev is not None:
            self._disk_total_bytes = max(0, self._disk_total_bytes - prev[0])

    def _evict_excess_disk_locked(self) -> list[str]:
        evict_keys: list[str] = []
        while self._disk_index and (
            len(self._disk_index) > self._max_disk_items
            or self._disk_total_bytes > self._max_disk_bytes
        ):
            evict_key, (evict_size, _exp) = self._disk_index.popitem(last=False)
            self._disk_total_bytes = max(0, self._disk_total_bytes - evict_size)
            evict_keys.append(evict_key)
        return evict_keys

    def _open_index_conn(self) -> Optional[sqlite3.Connection]:
        if self._index_db_path is None or self._disk_cache_dir is None:
            return None
        self._disk_cache_dir.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(self._index_db_path), timeout=5.0)
        conn.execute("PRAGMA journal_mode=TRUNCATE")
        conn.execute("PRAGMA synchronous=NORMAL")
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS cache_entries (
                key TEXT PRIMARY KEY,
                size_bytes INTEGER NOT NULL,
                expires_epoch REAL NOT NULL,
                last_accessed_ns INTEGER NOT NULL
            )
            """
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_cache_lru ON cache_entries(last_accessed_ns ASC)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_cache_exp ON cache_entries(expires_epoch ASC)"
        )
        return conn

    def _reset_corrupt_index_db_locked(self) -> None:
        if self._index_db_path is None:
            return
        for suffix in ("", "-wal", "-shm", "-journal"):
            candidate = Path(f"{self._index_db_path}{suffix}")
            try:
                candidate.unlink(missing_ok=True)
            except OSError:
                pass

    def _db_upsert_entries(self, rows: list[tuple[str, int, float, int]]) -> None:
        if not rows or self._index_db_path is None:
            return
        with self._db_lock:
            conn: Optional[sqlite3.Connection] = None
            try:
                conn = self._open_index_conn()
                if conn is None:
                    return
                with conn:
                    conn.executemany(
                        """
                        INSERT OR REPLACE INTO cache_entries
                            (key, size_bytes, expires_epoch, last_accessed_ns)
                        VALUES (?, ?, ?, ?)
                        """,
                        rows,
                    )
            except sqlite3.Error:
                if conn is not None:
                    try:
                        conn.close()
                    except sqlite3.Error:
                        pass
                    conn = None
                self._reset_corrupt_index_db_locked()
            finally:
                if conn is not None:
                    try:
                        conn.close()
                    except sqlite3.Error:
                        pass

    def _db_touch_entry(self, key: str, accessed_ns: int) -> None:
        if self._index_db_path is None:
            return
        with self._db_lock:
            conn: Optional[sqlite3.Connection] = None
            try:
                conn = self._open_index_conn()
                if conn is None:
                    return
                with conn:
                    conn.execute(
                        "UPDATE cache_entries SET last_accessed_ns = ? WHERE key = ?",
                        (accessed_ns, key),
                    )
            except sqlite3.Error:
                pass
            finally:
                if conn is not None:
                    try:
                        conn.close()
                    except sqlite3.Error:
                        pass

    def _db_delete_keys(self, keys: list[str]) -> None:
        if not keys or self._index_db_path is None:
            return
        with self._db_lock:
            conn: Optional[sqlite3.Connection] = None
            try:
                conn = self._open_index_conn()
                if conn is None:
                    return
                with conn:
                    conn.executemany(
                        "DELETE FROM cache_entries WHERE key = ?",
                        [(k,) for k in keys],
                    )
            except sqlite3.Error:
                pass
            finally:
                if conn is not None:
                    try:
                        conn.close()
                    except sqlite3.Error:
                        pass

    def _db_clear(self) -> None:
        if self._index_db_path is None:
            return
        with self._db_lock:
            conn: Optional[sqlite3.Connection] = None
            try:
                conn = self._open_index_conn()
                if conn is None:
                    return
                with conn:
                    conn.execute("DELETE FROM cache_entries")
            except sqlite3.Error:
                if conn is not None:
                    try:
                        conn.close()
                    except sqlite3.Error:
                        pass
                    conn = None
                self._reset_corrupt_index_db_locked()
            finally:
                if conn is not None:
                    try:
                        conn.close()
                    except sqlite3.Error:
                        pass

    def _remember_in_memory_locked(
        self,
        key: str,
        wav_bytes: bytes,
        result: Any,
        now_mono: float,
        wav_sha256: str,
        settings: Optional[dict[str, Any]] = None,
    ) -> None:
        size = len(wav_bytes)
        if size > self._max_total_bytes:
            return
        item = CachedSynthesisOutput(
            wav_bytes=wav_bytes,
            result=result,
            created_at=now_mono,
            expires_at=now_mono + self._ttl_seconds,
            wav_sha256=wav_sha256,
            settings=dict(settings) if settings is not None else {},
        )
        existing = self._entries.pop(key, None)
        if existing is not None:
            self._total_bytes = max(0, self._total_bytes - len(existing.wav_bytes))

        while self._entries and (
            len(self._entries) >= self._max_items
            or (self._total_bytes + size) > self._max_total_bytes
        ):
            _, evicted = self._entries.popitem(last=False)
            self._total_bytes = max(0, self._total_bytes - len(evicted.wav_bytes))

        self._entries[key] = item
        self._total_bytes += size

    def _rebuild_disk_index(self) -> dict[str, int]:
        """Reconcile orphan/expired disk files with SQLite index for O(1) warm boot."""
        if self._disk_cache_dir is None or not self._disk_cache_dir.is_dir():
            with self._lock:
                self._disk_index.clear()
                self._disk_total_bytes = 0
                self._disk_index_initialized = True
            return {"cleared_disk_entries": 0, "freed_bytes": 0}

        now_epoch = time.time()
        cleared_disk = 0
        freed_bytes = 0
        expirations_added = 0

        wav_stems: set[str] = set()
        meta_stems: set[str] = set()
        try:
            with os.scandir(self._disk_cache_dir) as it:
                for entry in it:
                    name = entry.name
                    if name.startswith(".cache_index.sqlite3"):
                        continue
                    if name.endswith(".tmp.wav") or name.endswith(".tmp.json"):
                        try:
                            freed_bytes += entry.stat().st_size
                            os.unlink(entry.path)
                        except OSError:
                            pass
                        continue
                    if name.endswith(".wav"):
                        stem = name[:-4]
                        if _CACHE_KEY_RE.match(stem) and entry.is_file():
                            wav_stems.add(stem)
                        elif entry.is_file():
                            try:
                                freed_bytes += entry.stat().st_size
                                os.unlink(entry.path)
                            except OSError:
                                pass
                    elif name.endswith(".meta.json"):
                        stem = name[: -len(".meta.json")]
                        if _CACHE_KEY_RE.match(stem) and entry.is_file():
                            meta_stems.add(stem)
                        elif entry.is_file():
                            try:
                                freed_bytes += entry.stat().st_size
                                os.unlink(entry.path)
                            except OSError:
                                pass
        except OSError:
            pass

        # Clean up any unpaired .wav or .meta.json files from crash/tampering
        valid_stems = wav_stems & meta_stems
        for orphan_wav in wav_stems - valid_stems:
            freed_bytes += self._unlink_pair(self._disk_cache_dir / f"{orphan_wav}.wav", None)
        for orphan_meta in meta_stems - valid_stems:
            freed_bytes += self._unlink_pair(None, self._disk_cache_dir / f"{orphan_meta}.meta.json")

        db_rows: list[tuple[str, int, float, int]] = []
        with self._db_lock:
            conn: Optional[sqlite3.Connection] = None
            try:
                conn = self._open_index_conn()
                if conn is not None:
                    db_rows = conn.execute(
                        "SELECT key, size_bytes, expires_epoch, last_accessed_ns FROM cache_entries ORDER BY last_accessed_ns ASC"
                    ).fetchall()
            except sqlite3.Error:
                db_rows = []
                if conn is not None:
                    try:
                        conn.close()
                    except sqlite3.Error:
                        pass
                    conn = None
                self._reset_corrupt_index_db_locked()
            finally:
                if conn is not None:
                    try:
                        conn.close()
                    except sqlite3.Error:
                        pass

        indexed_rows: list[tuple[int, str, int, float]] = []
        indexed_keys: set[str] = set()
        stale_or_expired_db_keys: list[str] = []

        for key, size_bytes, expires_epoch, last_accessed_ns in db_rows:
            if key not in valid_stems:
                stale_or_expired_db_keys.append(key)
                continue
            indexed_keys.add(key)
            if now_epoch >= float(expires_epoch):
                freed_bytes += self._unlink_pair(
                    self._disk_cache_dir / f"{key}.wav",
                    self._disk_cache_dir / f"{key}.meta.json",
                )
                cleared_disk += 1
                expirations_added += 1
                stale_or_expired_db_keys.append(key)
                continue
            indexed_rows.append((int(last_accessed_ns), str(key), int(size_bytes), float(expires_epoch)))

        # Index any disk files not yet present in SQLite (first run / migration)
        unindexed_db_rows: list[tuple[str, int, float, int]] = []
        for stem in valid_stems - indexed_keys:
            wav_path = self._disk_cache_dir / f"{stem}.wav"
            meta_path = self._disk_cache_dir / f"{stem}.meta.json"
            try:
                meta_payload = json.loads(meta_path.read_text(encoding="utf-8"))
                created_epoch = float(meta_payload.get("created_epoch", 0.0))
                expires_epoch = float(
                    meta_payload.get("expires_epoch")
                    or (created_epoch + self._disk_ttl_seconds)
                )
                if now_epoch >= expires_epoch:
                    freed_bytes += self._unlink_pair(wav_path, meta_path)
                    cleared_disk += 1
                    expirations_added += 1
                    continue
                w_stat = wav_path.stat()
                indexed_rows.append((w_stat.st_mtime_ns, stem, w_stat.st_size, expires_epoch))
                unindexed_db_rows.append((stem, w_stat.st_size, expires_epoch, w_stat.st_mtime_ns))
            except Exception:
                freed_bytes += self._unlink_pair(wav_path, meta_path)
                cleared_disk += 1
                expirations_added += 1

        if stale_or_expired_db_keys:
            self._db_delete_keys(stale_or_expired_db_keys)
        if unindexed_db_rows:
            self._db_upsert_entries(unindexed_db_rows)

        indexed_rows.sort(key=lambda entry: entry[0])
        new_index: OrderedDict[str, tuple[int, float]] = OrderedDict()
        total_bytes = 0
        for _acc_ns, stem, size_bytes, expires_epoch in indexed_rows:
            new_index[stem] = (size_bytes, expires_epoch)
            total_bytes += size_bytes

        with self._lock:
            self._disk_index = new_index
            self._disk_total_bytes = total_bytes
            self._disk_index_initialized = True
            self.expirations += expirations_added
            evict_keys = self._evict_excess_disk_locked()

        for k in evict_keys:
            freed_bytes += self._delete_disk_key(k)
        if evict_keys:
            self._db_delete_keys(evict_keys)

        return {"cleared_disk_entries": cleared_disk, "freed_bytes": freed_bytes}

    def _serialize_result(self, result: Any) -> dict[str, Any]:
        if is_dataclass(result):
            raw = asdict(result)
            if "output_path" in raw:
                raw["output_path"] = str(raw["output_path"])
            return raw
        if isinstance(result, dict):
            return dict(result)
        return {}

    def _write_disk_entry(
        self,
        key: str,
        wav_bytes: bytes,
        result: Any,
        wav_sha256: str,
        settings: Optional[dict[str, Any]] = None,
    ) -> None:
        paths = self._disk_paths(key)
        if paths is None or self._disk_cache_dir is None:
            return
        wav_path, meta_path = paths
        now_epoch = time.time()
        expires_epoch = now_epoch + self._disk_ttl_seconds
        try:
            self._disk_cache_dir.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(
                mode="wb",
                dir=str(self._disk_cache_dir),
                prefix=f".{key}.",
                suffix=".tmp.wav",
                delete=False,
            ) as tmp_wav:
                tmp_wav.write(wav_bytes)
                tmp_wav_path = Path(tmp_wav.name)
            os.replace(tmp_wav_path, wav_path)

            payload = {
                "created_epoch": now_epoch,
                "expires_epoch": expires_epoch,
                "wav_sha256": wav_sha256,
                "size_bytes": len(wav_bytes),
                "settings": dict(settings) if settings is not None else {},
                "result": self._serialize_result(result),
            }
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding="utf-8",
                dir=str(self._disk_cache_dir),
                prefix=f".{key}.",
                suffix=".tmp.json",
                delete=False,
            ) as tmp_meta:
                tmp_meta.write(json.dumps(payload))
                tmp_meta_path = Path(tmp_meta.name)
            os.replace(tmp_meta_path, meta_path)
            accessed_ns = time.time_ns()
            with self._lock:
                self._disk_index_initialized = True
                self._remove_disk_index_locked(key)
                self._disk_index[key] = (len(wav_bytes), expires_epoch)
                self._disk_total_bytes += len(wav_bytes)
                evict_keys = self._evict_excess_disk_locked()
            self._db_upsert_entries([(key, len(wav_bytes), expires_epoch, accessed_ns)])
            for evict_key in evict_keys:
                self._delete_disk_key(evict_key)
            if evict_keys:
                self._db_delete_keys(evict_keys)
        except OSError:
            pass

    def get(
        self,
        key: str,
        result_loader: Optional[Callable[[dict[str, Any]], Any]] = None,
        expected_settings: Optional[dict[str, Any]] = None,
    ) -> Optional[tuple[bytes, Any]]:
        now_mono = time.monotonic()
        with self._lock:
            self._purge_expired_locked(now_mono)
            item = self._entries.get(key)
            if item is not None:
                if expected_settings is not None and item.settings != expected_settings:
                    self.settings_mismatches += 1
                    self.misses += 1
                    return None
                ok, _reason = validate_wav_integrity(
                    item.wav_bytes,
                    expected_sha256=item.wav_sha256,
                )
                if not ok:
                    self._entries.pop(key, None)
                    self._total_bytes = max(0, self._total_bytes - len(item.wav_bytes))
                    self._remove_disk_index_locked(key)
                    self.corruptions_detected += 1
                    self._delete_disk_key(key)
                    self.misses += 1
                    self._db_delete_keys([key])
                    return None
                self._entries.move_to_end(key)
                if key in self._disk_index:
                    self._disk_index.move_to_end(key)
                self.hits += 1
                return item.wav_bytes, item.result

        # Fall through cleanly to local persistent disk cache when available.
        paths = self._disk_paths(key)
        if paths is not None and result_loader is not None:
            wav_path, meta_path = paths
            has_wav = wav_path.is_file()
            has_meta = meta_path.is_file()
            if has_wav != has_meta:
                # Orphan file left by partial failure/tampering -> treat as corrupt & remove
                self._unlink_pair(wav_path if has_wav else None, meta_path if has_meta else None)
                with self._lock:
                    self._remove_disk_index_locked(key)
                    self.corruptions_detected += 1
                    self.misses += 1
                self._db_delete_keys([key])
                return None

            if has_wav and has_meta:
                try:
                    meta_payload = json.loads(meta_path.read_text(encoding="utf-8"))
                    if not isinstance(meta_payload, dict):
                        raise ValueError("Invalid cache metadata root.")
                    created_epoch = float(meta_payload.get("created_epoch", 0.0))
                    expires_epoch = float(
                        meta_payload.get("expires_epoch")
                        or (created_epoch + self._disk_ttl_seconds)
                    )
                    if time.time() >= expires_epoch:
                        self._unlink_pair(wav_path, meta_path)
                        with self._lock:
                            self._remove_disk_index_locked(key)
                            self.expirations += 1
                            self.misses += 1
                        self._db_delete_keys([key])
                        return None

                    stored_settings = meta_payload.get("settings")
                    if expected_settings is not None:
                        if not isinstance(stored_settings, dict) or stored_settings != expected_settings:
                            with self._lock:
                                self.settings_mismatches += 1
                                self.misses += 1
                            return None

                    wav_bytes = wav_path.read_bytes()
                    raw_res = dict(meta_payload.get("result") or {})
                    expected_sha = meta_payload.get("wav_sha256")
                    expected_frames = raw_res.get("num_frames")
                    expected_sr = raw_res.get("sample_rate")
                    ok, _reason = validate_wav_integrity(
                        wav_bytes,
                        expected_sha256=str(expected_sha) if expected_sha else None,
                        expected_frames=int(expected_frames) if expected_frames is not None else None,
                        expected_sample_rate=int(expected_sr) if expected_sr is not None else None,
                    )
                    if not ok:
                        self._unlink_pair(wav_path, meta_path)
                        with self._lock:
                            self._remove_disk_index_locked(key)
                            self.corruptions_detected += 1
                            self.misses += 1
                        self._db_delete_keys([key])
                        return None

                    rebuilt = result_loader(raw_res)
                    wav_sha = str(expected_sha) if expected_sha else hashlib.sha256(wav_bytes).hexdigest()
                    accessed_ns = time.time_ns()
                    need_upsert = False
                    with self._lock:
                        self._remember_in_memory_locked(
                            key,
                            wav_bytes,
                            rebuilt,
                            time.monotonic(),
                            wav_sha256=wav_sha,
                            settings=stored_settings if isinstance(stored_settings, dict) else {},
                        )
                        if key in self._disk_index:
                            self._disk_index.move_to_end(key)
                        else:
                            self._disk_index_initialized = True
                            self._disk_index[key] = (len(wav_bytes), expires_epoch)
                            self._disk_total_bytes += len(wav_bytes)
                            need_upsert = True
                        self.hits += 1
                    if need_upsert:
                        self._db_upsert_entries([(key, len(wav_bytes), expires_epoch, accessed_ns)])
                    else:
                        self._db_touch_entry(key, accessed_ns)
                    return wav_bytes, rebuilt
                except Exception:
                    self._unlink_pair(wav_path, meta_path)
                    with self._lock:
                        self._remove_disk_index_locked(key)
                        self.corruptions_detected += 1
                    self._db_delete_keys([key])

        with self._lock:
            self.misses += 1
        return None

    def put(
        self,
        key: str,
        wav_bytes: bytes,
        result: Any,
        settings: Optional[dict[str, Any]] = None,
    ) -> None:
        size = len(wav_bytes)
        # Skip caching giant >8 MB audio buffers so short/medium clips stay warm.
        if size <= 0 or size > min(8 * 1024 * 1024, self._max_total_bytes):
            return
        ok, _reason = validate_wav_integrity(wav_bytes)
        if not ok:
            return

        wav_sha256 = hashlib.sha256(wav_bytes).hexdigest()
        now_mono = time.monotonic()
        with self._lock:
            self._purge_expired_locked(now_mono)
            self._remember_in_memory_locked(
                key,
                wav_bytes,
                result,
                now_mono,
                wav_sha256=wav_sha256,
                settings=settings,
            )

        self._write_disk_entry(key, wav_bytes, result, wav_sha256=wav_sha256, settings=settings)

    def purge_expired(self) -> dict[str, int]:
        """Sweep expired cached entries from memory and from the in-memory disk index."""
        now_mono = time.monotonic()
        with self._lock:
            cleared_memory = self._purge_expired_locked(now_mono)

        if self._disk_cache_dir is None or not self._disk_cache_dir.is_dir():
            return {
                "cleared_memory_entries": cleared_memory,
                "cleared_disk_entries": 0,
                "freed_bytes": 0,
            }

        if not self._disk_index_initialized:
            disk_res = self._rebuild_disk_index()
            return {
                "cleared_memory_entries": cleared_memory,
                "cleared_disk_entries": disk_res["cleared_disk_entries"],
                "freed_bytes": disk_res["freed_bytes"],
            }

        now_epoch = time.time()
        with self._lock:
            expired_keys = [
                k for k, (_sz, exp) in self._disk_index.items() if now_epoch >= exp
            ]
            for k in expired_keys:
                self._remove_disk_index_locked(k)
            self.expirations += len(expired_keys)

        freed_bytes = 0
        for k in expired_keys:
            freed_bytes += self._delete_disk_key(k)
        if expired_keys:
            self._db_delete_keys(expired_keys)

        return {
            "cleared_memory_entries": cleared_memory,
            "cleared_disk_entries": len(expired_keys),
            "freed_bytes": freed_bytes,
        }

    def stats(self) -> dict[str, Any]:
        self.purge_expired()
        with self._lock:
            return {
                "enabled": True,
                "disk_cache_enabled": self.disk_cache_enabled,
                "memory_entries": len(self._entries),
                "memory_bytes": self._total_bytes,
                "max_memory_items": self._max_items,
                "max_memory_bytes": self._max_total_bytes,
                "disk_entries": len(self._disk_index),
                "disk_bytes": self._disk_total_bytes,
                "max_disk_items": self._max_disk_items,
                "max_disk_bytes": self._max_disk_bytes,
                "hits": self.hits,
                "misses": self.misses,
                "corruptions_detected": self.corruptions_detected,
                "expirations": self.expirations,
                "settings_mismatches": self.settings_mismatches,
                "ttl_seconds": self._ttl_seconds,
                "disk_ttl_seconds": self._disk_ttl_seconds,
            }

    @property
    def total_bytes(self) -> int:
        with self._lock:
            return self._total_bytes

    def clear(self, include_disk: bool = False, expired_only: bool = False) -> dict[str, int]:
        if expired_only:
            return self.purge_expired()

        with self._lock:
            cleared_mem = len(self._entries)
            freed_mem = self._total_bytes
            self._entries.clear()
            self._total_bytes = 0
            self.hits = 0
            self.misses = 0
            if include_disk:
                self._disk_index.clear()
                self._disk_total_bytes = 0
                self._disk_index_initialized = True

        cleared_disk = 0
        freed_disk = 0
        if include_disk and self._disk_cache_dir is not None and self._disk_cache_dir.is_dir():
            self._db_clear()
            for file_path in self._disk_cache_dir.iterdir():
                if file_path.is_file() and (
                    file_path.suffix == ".wav" or file_path.name.endswith(".meta.json")
                ):
                    try:
                        freed_disk += file_path.stat().st_size
                        if file_path.suffix == ".wav" and not file_path.name.endswith(".tmp.wav"):
                            cleared_disk += 1
                        file_path.unlink(missing_ok=True)
                    except OSError:
                        pass

        return {
            "cleared_memory_entries": cleared_mem,
            "cleared_disk_entries": cleared_disk,
            "freed_bytes": freed_mem + freed_disk,
        }


GLOBAL_AUDIO_CACHE = SynthesisAudioCache(disk_cache_dir=DEFAULT_AUDIO_DISK_CACHE_DIR)
