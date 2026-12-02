"""Custom local voice dataset preparation, quality/consent/license gating, hardware checks, fine-tuning, and staged testing."""

from __future__ import annotations

import base64
import csv
import ctypes
import importlib
import io
import json
import math
import os
import random
import re
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
import wave
import zipfile
from ctypes import wintypes
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Literal, Optional

import numpy as np

try:
    from .errors import (
        TTSBusyError,
        TTSConfigurationError,
        TTSInputError,
        TTSModelNotFoundError,
        TTSSynthesisError,
        sanitize_public_error,
    )
    from .model_cache import VoiceModelCache, invalidate_voice_list_cache
    from .tts_engine import OfflinePiperEngine
    from .voice_manager import validate_voice_files, validate_voice_id_format
except ImportError:
    from errors import (
        TTSBusyError,
        TTSConfigurationError,
        TTSInputError,
        TTSModelNotFoundError,
        TTSSynthesisError,
        sanitize_public_error,
    )
    from model_cache import VoiceModelCache, invalidate_voice_list_cache
    from tts_engine import OfflinePiperEngine
    from voice_manager import validate_voice_files, validate_voice_id_format

_SAFE_PROJECT_ID_RE = re.compile(r"^[A-Za-z0-9_.-]{2,64}$")
_SAFE_CLIP_ID_RE = re.compile(r"^[A-Za-z0-9_.-]{1,80}$")

APPROVED_DATASET_LICENSES = frozenset(
    {
        "CC0-1.0",
        "CC-BY-4.0",
        "CC-BY-SA-4.0",
        "MIT",
        "Apache-2.0",
        "Proprietary-Self-Recorded",
        "Custom-Permissive",
    }
)

APPROVED_BASE_MODEL_LICENSES = frozenset(
    {
        "MIT",
        "CC0-1.0",
        "CC-BY-4.0",
        "Apache-2.0",
        "BSD-3-Clause",
        "Piper-Default-MIT",
    }
)

MIN_TRAINING_VRAM_GB = 6.0
MIN_TRAINING_RAM_GB = 12.0
MIN_CLIP_DURATION_SEC = 0.5
MAX_CLIP_DURATION_SEC = 35.0
MIN_SAMPLE_RATE_HZ = 16000


@dataclass(frozen=True)
class TrainingHardwareReport:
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


def _detect_system_ram_gb() -> tuple[float, float]:
    """Detect total and available physical RAM in GB without external dependencies."""
    if os.name == "nt":
        try:
            class MEMORYSTATUSEX(ctypes.Structure):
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

            stat = MEMORYSTATUSEX()
            stat.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(stat)):
                gb = 1024.0 ** 3
                return round(stat.ullTotalPhys / gb, 2), round(stat.ullAvailPhys / gb, 2)
        except Exception:
            pass
    try:
        page_size = os.sysconf("SC_PAGE_SIZE")
        total_pages = os.sysconf("SC_PHYS_PAGES")
        avail_pages = os.sysconf("SC_AVPHYS_PAGES")
        gb = 1024.0 ** 3
        return round((page_size * total_pages) / gb, 2), round((page_size * avail_pages) / gb, 2)
    except Exception:
        return 0.0, 0.0


def _detect_nvidia_gpu() -> tuple[bool, str, float]:
    """Probe nvidia-smi when available; never crash on integrated Intel/AMD systems."""
    exe = shutil.which("nvidia-smi")
    if not exe:
        return False, "Integrated / Non-CUDA Graphics (No NVIDIA GPU detected)", 0.0
    try:
        res = subprocess.run(
            [exe, "--query-gpu=name,memory.total", "--format=csv,noheader,nounits"],
            capture_output=True,
            text=True,
            timeout=3.0,
            check=False,
        )
        if res.returncode == 0 and res.stdout.strip():
            first = res.stdout.strip().splitlines()[0]
            parts = [p.strip() for p in first.split(",")]
            name = parts[0] if parts else "NVIDIA GPU"
            vram_mb = float(parts[1]) if len(parts) > 1 else 0.0
            return True, name, round(vram_mb / 1024.0, 2)
    except Exception:
        pass
    return False, "NVIDIA GPU probe failed", 0.0


def _is_pkg_installed(name: str) -> bool:
    try:
        importlib.import_module(name)
        return True
    except Exception:
        return False


def assess_training_hardware() -> TrainingHardwareReport:
    """
    Assess whether the local machine can safely perform neural Piper VITS fine-tuning.
    Explicitly blocks unsupported CPU-only / integrated-graphics hardware and recommends
    a dedicated NVIDIA CUDA machine with exported dataset bundle instructions.
    """
    import platform

    total_ram_gb, avail_ram_gb = _detect_system_ram_gb()
    cpu_count = os.cpu_count() or 4
    torch_installed = _is_pkg_installed("torch")
    lightning_installed = _is_pkg_installed("lightning") or _is_pkg_installed("pytorch_lightning")
    piper_train_installed = _is_pkg_installed("piper_train")

    cuda_available = False
    gpu_name = "Integrated / Non-CUDA Graphics (Intel Iris / CPU-only)"
    vram_gb = 0.0

    if torch_installed:
        try:
            torch = importlib.import_module("torch")
            if bool(torch.cuda.is_available()):
                cuda_available = True
                gpu_name = str(torch.cuda.get_device_name(0))
                props = torch.cuda.get_device_properties(0)
                vram_gb = round(float(props.total_memory) / (1024.0 ** 3), 2)
        except Exception:
            pass

    if not cuda_available:
        smi_ok, smi_name, smi_vram = _detect_nvidia_gpu()
        if smi_ok:
            cuda_available = True
            gpu_name = smi_name
            vram_gb = smi_vram

    blocking_reasons: list[str] = []
    if not cuda_available:
        blocking_reasons.append(
            "No NVIDIA CUDA GPU detected (" + gpu_name + "). Fine-tuning Piper VITS neural models "
            f"requires an NVIDIA GPU with >= {MIN_TRAINING_VRAM_GB:.0f} GB VRAM; running training on CPU + "
            "16 GB RAM would take days, freeze desktop responsiveness, and risk exhausting memory."
        )
    elif vram_gb < MIN_TRAINING_VRAM_GB:
        blocking_reasons.append(
            f"Detected GPU '{gpu_name}' has {vram_gb:.1f} GB VRAM, below the {MIN_TRAINING_VRAM_GB:.0f} GB "
            "minimum required for stable Piper VITS fine-tuning."
        )

    if total_ram_gb > 0 and total_ram_gb < MIN_TRAINING_RAM_GB:
        blocking_reasons.append(
            f"Detected {total_ram_gb:.1f} GB system RAM; at least {MIN_TRAINING_RAM_GB:.0f} GB RAM is recommended."
        )

    missing_stack = [
        pkg
        for pkg, ok in (
            ("torch (CUDA)", torch_installed),
            ("pytorch_lightning", lightning_installed),
            ("piper_train", piper_train_installed),
        )
        if not ok
    ]
    if missing_stack:
        blocking_reasons.append(
            "Training stack packages (" + ", ".join(missing_stack) + ") are intentionally absent from this "
            "lightweight offline inference runtime. Export your prepared dataset bundle to a dedicated GPU training machine."
        )

    can_train_locally = len(blocking_reasons) == 0
    if can_train_locally:
        hardware_tier: Literal["gpu_ready", "unsupported_cpu_only", "insufficient_vram"] = "gpu_ready"
        summary = f"Hardware ready for local fine-tuning ({gpu_name}, {vram_gb:.1f} GB VRAM, {total_ram_gb:.1f} GB RAM)."
    elif cuda_available:
        hardware_tier = "insufficient_vram"
        summary = f"Separate GPU machine required ({gpu_name} has insufficient VRAM or missing training stack)."
    else:
        hardware_tier = "unsupported_cpu_only"
        summary = (
            "Local fine-tuning blocked: CPU-only / integrated graphics detected. "
            "Prepare and validate datasets locally, then export the bundle to a dedicated NVIDIA CUDA GPU machine."
        )

    recommended_machine = (
        "Dedicated Linux/Windows GPU workstation or cloud instance with NVIDIA RTX 3060/4060+ "
        "(8-24 GB VRAM), >= 16-32 GB system RAM, CUDA PyTorch, and piper-tts[train]. "
        "After training finishes, import the resulting .onnx + .onnx.json back here to test and activate offline."
    )

    return TrainingHardwareReport(
        can_train_locally=can_train_locally,
        can_prepare_dataset=True,
        can_export_bundle=True,
        hardware_tier=hardware_tier,
        os_name=platform.platform(),
        cpu_count=cpu_count,
        total_ram_gb=total_ram_gb,
        available_ram_gb=avail_ram_gb,
        cuda_available=cuda_available,
        gpu_name=gpu_name,
        vram_gb=vram_gb,
        torch_installed=torch_installed,
        piper_train_installed=piper_train_installed,
        blocking_reasons=blocking_reasons,
        recommended_machine=recommended_machine,
        summary=summary,
    )


@dataclass
class ClipValidationResult:
    clip_id: str
    filename: str
    transcript: str
    valid: bool
    sample_rate: int
    channels: int
    sample_width_bytes: int
    duration_sec: float
    peak_amplitude: int
    rms_level: float
    clipped_ratio: float
    estimated_snr_db: float
    issues: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)


def validate_wav_recording(
    clip_id: str,
    filename: str,
    wav_bytes: bytes,
    transcript: str,
    target_sample_rate: int = 22050,
) -> ClipValidationResult:
    """Validate WAV container, PCM format, duration, clipping, SNR/silence, and transcript alignment."""
    issues: list[str] = []
    warnings: list[str] = []

    if len(wav_bytes) < 44 or wav_bytes[:4] != b"RIFF" or wav_bytes[8:12] != b"WAVE":
        return ClipValidationResult(
            clip_id=clip_id,
            filename=filename,
            transcript=transcript,
            valid=False,
            sample_rate=0,
            channels=0,
            sample_width_bytes=0,
            duration_sec=0.0,
            peak_amplitude=0,
            rms_level=0.0,
            clipped_ratio=0.0,
            estimated_snr_db=0.0,
            issues=["Invalid or corrupted RIFF/WAVE recording header."],
        )

    try:
        with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
            channels = wf.getnchannels()
            sampwidth = wf.getsampwidth()
            sample_rate = wf.getframerate()
            nframes = wf.getnframes()
            raw_frames = wf.readframes(nframes)
    except Exception as exc:
        return ClipValidationResult(
            clip_id=clip_id,
            filename=filename,
            transcript=transcript,
            valid=False,
            sample_rate=0,
            channels=0,
            sample_width_bytes=0,
            duration_sec=0.0,
            peak_amplitude=0,
            rms_level=0.0,
            clipped_ratio=0.0,
            estimated_snr_db=0.0,
            issues=[f"Unreadable WAV recording: {exc}"],
        )

    if sample_rate < MIN_SAMPLE_RATE_HZ:
        issues.append(
            f"Sample rate {sample_rate} Hz is below minimum {MIN_SAMPLE_RATE_HZ} Hz required for clear voice training."
        )
    elif sample_rate != target_sample_rate:
        warnings.append(
            f"Sample rate {sample_rate} Hz differs from base model rate {target_sample_rate} Hz (resampling recommended)."
        )

    if channels < 1:
        issues.append("WAV has 0 audio channels.")
    elif channels > 1:
        warnings.append(f"Stereo ({channels} channels) recording should be downmixed to mono for training.")

    if sampwidth != 2:
        issues.append(f"Expected 16-bit PCM WAV (sample width 2 bytes), got {sampwidth * 8}-bit.")

    duration_sec = round(nframes / float(sample_rate or 1), 3) if sample_rate > 0 else 0.0
    if duration_sec < MIN_CLIP_DURATION_SEC:
        issues.append(f"Clip duration {duration_sec:.2f}s is too short (< {MIN_CLIP_DURATION_SEC}s).")
    elif duration_sec > MAX_CLIP_DURATION_SEC:
        issues.append(f"Clip duration {duration_sec:.2f}s exceeds {MAX_CLIP_DURATION_SEC:.0f}s maximum chunk length.")

    peak = 0
    rms = 0.0
    clipped_ratio = 0.0
    snr_db = 0.0

    if sampwidth == 2 and len(raw_frames) >= 2:
        samples = np.frombuffer(raw_frames, dtype=np.int16)
        if channels > 1 and samples.size >= channels:
            samples = samples.reshape(-1, channels).mean(axis=1).astype(np.int16)
        abs_samples = np.abs(samples.astype(np.int32))
        peak = int(np.max(abs_samples)) if abs_samples.size else 0
        rms = float(np.sqrt(np.mean(np.square(samples.astype(np.float64))))) if samples.size else 0.0
        clipped_count = int(np.sum(abs_samples >= 32760))
        clipped_ratio = round(clipped_count / float(max(1, samples.size)), 4)

        if peak < 500 or rms < 120.0:
            issues.append("Recording is silent or too quiet (RMS below speech threshold).")
        if clipped_ratio > 0.005:
            issues.append(
                f"Audio exhibits distortion/clipping ({clipped_ratio * 100:.2f}% clipped samples)."
            )
        elif clipped_ratio > 0.001:
            warnings.append("Minor peak clipping detected; reduce microphone gain slightly.")

        # Frame-level SNR estimate (50ms windows)
        win = max(160, int((sample_rate or 22050) * 0.05))
        if samples.size >= win * 4:
            trimmed = samples[: (samples.size // win) * win].reshape(-1, win).astype(np.float64)
            frame_rms = np.sqrt(np.mean(trimmed * trimmed, axis=1))
            noise_floor = max(1.0, float(np.percentile(frame_rms, 10)))
            speech_level = max(noise_floor, float(np.percentile(frame_rms, 85)))
            snr_db = round(20.0 * math.log10(speech_level / noise_floor), 1)
            if snr_db < 12.0:
                warnings.append(f"High background noise estimated (SNR ~{snr_db:.1f} dB; >= 18 dB recommended).")

    clean_tx = (transcript or "").strip()
    if not clean_tx:
        issues.append("Missing transcript for WAV recording.")
    elif not any(ch.isalnum() for ch in clean_tx):
        issues.append("Transcript contains no pronounceable words or letters.")
    elif duration_sec >= 1.5:
        chars_per_sec = len(clean_tx) / duration_sec
        if chars_per_sec < 3.0 or chars_per_sec > 42.0:
            issues.append(
                f"Transcript/audio duration mismatch ({len(clean_tx)} chars across {duration_sec:.2f}s = "
                f"{chars_per_sec:.1f} chars/s; expected 3-42 chars/s)."
            )

    return ClipValidationResult(
        clip_id=clip_id,
        filename=filename,
        transcript=clean_tx,
        valid=len(issues) == 0,
        sample_rate=sample_rate,
        channels=channels,
        sample_width_bytes=sampwidth,
        duration_sec=duration_sec,
        peak_amplitude=peak,
        rms_level=round(rms, 1),
        clipped_ratio=clipped_ratio,
        estimated_snr_db=snr_db,
        issues=issues,
        warnings=warnings,
    )


def verify_consent_and_license(
    speaker_name: str,
    speaker_consent_confirmed: bool,
    consent_statement: str,
    dataset_license: str,
    base_model_license: str,
    license_verified_confirmed: bool,
) -> dict[str, Any]:
    """Enforce explicit speaker consent and approved open/self-recorded licensing."""
    if not speaker_consent_confirmed:
        raise TTSInputError("Explicit speaker consent confirmation is required before preparing or training a voice.")
    clean_speaker = (speaker_name or "").strip()
    if not clean_speaker:
        raise TTSInputError("Speaker name is required on the consent attestation.")
    clean_stmt = (consent_statement or "").strip()
    if len(clean_stmt) < 20:
        raise TTSInputError(
            "Consent statement must explicitly attest speaker permission (at least 20 characters)."
        )
    if not license_verified_confirmed:
        raise TTSInputError("You must confirm dataset and base model licensing compliance.")

    ds_lic = (dataset_license or "").strip()
    bm_lic = (base_model_license or "").strip()
    if ds_lic not in APPROVED_DATASET_LICENSES:
        raise TTSInputError(
            f"Unsupported or unverified dataset license '{ds_lic}'. Approved: {', '.join(sorted(APPROVED_DATASET_LICENSES))}."
        )
    if bm_lic not in APPROVED_BASE_MODEL_LICENSES:
        raise TTSInputError(
            f"Unsupported or unverified base model license '{bm_lic}'. Approved: {', '.join(sorted(APPROVED_BASE_MODEL_LICENSES))}."
        )

    return {
        "speaker_name": clean_speaker,
        "speaker_consent_confirmed": True,
        "consent_statement": clean_stmt,
        "dataset_license": ds_lic,
        "base_model_license": bm_lic,
        "license_verified_confirmed": True,
        "recorded_at_utc": datetime.now(timezone.utc).isoformat(),
    }


@dataclass
class TrainingJobStatus:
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


class VoiceTrainingManager:
    """Manages local voice dataset preparation, validation, splits, fine-tuning gates, and staged voice activation."""

    def __init__(
        self,
        training_root: Path,
        models_dir: Path,
        voice_cache: Optional[VoiceModelCache] = None,
        hardware_probe: Optional[Callable[[], TrainingHardwareReport]] = None,
    ) -> None:
        self.training_root = Path(training_root).resolve()
        self.models_dir = Path(models_dir).resolve()
        self.staged_dir = (self.models_dir / ".staged").resolve()
        self.voice_cache = voice_cache
        self._hardware_probe = hardware_probe or assess_training_hardware
        self._lock = threading.Lock()
        self._jobs: dict[str, TrainingJobStatus] = {}

    @staticmethod
    def _validate_project_id(project_id: str) -> str:
        cleaned = (project_id or "").strip()
        if not cleaned or ".." in cleaned or "/" in cleaned or "\\" in cleaned or not _SAFE_PROJECT_ID_RE.match(cleaned):
            raise TTSInputError(
                "Invalid project ID: must contain 2-64 letters, digits, '.', '_', or '-'."
            )
        return cleaned

    def _project_dir(self, project_id: str) -> Path:
        pid = self._validate_project_id(project_id)
        pdir = (self.training_root / pid).resolve()
        if not pdir.is_relative_to(self.training_root):
            raise TTSInputError("Invalid project path.")
        return pdir

    def _read_project_meta(self, project_id: str) -> dict[str, Any]:
        pdir = self._project_dir(project_id)
        meta_path = pdir / "project.json"
        if not meta_path.is_file():
            raise TTSModelNotFoundError(f"Training project '{project_id}' was not found.")
        return json.loads(meta_path.read_text(encoding="utf-8"))

    @staticmethod
    def _atomic_write_text(target_path: Path, content: str) -> None:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=str(target_path.parent),
            prefix=f".{target_path.stem}.",
            suffix=".tmp",
            delete=False,
        ) as tmp:
            tmp.write(content)
            tmp_path = Path(tmp.name)
        os.replace(tmp_path, target_path)

    @classmethod
    def _atomic_write_json(cls, target_path: Path, payload: dict[str, Any]) -> None:
        cls._atomic_write_text(target_path, json.dumps(payload, indent=2))

    def _write_project_meta(self, project_id: str, meta: dict[str, Any]) -> None:
        pdir = self._project_dir(project_id)
        self._atomic_write_json(pdir / "project.json", meta)

    def create_project(
        self,
        project_id: str,
        speaker_name: str,
        base_voice_id: str,
        language_code: str = "en_US",
    ) -> dict[str, Any]:
        pid = self._validate_project_id(project_id)
        pdir = self._project_dir(pid)
        if pdir.exists():
            raise TTSInputError(f"Training project '{pid}' already exists.")

        clean_base = validate_voice_id_format(base_voice_id)
        base_report = validate_voice_files(self.models_dir, clean_base, check_session=False)
        if not base_report.valid:
            raise TTSConfigurationError(
                f"Base Piper voice '{clean_base}' is missing or incompatible for fine-tuning: {base_report.summary}"
            )

        pdir.mkdir(parents=True, exist_ok=True)
        (pdir / "wavs").mkdir(parents=True, exist_ok=True)

        meta = {
            "project_id": pid,
            "speaker_name": (speaker_name or "").strip() or pid,
            "base_voice_id": clean_base,
            "base_model_version": base_report.model_version,
            "target_sample_rate": base_report.sample_rate or 22050,
            "language_code": (language_code or base_report.language_code or "en_US").strip(),
            "created_at_utc": datetime.now(timezone.utc).isoformat(),
            "consent": None,
            "clips": {},
            "missing_audio_transcripts": [],
            "train_count": 0,
            "val_count": 0,
            "split_ready": False,
        }
        self._write_project_meta(pid, meta)
        return self.get_project_summary(pid)

    def list_projects(self) -> list[dict[str, Any]]:
        if not self.training_root.is_dir():
            return []
        items: list[dict[str, Any]] = []
        for child in sorted(self.training_root.iterdir()):
            if child.is_dir() and (child / "project.json").is_file():
                try:
                    items.append(self.get_project_summary(child.name))
                except Exception:
                    continue
        return items

    def get_project_summary(self, project_id: str) -> dict[str, Any]:
        meta = self._read_project_meta(project_id)
        clips = list((meta.get("clips") or {}).values())
        valid_clips = [c for c in clips if c.get("valid")]
        invalid_clips = [c for c in clips if not c.get("valid")]
        total_dur = round(sum(float(c.get("duration_sec", 0.0)) for c in valid_clips), 2)
        return {
            "project_id": meta["project_id"],
            "speaker_name": meta["speaker_name"],
            "base_voice_id": meta["base_voice_id"],
            "base_model_version": meta.get("base_model_version", ""),
            "target_sample_rate": meta["target_sample_rate"],
            "language_code": meta["language_code"],
            "consent_verified": bool(meta.get("consent") and meta["consent"].get("speaker_consent_confirmed")),
            "license_verified": bool(meta.get("consent") and meta["consent"].get("license_verified_confirmed")),
            "consent": meta.get("consent"),
            "total_clips": len(clips),
            "valid_clips": len(valid_clips),
            "invalid_clips": len(invalid_clips),
            "total_valid_duration_sec": total_dur,
            "missing_audio_transcripts": meta.get("missing_audio_transcripts", []),
            "train_count": meta.get("train_count", 0),
            "val_count": meta.get("val_count", 0),
            "split_ready": bool(meta.get("split_ready")),
            "clips": clips,
        }

    def set_consent_and_license(
        self,
        project_id: str,
        speaker_name: str,
        speaker_consent_confirmed: bool,
        consent_statement: str,
        dataset_license: str,
        base_model_license: str,
        license_verified_confirmed: bool,
    ) -> dict[str, Any]:
        meta = self._read_project_meta(project_id)
        consent_record = verify_consent_and_license(
            speaker_name=speaker_name,
            speaker_consent_confirmed=speaker_consent_confirmed,
            consent_statement=consent_statement,
            dataset_license=dataset_license,
            base_model_license=base_model_license,
            license_verified_confirmed=license_verified_confirmed,
        )
        pdir = self._project_dir(project_id)
        self._atomic_write_json(pdir / "consent_and_license.json", consent_record)
        meta["consent"] = consent_record
        meta["speaker_name"] = consent_record["speaker_name"]
        self._write_project_meta(project_id, meta)
        return self.get_project_summary(project_id)

    def import_recordings(
        self,
        project_id: str,
        recordings: list[dict[str, Any]],
        metadata_csv_text: Optional[str] = None,
    ) -> dict[str, Any]:
        """
        Import WAV clips (`clip_id`, `filename`, `wav_base64`, `transcript`) and optional LJSpeech `metadata.csv`.
        Validates WAV audio quality and detects missing/mismatched transcripts cleanly.
        """
        meta = self._read_project_meta(project_id)
        pdir = self._project_dir(project_id)
        wavs_dir = (pdir / "wavs").resolve()
        wavs_dir.mkdir(parents=True, exist_ok=True)
        target_sr = int(meta.get("target_sample_rate", 22050))

        csv_transcripts: dict[str, str] = {}
        if metadata_csv_text:
            for raw_line in metadata_csv_text.splitlines():
                line = raw_line.strip()
                if not line:
                    continue
                parts = line.split("|")
                cid = Path(parts[0].strip()).stem
                tx = parts[-1].strip() if len(parts) >= 2 else ""
                if cid and _SAFE_CLIP_ID_RE.match(cid):
                    csv_transcripts[cid] = tx

        clips_map: dict[str, dict[str, Any]] = dict(meta.get("clips") or {})

        for item in recordings:
            raw_name = str(item.get("filename") or item.get("clip_id") or "").strip()
            cid = Path(raw_name).stem
            if not cid or ".." in cid or not _SAFE_CLIP_ID_RE.match(cid):
                raise TTSInputError(f"Invalid recording clip identifier '{raw_name}'.")

            b64 = str(item.get("wav_base64") or "").strip()
            try:
                wav_bytes = base64.b64decode(b64, validate=True)
            except Exception as exc:
                raise TTSInputError(f"Recording '{cid}' does not contain valid base64 WAV data.") from exc

            wav_path = (wavs_dir / f"{cid}.wav").resolve()
            if not wav_path.is_relative_to(wavs_dir):
                raise TTSInputError("Invalid WAV target path.")

            tx = str(item.get("transcript") if item.get("transcript") is not None else csv_transcripts.get(cid, ""))
            val = validate_wav_recording(
                clip_id=cid,
                filename=f"{cid}.wav",
                wav_bytes=wav_bytes,
                transcript=tx,
                target_sample_rate=target_sr,
            )
            wav_path.write_bytes(wav_bytes)
            clips_map[cid] = asdict(val)

        # Update any existing WAVs whose transcripts came from metadata.csv in this import
        for cid, tx in csv_transcripts.items():
            if cid in clips_map and not any(Path(str(r.get("filename") or r.get("clip_id") or "")).stem == cid for r in recordings):
                wav_path = wavs_dir / f"{cid}.wav"
                if wav_path.is_file():
                    val = validate_wav_recording(
                        clip_id=cid,
                        filename=f"{cid}.wav",
                        wav_bytes=wav_path.read_bytes(),
                        transcript=tx,
                        target_sample_rate=target_sr,
                    )
                    clips_map[cid] = asdict(val)

        missing_audio = sorted(cid for cid in csv_transcripts if cid not in clips_map)
        meta["clips"] = clips_map
        meta["missing_audio_transcripts"] = missing_audio
        meta["split_ready"] = False
        self._write_project_meta(project_id, meta)
        return self.get_project_summary(project_id)

    def validate_dataset(self, project_id: str) -> dict[str, Any]:
        """Re-validate every WAV file & transcript pair in the project directory."""
        meta = self._read_project_meta(project_id)
        pdir = self._project_dir(project_id)
        wavs_dir = pdir / "wavs"
        target_sr = int(meta.get("target_sample_rate", 22050))

        seen_texts: dict[str, str] = {}
        updated: dict[str, dict[str, Any]] = {}
        for cid, entry in sorted((meta.get("clips") or {}).items()):
            wav_path = wavs_dir / f"{cid}.wav"
            tx = str(entry.get("transcript") or "")
            if not wav_path.is_file():
                updated[cid] = {
                    **entry,
                    "valid": False,
                    "issues": ["Audio file missing from project wavs directory."],
                }
                continue
            val = validate_wav_recording(
                clip_id=cid,
                filename=f"{cid}.wav",
                wav_bytes=wav_path.read_bytes(),
                transcript=tx,
                target_sample_rate=target_sr,
            )
            norm_tx = tx.strip().lower()
            if norm_tx and norm_tx in seen_texts:
                val.warnings.append(f"Duplicate transcript also used by '{seen_texts[norm_tx]}'.")
            elif norm_tx:
                seen_texts[norm_tx] = cid
            updated[cid] = asdict(val)

        meta["clips"] = updated
        self._write_project_meta(project_id, meta)
        return self.get_project_summary(project_id)

    def split_dataset(
        self,
        project_id: str,
        train_ratio: float = 0.85,
        seed: int = 42,
    ) -> dict[str, Any]:
        """Deterministically split validated clips into LJSpeech metadata_train.csv and metadata_val.csv."""
        if train_ratio <= 0.5 or train_ratio >= 0.99:
            raise TTSInputError("train_ratio must be between 0.51 and 0.98.")

        summary = self.validate_dataset(project_id)
        meta = self._read_project_meta(project_id)
        pdir = self._project_dir(project_id)

        if summary["missing_audio_transcripts"]:
            raise TTSInputError(
                "Dataset contains transcripts with missing WAV files: "
                + ", ".join(summary["missing_audio_transcripts"][:5])
            )

        valid_clips = [c for c in (meta.get("clips") or {}).values() if c.get("valid")]
        if len(valid_clips) < 2:
            raise TTSInputError(
                "At least 2 valid WAV+transcript recordings are required to build a train/validation split."
            )

        ordered = sorted(valid_clips, key=lambda c: str(c["clip_id"]))
        rng = random.Random(seed)
        rng.shuffle(ordered)

        val_count = max(1, int(round(len(ordered) * (1.0 - train_ratio))))
        if val_count >= len(ordered):
            val_count = 1
        train_items = ordered[val_count:]
        val_items = ordered[:val_count]

        def _write_csv(path: Path, items: list[dict[str, Any]]) -> None:
            buf = io.StringIO()
            writer = csv.writer(buf, delimiter="|", lineterminator="\n", quoting=csv.QUOTE_MINIMAL)
            for item in items:
                clean_transcript = re.sub(r"[\r\n\x00]+", " ", str(item["transcript"])).strip()
                writer.writerow([item["clip_id"], clean_transcript])
            self._atomic_write_text(path, buf.getvalue())

        _write_csv(pdir / "metadata_train.csv", train_items)
        _write_csv(pdir / "metadata_val.csv", val_items)

        meta["train_count"] = len(train_items)
        meta["val_count"] = len(val_items)
        meta["split_ready"] = True
        self._write_project_meta(project_id, meta)
        return self.get_project_summary(project_id)

    def export_training_bundle(self, project_id: str) -> bytes:
        """
        Package consent/license attestation, validated WAVs, train/val CSV manifests, base config,
        and GPU training scripts into a portable zip archive for external CUDA machines.
        """
        summary = self.get_project_summary(project_id)
        if not summary["consent_verified"] or not summary["license_verified"]:
            raise TTSInputError("Record explicit speaker consent and verified licensing before exporting.")
        if not summary["split_ready"]:
            raise TTSInputError("Generate the train/validation split before exporting the training bundle.")

        pdir = self._project_dir(project_id)
        base_voice = summary["base_voice_id"]
        base_cfg = self.models_dir / f"{base_voice}.onnx.json"

        sh_script = (
            "#!/usr/bin/env bash\n"
            "set -euo pipefail\n"
            f"# Run on a dedicated NVIDIA CUDA GPU machine (>= 8 GB VRAM) with piper-tts[train]\n"
            f"python3 -m piper.train fit \\\n"
            f"  --data.voice_name \"{project_id}\" \\\n"
            f"  --data.csv_path ./metadata_train.csv \\\n"
            f"  --data.audio_dir ./wavs \\\n"
            f"  --model.sample_rate {summary['target_sample_rate']} \\\n"
            f"  --trainer.accelerator gpu --trainer.devices 1 --trainer.max_epochs 50\n"
        )

        buf = io.BytesIO()
        with zipfile.ZipFile(buf, mode="w", compression=zipfile.ZIP_DEFLATED) as zf:
            for fname in ("project.json", "consent_and_license.json", "metadata_train.csv", "metadata_val.csv"):
                fpath = pdir / fname
                if fpath.is_file():
                    zf.write(fpath, arcname=fname)
            if base_cfg.is_file():
                zf.write(base_cfg, arcname="base_model.onnx.json")
            zf.writestr("train_on_gpu.sh", sh_script)

            wavs_dir = pdir / "wavs"
            for clip in summary["clips"]:
                if clip.get("valid"):
                    wf = wavs_dir / f"{clip['clip_id']}.wav"
                    if wf.is_file():
                        zf.write(wf, arcname=f"wavs/{clip['clip_id']}.wav")
        return buf.getvalue()

    def start_finetuning(
        self,
        project_id: str,
        output_voice_id: str,
        epochs: int = 25,
        batch_size: int = 8,
        trainer_runner: Optional[Callable[[dict[str, Any], Callable[[int, int, float], None]], tuple[bytes, bytes]]] = None,
    ) -> TrainingJobStatus:
        """
        Enforce consent, licensing, dataset validation, split readiness, AND hardware compatibility
        before launching fine-tuning. Never attempts expensive training on unsupported hardware.
        """
        summary = self.get_project_summary(project_id)
        if not summary["consent_verified"] or not summary["license_verified"]:
            raise TTSInputError("Explicit speaker consent and verified licensing are required before training.")
        if not summary["split_ready"] or summary["train_count"] < 1 or summary["val_count"] < 1:
            raise TTSInputError("Split the validated dataset into train and validation sets before training.")
        if summary["invalid_clips"] > 0 or summary["missing_audio_transcripts"]:
            raise TTSInputError(
                "Resolve invalid audio recordings or missing/mismatched transcripts before starting training."
            )

        clean_out_id = validate_voice_id_format(output_voice_id)

        hw = self._hardware_probe()
        if not hw.can_train_locally:
            raise TTSConfigurationError(
                "Hardware incompatible for local fine-tuning: " + " ".join(hw.blocking_reasons)
                + f" Recommended environment: {hw.recommended_machine}"
            )

        job_id = uuid.uuid4().hex
        job = TrainingJobStatus(
            job_id=job_id,
            project_id=project_id,
            status="queued",
            progress_pct=0.0,
            current_epoch=0,
            total_epochs=epochs,
            step=0,
            output_voice_id=clean_out_id,
        )
        with self._lock:
            self._jobs[job_id] = job

        pdir = self._project_dir(project_id)

        def _worker() -> None:
            with self._lock:
                job.status = "running"

            def _on_progress(epoch: int, step: int, loss: float) -> None:
                with self._lock:
                    job.current_epoch = epoch
                    job.step = step
                    job.loss = round(loss, 4)
                    job.progress_pct = round(min(99.0, (epoch / max(1, epochs)) * 100.0), 1)

            try:
                if trainer_runner is None:
                    raise TTSConfigurationError(
                        "Direct in-process PyTorch trainer is not configured; run the exported bundle with piper.train."
                    )
                onnx_bytes, cfg_bytes = trainer_runner(
                    {
                        "project_id": project_id,
                        "project_dir": pdir,
                        "output_voice_id": clean_out_id,
                        "epochs": epochs,
                        "batch_size": batch_size,
                        "base_voice_id": summary["base_voice_id"],
                    },
                    _on_progress,
                )
                staged = self.save_staged_trained_model(clean_out_id, onnx_bytes, cfg_bytes)
                if not staged["valid"]:
                    raise TTSConfigurationError("Trained model failed validation before staging.")
                with self._lock:
                    job.status = "completed"
                    job.current_epoch = epochs
                    job.progress_pct = 100.0
            except Exception as exc:
                with self._lock:
                    job.status = "failed"
                    job.error = sanitize_public_error(str(exc), "Fine-tuning job failed.")

        thread = threading.Thread(
            target=_worker,
            name=f"piper-train-{project_id}",
            daemon=True,
        )
        thread.start()
        return job

    def get_training_job(self, job_id: str) -> Optional[TrainingJobStatus]:
        with self._lock:
            return self._jobs.get(job_id)

    def save_staged_trained_model(
        self,
        voice_id: str,
        onnx_bytes: bytes,
        config_bytes: bytes,
    ) -> dict[str, Any]:
        """Validate and save a trained candidate model locally inside `.staged` for testing before activation."""
        clean_id = validate_voice_id_format(voice_id)
        self.staged_dir.mkdir(parents=True, exist_ok=True)
        staging_tmp = self.staged_dir / f".tmp-{uuid.uuid4().hex}"
        staging_tmp.mkdir(parents=True, exist_ok=True)
        try:
            (staging_tmp / f"{clean_id}.onnx").write_bytes(onnx_bytes)
            (staging_tmp / f"{clean_id}.onnx.json").write_bytes(config_bytes)
            report = validate_voice_files(staging_tmp, clean_id, check_session=True)
            if not report.valid:
                raise TTSConfigurationError(
                    f"Trained voice '{clean_id}' failed validation: {'; '.join(report.errors)}"
                )
            os.replace(staging_tmp / f"{clean_id}.onnx", self.staged_dir / f"{clean_id}.onnx")
            os.replace(staging_tmp / f"{clean_id}.onnx.json", self.staged_dir / f"{clean_id}.onnx.json")
            verified = validate_voice_files(self.staged_dir, clean_id, check_session=False)
            return verified.__dict__
        finally:
            shutil.rmtree(staging_tmp, ignore_errors=True)

    def list_staged_models(self) -> list[dict[str, Any]]:
        if not self.staged_dir.is_dir():
            return []
        results: list[dict[str, Any]] = []
        for onnx_file in sorted(self.staged_dir.glob("*.onnx")):
            vid = onnx_file.stem
            if vid.startswith("."):
                continue
            try:
                report = validate_voice_files(self.staged_dir, vid, check_session=False)
                results.append(report.__dict__)
            except Exception:
                continue
        return results

    def _staged_voice_paths(self, voice_id: str) -> tuple[str, Path, Path]:
        """Resolve validated staged ONNX and config paths confined to `self.staged_dir`."""
        clean_id = validate_voice_id_format(voice_id)
        onnx_path = (self.staged_dir / f"{clean_id}.onnx").resolve()
        cfg_path = (self.staged_dir / f"{clean_id}.onnx.json").resolve()
        if (
            not onnx_path.is_relative_to(self.staged_dir)
            or not cfg_path.is_relative_to(self.staged_dir)
        ):
            raise TTSInputError("Invalid staged voice path.")
        if not onnx_path.is_file() or not cfg_path.is_file():
            raise TTSModelNotFoundError(f"Staged trained voice '{clean_id}' not found.")
        return clean_id, onnx_path, cfg_path

    def preview_staged_voice(
        self,
        voice_id: str,
        text: str,
        speed: float = 1.0,
    ) -> tuple[bytes, int, float]:
        """Synthesize test WAV audio from a staged trained model BEFORE activating it into live voices."""
        _clean_id, onnx_path, cfg_path = self._staged_voice_paths(voice_id)

        local_cache = VoiceModelCache(max_cached_models=1)
        try:
            engine = OfflinePiperEngine(
                model_path=onnx_path,
                config_path=cfg_path,
                cache=local_cache,
            )
            wav_bytes, res = engine.synthesize_to_bytes(text=text, speed=speed, use_cache=False)
            return wav_bytes, res.sample_rate, res.audio_duration_sec
        finally:
            local_cache.clear()

    def activate_staged_voice(self, voice_id: str) -> dict[str, Any]:
        """Promote a tested staged trained voice into the live local `models_dir`."""
        clean_id, onnx_src, cfg_src = self._staged_voice_paths(voice_id)

        report = validate_voice_files(self.staged_dir, clean_id, check_session=True)
        if not report.valid:
            raise TTSConfigurationError(
                f"Cannot activate '{clean_id}': validation failed ({'; '.join(report.errors)})."
            )

        self.models_dir.mkdir(parents=True, exist_ok=True)
        os.replace(onnx_src, self.models_dir / f"{clean_id}.onnx")
        os.replace(cfg_src, self.models_dir / f"{clean_id}.onnx.json")
        invalidate_voice_list_cache(self.models_dir)
        return validate_voice_files(self.models_dir, clean_id, check_session=False).__dict__
