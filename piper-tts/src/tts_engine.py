"""Core offline Piper TTS processing engine optimized for Intel CPU inference."""

from __future__ import annotations

import argparse
import importlib.metadata
import io
import math
import os
import sys
import tempfile
import threading
import time
import wave
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Callable, Optional

import numpy as np
import onnxruntime as ort
from piper.config import SynthesisConfig
from piper.phonemize_espeak import ESPEAK_DATA_DIR

try:
    from .audio_store import (
        GLOBAL_AUDIO_CACHE,
        InflightSynthesisCoalescer,
        SynthesisAudioCache,
    )
    from .errors import (
        TTSCancelledError,
        TTSConfigurationError,
        TTSInputError,
        TTSSynthesisError,
    )
    from .model_cache import (
        DEFAULT_INTRA_OP_THREADS,
        GLOBAL_CONCURRENCY_LIMITER,
        GLOBAL_VOICE_CACHE,
        CachedVoiceEntry,
        InferenceConcurrencyLimiter,
        VoiceModelCache,
        discover_local_voices,
        resolve_voice_paths,
    )
    from .text_processing import (
        PreprocessorConfig,
        SpeechChunk,
        batched_chunks,
        normalize_for_natural_speech,
        prepare_speech_chunks,
    )
    from .word_aligner import (
        WordTiming,
        align_spoken_chunks_to_words,
        map_spoken_timings_to_source_text,
    )
except ImportError:
    from audio_store import (
        GLOBAL_AUDIO_CACHE,
        InflightSynthesisCoalescer,
        SynthesisAudioCache,
    )
    from errors import (
        TTSCancelledError,
        TTSConfigurationError,
        TTSInputError,
        TTSSynthesisError,
    )
    from model_cache import (
        DEFAULT_INTRA_OP_THREADS,
        GLOBAL_CONCURRENCY_LIMITER,
        GLOBAL_VOICE_CACHE,
        CachedVoiceEntry,
        InferenceConcurrencyLimiter,
        VoiceModelCache,
        discover_local_voices,
        resolve_voice_paths,
    )
    from text_processing import (
        PreprocessorConfig,
        SpeechChunk,
        batched_chunks,
        normalize_for_natural_speech,
        prepare_speech_chunks,
    )
    from word_aligner import (
        WordTiming,
        align_spoken_chunks_to_words,
        map_spoken_timings_to_source_text,
    )

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_MODELS_DIR = PROJECT_ROOT / "models"
DEFAULT_VOICE_NAME = "en_US-lessac-medium"
DEFAULT_MODEL_PATH = DEFAULT_MODELS_DIR / f"{DEFAULT_VOICE_NAME}.onnx"
DEFAULT_CONFIG_PATH = DEFAULT_MODELS_DIR / f"{DEFAULT_VOICE_NAME}.onnx.json"
DEFAULT_OUTPUT_WAV = PROJECT_ROOT / "output" / "welcome.wav"
DEFAULT_TEST_TEXT = "Hello! Welcome to my own offline text-to-speech engine."

MIN_SPEED = 0.25
MAX_SPEED = 3.0


_SYNTHESIS_COALESCER = InflightSynthesisCoalescer()


@dataclass(frozen=True)
class SynthesisResult:
    """Metadata and performance metrics for a completed WAV synthesis."""

    output_path: Path
    sample_rate: int
    channels: int
    sample_width_bytes: int
    num_frames: int
    num_chunks: int
    num_paragraphs: int
    audio_duration_sec: float
    synthesis_time_sec: float
    rtf: float
    peak_amplitude: int
    providers: list[str]
    speed: float
    cache_hit: bool = False
    model_version: str = ""
    alignment_mode: str = "sentence-only"
    word_timestamps: list[dict[str, Any]] = field(default_factory=list)


def check_environment(expected_major: int = 3, expected_minor: int = 11) -> dict[str, object]:
    """Verify Python 3.11, minimal runtime dependencies, and CPU execution provider."""
    major, minor, micro = sys.version_info[:3]
    if (major, minor) != (expected_major, expected_minor):
        raise TTSConfigurationError(
            f"Expected Python {expected_major}.{expected_minor}, got {major}.{minor}.{micro} ({sys.executable})."
        )

    available_providers = ort.get_available_providers()
    if "CPUExecutionProvider" not in available_providers:
        raise TTSConfigurationError(
            f"ONNX Runtime CPUExecutionProvider unavailable: {available_providers}"
        )

    packages: dict[str, str] = {}
    for pkg in ("piper-tts", "onnxruntime", "numpy", "pathvalidate"):
        packages[pkg] = importlib.metadata.version(pkg)

    return {
        "python_version": f"{major}.{minor}.{micro}",
        "python_executable": sys.executable,
        "available_providers": available_providers,
        "packages": packages,
        "espeak_data_dir": str(ESPEAK_DATA_DIR),
        "espeak_data_exists": Path(ESPEAK_DATA_DIR).is_dir(),
    }


def _validate_speed(speed: float) -> float:
    if isinstance(speed, bool) or not isinstance(speed, (int, float)):
        raise TTSInputError(
            f"Invalid speed={speed!r}: speed must be a finite number between {MIN_SPEED} and {MAX_SPEED}."
        )
    value = float(speed)
    if not math.isfinite(value) or value < MIN_SPEED or value > MAX_SPEED:
        raise TTSInputError(
            f"Invalid speed={speed}: speed must be between {MIN_SPEED} and {MAX_SPEED}."
        )
    return value


def _validate_output_path(output_path: Path) -> Path:
    if not isinstance(output_path, (str, Path)):
        raise TTSInputError(
            f"Invalid output path type: expected str or Path, got {type(output_path).__name__}."
        )
    path = Path(output_path)
    if not str(output_path).strip() or not path.name:
        raise TTSInputError("Output WAV file path cannot be empty.")
    if path.exists() and path.is_dir():
        raise TTSInputError(
            f"Output path '{path}' points to a directory; please specify a '.wav' file path."
        )
    if path.suffix.lower() != ".wav":
        raise TTSInputError(
            f"Output file '{path}' must end with '.wav'."
        )
    return path


def _silence_bytes(sample_rate: int, duration_ms: int) -> bytes:
    if duration_ms <= 0:
        return b""
    frames = int(round((sample_rate * duration_ms) / 1000.0))
    return b"\x00\x00" * max(0, frames)


class OfflinePiperEngine:
    """Reusable, cached CPU-only Piper TTS processing engine."""

    def __init__(
        self,
        model_path: Optional[Path] = DEFAULT_MODEL_PATH,
        config_path: Optional[Path] = DEFAULT_CONFIG_PATH,
        voice_name: Optional[str] = None,
        models_dir: Path = DEFAULT_MODELS_DIR,
        intra_op_threads: int = DEFAULT_INTRA_OP_THREADS,
        cache: Optional[VoiceModelCache] = None,
        audio_cache: Optional[SynthesisAudioCache] = None,
        limiter: Optional[InferenceConcurrencyLimiter] = None,
    ) -> None:
        resolved_model, resolved_config = resolve_voice_paths(
            models_dir=models_dir,
            voice_name=voice_name,
            model_path=None if voice_name else model_path,
            config_path=None if voice_name else config_path,
        )
        self._cache = cache if cache is not None else GLOBAL_VOICE_CACHE
        self._audio_cache = audio_cache if audio_cache is not None else GLOBAL_AUDIO_CACHE
        self._limiter = limiter if limiter is not None else GLOBAL_CONCURRENCY_LIMITER
        self._intra_op_threads = intra_op_threads
        self._entry: CachedVoiceEntry = self._cache.get_or_load(
            model_path=resolved_model,
            config_path=resolved_config,
            intra_op_threads=intra_op_threads,
        )
        self.model_path = self._entry.model_path
        self.config_path = self._entry.config_path
        self.session = self._entry.session
        self.active_providers = self._entry.providers
        self.voice = self._entry.voice
        self.model_version = self._entry.model_version
        self.used_optimized_graph = self._entry.used_optimized_graph

    @property
    def sample_rate(self) -> int:
        return int(self.voice.config.sample_rate)

    @property
    def supports_speed_control(self) -> bool:
        return True

    @property
    def supports_word_alignments(self) -> bool:
        try:
            return len(self.session.get_outputs()) > 1
        except Exception:
            return False

    def _build_synthesis_config(
        self, speed: float, speaker_id: Optional[int] = None
    ) -> SynthesisConfig:
        num_speakers = int(getattr(self.voice.config, "num_speakers", 1) or 1)
        if speaker_id is not None:
            if speaker_id < 0 or speaker_id >= num_speakers:
                raise TTSInputError(
                    f"Invalid speaker_id={speaker_id}: model '{self.model_path.stem}' "
                    f"has {num_speakers} speaker(s) (valid range: 0..{num_speakers - 1})."
                )
        elif num_speakers > 1:
            speaker_id = 0

        base_length_scale = float(getattr(self.voice.config, "length_scale", 1.0) or 1.0)
        base_noise_scale = float(getattr(self.voice.config, "noise_scale", 0.667) or 0.667)
        base_noise_w = float(getattr(self.voice.config, "noise_w_scale", 0.8) or 0.8)

        # Gentle expressiveness calibration within safe VITS bounds + 0.5 dB headroom
        # to reduce monotone delivery and prevent hard int16 peak clipping.
        return SynthesisConfig(
            speaker_id=speaker_id,
            length_scale=base_length_scale / speed,
            noise_scale=min(0.74, max(0.55, base_noise_scale + 0.04)),
            noise_w_scale=min(0.88, max(0.70, base_noise_w + 0.05)),
            normalize_audio=True,
            volume=0.94,
        )

    @staticmethod
    def _chunk_synthesis_config(base_config: SynthesisConfig, spoken_text: str) -> SynthesisConfig:
        """Subtly tune VITS prosody scales for questions/exclamations using native model parameters."""
        tail = spoken_text.rstrip(" \"')]}»")
        if tail.endswith("?") or tail.endswith("!"):
            cur_noise = float(base_config.noise_scale or 0.707)
            cur_w = float(base_config.noise_w_scale or 0.85)
            return replace(
                base_config,
                noise_scale=min(0.78, cur_noise + 0.04),
                noise_w_scale=min(0.90, cur_w + 0.02),
            )
        return base_config

    @staticmethod
    def _compute_chunk_pause_ms(
        chunk: SpeechChunk,
        spoken_text: str,
        sentence_pause_ms: int,
        paragraph_pause_ms: int,
        speed: float,
    ) -> int:
        """Select natural pause duration matching punctuation & clause structure without awkward gaps."""
        safe_speed = max(0.5, min(2.0, speed))
        if chunk.is_paragraph_end:
            return max(140, int(round(paragraph_pause_ms / (0.65 + 0.35 * safe_speed))))

        tail = spoken_text.rstrip(" \"')]}»")
        if tail.endswith("?") or tail.endswith("!"):
            return max(50, int(round((sentence_pause_ms * 1.15) / (0.7 + 0.3 * safe_speed))))
        if tail.endswith("."):
            return max(35, int(round(sentence_pause_ms / (0.7 + 0.3 * safe_speed))))
        if tail.endswith(":") or tail.endswith(";"):
            return max(0, int(round((sentence_pause_ms * 0.25) / (0.7 + 0.3 * safe_speed))))
        # Mid-sentence clause/comma wrap continuation: let VITS natural breath handle it with zero inserted gap
        return 0

    def _prepare_chunks_and_config(
        self,
        text: str,
        speed: float,
        speaker_id: Optional[int],
        max_chunk_chars: int,
        sentence_pause_ms: int,
        paragraph_pause_ms: int,
    ) -> tuple[float, list[SpeechChunk], SynthesisConfig]:
        validated_speed = _validate_speed(speed)
        if sentence_pause_ms < 0 or paragraph_pause_ms < 0:
            raise TTSInputError("Pause durations cannot be negative.")
        chunks = prepare_speech_chunks(text, max_chunk_chars=max_chunk_chars)
        syn_config = self._build_synthesis_config(
            speed=validated_speed, speaker_id=speaker_id
        )
        return validated_speed, chunks, syn_config

    def _stream_to_wave(
        self,
        wav_target: object,
        chunks: list[SpeechChunk],
        syn_config: SynthesisConfig,
        sentence_pause_ms: int,
        paragraph_pause_ms: int,
        batch_size: int,
        speed: float = 1.0,
        preprocessing: Optional[PreprocessorConfig] = None,
        on_progress: Optional[Callable[[int, int], None]] = None,
        cancel_event: Optional[threading.Event] = None,
        raw_text: str = "",
    ) -> tuple[int, int, float, list[dict[str, Any]], str]:
        peak = 0
        total_frames = 0
        t0 = time.perf_counter()
        concat_timings: list[WordTiming] = []
        concat_chunk_texts: list[str] = []
        concat_len = 0
        alignments_verified = False
        alignment_broken = False

        with wave.open(wav_target, "wb") as wav_file:  # type: ignore[arg-type]
            wav_file.setnchannels(1)
            wav_file.setsampwidth(2)
            wav_file.setframerate(self.sample_rate)

            total_chunks = len(chunks)
            processed = 0

            with self._limiter.slot(), self._cache.acquire_lease(
                model_path=self.model_path,
                config_path=self.config_path,
                intra_op_threads=self._intra_op_threads,
            ) as active_entry:
                active_voice = active_entry.voice
                try:
                    can_align = len(active_entry.session.get_outputs()) > 1
                except Exception:
                    can_align = False

                for chunk_batch in batched_chunks(chunks, batch_size=batch_size):
                    for chunk in chunk_batch:
                        if cancel_event is not None and cancel_event.is_set():
                            raise TTSCancelledError("Speech synthesis job was cancelled.")

                        processed += 1
                        spoken_text = normalize_for_natural_speech(
                            chunk.text, config=preprocessing
                        )
                        if not spoken_text or not any(ch.isalnum() for ch in spoken_text):
                            if on_progress is not None:
                                on_progress(processed, total_chunks)
                            continue
                        chunk_config = self._chunk_synthesis_config(syn_config, spoken_text)
                        wrote_chunk_audio = False
                        chunk_start_sample = total_frames
                        collected_audio_chunks = []

                        for audio_chunk in active_voice.synthesize(
                            spoken_text,
                            syn_config=chunk_config,
                            include_alignments=can_align,
                        ):
                            int16_arr = audio_chunk.audio_int16_array
                            if int16_arr.size == 0:
                                continue
                            chunk_peak = int(np.max(np.abs(int16_arr)))
                            if chunk_peak > peak:
                                peak = chunk_peak
                            wav_file.writeframes(int16_arr.tobytes())
                            total_frames += int(int16_arr.size)
                            wrote_chunk_audio = True
                            if can_align:
                                collected_audio_chunks.append(audio_chunk)

                        if can_align and wrote_chunk_audio and not alignment_broken:
                            if collected_audio_chunks and all(
                                ac.phoneme_alignments is not None for ac in collected_audio_chunks
                            ):
                                chunk_timings, _ = align_spoken_chunks_to_words(
                                    voice=active_voice,
                                    spoken_text=spoken_text,
                                    audio_chunks=collected_audio_chunks,
                                    start_sample_offset=chunk_start_sample,
                                    sample_rate=self.sample_rate,
                                )
                                mapped_to_chunk = map_spoken_timings_to_source_text(
                                    chunk_timings,
                                    spoken_text=spoken_text,
                                    source_text=chunk.text,
                                    source_offset=0,
                                )
                                offset_in_concat = concat_len + (1 if concat_chunk_texts else 0)
                                for wt in mapped_to_chunk:
                                    concat_timings.append(
                                        WordTiming(
                                            word=wt.word,
                                            char_start=offset_in_concat + wt.char_start,
                                            char_end=offset_in_concat + wt.char_end,
                                            start_ms=wt.start_ms,
                                            end_ms=wt.end_ms,
                                        )
                                    )
                                concat_chunk_texts.append(chunk.text)
                                concat_len = offset_in_concat + len(chunk.text)
                                alignments_verified = bool(concat_timings)
                            else:
                                alignment_broken = True
                                alignments_verified = False

                        if wrote_chunk_audio and processed < total_chunks:
                            pause_ms = self._compute_chunk_pause_ms(
                                chunk=chunk,
                                spoken_text=spoken_text,
                                sentence_pause_ms=sentence_pause_ms,
                                paragraph_pause_ms=paragraph_pause_ms,
                                speed=speed,
                            )
                            silence = _silence_bytes(self.sample_rate, pause_ms)
                            if silence:
                                wav_file.writeframes(silence)
                                total_frames += len(silence) // 2

                        if on_progress is not None:
                            on_progress(processed, total_chunks)

        elapsed = time.perf_counter() - t0

        if total_frames <= 0:
            raise TTSSynthesisError(
                "Synthesis produced 0 audio frames; verify text contains pronounceable words."
            )
        if peak == 0:
            raise TTSSynthesisError(
                "Generated WAV audio is completely silent (peak amplitude 0)."
            )

        final_word_timestamps: list[dict[str, Any]] = []
        alignment_mode = "sentence-only"
        if alignments_verified and not alignment_broken and concat_timings:
            joined_chunks = "\n".join(concat_chunk_texts)
            if raw_text:
                final_timings = map_spoken_timings_to_source_text(
                    concat_timings,
                    spoken_text=joined_chunks,
                    source_text=raw_text,
                    source_offset=0,
                )
            else:
                final_timings = concat_timings
            final_word_timestamps = [wt.to_dict() for wt in final_timings]
            alignment_mode = "piper-phoneme-duration"

        return total_frames, peak, elapsed, final_word_timestamps, alignment_mode

    def _build_result(
        self,
        output_path: Path,
        chunks: list[SpeechChunk],
        total_frames: int,
        peak: int,
        elapsed: float,
        validated_speed: float,
        cache_hit: bool = False,
        word_timestamps: Optional[list[dict[str, Any]]] = None,
        alignment_mode: str = "sentence-only",
    ) -> SynthesisResult:
        duration = total_frames / float(self.sample_rate)
        rtf = elapsed / duration if duration > 0 else 0.0
        num_paragraphs = (chunks[-1].paragraph_index + 1) if chunks else 0

        return SynthesisResult(
            output_path=output_path,
            sample_rate=self.sample_rate,
            channels=1,
            sample_width_bytes=2,
            num_frames=total_frames,
            num_chunks=len(chunks),
            num_paragraphs=num_paragraphs,
            audio_duration_sec=duration,
            synthesis_time_sec=elapsed,
            rtf=rtf,
            peak_amplitude=peak,
            providers=self.active_providers,
            speed=validated_speed,
            cache_hit=cache_hit,
            model_version=self.model_version,
            alignment_mode=alignment_mode,
            word_timestamps=list(word_timestamps) if word_timestamps else [],
        )

    def _build_cache_result_loader(self, validated_speed: float):
        def _result_loader(meta: dict) -> SynthesisResult:
            return SynthesisResult(
                output_path=Path(str(meta.get("output_path", "in-memory.wav"))),
                sample_rate=int(meta["sample_rate"]),
                channels=int(meta.get("channels", 1)),
                sample_width_bytes=int(meta.get("sample_width_bytes", 2)),
                num_frames=int(meta["num_frames"]),
                num_chunks=int(meta.get("num_chunks", 1)),
                num_paragraphs=int(meta.get("num_paragraphs", 1)),
                audio_duration_sec=float(meta["audio_duration_sec"]),
                synthesis_time_sec=0.0,
                rtf=0.0,
                peak_amplitude=int(meta.get("peak_amplitude", 1)),
                providers=list(meta.get("providers") or ["CPUExecutionProvider"]),
                speed=float(meta.get("speed", validated_speed)),
                cache_hit=True,
                model_version=str(meta.get("model_version") or self.model_version),
                alignment_mode=str(meta.get("alignment_mode") or "sentence-only"),
                word_timestamps=list(meta.get("word_timestamps") or []),
            )

        return _result_loader

    def _prepare_synthesis_cache_plan(
        self,
        text: str,
        speed: float = 1.0,
        speaker_id: Optional[int] = None,
        max_chunk_chars: int = 360,
        sentence_pause_ms: int = 120,
        paragraph_pause_ms: int = 380,
        use_cache: bool = True,
        preprocessing: Optional[PreprocessorConfig] = None,
    ) -> tuple[float, list[Any], Any, PreprocessorConfig, dict[str, Any], str]:
        validated_speed, chunks, syn_config = self._prepare_chunks_and_config(
            text=text,
            speed=speed,
            speaker_id=speaker_id,
            max_chunk_chars=max_chunk_chars,
            sentence_pause_ms=sentence_pause_ms,
            paragraph_pause_ms=paragraph_pause_ms,
        )

        active_prep = preprocessing or PreprocessorConfig()
        normalized_joined = "\n".join(
            normalize_for_natural_speech(chunk.text, config=active_prep) for chunk in chunks
        )
        prep_fp = active_prep.fingerprint()
        expected_settings = SynthesisAudioCache.build_settings_signature(
            model_id=self.model_path.stem,
            text=normalized_joined,
            speed=validated_speed,
            speaker_id=syn_config.speaker_id,
            max_chunk_chars=max_chunk_chars,
            sentence_pause_ms=sentence_pause_ms,
            paragraph_pause_ms=paragraph_pause_ms,
            model_version=self.model_version,
            preprocessing_fingerprint=prep_fp,
        )
        cache_key = (
            SynthesisAudioCache.build_key(
                model_id=self.model_path.stem,
                text=normalized_joined,
                speed=validated_speed,
                speaker_id=syn_config.speaker_id,
                max_chunk_chars=max_chunk_chars,
                sentence_pause_ms=sentence_pause_ms,
                paragraph_pause_ms=paragraph_pause_ms,
                model_version=self.model_version,
                preprocessing_fingerprint=prep_fp,
            )
            if use_cache
            else ""
        )
        return validated_speed, chunks, syn_config, active_prep, expected_settings, cache_key

    def _lookup_from_cache(
        self,
        cache_key: str,
        expected_settings: dict[str, Any],
        validated_speed: float,
        chunks_len: int,
        on_progress: Optional[Callable[[int, int], None]] = None,
    ) -> Optional[tuple[bytes, SynthesisResult]]:
        if not cache_key:
            return None
        cached = self._audio_cache.get(
            cache_key,
            result_loader=self._build_cache_result_loader(validated_speed),
            expected_settings=expected_settings,
        )
        if cached is None:
            return None
        cached_bytes, cached_res = cached
        if (
            cached_res.alignment_mode != "piper-phoneme-duration"
            and self.supports_word_alignments
        ):
            return None
        if on_progress is not None:
            on_progress(chunks_len, chunks_len)
        hit_res = replace(cached_res, synthesis_time_sec=0.0, rtf=0.0, cache_hit=True)
        return cached_bytes, hit_res

    def lookup_cached_bytes(
        self,
        text: str,
        speed: float = 1.0,
        speaker_id: Optional[int] = None,
        max_chunk_chars: int = 360,
        sentence_pause_ms: int = 120,
        paragraph_pause_ms: int = 380,
        preprocessing: Optional[PreprocessorConfig] = None,
    ) -> Optional[tuple[bytes, SynthesisResult]]:
        """Check the memory/disk audio cache without entering ONNX synthesis or queuing."""
        validated_speed, chunks, _syn_config, _active_prep, expected_settings, cache_key = (
            self._prepare_synthesis_cache_plan(
                text=text,
                speed=speed,
                speaker_id=speaker_id,
                max_chunk_chars=max_chunk_chars,
                sentence_pause_ms=sentence_pause_ms,
                paragraph_pause_ms=paragraph_pause_ms,
                use_cache=True,
                preprocessing=preprocessing,
            )
        )
        return self._lookup_from_cache(
            cache_key=cache_key,
            expected_settings=expected_settings,
            validated_speed=validated_speed,
            chunks_len=len(chunks),
            on_progress=None,
        )

    def synthesize_to_bytes(
        self,
        text: str,
        speed: float = 1.0,
        speaker_id: Optional[int] = None,
        max_chunk_chars: int = 360,
        sentence_pause_ms: int = 120,
        paragraph_pause_ms: int = 380,
        batch_size: int = 16,
        use_cache: bool = True,
        preprocessing: Optional[PreprocessorConfig] = None,
        on_progress: Optional[Callable[[int, int], None]] = None,
        cancel_event: Optional[threading.Event] = None,
    ) -> tuple[bytes, SynthesisResult]:
        """Normalize text, synthesize offline in memory (with audio caching), and return WAV bytes."""
        validated_speed, chunks, syn_config, active_prep, expected_settings, cache_key = (
            self._prepare_synthesis_cache_plan(
                text=text,
                speed=speed,
                speaker_id=speaker_id,
                max_chunk_chars=max_chunk_chars,
                sentence_pause_ms=sentence_pause_ms,
                paragraph_pause_ms=paragraph_pause_ms,
                use_cache=use_cache,
                preprocessing=preprocessing,
            )
        )

        def _lookup_cache() -> Optional[tuple[bytes, SynthesisResult]]:
            return self._lookup_from_cache(
                cache_key=cache_key,
                expected_settings=expected_settings,
                validated_speed=validated_speed,
                chunks_len=len(chunks),
                on_progress=on_progress,
            )

        hit = _lookup_cache()
        if hit is not None:
            return hit

        def _synthesize_uncached() -> tuple[bytes, SynthesisResult]:
            second_hit = _lookup_cache()
            if second_hit is not None:
                return second_hit
            buffer = io.BytesIO()
            total_frames, peak, elapsed, word_timestamps, alignment_mode = self._stream_to_wave(
                wav_target=buffer,
                chunks=chunks,
                syn_config=syn_config,
                sentence_pause_ms=sentence_pause_ms,
                paragraph_pause_ms=paragraph_pause_ms,
                batch_size=batch_size,
                speed=validated_speed,
                preprocessing=active_prep,
                on_progress=on_progress,
                cancel_event=cancel_event,
                raw_text=text,
            )
            wav_bytes = buffer.getvalue()
            result = self._build_result(
                output_path=Path("in-memory.wav"),
                chunks=chunks,
                total_frames=total_frames,
                peak=peak,
                elapsed=elapsed,
                validated_speed=validated_speed,
                cache_hit=False,
                word_timestamps=word_timestamps,
                alignment_mode=alignment_mode,
            )
            if use_cache and cache_key:
                self._audio_cache.put(
                    cache_key,
                    wav_bytes,
                    result,
                    settings=expected_settings,
                )
            return wav_bytes, result

        if use_cache and cache_key and on_progress is None and cancel_event is None:
            return _SYNTHESIS_COALESCER.run_once(
                f"{id(self._audio_cache)}:{cache_key}",
                _synthesize_uncached,
            )
        return _synthesize_uncached()

    def synthesize_to_wav(
        self,
        text: str,
        output_path: Path = DEFAULT_OUTPUT_WAV,
        speed: float = 1.0,
        speaker_id: Optional[int] = None,
        max_chunk_chars: int = 360,
        sentence_pause_ms: int = 120,
        paragraph_pause_ms: int = 380,
        batch_size: int = 16,
        preprocessing: Optional[PreprocessorConfig] = None,
        on_progress: Optional[Callable[[int, int], None]] = None,
        cancel_event: Optional[threading.Event] = None,
    ) -> SynthesisResult:
        """Normalize text, split into bounded chunks, synthesize offline, and save WAV."""
        out_path = _validate_output_path(output_path)
        validated_speed, chunks, syn_config = self._prepare_chunks_and_config(
            text=text,
            speed=speed,
            speaker_id=speaker_id,
            max_chunk_chars=max_chunk_chars,
            sentence_pause_ms=sentence_pause_ms,
            paragraph_pause_ms=paragraph_pause_ms,
        )

        out_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_handle = tempfile.NamedTemporaryFile(
            mode="wb",
            dir=str(out_path.parent),
            prefix=f".{out_path.stem}.",
            suffix=".tmp.wav",
            delete=False,
        )
        temp_path = Path(tmp_handle.name)
        tmp_handle.close()

        try:
            total_frames, peak, elapsed, word_timestamps, alignment_mode = self._stream_to_wave(
                wav_target=str(temp_path),
                chunks=chunks,
                syn_config=syn_config,
                sentence_pause_ms=sentence_pause_ms,
                paragraph_pause_ms=paragraph_pause_ms,
                batch_size=batch_size,
                speed=validated_speed,
                preprocessing=preprocessing,
                on_progress=on_progress,
                cancel_event=cancel_event,
                raw_text=text,
            )
            os.replace(temp_path, out_path)
        except Exception as exc:
            if isinstance(exc, (TTSCancelledError, TTSInputError, TTSConfigurationError, TTSSynthesisError)):
                raise
            raise TTSSynthesisError(
                f"Failed to synthesize audio to '{out_path.name}': {exc}"
            ) from exc
        finally:
            if temp_path.exists():
                try:
                    temp_path.unlink()
                except OSError:
                    pass

        return self._build_result(
            output_path=out_path,
            chunks=chunks,
            total_frames=total_frames,
            peak=peak,
            elapsed=elapsed,
            validated_speed=validated_speed,
            word_timestamps=word_timestamps,
            alignment_mode=alignment_mode,
        )


def parse_args(argv: Optional[list[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Offline Piper TTS Engine (CPU)")
    source_group = parser.add_mutually_exclusive_group()
    source_group.add_argument("--text", help="Direct text input to synthesize")
    source_group.add_argument(
        "--text-file", type=Path, help="Path to a UTF-8 text file to synthesize"
    )
    parser.add_argument(
        "--voice",
        default=None,
        help=f"Local voice name inside models dir (default: {DEFAULT_VOICE_NAME})",
    )
    parser.add_argument(
        "--models-dir",
        type=Path,
        default=DEFAULT_MODELS_DIR,
        help="Directory holding local .onnx and .onnx.json files",
    )
    parser.add_argument("--model", type=Path, default=DEFAULT_MODEL_PATH, help="Explicit .onnx model path")
    parser.add_argument("--config", type=Path, default=DEFAULT_CONFIG_PATH, help="Explicit .onnx.json config path")
    parser.add_argument("--out", type=Path, default=DEFAULT_OUTPUT_WAV, help="Output WAV path")
    parser.add_argument("--speed", type=float, default=1.0, help="Speech speed (0.25 to 3.0, default: 1.0)")
    parser.add_argument("--speaker-id", type=int, default=None, help="Speaker index for multi-speaker models")
    parser.add_argument("--max-chunk-chars", type=int, default=360, help="Max characters per synthesized sentence chunk")
    parser.add_argument("--sentence-pause-ms", type=int, default=160, help="Pause between sentences in ms")
    parser.add_argument("--paragraph-pause-ms", type=int, default=440, help="Pause between paragraphs in ms")
    parser.add_argument("--batch-size", type=int, default=16, help="Sentences per streaming batch")
    parser.add_argument(
        "--threads",
        type=int,
        default=int(os.environ.get("PIPER_CPU_THREADS", str(DEFAULT_INTRA_OP_THREADS))),
        help=f"ONNX Runtime CPU intra-op threads (default: {DEFAULT_INTRA_OP_THREADS})",
    )
    parser.add_argument("--list-voices", action="store_true", help="List available local offline voice models")
    parser.add_argument("--verify", action="store_true", help="Print environment and dependency verification details")
    return parser.parse_args(argv)


def main(argv: Optional[list[str]] = None) -> int:
    args = parse_args(argv)

    try:
        if args.list_voices:
            voices = discover_local_voices(args.models_dir)
            if not voices:
                print(f"No cached voice models found in {args.models_dir}")
                return 0
            print(f"=== Local Voices ({args.models_dir}) ===")
            for voice in voices:
                print(
                    f"- {voice.name}: {voice.sample_rate} Hz, quality={voice.quality}, "
                    f"lang={voice.language_code}, speakers={voice.num_speakers}"
                )
            return 0

        env_info = check_environment(expected_major=3, expected_minor=11)
        if args.verify:
            print("=== Environment Verification ===")
            print(f"Python:      {env_info['python_version']} ({env_info['python_executable']})")
            print(f"Packages:    {env_info['packages']}")
            print(f"ORT Avail:   {env_info['available_providers']}")
            print(f"eSpeak Data: {env_info['espeak_data_dir']} (exists={env_info['espeak_data_exists']})")

        if args.text_file is not None:
            if not args.text_file.is_file():
                raise TTSInputError(f"Input text file not found: '{args.text_file}'.")
            input_text = args.text_file.read_text(encoding="utf-8")
        elif args.text is not None:
            input_text = args.text
        else:
            input_text = DEFAULT_TEST_TEXT

        t_load = time.perf_counter()
        engine = OfflinePiperEngine(
            model_path=None if args.voice else args.model,
            config_path=None if args.voice else args.config,
            voice_name=args.voice,
            models_dir=args.models_dir,
            intra_op_threads=args.threads,
        )
        load_sec = time.perf_counter() - t_load

        result = engine.synthesize_to_wav(
            input_text,
            output_path=args.out,
            speed=args.speed,
            speaker_id=args.speaker_id,
            max_chunk_chars=args.max_chunk_chars,
            sentence_pause_ms=args.sentence_pause_ms,
            paragraph_pause_ms=args.paragraph_pause_ms,
            batch_size=args.batch_size,
        )
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    print("=== Synthesis Result ===")
    print(f"Model:          {engine.model_path.name}")
    print(f"Load Time:      {load_sec:.3f}s (cache loads={GLOBAL_VOICE_CACHE.load_count}, hits={GLOBAL_VOICE_CACHE.cache_hits})")
    print(f"Active ORT:     {result.providers}")
    print(f"Chunks:         {result.num_chunks} across {result.num_paragraphs} paragraph(s)")
    print(f"Speed:          {result.speed:.2f}x")
    print(f"Output WAV:     {result.output_path}")
    print(f"Audio Format:   {result.sample_rate} Hz, {result.channels} ch, {result.sample_width_bytes * 8}-bit PCM")
    print(f"Audio Length:   {result.audio_duration_sec:.2f}s ({result.num_frames} frames)")
    print(f"Inference Time: {result.synthesis_time_sec:.3f}s (RTF={result.rtf:.3f})")
    print(f"Peak Amplitude: {result.peak_amplitude} / 32767")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
