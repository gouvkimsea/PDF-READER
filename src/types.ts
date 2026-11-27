export interface NormalizedRect {
  /** Normalized 0..1 from left of page */
  x: number;
  /** Normalized 0..1 from top of page */
  y: number;
  /** Normalized 0..1 width */
  w: number;
  /** Normalized 0..1 height */
  h: number;
}

export interface SourceSpanSlice {
  /** Index into PDF.js textContent items with str !== undefined (matches TextLayer.textDivs) */
  spanIndex: number;
  /** Character start offset inside the raw PDF text item */
  start: number;
  /** Character end offset (exclusive) inside the raw PDF text item */
  end: number;
}

export interface TextPositionSegment {
  /** Character start index inside SentenceItem.text */
  normStart: number;
  /** Character end index (exclusive) inside SentenceItem.text */
  normEnd: number;
  /** Normalized 0..1 bounding rectangle on the PDF page */
  rect: NormalizedRect;
  /** Index into PDF.js textContent items with str !== undefined */
  spanIndex?: number;
  /** Character start offset inside the raw PDF text item */
  sourceStart?: number;
  /** Character end offset (exclusive) inside the raw PDF text item */
  sourceEnd?: number;
}

export interface WordBox {
  text: string;
  /** Character start index inside Sentence.text */
  startChar: number;
  /** Character end index inside Sentence.text */
  endChar: number;
  /** Primary bounding rect (first line segment for backwards compatibility) */
  rect: NormalizedRect;
  /** All line-segment bounding rects for words wrapped/hyphenated across lines */
  rects?: NormalizedRect[];
  /** Exact slices inside original PDF.js text items for DOM TextLayer calibration */
  sourceSpans?: SourceSpanSlice[];
}

export interface SentenceItem {
  id: string;
  pageNumber: number;
  paragraphId: string;
  paragraphIndex: number;
  sentenceIndex: number;
  text: string;
  rects: NormalizedRect[];
  words: WordBox[];
  sourceSpans?: SourceSpanSlice[];
  /** Ordered run-level mapping from any [normStart, normEnd) in SentenceItem.text to PDF coords & raw items */
  positionMap?: TextPositionSegment[];
  /** Character start/end offsets inside PageTextModel.rawText */
  pageCharStart?: number;
  pageCharEnd?: number;
  isHeaderFooter?: boolean;
  isOcr?: boolean;
}

export interface ParagraphItem {
  id: string;
  pageNumber: number;
  paragraphIndex: number;
  text: string;
  isHeading: boolean;
  fontSize: number;
  rects: NormalizedRect[];
  sentences: SentenceItem[];
  isHeaderFooter?: boolean;
  isOcr?: boolean;
}

export interface PageTextModel {
  pageNumber: number;
  width: number;
  height: number;
  paragraphs: ParagraphItem[];
  sentences: SentenceItem[];
  rawText: string;
  hasExtractableText: boolean;
  isOcrDerived?: boolean;
}

export interface ChapterItem {
  id: string;
  title: string;
  pageNumber: number;
  level: number;
  paragraphId?: string;
}

export interface RawTextSpan {
  text: string;
  /** Viewport pixels from left (axis-aligned bounding box) */
  x: number;
  /** Viewport pixels from top (axis-aligned bounding box) */
  y: number;
  /** Viewport pixel width (axis-aligned bounding box) */
  width: number;
  /** Viewport pixel height (axis-aligned bounding box) */
  height: number;
  fontSize: number;
  hasEOL?: boolean;
  /** Index of the corresponding item in PDF.js TextContent / TextLayer.textDivs */
  spanIndex?: number;
  /** Baseline rotation angle in radians (0 = horizontal LTR) */
  angle?: number;
  /** Exact baseline origin in viewport pixels (used for rotated char rect projection) */
  originX?: number;
  originY?: number;
  /** Advance length along baseline in viewport pixels */
  advanceWidth?: number;
  /** Text direction reported by PDF.js ('ltr' | 'rtl' | 'ttb') */
  dir?: 'ltr' | 'rtl' | 'ttb';
}

export interface ReadingQueueEntry {
  index: number;
  sentenceId: string;
  paragraphId: string;
  pageNumber: number;
  paragraphIndex: number;
  sentenceIndex: number;
  text: string;
  wordCount: number;
  estimatedSecondsAt1x: number;
  cumulativeStartSecondsAt1x: number;
  chapterId?: string;
}

export type ReadingMode = 'document' | 'page' | 'chapter' | 'selection';

export type PlaybackStatus = 'idle' | 'loading' | 'playing' | 'paused';

export type TTSProviderId = 'browser' | 'gemini';

export type VoiceGender = 'all' | 'female' | 'male';

export type NarrationStyleId = 'audiobook' | 'conversational' | 'documentary' | 'academic';

export interface BrowserVoiceOption {
  voiceURI: string;
  name: string;
  lang: string;
  localService: boolean;
  default: boolean;
  inferredGender: 'female' | 'male' | 'neutral';
  qualityTier: 'natural' | 'standard';
  qualityScore: number;
}

export interface AIVoiceOption {
  id: string;
  name: string;
  gender: 'female' | 'male';
  language: string;
  description: string;
}

export interface StoredDocumentMeta {
  id: string;
  title: string;
  fileName: string;
  fileSize: number;
  pageCount: number;
  addedAt: number;
  lastOpenedAt: number;
  isSample?: boolean;
  hasTextLayer?: boolean;
  ocrPages?: Record<number, string[]>;
}

export interface StoredDocumentRecord extends StoredDocumentMeta {
  pdfBytes: ArrayBuffer;
}

export interface ReadingCheckpoint {
  sentenceId: string;
  paragraphId: string;
  pageNumber: number;
  paragraphIndex: number;
  queueIndex: number;
  excerpt: string;
  stoppedAt: number;
}

export interface ReadingPositionState {
  docId: string;
  currentPage: number;
  currentParagraphId: string | null;
  currentSentenceId: string | null;
  progressPercent: number;
  updatedAt: number;
  checkpointSentenceId?: string | null;
  checkpointStoppedAt?: number | null;
}

export interface BookmarkItem {
  id: string;
  docId: string;
  page: number;
  title: string;
  excerpt: string;
  createdAt: number;
}

export interface ReadingNoteItem {
  id: string;
  docId: string;
  page: number;
  sentenceId?: string;
  quote?: string;
  content: string;
  createdAt: number;
  updatedAt: number;
}

export interface SearchMatch {
  id: string;
  pageNumber: number;
  sentenceId: string;
  paragraphId: string;
  snippet: string;
  matchStart: number;
  matchEnd: number;
  rects: NormalizedRect[];
}

export interface UserPreferences {
  theme: 'light' | 'dark';
  speed: number;
  volume: number;
  pitch: number;
  ttsProvider: TTSProviderId;
  userChosenProvider: boolean;
  narrationStyle: NarrationStyleId;
  selectedBrowserVoiceURI: string;
  selectedAiVoice: string;
  languageFilter: string;
  genderFilter: VoiceGender;
}

export interface AssistantMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  pageNumber?: number;
  createdAt: number;
}
