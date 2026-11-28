# Offline Piper TTS Platform (Windows 11 CPU + SmartPDF Integration)

A lightweight, 100% offline Text-to-Speech platform using `piper-tts` (`OHF-Voice/piper1-gpl`) and `onnxruntime` CPU inference, paired with a FastAPI REST server, standalone React studio frontend, and direct integration into SmartPDF.

---

## 1. Project Architecture

```text
PDFREADER/
├── src/                               # SmartPDF React/TypeScript PDF Reader
│   ├── lib/tts/piperVoiceEngine.ts    # Offline local Piper TTSProvider (HTMLAudio sync + IndexedDB cache)
│   ├── lib/tts/browserSpeechEngine.ts # Offline Web Speech fallback engine
│   ├── lib/textExtraction.ts          # PDF.js span extraction, reading order & coordinate mapping
│   ├── lib/storage.ts                 # Bounded IndexedDB storage (max 200 cached audio clips + docs)
│   ├── components/AudioPlayerBar.tsx  # Speech engine tabs, Piper voice selector, Restart/Play/Stop
│   └── App.tsx                        # Queue orchestration, page changes, checkpoints, blue highlights
│
└── piper-tts/                         # Self-contained Local Piper CPU Engine + REST API + UI
    ├── requirements.txt               # Minimal Python 3.11 CPU runtime dependencies
    ├── scripts/
    │   ├── install.ps1                # Python 3.11 .venv setup, CPU packages, model download
    │   ├── verify.ps1                 # Environment, model load & welcome.wav verification
    │   ├── serve.ps1                  # Starts FastAPI Uvicorn server (--workers 1 --no-server-header)
    │   ├── dev.ps1                    # Launches FastAPI (8000) + standalone React UI (5173)
    │   └── benchmark.py               # Windows RSS/Peak RAM, load time, 100w/1000w & RTF benchmarks
    ├── src/
    │   ├── errors.py                  # Typed exceptions (input, config, model, busy, cancelled)
    │   ├── text_processing.py         # Whitespace cleanup, abbreviation/quote splitting & batching
    │   ├── model_cache.py             # VoiceModelCache, .ort_cache graph caching, InferenceConcurrencyLimiter
    │   ├── tts_engine.py              # OfflinePiperEngine (streaming PCM WAV, atomic temp cleanup)
    │   ├── audio_store.py             # BoundedAudioStore (LRU/TTL clips) + SynthesisAudioCache (SHA-256)
    │   ├── job_queue.py               # Single-worker BackgroundTTSJobManager with progress & cancel
    │   ├── api_schemas.py             # Strict Pydantic v2 request/response schemas
    │   └── api.py                     # FastAPI REST endpoints, body limits, CORS & path redaction
    ├── frontend/                      # Standalone React + TypeScript Piper Studio UI
    ├── models/                        # Cached .onnx + .onnx.json models + .ort_cache/
    ├── output/                        # CLI generated WAV outputs (e.g., welcome.wav)
    └── tests/                         # Core, FastAPI, and production-readiness test suites
```

---

## 2. Hardware & CPU Optimization Profile (Intel i5-1334U / 16 GB RAM)

- **CPU-Only Execution:** Forces `onnxruntime` `CPUExecutionProvider` (no CUDA/PyTorch/GPU required).
- **Hybrid Core Pinning:** Sets `intra_op_num_threads = 4` (P-core thread pool), `inter_op_num_threads = 1`, `ORT_SEQUENTIAL`, `enable_cpu_mem_arena = False`, `enable_mem_pattern = True`, `session.intra_op.allow_spinning = "1"`, `session.inter_op.allow_spinning = "0"`, and `session.set_denormal_as_zero = "1"`.
- **Compiled ONNX Graph Caching:** First load optimizes with `ORT_ENABLE_ALL` into `models/.ort_cache/<voice>.opt.onnx`; subsequent restarts load directly with `ORT_DISABLE_ALL` (~`0.22s`).
- **Recommended English Voice:** `en_US-lessac-medium` (~60.3 MB `.onnx` + 4.8 KB `.onnx.json`, `22050 Hz` 16-bit mono PCM).

---

## 3. Installation Guide (Windows 11)

### Step A: Install Local Piper TTS & Voice Model
Requires 64-bit Windows 11 and **Python 3.11** (resolved automatically via `py -3.11` or `uv`):

```powershell
cd d:\learn\PDFREADER\piper-tts
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1
powershell -ExecutionPolicy Bypass -File .\scripts\verify.ps1
```

### Step B: Start Local FastAPI Server
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\serve.ps1
# Swagger UI: http://127.0.0.1:8000/docs
```

### Step C: Use with SmartPDF or Standalone Studio Frontend
- **SmartPDF (`d:\learn\PDFREADER`):** Run `npm install --legacy-peer-deps` and `npm run dev` (or `npm run build && npm run start`). Open Audio Settings → select **Piper Local** under Speech Engine.
- **Standalone Piper Studio UI (`d:\learn\PDFREADER\piper-tts\frontend`):** Run `powershell -ExecutionPolicy Bypass -File .\scripts\dev.ps1` (opens UI at `http://localhost:5173`).

---

## 4. Configuration Guide

| Environment Variable | Default | Purpose |
|---|---|---|
| `PIPER_CPU_THREADS` | `4` | ONNX Runtime intra-op CPU thread count (`0`–`64`). |
| `PIPER_CORS_ORIGINS` | Localhost ports `3000`, `3002`, `5173` | Comma-separated allowed browser origins for FastAPI CORS. |
| `PIPER_API_KEYS` | Empty (optional) | Comma-separated API keys (`secret` or `label:secret`) enabling `X-API-Key` / `Bearer` auth. |
| `PIPER_RATE_LIMIT_RPM` | `120` | Sliding-window requests per minute per client/API key on `/api/*`. |
| `VITE_PIPER_API_URL` | `http://127.0.0.1:8000` | Backend URL used by SmartPDF (`PiperVoiceEngine`) and standalone React UI. |

---

## 5. Reusable Developer Platform Documentation

See [docs/API_INTEGRATION.md](./docs/API_INTEGRATION.md) and runnable starter clients:
- Python SDK example: [examples/python_client.py](./examples/python_client.py)
- JavaScript / Node ESM SDK example: [examples/javascript_client.mjs](./examples/javascript_client.mjs)

**Adding More Voices Offline:** Download `<voice>.onnx` and `<voice>.onnx.json` into `piper-tts\models\` (`python -m piper.download_voices --download-dir .\models <voice_name>`) and click **Refresh Local Voices**.

---

## 5. API Documentation (Local FastAPI)

Interactive OpenAPI/Swagger UI is available at `http://127.0.0.1:8000/docs`.

| Method & Path | Purpose | Status Codes |
|---|---|---|
| `GET /api/health` | Reports API readiness, `CPUExecutionProvider` status, `model_ready`, cache hits, active inferences. | `200` |
| `GET /api/voices` | Lists installed local voice models (`id`, `sample_rate`, `language`, `quality`, `num_speakers`). | `200` |
| `POST /api/tts` | Synthesizes `text` (1–10,000 chars) with optional `voice` and `speed` (`0.25–3.0`), returns `audio/wav` (`X-Cache: HIT/MISS`). | `200`, `400`, `404`, `413`, `422`, `429`, `500` |
| `POST /api/tts/batch` | Synthesizes 1–50 ordered `sentences` (<=25,000 total chars) and returns ordered `audio_url` references + duration metadata. | `200`, `400`, `404`, `413`, `422`, `429`, `500` |
| `GET /api/tts/audio/{clip_id}` | Streams cached WAV bytes for a batch or completed background job (`32`-char hex UUID). | `200`, `404` |
| `POST /api/tts/jobs` | Submits non-blocking background synthesis job (`max_workers=1`). | `202`, `404`, `413`, `422`, `429` |
| `GET /api/tts/jobs/{job_id}` | Polls job `status`, `completed_chunks`, `total_chunks`, `progress_pct`, `audio_url`. | `200`, `404` |
| `DELETE /api/tts/jobs/{job_id}` | Cancels a queued or running background job cleanly. | `200`, `404` |

**Security Controls:**
- `MaxBodySizeMiddleware` enforces a strict `128 KB` JSON body limit (`413 Payload Too Large`).
- Strict `^[A-Za-z0-9_.-]{1,80}$` voice identifier checks and `is_relative_to(models_dir)` bounds block path traversal.
- Error responses redact Windows/POSIX/UNC paths (`[redacted]`), and WAV endpoints return `X-Content-Type-Options: nosniff`.
- `InferenceConcurrencyLimiter` caps simultaneous CPU inferences (`max_concurrent=2`, `max_waiting=8`) returning `429` + `Retry-After: 2` instead of exhausting system RAM.

---

## 6. Troubleshooting Guide

- **`Python 3.11 is required` or Python 3.14 conflict:** Run `.\scripts\install.ps1` which resolves Python 3.11 cleanly via `py -3.11` or `uv` without altering global Windows `PATH`.
- **SmartPDF says Piper server not detected:** Start `.\scripts\serve.ps1`, then click **Refresh Local Voices** in SmartPDF's Audio Settings panel. Meanwhile SmartPDF continues working offline using Browser Web Speech.
- **`404 Voice model is not installed locally`:** Verify both `<voice>.onnx` and `<voice>.onnx.json` exist inside `piper-tts\models\`.
- **`429 TTS engine is busy`:** Too many simultaneous synthesis calls hit the laptop concurrency guard; retry after 1–2 seconds or submit long jobs via `POST /api/tts/jobs`.
- **First import takes several seconds on Windows:** Windows Defender scans newly unpacked `.venv` DLLs once on cold start; subsequent runs load in `~0.22s`.

---

## 7. Running All Tests & Benchmarks

```powershell
# Backend unit, API & production-readiness tests
cd d:\learn\PDFREADER\piper-tts
.\.venv\Scripts\python.exe -m unittest discover -s .\tests -v

# Standalone frontend tests & build
cd d:\learn\PDFREADER\piper-tts\frontend
npm run lint && npm test && npm run build

# SmartPDF lint, extraction/sync/Piper integration tests & offline PWA build
cd d:\learn\PDFREADER
npm run lint
npx tsx --test src/lib/smartPdf.test.ts src/lib/ttsSyncComprehensive.test.ts src/lib/piperIntegration.test.ts
npm run build
```
