/**
 * Client-side PDF upload validation and filename sanitization helpers.
 */

export const MAX_PDF_UPLOAD_BYTES = 200 * 1024 * 1024; // 200 MB
const PDF_MAGIC_SIGNATURE = [0x25, 0x50, 0x44, 0x46, 0x2d] as const; // "%PDF-"
const MAX_TITLE_CHARS = 160;

/**
 * Validates selected PDF file metadata before reading bytes or invoking PDF.js.
 * Returns a user-facing error message, or null when valid.
 */
export function validatePdfFileSelection(file: {
  name: string;
  type?: string;
  size: number;
}): string | null {
  const nameLower = (file.name || '').toLowerCase();
  const mimeLower = (file.type || '').toLowerCase();
  if (!nameLower.endsWith('.pdf') && mimeLower !== 'application/pdf') {
    return 'Please select a valid PDF document (.pdf).';
  }
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return 'The selected PDF file is empty.';
  }
  if (file.size > MAX_PDF_UPLOAD_BYTES) {
    return 'PDF file exceeds the 200 MB client size limit.';
  }
  return null;
}

/**
 * Checks the first 1024 bytes of a buffer for the standard "%PDF-" file header.
 */
export function hasPdfMagicHeader(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.byteLength, 1024) - PDF_MAGIC_SIGNATURE.length;
  for (let offset = 0; offset <= limit; offset++) {
    let matched = true;
    for (let j = 0; j < PDF_MAGIC_SIGNATURE.length; j++) {
      if (bytes[offset + j] !== PDF_MAGIC_SIGNATURE[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

/**
 * Derives a clean single-line document title from a PDF filename.
 */
export function sanitizeDocumentTitle(fileName: string): string {
  const withoutExt = (fileName || '').trim().replace(/\.pdf$/i, '');
  const cleaned = withoutExt
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TITLE_CHARS);
  return cleaned || 'Untitled PDF';
}
