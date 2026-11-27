/// <reference lib="webworker" />

import {
  buildOcrPageModel,
  detectChaptersFromPages,
  extractPageStructure,
} from '../lib/textExtraction';
import type { ChapterItem, PageTextModel, RawTextSpan } from '../types';

export type ExtractionWorkerRequest =
  | {
      id: number;
      type: 'extractPage';
      pageNumber: number;
      spans: RawTextSpan[];
      pageWidth: number;
      pageHeight: number;
      ocrParagraphs?: string[];
    }
  | {
      id: number;
      type: 'detectChapters';
      pages: PageTextModel[];
    };

export type ExtractionWorkerResponse =
  | {
      id: number;
      type: 'extractPageResult';
      model: PageTextModel;
    }
  | {
      id: number;
      type: 'detectChaptersResult';
      chapters: ChapterItem[];
    }
  | {
      id: number;
      type: 'error';
      error: string;
    };

self.onmessage = (event: MessageEvent<ExtractionWorkerRequest>) => {
  const msg = event.data;
  try {
    if (msg.type === 'extractPage') {
      const extracted = extractPageStructure(
        msg.pageNumber,
        msg.spans,
        msg.pageWidth,
        msg.pageHeight
      );
      const model =
        !extracted.hasExtractableText && msg.ocrParagraphs && msg.ocrParagraphs.length > 0
          ? buildOcrPageModel(msg.pageNumber, msg.ocrParagraphs, msg.pageWidth, msg.pageHeight)
          : extracted;

      const response: ExtractionWorkerResponse = {
        id: msg.id,
        type: 'extractPageResult',
        model,
      };
      self.postMessage(response);
      return;
    }

    if (msg.type === 'detectChapters') {
      const chapters = detectChaptersFromPages(msg.pages);
      const response: ExtractionWorkerResponse = {
        id: msg.id,
        type: 'detectChaptersResult',
        chapters,
      };
      self.postMessage(response);
    }
  } catch (err) {
    const response: ExtractionWorkerResponse = {
      id: msg.id,
      type: 'error',
      error: err instanceof Error ? err.message : 'Text extraction worker failed.',
    };
    self.postMessage(response);
  }
};
