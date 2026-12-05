import 'dotenv/config';
import http from 'http';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, Type } from '@google/genai';
import {
  AiSlidingWindowRateLimiter,
  isPlainJsonObject,
  parseOcrParagraphsResponse,
  sanitizeAssistantInput,
  sanitizeTtsInput,
  SERVER_SECURITY_HEADERS,
  validateOcrImageBase64,
} from './src/lib/serverSecurity';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const HOST = (process.env.HOST || '127.0.0.1').trim();
const isProduction = process.env.NODE_ENV === 'production';
const ALLOWED_OCR_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const AI_RATE_LIMIT_MAX = 45;
const AI_RATE_LIMIT_WINDOW_MS = 60_000;
const aiRateLimiter = new AiSlidingWindowRateLimiter(AI_RATE_LIMIT_MAX, AI_RATE_LIMIT_WINDOW_MS);

function applySecurityHeaders(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
) {
  for (const [header, value] of Object.entries(SERVER_SECURITY_HEADERS)) {
    res.setHeader(header, value);
  }
  if (req.path.startsWith('/api/')) {
    res.setHeader('Cache-Control', 'no-store');
  }
  next();
}

function checkAiRateLimit(req: express.Request, res: express.Response, next: express.NextFunction) {
  const clientIp = req.ip || req.socket.remoteAddress || 'local';
  const result = aiRateLimiter.consume(clientIp);
  res.setHeader('X-RateLimit-Limit', String(AI_RATE_LIMIT_MAX));
  res.setHeader('X-RateLimit-Remaining', String(result.remaining));
  if (!result.allowed) {
    res.setHeader('Retry-After', String(result.retryAfterSeconds));
    res.status(429).json({
      error: 'Too many AI requests from this client. Please retry shortly.',
    });
    return;
  }
  next();
}

const AI_VOICES = [
  { id: 'Kore', name: 'Kore', gender: 'female', language: 'en-US', description: 'Warm, articulate studio narrator' },
  { id: 'Puck', name: 'Puck', gender: 'male', language: 'en-US', description: 'Crisp, upbeat conversational voice' },
  { id: 'Charon', name: 'Charon', gender: 'male', language: 'en-US', description: 'Deep, calm audiobook baritone' },
  { id: 'Fenrir', name: 'Fenrir', gender: 'male', language: 'en-US', description: 'Clear, authoritative documentary tone' },
  { id: 'Zephyr', name: 'Zephyr', gender: 'female', language: 'en-US', description: 'Light, expressive reading voice' },
] as const;

const VALID_VOICE_IDS = new Set<string>(AI_VOICES.map((v) => v.id));

let cachedGenAIApiKey = '';
let cachedGenAIClient: GoogleGenAI | null = null;

function createGenAIClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim() || '';
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    cachedGenAIApiKey = '';
    cachedGenAIClient = null;
    return null;
  }
  if (cachedGenAIClient && cachedGenAIApiKey === apiKey) {
    return cachedGenAIClient;
  }
  cachedGenAIApiKey = apiKey;
  cachedGenAIClient = new GoogleGenAI({
    apiKey,
    apiVersion: 'v1beta',
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
  return cachedGenAIClient;
}

function requireGenAIClient(res: express.Response, unavailableMessage: string): GoogleGenAI | null {
  const client = createGenAIClient();
  if (!client) {
    res.status(503).json({ error: unavailableMessage });
    return null;
  }
  return client;
}

const UPSTREAM_AI_TIMEOUT_MS = 45_000;

function sendUpstreamAiError(res: express.Response, err: unknown, fallbackMessage: string): void {
  const name = err && typeof err === 'object' && 'name' in err ? String((err as { name?: unknown }).name) : '';
  if (name === 'TimeoutError' || name === 'AbortError') {
    res.status(504).json({ error: 'Upstream AI request timed out. Please retry.' });
    return;
  }
  res.status(500).json({ error: fallbackMessage });
}

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  const httpServer = http.createServer(app);
  httpServer.headersTimeout = 15_000;
  httpServer.requestTimeout = 90_000;
  httpServer.keepAliveTimeout = 5_000;
  const standardJsonParser = express.json({ limit: '64kb' });
  const ocrJsonParser = express.json({ limit: '15mb' });

  app.use(applySecurityHeaders);
  app.use('/api/ai/', checkAiRateLimit);

  app.get('/api/health', (_req, res) => {
    const client = createGenAIClient();
    res.json({
      status: 'ok',
      service: 'smartpdf-web',
      geminiConfigured: Boolean(client),
      uptimeSec: Math.floor(process.uptime()),
    });
  });

  app.get('/api/ai/status', (_req, res) => {
    const client = createGenAIClient();
    res.json({
      available: Boolean(client),
      providerName: 'Gemini Neural Voice',
      voices: AI_VOICES,
      models: {
        tts: 'gemini-3.8-flash-lite-tts',
        ocr: 'gemini-4-hydrogen',
        assistant: 'gemini-4-hydrogen',
      },
    });
  });

  app.post('/api/ai/tts', standardJsonParser, async (req, res) => {
    const client = requireGenAIClient(
      res,
      'Cloud AI voice service is not configured. Using browser Web Speech synthesis.'
    );
    if (!client) return;

    const sanitizedTts = sanitizeTtsInput(req.body, VALID_VOICE_IDS);
    if (!sanitizedTts) {
      res.status(400).json({ error: 'Text is required for speech generation.' });
      return;
    }

    try {
      const response = await client.models.generateContent({
        model: 'gemini-3.8-flash-lite-tts',
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: sanitizedTts.text,
                speechMetadata: {
                  style: sanitizedTts.style,
                },
              },
            ],
          },
        ],
        config: {
          abortSignal: AbortSignal.timeout(UPSTREAM_AI_TIMEOUT_MS),
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: sanitizedTts.voiceName },
            },
          },
        },
      });

      const base64Audio = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
      if (!base64Audio) {
        res.status(502).json({ error: 'No audio data was returned by the neural speech service.' });
        return;
      }

      res.json({
        audioBase64: base64Audio,
        mimeType: 'audio/wav',
        voiceName: sanitizedTts.voiceName,
      });
    } catch (err) {
      sendUpstreamAiError(res, err, 'Failed to generate AI voice audio.');
    }
  });

  app.post('/api/ai/ocr', ocrJsonParser, async (req, res) => {
    const client = requireGenAIClient(res, 'OCR service requires server-side Gemini configuration.');
    if (!client) return;

    if (!isPlainJsonObject(req.body)) {
      res.status(400).json({ error: 'JSON object request body is required for OCR.' });
      return;
    }

    const rawMime = typeof req.body.mimeType === 'string' ? req.body.mimeType.trim() : 'image/jpeg';
    const mimeType = ALLOWED_OCR_MIME_TYPES.has(rawMime) ? rawMime : '';

    if (!mimeType) {
      res.status(400).json({ error: 'Unsupported OCR image format (use PNG, JPEG, or WebP).' });
      return;
    }

    const imageBase64 = validateOcrImageBase64(req.body.imageBase64);
    if (!imageBase64) {
      res.status(400).json({ error: 'Valid base64 page image is required for OCR.' });
      return;
    }

    try {
      const response = await client.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: {
          parts: [
            {
              inlineData: {
                mimeType,
                data: imageBase64,
              },
            },
            {
              text: 'Perform accurate OCR on this scanned document page. Extract all readable text in natural reading order grouped into clean paragraphs. Do not invent text that is not visible in the image.',
            },
          ],
        },
        config: {
          abortSignal: AbortSignal.timeout(UPSTREAM_AI_TIMEOUT_MS),
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              paragraphs: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: 'Extracted paragraphs in natural top-to-bottom reading order.',
              },
            },
          },
        },
      });

      const paragraphs = parseOcrParagraphsResponse(response.text);
      res.json({ paragraphs });
    } catch (err) {
      sendUpstreamAiError(res, err, 'OCR extraction failed.');
    }
  });

  app.post('/api/ai/assistant', standardJsonParser, async (req, res) => {
    const client = requireGenAIClient(res, 'AI reading assistant is not configured on this server.');
    if (!client) return;

    const sanitized = sanitizeAssistantInput(req.body);
    if (!sanitized) {
      res.status(400).json({ error: 'Please enter a question or request.' });
      return;
    }

    try {
      const response = await client.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: `Document: "${sanitized.documentTitle}" (currently viewing page ${sanitized.pageNumber}).\n\nExtracted Document Text:\n${sanitized.contextText || '(No text extracted on current page.)'}\n\nUser Request: ${sanitized.question}`,
        config: {
          abortSignal: AbortSignal.timeout(UPSTREAM_AI_TIMEOUT_MS),
          systemInstruction:
            'You are a concise, precise reading assistant inside SmartPDF. Answer questions, summarize passages, or define concepts strictly grounded in the provided document text. Keep responses clear, well-structured, and under 220 words unless more detail is explicitly requested. If the answer is not in the provided text, say so clearly.',
        },
      });

      res.json({
        answer: (response.text ?? '').trim() || 'No response generated.',
      });
    } catch (err) {
      sendUpstreamAiError(res, err, 'AI assistant request failed.');
    }
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  app.use(
    '/api',
    (err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
      if (err && typeof err === 'object' && 'status' in err) {
        const statusCode = Number((err as { status?: unknown }).status);
        if (statusCode === 413) {
          res.status(413).json({ error: 'Request payload exceeds the maximum allowed size.' });
          return;
        }
        if (statusCode === 400) {
          res.status(400).json({ error: 'Malformed JSON request body.' });
          return;
        }
      }
      next(err);
    }
  );

  let viteServer: { close: () => Promise<void> } | null = null;

  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const disableHmr = process.env.DISABLE_HMR === 'true';
    const vite = await createViteServer({
      server: {
        port: PORT,
        middlewareMode: true,
        allowedHosts: true,
        ws: { server: httpServer },
        ...(disableHmr ? { hmr: false } : {}),
      },
      appType: 'spa',
    });
    viteServer = vite;
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(
      express.static(distPath, {
        maxAge: '1y',
        setHeaders: (res, filePath) => {
          const normalized = filePath.replace(/\\/g, '/');
          if (
            normalized.endsWith('.html') ||
            normalized.endsWith('/sw.js') ||
            normalized.endsWith('/registerSW.js') ||
            normalized.endsWith('.webmanifest')
          ) {
            res.setHeader('Cache-Control', 'no-cache');
          } else if (normalized.includes('/assets/')) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          }
        },
      })
    );
    app.get('*', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  let isShuttingDown = false;
  const shutdown = (signal: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    const forceTimer = setTimeout(() => process.exit(1), 5_000);
    forceTimer.unref();

    httpServer.close(() => {
      void (viteServer ? viteServer.close() : Promise.resolve())
        .catch(() => {})
        .finally(() => {
          clearTimeout(forceTimer);
          process.exit(0);
        });
    });
    console.log(`Received ${signal}; shutting down SmartPDF server gracefully.`);
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));

  httpServer.listen(PORT, HOST, () => {
    console.log(`SmartPDF server listening on http://${HOST}:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start SmartPDF server:', err);
  process.exit(1);
});
