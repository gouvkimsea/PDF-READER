"""Local FastAPI REST server for offline Piper CPU Text-to-Speech."""

from __future__ import annotations

import asyncio
import base64
import ctypes
from ctypes import wintypes
import json
import os
import re
import threading
import time
import uuid
from collections import OrderedDict
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Callable, Optional

import onnxruntime as ort
from fastapi import FastAPI, HTTPException, Query, Request, status
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

try:
    from .api_schemas import (
        AlignedTTSResponse,
        AudioCacheClearResponse,
        AudioCacheStatsResponse,
        BatchAudioItem,
        BatchTTSRequest,
        BatchTTSResponse,
        ErrorResponse,
        HealthResponse,
        JobStatusResponse,
        LongJobTTSRequest,
        PrefetchCancelRequest,
        PrefetchCancelResponse,
        PreprocessingConfigSchema,
        TTSRequest,
        WordTimestampItem,
        StagedTrainedModelImportRequest,
        StagedVoicePreviewRequest,
        TrainingConsentRequest,
        TrainingHardwareResponse,
        TrainingImportRequest,
        TrainingJobResponse,
        TrainingProjectCreateRequest,
        TrainingSplitRequest,
        TrainingStartRequest,
        UnavailableModelResponse,
        VoiceCatalogResponse,
        VoiceDefaultRequest,
        VoiceDefaultResponse,
        VoiceInfoResponse,
        VoiceInstallRequest,
        VoiceRemoveResponse,
        VoicesListResponse,
        VoiceValidationResponse,
    )
    from .audio_store import (
        GLOBAL_AUDIO_CACHE,
        BoundedAudioStore,
        SynthesisAudioCache,
    )
    from .errors import (
        TTSBusyError,
        TTSCancelledError,
        TTSConfigurationError,
        TTSInputError,
        TTSModelNotFoundError,
        TTSSynthesisError,
        sanitize_public_error,
    )
    from .job_queue import BackgroundTTSJobManager, TTSJobRecord
    from .model_cache import (
        DEFAULT_INTRA_OP_THREADS,
        GLOBAL_CONCURRENCY_LIMITER,
        GLOBAL_VOICE_CACHE,
        InferenceConcurrencyLimiter,
        VoiceModelCache,
        discover_local_voices,
        inspect_local_models,
    )
    from .persistent_worker import (
        PRIORITY_HIGH,
        PRIORITY_LOW,
        PRIORITY_NORMAL,
        PersistentPiperService,
    )
    from .speech_preprocessor import PreprocessorConfig
    from .tts_engine import (
        DEFAULT_MODELS_DIR,
        DEFAULT_VOICE_NAME,
        OfflinePiperEngine,
    )
    from .voice_manager import (
        VoicePreferencesStore,
        install_voice_model,
        list_voice_catalog,
        remove_voice_model,
        validate_voice_files,
        validate_voice_id_format,
    )
    from .word_aligner import serialize_word_timings_compact
    from .language_detection import (
        SUGGESTED_PIPER_VOICES,
        detect_text_language,
        normalize_lang_base,
        pick_compatible_voice_id,
    )
    from .platform_security import (
        ApiKeyAuthMiddleware,
        RateLimitMiddleware,
        SlidingWindowRateLimiter,
        parse_api_keys,
    )
    from .voice_training import (
        APPROVED_BASE_MODEL_LICENSES,
        APPROVED_DATASET_LICENSES,
        TrainingHardwareReport,
        VoiceTrainingManager,
        assess_training_hardware,
    )
except ImportError:
    from api_schemas import (
        AlignedTTSResponse,
        AudioCacheClearResponse,
        AudioCacheStatsResponse,
        BatchAudioItem,
        BatchTTSRequest,
        BatchTTSResponse,
        ErrorResponse,
        HealthResponse,
        JobStatusResponse,
        LongJobTTSRequest,
        PrefetchCancelRequest,
        PrefetchCancelResponse,
        PreprocessingConfigSchema,
        TTSRequest,
        WordTimestampItem,
        StagedTrainedModelImportRequest,
        StagedVoicePreviewRequest,
        TrainingConsentRequest,
        TrainingHardwareResponse,
        TrainingImportRequest,
        TrainingJobResponse,
        TrainingProjectCreateRequest,
        TrainingSplitRequest,
        TrainingStartRequest,
        UnavailableModelResponse,
        VoiceCatalogResponse,
        VoiceDefaultRequest,
        VoiceDefaultResponse,
        VoiceInfoResponse,
        VoiceInstallRequest,
        VoiceRemoveResponse,
        VoicesListResponse,
        VoiceValidationResponse,
    )
    from audio_store import (
        GLOBAL_AUDIO_CACHE,
        BoundedAudioStore,
        SynthesisAudioCache,
    )
    from errors import (
        TTSBusyError,
        TTSCancelledError,
        TTSConfigurationError,
        TTSInputError,
        TTSModelNotFoundError,
        TTSSynthesisError,
        sanitize_public_error,
    )
    from job_queue import BackgroundTTSJobManager, TTSJobRecord
    from model_cache import (
        DEFAULT_INTRA_OP_THREADS,
        GLOBAL_CONCURRENCY_LIMITER,
        GLOBAL_VOICE_CACHE,
        InferenceConcurrencyLimiter,
        VoiceModelCache,
        discover_local_voices,
        inspect_local_models,
    )
    from persistent_worker import (
        PRIORITY_HIGH,
        PRIORITY_LOW,
        PRIORITY_NORMAL,
        PersistentPiperService,
    )
    from speech_preprocessor import PreprocessorConfig
    from tts_engine import (
        DEFAULT_MODELS_DIR,
        DEFAULT_VOICE_NAME,
        OfflinePiperEngine,
    )
    from voice_manager import (
        VoicePreferencesStore,
        install_voice_model,
        list_voice_catalog,
        remove_voice_model,
        validate_voice_files,
        validate_voice_id_format,
    )
    from word_aligner import serialize_word_timings_compact
    from language_detection import (
        SUGGESTED_PIPER_VOICES,
        detect_text_language,
        normalize_lang_base,
        pick_compatible_voice_id,
    )
    from platform_security import (
        ApiKeyAuthMiddleware,
        RateLimitMiddleware,
        SlidingWindowRateLimiter,
        parse_api_keys,
    )
    from voice_training import (
        APPROVED_BASE_MODEL_LICENSES,
        APPROVED_DATASET_LICENSES,
        TrainingHardwareReport,
        VoiceTrainingManager,
        assess_training_hardware,
    )

DEFAULT_MAX_REQUEST_BYTES = 256 * 1024  # 256 KB JSON cap (supports 100k-char background jobs)

_HEX_ID_RE = re.compile(r"^[a-f0-9]{32}$")
_ALIGNMENT_ID_RE = re.compile(r"^[a-f0-9]{16}$")


class _BodyTooLargeError(Exception):
    """Internal control exception raised when streamed request body exceeds max_bytes."""


class MaxBodySizeMiddleware:
    """ASGI middleware enforcing strict request-body limits (Content-Length & chunked)."""

    def __init__(self, app: ASGIApp, max_bytes: int = DEFAULT_MAX_REQUEST_BYTES) -> None:
        self.app = app
        self.max_bytes = max_bytes

    def _effective_max_bytes(self, scope: Scope) -> int:
        if self.max_bytes < DEFAULT_MAX_REQUEST_BYTES:
            return self.max_bytes
        path = str(scope.get("path") or "")
        if path.startswith("/api/training/import-trained-model"):
            return 150 * 1024 * 1024
        if path.startswith("/api/training/projects/") and path.endswith("/import"):
            return 32 * 1024 * 1024
        return self.max_bytes

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        limit = self._effective_max_bytes(scope)
        headers = {k.lower(): v for k, v in scope.get("headers", [])}
        content_length = headers.get(b"content-length")
        if content_length is not None:
            try:
                if int(content_length) > limit:
                    response = JSONResponse(
                        status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                        content=ErrorResponse(
                            error="payload_too_large",
                            detail=f"Request body exceeds maximum allowed size of {limit} bytes.",
                        ).model_dump(),
                    )
                    await response(scope, receive, send)
                    return
            except ValueError:
                pass

        received_bytes = 0

        async def bounded_receive() -> Message:
            nonlocal received_bytes
            message = await receive()
            if message["type"] == "http.request":
                received_bytes += len(message.get("body", b""))
                if received_bytes > limit:
                    raise _BodyTooLargeError()
            return message

        try:
            await self.app(scope, bounded_receive, send)
        except _BodyTooLargeError:
            response = JSONResponse(
                status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                content=ErrorResponse(
                    error="payload_too_large",
                    detail=f"Request body exceeds maximum allowed size of {limit} bytes.",
                ).model_dump(),
            )
            await response(scope, receive, send)


class SecurityHeadersMiddleware:
    """Attach standard browser hardening headers to every HTTP response."""

    _BASE_HEADERS = (
        ("X-Content-Type-Options", "nosniff"),
        ("X-Frame-Options", "DENY"),
        ("Referrer-Policy", "no-referrer"),
        ("Permissions-Policy", "camera=(), microphone=(), geolocation=()"),
    )

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        path = str(scope.get("path") or "")

        async def send_with_security_headers(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                for key, value in self._BASE_HEADERS:
                    if key not in headers:
                        headers[key] = value
                if path.startswith("/api/") and "cache-control" not in headers:
                    headers["Cache-Control"] = "no-store"
            await send(message)

        await self.app(scope, receive, send_with_security_headers)


def _sanitize_error_detail(message: str, fallback: str) -> str:
    return sanitize_public_error(message, fallback)


def _get_cors_origins() -> list[str]:
    env_origins = os.environ.get("PIPER_CORS_ORIGINS", "").strip()
    if env_origins:
        return [o.strip() for o in env_origins.split(",") if o.strip()]
    return [
        "http://localhost:3000",
        "http://localhost:3002",
        "http://localhost:5173",
        "http://127.0.0.1:3000",
        "http://127.0.0.1:3002",
        "http://127.0.0.1:5173",
    ]


def _to_preprocessor_config(schema: Optional[PreprocessingConfigSchema]) -> PreprocessorConfig:
    if schema is None:
        return PreprocessorConfig()
    return PreprocessorConfig(**schema.model_dump())


def create_app(
    models_dir: Path = DEFAULT_MODELS_DIR,
    default_voice: str = DEFAULT_VOICE_NAME,
    intra_op_threads: int = DEFAULT_INTRA_OP_THREADS,
    voice_cache: Optional[VoiceModelCache] = None,
    audio_store: Optional[BoundedAudioStore] = None,
    audio_cache: Optional[SynthesisAudioCache] = None,
    disk_cache_dir: Optional[Path] = None,
    voice_prefs_path: Optional[Path] = None,
    training_dir: Optional[Path] = None,
    training_hardware_probe: Optional[Callable[[], TrainingHardwareReport]] = None,
    training_manager: Optional[VoiceTrainingManager] = None,
    limiter: Optional[InferenceConcurrencyLimiter] = None,
    max_workers: int = 1,
    max_queue_size: int = 24,
    max_request_bytes: int = DEFAULT_MAX_REQUEST_BYTES,
    api_keys: Optional[list[str] | str] = None,
    rate_limit_requests: Optional[int] = None,
    rate_limit_window_sec: int = 60,
) -> FastAPI:
    """Create a configured local FastAPI application backed by persistent Piper workers."""
    resolved_models_dir = Path(models_dir)
    resolved_disk_cache_dir = (
        Path(disk_cache_dir)
        if disk_cache_dir is not None
        else resolved_models_dir.parent / "cache" / "audio"
    )
    resolved_spill_dir = resolved_disk_cache_dir.parent / "jobs"
    resolved_prefs_path = (
        Path(voice_prefs_path)
        if voice_prefs_path is not None
        else (
            resolved_disk_cache_dir.parent / "voice_preferences.json"
            if disk_cache_dir is not None
            else resolved_models_dir.parent / "config" / "voice_preferences.json"
        )
    )
    prefs_store = VoicePreferencesStore(resolved_prefs_path, fallback_default_voice=default_voice)
    saved_prefs = prefs_store.load()
    saved_default = str(saved_prefs.get("default_voice") or default_voice)
    active_default_voice = (
        saved_default
        if (resolved_models_dir / f"{saved_default}.onnx").is_file()
        else default_voice
    )
    voice_state = {"default_voice": active_default_voice}
    alignment_store_lock = threading.Lock()
    alignment_store: OrderedDict[str, tuple[str, list[dict[str, Any]]]] = OrderedDict()
    server_started_mono = time.monotonic()
    cpu_sample_lock = threading.Lock()
    cpu_sample_state = {
        "wall": server_started_mono,
        "proc": time.process_time(),
        "percent": 0.0,
    }
    metrics_lock = threading.Lock()
    metrics_state = {
        "total_syntheses": 0,
        "total_cache_hits": 0,
        "total_chars_generated": 0,
        "total_synth_ms": 0.0,
        "total_audio_ms": 0.0,
        "last_synth_ms": 0.0,
        "last_audio_ms": 0.0,
        "last_rtf": 0.0,
        "last_voice_id": active_default_voice,
        "model_loading_status": "unloaded",
    }

    def _record_synth_metric(
        synth_ms: float,
        duration_sec: float,
        cache_hit: bool,
        voice_id: str,
        char_count: int = 0,
    ) -> None:
        audio_ms = max(0.0, duration_sec * 1000.0)
        rtf = (synth_ms / audio_ms) if audio_ms > 0 else 0.0
        with metrics_lock:
            metrics_state["total_syntheses"] += 1
            if cache_hit:
                metrics_state["total_cache_hits"] += 1
            metrics_state["total_chars_generated"] += max(0, int(char_count))
            metrics_state["total_synth_ms"] += synth_ms
            metrics_state["total_audio_ms"] += audio_ms
            metrics_state["last_synth_ms"] = round(synth_ms, 2)
            metrics_state["last_audio_ms"] = round(audio_ms, 2)
            metrics_state["last_rtf"] = round(rtf, 4)
            metrics_state["last_voice_id"] = voice_id

    def _sample_process_cpu_percent() -> tuple[float, str]:
        cpu_cores = max(1, os.cpu_count() or 1)
        now_wall = time.monotonic()
        now_proc = time.process_time()
        with cpu_sample_lock:
            dt_wall = now_wall - float(cpu_sample_state["wall"])
            dt_proc = now_proc - float(cpu_sample_state["proc"])
            if dt_wall >= 0.05:
                pct = max(0.0, min(100.0, (dt_proc / (dt_wall * cpu_cores)) * 100.0))
                cpu_sample_state["wall"] = now_wall
                cpu_sample_state["proc"] = now_proc
                cpu_sample_state["percent"] = round(pct, 1)
            return float(cpu_sample_state["percent"]), "measured"

    def _get_memory_metrics() -> tuple[float, float, float, str]:
        """Return (process_rss_mb, system_total_ram_mb, system_ram_used_percent, metric_kind)."""
        if os.name == "nt":
            try:
                class _ProcessMemoryCounters(ctypes.Structure):
                    _fields_ = [
                        ("cb", wintypes.DWORD),
                        ("PageFaultCount", wintypes.DWORD),
                        ("PeakWorkingSetSize", ctypes.c_size_t),
                        ("WorkingSetSize", ctypes.c_size_t),
                        ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
                        ("QuotaPagedPoolUsage", ctypes.c_size_t),
                        ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
                        ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                        ("PagefileUsage", ctypes.c_size_t),
                        ("PeakPagefileUsage", ctypes.c_size_t),
                    ]

                class _MemoryStatusEx(ctypes.Structure):
                    _fields_ = [
                        ("dwLength", wintypes.DWORD),
                        ("dwMemoryLoad", wintypes.DWORD),
                        ("ullTotalPhys", ctypes.c_uint64),
                        ("ullAvailPhys", ctypes.c_uint64),
                        ("ullTotalPageFile", ctypes.c_uint64),
                        ("ullAvailPageFile", ctypes.c_uint64),
                        ("ullTotalVirtual", ctypes.c_uint64),
                        ("ullAvailVirtual", ctypes.c_uint64),
                        ("ullAvailExtendedVirtual", ctypes.c_uint64),
                    ]

                k32 = ctypes.WinDLL("kernel32", use_last_error=True)
                k32.GetCurrentProcess.restype = wintypes.HANDLE
                k32.K32GetProcessMemoryInfo.argtypes = [
                    wintypes.HANDLE,
                    ctypes.POINTER(_ProcessMemoryCounters),
                    wintypes.DWORD,
                ]
                k32.K32GetProcessMemoryInfo.restype = wintypes.BOOL
                k32.GlobalMemoryStatusEx.argtypes = [ctypes.POINTER(_MemoryStatusEx)]
                k32.GlobalMemoryStatusEx.restype = wintypes.BOOL

                handle = k32.GetCurrentProcess()
                pmc = _ProcessMemoryCounters()
                pmc.cb = ctypes.sizeof(_ProcessMemoryCounters)
                rss_mb = 0.0
                rss_ok = bool(k32.K32GetProcessMemoryInfo(handle, ctypes.byref(pmc), pmc.cb))
                if rss_ok:
                    rss_mb = round(pmc.WorkingSetSize / (1024 * 1024), 1)

                ms = _MemoryStatusEx()
                ms.dwLength = ctypes.sizeof(_MemoryStatusEx)
                sys_total_mb = 0.0
                sys_load = 0.0
                if bool(k32.GlobalMemoryStatusEx(ctypes.byref(ms))):
                    sys_total_mb = round(ms.ullTotalPhys / (1024 * 1024), 1)
                    sys_load = float(ms.dwMemoryLoad)

                if rss_ok:
                    return rss_mb, sys_total_mb, sys_load, "measured"
            except Exception:
                pass
        else:
            try:
                import resource  # type: ignore

                rss_mb = round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024.0, 1)
                return rss_mb, 0.0, 0.0, "measured"
            except Exception:
                pass
        # Lightweight fallback estimate when OS counters are restricted
        est_rss = round(45.0 + active_cache.load_count * 64.0 + active_audio_cache.memory_bytes / (1024 * 1024), 1)
        return est_rss, 0.0, 0.0, "estimated"

    def _remember_alignment(mode: str, timestamps: list[dict[str, Any]]) -> str:
        aid = uuid.uuid4().hex[:16]
        with alignment_store_lock:
            while len(alignment_store) >= 128:
                alignment_store.popitem(last=False)
            alignment_store[aid] = (mode, list(timestamps))
        return aid

    active_cache = voice_cache if voice_cache is not None else GLOBAL_VOICE_CACHE
    active_store = (
        audio_store
        if audio_store is not None
        else BoundedAudioStore(spill_dir=resolved_spill_dir)
    )
    active_audio_cache = (
        audio_cache
        if audio_cache is not None
        else SynthesisAudioCache(disk_cache_dir=resolved_disk_cache_dir)
    )
    active_limiter = limiter if limiter is not None else GLOBAL_CONCURRENCY_LIMITER
    service = PersistentPiperService(
        models_dir=resolved_models_dir,
        default_voice=voice_state["default_voice"],
        intra_op_threads=intra_op_threads,
        max_workers=max_workers,
        max_queue_size=max_queue_size,
        voice_cache=active_cache,
        audio_cache=active_audio_cache,
        audio_store=active_store,
    )
    job_manager = BackgroundTTSJobManager(
        audio_store=active_store,
        max_workers=max_workers,
        submit_fn=lambda fn, cancel_event: service.submit(
            fn, cancel_event=cancel_event, priority=PRIORITY_LOW
        ),
    )
    resolved_training_dir = (
        Path(training_dir)
        if training_dir is not None
        else (
            resolved_disk_cache_dir.parent / "training"
            if disk_cache_dir is not None
            else resolved_models_dir.parent / "training"
        )
    )
    active_training_manager = (
        training_manager
        if training_manager is not None
        else VoiceTrainingManager(
            training_root=resolved_training_dir,
            models_dir=resolved_models_dir,
            voice_cache=active_cache,
            hardware_probe=training_hardware_probe,
        )
    )

    def _resolve_voice_id(requested_voice: Optional[str]) -> str:
        return requested_voice or voice_state["default_voice"]

    def _get_engine(voice_id: str) -> OfflinePiperEngine:
        try:
            return OfflinePiperEngine(
                voice_name=voice_id,
                models_dir=resolved_models_dir,
                intra_op_threads=intra_op_threads,
                cache=active_cache,
                audio_cache=active_audio_cache,
                limiter=active_limiter,
            )
        except TTSModelNotFoundError as exc:
            raise TTSModelNotFoundError(
                f"Voice model '{voice_id}' is not installed locally."
            ) from exc

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        # Preload and warm active default voice once inside persistent worker pool.
        startup_voice = voice_state["default_voice"]
        if (resolved_models_dir / f"{startup_voice}.onnx").is_file():
            with metrics_lock:
                metrics_state["model_loading_status"] = "loading"
            await run_in_threadpool(service.warmup, startup_voice)
            with metrics_lock:
                metrics_state["model_loading_status"] = (
                    "ready" if startup_voice in active_cache.cached_model_names else "error"
                )
        try:
            yield
        finally:
            job_manager.shutdown(wait=False)
            await run_in_threadpool(service.shutdown, True, 5.0)

    resolved_api_keys = parse_api_keys(api_keys)
    env_rate_rpm = os.environ.get("PIPER_RATE_LIMIT_RPM", "").strip()
    resolved_rate_limit = (
        int(rate_limit_requests)
        if rate_limit_requests is not None
        else (int(env_rate_rpm) if env_rate_rpm.isdigit() else 120)
    )
    platform_rate_limiter = SlidingWindowRateLimiter(
        max_requests=max(1, resolved_rate_limit),
        window_seconds=max(1, rate_limit_window_sec),
    )

    app = FastAPI(
        title="Local Piper TTS Platform API",
        description=(
            "Reusable offline CPU-only Text-to-Speech platform powered by Piper TTS and "
            "ONNX Runtime. Requires zero external or paid cloud TTS dependencies."
        ),
        version="1.1.0",
        docs_url="/docs",
        redoc_url="/redoc",
        openapi_url="/openapi.json",
        lifespan=lifespan,
    )

    # Registered innermost-first so CORSMiddleware stays outermost (even on 401/429 responses).
    app.add_middleware(MaxBodySizeMiddleware, max_bytes=max_request_bytes)
    app.add_middleware(RateLimitMiddleware, limiter=platform_rate_limiter)
    if resolved_api_keys:
        app.add_middleware(ApiKeyAuthMiddleware, api_keys=resolved_api_keys)
    app.add_middleware(SecurityHeadersMiddleware)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=_get_cors_origins(),
        allow_origin_regex=r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$",
        allow_credentials=False,
        allow_methods=["GET", "POST", "PUT", "DELETE", "OPTIONS"],
        allow_headers=["Content-Type", "Accept", "Authorization", "X-API-Key"],
        expose_headers=[
            "Content-Disposition",
            "Retry-After",
            "X-Audio-Duration-Sec",
            "X-Sample-Rate",
            "X-Voice-Id",
            "X-Model-Version",
            "X-Cache",
            "X-Alignment-Mode",
            "X-Word-Timestamps",
            "X-Alignment-Id",
            "X-Detected-Language",
            "X-Voice-Selection-Mode",
            "X-RateLimit-Limit",
            "X-RateLimit-Remaining",
            "X-RateLimit-Reset",
        ],
    )

    @app.exception_handler(TTSCancelledError)
    async def handle_tts_cancelled(_request: Request, exc: TTSCancelledError) -> JSONResponse:
        return JSONResponse(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            content=ErrorResponse(
                error="service_shutting_down",
                detail=_sanitize_error_detail(str(exc), "TTS service is unavailable."),
            ).model_dump(),
        )

    @app.exception_handler(TTSBusyError)
    async def handle_tts_busy(_request: Request, exc: TTSBusyError) -> JSONResponse:
        return JSONResponse(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            headers={"Retry-After": "2"},
            content=ErrorResponse(
                error="engine_busy",
                detail=_sanitize_error_detail(str(exc), "TTS engine is currently busy."),
            ).model_dump(),
        )

    @app.exception_handler(TTSInputError)
    async def handle_tts_input_error(_request: Request, exc: TTSInputError) -> JSONResponse:
        return JSONResponse(
            status_code=status.HTTP_400_BAD_REQUEST,
            content=ErrorResponse(
                error="invalid_input",
                detail=_sanitize_error_detail(str(exc), "Invalid synthesis request."),
            ).model_dump(),
        )

    @app.exception_handler(TTSModelNotFoundError)
    async def handle_model_not_found(
        _request: Request, exc: TTSModelNotFoundError
    ) -> JSONResponse:
        return JSONResponse(
            status_code=status.HTTP_404_NOT_FOUND,
            content=ErrorResponse(
                error="voice_not_found",
                detail=_sanitize_error_detail(str(exc), "Requested local voice model was not found."),
            ).model_dump(),
        )

    @app.exception_handler(TTSConfigurationError)
    async def handle_tts_config_error(
        _request: Request, _exc: TTSConfigurationError
    ) -> JSONResponse:
        return JSONResponse(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            content=ErrorResponse(
                error="engine_configuration_error",
                detail="TTS engine runtime or model configuration is invalid.",
            ).model_dump(),
        )

    @app.exception_handler(TTSSynthesisError)
    async def handle_tts_synthesis_error(
        _request: Request, exc: TTSSynthesisError
    ) -> JSONResponse:
        return JSONResponse(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            content=ErrorResponse(
                error="synthesis_failed",
                detail=_sanitize_error_detail(str(exc), "Speech synthesis failed."),
            ).model_dump(),
        )

    @app.exception_handler(RequestValidationError)
    async def handle_validation_error(
        _request: Request, exc: RequestValidationError
    ) -> JSONResponse:
        first = exc.errors()[0] if exc.errors() else {}
        loc = ".".join(str(part) for part in first.get("loc", []) if part != "body")
        msg = first.get("msg", "Request validation failed.")
        detail = f"{loc}: {msg}" if loc else str(msg)
        return JSONResponse(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            content=ErrorResponse(
                error="validation_error",
                detail=_sanitize_error_detail(detail, "Request validation failed."),
            ).model_dump(),
        )

    @app.exception_handler(Exception)
    async def handle_unexpected_error(_request: Request, _exc: Exception) -> JSONResponse:
        return JSONResponse(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            content=ErrorResponse(
                error="internal_error",
                detail="An unexpected internal server error occurred.",
            ).model_dump(),
        )

    @app.get(
        "/api/health",
        response_model=HealthResponse,
        tags=["System"],
        summary="Check API and local voice model health",
    )
    async def health_check() -> HealthResponse:
        providers = ort.get_available_providers()
        cpu_ok = "CPUExecutionProvider" in providers
        voices, unavailable = await run_in_threadpool(inspect_local_models, resolved_models_dir)
        voice_names = {v.name for v in voices}

        model_ready = False
        cur_default = voice_state["default_voice"]
        if cpu_ok and cur_default in voice_names:
            try:
                await run_in_threadpool(_get_engine, cur_default)
                model_ready = True
            except Exception:
                model_ready = False
        elif cpu_ok and voices:
            try:
                await run_in_threadpool(_get_engine, voices[0].name)
                model_ready = True
            except Exception:
                model_ready = False

        # Report explicitly when the requested default voice is missing locally.
        unavailable_list = [
            UnavailableModelResponse(
                id=u.name,
                reason=u.reason,
                missing_files=list(u.missing_files),
            )
            for u in unavailable
        ]
        if cur_default not in voice_names and not any(
            u.id == cur_default for u in unavailable_list
        ):
            unavailable_list.insert(
                0,
                UnavailableModelResponse(
                    id=cur_default,
                    reason="missing_model",
                    missing_files=[f"{cur_default}.onnx", f"{cur_default}.onnx.json"],
                ),
            )

        svc_stats = service.stats
        return HealthResponse(
            status="ok" if (cpu_ok and model_ready) else "degraded",
            offline=True,
            provider="CPUExecutionProvider" if cpu_ok else "unavailable",
            default_voice=cur_default,
            model_ready=model_ready,
            voices_available=len(voices),
            cached_models_loaded=active_cache.load_count,
            audio_cache_hits=active_audio_cache.hits,
            active_inferences=active_limiter.stats["active"],
            queued_requests=svc_stats["queued_requests"],
            active_workers=svc_stats["active_workers"],
            failed_model_loads=svc_stats["failed_model_loads"],
            disk_audio_cache_enabled=active_audio_cache.disk_cache_enabled,
            external_network_allowed=False,
            auth_required=bool(resolved_api_keys),
            rate_limit_rpm=platform_rate_limiter.max_requests,
            unavailable_models=unavailable_list,
        )

    @app.get(
        "/api/voices",
        response_model=VoicesListResponse,
        tags=["Voices"],
        summary="List installed local voice models with metadata and compatibility info",
    )
    async def list_voices() -> VoicesListResponse:
        cur_default = voice_state["default_voice"]
        voices, unavailable = await run_in_threadpool(inspect_local_models, resolved_models_dir)
        public_voices = [
            VoiceInfoResponse(
                id=v.name,
                sample_rate=v.sample_rate,
                language=v.language_code,
                quality=v.quality,
                num_speakers=v.num_speakers,
                model_version=v.model_version,
                language_name=v.language_name,
                accent=v.accent,
                country=v.country,
                size_bytes=v.size_bytes,
                size_mb=round(v.size_bytes / (1024 * 1024), 1),
                phoneme_type=v.phoneme_type,
                compatible=v.compatible,
                compatibility_summary=v.compatibility_summary,
                compatibility_warnings=list(v.compatibility_warnings),
                is_default=(v.name == cur_default),
            )
            for v in voices
        ]
        unavailable_resp = [
            UnavailableModelResponse(
                id=u.name,
                reason=u.reason,
                missing_files=list(u.missing_files),
            )
            for u in unavailable
        ]
        return VoicesListResponse(
            default_voice=cur_default,
            primary_provider="piper",
            count=len(public_voices),
            voices=public_voices,
            unavailable=unavailable_resp,
        )

    @app.get(
        "/api/voices/catalog",
        response_model=VoiceCatalogResponse,
        tags=["Voices"],
        summary="List curated/downloadable Piper voices with local install status",
    )
    async def get_voice_catalog(remote: bool = False) -> VoiceCatalogResponse:
        data = await run_in_threadpool(
            list_voice_catalog,
            resolved_models_dir,
            voice_state["default_voice"],
            remote,
        )
        return VoiceCatalogResponse(**data)

    @app.post(
        "/api/voices/install",
        response_model=VoiceValidationResponse,
        tags=["Voices"],
        summary="Download, validate, and atomically install a local Piper voice model",
        responses={400: {"model": ErrorResponse}, 500: {"model": ErrorResponse}},
    )
    async def install_voice_endpoint(payload: VoiceInstallRequest) -> VoiceValidationResponse:
        report = await run_in_threadpool(
            install_voice_model,
            resolved_models_dir,
            payload.voice_id,
            payload.force_redownload,
        )
        return VoiceValidationResponse(**report.__dict__)

    @app.post(
        "/api/voices/{voice_id}/validate",
        response_model=VoiceValidationResponse,
        tags=["Voices"],
        summary="Validate local model binary, config JSON, and ONNX Runtime CPU compatibility",
    )
    async def validate_voice_endpoint(voice_id: str) -> VoiceValidationResponse:
        validate_voice_id_format(voice_id)
        report = await run_in_threadpool(
            validate_voice_files,
            resolved_models_dir,
            voice_id,
            True,
        )
        return VoiceValidationResponse(**report.__dict__)

    @app.put(
        "/api/voices/default",
        response_model=VoiceDefaultResponse,
        tags=["Voices"],
        summary="Set and persist the default local Piper voice model",
    )
    async def set_default_voice_endpoint(payload: VoiceDefaultRequest) -> VoiceDefaultResponse:
        validate_voice_id_format(payload.voice_id)
        report = await run_in_threadpool(
            validate_voice_files,
            resolved_models_dir,
            payload.voice_id,
            True,
        )
        if not report.valid:
            if not report.onnx_exists or not report.config_exists:
                raise TTSModelNotFoundError(
                    f"Voice model '{payload.voice_id}' is not installed locally."
                )
            raise TTSConfigurationError(
                f"Voice model '{payload.voice_id}' failed validation: {report.summary}"
            )
        await run_in_threadpool(prefs_store.save_default_voice, payload.voice_id)
        voice_state["default_voice"] = payload.voice_id
        service.default_voice = payload.voice_id
        await run_in_threadpool(service.warmup, payload.voice_id)
        return VoiceDefaultResponse(default_voice=payload.voice_id, primary_provider="piper")

    @app.delete(
        "/api/voices/{voice_id}",
        response_model=VoiceRemoveResponse,
        tags=["Voices"],
        summary="Remove an unused local voice model cleanly",
        responses={
            400: {"model": ErrorResponse},
            404: {"model": ErrorResponse},
            429: {"model": ErrorResponse},
        },
    )
    async def remove_voice_endpoint(voice_id: str) -> VoiceRemoveResponse:
        res = await run_in_threadpool(
            remove_voice_model,
            resolved_models_dir,
            voice_id,
            voice_state["default_voice"],
            active_cache,
        )
        return VoiceRemoveResponse(**res)

    @app.get(
        "/api/metrics",
        tags=["System"],
        summary="Inspect offline runtime performance, worker queue, and cache metrics",
    )
    async def get_metrics() -> dict[str, Any]:
        svc_stats = service.stats
        cache_stats = await run_in_threadpool(active_audio_cache.stats)
        cpu_pct, cpu_kind = _sample_process_cpu_percent()
        rss_mb, sys_total_mb, sys_load_pct, ram_kind = await run_in_threadpool(_get_memory_metrics)
        loaded_voices = active_cache.cached_model_names
        with metrics_lock:
            total = int(metrics_state["total_syntheses"])
            total_chars = int(metrics_state["total_chars_generated"])
            total_synth_ms = float(metrics_state["total_synth_ms"])
            total_audio_ms = float(metrics_state["total_audio_ms"])
            avg_synth_ms = round(total_synth_ms / total, 2) if total > 0 else 0.0
            avg_rtf = round(total_synth_ms / total_audio_ms, 4) if total_audio_ms > 0 else 0.0
            last_synth_ms = float(metrics_state["last_synth_ms"])
            last_audio_ms = float(metrics_state["last_audio_ms"])
            last_rtf = float(metrics_state["last_rtf"])
            current_voice = str(metrics_state["last_voice_id"] or voice_state["default_voice"])
            raw_loading_status = str(metrics_state["model_loading_status"])

        if current_voice in loaded_voices:
            model_loading_status = "ready"
        elif raw_loading_status == "loading":
            model_loading_status = "loading"
        elif active_cache.last_init_error:
            model_loading_status = "error"
        else:
            model_loading_status = "unloaded"

        has_measured_speed = total > 0 and total_synth_ms > 0 and total_audio_ms > 0
        realtime_x = (
            round(total_audio_ms / total_synth_ms, 2) if has_measured_speed else 5.5
        )
        chars_per_sec = (
            round(total_chars / (total_synth_ms / 1000.0), 1)
            if has_measured_speed and total_chars > 0
            else 85.0
        )

        return {
            "cpu_count": os.cpu_count() or 1,
            "intra_op_threads": intra_op_threads,
            "process_cpu_percent": cpu_pct,
            "cpu_metric_kind": cpu_kind,
            "process_rss_mb": rss_mb,
            "system_total_ram_mb": sys_total_mb,
            "system_ram_used_percent": sys_load_pct,
            "ram_metric_kind": ram_kind,
            "current_voice": current_voice,
            "loaded_voices": loaded_voices,
            "model_loading_status": model_loading_status,
            "model_last_error": (
                sanitize_public_error(
                    active_cache.last_init_error,
                    "Model initialization failed.",
                )
                if active_cache.last_init_error
                else None
            ),
            "active_workers": svc_stats["active_workers"],
            "queued_requests": svc_stats["queued_requests"],
            "active_inferences": active_limiter.stats["active"],
            "cached_models_loaded": len(loaded_voices),
            "model_cache_hits": active_cache.cache_hits,
            "total_syntheses": total,
            "total_audio_sec": round(total_audio_ms / 1000.0, 2),
            "total_chars_generated": total_chars,
            "avg_synthesis_ms": avg_synth_ms,
            "avg_rtf": avg_rtf if has_measured_speed else 0.18,
            "last_synthesis_ms": last_synth_ms,
            "last_audio_ms": last_audio_ms,
            "last_rtf": last_rtf,
            "generation_speed_realtime_x": realtime_x,
            "generation_speed_chars_per_sec": chars_per_sec,
            "speed_metric_kind": "measured" if has_measured_speed else "estimated",
            "uptime_sec": round(time.monotonic() - server_started_mono, 1),
            "audio_cache": cache_stats,
        }

    @app.get(
        "/api/cache",
        response_model=AudioCacheStatsResponse,
        tags=["Cache"],
        summary="Inspect offline local audio cache statistics",
    )
    async def get_cache_stats() -> AudioCacheStatsResponse:
        return AudioCacheStatsResponse(**active_audio_cache.stats())

    @app.delete(
        "/api/cache",
        response_model=AudioCacheClearResponse,
        tags=["Cache"],
        summary="Clear cached local audio files (all entries or expired only)",
    )
    async def clear_cache(expired_only: bool = False) -> AudioCacheClearResponse:
        cleared = await run_in_threadpool(
            active_audio_cache.clear,
            True,
            expired_only,
        )
        return AudioCacheClearResponse(
            cleared_memory_entries=cleared["cleared_memory_entries"],
            cleared_disk_entries=cleared["cleared_disk_entries"],
            freed_bytes=cleared["freed_bytes"],
            expired_only=expired_only,
        )

    @app.post(
        "/api/tts/prefetch/cancel",
        response_model=PrefetchCancelResponse,
        tags=["Synthesis"],
        summary="Cancel queued unnecessary background prefetch synthesis tasks",
    )
    async def cancel_prefetch_tasks(payload: PrefetchCancelRequest) -> PrefetchCancelResponse:
        min_prio = PRIORITY_NORMAL if payload.priority_min == "normal" else PRIORITY_LOW
        cancelled = service.cancel_tasks(
            document_id=payload.document_id,
            exclude_document_id=payload.exclude_document_id,
            priority_min=min_prio,
        )
        return PrefetchCancelResponse(cancelled_count=cancelled)

    @app.post(
        "/api/language/resolve",
        tags=["Voices"],
        summary="Detect text language and resolve a compatible installed local Piper voice",
    )
    async def resolve_language_endpoint(payload: TTSRequest) -> dict[str, Any]:
        detected = await run_in_threadpool(detect_text_language, payload.text)
        local_voices = await run_in_threadpool(discover_local_voices, resolved_models_dir)
        installed_tuples = [(v.name, v.language_code, v.quality) for v in local_voices]
        compatible = [
            v.name
            for v in local_voices
            if normalize_lang_base(v.language_code) == detected.language_code
        ]
        selected = pick_compatible_voice_id(
            detected.language_code,
            installed_tuples,
            preferred_voice_id=payload.voice,
            default_voice_id=voice_state["default_voice"],
        )
        suggested = SUGGESTED_PIPER_VOICES.get(detected.language_code)
        is_supported = detected.language_code == "unknown" or detected.confidence < 0.45 or selected is not None
        reason = None
        if not is_supported:
            if suggested:
                reason = (
                    f"Detected {detected.language_name} ({detected.language_code}), which has no "
                    f"compatible installed local voice. Install '{suggested}' or use manual voice override."
                )
            else:
                reason = (
                    f"Detected language {detected.language_name} ({detected.language_code}) is "
                    "unsupported by offline Piper models and cloud fallback is disabled."
                )
        return {
            "detected_language": detected.language_code,
            "detected_language_name": detected.language_name,
            "confidence": detected.confidence,
            "is_supported": is_supported,
            "selected_voice": selected,
            "compatible_voices": compatible,
            "suggested_voice": suggested,
            "reason": reason,
            "provider": "piper",
        }

    def _resolve_request_voice_with_language(
        payload: TTSRequest,
    ) -> tuple[Optional[str], str, Any, Optional[JSONResponse]]:
        detected_lang = detect_text_language(payload.text)
        voice_id = _resolve_voice_id(payload.voice)
        local_voices = discover_local_voices(resolved_models_dir)

        if (
            payload.auto_detect_language
            and not payload.manual_voice_override
            and detected_lang.language_code != "unknown"
            and detected_lang.confidence >= 0.55
        ):
            installed_tuples = [(v.name, v.language_code, v.quality) for v in local_voices]
            compatible_id = pick_compatible_voice_id(
                detected_lang.language_code,
                installed_tuples,
                preferred_voice_id=payload.voice,
                default_voice_id=voice_state["default_voice"],
            )
            if compatible_id is None:
                suggested = SUGGESTED_PIPER_VOICES.get(detected_lang.language_code)
                detail = (
                    f"Detected {detected_lang.language_name} ({detected_lang.language_code}), which has no "
                    f"compatible installed local Piper voice. Install '{suggested}' locally or enable manual_voice_override."
                    if suggested
                    else f"Detected language {detected_lang.language_name} ({detected_lang.language_code}) is unsupported by offline local voices."
                )
                return (
                    None,
                    "",
                    detected_lang,
                    JSONResponse(
                        status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                        content=ErrorResponse(
                            error="unsupported_language",
                            detail=detail,
                        ).model_dump(),
                    ),
                )
            voice_id = compatible_id

        voice_version = next(
            (v.model_version for v in local_voices if v.name == voice_id),
            "",
        )
        return voice_id, voice_version, detected_lang, None

    async def _execute_tts_request(
        payload: TTSRequest,
        request: Request,
        dedupe_prefix: str = "",
    ) -> tuple[
        Optional[
            tuple[str, Any, bytes, int, float, bool, str, str, list[dict[str, Any]]]
        ],
        Optional[JSONResponse],
    ]:
        voice_id, voice_version, detected_lang, rejection = await run_in_threadpool(
            _resolve_request_voice_with_language,
            payload,
        )
        if rejection is not None or voice_id is None:
            return None, rejection

        priority_map = {
            "high": PRIORITY_HIGH,
            "normal": PRIORITY_NORMAL,
            "low": PRIORITY_LOW,
        }
        req_priority = priority_map.get(payload.priority, PRIORITY_HIGH)

        # When active interactive playback starts for a document, immediately drop queued
        # background prefetches belonging to older inactive documents so current audio wins.
        if req_priority == PRIORITY_HIGH and payload.document_id:
            service.cancel_tasks(
                exclude_document_id=payload.document_id,
                priority_min=PRIORITY_NORMAL,
            )

        cancel_event = threading.Event() if req_priority >= PRIORITY_NORMAL else None
        prep_cfg = _to_preprocessor_config(payload.preprocessing)
        dedupe_key = (
            f"{dedupe_prefix}{voice_id}|{voice_version}|{round(payload.speed, 4)}|{payload.speaker_id}|"
            f"{payload.sentence_pause_ms}|{payload.paragraph_pause_ms}|"
            f"{prep_cfg.fingerprint()}|{payload.text.strip()}"
        )

        def _finish_result(
            wav_bytes: bytes,
            result: Any,
            elapsed_ms: float,
        ) -> tuple[bytes, int, float, bool, str, str, list[dict[str, Any]]]:
            _record_synth_metric(
                elapsed_ms,
                result.audio_duration_sec,
                result.cache_hit,
                voice_id,
                len(payload.text),
            )
            return (
                wav_bytes,
                result.sample_rate,
                result.audio_duration_sec,
                result.cache_hit,
                result.model_version or voice_version,
                result.alignment_mode,
                list(result.word_timestamps),
            )

        def _try_cached_lookup() -> Optional[
            tuple[bytes, int, float, bool, str, str, list[dict[str, Any]]]
        ]:
            started = time.perf_counter()
            engine = _get_engine(voice_id)
            cached = engine.lookup_cached_bytes(
                text=payload.text,
                speed=payload.speed,
                speaker_id=payload.speaker_id,
                sentence_pause_ms=payload.sentence_pause_ms,
                paragraph_pause_ms=payload.paragraph_pause_ms,
                preprocessing=prep_cfg,
            )
            if cached is None:
                return None
            wav_bytes, result = cached
            elapsed_ms = (time.perf_counter() - started) * 1000.0
            return _finish_result(wav_bytes, result, elapsed_ms)

        fast_hit = await run_in_threadpool(_try_cached_lookup)
        if fast_hit is not None:
            (
                wav_bytes,
                sample_rate,
                duration_sec,
                cache_hit,
                resolved_version,
                alignment_mode,
                word_timestamps,
            ) = fast_hit
        else:
            def _run() -> tuple[bytes, int, float, bool, str, str, list[dict[str, Any]]]:
                started = time.perf_counter()
                engine = _get_engine(voice_id)
                wav_bytes, result = engine.synthesize_to_bytes(
                    text=payload.text,
                    speed=payload.speed,
                    speaker_id=payload.speaker_id,
                    sentence_pause_ms=payload.sentence_pause_ms,
                    paragraph_pause_ms=payload.paragraph_pause_ms,
                    preprocessing=prep_cfg,
                    cancel_event=cancel_event,
                )
                elapsed_ms = (time.perf_counter() - started) * 1000.0
                return _finish_result(wav_bytes, result, elapsed_ms)

            fut = service.submit(
                _run,
                cancel_event=cancel_event,
                priority=req_priority,
                dedupe_key=dedupe_key if cancel_event is None else None,
                document_id=payload.document_id,
            )
            async_fut = asyncio.wrap_future(fut)

            # Cancel background/prefetch tasks promptly if client aborts HTTP request
            while not async_fut.done():
                done, _pending = await asyncio.wait({async_fut}, timeout=0.1)
                if done:
                    break
                if cancel_event is not None and await request.is_disconnected():
                    cancel_event.set()
                    fut.cancel()
                    break

            (
                wav_bytes,
                sample_rate,
                duration_sec,
                cache_hit,
                resolved_version,
                alignment_mode,
                word_timestamps,
            ) = await async_fut

        return (
            (
                voice_id,
                detected_lang,
                wav_bytes,
                sample_rate,
                duration_sec,
                cache_hit,
                resolved_version,
                alignment_mode,
                word_timestamps,
            ),
            None,
        )

    @app.post(
        "/api/tts",
        tags=["Synthesis"],
        summary="Synthesize speech and return WAV audio",
        responses={
            200: {
                "description": "Synthesized 16-bit PCM WAV audio stream",
                "content": {"audio/wav": {}},
            },
            400: {"model": ErrorResponse},
            404: {"model": ErrorResponse},
            413: {"model": ErrorResponse},
            422: {"model": ErrorResponse},
        },
    )
    async def synthesize_speech(payload: TTSRequest, request: Request) -> Response:
        outcome, rejection = await _execute_tts_request(payload, request)
        if rejection is not None or outcome is None:
            return rejection  # type: ignore[return-value]

        (
            voice_id,
            detected_lang,
            wav_bytes,
            sample_rate,
            duration_sec,
            cache_hit,
            resolved_version,
            alignment_mode,
            word_timestamps,
        ) = outcome

        resp_headers = {
            "Content-Disposition": 'inline; filename="speech.wav"',
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "X-Voice-Id": voice_id,
            "X-Model-Version": resolved_version,
            "X-Sample-Rate": str(sample_rate),
            "X-Audio-Duration-Sec": f"{duration_sec:.3f}",
            "X-Cache": "HIT" if cache_hit else "MISS",
            "X-Alignment-Mode": alignment_mode,
            "X-Detected-Language": detected_lang.language_code,
            "X-Voice-Selection-Mode": "manual" if payload.manual_voice_override else ("auto" if payload.auto_detect_language else "direct"),
        }
        if word_timestamps:
            compact_json = serialize_word_timings_compact(word_timestamps)
            encoded_ts = base64.b64encode(compact_json.encode("utf-8")).decode("ascii")
            if len(encoded_ts) <= 6144:
                resp_headers["X-Word-Timestamps"] = encoded_ts
            else:
                resp_headers["X-Alignment-Id"] = _remember_alignment(
                    alignment_mode, word_timestamps
                )

        return Response(
            content=wav_bytes,
            media_type="audio/wav",
            headers=resp_headers,
        )

    @app.get(
        "/api/tts/alignments/{alignment_id}",
        tags=["Synthesis"],
        summary="Fetch full word-level timestamps for a large synthesized response",
    )
    async def get_tts_alignment(alignment_id: str) -> dict[str, Any]:
        if not _ALIGNMENT_ID_RE.match(alignment_id):
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Alignment entry not found or expired.",
            )
        with alignment_store_lock:
            entry = alignment_store.get(alignment_id)
            if entry is not None:
                alignment_store.move_to_end(alignment_id)
        if entry is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Alignment entry not found or expired.",
            )
        mode, timestamps = entry
        return {"alignment_mode": mode, "word_timestamps": timestamps}

    @app.post(
        "/api/tts/aligned",
        response_model=AlignedTTSResponse,
        tags=["Synthesis"],
        summary="Synthesize speech and return base64 WAV alongside verified word timestamps",
    )
    async def synthesize_speech_aligned(
        payload: TTSRequest, request: Request
    ) -> Any:
        outcome, rejection = await _execute_tts_request(payload, request, dedupe_prefix="aligned|")
        if rejection is not None or outcome is None:
            return rejection
        (
            voice_id,
            _detected_lang,
            wav_bytes,
            sample_rate,
            duration_sec,
            cache_hit,
            resolved_version,
            alignment_mode,
            word_timestamps,
        ) = outcome
        return AlignedTTSResponse(
            audio_base64=base64.b64encode(wav_bytes).decode("ascii"),
            sample_rate=sample_rate,
            audio_duration_sec=duration_sec,
            voice_id=voice_id,
            model_version=resolved_version,
            cache_hit=cache_hit,
            alignment_mode=alignment_mode,
            word_timestamps=[WordTimestampItem(**wt) for wt in word_timestamps],
        )

    @app.post(
        "/api/tts/stream",
        tags=["Synthesis"],
        summary="Stream synthesized speech chunks progressively as NDJSON (reduces Time-To-First-Audio)",
        responses={
            200: {
                "description": "Newline-delimited JSON objects containing ordered per-chunk base64 WAV audio",
                "content": {"application/x-ndjson": {}},
            },
            400: {"model": ErrorResponse},
            404: {"model": ErrorResponse},
            413: {"model": ErrorResponse},
            422: {"model": ErrorResponse},
        },
    )
    async def synthesize_speech_stream(payload: TTSRequest, request: Request) -> Response:
        voice_id, voice_version, detected_lang, rejection = await run_in_threadpool(
            _resolve_request_voice_with_language,
            payload,
        )
        if rejection is not None or voice_id is None:
            return rejection  # type: ignore[return-value]

        priority_map = {
            "high": PRIORITY_HIGH,
            "normal": PRIORITY_NORMAL,
            "low": PRIORITY_LOW,
        }
        req_priority = priority_map.get(payload.priority, PRIORITY_HIGH)
        if req_priority == PRIORITY_HIGH and payload.document_id:
            service.cancel_tasks(
                exclude_document_id=payload.document_id,
                priority_min=PRIORITY_NORMAL,
            )

        prep_cfg = _to_preprocessor_config(payload.preprocessing)

        def _format_stream_chunk(chunk_item: dict[str, Any]) -> dict[str, Any]:
            return {
                "chunk_index": int(chunk_item["chunk_index"]),
                "total_chunks": int(chunk_item["total_chunks"]),
                "text": str(chunk_item["text"]),
                "audio_base64": base64.b64encode(chunk_item["wav_bytes"]).decode("ascii"),
                "sample_rate": int(chunk_item["sample_rate"]),
                "audio_duration_sec": round(float(chunk_item["audio_duration_sec"]), 4),
                "voice_id": voice_id,
                "model_version": str(chunk_item.get("model_version") or voice_version),
                "alignment_mode": str(chunk_item.get("alignment_mode") or "sentence-only"),
                "word_timestamps": list(chunk_item.get("word_timestamps") or []),
                "cache_hit": bool(chunk_item.get("cache_hit", False)),
            }

        def _lookup_cached_stream() -> Optional[tuple[dict[str, Any], float]]:
            started = time.perf_counter()
            engine = _get_engine(voice_id)
            hit = engine.lookup_cached_bytes(
                text=payload.text,
                speed=payload.speed,
                speaker_id=payload.speaker_id,
                sentence_pause_ms=payload.sentence_pause_ms,
                paragraph_pause_ms=payload.paragraph_pause_ms,
                preprocessing=prep_cfg,
            )
            if hit is None:
                return None
            wav_bytes, res = hit
            elapsed_ms = (time.perf_counter() - started) * 1000.0
            _record_synth_metric(
                elapsed_ms,
                res.audio_duration_sec,
                True,
                voice_id,
                len(payload.text),
            )
            return (
                _format_stream_chunk(
                    {
                        "chunk_index": 0,
                        "total_chunks": 1,
                        "text": payload.text,
                        "wav_bytes": wav_bytes,
                        "sample_rate": res.sample_rate,
                        "audio_duration_sec": res.audio_duration_sec,
                        "word_timestamps": list(res.word_timestamps),
                        "alignment_mode": res.alignment_mode,
                        "model_version": res.model_version or voice_version,
                        "cache_hit": True,
                    }
                ),
                res.audio_duration_sec,
            )

        cached_stream = await run_in_threadpool(_lookup_cached_stream)
        base_headers = {
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "X-Voice-Id": voice_id,
            "X-Model-Version": voice_version,
            "X-Detected-Language": detected_lang.language_code,
        }
        if cached_stream is not None:
            single_chunk, _dur = cached_stream
            line = (json.dumps(single_chunk, separators=(",", ":")) + "\n").encode("utf-8")
            return Response(
                content=line,
                media_type="application/x-ndjson",
                headers={**base_headers, "X-Cache": "HIT"},
            )

        loop = asyncio.get_running_loop()
        chunk_queue: asyncio.Queue[tuple[str, Any]] = asyncio.Queue()
        cancel_event = threading.Event()

        def _stream_worker() -> None:
            started = time.perf_counter()
            total_audio_sec = 0.0
            any_cache_hit = False
            try:
                engine = _get_engine(voice_id)
                for chunk_item in engine.iter_synthesized_chunks(
                    text=payload.text,
                    speed=payload.speed,
                    speaker_id=payload.speaker_id,
                    sentence_pause_ms=payload.sentence_pause_ms,
                    paragraph_pause_ms=payload.paragraph_pause_ms,
                    preprocessing=prep_cfg,
                    cancel_event=cancel_event,
                ):
                    total_audio_sec += float(chunk_item["audio_duration_sec"])
                    any_cache_hit = any_cache_hit or bool(chunk_item.get("cache_hit", False))
                    formatted = _format_stream_chunk(chunk_item)
                    loop.call_soon_threadsafe(chunk_queue.put_nowait, ("chunk", formatted))

                elapsed_ms = (time.perf_counter() - started) * 1000.0
                _record_synth_metric(
                    elapsed_ms,
                    total_audio_sec,
                    any_cache_hit,
                    voice_id,
                    len(payload.text),
                )
            except TTSCancelledError:
                pass
            except Exception as exc:
                safe_err = sanitize_public_error(str(exc), "Streaming speech synthesis failed.")
                loop.call_soon_threadsafe(chunk_queue.put_nowait, ("error", safe_err))
            finally:
                loop.call_soon_threadsafe(chunk_queue.put_nowait, ("done", None))

        fut = service.submit(
            _stream_worker,
            cancel_event=cancel_event,
            priority=req_priority,
            document_id=payload.document_id,
        )

        async def _ndjson_stream():
            try:
                while True:
                    if await request.is_disconnected():
                        cancel_event.set()
                        fut.cancel()
                        break
                    try:
                        kind, data = await asyncio.wait_for(chunk_queue.get(), timeout=0.25)
                    except asyncio.TimeoutError:
                        continue
                    if kind == "chunk":
                        yield (json.dumps(data, separators=(",", ":")) + "\n").encode("utf-8")
                    elif kind == "error":
                        yield (
                            json.dumps({"error": data}, separators=(",", ":")) + "\n"
                        ).encode("utf-8")
                        break
                    elif kind == "done":
                        break
            finally:
                if not fut.done():
                    cancel_event.set()
                    fut.cancel()

        return StreamingResponse(
            _ndjson_stream(),
            media_type="application/x-ndjson",
            headers={**base_headers, "X-Cache": "MISS"},
        )

    @app.post(
        "/api/tts/batch",
        response_model=BatchTTSResponse,
        tags=["Synthesis"],
        summary="Synthesize multiple ordered sentences and return audio references",
        responses={
            400: {"model": ErrorResponse},
            404: {"model": ErrorResponse},
            413: {"model": ErrorResponse},
            422: {"model": ErrorResponse},
        },
    )
    async def synthesize_batch(payload: BatchTTSRequest) -> BatchTTSResponse:
        voice_id = _resolve_voice_id(payload.voice)
        prep_cfg = _to_preprocessor_config(payload.preprocessing)

        def _pack_batch_item(
            idx: int,
            sentence: str,
            wav_bytes: bytes,
            result: Any,
            elapsed_ms: float,
        ) -> tuple[BatchAudioItem, float]:
            _record_synth_metric(
                elapsed_ms,
                result.audio_duration_sec,
                result.cache_hit,
                voice_id,
                len(sentence),
            )
            clip = active_store.put(
                wav_bytes=wav_bytes,
                voice=voice_id,
                sample_rate=result.sample_rate,
                duration_sec=result.audio_duration_sec,
            )
            return (
                BatchAudioItem(
                    index=idx,
                    text=sentence,
                    clip_id=clip.clip_id,
                    audio_url=f"/api/tts/audio/{clip.clip_id}",
                    sample_rate=result.sample_rate,
                    duration_sec=round(result.audio_duration_sec, 4),
                    size_bytes=len(wav_bytes),
                ),
                float(result.audio_duration_sec),
            )

        def _try_cached_batch() -> Optional[tuple[list[BatchAudioItem], float]]:
            engine = _get_engine(voice_id)
            cached_pairs: list[tuple[bytes, Any, float]] = []
            for sentence in payload.sentences:
                t0 = time.perf_counter()
                hit = engine.lookup_cached_bytes(
                    text=sentence,
                    speed=payload.speed,
                    speaker_id=payload.speaker_id,
                    preprocessing=prep_cfg,
                )
                if hit is None:
                    return None
                cached_pairs.append((hit[0], hit[1], (time.perf_counter() - t0) * 1000.0))

            items: list[BatchAudioItem] = []
            total_duration = 0.0
            for idx, (sentence, (wav_bytes, result, elapsed_ms)) in enumerate(
                zip(payload.sentences, cached_pairs)
            ):
                item, dur = _pack_batch_item(idx, sentence, wav_bytes, result, elapsed_ms)
                total_duration += dur
                items.append(item)
            return items, total_duration

        cached_outcome = await run_in_threadpool(_try_cached_batch)
        if cached_outcome is not None:
            items, total_duration = cached_outcome
        else:
            def _run_batch() -> tuple[list[BatchAudioItem], float]:
                engine = _get_engine(voice_id)
                items: list[BatchAudioItem] = []
                total_duration = 0.0

                for idx, sentence in enumerate(payload.sentences):
                    t0 = time.perf_counter()
                    wav_bytes, result = engine.synthesize_to_bytes(
                        text=sentence,
                        speed=payload.speed,
                        speaker_id=payload.speaker_id,
                        preprocessing=prep_cfg,
                    )
                    elapsed_ms = (time.perf_counter() - t0) * 1000.0
                    item, dur = _pack_batch_item(idx, sentence, wav_bytes, result, elapsed_ms)
                    total_duration += dur
                    items.append(item)

                return items, total_duration

            items, total_duration = await asyncio.wrap_future(
                service.submit(_run_batch, priority=PRIORITY_NORMAL)
            )

        return BatchTTSResponse(
            voice=voice_id,
            speed=payload.speed,
            total_sentences=len(items),
            total_duration_sec=round(total_duration, 4),
            items=items,
        )

    @app.get(
        "/api/tts/audio/{clip_id}",
        tags=["Synthesis"],
        summary="Stream or download a generated batch/job WAV audio clip by reference ID",
        responses={
            200: {
                "description": "Cached 16-bit PCM WAV clip",
                "content": {"audio/wav": {}},
            },
            404: {"model": ErrorResponse},
        },
    )
    async def get_batch_audio(clip_id: str, download: bool = False) -> Response:
        clip = active_store.get(clip_id)
        if clip is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Audio clip was not found or has expired.",
            )
        disposition = "attachment" if download else "inline"
        headers = {
            "Content-Disposition": f'{disposition}; filename="{clip.clip_id}.wav"',
            "Cache-Control": "private, max-age=300",
            "X-Content-Type-Options": "nosniff",
            "X-Voice-Id": clip.voice,
            "X-Sample-Rate": str(clip.sample_rate),
            "X-Audio-Duration-Sec": f"{clip.duration_sec:.3f}",
        }
        if clip.wav_path is not None:
            return FileResponse(
                path=str(clip.wav_path),
                media_type="audio/wav",
                headers=headers,
            )
        return Response(
            content=clip.wav_bytes or b"",
            media_type="audio/wav",
            headers=headers,
        )

    def _to_job_response(record: TTSJobRecord) -> JobStatusResponse:
        return JobStatusResponse(
            job_id=record.job_id,
            voice=record.voice,
            speed=record.speed,
            status=record.status,
            completed_chunks=record.completed_chunks,
            total_chunks=record.total_chunks,
            progress_pct=record.progress_pct,
            duration_sec=record.duration_sec,
            audio_url=record.audio_url,
            error=_sanitize_error_detail(record.error, "Job failed.") if record.error else None,
        )

    @app.post(
        "/api/tts/jobs",
        response_model=JobStatusResponse,
        status_code=status.HTTP_202_ACCEPTED,
        tags=["Background Jobs"],
        summary="Submit text or long document synthesis as a non-blocking background job",
        responses={
            404: {"model": ErrorResponse},
            413: {"model": ErrorResponse},
            422: {"model": ErrorResponse},
            429: {"model": ErrorResponse},
        },
    )
    async def submit_tts_job(payload: LongJobTTSRequest) -> JobStatusResponse:
        voice_id = _resolve_voice_id(payload.voice)
        engine = await run_in_threadpool(_get_engine, voice_id)

        def _worker(on_progress, cancel_event):
            prep_cfg = _to_preprocessor_config(payload.preprocessing)
            if len(payload.text) > 10_000 and active_store.spill_dir is not None:
                active_store.spill_dir.mkdir(parents=True, exist_ok=True)
                import uuid as _uuid

                stream_path = active_store.spill_dir / f".job-{_uuid.uuid4().hex}.tmp.wav"
                try:
                    result = engine.synthesize_to_wav(
                        text=payload.text,
                        output_path=stream_path,
                        speed=payload.speed,
                        speaker_id=payload.speaker_id,
                        sentence_pause_ms=payload.sentence_pause_ms,
                        paragraph_pause_ms=payload.paragraph_pause_ms,
                        preprocessing=prep_cfg,
                        on_progress=on_progress,
                        cancel_event=cancel_event,
                    )
                    return None, result.sample_rate, result.audio_duration_sec, stream_path
                except Exception:
                    stream_path.unlink(missing_ok=True)
                    raise

            wav_bytes, result = engine.synthesize_to_bytes(
                text=payload.text,
                speed=payload.speed,
                speaker_id=payload.speaker_id,
                sentence_pause_ms=payload.sentence_pause_ms,
                paragraph_pause_ms=payload.paragraph_pause_ms,
                preprocessing=prep_cfg,
                on_progress=on_progress,
                cancel_event=cancel_event,
            )
            return wav_bytes, result.sample_rate, result.audio_duration_sec, None

        record = job_manager.submit(voice=voice_id, speed=payload.speed, synthesize_fn=_worker)
        return _to_job_response(record)

    @app.get(
        "/api/tts/jobs",
        tags=["Background Jobs"],
        summary="List recent and active background TTS generation jobs",
    )
    async def list_tts_jobs(
        limit: int = Query(default=25, ge=1, le=200),
        offset: int = Query(default=0, ge=0, le=10_000),
    ) -> dict[str, Any]:
        records = job_manager.list_jobs(limit=limit, offset=offset)
        items = [_to_job_response(rec).model_dump() for rec in records]
        return {"count": len(items), "jobs": items}

    @app.get(
        "/api/tts/jobs/{job_id}",
        response_model=JobStatusResponse,
        tags=["Background Jobs"],
        summary="Check progress and status of a background TTS job",
        responses={404: {"model": ErrorResponse}},
    )
    async def get_tts_job(job_id: str) -> JobStatusResponse:
        record = job_manager.get(job_id) if _HEX_ID_RE.match(job_id) else None
        if record is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Background job was not found.",
            )
        return _to_job_response(record)

    @app.delete(
        "/api/tts/jobs/{job_id}",
        response_model=JobStatusResponse,
        tags=["Background Jobs"],
        summary="Cancel a queued or running background TTS job",
        responses={404: {"model": ErrorResponse}},
    )
    async def cancel_tts_job(job_id: str) -> JobStatusResponse:
        record = job_manager.cancel(job_id) if _HEX_ID_RE.match(job_id) else None
        if record is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Background job was not found.",
            )
        return _to_job_response(record)

    @app.get(
        "/api/training/hardware",
        response_model=TrainingHardwareResponse,
        tags=["Custom Voice Training"],
        summary="Assess host CPU/GPU hardware compatibility before fine-tuning",
    )
    async def get_training_hardware() -> TrainingHardwareResponse:
        probe_fn = training_hardware_probe or assess_training_hardware
        report = await run_in_threadpool(probe_fn)
        return TrainingHardwareResponse(
            **report.__dict__,
            approved_dataset_licenses=sorted(APPROVED_DATASET_LICENSES),
            approved_base_model_licenses=sorted(APPROVED_BASE_MODEL_LICENSES),
        )

    @app.get(
        "/api/training/projects",
        tags=["Custom Voice Training"],
        summary="List custom voice dataset preparation projects",
    )
    async def list_training_projects() -> dict[str, Any]:
        projects = await run_in_threadpool(active_training_manager.list_projects)
        return {"projects": projects}

    @app.post(
        "/api/training/projects",
        status_code=status.HTTP_201_CREATED,
        tags=["Custom Voice Training"],
        summary="Create an isolated custom voice dataset project",
    )
    async def create_training_project(payload: TrainingProjectCreateRequest) -> dict[str, Any]:
        return await run_in_threadpool(
            active_training_manager.create_project,
            payload.project_id,
            payload.speaker_name,
            payload.base_voice_id,
            payload.language_code,
        )

    @app.get(
        "/api/training/projects/{project_id}",
        tags=["Custom Voice Training"],
        summary="Get custom voice dataset project summary and validation diagnostics",
    )
    async def get_training_project(project_id: str) -> dict[str, Any]:
        return await run_in_threadpool(active_training_manager.get_project_summary, project_id)

    @app.put(
        "/api/training/projects/{project_id}/consent",
        tags=["Custom Voice Training"],
        summary="Record explicit speaker consent and verify dataset/model licensing",
    )
    async def set_training_consent(
        project_id: str, payload: TrainingConsentRequest
    ) -> dict[str, Any]:
        return await run_in_threadpool(
            active_training_manager.set_consent_and_license,
            project_id,
            payload.speaker_name,
            payload.speaker_consent_confirmed,
            payload.consent_statement,
            payload.dataset_license,
            payload.base_model_license,
            payload.license_verified_confirmed,
        )

    @app.post(
        "/api/training/projects/{project_id}/import",
        tags=["Custom Voice Training"],
        summary="Import WAV recordings and transcripts and validate audio quality",
    )
    async def import_training_recordings(
        project_id: str, payload: TrainingImportRequest
    ) -> dict[str, Any]:
        items = [r.model_dump() for r in payload.recordings]
        return await run_in_threadpool(
            active_training_manager.import_recordings,
            project_id,
            items,
            payload.metadata_csv_text,
        )

    @app.post(
        "/api/training/projects/{project_id}/validate",
        tags=["Custom Voice Training"],
        summary="Validate audio quality and detect missing/mismatched transcripts",
    )
    async def validate_training_project(project_id: str) -> dict[str, Any]:
        return await run_in_threadpool(active_training_manager.validate_dataset, project_id)

    @app.post(
        "/api/training/projects/{project_id}/split",
        tags=["Custom Voice Training"],
        summary="Split validated recordings into training and validation manifests",
    )
    async def split_training_project(
        project_id: str, payload: TrainingSplitRequest
    ) -> dict[str, Any]:
        return await run_in_threadpool(
            active_training_manager.split_dataset,
            project_id,
            payload.train_ratio,
            payload.seed,
        )

    @app.get(
        "/api/training/projects/{project_id}/bundle",
        tags=["Custom Voice Training"],
        summary="Export validated dataset bundle and GPU training scripts as a zip archive",
    )
    async def export_training_bundle_endpoint(project_id: str) -> Response:
        zip_bytes = await run_in_threadpool(
            active_training_manager.export_training_bundle, project_id
        )
        safe_pid = re.sub(r"[^A-Za-z0-9_.-]", "_", project_id)
        return Response(
            content=zip_bytes,
            media_type="application/zip",
            headers={
                "Content-Disposition": f'attachment; filename="{safe_pid}-piper-bundle.zip"',
                "X-Content-Type-Options": "nosniff",
            },
        )

    @app.post(
        "/api/training/projects/{project_id}/start",
        response_model=TrainingJobResponse,
        status_code=status.HTTP_202_ACCEPTED,
        tags=["Custom Voice Training"],
        summary="Start fine-tuning ONLY after consent, licensing, split, and hardware checks pass",
        responses={400: {"model": ErrorResponse}, 422: {"model": ErrorResponse}},
    )
    async def start_training_job_endpoint(
        project_id: str, payload: TrainingStartRequest
    ) -> Any:
        try:
            job = await run_in_threadpool(
                active_training_manager.start_finetuning,
                project_id,
                payload.output_voice_id,
                payload.epochs,
                payload.batch_size,
            )
            return TrainingJobResponse(**job.__dict__)
        except TTSConfigurationError as exc:
            return JSONResponse(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                content=ErrorResponse(
                    error="hardware_unsupported",
                    detail=_sanitize_error_detail(
                        str(exc),
                        "Local hardware does not support Piper neural fine-tuning. Export the dataset bundle to a separate NVIDIA GPU machine.",
                    ),
                ).model_dump(),
            )

    @app.get(
        "/api/training/jobs/{job_id}",
        response_model=TrainingJobResponse,
        tags=["Custom Voice Training"],
        summary="Inspect epoch/step/loss progress for a running fine-tuning job",
    )
    async def get_training_job_endpoint(job_id: str) -> TrainingJobResponse:
        job = active_training_manager.get_training_job(job_id)
        if job is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Training job was not found.",
            )
        return TrainingJobResponse(**job.__dict__)

    @app.get(
        "/api/training/staged",
        tags=["Custom Voice Training"],
        summary="List trained candidate models saved locally for testing before activation",
    )
    async def list_staged_trained_models() -> dict[str, Any]:
        models = await run_in_threadpool(active_training_manager.list_staged_models)
        return {"staged_voices": models}

    @app.post(
        "/api/training/import-trained-model",
        tags=["Custom Voice Training"],
        summary="Import a trained .onnx + .onnx.json model into staged local storage for testing",
    )
    async def import_staged_trained_model(
        payload: StagedTrainedModelImportRequest,
    ) -> dict[str, Any]:
        try:
            onnx_bytes = base64.b64decode(payload.onnx_base64, validate=True)
        except Exception as exc:
            raise TTSInputError("Invalid base64 ONNX model payload.") from exc
        cfg_bytes = payload.config_json.encode("utf-8")
        return await run_in_threadpool(
            active_training_manager.save_staged_trained_model,
            payload.voice_id,
            onnx_bytes,
            cfg_bytes,
        )

    @app.post(
        "/api/training/staged/{voice_id}/preview",
        tags=["Custom Voice Training"],
        summary="Synthesize test WAV audio from a staged trained model BEFORE activating it",
    )
    async def preview_staged_trained_voice(
        voice_id: str, payload: StagedVoicePreviewRequest
    ) -> Response:
        wav_bytes, sr, dur = await run_in_threadpool(
            active_training_manager.preview_staged_voice,
            voice_id,
            payload.text,
            payload.speed,
        )
        return Response(
            content=wav_bytes,
            media_type="audio/wav",
            headers={
                "Content-Disposition": 'inline; filename="staged-preview.wav"',
                "Cache-Control": "no-store",
                "X-Sample-Rate": str(sr),
                "X-Audio-Duration-Sec": f"{dur:.3f}",
            },
        )

    @app.post(
        "/api/training/staged/{voice_id}/activate",
        tags=["Custom Voice Training"],
        summary="Validate and activate a tested staged trained voice into local voices",
    )
    async def activate_staged_trained_voice(voice_id: str) -> dict[str, Any]:
        return await run_in_threadpool(
            active_training_manager.activate_staged_voice, voice_id
        )

    return app


app = create_app()
