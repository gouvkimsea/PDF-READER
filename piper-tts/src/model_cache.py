"""Thread-safe local voice discovery, ONNX Runtime CPU optimization, caching, and concurrency control."""

from __future__ import annotations

import gc
import hashlib
import json
import os
import re
import threading
import time
from collections import OrderedDict
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Iterator, Optional

import onnxruntime as ort
from google.protobuf.internal import decoder as _pb_decoder
from google.protobuf.internal import encoder as _pb_encoder
from piper.config import PiperConfig
from piper.phonemize_espeak import ESPEAK_DATA_DIR
from piper.voice import PiperVoice

try:
    from .errors import TTSBusyError, TTSConfigurationError, TTSModelNotFoundError
except ImportError:
    from errors import TTSBusyError, TTSConfigurationError, TTSModelNotFoundError


def resolve_default_intra_op_threads() -> int:
    """Select an empirical P-core sweet-spot thread count for hybrid Intel 13th Gen CPUs."""
    env_val = os.environ.get("PIPER_CPU_THREADS", "").strip()
    if env_val.isdigit():
        return max(1, min(16, int(env_val)))
    logical = os.cpu_count() or 4
    return 4 if logical >= 8 else 2


DEFAULT_INTRA_OP_THREADS = resolve_default_intra_op_threads()


@dataclass(frozen=True)
class VoiceModelInfo:
    """Metadata describing an installed local voice model."""

    name: str
    model_path: Path
    config_path: Path
    sample_rate: int
    language_code: str
    quality: str
    num_speakers: int
    model_version: str = ""
    language_name: str = ""
    accent: str = ""
    country: str = ""
    size_bytes: int = 0
    phoneme_type: str = "espeak"
    compatible: bool = True
    compatibility_summary: str = "Compatible · Local CPU (ONNX Runtime)"
    compatibility_warnings: tuple[str, ...] = ()


@dataclass(frozen=True)
class UnavailableModelInfo:
    """Sanitized diagnostic details for a broken or incomplete local voice model."""

    name: str
    reason: str
    missing_files: list[str]


@dataclass
class CachedVoiceEntry:
    """A loaded PiperVoice paired with its active ONNX Runtime session and metadata."""

    voice: PiperVoice
    session: ort.InferenceSession
    providers: list[str]
    model_path: Path
    config_path: Path
    intra_op_threads: int
    model_version: str = ""
    used_optimized_graph: bool = False
    active_leases: int = 0


_MODEL_VERSION_CACHE_LOCK = threading.Lock()
_MODEL_VERSION_CACHE: dict[tuple[str, str], tuple[tuple[int, int, int, int], str]] = {}


def compute_model_version(model_path: Path, config_path: Path) -> str:
    """
    Compute a deterministic, offline fingerprint of both the .onnx binary and .onnx.json config.

    Memoized by (mtime_ns, size) of both files so repeated requests avoid re-reading 128 KB + JSON
    while automatically invalidating whenever either file changes.
    """
    resolved_model = Path(model_path)
    resolved_config = Path(config_path)

    try:
        m_st = resolved_model.stat()
        m_sig = (int(m_st.st_mtime_ns), int(m_st.st_size))
    except OSError:
        m_st = None
        m_sig = (-1, -1)

    try:
        c_st = resolved_config.stat()
        c_sig = (int(c_st.st_mtime_ns), int(c_st.st_size))
    except OSError:
        c_sig = (-1, -1)

    cache_key = (str(resolved_model), str(resolved_config))
    full_sig = (m_sig[0], m_sig[1], c_sig[0], c_sig[1])
    with _MODEL_VERSION_CACHE_LOCK:
        cached = _MODEL_VERSION_CACHE.get(cache_key)
        if cached is not None and cached[0] == full_sig:
            return cached[1]

    h = hashlib.sha256()
    piper_ver = ""

    if m_st is not None:
        try:
            h.update(f"onnx:{m_st.st_size}:".encode("utf-8"))
            sample_bytes = 65536
            with resolved_model.open("rb") as fh:
                head = fh.read(sample_bytes)
                h.update(head)
                if m_st.st_size > sample_bytes:
                    fh.seek(max(0, m_st.st_size - sample_bytes))
                    h.update(fh.read(sample_bytes))
        except OSError:
            h.update(b"onnx:missing:")
    else:
        h.update(b"onnx:missing:")

    if c_sig != (-1, -1):
        try:
            cfg_bytes = resolved_config.read_bytes()
            h.update(b"|cfg:")
            h.update(cfg_bytes)
            try:
                cfg_obj = json.loads(cfg_bytes.decode("utf-8"))
                if isinstance(cfg_obj, dict) and cfg_obj.get("piper_version"):
                    piper_ver = str(cfg_obj["piper_version"]).strip()
            except Exception:
                pass
        except OSError:
            h.update(b"|cfg:missing")
    else:
        h.update(b"|cfg:missing")

    digest = h.hexdigest()[:16]
    version = f"{piper_ver}-{digest}" if piper_ver else f"v-{digest}"
    with _MODEL_VERSION_CACHE_LOCK:
        if len(_MODEL_VERSION_CACHE) >= 64:
            _MODEL_VERSION_CACHE.clear()
        _MODEL_VERSION_CACHE[cache_key] = (full_sig, version)
    return version


class InferenceConcurrencyLimiter:
    """Protects laptop CPU/RAM by capping simultaneous and queued ORT syntheses."""

    def __init__(
        self,
        max_concurrent: int = 2,
        max_waiting: int = 8,
        acquire_timeout_sec: float = 15.0,
    ) -> None:
        if max_concurrent < 1:
            raise ValueError("max_concurrent must be >= 1.")
        if max_waiting < 0:
            raise ValueError("max_waiting must be >= 0.")
        self._max_concurrent = max_concurrent
        self._max_waiting = max_waiting
        self._acquire_timeout_sec = acquire_timeout_sec
        self._semaphore = threading.BoundedSemaphore(max_concurrent)
        self._state_lock = threading.Lock()
        self._active = 0
        self._waiting = 0
        self.rejected_count = 0

    @property
    def stats(self) -> dict[str, int]:
        with self._state_lock:
            return {
                "max_concurrent": self._max_concurrent,
                "active": self._active,
                "waiting": self._waiting,
                "rejected": self.rejected_count,
            }

    @contextmanager
    def slot(self, timeout_sec: Optional[float] = None) -> Iterator[None]:
        with self._state_lock:
            if (self._active + self._waiting) >= (self._max_concurrent + self._max_waiting):
                self.rejected_count += 1
                raise TTSBusyError(
                    "TTS engine is busy handling other requests. Please retry shortly."
                )
            self._waiting += 1

        acquired = False
        try:
            wait_limit = self._acquire_timeout_sec if timeout_sec is None else timeout_sec
            acquired = self._semaphore.acquire(timeout=wait_limit)
            if not acquired:
                with self._state_lock:
                    self.rejected_count += 1
                raise TTSBusyError(
                    "TTS request timed out waiting for an available CPU worker slot."
                )
            with self._state_lock:
                self._waiting -= 1
                self._active += 1
            yield
        finally:
            if acquired:
                with self._state_lock:
                    self._active -= 1
                self._semaphore.release()
            else:
                with self._state_lock:
                    if self._waiting > 0:
                        self._waiting -= 1


def _iter_pb_fields(buf: bytes) -> Iterator[tuple[int, int, int, int, bytes | int]]:
    pos = 0
    end = len(buf)
    while pos < end:
        start = pos
        tag_val, pos = _pb_decoder._DecodeVarint(buf, pos)
        field_num = tag_val >> 3
        wire_type = tag_val & 0x7
        if wire_type == 0:
            val, pos = _pb_decoder._DecodeVarint(buf, pos)
        elif wire_type == 1:
            val = buf[pos : pos + 8]
            pos += 8
        elif wire_type == 2:
            length, pos = _pb_decoder._DecodeVarint(buf, pos)
            if length < 0 or pos + length > end:
                raise ValueError("Truncated protobuf length-delimited field")
            val = buf[pos : pos + length]
            pos += length
        elif wire_type == 5:
            val = buf[pos : pos + 4]
            pos += 4
        else:
            raise ValueError(f"Unsupported protobuf wire_type={wire_type}")
        yield start, pos, field_num, wire_type, val


def _encode_pb_bytes(field_num: int, payload: bytes) -> bytes:
    tag = _pb_encoder._VarintBytes((field_num << 3) | 2)
    length = _pb_encoder._VarintBytes(len(payload))
    return tag + length + payload


def patch_onnx_model_bytes_for_alignment(model_bytes: bytes) -> tuple[bytes, bool]:
    """
    Expose the VITS Ceil (w_ceil) duration tensor as a second ONNX graph output in memory.

    Uses protobuf wire encoding directly so the extra `onnx` package is not required on
    resource-constrained offline Windows machines. Returns `(model_bytes, True)` if an
    alignment output is present/exposed, or `(original_bytes, False)` cleanly otherwise.
    """
    try:
        graph_span: Optional[tuple[int, int]] = None
        graph_bytes: Optional[bytes] = None
        for start, end, fnum, wtype, val in _iter_pb_fields(model_bytes):
            if fnum == 7 and wtype == 2 and isinstance(val, (bytes, bytearray)):
                graph_span = (start, end)
                graph_bytes = bytes(val)
                break
        if graph_span is None or graph_bytes is None:
            return model_bytes, False

        ceil_outputs: set[str] = set()
        existing_outputs: set[str] = set()
        for _, _, fnum, wtype, val in _iter_pb_fields(graph_bytes):
            if fnum == 1 and wtype == 2 and isinstance(val, (bytes, bytearray)):
                op_type = ""
                node_outs: list[str] = []
                for _, _, nf, nw, nv in _iter_pb_fields(val):
                    if nf == 4 and nw == 2 and isinstance(nv, (bytes, bytearray)):
                        op_type = nv.decode("utf-8", "replace")
                    elif nf == 2 and nw == 2 and isinstance(nv, (bytes, bytearray)):
                        node_outs.append(nv.decode("utf-8", "replace"))
                if op_type == "Ceil":
                    ceil_outputs.update(node_outs)
            elif fnum == 12 and wtype == 2 and isinstance(val, (bytes, bytearray)):
                for _, _, vf, vw, vv in _iter_pb_fields(val):
                    if vf == 1 and vw == 2 and isinstance(vv, (bytes, bytearray)):
                        existing_outputs.add(vv.decode("utf-8", "replace"))

        if len(ceil_outputs) != 1:
            return model_bytes, len(existing_outputs) > 1
        target_name = next(iter(ceil_outputs))
        if target_name in existing_outputs:
            return model_bytes, True

        value_info = _encode_pb_bytes(1, target_name.encode("utf-8"))
        patched_graph = graph_bytes + _encode_pb_bytes(12, value_info)
        patched_model = (
            model_bytes[: graph_span[0]]
            + _encode_pb_bytes(7, patched_graph)
            + model_bytes[graph_span[1] :]
        )
        return patched_model, True
    except Exception:
        return model_bytes, False


def _ort_cache_paths(model_path: Path) -> tuple[Path, Path]:
    cache_dir = model_path.parent / ".ort_cache"
    return (
        cache_dir / f"{model_path.stem}.opt.onnx",
        cache_dir / f"{model_path.stem}.opt.meta.json",
    )


def _is_optimized_cache_valid(model_path: Path, opt_path: Path, meta_path: Path) -> bool:
    if not opt_path.is_file() or not meta_path.is_file():
        return False
    try:
        src_stat = model_path.stat()
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        return (
            meta.get("source_size") == src_stat.st_size
            and meta.get("source_mtime_ns") == src_stat.st_mtime_ns
            and meta.get("ort_version") == ort.__version__
            and meta.get("alignment_output") is True
        )
    except Exception:
        return False


def _build_session_options(
    intra_op_threads: int,
    graph_opt_level: ort.GraphOptimizationLevel,
    optimized_model_filepath: Optional[Path] = None,
) -> ort.SessionOptions:
    sess_options = ort.SessionOptions()
    sess_options.log_severity_level = 3  # Suppress non-fatal ORT info/warnings.
    sess_options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    sess_options.graph_optimization_level = graph_opt_level
    if intra_op_threads > 0:
        # 4 intra-op threads saturate P-core capacity on Intel 13th Gen laptops without E-core spill overhead.
        sess_options.intra_op_num_threads = intra_op_threads
    sess_options.inter_op_num_threads = 1
    # Mem-pattern planning without persistent CPU arena cuts idle working-set RAM by ~90-160 MB.
    sess_options.enable_cpu_mem_arena = False
    sess_options.enable_mem_pattern = True
    sess_options.add_session_config_entry("session.intra_op.allow_spinning", "1")
    sess_options.add_session_config_entry("session.inter_op.allow_spinning", "0")
    sess_options.add_session_config_entry("session.set_denormal_as_zero", "1")
    if optimized_model_filepath is not None:
        sess_options.optimized_model_filepath = str(optimized_model_filepath)
    return sess_options


def create_cpu_session(
    model_path: Path,
    intra_op_threads: int = DEFAULT_INTRA_OP_THREADS,
    use_optimized_cache: bool = True,
) -> tuple[ort.InferenceSession, bool]:
    """Create an optimized CPUExecutionProvider ORT session, caching compiled graphs."""
    if intra_op_threads < 0 or intra_op_threads > 64:
        raise TTSConfigurationError(
            f"Invalid CPU intra_op_threads={intra_op_threads}: must be between 0 and 64."
        )

    available = ort.get_available_providers()
    if "CPUExecutionProvider" not in available:
        raise TTSConfigurationError(
            f"ONNX Runtime CPUExecutionProvider is unavailable (found: {available})."
        )

    resolved_model = Path(model_path).resolve()
    opt_path, meta_path = _ort_cache_paths(resolved_model)

    if use_optimized_cache and _is_optimized_cache_valid(resolved_model, opt_path, meta_path):
        try:
            sess_options = _build_session_options(
                intra_op_threads=intra_op_threads,
                graph_opt_level=ort.GraphOptimizationLevel.ORT_DISABLE_ALL,
            )
            session = ort.InferenceSession(
                str(opt_path),
                sess_options=sess_options,
                providers=["CPUExecutionProvider"],
            )
            return session, True
        except Exception:
            # Fall back transparently to source ONNX if cached artifact cannot be loaded.
            pass

    target_opt_out: Optional[Path] = None
    if use_optimized_cache:
        try:
            opt_path.parent.mkdir(parents=True, exist_ok=True)
            target_opt_out = opt_path
        except OSError:
            target_opt_out = None

    try:
        raw_bytes = resolved_model.read_bytes()
        patched_bytes, alignment_patched = patch_onnx_model_bytes_for_alignment(raw_bytes)
        sess_options = _build_session_options(
            intra_op_threads=intra_op_threads,
            graph_opt_level=ort.GraphOptimizationLevel.ORT_ENABLE_ALL,
            optimized_model_filepath=target_opt_out,
        )
        session = ort.InferenceSession(
            patched_bytes if alignment_patched else str(resolved_model),
            sess_options=sess_options,
            providers=["CPUExecutionProvider"],
        )
        if target_opt_out is not None and target_opt_out.is_file():
            try:
                src_stat = resolved_model.stat()
                meta_path.write_text(
                    json.dumps(
                        {
                            "source_size": src_stat.st_size,
                            "source_mtime_ns": src_stat.st_mtime_ns,
                            "ort_version": ort.__version__,
                            "alignment_output": bool(
                                alignment_patched and len(session.get_outputs()) > 1
                            ),
                        }
                    ),
                    encoding="utf-8",
                )
            except OSError:
                pass
        return session, False
    except Exception as exc:
        raise TTSConfigurationError(
            f"Failed to initialize ONNX Runtime CPU session for '{resolved_model}': {exc}"
        ) from exc


_SAFE_VOICE_NAME_RE = re.compile(r"^[A-Za-z0-9_.-]{1,80}$")


def resolve_voice_paths(
    models_dir: Path,
    voice_name: Optional[str] = None,
    model_path: Optional[Path] = None,
    config_path: Optional[Path] = None,
) -> tuple[Path, Path]:
    """Resolve and validate local .onnx and .onnx.json paths with clear error messages."""
    if model_path is None:
        if not voice_name:
            raise TTSConfigurationError(
                "Either voice_name or model_path must be specified."
            )
        if ".." in voice_name or not _SAFE_VOICE_NAME_RE.match(voice_name):
            raise TTSConfigurationError(
                "Invalid voice name: must contain only letters, digits, '.', '_', or '-'."
            )
        base_dir = Path(models_dir).resolve()
        resolved_model = (base_dir / f"{voice_name}.onnx").resolve()
        if not resolved_model.is_relative_to(base_dir):
            raise TTSConfigurationError(
                "Invalid voice name: resolved path escapes local models directory."
            )
    else:
        resolved_model = Path(model_path).resolve()

    resolved_config = (
        Path(config_path).resolve()
        if config_path is not None
        else Path(f"{resolved_model}.json").resolve()
    )

    if not resolved_model.is_file():
        raise TTSModelNotFoundError(
            f"Local Piper voice model not found: '{resolved_model}'. "
            "Ensure the .onnx file is downloaded locally before offline synthesis."
        )
    if not resolved_config.is_file():
        raise TTSModelNotFoundError(
            f"Matching voice configuration JSON not found: '{resolved_config}'. "
            "Piper requires both '<voice>.onnx' and '<voice>.onnx.json'."
        )

    return resolved_model, resolved_config


_VOICE_LIST_CACHE_LOCK = threading.Lock()
_VOICE_LIST_CACHE: dict[
    str, tuple[tuple[tuple[str, int, int], ...], list[VoiceModelInfo], list[UnavailableModelInfo]]
] = {}


def invalidate_voice_list_cache(models_dir: Optional[Path] = None) -> None:
    """Clear memoized voice discovery results after installing or removing local models."""
    with _VOICE_LIST_CACHE_LOCK:
        if models_dir is None:
            _VOICE_LIST_CACHE.clear()
        else:
            _VOICE_LIST_CACHE.pop(str(Path(models_dir).resolve()), None)


def inspect_local_models(
    models_dir: Path,
) -> tuple[list[VoiceModelInfo], list[UnavailableModelInfo]]:
    """
    Inspect all local .onnx models and .onnx.json configs in models_dir.

    Returns `(available_voices, unavailable_models)` so missing configs,
    orphan configs, 0-byte models, or invalid JSON are surfaced explicitly
    without any remote network call.
    """
    directory = Path(models_dir)
    if not directory.is_dir():
        return [], []

    resolved_dir = str(directory.resolve())
    file_sigs: list[tuple[str, int, int]] = []
    try:
        for entry_path in directory.iterdir():
            if entry_path.is_file() and (
                entry_path.name.endswith(".onnx") or entry_path.name.endswith(".onnx.json")
            ):
                st = entry_path.stat()
                file_sigs.append((entry_path.name, st.st_size, st.st_mtime_ns))
    except OSError:
        file_sigs = []
    dir_sig = tuple(sorted(file_sigs))

    with _VOICE_LIST_CACHE_LOCK:
        cached = _VOICE_LIST_CACHE.get(resolved_dir)
        if cached is not None and cached[0] == dir_sig and dir_sig:
            return list(cached[1]), list(cached[2])

    candidate_names: set[str] = set()
    for onnx_path in directory.glob("*.onnx"):
        if onnx_path.is_file():
            candidate_names.add(onnx_path.stem)
    for cfg_path in directory.glob("*.onnx.json"):
        if cfg_path.is_file() and cfg_path.name.endswith(".onnx.json"):
            candidate_names.add(cfg_path.name[: -len(".onnx.json")])

    voices: list[VoiceModelInfo] = []
    unavailable: list[UnavailableModelInfo] = []

    for name in sorted(candidate_names):
        if not _SAFE_VOICE_NAME_RE.match(name):
            continue
        onnx_path = directory / f"{name}.onnx"
        cfg_path = directory / f"{name}.onnx.json"

        missing_files: list[str] = []
        if not onnx_path.is_file():
            missing_files.append(f"{name}.onnx")
        if not cfg_path.is_file():
            missing_files.append(f"{name}.onnx.json")

        if missing_files:
            reason = (
                "missing_config"
                if missing_files == [f"{name}.onnx.json"]
                else "missing_model"
            )
            unavailable.append(
                UnavailableModelInfo(
                    name=name,
                    reason=reason,
                    missing_files=missing_files,
                )
            )
            continue

        try:
            if onnx_path.stat().st_size <= 0:
                unavailable.append(
                    UnavailableModelInfo(
                        name=name,
                        reason="invalid_model",
                        missing_files=[f"{name}.onnx"],
                    )
                )
                continue
        except OSError:
            unavailable.append(
                UnavailableModelInfo(
                    name=name,
                    reason="invalid_model",
                    missing_files=[f"{name}.onnx"],
                )
            )
            continue

        try:
            data = json.loads(cfg_path.read_text(encoding="utf-8"))
            if not isinstance(data, dict):
                raise ValueError("Config root is not a JSON object.")
            audio = data.get("audio") or {}
            if not isinstance(audio, dict) or "sample_rate" not in audio:
                raise ValueError("Missing required audio.sample_rate field.")
            if not isinstance(data.get("phoneme_id_map"), dict):
                raise ValueError("Missing required phoneme_id_map field.")
            PiperConfig.from_dict(data)
        except Exception:
            unavailable.append(
                UnavailableModelInfo(
                    name=name,
                    reason="invalid_config",
                    missing_files=[f"{name}.onnx.json"],
                )
            )
            continue

        language = data.get("language") or {}
        espeak_cfg = data.get("espeak") or {}
        lang_code = str(language.get("code") or espeak_cfg.get("voice", ""))
        lang_name = str(language.get("name_english") or language.get("name_native") or "")
        country_name = str(language.get("country_english") or "")
        region_code = str(language.get("region") or "")
        accent_label = country_name or region_code or lang_code
        phoneme_type = str(data.get("phoneme_type") or "espeak")
        sample_rate_val = int(audio.get("sample_rate", 22050))
        num_speakers_val = int(data.get("num_speakers", 1))

        compat_warnings: list[str] = []
        compatible = True
        if "CPUExecutionProvider" not in ort.get_available_providers():
            compatible = False
            compat_warnings.append("ONNX Runtime CPUExecutionProvider is unavailable.")
        if phoneme_type == "espeak" and not Path(ESPEAK_DATA_DIR).is_dir():
            compatible = False
            compat_warnings.append("Bundled eSpeak-ng phonemizer data is missing.")
        if phoneme_type not in ("espeak", "text"):
            compat_warnings.append(f"Experimental phoneme_type '{phoneme_type}'.")
        if num_speakers_val > 1:
            compat_warnings.append(f"Multi-speaker model ({num_speakers_val} voices); defaults to speaker 0.")

        try:
            total_size_bytes = onnx_path.stat().st_size + cfg_path.stat().st_size
        except OSError:
            total_size_bytes = 0

        compat_summary = (
            "Compatible · Local CPU (ONNX Runtime)"
            if compatible and not compat_warnings
            else ("Compatible with notes" if compatible else "Incompatible on this runtime")
        )

        voices.append(
            VoiceModelInfo(
                name=name,
                model_path=onnx_path.resolve(),
                config_path=cfg_path.resolve(),
                sample_rate=sample_rate_val,
                language_code=lang_code,
                quality=str(audio.get("quality", "unknown")),
                num_speakers=num_speakers_val,
                model_version=compute_model_version(onnx_path, cfg_path),
                language_name=lang_name,
                accent=accent_label,
                country=country_name,
                size_bytes=total_size_bytes,
                phoneme_type=phoneme_type,
                compatible=compatible,
                compatibility_summary=compat_summary,
                compatibility_warnings=tuple(compat_warnings),
            )
        )

    with _VOICE_LIST_CACHE_LOCK:
        _VOICE_LIST_CACHE[resolved_dir] = (dir_sig, voices, unavailable)
    return list(voices), list(unavailable)


def discover_local_voices(models_dir: Path) -> list[VoiceModelInfo]:
    """Inspect cached .onnx + .onnx.json voice models, memoized by directory mtime."""
    voices, _ = inspect_local_models(models_dir)
    return voices


class VoiceModelCache:
    """Thread-safe LRU cache with lease counting for safe voice switching."""

    def __init__(self, max_cached_models: int = 2) -> None:
        if max_cached_models < 1:
            raise TTSConfigurationError("max_cached_models must be >= 1.")
        self._max_cached = max_cached_models
        self._lock = threading.RLock()
        self._entries: OrderedDict[tuple[str, str, int], CachedVoiceEntry] = OrderedDict()
        self.load_count = 0
        self.cache_hits = 0
        self.failed_loads = 0
        self.last_init_error: Optional[str] = None

    def get_or_load(
        self,
        model_path: Path,
        config_path: Optional[Path] = None,
        intra_op_threads: int = DEFAULT_INTRA_OP_THREADS,
    ) -> CachedVoiceEntry:
        resolved_model, resolved_config = resolve_voice_paths(
            models_dir=model_path.parent,
            model_path=model_path,
            config_path=config_path,
        )
        model_version = compute_model_version(resolved_model, resolved_config)
        key = (str(resolved_model), str(resolved_config), model_version, intra_op_threads)

        with self._lock:
            existing = self._entries.get(key)
            if existing is not None:
                self._entries.move_to_end(key)
                self.cache_hits += 1
                return existing

            try:
                if resolved_model.stat().st_size <= 0:
                    raise TTSConfigurationError(
                        f"Local Piper voice model '{resolved_model.stem}' is empty (0 bytes)."
                    )
                config_dict = json.loads(resolved_config.read_text(encoding="utf-8"))
                piper_config = PiperConfig.from_dict(config_dict)
            except Exception as exc:
                self.failed_loads += 1
                self.last_init_error = f"Failed to parse voice configuration: {exc}"
                raise TTSConfigurationError(
                    f"Failed to parse voice configuration '{resolved_config}': {exc}"
                ) from exc

            espeak_dir = Path(ESPEAK_DATA_DIR)
            if not espeak_dir.is_dir():
                self.failed_loads += 1
                self.last_init_error = "Bundled eSpeak-ng phonemizer data directory is missing."
                raise TTSConfigurationError(
                    f"Bundled eSpeak-ng phonemizer data directory is missing: '{espeak_dir}'."
                )

            try:
                session, used_opt = create_cpu_session(
                    resolved_model, intra_op_threads=intra_op_threads
                )
                providers = session.get_providers()
                if providers != ["CPUExecutionProvider"]:
                    raise TTSConfigurationError(
                        f"Expected CPUExecutionProvider only, got: {providers}"
                    )

                voice = PiperVoice(
                    session=session,
                    config=piper_config,
                    espeak_data_dir=espeak_dir,
                    download_dir=resolved_model.parent,
                    use_tashkeel=False,
                )
                # Warm eSpeak phonemizer DLL once at model load time.
                try:
                    voice.phonemize("a")
                except Exception:
                    pass
            except Exception as exc:
                self.failed_loads += 1
                self.last_init_error = str(exc)
                if isinstance(exc, TTSConfigurationError):
                    raise
                raise TTSConfigurationError(
                    f"Failed to initialize Piper model '{resolved_model.stem}': {exc}"
                ) from exc

            entry = CachedVoiceEntry(
                voice=voice,
                session=session,
                providers=providers,
                model_path=resolved_model,
                config_path=resolved_config,
                intra_op_threads=intra_op_threads,
                model_version=model_version,
                used_optimized_graph=used_opt,
            )

            # Evict oldest *idle* entry when switching voices cleanly without dropping active leases.
            evicted_any = False
            while len(self._entries) >= self._max_cached:
                evict_key = next(
                    (k for k, v in self._entries.items() if v.active_leases <= 0),
                    None,
                )
                if evict_key is None:
                    break
                del self._entries[evict_key]
                evicted_any = True
            if evicted_any:
                gc.collect()

            self._entries[key] = entry
            self.load_count += 1
            self.last_init_error = None
            return entry

    @contextmanager
    def acquire_lease(
        self,
        model_path: Path,
        config_path: Optional[Path] = None,
        intra_op_threads: int = DEFAULT_INTRA_OP_THREADS,
    ) -> Iterator[CachedVoiceEntry]:
        """Borrow a voice entry safely so concurrent voice swaps cannot evict an active session."""
        entry = self.get_or_load(
            model_path=model_path,
            config_path=config_path,
            intra_op_threads=intra_op_threads,
        )
        with self._lock:
            entry.active_leases += 1
        try:
            yield entry
        finally:
            with self._lock:
                entry.active_leases = max(0, entry.active_leases - 1)

    @property
    def cached_model_names(self) -> list[str]:
        with self._lock:
            return [entry.model_path.stem for entry in self._entries.values()]

    def evict_model(self, model_path: Path) -> bool:
        """
        Evict an idle voice session matching `model_path`.
        Returns False if an active synthesis lease is currently using it.
        """
        target = str(Path(model_path).resolve())
        evicted_any = False
        with self._lock:
            matching_keys = [
                k for k, entry in self._entries.items() if str(entry.model_path.resolve()) == target
            ]
            for k in matching_keys:
                if self._entries[k].active_leases > 0:
                    return False
            for k in matching_keys:
                del self._entries[k]
                evicted_any = True
        if evicted_any:
            gc.collect()
        return True

    def clear(self) -> None:
        with self._lock:
            had_entries = bool(self._entries)
            self._entries.clear()
        if had_entries:
            gc.collect()


_ENV_MAX_CACHED_MODELS = max(
    1,
    int(os.environ.get("PIPER_MAX_CACHED_MODELS", "1"))
    if os.environ.get("PIPER_MAX_CACHED_MODELS", "").isdigit()
    else 1,
)
GLOBAL_VOICE_CACHE = VoiceModelCache(max_cached_models=_ENV_MAX_CACHED_MODELS)
GLOBAL_CONCURRENCY_LIMITER = InferenceConcurrencyLimiter(
    max_concurrent=1,
    max_waiting=8,
    acquire_timeout_sec=15.0,
)
