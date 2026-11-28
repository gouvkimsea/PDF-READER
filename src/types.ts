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

export type ParagraphContentKind =
  | 'heading'
  | 'body'
  | 'table'
  | 'footnote'
  | 'header_footer'
  | 'list'
  | 'code';

export type SkipReason = 'page_number' | 'running_header' | 'running_footer';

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
  contentKind?: ParagraphContentKind;
  isHeaderFooter?: boolean;
  isFootnote?: boolean;
  isTableRow?: boolean;
  tableHeaders?: string[];
  tableCells?: string[];
  columnIndex?: number;
  skipReason?: SkipReason;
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
  contentKind?: ParagraphContentKind;
  headingLevel?: number;
  isHeaderFooter?: boolean;
  isFootnote?: boolean;
  isTable?: boolean;
  tableHeaders?: string[];
  columnIndex?: number;
  skipReason?: SkipReason;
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
  isHeading?: boolean;
  contentKind?: ParagraphContentKind;
  preprocessContext?: {
    isHeading?: boolean;
    isListItem?: boolean;
    isTableRow?: boolean;
    isCodeBlock?: boolean;
    tableHeaders?: string[];
    tableCells?: string[];
  };
}

export type ReadingMode = 'document' | 'page' | 'chapter' | 'selection';

export type PlaybackStatus = 'idle' | 'loading' | 'playing' | 'paused';

export type TTSProviderId = 'browser' | 'piper' | 'gemini';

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

export interface PiperVoiceOption {
  id: string;
  sample_rate: number;
  language: string;
  quality: string;
  num_speakers: number;
  model_version?: string;
  language_name?: string;
  accent?: string;
  country?: string;
  size_bytes?: number;
  size_mb?: number;
  phoneme_type?: string;
  compatible?: boolean;
  compatibility_summary?: string;
  compatibility_warnings?: string[];
  is_default?: boolean;
}

export interface PiperVoiceCatalogItem {
  id: string;
  name: string;
  language_code: string;
  language_name: string;
  accent: string;
  quality: string;
  sample_rate: number;
  num_speakers: number;
  estimated_size_mb: number;
  description: string;
  installed: boolean;
  is_default: boolean;
  size_bytes: number;
  compatible: boolean;
}

export interface PiperVoiceValidationResult {
  id: string;
  valid: boolean;
  compatible: boolean;
  onnx_exists: boolean;
  config_exists: boolean;
  size_bytes: number;
  sample_rate: number;
  language_code: string;
  language_name: string;
  accent: string;
  quality: string;
  phoneme_type: string;
  piper_version: string;
  model_version: string;
  summary: string;
  warnings: string[];
  errors: string[];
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
  audioTimeMs?: number;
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
  checkpointAudioTimeMs?: number | null;
  checkpointVoiceId?: string | null;
  checkpointSpeed?: number | null;
  checkpointRevision?: number | null;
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

export interface SpokenContentPreferences {
  includeHeadings: boolean;
  includeBody: boolean;
  includeTables: boolean;
  includeFootnotes: boolean;
  includeHeadersFooters: boolean;
  mathExpressions: boolean;
  abbreviations: boolean;
}

export interface PreprocessingDecisionRecord {
  id: string;
  pageNumber: number;
  paragraphId: string;
  sentenceId?: string;
  contentKind: ParagraphContentKind;
  action: 'included' | 'skipped' | 'transformed';
  reason: string;
  originalText: string;
  spokenText: string | null;
  appliedRules: string[];
  columnIndex?: number;
  headingLevel?: number;
  queueIndex?: number;
}

export interface UserPreferences {
  theme: 'light' | 'dark';
  speed: number;
  volume: number;
  pitch: number;
  ttsProvider: TTSProviderId;
  userChosenProvider: boolean;
  allowExternalTtsProviders: boolean;
  narrationStyle: NarrationStyleId;
  selectedBrowserVoiceURI: string;
  selectedPiperVoice: string;
  selectedAiVoice: string;
  languageFilter: string;
  genderFilter: VoiceGender;
  voiceSelectionMode: 'auto' | 'manual';
  autoPageNavigation: boolean;
  spokenContent: SpokenContentPreferences;
}

export interface AssistantMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  pageNumber?: number;
  createdAt: number;
}

export type DashboardSection =
  | 'tts'
  | 'reader'
  | 'voices'
  | 'audio'
  | 'history'
  | 'performance'
  | 'settings';

export interface GenerationHistoryEntry {
  id: string;
  createdAt: number;
  source: 'tts' | 'reader';
  documentTitle?: string;
  pageNumber?: number;
  inputText: string;
  spokenText: string;
  voiceId: string;
  provider: TTSProviderId;
  speed: number;
  durationSec: number;
  synthMs: number;
  rtf: number;
  cached: boolean;
  alignmentMode: 'piper-phoneme-duration' | 'sentence-only';
  status: 'completed' | 'error';
  errorMessage?: string;
  cacheKey?: string;
}

export interface PiperLatencySample {
  id: string;
  timestamp: number;
  voiceId: string;
  textPreview: string;
  textLength: number;
  synthMs: number;
  audioDurationMs: number;
  rtf: number;
  cached: boolean;
}

export interface PiperBackendMetrics {
  cpu_count: number;
  intra_op_threads: number;
  process_cpu_percent: number;
  cpu_metric_kind: 'measured' | 'estimated';
  process_rss_mb: number;
  system_total_ram_mb: number;
  system_ram_used_percent: number;
  ram_metric_kind: 'measured' | 'estimated';
  current_voice: string;
  loaded_voices: string[];
  model_loading_status: 'ready' | 'loading' | 'unloaded' | 'error';
  model_last_error: string | null;
  active_workers: number;
  queued_requests: number;
  active_inferences: number;
  cached_models_loaded: number;
  model_cache_hits: number;
  total_syntheses: number;
  total_audio_sec: number;
  total_chars_generated: number;
  avg_synthesis_ms: number;
  avg_rtf: number;
  last_synthesis_ms: number;
  last_audio_ms: number;
  last_rtf: number;
  generation_speed_realtime_x: number;
  generation_speed_chars_per_sec: number;
  speed_metric_kind: 'measured' | 'estimated';
  uptime_sec: number;
  audio_cache: {
    enabled: boolean;
    disk_cache_enabled: boolean;
    memory_entries: number;
    memory_bytes: number;
    disk_entries: number;
    disk_bytes: number;
    hits: number;
    misses: number;
    corruptions_detected: number;
    expirations: number;
  };
}
