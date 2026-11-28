"""Reproducible Windows 11 CPU benchmark for Piper TTS (load time, 100w, 1000w, RAM, RTF)."""

from __future__ import annotations

import argparse
import ctypes
import ctypes.wintypes
import json
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from src.model_cache import VoiceModelCache  # noqa: E402
from src.tts_engine import DEFAULT_MODELS_DIR, OfflinePiperEngine  # noqa: E402


class PROCESS_MEMORY_COUNTERS(ctypes.Structure):
    _fields_ = [
        ("cb", ctypes.wintypes.DWORD),
        ("PageFaultCount", ctypes.wintypes.DWORD),
        ("PeakWorkingSetSize", ctypes.c_size_t),
        ("WorkingSetSize", ctypes.c_size_t),
        ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
        ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
        ("PagefileUsage", ctypes.c_size_t),
        ("PeakPagefileUsage", ctypes.c_size_t),
    ]


def get_memory_mb() -> tuple[float, float]:
    """Return (current_rss_mb, peak_rss_mb) for the current Windows process."""
    counters = PROCESS_MEMORY_COUNTERS()
    counters.cb = ctypes.sizeof(PROCESS_MEMORY_COUNTERS)
    kernel32 = ctypes.windll.kernel32
    kernel32.GetCurrentProcess.restype = ctypes.wintypes.HANDLE
    k32_mem = kernel32.K32GetProcessMemoryInfo
    k32_mem.argtypes = [
        ctypes.wintypes.HANDLE,
        ctypes.POINTER(PROCESS_MEMORY_COUNTERS),
        ctypes.wintypes.DWORD,
    ]
    k32_mem.restype = ctypes.wintypes.BOOL
    handle = kernel32.GetCurrentProcess()
    if not k32_mem(handle, ctypes.byref(counters), counters.cb):
        return 0.0, 0.0
    return (
        round(counters.WorkingSetSize / (1024 * 1024), 2),
        round(counters.PeakWorkingSetSize / (1024 * 1024), 2),
    )


def make_word_document(target_words: int) -> str:
    sentences = [
        "Offline neural text synthesis runs locally on your Intel processor with zero external cloud calls.",
        "Careful sentence batching preserves natural punctuation, steady pacing, and clear pronunciation.",
        "Lightweight ONNX models deliver responsive speech while keeping laptop memory consumption low.",
        "Cached audio clips return instantly when the same prompt is requested multiple times.",
    ]
    paragraphs: list[str] = []
    words = 0
    idx = 0
    current_para: list[str] = []
    while words < target_words:
        s = sentences[idx % len(sentences)]
        s_words = len(s.split())
        if words + s_words > target_words and words > 0:
            needed = target_words - words
            trimmed = " ".join(s.split()[:needed]).rstrip(",.") + "."
            current_para.append(trimmed)
            words += needed
            break
        current_para.append(s)
        words += s_words
        idx += 1
        if len(current_para) == 4:
            paragraphs.append(" ".join(current_para))
            current_para = []
    if current_para:
        paragraphs.append(" ".join(current_para))
    return "\n\n".join(paragraphs)


def run_benchmark(label: str) -> dict[str, object]:
    rss_before_mb, _ = get_memory_mb()
    cache = VoiceModelCache(max_cached_models=1)

    print("[bench] loading model...", file=sys.stderr, flush=True)
    t_load0 = time.perf_counter()
    engine = OfflinePiperEngine(
        voice_name="en_US-lessac-medium",
        models_dir=DEFAULT_MODELS_DIR,
        cache=cache,
    )
    load_sec = time.perf_counter() - t_load0
    rss_after_load_mb, peak_after_load_mb = get_memory_mb()
    print(f"[bench] loaded in {load_sec:.3f}s (rss={rss_after_load_mb} MB)", file=sys.stderr, flush=True)

    # Warm-up 1 short call to initialize phonemizer DLL state cleanly before 100w/1000w runs
    _, _ = engine.synthesize_to_bytes("Warmup sentence.")

    text_100 = make_word_document(100)
    print("[bench] synthesizing 100 words...", file=sys.stderr, flush=True)
    t_100 = time.perf_counter()
    wav_100, res_100 = engine.synthesize_to_bytes(text_100)
    time_100 = time.perf_counter() - t_100
    rss_100_mb, peak_100_mb = get_memory_mb()
    print(f"[bench] 100w done in {time_100:.3f}s", file=sys.stderr, flush=True)

    # Repeat identical 100-word synthesis 5 times
    t_rep = time.perf_counter()
    for _ in range(5):
        engine.synthesize_to_bytes(text_100)
    repeat_5x_sec = time.perf_counter() - t_rep
    print(f"[bench] repeat 5x 100w done in {repeat_5x_sec:.3f}s", file=sys.stderr, flush=True)

    text_1000 = make_word_document(1000)
    print("[bench] synthesizing 1000 words...", file=sys.stderr, flush=True)
    t_1000 = time.perf_counter()
    wav_1000, res_1000 = engine.synthesize_to_bytes(text_1000)
    time_1000 = time.perf_counter() - t_1000
    rss_1000_mb, peak_1000_mb = get_memory_mb()
    print(f"[bench] 1000w done in {time_1000:.3f}s", file=sys.stderr, flush=True)

    # Burst concurrency (4 simultaneous calls)
    print("[bench] burst 4 concurrent...", file=sys.stderr, flush=True)
    t_burst = time.perf_counter()
    with ThreadPoolExecutor(max_workers=4) as pool:
        list(
            pool.map(
                lambda i: engine.synthesize_to_bytes(
                    f"Concurrent request number {i} testing laptop stability."
                ),
                range(4),
            )
        )
    burst_4_sec = time.perf_counter() - t_burst
    print(f"[bench] burst 4 done in {burst_4_sec:.3f}s", file=sys.stderr, flush=True)
    rss_final_mb, peak_final_mb = get_memory_mb()

    report = {
        "label": label,
        "rss_before_mb": rss_before_mb,
        "model_load_sec": round(load_sec, 4),
        "rss_after_load_mb": rss_after_load_mb,
        "peak_after_load_mb": peak_after_load_mb,
        "words_100": {
            "word_count": len(text_100.split()),
            "wall_sec": round(time_100, 4),
            "audio_sec": round(res_100.audio_duration_sec, 2),
            "rtf": round(time_100 / res_100.audio_duration_sec, 4),
            "wav_kb": round(len(wav_100) / 1024, 1),
            "rss_mb": rss_100_mb,
            "peak_rss_mb": peak_100_mb,
        },
        "repeat_5x_100w_sec": round(repeat_5x_sec, 4),
        "words_1000": {
            "word_count": len(text_1000.split()),
            "wall_sec": round(time_1000, 4),
            "audio_sec": round(res_1000.audio_duration_sec, 2),
            "rtf": round(time_1000 / res_1000.audio_duration_sec, 4),
            "wav_kb": round(len(wav_1000) / 1024, 1),
            "rss_mb": rss_1000_mb,
            "peak_rss_mb": peak_1000_mb,
        },
        "burst_4_concurrent_sec": round(burst_4_sec, 4),
        "rss_final_mb": rss_final_mb,
        "peak_final_mb": peak_final_mb,
    }
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--label", default="baseline")
    args = parser.parse_args()
    print(json.dumps(run_benchmark(args.label), indent=2))
