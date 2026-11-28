"""Benchmark comparing subprocess-per-sentence vs persistent CLI vs PersistentPiperService."""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
import time
import wave
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from src.audio_store import BoundedAudioStore, SynthesisAudioCache  # noqa: E402
from src.model_cache import VoiceModelCache  # noqa: E402
from src.persistent_worker import PersistentPiperService  # noqa: E402
from src.tts_engine import DEFAULT_MODELS_DIR, OfflinePiperEngine  # noqa: E402

SENTENCES = [
    "Sentence one verifies offline neural text synthesis latency.",
    "Sentence two avoids launching a separate Python process per clause.",
    "Sentence three keeps the compiled ONNX Runtime model resident in memory.",
    "Sentence four tests controlled worker concurrency on Windows eleven.",
    "Sentence five evaluates Intel hybrid core CPU efficiency.",
    "Sentence six checks audio quality and natural phrasing across prompts.",
    "Sentence seven maintains predictable memory usage under load.",
    "Sentence eight demonstrates deterministic WAV caching on repeat input.",
    "Sentence nine supports safe model reuse across consecutive requests.",
    "Sentence ten completes the persistent versus subprocess comparison.",
]


def _wav_duration_sec(path: Path) -> float:
    with wave.open(str(path), "rb") as wf:
        return wf.getnframes() / float(wf.getframerate())


def bench_subprocess_per_sentence(model_path: Path, tmp_dir: Path) -> dict[str, object]:
    out_dir = tmp_dir / "sub_per_sentence"
    out_dir.mkdir(parents=True, exist_ok=True)
    audio_dur = 0.0
    t0 = time.perf_counter()

    for idx, sentence in enumerate(SENTENCES):
        out_wav = out_dir / f"s_{idx}.wav"
        proc = subprocess.run(
            [
                sys.executable,
                "-m",
                "piper",
                "-m",
                str(model_path),
                "--output-file",
                str(out_wav),
            ],
            input=sentence + "\n",
            text=True,
            capture_output=True,
            check=True,
        )
        _ = proc
        audio_dur += _wav_duration_sec(out_wav)

    elapsed = time.perf_counter() - t0
    return {
        "sentences": len(SENTENCES),
        "total_wall_sec": round(elapsed, 4),
        "avg_ms_per_sentence": round((elapsed / len(SENTENCES)) * 1000, 1),
        "audio_duration_sec": round(audio_dur, 2),
        "rtf": round(elapsed / max(0.01, audio_dur), 4),
    }


def bench_single_cli_subprocess_stdin(model_path: Path, tmp_dir: Path) -> dict[str, object]:
    out_dir = tmp_dir / "sub_stdin_batch"
    out_dir.mkdir(parents=True, exist_ok=True)
    t0 = time.perf_counter()

    subprocess.run(
        [
            sys.executable,
            "-m",
            "piper",
            "-m",
            str(model_path),
            "--output-dir",
            str(out_dir),
        ],
        input="\n".join(SENTENCES) + "\n",
        text=True,
        capture_output=True,
        check=True,
    )
    elapsed = time.perf_counter() - t0
    wavs = sorted(out_dir.glob("*.wav"))
    audio_dur = sum(_wav_duration_sec(w) for w in wavs)
    return {
        "sentences": len(wavs),
        "total_wall_sec": round(elapsed, 4),
        "avg_ms_per_sentence": round((elapsed / max(1, len(wavs))) * 1000, 1),
        "audio_duration_sec": round(audio_dur, 2),
        "rtf": round(elapsed / max(0.01, audio_dur), 4),
    }


def bench_persistent_worker_service() -> dict[str, object]:
    voice_cache = VoiceModelCache(max_cached_models=2)
    audio_cache = SynthesisAudioCache(max_items=64, max_total_bytes=16 * 1024 * 1024)
    audio_store = BoundedAudioStore(max_items=64, max_total_bytes=16 * 1024 * 1024)
    service = PersistentPiperService(
        models_dir=DEFAULT_MODELS_DIR,
        max_workers=1,
        max_queue_size=24,
        voice_cache=voice_cache,
        audio_cache=audio_cache,
        audio_store=audio_store,
    )
    try:
        t_warm0 = time.perf_counter()
        ok = service.warmup("en_US-lessac-medium")
        if not ok:
            raise RuntimeError(service.startup_error or "Warmup failed")
        warmup_sec = time.perf_counter() - t_warm0

        engine = OfflinePiperEngine(
            voice_name="en_US-lessac-medium",
            models_dir=DEFAULT_MODELS_DIR,
            cache=voice_cache,
            audio_cache=audio_cache,
        )

        # Pass 1: 10 distinct sentences executed through the bounded persistent worker queue
        audio_dur = 0.0
        t0 = time.perf_counter()
        for sentence in SENTENCES:
            _, res = service.run(lambda s=sentence: engine.synthesize_to_bytes(s))
            audio_dur += res.audio_duration_sec
        elapsed_uncached = time.perf_counter() - t0

        # Pass 2: 10 repeated requests served from cached WAV output
        t1 = time.perf_counter()
        for sentence in SENTENCES:
            _, _ = service.run(lambda s=sentence: engine.synthesize_to_bytes(s))
        elapsed_cached = time.perf_counter() - t1

        return {
            "warmup_sec": round(warmup_sec, 4),
            "uncached_10_sentences": {
                "total_wall_sec": round(elapsed_uncached, 4),
                "avg_ms_per_sentence": round((elapsed_uncached / len(SENTENCES)) * 1000, 1),
                "audio_duration_sec": round(audio_dur, 2),
                "rtf": round(elapsed_uncached / max(0.01, audio_dur), 4),
            },
            "cached_repeat_10_sentences": {
                "total_wall_sec": round(elapsed_cached, 4),
                "avg_ms_per_sentence": round((elapsed_cached / len(SENTENCES)) * 1000, 2),
            },
            "worker_stats": service.stats,
        }
    finally:
        service.shutdown(wait=True, timeout_sec=5.0)


def main() -> int:
    model_path = DEFAULT_MODELS_DIR / "en_US-lessac-medium.onnx"
    tmp_dir = Path(tempfile.mkdtemp(prefix="piper_vs_sub_"))
    try:
        sub_each = bench_subprocess_per_sentence(model_path, tmp_dir)
        sub_batch = bench_single_cli_subprocess_stdin(model_path, tmp_dir)
        persistent = bench_persistent_worker_service()
        report = {
            "subprocess_per_sentence": sub_each,
            "subprocess_single_stdin": sub_batch,
            "persistent_worker_service": persistent,
            "speedup_vs_subprocess_per_sentence": round(
                sub_each["total_wall_sec"] / max(0.001, persistent["uncached_10_sentences"]["total_wall_sec"]),
                2,
            ),
            "speedup_vs_single_cli_subprocess": round(
                sub_batch["total_wall_sec"] / max(0.001, persistent["uncached_10_sentences"]["total_wall_sec"]),
                2,
            ),
        }
        print(json.dumps(report, indent=2))
        return 0
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
