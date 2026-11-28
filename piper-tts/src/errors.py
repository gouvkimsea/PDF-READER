"""Custom exceptions for the offline Piper TTS core processing engine."""

from __future__ import annotations


class PiperTTSError(Exception):
    """Base exception for all offline Piper TTS errors."""


class TTSInputError(PiperTTSError, ValueError):
    """Raised when input text, output target, or synthesis parameters are invalid."""


class TTSConfigurationError(PiperTTSError, ValueError):
    """Raised when voice configuration or ONNX runtime setup is invalid."""


class TTSModelNotFoundError(PiperTTSError, FileNotFoundError):
    """Raised when a requested local voice model or config file cannot be found."""


class TTSSynthesisError(PiperTTSError, RuntimeError):
    """Raised when speech synthesis or WAV output verification fails."""


class TTSBusyError(PiperTTSError, RuntimeError):
    """Raised when active inference capacity is saturated to protect system resources."""


class TTSCancelledError(PiperTTSError, RuntimeError):
    """Raised when an in-flight synthesis job is cancelled."""
