# SmartPDF — Offline-First PDF Reader & Audio Studio

An offline-first Progressive Web App (PWA) for reading, extracting, annotating, and listening to PDF documents using **React 19**, **TypeScript**, **PDF.js**, **Node.js / Express**, **IndexedDB**, and an optional local **FastAPI + Piper ONNX** offline neural speech backend.

---

## Architecture Overview

- **Frontend PWA (`src/`, Vite + Workbox)**
  - Local PDF rendering, structured text-span extraction, reading-order queueing, bookmarks, notes, reading checkpoints, and synchronized text highlighting.
  - Built-in **Browser Web Speech** synthesis when offline or standalone.
- **Client-Side Persistence ([src/lib/storage.ts](src/lib/storage.ts))**
  - Zero server-side user database: user PDFs, reading positions, bookmarks, notes, extracted page text, thumbnails, audio cache, and settings stay privately on-device inside **IndexedDB (`SmartPDF_Studio_DB`)** and `localStorage`.
- **Stateless Web / AI Backend ([server.ts](server.ts))**
  - Serves the app (Vite middleware in development, static `dist/` with immutable hashed asset `Cache-Control` headers in production) plus `/api/health`, `/api/ai/status`, `/api/ai/ocr`, `/api/ai/assistant`, and `/api/ai/tts`.
  - Protected with sliding-window IP rate limiting, scoped JSON payload caps (`64 KB` standard / `15 MB` OCR), Slowloris HTTP timeouts, upstream abort timeouts, and HTTP security headers.
- **Optional Local Piper TTS Engine ([piper-tts/](piper-tts/README.md))**
  - Self-contained offline Python/FastAPI service using CPU ONNX Runtime, SQLite-indexed disk caching, broadcast audio mastering, and progressive `/api/tts/stream` chunk delivery.

---

## Quick Start

### 1. Install Node Dependencies
```bash
npm install --legacy-peer-deps
```

### 2. Optional Environment Configuration
Copy `.env.example` to `.env` if you want optional cloud Gemini OCR / Reading Assistant features:
```env
GEMINI_API_KEY="YOUR_API_KEY"
PORT=3000
HOST=127.0.0.1
```
*(Offline PDF reading, bookmarks, notes, and local speech work without `GEMINI_API_KEY`.)*

### 3. Run the Server
**Development (`http://127.0.0.1:3000`):**
```bash
npm run dev
```

**Production build & start:**
```bash
npm run build
NODE_ENV=production npm run start
```

### 4. Optional: Start the Local Piper TTS Backend (`http://127.0.0.1:8000`)
The Piper API runs as a separate process from the SmartPDF web server. Install it once using the instructions in [piper-tts/README.md](piper-tts/README.md) (`scripts\install.ps1`), then start it from the project root in a second terminal:
```powershell
npm run dev:piper
```
Check that it is ready at `http://127.0.0.1:8000/api/health`. In SmartPDF, open Audio Settings and refresh local voices. Without Piper, SmartPDF can still use Browser Web Speech.

---

## Testing & Verification

```bash
# TypeScript type-check + all 17 frontend/server TS test suites
npm run check

# Individual scripts
npm run lint
npm test
```

For the Python TTS backend test suite:
```powershell
.\piper-tts\.venv\Scripts\python.exe -m unittest discover -s .\piper-tts\tests -v
```
