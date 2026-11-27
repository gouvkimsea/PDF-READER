/**
 * Zero-dependency standards-compliant PDF 1.4 generator.
 * Produces real multi-page PDF documents with Helvetica text layers, chapters/outlines,
 * AND a genuine image-only scanned PDF (zero text operators) for testing OCR & scanned warnings.
 */

interface PageSpec {
  blocks: Array<{
    type: 'title' | 'heading' | 'body' | 'meta';
    text: string;
  }>;
  outlineTitle?: string;
}

function escapePdfString(str: string): string {
  // Replace non-ASCII punctuation with safe WinAnsi ASCII equivalents
  const ascii = str
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\u2014/g, ' -- ')
    .replace(/\u2013/g, '-')
    .replace(/\u2026/g, '...');
  return ascii.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function wrapText(text: string, maxCharsPerLine: number): string[] {
  const words = text.trim().split(/\s+/);
  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    if (!current) {
      current = word;
    } else if (current.length + 1 + word.length <= maxCharsPerLine) {
      current += ` ${word}`;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

function buildTextPdfBytes(title: string, pages: PageSpec[]): Uint8Array {
  const objects: string[] = [];
  const addObj = (body: string): number => {
    objects.push(body);
    return objects.length;
  };

  // Reserve obj 1 (Catalog), obj 2 (Pages), obj 3 (Font Regular), obj 4 (Font Bold)
  const catalogId = addObj('');
  const pagesId = addObj('');
  const fontRegularId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const fontBoldId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>');

  const pageIds: number[] = [];
  const outlineEntries: Array<{ title: string; pageObjId: number }> = [];

  const pageWidth = 612;
  const pageHeight = 792;
  const marginX = 64;

  pages.forEach((page, pageIdx) => {
    const commands: string[] = [];
    let y = pageHeight - 72;

    // Subtle header line on pages after page 1
    if (pageIdx > 0) {
      commands.push('0.88 0.9 0.93 RG 0.6 w');
      commands.push(`${marginX} ${pageHeight - 48} m ${pageWidth - marginX} ${pageHeight - 48} l S`);
    }

    for (const block of page.blocks) {
      let font = '/F1';
      let fontSize = 11.5;
      let lineHeight = 17.5;
      let maxChars = 76;
      let spaceAfter = 14;
      let color = '0.1 0.13 0.18 rg';

      if (block.type === 'title') {
        font = '/F2';
        fontSize = 21;
        lineHeight = 27;
        maxChars = 42;
        spaceAfter = 12;
        color = '0.06 0.09 0.16 rg';
      } else if (block.type === 'heading') {
        font = '/F2';
        fontSize = 14.5;
        lineHeight = 20;
        maxChars = 58;
        spaceAfter = 10;
        color = '0.08 0.15 0.32 rg';
      } else if (block.type === 'meta') {
        font = '/F1';
        fontSize = 10;
        lineHeight = 14;
        maxChars = 84;
        spaceAfter = 20;
        color = '0.35 0.41 0.5 rg';
      }

      const lines = wrapText(block.text, maxChars);
      commands.push(color);
      for (const line of lines) {
        if (y < 68) break;
        commands.push(`BT ${font} ${fontSize} Tf ${marginX} ${y.toFixed(1)} Td (${escapePdfString(line)}) Tj ET`);
        y -= lineHeight;
      }
      y -= spaceAfter;
    }

    // Footer page number
    commands.push('0.45 0.5 0.58 rg');
    commands.push(
      `BT /F1 9 Tf ${(pageWidth / 2 - 18).toFixed(1)} 36 Td (${escapePdfString(`Page ${pageIdx + 1}`)}) Tj ET`
    );

    const stream = commands.join('\n');
    const contentId = addObj(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
    const pageObjId = addObj(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /Font << /F1 ${fontRegularId} 0 R /F2 ${fontBoldId} 0 R >> >> /Contents ${contentId} 0 R >>`
    );
    pageIds.push(pageObjId);

    if (page.outlineTitle) {
      outlineEntries.push({ title: page.outlineTitle, pageObjId });
    }
  });

  // Build PDF Outlines (Bookmarks / Chapters)
  let outlinesId: number | null = null;
  if (outlineEntries.length > 0) {
    outlinesId = addObj('');
    const itemIds = outlineEntries.map(() => addObj(''));
    itemIds.forEach((id, idx) => {
      const entry = outlineEntries[idx];
      const prev = idx > 0 ? `/Prev ${itemIds[idx - 1]} 0 R` : '';
      const next = idx < itemIds.length - 1 ? `/Next ${itemIds[idx + 1]} 0 R` : '';
      objects[id - 1] = `<< /Title (${escapePdfString(entry.title)}) /Parent ${outlinesId} 0 R ${prev} ${next} /Dest [${entry.pageObjId} 0 R /Fit] >>`;
    });
    objects[outlinesId - 1] = `<< /Type /Outlines /First ${itemIds[0]} 0 R /Last ${itemIds[itemIds.length - 1]} 0 R /Count ${itemIds.length} >>`;
  }

  const infoId = addObj(`<< /Title (${escapePdfString(title)}) /Producer (SmartPDF Studio) >>`);

  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;
  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R ${outlinesId ? `/Outlines ${outlinesId} 0 R` : ''} >>`;

  return serializePdfObjects(objects, catalogId, infoId);
}

/**
 * Build a genuine 1-page image-only PDF (contains an embedded RGB bitmap XObject and ZERO text layer).
 * Used to test and demonstrate scanned-document detection and optional OCR extraction.
 */
function buildImageOnlyScannedPdfBytes(): Uint8Array {
  const width = 240;
  const height = 310;
  const pixels = new Uint8Array(width * height * 3);

  // Fill with subtle aged archival paper tone
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 3;
      const grain = ((x * 13 + y * 29) % 7) - 3;
      pixels[idx] = Math.min(255, Math.max(0, 245 + grain));
      pixels[idx + 1] = Math.min(255, Math.max(0, 242 + grain));
      pixels[idx + 2] = Math.min(255, Math.max(0, 234 + grain));
    }
  }

  const fillRect = (rx: number, ry: number, rw: number, rh: number, r: number, g: number, b: number) => {
    for (let y = Math.max(0, ry); y < Math.min(height, ry + rh); y++) {
      for (let x = Math.max(0, rx); x < Math.min(width, rx + rw); x++) {
        const idx = (y * width + x) * 3;
        pixels[idx] = r;
        pixels[idx + 1] = g;
        pixels[idx + 2] = b;
      }
    }
  };

  // Draw crisp scanned document frame, title bar, simulated facsimile lines, and botanical diagram
  fillRect(16, 16, width - 32, 2, 70, 76, 88);
  fillRect(16, height - 18, width - 32, 2, 70, 76, 88);
  fillRect(16, 16, 2, height - 32, 70, 76, 88);
  fillRect(width - 18, 16, 2, height - 32, 70, 76, 88);

  // Simulated heading bar (raster only, no PDF text objects)
  fillRect(32, 34, 148, 8, 34, 42, 56);
  fillRect(32, 48, 92, 4, 100, 110, 125);
  fillRect(32, 58, width - 64, 1, 160, 168, 178);

  // Simulated scanned paragraph strokes
  const paraRows = [74, 84, 94, 104, 122, 132, 142, 152, 224, 234, 244, 254, 264];
  paraRows.forEach((rowY, idx) => {
    const lineWidth = idx % 4 === 3 ? 115 : 168 - (idx % 3) * 14;
    fillRect(32, rowY, lineWidth, 3, 55, 62, 74);
  });

  // Specimen sketch box in the middle
  fillRect(32, 168, width - 64, 44, 232, 236, 240);
  fillRect(32, 168, width - 64, 1, 130, 140, 155);
  fillRect(32, 212, width - 64, 1, 130, 140, 155);
  // Stylized leaf/wave silhouette inside box
  for (let i = 0; i < 120; i++) {
    const lx = 58 + i;
    const ly = Math.round(190 + Math.sin(i * 0.1) * 11);
    fillRect(lx, ly, 2, 3, 45, 92, 74);
  }

  // Hex-encode RGB image stream for ASCIIHexDecode (simple & universally supported by PDF.js)
  let hex = '';
  for (let i = 0; i < pixels.length; i++) {
    hex += pixels[i].toString(16).padStart(2, '0');
  }
  hex += '>';

  const objects: string[] = [];
  const addObj = (body: string): number => {
    objects.push(body);
    return objects.length;
  };

  const catalogId = addObj('');
  const pagesId = addObj('');
  const imgId = addObj(
    `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length ${hex.length} >>\nstream\n${hex}\nendstream`
  );
  const contentStream = `q\n612 0 0 792 0 0 cm\n/Im1 Do\nQ`;
  const contentId = addObj(`<< /Length ${contentStream.length} >>\nstream\n${contentStream}\nendstream`);
  const pageId = addObj(
    `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im1 ${imgId} 0 R >> >> /Contents ${contentId} 0 R >>`
  );
  const infoId = addObj(`<< /Title (Scanned Field Notes - Image Only) /Producer (SmartPDF Studio) >>`);

  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageId} 0 R] /Count 1 >>`;
  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;

  return serializePdfObjects(objects, catalogId, infoId);
}

function serializePdfObjects(objects: string[], catalogId: number, infoId: number): Uint8Array {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const offsets: number[] = [0];
  let byteLength = 0;

  const pushStr = (s: string) => {
    const bytes = encoder.encode(s);
    chunks.push(bytes);
    byteLength += bytes.length;
  };

  pushStr('%PDF-1.4\n%\xFF\xFF\xFF\xFF\n');

  objects.forEach((body, idx) => {
    offsets.push(byteLength);
    pushStr(`${idx + 1} 0 obj\n${body}\nendobj\n`);
  });

  const xrefOffset = byteLength;
  pushStr(`xref\n0 ${objects.length + 1}\n`);
  pushStr('0000000000 65535 f \n');
  for (let i = 1; i < offsets.length; i++) {
    pushStr(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }

  pushStr(
    `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R /Info ${infoId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  );

  const out = new Uint8Array(byteLength);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.length;
  }
  return out;
}

export interface SampleDocumentBundle {
  id: string;
  title: string;
  fileName: string;
  bytes: Uint8Array;
  pageCount: number;
  hasTextLayer: boolean;
}

export function createSampleDocuments(): SampleDocumentBundle[] {
  const deepReadingPages: PageSpec[] = [
    {
      outlineTitle: 'Chapter 1: Foundations of Multimodal Reading',
      blocks: [
        { type: 'title', text: 'The Architecture of Deep Reading & Audio Comprehension' },
        { type: 'meta', text: 'SmartPDF Editorial Monograph  |  4 Pages  |  Synchronized Reading Edition' },
        { type: 'heading', text: 'Chapter 1: Foundations of Multimodal Reading' },
        {
          type: 'body',
          text: 'Modern reading rarely happens in a single silent sitting. Researchers, students, and engineers move across dense technical manuals, academic journals, and long-form essays while balancing visual fatigue and time constraints. Combining crisp typographic page rendering with synchronized spoken narration transforms passive documents into an active, dual-channel study workspace.',
        },
        {
          type: 'body',
          text: 'When the eyes follow highlighted sentences while the ears track spoken cadence, working memory receives two complementary signals. Visual scanning anchors spatial structure, tables, and headings on the page. Spoken rhythm guides sustained pacing and reduces skipping across complex clauses.',
        },
        {
          type: 'body',
          text: 'Click any sentence directly on this page to begin narration from that exact line. You can adjust playback speed between 0.5x and 2.0x, jump between paragraphs, or switch from browser speech synthesis to cloud neural voices at any time.',
        },
      ],
    },
    {
      outlineTitle: 'Chapter 2: Reading Order and Text Extraction',
      blocks: [
        { type: 'heading', text: 'Chapter 2: Reading Order and Text Extraction' },
        {
          type: 'body',
          text: 'Portable Document Format files were originally designed as digital printing plates rather than semantic text streams. Inside a PDF, individual words or glyph fragments are positioned with exact page coordinates, often out of logical sequence when exported from complex layout tools.',
        },
        {
          type: 'body',
          text: 'A reliable audio reader must reconstruct human reading order before synthesizing a single syllable. Text spans are sorted top-to-bottom within columns, rejoined across line breaks, and de-hyphenated cleanly so words remain intact. Empty blocks and redundant whitespace are stripped before building the reading queue.',
        },
        {
          type: 'heading', text: 'Coordinate-Locked Sentence Highlighting',
        },
        {
          type: 'body',
          text: 'Each extracted sentence preserves normalized coordinate rectangles derived directly from the underlying PDF glyphs. Because these rectangles live in page-relative coordinates, synchronized highlights remain locked to the exact words even when you zoom in, zoom out, or resize your reading window.',
        },
      ],
    },
    {
      outlineTitle: 'Chapter 3: Pacing, Prosody, and Voice Selection',
      blocks: [
        { type: 'heading', text: 'Chapter 3: Pacing, Prosody, and Voice Selection' },
        {
          type: 'body',
          text: 'Listening speed is deeply personal and changes with the density of the text. Familiar narrative prose often feels natural at 1.25x or 1.5x speed, whereas legal contracts or mathematical proofs benefit from a measured 0.75x or 1.0x cadence. Smooth speed switching lets listeners adapt without losing their place in the document.',
        },
        {
          type: 'body',
          text: 'Voice engines also differ dramatically across platforms. Built-in browser speech synthesis works offline with zero latency, offering local operating system voices across multiple languages. Neural cloud voices add studio-grade phrasing, warmer timbre, and natural breath pauses for long listening sessions.',
        },
        {
          type: 'body',
          text: 'SmartPDF splits overly long sentences into manageable speech chunks to prevent browser queue stalls while keeping sentence highlights synchronized. When playback reaches the bottom of a page, the reader advances seamlessly to the first paragraph of the following page.',
        },
      ],
    },
    {
      outlineTitle: 'Chapter 4: Active Annotation and Retention',
      blocks: [
        { type: 'heading', text: 'Chapter 4: Active Annotation and Retention' },
        {
          type: 'body',
          text: 'Listening becomes far more durable when paired with lightweight capture tools. Dropping a bookmark preserves critical pages for rapid review, while margin notes link your own observations directly to a page number and quoted passage.',
        },
        {
          type: 'body',
          text: 'Every uploaded PDF, reading position, bookmark, and note is persisted locally inside your browser IndexedDB storage. Refreshing the tab or returning the next day restores your library and lets you resume playback from the exact sentence where you paused.',
        },
        {
          type: 'body',
          text: 'For scanned archives or image-only PDFs that lack an embedded text layer, SmartPDF detects the absence of extractable text and offers optional optical character recognition so even legacy documents can be read aloud.',
        },
      ],
    },
  ];

  const sample1Bytes = buildTextPdfBytes(
    'The Architecture of Deep Reading & Audio Comprehension',
    deepReadingPages
  );

  const scannedBytes = buildImageOnlyScannedPdfBytes();

  return [
    {
      id: 'sample-deep-reading',
      title: 'The Architecture of Deep Reading & Audio Comprehension',
      fileName: 'Architecture-of-Deep-Reading.pdf',
      bytes: sample1Bytes,
      pageCount: deepReadingPages.length,
      hasTextLayer: true,
    },
    {
      id: 'sample-scanned-archive',
      title: 'Scanned Field Notes (Image-Only PDF)',
      fileName: 'Scanned-Field-Notes-Image-Only.pdf',
      bytes: scannedBytes,
      pageCount: 1,
      hasTextLayer: false,
    },
  ];
}
