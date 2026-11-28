# Local Piper TTS Platform — Integration Guide

Use one shared offline Piper TTS engine (`piper-tts`) across multiple local or LAN applications without duplicating ONNX Runtime inference logic or paying for external cloud TTS APIs.

---

## 1. Starting the Platform Server

```powershell
cd d:\learn\PDFREADER\piper-tts
powershell -ExecutionPolicy Bypass -File .\scripts\serve.ps1 -BindHost "127.0.0.1" -Port 8000
```

Interactive OpenAPI documentation is automatically served at:
- **Swagger UI:** `http://127.0.0.1:8000/docs`
- **ReDoc:** `http://127.0.0.1:8000/redoc`
- **OpenAPI JSON:** `http://127.0.0.1:8000/openapi.json`

---

## 2. Authentication, Rate Limiting & Validation

### API Key Authentication (`PIPER_API_KEYS`)
When integrating external or shared local services, set `PIPER_API_KEYS` (or pass `api_keys=[...]` to `create_app`):

```powershell
$env:PIPER_API_KEYS = "smartpdf:dev-secret-1,notes-app:dev-secret-2"
```

Clients send credentials via either header:
- `X-API-Key: dev-secret-1`
- `Authorization: Bearer dev-secret-1`

Exempted public routes: `GET /api/health`, `/docs`, `/redoc`, `/openapi.json`, and CORS `OPTIONS` preflight requests.  
Invalid or missing credentials return `401 Unauthorized` with JSON `{"error": "unauthorized", ...}`.

### Rate Limiting (`PIPER_RATE_LIMIT_RPM`)
Every `/api/*` endpoint (except `/api/health`) is protected by a per-client sliding-window rate limiter (`120` requests per `60s` by default). Responses include:
- `X-RateLimit-Limit`
- `X-RateLimit-Remaining`
- `X-RateLimit-Reset`
- On exhaustion: `429 Too Many Requests` with `Retry-After` and `{"error": "rate_limit_exceeded", ...}`.

### Request Validation & Bounds
All payloads use strict Pydantic v2 validation (`extra="forbid"`):
- `POST /api/tts`: `text` `1..10,000` chars, `speed` `0.25..3.0`, valid voice identifier `^[A-Za-z0-9_.-]{1,80}$`
- `POST /api/tts/batch`: `1..50` sentences, max `1,000` chars/sentence, max `25,000` combined chars
- `POST /api/tts/jobs`: up to `100,000` chars
- Maximum HTTP body size: `128 KB` (`413 Payload Too Large`)

---

## 3. REST API Reference

| Endpoint | Method | Auth (when enabled) | Purpose |
|---|---|---|---|
| `/api/health` | `GET` | Public | Engine readiness, CPU provider, `model_ready`, `auth_required`, `rate_limit_rpm` |
| `/api/metrics` | `GET` | Required | Live CPU %, process RSS MB, loaded voice status, queue depth, RTF, uptime |
| `/api/voices` | `GET` | Required | List installed local voices with metadata and compatibility info |
| `/api/voices/catalog` | `GET` | Required | Browse curated downloadable Piper models |
| `/api/voices/install` | `POST` | Required | Download, validate, and install a Piper voice model |
| `/api/voices/default` | `PUT` | Required | Set and persist default local voice |
| `/api/language/resolve` | `POST` | Required | Detect input language and resolve a compatible local voice |
| `/api/tts` | `POST` | Required | Synthesize text and return binary 16-bit PCM `audio/wav` + headers |
| `/api/tts/aligned` | `POST` | Required | Return base64 WAV plus verified phoneme-duration word timestamps |
| `/api/tts/batch` | `POST` | Required | Synthesize ordered sentence array and return downloadable clip URLs |
| `/api/tts/audio/{clip_id}` | `GET` | Required | Stream (`inline`) or download (`?download=true` `attachment`) WAV file |
| `/api/tts/jobs` | `POST` | Required | Submit async background job (`202 Accepted`) |
| `/api/tts/jobs` | `GET` | Required | List recent/active generation jobs |
| `/api/tts/jobs/{job_id}` | `GET` | Required | Poll generation status and `progress_pct` |
| `/api/tts/jobs/{job_id}` | `DELETE` | Required | Cancel queued or running job |

---

## 4. Python Integration Example

Run the ready-made zero-dependency script at [examples/python_client.py](../examples/python_client.py):

```powershell
cd d:\learn\PDFREADER\piper-tts
.\.venv\Scripts\python.exe examples\python_client.py
```

Or import `PiperTTSClient` into any Python service:

```python
from examples.python_client import PiperTTSClient

client = PiperTTSClient(base_url="http://127.0.0.1:8000", api_key="dev-secret-1")
wav_bytes, headers = client.synthesize("Hello from another Python app!", speed=1.1)
batch = client.synthesize_batch(["Sentence one.", "Sentence two."])
clip_wav = client.download_clip(batch["items"][0]["clip_id"], as_attachment=True)
```

---

## 5. JavaScript / TypeScript Integration Example

Run the ready-made zero-dependency ESM script at [examples/javascript_client.mjs](../examples/javascript_client.mjs) (`Node 18+` or browser):

```powershell
cd d:\learn\PDFREADER\piper-tts
node examples\javascript_client.mjs
```

```js
import { PiperTTSClient } from './examples/javascript_client.mjs';

const client = new PiperTTSClient({
  baseUrl: 'http://127.0.0.1:8000',
  apiKey: 'dev-secret-1',
});

const { audioArrayBuffer } = await client.synthesize({
  text: 'Synthesized locally from another JavaScript app.',
  speed: 1.0,
});
```

---

## 6. Cross-Origin Browser Access (CORS)

To allow another local web app (for example `http://localhost:4000`) to call Piper directly:

```powershell
$env:PIPER_CORS_ORIGINS = "http://localhost:3002,http://localhost:4000,http://localhost:5173"
```
