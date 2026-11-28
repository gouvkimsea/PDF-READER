"""Offline Piper TTS core processing package."""

from .audio_store import (
    GLOBAL_AUDIO_CACHE,
    BoundedAudioStore,
    SynthesisAudioCache,
)
from .errors import (
    PiperTTSError,
    TTSBusyError,
    TTSCancelledError,
    TTSConfigurationError,
    TTSInputError,
    TTSModelNotFoundError,
    TTSSynthesisError,
)
from .job_queue import BackgroundTTSJobManager, TTSJobRecord
from .persistent_worker import PersistentPiperService
from .model_cache import (
    GLOBAL_CONCURRENCY_LIMITER,
    GLOBAL_VOICE_CACHE,
    CachedVoiceEntry,
    InferenceConcurrencyLimiter,
    VoiceModelCache,
    VoiceModelInfo,
    discover_local_voices,
)
from .text_processing import (
    SpeechChunk,
    batched_chunks,
    clean_text,
    prepare_speech_chunks,
    split_paragraph_into_sentences,
)
from .api import create_app
from .tts_engine import OfflinePiperEngine, SynthesisResult, check_environment

__all__ = [
    "CachedVoiceEntry",
    "GLOBAL_VOICE_CACHE",
    "OfflinePiperEngine",
    "PersistentPiperService",
    "PiperTTSError",
    "SpeechChunk",
    "SynthesisResult",
    "TTSConfigurationError",
    "TTSInputError",
    "TTSModelNotFoundError",
    "TTSSynthesisError",
    "VoiceModelCache",
    "VoiceModelInfo",
    "batched_chunks",
    "check_environment",
    "clean_text",
    "create_app",
    "discover_local_voices",
    "prepare_speech_chunks",
    "split_paragraph_into_sentences",
]
