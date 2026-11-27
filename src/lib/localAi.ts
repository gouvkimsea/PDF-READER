/**
 * Optional Local AI Architecture (WebGPU / Local Inference Engine).
 *
 * Strictly optional: SmartPDF's core PDF reading, text extraction, search,
 * annotations, bookmarks, and offline browser speech never depend on this module.
 */

export type LocalAIBackendId = 'none' | 'webgpu' | 'local-engine';

export interface LocalAICapabilities {
  webGpuSupported: boolean;
  webGpuAdapterName: string | null;
  activeBackend: LocalAIBackendId;
  summary: string;
}

export interface LocalAIInferenceRequest {
  prompt: string;
  contextText: string;
  documentTitle: string;
  pageNumber: number;
}

export interface LocalAIProvider {
  readonly id: LocalAIBackendId;
  readonly label: string;
  isAvailable(): Promise<boolean>;
  generateAnswer(request: LocalAIInferenceRequest): Promise<string>;
}

/**
 * Non-blocking capability probe for on-device WebGPU inference readiness.
 * Never sends network requests and fails gracefully on unsupported browsers.
 */
export async function detectLocalAiCapabilities(): Promise<LocalAICapabilities> {
  if (typeof navigator === 'undefined') {
    return {
      webGpuSupported: false,
      webGpuAdapterName: null,
      activeBackend: 'none',
      summary: 'Browser runtime unavailable for local WebGPU detection.',
    };
  }

  const gpu = (
    navigator as Navigator & {
      gpu?: {
        requestAdapter?: () => Promise<{
          info?: { description?: string; vendor?: string; architecture?: string };
        } | null>;
      };
    }
  ).gpu;

  if (!gpu || typeof gpu.requestAdapter !== 'function') {
    return {
      webGpuSupported: false,
      webGpuAdapterName: null,
      activeBackend: 'none',
      summary:
        'WebGPU is not enabled in this browser. Core offline reading, search, notes, and browser speech work natively without AI.',
    };
  }

  try {
    const adapter = await gpu.requestAdapter();
    if (!adapter) {
      return {
        webGpuSupported: false,
        webGpuAdapterName: null,
        activeBackend: 'none',
        summary:
          'No compatible WebGPU adapter detected. Core offline PDF features remain fully available.',
      };
    }

    const adapterName =
      adapter.info?.description ||
      [adapter.info?.vendor, adapter.info?.architecture].filter(Boolean).join(' ') ||
      'WebGPU Hardware Adapter';

    return {
      webGpuSupported: true,
      webGpuAdapterName: adapterName,
      activeBackend: 'webgpu',
      summary: `WebGPU ready (${adapterName}) for optional on-device model runtimes (WebLLM / Transformers.js).`,
    };
  } catch {
    return {
      webGpuSupported: false,
      webGpuAdapterName: null,
      activeBackend: 'none',
      summary: 'Local WebGPU check skipped. Core offline PDF features remain fully available.',
    };
  }
}

/**
 * Offline extractive fallback helper: finds the most relevant sentences locally
 * from extracted PDF text using keyword overlap (zero network, zero model download).
 */
export function buildOfflineLocalExcerptAnswer(
  question: string,
  pageText: string,
  pageNumber: number
): string {
  const cleanPage = pageText.trim();
  if (!cleanPage) {
    return `No extracted text is available on Page ${pageNumber} to inspect offline.`;
  }

  const stopWords = new Set([
    'the', 'and', 'for', 'with', 'that', 'this', 'from', 'what', 'when', 'where',
    'which', 'about', 'into', 'have', 'does', 'page', 'explain', 'summarize', 'list',
    'key', 'main', 'tell', 'give', 'how', 'why', 'are', 'was', 'were',
  ]);

  const keywords = question
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !stopWords.has(w));

  const sentences = cleanPage
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 15);

  if (sentences.length === 0) {
    return `Offline excerpt (Page ${pageNumber}): ${cleanPage.slice(0, 320)}`;
  }

  if (keywords.length === 0) {
    const preview = sentences.slice(0, 3).join(' ');
    return `Offline summary excerpt from Page ${pageNumber}:\n\n${preview}`;
  }

  const scored = sentences
    .map((sentence, idx) => {
      const lower = sentence.toLowerCase();
      let score = 0;
      for (const kw of keywords) {
        if (lower.includes(kw)) score += 1;
      }
      return { sentence, score, idx };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .slice(0, 3)
    .sort((a, b) => a.idx - b.idx);

  if (scored.length === 0) {
    const lead = sentences.slice(0, 2).join(' ');
    return `Offline mode is active (no cloud AI connection). Closest passage on Page ${pageNumber}:\n\n${lead}`;
  }

  return `Offline match from Page ${pageNumber} (local keyword search):\n\n${scored
    .map((s) => `• ${s.sentence}`)
    .join('\n')}`;
}
