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

export interface WordBox {
  text: string;
  /** Character start index inside Sentence.text */
  startChar: number;
  /** Character end index inside Sentence.text */
  endChar: number;
  rect: NormalizedRect;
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
  /** Viewport pixels from left */
  x: number;
  /** Viewport pixels from top */
  y: number;
  /** Viewport pixel width */
  width: number;
  /** Viewport pixel height */
  height: number;
  fontSize: number;
  hasEOL?: boolean;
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
