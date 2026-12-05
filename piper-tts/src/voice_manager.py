"""Local Piper voice lifecycle manager: catalog, atomic installation, validation, removal, and preferences."""

from __future__ import annotations

import json
import os
import re
import shutil
import tempfile
import threading
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Optional

import onnxruntime as ort
from piper.config import PiperConfig
from piper.download_voices import VOICES_JSON, VOICE_PATTERN, download_voice
from piper.phonemize_espeak import ESPEAK_DATA_DIR

try:
    from .errors import (
        TTSBusyError,
        TTSConfigurationError,
        TTSInputError,
        TTSModelNotFoundError,
        TTSSynthesisError,
        sanitize_public_error,
    )
    from .model_cache import (
        VoiceModelCache,
        _ort_cache_paths,
        compute_model_version,
        inspect_local_models,
        invalidate_voice_list_cache,
    )
except ImportError:
    from errors import (
        TTSBusyError,
        TTSConfigurationError,
        TTSInputError,
        TTSModelNotFoundError,
        TTSSynthesisError,
        sanitize_public_error,
    )
    from model_cache import (
        VoiceModelCache,
        _ort_cache_paths,
        compute_model_version,
        inspect_local_models,
        invalidate_voice_list_cache,
    )

_SAFE_VOICE_RE = re.compile(r"^[A-Za-z0-9_.-]{1,80}$")

# Offline-available curated catalog of verified Piper voices so browsing works offline.
CURATED_VOICE_CATALOG: list[dict[str, Any]] = [
    {
        "id": "en_US-lessac-medium",
        "name": "Lessac",
        "language_code": "en_US",
        "language_name": "English",
        "accent": "United States",
        "quality": "medium",
        "sample_rate": 22050,
        "num_speakers": 1,
        "estimated_size_mb": 60.4,
        "description": "Balanced, clear American English narration voice (recommended default).",
    },
    {
        "id": "en_US-amy-medium",
        "name": "Amy",
        "language_code": "en_US",
        "language_name": "English",
        "accent": "United States",
        "quality": "medium",
        "sample_rate": 22050,
        "num_speakers": 1,
        "estimated_size_mb": 60.4,
        "description": "Warm, articulate American English female voice.",
    },
    {
        "id": "en_US-ryan-medium",
        "name": "Ryan",
        "language_code": "en_US",
        "language_name": "English",
        "accent": "United States",
        "quality": "medium",
        "sample_rate": 22050,
        "num_speakers": 1,
        "estimated_size_mb": 60.4,
        "description": "Natural American English male voice suited for technical reading.",
    },
    {
        "id": "en_US-lessac-high",
        "name": "Lessac High",
        "language_code": "en_US",
        "language_name": "English",
        "accent": "United States",
        "quality": "high",
        "sample_rate": 22050,
        "num_speakers": 1,
        "estimated_size_mb": 108.0,
        "description": "High-fidelity American English studio voice (~2x model size).",
    },
    {
        "id": "en_US-ryan-high",
        "name": "Ryan High",
        "language_code": "en_US",
        "language_name": "English",
        "accent": "United States",
        "quality": "high",
        "sample_rate": 22050,
        "num_speakers": 1,
        "estimated_size_mb": 108.0,
        "description": "High-fidelity American English male studio voice.",
    },
    {
        "id": "en_GB-cori-high",
        "name": "Cori High",
        "language_code": "en_GB",
        "language_name": "English",
        "accent": "United Kingdom",
        "quality": "high",
        "sample_rate": 22050,
        "num_speakers": 1,
        "estimated_size_mb": 108.0,
        "description": "High-fidelity British English studio narration voice.",
    },
    {
        "id": "en_GB-alba-medium",
        "name": "Alba",
        "language_code": "en_GB",
        "language_name": "English",
        "accent": "United Kingdom",
        "quality": "medium",
        "sample_rate": 22050,
        "num_speakers": 1,
        "estimated_size_mb": 60.4,
        "description": "Clear British / Scottish English narration voice.",
    },
    {
        "id": "en_GB-alan-medium",
        "name": "Alan",
        "language_code": "en_GB",
        "language_name": "English",
        "accent": "United Kingdom",
        "quality": "medium",
        "sample_rate": 22050,
        "num_speakers": 1,
        "estimated_size_mb": 60.4,
        "description": "Calm British English male voice.",
    },
    {
        "id": "en_GB-cori-medium",
        "name": "Cori",
        "language_code": "en_GB",
        "language_name": "English",
        "accent": "United Kingdom",
        "quality": "medium",
        "sample_rate": 22050,
        "num_speakers": 1,
        "estimated_size_mb": 60.4,
        "description": "Expressive British English voice.",
    },
    {
        "id": "de_DE-thorsten-medium",
        "name": "Thorsten",
        "language_code": "de_DE",
        "language_name": "German",
        "accent": "Germany",
        "quality": "medium",
        "sample_rate": 22050,
        "num_speakers": 1,
        "estimated_size_mb": 60.4,
        "description": "Natural German male voice.",
    },
    {
        "id": "es_ES-davefx-medium",
        "name": "Davefx",
        "language_code": "es_ES",
        "language_name": "Spanish",
        "accent": "Spain",
        "quality": "medium",
        "sample_rate": 22050,
        "num_speakers": 1,
        "estimated_size_mb": 60.4,
        "description": "Clear Castilian Spanish male voice.",
    },
    {
        "id": "fr_FR-siwis-medium",
        "name": "Siwis",
        "language_code": "fr_FR",
        "language_name": "French",
        "accent": "France",
        "quality": "medium",
        "sample_rate": 22050,
        "num_speakers": 1,
        "estimated_size_mb": 60.4,
        "description": "Clear French narration voice.",
    },
]


@dataclass(frozen=True)
class VoiceValidationReport:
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


class VoicePreferencesStore:
    """Thread-safe atomic JSON store for local Piper voice defaults & provider settings."""

    def __init__(self, prefs_path: Path, fallback_default_voice: str = "en_US-lessac-medium") -> None:
        self._path = Path(prefs_path).resolve()
        self._fallback_default = fallback_default_voice
        self._lock = threading.Lock()

    def load(self) -> dict[str, Any]:
        with self._lock:
            if not self._path.is_file():
                return {
                    "primary_provider": "piper",
                    "default_voice": self._fallback_default,
                }
            try:
                raw = json.loads(self._path.read_text(encoding="utf-8"))
                if not isinstance(raw, dict):
                    raise ValueError("Invalid preferences root.")
                voice = str(raw.get("default_voice") or "").strip()
                return {
                    "primary_provider": "piper",
                    "default_voice": voice if _SAFE_VOICE_RE.match(voice) else self._fallback_default,
                }
            except Exception:
                return {
                    "primary_provider": "piper",
                    "default_voice": self._fallback_default,
                }

    def save_default_voice(self, voice_id: str) -> dict[str, Any]:
        if not _SAFE_VOICE_RE.match(voice_id) or ".." in voice_id:
            raise TTSInputError("Invalid voice identifier.")
        payload = {
            "primary_provider": "piper",
            "default_voice": voice_id,
        }
        with self._lock:
            self._path.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding="utf-8",
                dir=str(self._path.parent),
                prefix=".voice_prefs.",
                suffix=".tmp.json",
                delete=False,
            ) as tmp:
                tmp.write(json.dumps(payload, indent=2))
                tmp_path = Path(tmp.name)
            os.replace(tmp_path, self._path)
        return payload


def validate_voice_id_format(voice_id: str, require_catalog_pattern: bool = False) -> str:
    cleaned = (voice_id or "").strip()
    if not cleaned or ".." in cleaned or "/" in cleaned or "\\" in cleaned or not _SAFE_VOICE_RE.match(cleaned):
        raise TTSInputError(
            "Invalid voice identifier: only letters, digits, '.', '_', '-' are allowed."
        )
    if require_catalog_pattern and not VOICE_PATTERN.match(cleaned):
        raise TTSInputError(
            "Voice ID must match '<lang>_<REGION>-<name>-<quality>' (e.g. 'en_US-amy-medium')."
        )
    return cleaned


def validate_voice_files(
    models_dir: Path,
    voice_id: str,
    check_session: bool = True,
) -> VoiceValidationReport:
    """Validate local .onnx weights, .onnx.json config, and ONNX Runtime CPU compatibility."""
    cleaned = validate_voice_id_format(voice_id)
    base_dir = Path(models_dir).resolve()
    onnx_path = (base_dir / f"{cleaned}.onnx").resolve()
    cfg_path = (base_dir / f"{cleaned}.onnx.json").resolve()
    if not onnx_path.is_relative_to(base_dir) or not cfg_path.is_relative_to(base_dir):
        raise TTSInputError("Invalid voice path.")

    warnings: list[str] = []
    errors: list[str] = []
    onnx_exists = onnx_path.is_file()
    cfg_exists = cfg_path.is_file()
    size_bytes = 0
    if onnx_exists:
        try:
            onnx_stat = onnx_path.stat()
            size_bytes += onnx_stat.st_size
            if onnx_stat.st_size <= 0:
                errors.append("ONNX model file is empty (0 bytes).")
        except OSError:
            errors.append("Unable to stat ONNX model file.")
    else:
        errors.append(f"Missing model binary '{cleaned}.onnx'.")

    if cfg_exists:
        try:
            size_bytes += cfg_path.stat().st_size
        except OSError:
            pass
    else:
        errors.append(f"Missing configuration JSON '{cleaned}.onnx.json'.")

    sample_rate = 0
    language_code = ""
    language_name = ""
    accent = ""
    quality = ""
    phoneme_type = "espeak"
    piper_version = ""
    model_version = ""

    if cfg_exists:
        try:
            data = json.loads(cfg_path.read_text(encoding="utf-8"))
            if not isinstance(data, dict):
                raise ValueError("Config root must be a JSON object.")
            audio = data.get("audio") or {}
            if not isinstance(audio, dict) or not isinstance(audio.get("sample_rate"), int) or audio["sample_rate"] <= 0:
                raise ValueError("Missing or invalid positive integer 'audio.sample_rate'.")
            if not isinstance(data.get("phoneme_id_map"), dict) or len(data["phoneme_id_map"]) == 0:
                raise ValueError("Missing or empty 'phoneme_id_map'.")
            PiperConfig.from_dict(data)

            sample_rate = int(audio["sample_rate"])
            quality = str(audio.get("quality") or "unknown")
            phoneme_type = str(data.get("phoneme_type") or "espeak")
            piper_version = str(data.get("piper_version") or "")
            lang = data.get("language") or {}
            espeak_cfg = data.get("espeak") or {}
            language_code = str(lang.get("code") or espeak_cfg.get("voice") or "")
            language_name = str(lang.get("name_english") or lang.get("name_native") or "")
            country = str(lang.get("country_english") or "")
            accent = country or str(lang.get("region") or language_code)

            num_speakers = int(data.get("num_speakers", 1))
            if num_speakers > 1:
                warnings.append(f"Multi-speaker model ({num_speakers} speakers; default speaker=0).")
        except Exception as exc:
            detail = sanitize_public_error(str(exc), "Invalid JSON structure.")
            errors.append(f"Invalid voice configuration JSON: {detail}")

    providers = ort.get_available_providers()
    if "CPUExecutionProvider" not in providers:
        errors.append("ONNX Runtime CPUExecutionProvider is unavailable on this host.")
    if phoneme_type == "espeak" and not Path(ESPEAK_DATA_DIR).is_dir():
        errors.append("Bundled eSpeak-ng phonemizer directory is missing.")
    elif phoneme_type not in ("espeak", "text"):
        warnings.append(f"Non-standard phoneme_type '{phoneme_type}'.")

    if onnx_exists and cfg_exists and not errors and check_session:
        try:
            opts = ort.SessionOptions()
            opts.log_severity_level = 3
            opts.intra_op_num_threads = 1
            opts.enable_cpu_mem_arena = False
            sess = ort.InferenceSession(
                str(onnx_path),
                sess_options=opts,
                providers=["CPUExecutionProvider"],
            )
            inputs = {i.name for i in sess.get_inputs()}
            if "input" not in inputs:
                warnings.append("Unusual ONNX input tensor names; verify synthesis compatibility.")
            del sess
            model_version = compute_model_version(onnx_path, cfg_path)
        except Exception as exc:
            detail = sanitize_public_error(str(exc), "Invalid or incompatible ONNX model.")
            errors.append(f"ONNX Runtime failed to load model graph: {detail}")
    elif onnx_exists and cfg_exists and not errors:
        model_version = compute_model_version(onnx_path, cfg_path)

    compatible = len(errors) == 0
    valid = onnx_exists and cfg_exists and compatible
    summary = (
        "Verified · Compatible with Local CPU (ONNX Runtime)"
        if valid and not warnings
        else ("Verified with compatibility notes" if valid else "; ".join(errors[:2]))
    )

    return VoiceValidationReport(
        id=cleaned,
        valid=valid,
        compatible=compatible,
        onnx_exists=onnx_exists,
        config_exists=cfg_exists,
        size_bytes=size_bytes,
        sample_rate=sample_rate,
        language_code=language_code,
        language_name=language_name,
        accent=accent,
        quality=quality,
        phoneme_type=phoneme_type,
        piper_version=piper_version,
        model_version=model_version,
        summary=summary,
        warnings=warnings,
        errors=errors,
    )


def install_voice_model(
    models_dir: Path,
    voice_id: str,
    force_redownload: bool = False,
    download_fn: Optional[Callable[[str, Path, bool], None]] = None,
) -> VoiceValidationReport:
    """
    Download and atomically install a Piper voice model into `models_dir`.
    Downloads into an isolated staging directory first and validates both ONNX & JSON
    before moving files into place so failed or interrupted downloads never leave corrupt models.
    """
    cleaned = validate_voice_id_format(voice_id, require_catalog_pattern=True)
    base_dir = Path(models_dir).resolve()
    base_dir.mkdir(parents=True, exist_ok=True)

    dest_onnx = (base_dir / f"{cleaned}.onnx").resolve()
    dest_cfg = (base_dir / f"{cleaned}.onnx.json").resolve()
    if not force_redownload and dest_onnx.is_file() and dest_cfg.is_file():
        report = validate_voice_files(base_dir, cleaned, check_session=True)
        if report.valid:
            return report

    staging_dir = base_dir / f".staging-{uuid.uuid4().hex}"
    staging_dir.mkdir(parents=True, exist_ok=True)
    downloader = download_fn if download_fn is not None else download_voice
    try:
        try:
            downloader(cleaned, staging_dir, True)
        except Exception as exc:
            detail = sanitize_public_error(str(exc), "Download error.")
            raise TTSSynthesisError(
                f"Failed to download Piper voice '{cleaned}': {detail}"
            ) from exc

        report = validate_voice_files(staging_dir, cleaned, check_session=True)
        if not report.valid:
            raise TTSConfigurationError(
                f"Downloaded files for '{cleaned}' failed validation: {'; '.join(report.errors)}"
            )

        staged_onnx = staging_dir / f"{cleaned}.onnx"
        staged_cfg = staging_dir / f"{cleaned}.onnx.json"
        os.replace(staged_onnx, dest_onnx)
        os.replace(staged_cfg, dest_cfg)

        # Clear any old compiled .ort_cache artifact for this voice ID
        opt_onnx, opt_meta = _ort_cache_paths(dest_onnx)
        opt_onnx.unlink(missing_ok=True)
        opt_meta.unlink(missing_ok=True)
        invalidate_voice_list_cache(base_dir)
        return validate_voice_files(base_dir, cleaned, check_session=False)
    finally:
        shutil.rmtree(staging_dir, ignore_errors=True)


def remove_voice_model(
    models_dir: Path,
    voice_id: str,
    default_voice: str,
    voice_cache: Optional[VoiceModelCache] = None,
) -> dict[str, Any]:
    """Safely remove an unused local voice model (.onnx, .onnx.json, and .ort_cache)."""
    cleaned = validate_voice_id_format(voice_id)
    base_dir = Path(models_dir).resolve()
    onnx_path = (base_dir / f"{cleaned}.onnx").resolve()
    cfg_path = (base_dir / f"{cleaned}.onnx.json").resolve()
    if not onnx_path.is_relative_to(base_dir) or not cfg_path.is_relative_to(base_dir):
        raise TTSInputError("Invalid voice model path.")

    if not onnx_path.is_file() and not cfg_path.is_file():
        raise TTSModelNotFoundError(f"Voice model '{cleaned}' is not installed locally.")

    installed_voices, _ = inspect_local_models(base_dir)
    installed_ids = [v.name for v in installed_voices]
    if cleaned == default_voice:
        raise TTSInputError(
            f"Cannot remove active default voice '{cleaned}'. Set another default voice first."
        )
    if len(installed_ids) <= 1 and cleaned in installed_ids:
        raise TTSInputError(
            f"Cannot remove '{cleaned}': at least one installed local voice must remain."
        )

    if voice_cache is not None and not voice_cache.evict_model(onnx_path):
        raise TTSBusyError(
            f"Voice model '{cleaned}' is currently playing or synthesizing. Stop playback before removing."
        )

    freed_bytes = 0
    opt_onnx, opt_meta = _ort_cache_paths(onnx_path)
    for target in (onnx_path, cfg_path, opt_onnx, opt_meta):
        if target.is_file():
            try:
                freed_bytes += target.stat().st_size
                target.unlink(missing_ok=True)
            except OSError:
                pass

    invalidate_voice_list_cache(base_dir)
    return {
        "removed": cleaned,
        "freed_bytes": freed_bytes,
    }


def list_voice_catalog(
    models_dir: Path,
    default_voice: str,
    include_remote: bool = False,
) -> dict[str, Any]:
    """
    Return curated downloadable Piper voice catalog annotated with local install & compatibility status.
    Works 100% offline; remote Hugging Face catalog lookup only runs when `include_remote=True`.
    """
    installed_voices, _ = inspect_local_models(models_dir)
    installed_map = {v.name: v for v in installed_voices}

    catalog_map: dict[str, dict[str, Any]] = {}
    for entry in CURATED_VOICE_CATALOG:
        vid = entry["id"]
        installed_info = installed_map.get(vid)
        catalog_map[vid] = {
            **entry,
            "installed": installed_info is not None,
            "is_default": vid == default_voice,
            "size_bytes": installed_info.size_bytes if installed_info else 0,
            "compatible": installed_info.compatible if installed_info else True,
        }

    # Include any custom locally installed voices not in starter catalog
    for vid, info in installed_map.items():
        if vid not in catalog_map:
            parts = vid.split("-")
            display_name = parts[1].title() if len(parts) >= 2 else vid
            catalog_map[vid] = {
                "id": vid,
                "name": display_name,
                "language_code": info.language_code,
                "language_name": info.language_name or info.language_code,
                "accent": info.accent,
                "quality": info.quality,
                "sample_rate": info.sample_rate,
                "num_speakers": info.num_speakers,
                "estimated_size_mb": round(info.size_bytes / (1024 * 1024), 1),
                "description": f"Custom locally installed Piper voice ({info.language_code}).",
                "installed": True,
                "is_default": vid == default_voice,
                "size_bytes": info.size_bytes,
                "compatible": info.compatible,
            }

    remote_error: Optional[str] = None
    remote_loaded = False
    if include_remote:
        try:
            from urllib.parse import urlparse
            from urllib.request import urlopen

            parsed_url = urlparse(VOICES_JSON)
            if parsed_url.scheme.lower() != "https":
                raise ValueError(f"Unsupported catalog URL scheme: {parsed_url.scheme or 'none'}")

            max_catalog_bytes = 16 * 1024 * 1024
            with urlopen(VOICES_JSON, timeout=5.0) as resp:
                raw_payload = resp.read(max_catalog_bytes + 1)
            if len(raw_payload) > max_catalog_bytes:
                raise ValueError("Remote voice catalog exceeded maximum allowed size.")
            remote_dict = json.loads(raw_payload.decode("utf-8"))
            if isinstance(remote_dict, dict):
                remote_loaded = True
                for vid, meta in sorted(remote_dict.items()):
                    if vid in catalog_map or not isinstance(meta, dict):
                        continue
                    lang = meta.get("language") or {}
                    files = meta.get("files") or {}
                    onnx_meta = files.get(f"{vid}.onnx") or next(
                        (v for k, v in files.items() if k.endswith(".onnx") and isinstance(v, dict)),
                        {},
                    )
                    est_bytes = int(onnx_meta.get("size_bytes", 0) or 0)
                    parts = vid.split("-")
                    catalog_map[vid] = {
                        "id": vid,
                        "name": str(meta.get("name") or (parts[1] if len(parts) >= 2 else vid)).title(),
                        "language_code": str(lang.get("code") or (parts[0] if parts else "")),
                        "language_name": str(lang.get("name_english") or lang.get("name_native") or ""),
                        "accent": str(lang.get("country_english") or lang.get("region") or ""),
                        "quality": str(meta.get("quality") or (parts[2] if len(parts) >= 3 else "medium")),
                        "sample_rate": int(((meta.get("audio") or {}).get("sample_rate")) or 22050),
                        "num_speakers": int(meta.get("num_speakers", 1) or 1),
                        "estimated_size_mb": round(est_bytes / (1024 * 1024), 1) if est_bytes else 60.0,
                        "description": f"Piper neural voice ({lang.get('name_english', 'Local CPU')}).",
                        "installed": vid in installed_map,
                        "is_default": vid == default_voice,
                        "size_bytes": installed_map[vid].size_bytes if vid in installed_map else est_bytes,
                        "compatible": True,
                    }
        except Exception as exc:
            detail = sanitize_public_error(str(exc), "Connection failed.")
            remote_error = f"Offline or remote catalog unreachable: {detail}"

    return {
        "default_voice": default_voice,
        "remote_loaded": remote_loaded,
        "remote_error": remote_error,
        "voices": list(catalog_map.values()),
    }
