import 'dotenv/config';
import http from 'http';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, Type } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const isProduction = process.env.NODE_ENV === 'production';

const AI_VOICES = [
  { id: 'Kore', name: 'Kore', gender: 'female', language: 'en-US', description: 'Warm, articulate studio narrator' },
  { id: 'Puck', name: 'Puck', gender: 'male', language: 'en-US', description: 'Crisp, upbeat conversational voice' },
  { id: 'Charon', name: 'Charon', gender: 'male', language: 'en-US', description: 'Deep, calm audiobook baritone' },
  { id: 'Fenrir', name: 'Fenrir', gender: 'male', language: 'en-US', description: 'Clear, authoritative documentary tone' },
  { id: 'Zephyr', name: 'Zephyr', gender: 'female', language: 'en-US', description: 'Light, expressive reading voice' },
] as const;

const VALID_VOICE_IDS = new Set<string>(AI_VOICES.map((v) => v.id));

function createGenAIClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    apiVersion: 'v1beta',
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

async function startServer() {
  const app = express();
  const httpServer = http.createServer(app);
  app.use(express.json({ limit: '15mb' }));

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

  app.post('/api/ai/tts', async (req, res) => {
    const client = createGenAIClient();
    if (!client) {
      res.status(503).json({
        error: 'Cloud AI voice service is not configured. Using browser Web Speech synthesis.',
      });
      return;
    }

    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    const requestedVoice = typeof req.body?.voiceName === 'string' ? req.body.voiceName : 'Kore';
    const voiceName = VALID_VOICE_IDS.has(requestedVoice) ? requestedVoice : 'Kore';
    const style =
      typeof req.body?.style === 'string' && req.body.style.trim()
        ? req.body.style.trim().slice(0, 260)
        : 'Warm, expressive human audiobook narrator with natural conversational cadence, gentle pitch contour, subtle breath pauses at punctuation, and zero robotic flatness';

    if (!text) {
      res.status(400).json({ error: 'Text is required for speech generation.' });
      return;
    }

    const clippedText = text.slice(0, 2400);

    try {
      const response = await client.models.generateContent({
        model: 'gemini-3.8-flash-lite-tts',
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: clippedText,
                speechMetadata: {
                  style,
                },
              },
            ],
          },
        ],
        config: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName },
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
        voiceName,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to generate AI voice audio.';
      res.status(500).json({ error: message });
    }
  });

  app.post('/api/ai/ocr', async (req, res) => {
    const client = createGenAIClient();
    if (!client) {
      res.status(503).json({
        error: 'OCR service requires server-side Gemini configuration.',
      });
      return;
    }

    const imageBase64 = typeof req.body?.imageBase64 === 'string' ? req.body.imageBase64 : '';
    const mimeType = typeof req.body?.mimeType === 'string' ? req.body.mimeType : 'image/jpeg';

    if (!imageBase64 || imageBase64.length < 32) {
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

      const parsed = JSON.parse((response.text ?? '{"paragraphs":[]}').trim()) as {
        paragraphs?: string[];
      };
      const paragraphs = Array.isArray(parsed.paragraphs)
        ? parsed.paragraphs.map((p) => String(p).trim()).filter(Boolean)
        : [];

      res.json({ paragraphs });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'OCR extraction failed.';
      res.status(500).json({ error: message });
    }
  });

  app.post('/api/ai/assistant', async (req, res) => {
    const client = createGenAIClient();
    if (!client) {
      res.status(503).json({
        error: 'AI reading assistant is not configured on this server.',
      });
      return;
    }

    const question = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
    const documentTitle = typeof req.body?.documentTitle === 'string' ? req.body.documentTitle : 'Document';
    const contextText = typeof req.body?.contextText === 'string' ? req.body.contextText.slice(0, 28000) : '';
    const pageNumber = typeof req.body?.pageNumber === 'number' ? req.body.pageNumber : 1;

    if (!question) {
      res.status(400).json({ error: 'Please enter a question or request.' });
      return;
    }

    try {
      const response = await client.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: `Document: "${documentTitle}" (currently viewing page ${pageNumber}).\n\nExtracted Document Text:\n${contextText || '(No text extracted on current page.)'}\n\nUser Request: ${question}`,
        config: {
          systemInstruction:
            'You are a concise, precise reading assistant inside SmartPDF. Answer questions, summarize passages, or define concepts strictly grounded in the provided document text. Keep responses clear, well-structured, and under 220 words unless more detail is explicitly requested. If the answer is not in the provided text, say so clearly.',
        },
      });

      res.json({
        answer: (response.text ?? '').trim() || 'No response generated.',
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'AI assistant request failed.';
      res.status(500).json({ error: message });
    }
  });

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
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`SmartPDF server listening on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start SmartPDF server:', err);
  process.exit(1);
});
