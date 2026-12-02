"""Pydantic v2 request and response models for the local Piper TTS REST API."""

from __future__ import annotations

import json
import math
import re
from typing import Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, field_validator

MAX_SINGLE_TEXT_CHARS = 10_000
MAX_JOB_TEXT_CHARS = 100_000
MAX_BATCH_SENTENCES = 50
MAX_BATCH_SENTENCE_CHARS = 1_000
MAX_BATCH_TOTAL_CHARS = 25_000

_VOICE_ID_PATTERN = re.compile(r"^[A-Za-z0-9_.-]{1,80}$")
_LANGUAGE_CODE_PATTERN = re.compile(r"^[A-Za-z]{2,3}(?:[_-][A-Za-z0-9]{2,8}){0,2}$")


def _validate_voice_identifier(value: Optional[str]) -> Optional[str]:
    if value is None:
        return None
    cleaned = value.strip()
    if not cleaned:
        return None
    if ".." in cleaned or "/" in cleaned or "\\" in cleaned or not _VOICE_ID_PATTERN.match(cleaned):
        raise ValueError(
            "Voice identifier must contain only letters, digits, '.', '_', or '-' (no paths or '..')."
        )
    return cleaned


def _validate_finite_speed(value: float) -> float:
    if not math.isfinite(value):
        raise ValueError("Speech speed must be a finite number.")
    return value


class PreprocessingConfigSchema(BaseModel):
    """Optional per-request preprocessing toggles controlling context-aware normalization."""

    model_config = ConfigDict(extra="forbid")

    enabled: bool = True
    urls_and_emails: bool = True
    tables: bool = True
    programming_code: bool = True
    headings_and_subheadings: bool = True
    bullet_points: bool = True
    dates_and_times: bool = True
    math_expressions: bool = True
    numbers_and_currency: bool = True
    technical_terminology: bool = True
    abbreviations: bool = True
    url_mode: Literal["summary", "full"] = "summary"
    code_mode: Literal["natural", "literal"] = "natural"
    table_mode: Literal["structured", "compact"] = "structured"


class TTSRequest(BaseModel):
    """Single-request text-to-speech payload returning WAV audio."""

    model_config = ConfigDict(
        extra="forbid",
        json_schema_extra={
            "example": {
                "text": "Hello! Welcome to my own offline text-to-speech engine.",
                "voice": "en_US-lessac-medium",
                "speed": 1.0,
            }
        },
    )

    text: str = Field(
        ...,
        min_length=1,
        max_length=MAX_SINGLE_TEXT_CHARS,
        description="Plain text or multi-paragraph text to synthesize locally.",
    )
    voice: Optional[str] = Field(
        default=None,
        max_length=80,
        description="Optional local voice identifier (e.g. 'en_US-lessac-medium').",
    )
    speed: float = Field(
        default=1.0,
        ge=0.25,
        le=3.0,
        description="Speaking rate multiplier between 0.25 and 3.0.",
    )
    speaker_id: Optional[int] = Field(
        default=None,
        ge=0,
        le=10_000,
        description="Optional speaker index for multi-speaker voice models.",
    )
    sentence_pause_ms: int = Field(
        default=120,
        ge=0,
        le=2_000,
        description="Silence gap inserted between sentences in milliseconds.",
    )
    paragraph_pause_ms: int = Field(
        default=380,
        ge=0,
        le=5_000,
        description="Silence gap inserted between paragraphs in milliseconds.",
    )
    preprocessing: Optional[PreprocessingConfigSchema] = Field(
        default=None,
        description="Optional modular preprocessing toggles for speech normalization.",
    )
    priority: Literal["high", "normal", "low"] = Field(
        default="high",
        description="Scheduling priority ('high' = active playback, 'normal' = lookahead prefetch, 'low' = background).",
    )
    document_id: Optional[str] = Field(
        default=None,
        max_length=120,
        description="Optional active document identifier used to prioritize current document & cancel stale prefetches.",
    )
    auto_detect_language: bool = Field(
        default=False,
        description="When true, automatically detects text language and selects a compatible local voice unless manual_voice_override is set.",
    )
    manual_voice_override: bool = Field(
        default=False,
        description="When true, uses the explicitly requested local voice even if its language differs from detected text.",
    )

    @field_validator("text")
    @classmethod
    def check_non_blank_text(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("Text input cannot be empty or whitespace-only.")
        return value

    @field_validator("voice")
    @classmethod
    def check_voice(cls, value: Optional[str]) -> Optional[str]:
        return _validate_voice_identifier(value)

    @field_validator("document_id")
    @classmethod
    def check_document_id(cls, value: Optional[str]) -> Optional[str]:
        return _validate_voice_identifier(value)

    @field_validator("speed")
    @classmethod
    def check_speed(cls, value: float) -> float:
        return _validate_finite_speed(value)


class BatchTTSRequest(BaseModel):
    """Ordered multi-sentence synthesis payload."""

    model_config = ConfigDict(
        extra="forbid",
        json_schema_extra={
            "example": {
                "sentences": [
                    "First sentence generated locally.",
                    "Second sentence stays in exact order.",
                ],
                "voice": "en_US-lessac-medium",
                "speed": 1.0,
            }
        },
    )

    sentences: list[str] = Field(
        ...,
        min_length=1,
        max_length=MAX_BATCH_SENTENCES,
        description="Ordered list of sentences to synthesize individually.",
    )
    voice: Optional[str] = Field(
        default=None,
        max_length=80,
        description="Optional local voice identifier.",
    )
    speed: float = Field(
        default=1.0,
        ge=0.25,
        le=3.0,
        description="Speaking rate multiplier between 0.25 and 3.0.",
    )
    speaker_id: Optional[int] = Field(
        default=None,
        ge=0,
        le=10_000,
        description="Optional speaker index for multi-speaker models.",
    )
    preprocessing: Optional[PreprocessingConfigSchema] = Field(
        default=None,
        description="Optional modular preprocessing toggles for speech normalization.",
    )

    @field_validator("sentences")
    @classmethod
    def check_sentences(cls, items: list[str]) -> list[str]:
        total_chars = 0
        validated: list[str] = []
        for idx, item in enumerate(items):
            stripped = item.strip()
            if not stripped:
                raise ValueError(f"Sentence at index {idx} cannot be empty or whitespace-only.")
            if len(stripped) > MAX_BATCH_SENTENCE_CHARS:
                raise ValueError(
                    f"Sentence at index {idx} exceeds maximum length of {MAX_BATCH_SENTENCE_CHARS} characters."
                )
            total_chars += len(stripped)
            validated.append(stripped)
        if total_chars > MAX_BATCH_TOTAL_CHARS:
            raise ValueError(
                f"Combined batch character length ({total_chars}) exceeds limit of {MAX_BATCH_TOTAL_CHARS}."
            )
        return validated

    @field_validator("voice")
    @classmethod
    def check_voice(cls, value: Optional[str]) -> Optional[str]:
        return _validate_voice_identifier(value)

    @field_validator("speed")
    @classmethod
    def check_speed(cls, value: float) -> float:
        return _validate_finite_speed(value)


class LongJobTTSRequest(BaseModel):
    """Long-document background job synthesis payload (supports 10,000+ words cleanly)."""

    model_config = ConfigDict(extra="forbid")

    text: str = Field(
        ...,
        min_length=1,
        max_length=MAX_JOB_TEXT_CHARS,
        description="Plain text or multi-paragraph long document text for background WAV synthesis.",
    )
    voice: Optional[str] = Field(
        default=None,
        max_length=80,
        description="Optional local voice identifier (e.g. 'en_US-lessac-medium').",
    )
    speed: float = Field(
        default=1.0,
        ge=0.25,
        le=3.0,
        description="Speaking rate multiplier between 0.25 and 3.0.",
    )
    speaker_id: Optional[int] = Field(
        default=None,
        ge=0,
        le=10_000,
        description="Optional speaker index for multi-speaker voice models.",
    )
    sentence_pause_ms: int = Field(
        default=120,
        ge=0,
        le=2_000,
        description="Silence gap inserted between sentences in milliseconds.",
    )
    paragraph_pause_ms: int = Field(
        default=380,
        ge=0,
        le=5_000,
        description="Silence gap inserted between paragraphs in milliseconds.",
    )
    preprocessing: Optional[PreprocessingConfigSchema] = Field(
        default=None,
        description="Optional modular preprocessing toggles for speech normalization.",
    )
    priority: Literal["high", "normal", "low"] = Field(
        default="high",
        description="Scheduling priority ('high' = active playback, 'normal' = lookahead prefetch, 'low' = background).",
    )
    document_id: Optional[str] = Field(
        default=None,
        max_length=120,
        description="Optional active document identifier used to prioritize current document & cancel stale prefetches.",
    )
    auto_detect_language: bool = Field(
        default=False,
        description="When true, automatically detects text language and selects a compatible local voice unless manual_voice_override is set.",
    )
    manual_voice_override: bool = Field(
        default=False,
        description="When true, uses the explicitly requested local voice even if its language differs from detected text.",
    )

    @field_validator("text")
    @classmethod
    def check_non_blank_text(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("Text input cannot be empty or whitespace-only.")
        return value

    @field_validator("voice")
    @classmethod
    def check_voice(cls, value: Optional[str]) -> Optional[str]:
        return _validate_voice_identifier(value)

    @field_validator("document_id")
    @classmethod
    def check_document_id(cls, value: Optional[str]) -> Optional[str]:
        return _validate_voice_identifier(value)

    @field_validator("speed")
    @classmethod
    def check_speed(cls, value: float) -> float:
        return _validate_finite_speed(value)


class VoiceInfoResponse(BaseModel):
    """Public metadata for a local Piper voice model (no filesystem paths exposed)."""

    id: str
    sample_rate: int
    language: str
    quality: str
    num_speakers: int
    model_version: str = ""
    language_name: str = ""
    accent: str = ""
    country: str = ""
    size_bytes: int = 0
    size_mb: float = 0.0
    phoneme_type: str = "espeak"
    compatible: bool = True
    compatibility_summary: str = "Compatible · Local CPU (ONNX Runtime)"
    compatibility_warnings: list[str] = []
    is_default: bool = False


class UnavailableModelResponse(BaseModel):
    """Sanitized status for a missing, incomplete, or invalid local voice model."""

    id: str
    reason: str
    missing_files: list[str]


class VoicesListResponse(BaseModel):
    """Available local offline voices."""

    default_voice: str
    primary_provider: Literal["piper"] = "piper"
    count: int
    voices: list[VoiceInfoResponse]
    unavailable: list[UnavailableModelResponse] = []


class HealthResponse(BaseModel):
    """Public service and model readiness report."""

    status: Literal["ok", "degraded"]
    offline: bool
    provider: str
    default_voice: str
    model_ready: bool
    voices_available: int
    cached_models_loaded: int
    audio_cache_hits: int = 0
    active_inferences: int = 0
    queued_requests: int = 0
    active_workers: int = 0
    failed_model_loads: int = 0
    disk_audio_cache_enabled: bool = True
    external_network_allowed: bool = False
    auth_required: bool = False
    rate_limit_rpm: int = 120
    unavailable_models: list[UnavailableModelResponse] = []


class BatchAudioItem(BaseModel):
    """Metadata and HTTP retrieval reference for one synthesized sentence."""

    index: int
    text: str
    clip_id: str
    audio_url: str
    mime_type: Literal["audio/wav"] = "audio/wav"
    sample_rate: int
    duration_sec: float
    size_bytes: int


class BatchTTSResponse(BaseModel):
    """Ordered response containing audio references and metadata per sentence."""

    voice: str
    speed: float
    total_sentences: int
    total_duration_sec: float
    items: list[BatchAudioItem]


class JobStatusResponse(BaseModel):
    """Status and progress metadata for background TTS synthesis."""

    job_id: str
    voice: str
    speed: float
    status: Literal["queued", "running", "completed", "failed", "cancelled"]
    completed_chunks: int
    total_chunks: int
    progress_pct: float
    duration_sec: Optional[float] = None
    audio_url: Optional[str] = None
    error: Optional[str] = None


class ErrorResponse(BaseModel):
    """Sanitized public error payload."""

    error: str
    detail: str


class AudioCacheStatsResponse(BaseModel):
    """Sanitized status & capacity metrics for the offline synthesis audio cache."""

    enabled: bool
    disk_cache_enabled: bool
    memory_entries: int
    memory_bytes: int
    max_memory_items: int
    max_memory_bytes: int
    disk_entries: int
    disk_bytes: int
    max_disk_items: int
    max_disk_bytes: int
    hits: int
    misses: int
    corruptions_detected: int
    expirations: int
    settings_mismatches: int
    ttl_seconds: float
    disk_ttl_seconds: float


class AudioCacheClearResponse(BaseModel):
    """Result summary after clearing or purging cached local audio clips."""

    cleared_memory_entries: int
    cleared_disk_entries: int
    freed_bytes: int
    expired_only: bool = False


class PrefetchCancelRequest(BaseModel):
    """Cancel unnecessary queued background prefetch tasks by document/priority."""

    model_config = ConfigDict(extra="forbid")

    document_id: Optional[str] = Field(default=None, max_length=120)
    exclude_document_id: Optional[str] = Field(default=None, max_length=120)
    priority_min: Literal["normal", "low"] = "normal"


class PrefetchCancelResponse(BaseModel):
    """Count of unstarted queued prefetch tasks cancelled."""

    cancelled_count: int


class VoiceInstallRequest(BaseModel):
    """Request to download and install a local Piper voice model."""

    model_config = ConfigDict(extra="forbid")

    voice_id: str = Field(..., min_length=3, max_length=80)
    force_redownload: bool = False

    @field_validator("voice_id")
    @classmethod
    def check_voice_id(cls, value: str) -> str:
        cleaned = _validate_voice_identifier(value)
        if not cleaned:
            raise ValueError("Voice identifier cannot be empty.")
        return cleaned


class VoiceDefaultRequest(BaseModel):
    """Persist default local voice preference."""

    model_config = ConfigDict(extra="forbid")

    voice_id: str = Field(..., min_length=1, max_length=80)

    @field_validator("voice_id")
    @classmethod
    def check_voice_id(cls, value: str) -> str:
        cleaned = _validate_voice_identifier(value)
        if not cleaned:
            raise ValueError("Voice identifier cannot be empty.")
        return cleaned


class VoiceDefaultResponse(BaseModel):
    """Updated default voice confirmation."""

    default_voice: str
    primary_provider: Literal["piper"] = "piper"


class VoiceValidationResponse(BaseModel):
    """Deep ONNX Runtime + JSON config validation and compatibility report."""

    id: str
    valid: bool
    compatible: bool
    onnx_exists: bool
    config_exists: bool
    size_bytes: int
    sample_rate: int
    language_code: str
    language_name: str
    accent: str
    quality: str
    phoneme_type: str
    piper_version: str
    model_version: str
    summary: str
    warnings: list[str]
    errors: list[str]


class VoiceRemoveResponse(BaseModel):
    """Result after deleting an unused local voice model."""

    removed: str
    freed_bytes: int


class VoiceCatalogItemResponse(BaseModel):
    """Curated or remote Piper voice entry annotated with install status."""

    id: str
    name: str
    language_code: str
    language_name: str
    accent: str
    quality: str
    sample_rate: int
    num_speakers: int
    estimated_size_mb: float
    description: str
    installed: bool
    is_default: bool
    size_bytes: int
    compatible: bool


class VoiceCatalogResponse(BaseModel):
    """Downloadable voice catalog response."""

    default_voice: str
    remote_loaded: bool
    remote_error: Optional[str] = None
    voices: list[VoiceCatalogItemResponse]


class TrainingHardwareResponse(BaseModel):
    """Hardware compatibility probe result for local fine-tuning."""

    can_train_locally: bool
    can_prepare_dataset: bool
    can_export_bundle: bool
    hardware_tier: Literal["gpu_ready", "unsupported_cpu_only", "insufficient_vram"]
    os_name: str
    cpu_count: int
    total_ram_gb: float
    available_ram_gb: float
    cuda_available: bool
    gpu_name: str
    vram_gb: float
    torch_installed: bool
    piper_train_installed: bool
    blocking_reasons: list[str]
    recommended_machine: str
    summary: str
    approved_dataset_licenses: list[str] = []
    approved_base_model_licenses: list[str] = []


class TrainingProjectCreateRequest(BaseModel):
    """Initialize an isolated local custom-voice dataset project."""

    model_config = ConfigDict(extra="forbid")

    project_id: str = Field(..., min_length=2, max_length=64)
    speaker_name: str = Field(..., min_length=1, max_length=120)
    base_voice_id: str = Field(default="en_US-lessac-medium", min_length=3, max_length=80)
    language_code: str = Field(default="en_US", min_length=2, max_length=32)

    @field_validator("language_code")
    @classmethod
    def check_language_code(cls, value: str) -> str:
        cleaned = value.strip()
        if not _LANGUAGE_CODE_PATTERN.match(cleaned):
            raise ValueError("Invalid language code format (expected e.g. 'en_US' or 'en').")
        return cleaned


class TrainingConsentRequest(BaseModel):
    """Explicit speaker consent attestation and license compliance verification."""

    model_config = ConfigDict(extra="forbid")

    speaker_name: str = Field(..., min_length=1, max_length=120)
    speaker_consent_confirmed: bool
    consent_statement: str = Field(..., min_length=1, max_length=1000)
    dataset_license: str = Field(..., min_length=2, max_length=64)
    base_model_license: str = Field(..., min_length=2, max_length=64)
    license_verified_confirmed: bool


class TrainingRecordingInput(BaseModel):
    """Single WAV recording + transcript item for dataset import."""

    model_config = ConfigDict(extra="forbid")

    clip_id: Optional[str] = Field(default=None, max_length=80)
    filename: Optional[str] = Field(default=None, max_length=120)
    wav_base64: str = Field(..., min_length=16, max_length=24_000_000)
    transcript: Optional[str] = Field(default=None, max_length=2000)


class TrainingImportRequest(BaseModel):
    """Import WAV clips and optional LJSpeech metadata.csv into a dataset project."""

    model_config = ConfigDict(extra="forbid")

    recordings: list[TrainingRecordingInput] = Field(default_factory=list, max_length=100)
    metadata_csv_text: Optional[str] = Field(default=None, max_length=500_000)


class TrainingSplitRequest(BaseModel):
    """Train/validation dataset split parameters."""

    model_config = ConfigDict(extra="forbid")

    train_ratio: float = Field(default=0.85, gt=0.5, lt=0.99)
    seed: int = Field(default=42, ge=0, le=1_000_000)

    @field_validator("train_ratio")
    @classmethod
    def check_finite_ratio(cls, value: float) -> float:
        if not math.isfinite(value):
            raise ValueError("Train ratio must be a finite number.")
        return value


class TrainingStartRequest(BaseModel):
    """Fine-tuning job launch request (enforces hardware compatibility check)."""

    model_config = ConfigDict(extra="forbid")

    output_voice_id: str = Field(..., min_length=3, max_length=80)
    epochs: int = Field(default=25, ge=1, le=500)
    batch_size: int = Field(default=8, ge=1, le=64)


class TrainingJobResponse(BaseModel):
    """Progress & state of a fine-tuning run."""

    job_id: str
    project_id: str
    status: Literal["queued", "running", "completed", "failed", "blocked"]
    progress_pct: float
    current_epoch: int
    total_epochs: int
    step: int
    loss: Optional[float] = None
    output_voice_id: Optional[str] = None
    error: Optional[str] = None
    hardware_blocked: bool = False


class StagedTrainedModelImportRequest(BaseModel):
    """Import a trained .onnx + .onnx.json model built on an external GPU machine for pre-activation testing."""

    model_config = ConfigDict(extra="forbid")

    voice_id: str = Field(..., min_length=3, max_length=80)
    onnx_base64: str = Field(..., min_length=16)
    config_json: str = Field(..., min_length=16, max_length=2_000_000)

    @field_validator("config_json")
    @classmethod
    def check_config_json_object(cls, value: str) -> str:
        try:
            parsed = json.loads(value)
        except Exception as exc:
            raise ValueError("config_json must be valid JSON.") from exc
        if not isinstance(parsed, dict):
            raise ValueError("config_json must represent a JSON object.")
        return value


class WordTimestampItem(BaseModel):
    """Verified word-level audio alignment span relative to input text."""

    word: str
    char_start: int
    char_end: int
    start_ms: float
    end_ms: float


class AlignedTTSResponse(BaseModel):
    """Atomic WAV audio + verified word-level alignment timestamps."""

    audio_base64: str
    sample_rate: int
    audio_duration_sec: float
    voice_id: str
    model_version: str
    cache_hit: bool
    alignment_mode: str
    word_timestamps: list[WordTimestampItem] = Field(default_factory=list)


class StagedVoicePreviewRequest(BaseModel):
    """Synthesize test speech using a staged trained voice BEFORE activating it live."""

    model_config = ConfigDict(extra="forbid")

    text: str = Field(
        default="Hello! This is a preview of my custom trained local Piper voice.",
        min_length=1,
        max_length=1000,
    )
    speed: float = Field(default=1.0, ge=0.25, le=3.0)

    @field_validator("speed")
    @classmethod
    def check_finite_preview_speed(cls, value: float) -> float:
        return _validate_finite_speed(value)
