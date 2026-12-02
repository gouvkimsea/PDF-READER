"""Custom exceptions and error sanitization helpers for the offline Piper TTS engine."""

from __future__ import annotations

import re

# Redact Windows/POSIX/UNC file paths before surfacing internal exception details over HTTP.
_PATH_REDACT_RE = re.compile(
    r"(?:[A-Za-z]:[\\/][^\s'\"]+|\\\\[^\s'\"]+|/(?:[\w.-]+/)+[\w.-]*)"
)


def sanitize_public_error(message: str, fallback: str = "Operation failed.") -> str:
    """Strip filesystem paths from an exception string before returning it to clients."""
    cleaned = _PATH_REDACT_RE.sub("[redacted]", message or "").strip()
    return cleaned if cleaned else fallback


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
