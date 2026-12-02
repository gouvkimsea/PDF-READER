import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FileUp } from 'lucide-react';
import { AudioPlayerBar } from './components/AudioPlayerBar';
import { DashboardNav } from './components/DashboardNav';
import { LeftSidebar } from './components/LeftSidebar';
import { PdfViewer } from './components/PdfViewer';
import { RightSidebar } from './components/RightSidebar';
import { TopBar } from './components/TopBar';
import { TextToSpeechSection } from './components/sections/TextToSpeechSection';

const VoiceTrainingModal = lazy(() =>
  import('./components/VoiceTrainingModal').then((m) => ({ default: m.VoiceTrainingModal }))
);
const AudioLibrarySection = lazy(() =>
  import('./components/sections/AudioLibrarySection').then((m) => ({
    default: m.AudioLibrarySection,
  }))
);
const GenerationHistorySection = lazy(() =>
  import('./components/sections/GenerationHistorySection').then((m) => ({
    default: m.GenerationHistorySection,
  }))
);
const PerformanceSection = lazy(() =>
  import('./components/sections/PerformanceSection').then((m) => ({
    default: m.PerformanceSection,
  }))
);
const SettingsSection = lazy(() =>
  import('./components/sections/SettingsSection').then((m) => ({ default: m.SettingsSection }))
);
const VoiceLibrarySection = lazy(() =>
  import('./components/sections/VoiceLibrarySection').then((m) => ({
    default: m.VoiceLibrarySection,
  }))
);
import { useOnlineStatus } from './hooks/useOnlineStatus';
import {
  buildOfflineLocalExcerptAnswer,
  detectLocalAiCapabilities,
  type LocalAICapabilities,
} from './lib/localAi';
import {
  extractAllPagesAndChapters,
  loadPdfFromArrayBuffer,
  renderPageForOcr,
  type LoadedPdfDocument,
} from './lib/pdfService';
import {
  hasPdfMagicHeader,
  sanitizeDocumentTitle,
  validatePdfFileSelection,
} from './lib/pdfValidation';
import {
  buildIntelligentReadingQueue,
  buildReadingQueue,
  computeReadingProgress,
  createCheckpointFromEntry,
  findQueueIndexByPage,
  findQueueIndexByParagraph,
  findQueueIndexBySentence,
  getElapsedSeconds,
  getModeEndIndex,
  getNextParagraphIndex,
  getPrevParagraphIndex,
  getTotalDurationSeconds,
  resolveSkipTargetInQueue,
  searchInPages,
} from './lib/readingQueue';
import { createSampleDocuments } from './lib/samplePdfGenerator';
import {
  appendGenerationHistory,
  clearGenerationHistory,
  deleteBookmark,
  deleteDocument,
  deleteGenerationHistoryEntry,
  deleteNote,
  EXTRACTION_CACHE_VERSION,
  getCachedExtractedText,
  getDocumentById,
  getLastOpenedDocId,
  getReadingPosition,
  listAllReadingPositions,
  listBookmarks,
  listDocumentMetas,
  listNotes,
  loadGenerationHistory,
  loadPreferences,
  loadPreferencesFromDB,
  saveBookmark,
  saveCachedExtractedText,
  saveDocument,
  saveNote,
  savePreferences,
  saveReadingPosition,
  setLastOpenedDocId,
  updateDocumentMeta,
} from './lib/storage';
import { buildOcrPageModel, detectChaptersFromPages, locateSentenceRange } from './lib/textExtraction';
import { AudioSyncSession } from './lib/tts/audioSyncSession';
import { resolveLocalVoiceSelection } from './lib/languageDetection';
import { GeminiNeuralVoiceEngine } from './lib/tts/aiVoiceEngine';
import { BrowserSpeechEngine } from './lib/tts/browserSpeechEngine';
import { loadCachedPiperVoices, PiperVoiceEngine } from './lib/tts/piperVoiceEngine';
import { TTSProviderManager } from './lib/tts/providerManager';
import type { TTSProvider } from './lib/tts/types';
import { WordHighlightStore } from './lib/tts/wordHighlightStore';
import { extractWordRangesFromText, findWordBoxByCharIndex } from './lib/tts/wordSync';
import {
  clampSpeed,
  getInterSentencePauseMs,
  getNarrationStylePrompt,
  resolveSelectedVoiceURI,
} from './lib/voiceUtils';
import type {
  AIVoiceOption,
  AssistantMessage,
  BookmarkItem,
  BrowserVoiceOption,
  ChapterItem,
  DashboardSection,
  GenerationHistoryEntry,
  NarrationStyleId,
  NormalizedRect,
  PageTextModel,
  ParagraphItem,
  PiperBackendMetrics,
  PiperVoiceCatalogItem,
  PiperVoiceOption,
  PiperVoiceValidationResult,
  PlaybackStatus,
  ReadingCheckpoint,
  ReadingMode,
  ReadingNoteItem,
  ReadingPositionState,
  ReadingQueueEntry,
  SentenceItem,
  SourceSpanSlice,
  SpokenContentPreferences,
  StoredDocumentMeta,
  TTSProviderId,
  UserPreferences,
  VoiceGender,
} from './types';

const FALLBACK_AI_VOICES: AIVoiceOption[] = [
  { id: 'Kore', name: 'Kore', gender: 'female', language: 'en-US', description: 'Warm, articulate studio narrator' },
  { id: 'Puck', name: 'Puck', gender: 'male', language: 'en-US', description: 'Crisp, upbeat conversational voice' },
  { id: 'Charon', name: 'Charon', gender: 'male', language: 'en-US', description: 'Deep, calm audiobook baritone' },
  { id: 'Fenrir', name: 'Fenrir', gender: 'male', language: 'en-US', description: 'Clear, authoritative documentary tone' },
  { id: 'Zephyr', name: 'Zephyr', gender: 'female', language: 'en-US', description: 'Light, expressive reading voice' },
];

export default function App() {
  const isOnline = useOnlineStatus();
  const isOnlineRef = useRef(isOnline);
  useEffect(() => {
    isOnlineRef.current = isOnline;
  }, [isOnline]);

  const [prefs, setPrefs] = useState<UserPreferences>(() => loadPreferences());
  const [activeSection, setActiveSection] = useState<DashboardSection>(() => {
    try {
      const saved = localStorage.getItem('piper_studio_active_section_v1');
      if (
        saved === 'tts' ||
        saved === 'reader' ||
        saved === 'voices' ||
        saved === 'audio' ||
        saved === 'history' ||
        saved === 'performance' ||
        saved === 'settings'
      ) {
        return saved;
      }
    } catch {
      // Ignore storage access failures
    }
    return 'tts';
  });
  useEffect(() => {
    try {
      localStorage.setItem('piper_studio_active_section_v1', activeSection);
    } catch {
      // Ignore storage failures
    }
  }, [activeSection]);
  const activeSectionRef = useRef<DashboardSection>(activeSection);
  activeSectionRef.current = activeSection;

  const [generationHistory, setGenerationHistory] = useState<GenerationHistoryEntry[]>(() =>
    loadGenerationHistory()
  );
  const [backendMetrics, setBackendMetrics] = useState<PiperBackendMetrics | null>(null);
  const [refreshingMetrics, setRefreshingMetrics] = useState(false);
  const [performanceAutoRefresh, setPerformanceAutoRefresh] = useState(true);
  const [, setTelemetryTick] = useState(0);
  const appStartedAtRef = useRef<number>(Date.now());
  const [ttsPrefillRequest, setTtsPrefillRequest] = useState<{
    nonce: number;
    text: string;
    voiceId?: string;
    speed?: number;
    autoPlay?: boolean;
  } | null>(null);
  const [localAiCapabilities, setLocalAiCapabilities] = useState<LocalAICapabilities | null>(null);
  const [extractionProgress, setExtractionProgress] = useState<{
    extracted: number;
    total: number;
  } | null>(null);

  // Layout panels (responsive defaults)
  const [leftSidebarOpen, setLeftSidebarOpen] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1024 : true
  );
  const [rightSidebarOpen, setRightSidebarOpen] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1280 : true
  );
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isDraggingFile, setIsDraggingFile] = useState(false);

  // Document & PDF state
  const [libraryDocs, setLibraryDocs] = useState<StoredDocumentMeta[]>([]);
  const [positionsByDoc, setPositionsByDoc] = useState<Record<string, ReadingPositionState>>({});
  const [activeDocMeta, setActiveDocMeta] = useState<StoredDocumentMeta | null>(null);
  const [pdfDoc, setPdfDoc] = useState<LoadedPdfDocument | null>(null);
  const [pageModels, setPageModels] = useState<PageTextModel[]>([]);
  const pageModelsRef = useRef<PageTextModel[]>(pageModels);
  pageModelsRef.current = pageModels;
  const [chapters, setChapters] = useState<ChapterItem[]>([]);
  const [currentPage, setCurrentPage] = useState(1);
  const [zoom, setZoom] = useState<number>(1.5);
  const [jumpToPageRequest, setJumpToPageRequest] = useState<{ page: number; nonce: number } | null>(null);
  const [jumpToSentenceRequest, setJumpToSentenceRequest] = useState<{
    sentenceId: string;
    pageNumber: number;
    nonce: number;
  } | null>(null);
  const [docLoadError, setDocLoadError] = useState<string | null>(null);

  // Search state
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [activeSearchIndex, setActiveSearchIndex] = useState(0);

  // Bookmarks, Notes, Assistant
  const [bookmarks, setBookmarks] = useState<BookmarkItem[]>([]);
  const [notes, setNotes] = useState<ReadingNoteItem[]>([]);
  const [selectedQuote, setSelectedQuote] = useState('');
  const [assistantMessages, setAssistantMessages] = useState<AssistantMessage[]>([]);
  const [assistantLoading, setAssistantLoading] = useState(false);
  const [assistantError, setAssistantError] = useState<string | null>(null);

  // OCR state
  const [ocrLoadingPages, setOcrLoadingPages] = useState<Record<number, boolean>>({});
  const [ocrError, setOcrError] = useState<string | null>(null);

  // Resume state
  const [resumePrompt, setResumePrompt] = useState<{
    page: number;
    sentenceId: string | null;
    progressPercent: number;
  } | null>(null);

  // Audio / TTS state managed via centralized TTSProviderManager (Piper primary default)
  const browserEngineRef = useRef<BrowserSpeechEngine | null>(null);
  const piperEngineRef = useRef<PiperVoiceEngine | null>(null);
  const aiEngineRef = useRef<GeminiNeuralVoiceEngine | null>(null);
  const providerManagerRef = useRef<TTSProviderManager | null>(null);
  if (!browserEngineRef.current) browserEngineRef.current = new BrowserSpeechEngine();
  if (!piperEngineRef.current) piperEngineRef.current = new PiperVoiceEngine();
  if (!aiEngineRef.current) aiEngineRef.current = new GeminiNeuralVoiceEngine();
  if (!providerManagerRef.current) {
    providerManagerRef.current = new TTSProviderManager({
      piperEngine: piperEngineRef.current,
      browserEngine: browserEngineRef.current,
      externalProviders: [
        {
          id: 'gemini',
          label: 'AI Cloud (Opt-In)',
          kind: 'external-cloud',
          provider: aiEngineRef.current,
        },
      ],
    });
  }

  const [piperApiKey, setPiperApiKey] = useState<string>(() => piperEngineRef.current?.getApiKey() ?? '');
  const handleChangePiperApiKey = useCallback((nextKey: string) => {
    piperEngineRef.current?.setApiKey(nextKey);
    setPiperApiKey(piperEngineRef.current?.getApiKey() ?? nextKey.trim());
  }, []);

  const [browserVoices, setBrowserVoices] = useState<BrowserVoiceOption[]>([]);
  const [piperAvailable, setPiperAvailable] = useState(false);
  const [piperVoices, setPiperVoices] = useState<PiperVoiceOption[]>(() => loadCachedPiperVoices());
  const piperVoicesRef = useRef<PiperVoiceOption[]>(piperVoices);
  piperVoicesRef.current = piperVoices;
  const [unavailablePiperModels, setUnavailablePiperModels] = useState<
    Array<{ id: string; reason: string; missing_files: string[] }>
  >([]);
  const [retryingProvider, setRetryingProvider] = useState(false);
  const [aiAvailable, setAiAvailable] = useState(false);
  const [aiVoices, setAiVoices] = useState<AIVoiceOption[]>(FALLBACK_AI_VOICES);

  const [playbackStatus, setPlaybackStatus] = useState<PlaybackStatus>('idle');
  const [readingMode, setReadingMode] = useState<ReadingMode>('document');
  const [activeQueueIndex, setActiveQueueIndex] = useState<number>(0);
  const [wordBoundarySeen, setWordBoundarySeen] = useState(false);
  const [speechError, setSpeechError] = useState<string | null>(null);
  const [previewingVoice, setPreviewingVoice] = useState(false);
  const [checkpoint, setCheckpoint] = useState<ReadingCheckpoint | null>(null);
  const [audioCacheStats, setAudioCacheStats] = useState<{ count: number; totalBytes: number }>({
    count: 0,
    totalBytes: 0,
  });
  const [clearingAudioCache, setClearingAudioCache] = useState(false);
  const [defaultPiperVoice, setDefaultPiperVoice] = useState('en_US-lessac-medium');
  const [piperVoiceCatalog, setPiperVoiceCatalog] = useState<PiperVoiceCatalogItem[]>([]);
  const [loadingVoiceCatalog, setLoadingVoiceCatalog] = useState(false);
  const [installingVoiceId, setInstallingVoiceId] = useState<string | null>(null);
  const [validatingVoiceId, setValidatingVoiceId] = useState<string | null>(null);
  const [removingVoiceId, setRemovingVoiceId] = useState<string | null>(null);
  const [voiceValidationResult, setVoiceValidationResult] =
    useState<PiperVoiceValidationResult | null>(null);
  const [voiceManagementNotice, setVoiceManagementNotice] = useState<string | null>(null);
  const [voiceTrainingOpen, setVoiceTrainingOpen] = useState(false);
  const [openInspectorNonce, setOpenInspectorNonce] = useState(0);
  const [sleepTimerMode, setSleepTimerMode] = useState<'off' | 'end_of_page' | number>('off');
  const [sleepTimerRemainingSec, setSleepTimerRemainingSec] = useState<number | null>(null);
  const sleepTimerModeRef = useRef<'off' | 'end_of_page' | number>('off');
  sleepTimerModeRef.current = sleepTimerMode;
  const sleepTimerDeadlineRef = useRef<number | null>(null);
  const lastNonZeroVolumeRef = useRef<number>(1);

  // External RAF-batched store for high-frequency word highlights (zero root App re-renders)
  const wordHighlightStoreRef = useRef<WordHighlightStore | null>(null);
  if (!wordHighlightStoreRef.current) wordHighlightStoreRef.current = new WordHighlightStore();
  const wordBoundarySeenRef = useRef(false);

  // Monotonic token to prevent stale async playback transitions
  const playRunIdRef = useRef(0);
  const pauseTimerRef = useRef<number | null>(null);
  const pausedResumeIndexRef = useRef<number | null>(null);
  const pausedCharOffsetRef = useRef<number | null>(null);
  const pausedTimeMsRef = useRef<number | null>(null);
  const lastSpokenCharOffsetRef = useRef<number>(0);
  const lastAudioTimeMsRef = useRef<number>(0);
  const lastDisplayedTimeMsRef = useRef<number>(0);
  const modeEndIndexRef = useRef<number>(-1);
  const activeQueueIndexRef = useRef<number>(0);
  const playbackStatusRef = useRef<PlaybackStatus>('idle');
  const currentPageRef = useRef<number>(1);
  currentPageRef.current = currentPage;
  const lastPlaybackPageRef = useRef<number | null>(null);
  const prefsRef = useRef<UserPreferences>(prefs);
  const readingModeRef = useRef<ReadingMode>(readingMode);
  const checkpointRef = useRef<ReadingCheckpoint | null>(null);
  const activeDocMetaRef = useRef<StoredDocumentMeta | null>(null);

  const audioSyncSessionRef = useRef<AudioSyncSession | null>(null);
  if (!audioSyncSessionRef.current) {
    audioSyncSessionRef.current = new AudioSyncSession({
      voiceId: prefs.selectedPiperVoice,
      speed: prefs.speed,
    });
  }
  const pendingSyncRestoreRef = useRef<{
    sentenceId: string | null;
    audioTimeMs: number;
    voiceId: string | null;
    speed: number | null;
  } | null>(null);
  const [activeSegmentCurrentTimeMs, setActiveSegmentCurrentTimeMs] = useState(0);
  const [syncManifestRevision, setSyncManifestRevision] = useState(0);

  useEffect(() => {
    prefsRef.current = prefs;
    savePreferences(prefs);
  }, [prefs]);

  useEffect(() => {
    readingModeRef.current = readingMode;
  }, [readingMode]);

  useEffect(() => {
    playbackStatusRef.current = playbackStatus;
  }, [playbackStatus]);

  useEffect(() => {
    activeQueueIndexRef.current = activeQueueIndex;
  }, [activeQueueIndex]);

  useEffect(() => {
    checkpointRef.current = checkpoint;
  }, [checkpoint]);

  useEffect(() => {
    activeDocMetaRef.current = activeDocMeta;
  }, [activeDocMeta]);

  // Sync Tailwind dark class on <html>
  useEffect(() => {
    const root = document.documentElement;
    if (prefs.theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
  }, [prefs.theme]);

  // Subscribe to asynchronous browser speech voice loading
  useEffect(() => {
    const engine = browserEngineRef.current!;
    const unsubscribe = engine.subscribeVoices((voices) => {
      setBrowserVoices(voices);
      setPrefs((prev) => {
        const resolved = resolveSelectedVoiceURI(voices, prev.selectedBrowserVoiceURI);
        if (resolved === prev.selectedBrowserVoiceURI) return prev;
        return { ...prev, selectedBrowserVoiceURI: resolved };
      });
    });
    return unsubscribe;
  }, []);

  // Hydrate preferences from IndexedDB & probe optional local WebGPU AI capabilities on mount
  useEffect(() => {
    let cancelled = false;
    void loadPreferencesFromDB().then((dbPrefs) => {
      if (cancelled || !dbPrefs) return;
      setPrefs((prev) => ({ ...prev, ...dbPrefs }));
    });
    void detectLocalAiCapabilities().then((caps) => {
      if (!cancelled) setLocalAiCapabilities(caps);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const refreshPiperStatus = useCallback(async (): Promise<boolean> => {
    const piperEngine = piperEngineRef.current;
    if (!piperEngine) return false;
    try {
      const health = await piperEngine.checkHealth();
      setPiperAvailable(health.available);
      setUnavailablePiperModels(health.unavailableModels ?? []);
      if (health.available) {
        const { defaultVoice, voices, unavailable } = await piperEngine.fetchVoices();
        setDefaultPiperVoice(defaultVoice);
        setPiperVoices(voices);
        if (unavailable && unavailable.length > 0) {
          setUnavailablePiperModels(unavailable);
        }
        setPrefs((prev) => {
          const validSelected = voices.some((v) => v.id === prev.selectedPiperVoice)
            ? prev.selectedPiperVoice
            : voices.some((v) => v.id === defaultVoice)
              ? defaultVoice
              : voices[0]?.id ?? prev.selectedPiperVoice;
          if (validSelected === prev.selectedPiperVoice) {
            return prev;
          }
          const next = {
            ...prev,
            selectedPiperVoice: validSelected,
          };
          prefsRef.current = next;
          return next;
        });
      } else if (health.unavailableModels && health.unavailableModels.length > 0 && prefsRef.current.ttsProvider === 'piper') {
        const summary = health.unavailableModels
          .map((m) => `${m.id} (${m.reason}: missing ${m.missing_files.join(', ')})`)
          .join('; ');
        setSpeechError(
          `Local Piper voice model unavailable: ${summary}. Install the .onnx and .onnx.json files locally (cloud TTS will not be used automatically).`
        );
      }
      return health.available;
    } catch {
      setPiperAvailable(false);
      return false;
    }
  }, []);

  // Probe local Piper TTS engine on mount and whenever network status changes (works 100% offline)
  useEffect(() => {
    void refreshPiperStatus();
  }, [isOnline, refreshPiperStatus]);

  // Query external cloud TTS status ONLY when explicitly opted in by user and online
  useEffect(() => {
    if (!isOnline || !prefs.allowExternalTtsProviders) {
      setAiAvailable(false);
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 5000);
    void fetch('/api/ai/status', { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then(
        (
          data: {
            available?: boolean;
            voices?: AIVoiceOption[];
          } | null
        ) => {
          if (cancelled || !data) return;
          const isAvail = Boolean(data.available);
          setAiAvailable(isAvail);
          if (Array.isArray(data.voices) && data.voices.length > 0) {
            setAiVoices(data.voices);
          }
          // Never auto-switch away from Piper Local primary provider.
        }
      )
      .catch(() => {
        if (!cancelled) setAiAvailable(false);
      })
      .finally(() => {
        window.clearTimeout(timer);
      });
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [isOnline, prefs.allowExternalTtsProviders]);

  // Build flat reading queue + non-destructive decision log whenever pages, chapters, or content filters change
  const { queue: readingQueue, decisions: preprocessingDecisions } = useMemo(
    () => buildIntelligentReadingQueue(pageModels, chapters, prefs.spokenContent),
    [pageModels, chapters, prefs.spokenContent]
  );
  const skippedDecisionCount = useMemo(
    () => preprocessingDecisions.filter((d) => d.action === 'skipped').length,
    [preprocessingDecisions]
  );
  const transformedDecisionCount = useMemo(
    () => preprocessingDecisions.filter((d) => d.action === 'transformed').length,
    [preprocessingDecisions]
  );
  const readingQueueRef = useRef(readingQueue);
  useEffect(() => {
    readingQueueRef.current = readingQueue;
  }, [readingQueue]);

  // Fast sentence lookup by ID
  const sentenceById = useMemo(() => {
    const map = new Map<string, SentenceItem>();
    for (const page of pageModels) {
      for (const s of page.sentences) {
        map.set(s.id, s);
      }
    }
    return map;
  }, [pageModels]);

  const sentenceByIdRef = useRef(sentenceById);
  useEffect(() => {
    sentenceByIdRef.current = sentenceById;
  }, [sentenceById]);

  useEffect(() => {
    const session = audioSyncSessionRef.current;
    if (!session) return;
    session.buildManifest(readingQueue, sentenceById, {
      voiceId: prefsRef.current.selectedPiperVoice,
      speed: prefsRef.current.speed,
    });
    const pendingRestore = pendingSyncRestoreRef.current;
    if (pendingRestore) {
      pendingSyncRestoreRef.current = null;
      const restored = session.restoreCheckpointSnapshot(pendingRestore);
      if (restored && restored.currentTimeMs > 0) {
        pausedResumeIndexRef.current = restored.queueIndex;
        pausedTimeMsRef.current = restored.currentTimeMs;
        lastAudioTimeMsRef.current = restored.currentTimeMs;
        setActiveSegmentCurrentTimeMs(restored.currentTimeMs);
      }
    }
    setSyncManifestRevision((r) => r + 1);
  }, [readingQueue, sentenceById]);

  const activeQueueItem = readingQueue[activeQueueIndex] ?? null;
  const activeSentenceId =
    playbackStatus !== 'idle' || activeQueueIndex > 0 ? (activeQueueItem?.sentenceId ?? null) : null;

  // Search matches across all pages
  const searchMatches = useMemo(
    () => (searchOpen && searchQuery.trim() ? searchInPages(pageModels, searchQuery) : []),
    [pageModels, searchOpen, searchQuery]
  );

  useEffect(() => {
    setActiveSearchIndex(0);
  }, [searchQuery, activeDocMeta?.id]);

  const activeSearchMatch = searchMatches[activeSearchIndex] ?? null;

  // Persist reading position & stop checkpoint to IndexedDB
  const persistPosition = useCallback(
    (
      docId: string,
      page: number,
      sentenceId: string | null,
      paragraphId: string | null,
      qIndex: number,
      qLen: number,
      checkpointOverride?: ReadingCheckpoint | null
    ) => {
      const progressPercent = qLen > 0 ? computeReadingProgress(qLen, qIndex) : 0;
      const effectiveCheckpoint =
        checkpointOverride === undefined ? checkpointRef.current : checkpointOverride;
      const syncSnap = audioSyncSessionRef.current?.exportCheckpointSnapshot(qIndex);
      const record: ReadingPositionState = {
        docId,
        currentPage: page,
        currentParagraphId: paragraphId,
        currentSentenceId: sentenceId,
        progressPercent,
        updatedAt: Date.now(),
        checkpointSentenceId: effectiveCheckpoint?.sentenceId ?? null,
        checkpointStoppedAt: effectiveCheckpoint?.stoppedAt ?? null,
        checkpointAudioTimeMs:
          effectiveCheckpoint?.audioTimeMs ?? syncSnap?.audioTimeMs ?? null,
        checkpointVoiceId:
          syncSnap?.voiceId ?? prefsRef.current.selectedPiperVoice ?? null,
        checkpointSpeed: syncSnap?.speed ?? prefsRef.current.speed,
        checkpointRevision: syncSnap?.revision ?? null,
      };
      setPositionsByDoc((prev) => ({ ...prev, [docId]: record }));
      void saveReadingPosition(record).catch(() => {
        // Non-fatal IndexedDB persistence error
      });
    },
    []
  );

  // Lock a visible & persistent TTS checkpoint at the exact sentence & audio time where narration stopped
  const lockCheckpointAtIndex = useCallback(
    (index: number, audioTimeMsOverride?: number) => {
      const queue = readingQueueRef.current;
      if (queue.length === 0) return;
      const clamped = Math.max(0, Math.min(index, queue.length - 1));
      const entry = queue[clamped];
      if (!entry) return;
      const liveTimeMs =
        typeof audioTimeMsOverride === 'number' && Number.isFinite(audioTimeMsOverride)
          ? Math.max(0, audioTimeMsOverride)
          : lastAudioTimeMsRef.current;
      const cp = {
        ...createCheckpointFromEntry(entry, Date.now()),
        audioTimeMs: liveTimeMs > 0 ? liveTimeMs : undefined,
      };
      checkpointRef.current = cp;
      setCheckpoint(cp);
      const docMeta = activeDocMetaRef.current;
      if (docMeta) {
        persistPosition(
          docMeta.id,
          entry.pageNumber,
          entry.sentenceId,
          entry.paragraphId,
          clamped,
          queue.length,
          cp
        );
      }
    },
    [persistPosition]
  );

  const setWordModeFlag = useCallback((next: boolean) => {
    if (wordBoundarySeenRef.current !== next) {
      wordBoundarySeenRef.current = next;
      setWordBoundarySeen(next);
    }
  }, []);

  // Stop all engines cleanly
  const stopPlayback = useCallback(() => {
    playRunIdRef.current++;
    wordHighlightStoreRef.current?.clearImmediate();
    audioSyncSessionRef.current?.stopAll();
    pausedResumeIndexRef.current = null;
    pausedCharOffsetRef.current = null;
    pausedTimeMsRef.current = null;
    lastSpokenCharOffsetRef.current = 0;
    lastAudioTimeMsRef.current = 0;
    lastDisplayedTimeMsRef.current = 0;
    lastPlaybackPageRef.current = null;
    setActiveSegmentCurrentTimeMs(0);
    if (pauseTimerRef.current !== null) {
      window.clearTimeout(pauseTimerRef.current);
      pauseTimerRef.current = null;
    }
    browserEngineRef.current?.stop();
    piperEngineRef.current?.stop();
    aiEngineRef.current?.stop();
    setPlaybackStatus('idle');
    setWordModeFlag(false);
  }, [setWordModeFlag]);

  const resolveVoiceIdForProvider = useCallback(
    (activePrefs: UserPreferences, providerId: TTSProviderId): string => {
      if (providerId === 'piper') return activePrefs.selectedPiperVoice;
      if (providerId === 'gemini') return activePrefs.selectedAiVoice;
      return activePrefs.selectedBrowserVoiceURI;
    },
    []
  );

  const resolveActiveEngine = useCallback(
    (
      activePrefs: UserPreferences
    ):
      | { ok: true; providerId: TTSProviderId; engine: TTSProvider; voiceId: string; isAudioStream: boolean }
      | { ok: false; providerId: TTSProviderId; error: string } => {
      const manager = providerManagerRef.current!;
      const res = manager.resolve(activePrefs.ttsProvider, {
        piperAvailable,
        externalAvailable: aiAvailable,
        isOnline: isOnlineRef.current,
        allowExternalProviders: activePrefs.allowExternalTtsProviders,
      });
      if (!res.ok) {
        return { ok: false, providerId: res.providerId, error: res.error };
      }
      return {
        ok: true,
        providerId: res.providerId,
        engine: res.provider,
        voiceId: resolveVoiceIdForProvider(activePrefs, res.providerId),
        isAudioStream: res.isAudioStream,
      };
    },
    [aiAvailable, piperAvailable, resolveVoiceIdForProvider]
  );

  const handleRetryProvider = useCallback(async () => {
    setRetryingProvider(true);
    try {
      if (prefsRef.current.ttsProvider === 'piper') {
        const ok = await refreshPiperStatus();
        if (ok) {
          setSpeechError(null);
        } else if (unavailablePiperModels.length > 0) {
          const summary = unavailablePiperModels
            .map((m) => `${m.id} (${m.reason}: ${m.missing_files.join(', ')})`)
            .join('; ');
          setSpeechError(
            `Local Piper voice model is incomplete or missing: ${summary}. Add the local model files and click Retry.`
          );
        } else {
          setSpeechError(
            'Local Piper TTS engine is still unavailable (http://127.0.0.1:8000). Ensure your Piper server is running and click Retry.'
          );
        }
      } else {
        setSpeechError(null);
      }
    } finally {
      setRetryingProvider(false);
    }
  }, [refreshPiperStatus, unavailablePiperModels]);

  const handleToggleExternalProviders = useCallback(
    (enabled: boolean) => {
      setPrefs((prev) => {
        const nextProvider: TTSProviderId =
          !enabled && prev.ttsProvider === 'gemini' ? 'piper' : prev.ttsProvider;
        const next: UserPreferences = {
          ...prev,
          allowExternalTtsProviders: enabled,
          ttsProvider: nextProvider,
        };
        prefsRef.current = next;
        return next;
      });
      if (!enabled && prefsRef.current.ttsProvider === 'gemini') {
        stopPlayback();
      }
    },
    [stopPlayback]
  );

  const handleUpdateSpokenContent = useCallback(
    (patch: Partial<SpokenContentPreferences>) => {
      setPrefs((prev) => {
        const next: UserPreferences = {
          ...prev,
          spokenContent: {
            ...prev.spokenContent,
            ...patch,
          },
        };
        prefsRef.current = next;
        return next;
      });
    },
    []
  );

  // User-triggered Stop button: stops narration and pins a stop checkpoint on the exact sentence
  const handleStopNarration = useCallback(() => {
    if (playbackStatusRef.current !== 'idle') {
      lockCheckpointAtIndex(activeQueueIndexRef.current);
    }
    stopPlayback();
  }, [lockCheckpointAtIndex, stopPlayback]);

  // Core speak-from-queue-index runner (handles multi-page continuation & clean cancellation)
  const speakFromQueueIndex = useCallback(
    (
      index: number,
      modeOverride?: ReadingMode,
      startCharOffsetOverride?: number,
      startTimeMsOverride?: number
    ) => {
      const queue = readingQueueRef.current;
      if (queue.length === 0) {
        setSpeechError('No extractable text is available to read in this document.');
        return;
      }

      const clampedIndex = Math.max(0, Math.min(index, queue.length - 1));
      const effectiveMode = modeOverride ?? readingModeRef.current;
      if (modeOverride) {
        setReadingMode(modeOverride);
      }

      // Cancel any running speech cleanly before starting new session
      playRunIdRef.current++;
      const runId = playRunIdRef.current;
      wordHighlightStoreRef.current?.clearImmediate();
      pausedResumeIndexRef.current = null;
      pausedCharOffsetRef.current = null;
      pausedTimeMsRef.current = null;
      if (pauseTimerRef.current !== null) {
        window.clearTimeout(pauseTimerRef.current);
        pauseTimerRef.current = null;
      }
      browserEngineRef.current?.stop();
      piperEngineRef.current?.stop();
      aiEngineRef.current?.stop();

      const endBoundary = getModeEndIndex(queue, clampedIndex, effectiveMode, chapters);
      modeEndIndexRef.current = endBoundary >= clampedIndex ? endBoundary : queue.length - 1;

      setSpeechError(null);

      const speakStep = (
        stepIndex: number,
        stepStartCharOffset?: number,
        stepStartTimeMs?: number
      ) => {
        if (runId !== playRunIdRef.current) return;
        const currentQueue = readingQueueRef.current;
        if (stepIndex < 0 || stepIndex >= currentQueue.length || stepIndex > modeEndIndexRef.current) {
          wordHighlightStoreRef.current?.clearImmediate();
          setPlaybackStatus('idle');
          setWordModeFlag(false);
          return;
        }

        const item = currentQueue[stepIndex];
        wordHighlightStoreRef.current?.clearImmediate();
        lastSpokenCharOffsetRef.current = stepStartCharOffset ?? 0;
        const initialTimeMs =
          typeof stepStartTimeMs === 'number' && Number.isFinite(stepStartTimeMs) && stepStartTimeMs > 0
            ? stepStartTimeMs
            : 0;
        lastAudioTimeMsRef.current = initialTimeMs;
        lastDisplayedTimeMsRef.current = initialTimeMs;
        setActiveSegmentCurrentTimeMs(initialTimeMs);

        const sessionRun = audioSyncSessionRef.current?.beginRun(stepIndex, initialTimeMs);
        const sessionRunId = sessionRun?.runId ?? 0;
        const segmentRevision = sessionRun?.segment.revision;

        setActiveQueueIndex(stepIndex);
        activeQueueIndexRef.current = stepIndex;
        setWordModeFlag(false);
        const switchedPage =
          lastPlaybackPageRef.current !== null && lastPlaybackPageRef.current !== item.pageNumber;
        const offActivePage = currentPageRef.current !== item.pageNumber;
        lastPlaybackPageRef.current = item.pageNumber;
        if (prefsRef.current.autoPageNavigation) {
          setCurrentPage(item.pageNumber);
          if (switchedPage || offActivePage) {
            setJumpToSentenceRequest({
              sentenceId: item.sentenceId,
              pageNumber: item.pageNumber,
              nonce: Date.now(),
            });
          }
        }

        // Keep checkpoint synchronized to the current spoken sentence & audio position
        const liveCheckpoint: ReadingCheckpoint = {
          ...createCheckpointFromEntry(item, Date.now()),
          ...(initialTimeMs > 0 ? { audioTimeMs: initialTimeMs } : {}),
        };
        checkpointRef.current = liveCheckpoint;
        setCheckpoint(liveCheckpoint);

        if (activeDocMeta) {
          persistPosition(
            activeDocMeta.id,
            item.pageNumber,
            item.sentenceId,
            item.paragraphId,
            stepIndex,
            currentQueue.length,
            liveCheckpoint
          );
        }

        const activePrefs = prefsRef.current;
        const resolved = resolveActiveEngine(activePrefs);
        if (!resolved.ok) {
          wordHighlightStoreRef.current?.clearImmediate();
          setSpeechError(resolved.error);
          setPlaybackStatus('idle');
          setWordModeFlag(false);
          return;
        }
        const { engine, voiceId: baseVoiceId, providerId, isAudioStream } = resolved;

        let effectiveVoiceId = baseVoiceId;
        if (providerId === 'piper') {
          const langResolution = resolveLocalVoiceSelection({
            text: item.text,
            installedVoices: piperVoicesRef.current,
            preferredVoiceId: baseVoiceId,
            defaultVoiceId: defaultPiperVoice,
            mode: activePrefs.voiceSelectionMode,
            catalog: piperVoiceCatalog,
          });
          if (langResolution.voiceId === null) {
            wordHighlightStoreRef.current?.clearImmediate();
            lockCheckpointAtIndex(stepIndex, lastAudioTimeMsRef.current);
            setSpeechError(langResolution.error);
            setPlaybackStatus('idle');
            setWordModeFlag(false);
            return;
          }
          effectiveVoiceId = langResolution.voiceId;
        }

        setPlaybackStatus(isAudioStream ? 'loading' : 'playing');

        const spokenPrepOverrides = {
          mathExpressions: activePrefs.spokenContent?.mathExpressions ?? true,
          abbreviations: activePrefs.spokenContent?.abbreviations ?? true,
        };
        const prefetchNextTexts: string[] = [];
        const prefetchNextItems: Array<{
          text: string;
          sentenceId: string;
          sequenceIndex: number;
          preprocessContext?: ReadingQueueEntry['preprocessContext'];
          preprocessing?: { mathExpressions: boolean; abbreviations: boolean };
        }> = [];
        const lookaheadLimit = Math.min(modeEndIndexRef.current, stepIndex + 3);
        for (let lookIdx = stepIndex + 1; lookIdx <= lookaheadLimit; lookIdx++) {
          const candidate = currentQueue[lookIdx];
          if (!candidate) continue;
          prefetchNextTexts.push(candidate.text);
          const candidateCtx =
            candidate.preprocessContext ??
            (candidate.isHeading ? { isHeading: true } : undefined);
          prefetchNextItems.push({
            text: candidate.text,
            sentenceId: candidate.sentenceId,
            sequenceIndex: lookIdx,
            ...(candidateCtx ? { preprocessContext: candidateCtx } : {}),
            preprocessing: spokenPrepOverrides,
          });
        }

        const prevItem = stepIndex > 0 ? currentQueue[stepIndex - 1] : null;
        const nextItem =
          stepIndex + 1 <= modeEndIndexRef.current ? currentQueue[stepIndex + 1] : null;
        const isParagraphStart =
          stepIndex === clampedIndex || !prevItem || prevItem.paragraphId !== item.paragraphId;
        const isParagraphEnd = !nextItem || nextItem.paragraphId !== item.paragraphId;
        const itemCtx =
          item.preprocessContext ?? (item.isHeading ? { isHeading: true } : undefined);

        void engine.speak(
          {
            text: item.text,
            rate: activePrefs.speed,
            volume: activePrefs.volume,
            pitch: activePrefs.pitch,
            voiceId: effectiveVoiceId,
            ...(activeDocMeta?.id ? { documentId: activeDocMeta.id } : {}),
            styleId: activePrefs.narrationStyle,
            stylePrompt: getNarrationStylePrompt(activePrefs.narrationStyle),
            prefetchNextTexts,
            prefetchNextItems,
            isParagraphStart,
            isParagraphEnd,
            segmentId: item.sentenceId,
            revision: segmentRevision,
            ...(itemCtx ? { preprocessContext: itemCtx } : {}),
            preprocessing: spokenPrepOverrides,
            ...(typeof stepStartCharOffset === 'number' && stepStartCharOffset > 0
              ? { startCharOffset: stepStartCharOffset }
              : {}),
            ...(initialTimeMs > 0 ? { startTimeMs: initialTimeMs } : {}),
          },
          {
            onStart: (durationMs) => {
              if (runId !== playRunIdRef.current) return;
              if (
                audioSyncSessionRef.current &&
                !audioSyncSessionRef.current.markPlaying(stepIndex, sessionRunId, durationMs)
              ) {
                return;
              }
              setSyncManifestRevision((r) => r + 1);
              setPlaybackStatus('playing');
              if (prefsRef.current.ttsProvider === 'piper') {
                const durSec = durationMs && durationMs > 0 ? durationMs / 1000 : item.estimatedSecondsAt1x;
                setGenerationHistory(
                  appendGenerationHistory({
                    id: `${Date.now()}-${item.sentenceId}`,
                    createdAt: Date.now(),
                    source: 'reader',
                    documentTitle: activeDocMeta?.title,
                    pageNumber: item.pageNumber,
                    inputText: item.text,
                    spokenText: item.text,
                    voiceId: effectiveVoiceId || prefsRef.current.selectedPiperVoice || 'en_US-lessac-medium',
                    provider: 'piper',
                    speed: prefsRef.current.speed,
                    durationSec: Number(durSec.toFixed(2)),
                    synthMs: 0,
                    rtf: 0,
                    cached: false,
                    alignmentMode: 'piper-phoneme-duration',
                    status: 'completed',
                  })
                );
              }
            },
            onBoundaryModeChange: (mode) => {
              if (runId !== playRunIdRef.current) return;
              if (
                audioSyncSessionRef.current &&
                !audioSyncSessionRef.current.isEventAuthoritative(
                  stepIndex,
                  sessionRunId,
                  segmentRevision
                )
              ) {
                return;
              }
              if (mode === 'sentence') {
                wordHighlightStoreRef.current?.clearImmediate();
                setWordModeFlag(false);
              } else {
                setWordModeFlag(true);
              }
            },
            onAlignmentReady: (words, mode) => {
              if (runId !== playRunIdRef.current) return;
              if (
                audioSyncSessionRef.current &&
                !audioSyncSessionRef.current.isEventAuthoritative(
                  stepIndex,
                  sessionRunId,
                  segmentRevision
                )
              ) {
                return;
              }
              const seg = audioSyncSessionRef.current?.getSegment(stepIndex);
              if (seg) {
                seg.alignment =
                  mode === 'word' && words.length > 0
                    ? { kind: 'verified-word-timestamps', words }
                    : { kind: 'sentence-only' };
              }
            },
            onTimeUpdate: (currentTimeMs, durationMs) => {
              if (runId !== playRunIdRef.current) return;
              if (
                audioSyncSessionRef.current &&
                !audioSyncSessionRef.current.updateTime(
                  stepIndex,
                  sessionRunId,
                  currentTimeMs,
                  durationMs
                )
              ) {
                return;
              }
              lastAudioTimeMsRef.current = currentTimeMs;
              if (Math.abs(currentTimeMs - lastDisplayedTimeMsRef.current) >= 200) {
                lastDisplayedTimeMsRef.current = currentTimeMs;
                setActiveSegmentCurrentTimeMs(currentTimeMs);
              }
            },
            onWordBoundary: (charIndex, charLength) => {
              if (runId !== playRunIdRef.current) return;
              if (
                audioSyncSessionRef.current &&
                !audioSyncSessionRef.current.isEventAuthoritative(
                  stepIndex,
                  sessionRunId,
                  segmentRevision
                )
              ) {
                return;
              }
              const sentenceObj = sentenceByIdRef.current.get(item.sentenceId);
              if (!sentenceObj) return;
              lastSpokenCharOffsetRef.current = charIndex;
              if (sentenceObj.words.length > 0) {
                const rangeLen =
                  typeof charLength === 'number' && charLength > 0 ? charLength : 0;
                const rangeEnd = charIndex + rangeLen;
                const overlappingWords =
                  rangeLen > 0
                    ? sentenceObj.words.filter(
                        (w) => w.endChar > charIndex && w.startChar < rangeEnd
                      )
                    : [];
                const matchedWord =
                  overlappingWords[0] ??
                  findWordBoxByCharIndex(sentenceObj.words, charIndex, charLength);
                if (matchedWord) {
                  const lastMatchedWord =
                    overlappingWords.length > 1
                      ? overlappingWords[overlappingWords.length - 1]
                      : matchedWord;
                  lastSpokenCharOffsetRef.current = matchedWord.startChar;
                  const isMultiWordSpan = overlappingWords.length > 1;
                  const isSubWordSplit =
                    !isMultiWordSpan &&
                    rangeLen > 0 &&
                    /[-—–/]/.test(matchedWord.text) &&
                    (charIndex > matchedWord.startChar || rangeEnd < matchedWord.endChar);
                  const hlStart = isSubWordSplit
                    ? Math.max(matchedWord.startChar, charIndex)
                    : matchedWord.startChar;
                  const hlEnd = isSubWordSplit
                    ? Math.min(matchedWord.endChar, rangeEnd)
                    : lastMatchedWord.endChar;
                  const located = locateSentenceRange(sentenceObj, hlStart, hlEnd);
                  const rects =
                    located.rects.length > 0
                      ? located.rects
                      : isMultiWordSpan
                        ? overlappingWords.flatMap((w) =>
                            w.rects && w.rects.length > 0 ? w.rects : [w.rect]
                          )
                        : matchedWord.rects && matchedWord.rects.length > 0
                          ? matchedWord.rects
                          : [matchedWord.rect];
                  const sourceSpans =
                    located.sourceSpans.length > 0
                      ? located.sourceSpans
                      : isMultiWordSpan
                        ? overlappingWords.flatMap((w) => w.sourceSpans ?? [])
                        : matchedWord.sourceSpans ?? null;
                  setWordModeFlag(true);
                  wordHighlightStoreRef.current?.schedule({
                    sentenceId: item.sentenceId,
                    pageNumber: item.pageNumber,
                    rects,
                    sourceSpans: sourceSpans && sourceSpans.length > 0 ? sourceSpans : null,
                    range: { startChar: hlStart, endChar: hlEnd },
                  });
                }
                return;
              }
              if (sentenceObj.positionMap && sentenceObj.positionMap.length > 0) {
                const rangeEnd = charIndex + Math.max(1, charLength ?? 1);
                const located = locateSentenceRange(sentenceObj, charIndex, rangeEnd);
                if (located.rects.length > 0) {
                  setWordModeFlag(true);
                  wordHighlightStoreRef.current?.schedule({
                    sentenceId: item.sentenceId,
                    pageNumber: item.pageNumber,
                    rects: located.rects,
                    sourceSpans: located.sourceSpans.length > 0 ? located.sourceSpans : null,
                    range: { startChar: charIndex, endChar: rangeEnd },
                  });
                  return;
                }
              }
              const ocrWords = extractWordRangesFromText(sentenceObj.text);
              const matchedRange =
                ocrWords.find((w) => charIndex >= w.startChar && charIndex < w.endChar) ??
                ocrWords.find((w) => w.startChar >= charIndex) ??
                null;
              if (matchedRange) {
                lastSpokenCharOffsetRef.current = matchedRange.startChar;
                setWordModeFlag(true);
                wordHighlightStoreRef.current?.schedule({
                  sentenceId: item.sentenceId,
                  pageNumber: item.pageNumber,
                  rects: null,
                  sourceSpans: null,
                  range: { startChar: matchedRange.startChar, endChar: matchedRange.endChar },
                });
              } else if (typeof charLength === 'number' && charLength > 0) {
                setWordModeFlag(true);
                wordHighlightStoreRef.current?.schedule({
                  sentenceId: item.sentenceId,
                  pageNumber: item.pageNumber,
                  rects: null,
                  sourceSpans: null,
                  range: { startChar: charIndex, endChar: charIndex + charLength },
                });
              }
            },
            onSkipped: (reason) => {
              if (runId !== playRunIdRef.current) return;
              wordHighlightStoreRef.current?.clearImmediate();
              if (
                audioSyncSessionRef.current &&
                !audioSyncSessionRef.current.markSkipped(stepIndex, sessionRunId, reason)
              ) {
                return;
              }
              lastAudioTimeMsRef.current = 0;
              setActiveSegmentCurrentTimeMs(0);
              setSyncManifestRevision((r) => r + 1);
              const nextEntry = currentQueue[stepIndex + 1];
              if (!nextEntry || stepIndex + 1 > modeEndIndexRef.current) {
                if (sleepTimerModeRef.current === 'end_of_page') {
                  sleepTimerDeadlineRef.current = null;
                  setSleepTimerMode('off');
                  setSleepTimerRemainingSec(null);
                }
                lockCheckpointAtIndex(stepIndex, 0);
                setPlaybackStatus('idle');
                setWordModeFlag(false);
                return;
              }
              if (
                sleepTimerModeRef.current === 'end_of_page' &&
                nextEntry.pageNumber !== item.pageNumber
              ) {
                sleepTimerDeadlineRef.current = null;
                setSleepTimerMode('off');
                setSleepTimerRemainingSec(null);
                pausedResumeIndexRef.current = stepIndex + 1;
                pausedCharOffsetRef.current = 0;
                pausedTimeMsRef.current = 0;
                lockCheckpointAtIndex(stepIndex + 1, 0);
                setActiveQueueIndex(stepIndex + 1);
                activeQueueIndexRef.current = stepIndex + 1;
                setPlaybackStatus('paused');
                setWordModeFlag(false);
                return;
              }
              speakStep(stepIndex + 1);
            },
            onEnd: (durationMs) => {
              if (runId !== playRunIdRef.current) return;
              wordHighlightStoreRef.current?.clearImmediate();
              if (
                audioSyncSessionRef.current &&
                !audioSyncSessionRef.current.markCompleted(stepIndex, sessionRunId, durationMs)
              ) {
                return;
              }
              lastAudioTimeMsRef.current = 0;
              setActiveSegmentCurrentTimeMs(0);
              setSyncManifestRevision((r) => r + 1);
              const nextEntry = currentQueue[stepIndex + 1];
              if (!nextEntry || stepIndex + 1 > modeEndIndexRef.current) {
                if (sleepTimerModeRef.current === 'end_of_page') {
                  sleepTimerDeadlineRef.current = null;
                  setSleepTimerMode('off');
                  setSleepTimerRemainingSec(null);
                }
                lockCheckpointAtIndex(stepIndex, 0);
                setPlaybackStatus('idle');
                setWordModeFlag(false);
                return;
              }
              if (
                sleepTimerModeRef.current === 'end_of_page' &&
                nextEntry.pageNumber !== item.pageNumber
              ) {
                sleepTimerDeadlineRef.current = null;
                setSleepTimerMode('off');
                setSleepTimerRemainingSec(null);
                pausedResumeIndexRef.current = stepIndex + 1;
                pausedCharOffsetRef.current = 0;
                pausedTimeMsRef.current = 0;
                lockCheckpointAtIndex(stepIndex + 1, 0);
                setActiveQueueIndex(stepIndex + 1);
                activeQueueIndexRef.current = stepIndex + 1;
                setPlaybackStatus('paused');
                setWordModeFlag(false);
                return;
              }
              // Insert natural human breathing pause between sentences, paragraphs, and pages
              const isParagraphBreak = nextEntry.paragraphId !== item.paragraphId;
              const isPageBreak = nextEntry.pageNumber !== item.pageNumber;
              const pauseMs = getInterSentencePauseMs(
                isParagraphBreak,
                isPageBreak,
                prefsRef.current.speed
              );
              if (pauseTimerRef.current !== null) {
                window.clearTimeout(pauseTimerRef.current);
              }
              if (playbackStatusRef.current === 'paused') {
                pausedResumeIndexRef.current = stepIndex + 1;
                pausedCharOffsetRef.current = 0;
                pausedTimeMsRef.current = 0;
                return;
              }
              pauseTimerRef.current = window.setTimeout(() => {
                pauseTimerRef.current = null;
                if (runId !== playRunIdRef.current) return;
                if (playbackStatusRef.current === 'paused') {
                  pausedResumeIndexRef.current = stepIndex + 1;
                  pausedCharOffsetRef.current = 0;
                  pausedTimeMsRef.current = 0;
                  return;
                }
                speakStep(stepIndex + 1);
              }, pauseMs);
            },
            onError: (message) => {
              if (runId !== playRunIdRef.current) return;
              wordHighlightStoreRef.current?.clearImmediate();
              lockCheckpointAtIndex(stepIndex, lastAudioTimeMsRef.current);
              setSpeechError(message);
              setPlaybackStatus('idle');
              setWordModeFlag(false);
            },
          }
        );
      };

      speakStep(clampedIndex, startCharOffsetOverride, startTimeMsOverride);
    },
    [
      activeDocMeta,
      chapters,
      lockCheckpointAtIndex,
      persistPosition,
      resolveActiveEngine,
      setWordModeFlag,
    ]
  );

  // Open a document from IndexedDB by ID
  const openDocumentById = useCallback(
    async (docId: string) => {
      stopPlayback();
      checkpointRef.current = null;
      setCheckpoint(null);
      setSpeechError(null);
      setDocLoadError(null);
      setOcrError(null);
      setResumePrompt(null);
      setSearchQuery('');
      setAssistantMessages([]);
      setAssistantError(null);

      try {
        const record = await getDocumentById(docId);
        if (!record) return;

        const loadedPdf = await loadPdfFromArrayBuffer(record.pdfBytes);
        const cachedText = await getCachedExtractedText(docId);
        const ocrPageNumbers = Object.keys(record.ocrPages ?? {}).map(Number);
        const cacheMatchesOcr =
          Boolean(cachedText) &&
          cachedText!.schemaVersion === EXTRACTION_CACHE_VERSION &&
          cachedText!.pageCount === loadedPdf.numPages &&
          ocrPageNumbers.every((p) => {
            const matched = cachedText!.pages.find((cp) => cp.pageNumber === p);
            return Boolean(matched?.hasExtractableText);
          });

        let pages: PageTextModel[];
        let extractedChapters: ChapterItem[];
        let hasAnyExtractableText: boolean;

        if (cacheMatchesOcr && cachedText) {
          pages = cachedText.pages;
          extractedChapters = cachedText.chapters;
          hasAnyExtractableText = cachedText.hasAnyExtractableText;
          setExtractionProgress(null);
        } else {
          setExtractionProgress({ extracted: 0, total: loadedPdf.numPages });
          const extracted = await extractAllPagesAndChapters(
            loadedPdf,
            record.ocrPages,
            (done, total) => {
              setExtractionProgress({ extracted: done, total });
            }
          );
          pages = extracted.pages;
          extractedChapters = extracted.chapters;
          hasAnyExtractableText = extracted.hasAnyExtractableText;
          setExtractionProgress(null);
          void saveCachedExtractedText({
            docId,
            schemaVersion: EXTRACTION_CACHE_VERSION,
            pageCount: loadedPdf.numPages,
            hasAnyExtractableText,
            pages,
            chapters: extractedChapters,
            updatedAt: Date.now(),
          });
        }

        const now = Date.now();
        await updateDocumentMeta(docId, {
          lastOpenedAt: now,
          pageCount: loadedPdf.numPages,
          hasTextLayer: hasAnyExtractableText,
        });
        setLastOpenedDocId(docId);

        const [docBookmarks, docNotes, savedPos, updatedMetas] = await Promise.all([
          listBookmarks(docId),
          listNotes(docId),
          getReadingPosition(docId),
          listDocumentMetas(),
        ]);

        const updatedMeta = updatedMetas.find((m) => m.id === docId) ?? {
          ...record,
          pageCount: loadedPdf.numPages,
          hasTextLayer: hasAnyExtractableText,
          lastOpenedAt: now,
        };

        setPdfDoc(loadedPdf);
        setActiveDocMeta(updatedMeta);
        setPageModels(pages);
        setChapters(extractedChapters);
        setBookmarks(docBookmarks);
        setNotes(docNotes);
        setLibraryDocs(updatedMetas);

        const freshQueue = buildReadingQueue(pages, extractedChapters, prefsRef.current.spokenContent);
        if (savedPos && savedPos.currentPage >= 1 && savedPos.currentPage <= loadedPdf.numPages) {
          setCurrentPage(savedPos.currentPage);
          const restoredIdx = savedPos.currentSentenceId
            ? findQueueIndexBySentence(freshQueue, savedPos.currentSentenceId)
            : findQueueIndexByPage(freshQueue, savedPos.currentPage);
          setActiveQueueIndex(restoredIdx >= 0 ? restoredIdx : 0);

          const cpSentenceId =
            savedPos.checkpointSentenceId ??
            (savedPos.progressPercent > 0 ? savedPos.currentSentenceId : null);
          const cpAudioTimeMs =
            typeof savedPos.checkpointAudioTimeMs === 'number' &&
              Number.isFinite(savedPos.checkpointAudioTimeMs) &&
              savedPos.checkpointAudioTimeMs > 0
              ? savedPos.checkpointAudioTimeMs
              : 0;

          if (cpSentenceId) {
            const cpIdx = findQueueIndexBySentence(freshQueue, cpSentenceId);
            if (cpIdx >= 0) {
              const restoredCp: ReadingCheckpoint = {
                ...createCheckpointFromEntry(
                  freshQueue[cpIdx],
                  savedPos.checkpointStoppedAt ?? savedPos.updatedAt
                ),
                ...(cpAudioTimeMs > 0 ? { audioTimeMs: cpAudioTimeMs } : {}),
              };
              checkpointRef.current = restoredCp;
              setCheckpoint(restoredCp);
              pendingSyncRestoreRef.current = {
                sentenceId: cpSentenceId,
                audioTimeMs: cpAudioTimeMs,
                voiceId: savedPos.checkpointVoiceId ?? null,
                speed: savedPos.checkpointSpeed ?? null,
              };
            }
          }

          if (savedPos.progressPercent > 0 && restoredIdx > 0) {
            setResumePrompt({
              page: savedPos.currentPage,
              sentenceId: savedPos.currentSentenceId,
              progressPercent: savedPos.progressPercent,
            });
            setJumpToPageRequest({ page: savedPos.currentPage, nonce: Date.now() });
          }
        } else {
          setCurrentPage(1);
          setActiveQueueIndex(0);
        }
      } catch (err) {
        setExtractionProgress(null);
        const msg = err instanceof Error ? err.message : 'Unable to open PDF document.';
        setDocLoadError(msg);
      }
    },
    [stopPlayback]
  );

  // Seed deterministic sample PDFs on first load & restore last opened document
  useEffect(() => {
    let cancelled = false;

    const bootstrapLibrary = async () => {
      try {
        let metas = await listDocumentMetas();
        const samples = createSampleDocuments();
        for (const sample of samples) {
          if (!metas.some((m) => m.id === sample.id)) {
            await saveDocument({
              id: sample.id,
              title: sample.title,
              fileName: sample.fileName,
              fileSize: sample.bytes.byteLength,
              pageCount: sample.pageCount,
              addedAt: Date.now() - (sample.hasTextLayer ? 1000 : 2000),
              lastOpenedAt: Date.now() - (sample.hasTextLayer ? 1000 : 2000),
              isSample: true,
              hasTextLayer: sample.hasTextLayer,
              pdfBytes: sample.bytes.buffer.slice(
                sample.bytes.byteOffset,
                sample.bytes.byteOffset + sample.bytes.byteLength
              ) as ArrayBuffer,
            });
          }
        }

        metas = await listDocumentMetas();
        const allPositions = await listAllReadingPositions();
        if (cancelled) return;

        setLibraryDocs(metas);
        setPositionsByDoc(allPositions);

        const lastDocId = getLastOpenedDocId();
        const targetId =
          lastDocId && metas.some((m) => m.id === lastDocId)
            ? lastDocId
            : metas.find((m) => m.id === 'sample-deep-reading')?.id ?? metas[0]?.id;

        if (targetId) {
          await openDocumentById(targetId);
        }
      } catch (err) {
        if (!cancelled) {
          setDocLoadError(err instanceof Error ? err.message : 'Failed to initialize PDF library.');
        }
      }
    };

    void bootstrapLibrary();
    return () => {
      cancelled = true;
    };
  }, [openDocumentById]);

  // Cleanup audio, timers, listeners & pending highlight frames on unmount
  useEffect(() => {
    const store = wordHighlightStoreRef.current;
    const manager = providerManagerRef.current;
    return () => {
      store?.clearImmediate();
      manager?.disposeAll();
    };
  }, []);

  // Handle PDF file upload (from file input or drag-and-drop)
  const handleUploadFile = useCallback(
    async (file: File) => {
      const metaError = validatePdfFileSelection(file);
      if (metaError) {
        setDocLoadError(metaError);
        return;
      }

      setDocLoadError(null);
      try {
        const buffer = await file.arrayBuffer();
        if (!hasPdfMagicHeader(new Uint8Array(buffer, 0, Math.min(1024, buffer.byteLength)))) {
          setDocLoadError('The selected file does not contain a valid PDF header.');
          return;
        }
        const testPdf = await loadPdfFromArrayBuffer(buffer);
        const docId = `doc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const cleanTitle = sanitizeDocumentTitle(file.name);

        await saveDocument({
          id: docId,
          title: cleanTitle,
          fileName: file.name,
          fileSize: file.size,
          pageCount: testPdf.numPages,
          addedAt: Date.now(),
          lastOpenedAt: Date.now(),
          isSample: false,
          pdfBytes: buffer,
        });

        await openDocumentById(docId);
        setActiveSection('reader');
      } catch (err) {
        setDocLoadError(
          err instanceof Error
            ? `Could not read PDF file: ${err.message}`
            : 'Could not read the selected PDF file.'
        );
      }
    },
    [openDocumentById]
  );

  // Drag & drop PDF anywhere on workspace
  useEffect(() => {
    let dragCounter = 0;
    const onDragEnter = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes('Files')) {
        e.preventDefault();
        dragCounter++;
        setIsDraggingFile(true);
      }
    };
    const onDragOver = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes('Files')) {
        e.preventDefault();
      }
    };
    const onDragLeave = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes('Files')) {
        e.preventDefault();
        dragCounter = Math.max(0, dragCounter - 1);
        if (dragCounter === 0) setIsDraggingFile(false);
      }
    };
    const onDrop = (e: DragEvent) => {
      e.preventDefault();
      dragCounter = 0;
      setIsDraggingFile(false);
      const file = e.dataTransfer?.files?.[0];
      if (file) {
        void handleUploadFile(file);
      }
    };

    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, [handleUploadFile]);

  // Collapse overlapping drawers cleanly when viewport narrows to tablet/mobile
  useEffect(() => {
    const onResize = () => {
      const w = window.innerWidth;
      if (w < 1024) {
        setLeftSidebarOpen(false);
        setRightSidebarOpen(false);
      } else if (w < 1280) {
        setRightSidebarOpen(false);
      }
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Fullscreen sync
  useEffect(() => {
    const onFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  const handleToggleFullscreen = useCallback(() => {
    if (!document.fullscreenElement) {
      void document.documentElement.requestFullscreen?.().catch(() => {
        // Fullscreen may be blocked in embedded iframes
      });
    } else {
      void document.exitFullscreen?.().catch(() => { });
    }
  }, []);

  // Delete uploaded document
  const handleDeleteDocument = useCallback(
    async (docId: string) => {
      if (activeDocMeta?.id === docId) {
        stopPlayback();
      }
      await deleteDocument(docId);
      const updated = await listDocumentMetas();
      setLibraryDocs(updated);

      if (activeDocMeta?.id === docId) {
        if (updated.length > 0) {
          await openDocumentById(updated[0].id);
        } else {
          checkpointRef.current = null;
          setCheckpoint(null);
          setBookmarks([]);
          setNotes([]);
          setResumePrompt(null);
          setActiveQueueIndex(0);
          setSearchQuery('');
          setAssistantMessages([]);
          setAssistantError(null);
          setPdfDoc(null);
          setActiveDocMeta(null);
          setPageModels([]);
          setChapters([]);
          setLastOpenedDocId(null);
        }
      }
    },
    [activeDocMeta, openDocumentById, stopPlayback]
  );

  // Page navigation (does NOT restart speech unexpectedly)
  const handleJumpToPage = useCallback(
    (page: number) => {
      if (!pdfDoc) return;
      const clamped = Math.max(1, Math.min(pdfDoc.numPages, page));
      setCurrentPage(clamped);
      setJumpToPageRequest({ page: clamped, nonce: Date.now() });
      if (playbackStatusRef.current === 'idle' && activeDocMeta) {
        const idx = findQueueIndexByPage(readingQueueRef.current, clamped);
        if (idx >= 0) {
          setActiveQueueIndex(idx);
        }
        persistPosition(
          activeDocMeta.id,
          clamped,
          idx >= 0 ? readingQueueRef.current[idx].sentenceId : null,
          idx >= 0 ? readingQueueRef.current[idx].paragraphId : null,
          Math.max(0, idx),
          readingQueueRef.current.length
        );
      }
    },
    [activeDocMeta, pdfDoc, persistPosition]
  );

  // Helper for navigating / seeking while paused without leaving stale paused audio active
  const repositionWhilePaused = useCallback(
    (targetIdx: number) => {
      const queue = readingQueueRef.current;
      const entry = queue[targetIdx];
      if (!entry) return;
      playRunIdRef.current++;
      wordHighlightStoreRef.current?.clearImmediate();
      if (pauseTimerRef.current !== null) {
        window.clearTimeout(pauseTimerRef.current);
        pauseTimerRef.current = null;
      }
      browserEngineRef.current?.stop();
      piperEngineRef.current?.stop();
      aiEngineRef.current?.stop();
      setWordModeFlag(false);
      lastSpokenCharOffsetRef.current = 0;
      lastAudioTimeMsRef.current = 0;
      lastDisplayedTimeMsRef.current = 0;
      setActiveSegmentCurrentTimeMs(0);
      pausedCharOffsetRef.current = 0;
      pausedTimeMsRef.current = 0;
      pausedResumeIndexRef.current = targetIdx;
      audioSyncSessionRef.current?.positionAt(targetIdx, 0);
      const cp = createCheckpointFromEntry(entry, Date.now());
      checkpointRef.current = cp;
      setCheckpoint(cp);
      if (activeDocMetaRef.current) {
        persistPosition(
          activeDocMetaRef.current.id,
          entry.pageNumber,
          entry.sentenceId,
          entry.paragraphId,
          targetIdx,
          queue.length,
          cp
        );
      }
      setJumpToSentenceRequest({
        sentenceId: entry.sentenceId,
        pageNumber: entry.pageNumber,
        nonce: Date.now(),
      });
    },
    [persistPosition, setWordModeFlag]
  );

  // Play / Pause / Resume
  const handlePlayPause = useCallback(() => {
    if (readingQueueRef.current.length === 0) {
      setSpeechError('No extractable text found in this document. Run OCR on scanned pages first.');
      return;
    }

    const resolved = resolveActiveEngine(prefsRef.current);
    if (!resolved.ok) {
      setSpeechError(resolved.error);
      setPlaybackStatus('idle');
      return;
    }
    const { engine } = resolved;

    if (playbackStatusRef.current === 'playing') {
      const livePos = engine.getPlaybackPosition?.();
      const pauseTimeMs = livePos ? livePos.currentTimeMs : lastAudioTimeMsRef.current;
      if (pauseTimerRef.current !== null) {
        window.clearTimeout(pauseTimerRef.current);
        pauseTimerRef.current = null;
        pausedResumeIndexRef.current = Math.min(
          activeQueueIndexRef.current + 1,
          readingQueueRef.current.length - 1
        );
        pausedCharOffsetRef.current = 0;
        pausedTimeMsRef.current = 0;
      } else {
        pausedCharOffsetRef.current = lastSpokenCharOffsetRef.current;
        pausedTimeMsRef.current = pauseTimeMs;
      }
      audioSyncSessionRef.current?.markPaused(activeQueueIndexRef.current, undefined, pauseTimeMs);
      engine.pause();
      lockCheckpointAtIndex(activeQueueIndexRef.current, pauseTimeMs);
      setPlaybackStatus('paused');
      return;
    }

    if (playbackStatusRef.current === 'loading') {
      // Preserve exact paused position & sentence if user pauses while audio is still fetching/loading
      playRunIdRef.current++;
      browserEngineRef.current?.stop();
      piperEngineRef.current?.stop();
      aiEngineRef.current?.stop();
      const loadingIdx = activeQueueIndexRef.current;
      const loadingTimeMs = lastAudioTimeMsRef.current;
      pausedResumeIndexRef.current = loadingIdx;
      pausedCharOffsetRef.current = lastSpokenCharOffsetRef.current;
      pausedTimeMsRef.current = loadingTimeMs;
      audioSyncSessionRef.current?.markPaused(loadingIdx, undefined, loadingTimeMs);
      lockCheckpointAtIndex(loadingIdx, loadingTimeMs);
      setPlaybackStatus('paused');
      return;
    }

    if (playbackStatusRef.current === 'paused') {
      if (pausedResumeIndexRef.current !== null) {
        const resumeIdx = pausedResumeIndexRef.current;
        const resumeChar = pausedCharOffsetRef.current ?? undefined;
        const resumeTimeMs = pausedTimeMsRef.current ?? undefined;
        pausedResumeIndexRef.current = null;
        pausedCharOffsetRef.current = null;
        pausedTimeMsRef.current = null;
        speakFromQueueIndex(resumeIdx, undefined, resumeChar, resumeTimeMs);
        return;
      }
      const activeItem = readingQueueRef.current[activeQueueIndexRef.current];
      if (activeItem && currentPageRef.current !== activeItem.pageNumber) {
        setCurrentPage(activeItem.pageNumber);
        setJumpToSentenceRequest({
          sentenceId: activeItem.sentenceId,
          pageNumber: activeItem.pageNumber,
          nonce: Date.now(),
        });
      }
      engine.resume();
      engine.syncNow?.();
      setPlaybackStatus('playing');
      return;
    }

    // Starting from idle: start from active queue index (or first sentence of current visible page)
    const idx =
      activeQueueIndexRef.current > 0
        ? activeQueueIndexRef.current
        : Math.max(0, findQueueIndexByPage(readingQueueRef.current, currentPage));
    const currentItem = readingQueueRef.current[idx];
    const matchingCp =
      checkpointRef.current && currentItem && checkpointRef.current.sentenceId === currentItem.sentenceId
        ? checkpointRef.current
        : null;
    const initialResumeMs = matchingCp?.audioTimeMs ?? pausedTimeMsRef.current ?? undefined;
    setResumePrompt(null);
    speakFromQueueIndex(idx, undefined, undefined, initialResumeMs);
  }, [currentPage, lockCheckpointAtIndex, resolveActiveEngine, speakFromQueueIndex]);

  // Restart narration cleanly from beginning of current reading scope
  const handleRestartNarration = useCallback(() => {
    const queue = readingQueueRef.current;
    if (queue.length === 0) {
      setSpeechError('No extractable text found in this document. Run OCR on scanned pages first.');
      return;
    }
    setResumePrompt(null);
    let startIdx = 0;
    if (readingModeRef.current === 'page') {
      startIdx = Math.max(0, findQueueIndexByPage(queue, currentPage));
    } else if (readingModeRef.current === 'chapter' && chapters.length > 0) {
      const activeChap =
        [...chapters].reverse().find((c) => c.pageNumber <= currentPage) ?? chapters[0];
      startIdx = Math.max(0, findQueueIndexByPage(queue, activeChap.pageNumber));
    }
    speakFromQueueIndex(startIdx);
  }, [chapters, currentPage, speakFromQueueIndex]);

  // Jump directly to the saved TTS stop checkpoint sentence
  const handleJumpToCheckpoint = useCallback(() => {
    const cp = checkpointRef.current;
    if (!cp) return;
    setCurrentPage(cp.pageNumber);
    setActiveQueueIndex(cp.queueIndex);
    setJumpToSentenceRequest({
      sentenceId: cp.sentenceId,
      pageNumber: cp.pageNumber,
      nonce: Date.now(),
    });
  }, []);

  // Resume narration immediately from the stop checkpoint (preserving intra-sentence audio offset if saved)
  const handleResumeFromCheckpoint = useCallback(() => {
    const cp = checkpointRef.current;
    if (!cp) return;
    setResumePrompt(null);
    speakFromQueueIndex(cp.queueIndex, undefined, undefined, cp.audioTimeMs);
  }, [speakFromQueueIndex]);

  // Dismiss / clear the stop checkpoint pin
  const handleClearCheckpoint = useCallback(() => {
    checkpointRef.current = null;
    setCheckpoint(null);
    const docMeta = activeDocMetaRef.current;
    const queue = readingQueueRef.current;
    const currentItem = queue[activeQueueIndexRef.current];
    if (docMeta) {
      persistPosition(
        docMeta.id,
        currentPage,
        currentItem?.sentenceId ?? null,
        currentItem?.paragraphId ?? null,
        activeQueueIndexRef.current,
        queue.length,
        null
      );
    }
  }, [currentPage, persistPosition]);

  const handleNextParagraph = useCallback(() => {
    const nextIdx = getNextParagraphIndex(readingQueueRef.current, activeQueueIndexRef.current);
    if (nextIdx === -1) return;
    setActiveQueueIndex(nextIdx);
    const targetPage = readingQueueRef.current[nextIdx].pageNumber;
    setCurrentPage(targetPage);
    if (playbackStatusRef.current === 'playing' || playbackStatusRef.current === 'loading') {
      speakFromQueueIndex(nextIdx);
    } else if (playbackStatusRef.current === 'paused') {
      repositionWhilePaused(nextIdx);
    } else {
      setJumpToPageRequest({ page: targetPage, nonce: Date.now() });
    }
  }, [repositionWhilePaused, speakFromQueueIndex]);

  const handlePrevParagraph = useCallback(() => {
    const prevIdx = getPrevParagraphIndex(readingQueueRef.current, activeQueueIndexRef.current);
    if (prevIdx === -1) return;
    setActiveQueueIndex(prevIdx);
    const targetPage = readingQueueRef.current[prevIdx].pageNumber;
    setCurrentPage(targetPage);
    if (playbackStatusRef.current === 'playing' || playbackStatusRef.current === 'loading') {
      speakFromQueueIndex(prevIdx);
    } else if (playbackStatusRef.current === 'paused') {
      repositionWhilePaused(prevIdx);
    } else {
      setJumpToPageRequest({ page: targetPage, nonce: Date.now() });
    }
  }, [repositionWhilePaused, speakFromQueueIndex]);

  const handleAudioPrevPage = useCallback(() => {
    const targetPage = Math.max(1, currentPage - 1);
    const idx = findQueueIndexByPage(readingQueueRef.current, targetPage);
    setCurrentPage(targetPage);
    if (idx >= 0) {
      setActiveQueueIndex(idx);
      if (playbackStatusRef.current === 'playing' || playbackStatusRef.current === 'loading') {
        speakFromQueueIndex(idx);
      } else if (playbackStatusRef.current === 'paused') {
        repositionWhilePaused(idx);
      } else {
        setJumpToPageRequest({ page: targetPage, nonce: Date.now() });
      }
    } else {
      setJumpToPageRequest({ page: targetPage, nonce: Date.now() });
    }
  }, [currentPage, repositionWhilePaused, speakFromQueueIndex]);

  const handleAudioNextPage = useCallback(() => {
    if (!pdfDoc) return;
    const targetPage = Math.min(pdfDoc.numPages, currentPage + 1);
    const idx = findQueueIndexByPage(readingQueueRef.current, targetPage);
    setCurrentPage(targetPage);
    if (idx >= 0) {
      setActiveQueueIndex(idx);
      if (playbackStatusRef.current === 'playing' || playbackStatusRef.current === 'loading') {
        speakFromQueueIndex(idx);
      } else if (playbackStatusRef.current === 'paused') {
        repositionWhilePaused(idx);
      } else {
        setJumpToPageRequest({ page: targetPage, nonce: Date.now() });
      }
    } else {
      setJumpToPageRequest({ page: targetPage, nonce: Date.now() });
    }
  }, [currentPage, pdfDoc, repositionWhilePaused, speakFromQueueIndex]);

  const handlePrevSentence = useCallback(() => {
    const queue = readingQueueRef.current;
    if (queue.length === 0) return;
    const prevIdx = Math.max(0, activeQueueIndexRef.current - 1);
    setActiveQueueIndex(prevIdx);
    const targetPage = queue[prevIdx].pageNumber;
    if (prefsRef.current.autoPageNavigation) {
      setCurrentPage(targetPage);
    }
    if (playbackStatusRef.current === 'playing' || playbackStatusRef.current === 'loading') {
      speakFromQueueIndex(prevIdx);
    } else if (playbackStatusRef.current === 'paused') {
      repositionWhilePaused(prevIdx);
    } else {
      setJumpToSentenceRequest({
        sentenceId: queue[prevIdx].sentenceId,
        pageNumber: targetPage,
        nonce: Date.now(),
      });
    }
  }, [repositionWhilePaused, speakFromQueueIndex]);

  const handleNextSentence = useCallback(() => {
    const queue = readingQueueRef.current;
    if (queue.length === 0) return;
    const nextIdx = Math.min(queue.length - 1, activeQueueIndexRef.current + 1);
    setActiveQueueIndex(nextIdx);
    const targetPage = queue[nextIdx].pageNumber;
    if (prefsRef.current.autoPageNavigation) {
      setCurrentPage(targetPage);
    }
    if (playbackStatusRef.current === 'playing' || playbackStatusRef.current === 'loading') {
      speakFromQueueIndex(nextIdx);
    } else if (playbackStatusRef.current === 'paused') {
      repositionWhilePaused(nextIdx);
    } else {
      setJumpToSentenceRequest({
        sentenceId: queue[nextIdx].sentenceId,
        pageNumber: targetPage,
        nonce: Date.now(),
      });
    }
  }, [repositionWhilePaused, speakFromQueueIndex]);

  const handleSkipSeconds = useCallback(
    (deltaSeconds: number) => {
      const queue = readingQueueRef.current;
      if (queue.length === 0) return;
      const resolved = resolveActiveEngine(prefsRef.current);
      const isAudioStream = resolved.ok && resolved.isAudioStream;
      const livePos = resolved.ok ? resolved.engine.getPlaybackPosition?.() : null;
      const currentMs = livePos ? livePos.currentTimeMs : lastAudioTimeMsRef.current;

      const target = resolveSkipTargetInQueue({
        queue,
        activeIndex: activeQueueIndexRef.current,
        currentTimeMs: currentMs,
        deltaSeconds,
        getDurationMs: (i) => audioSyncSessionRef.current?.getSegment(i)?.actualDurationMs ?? null,
      });
      if (!target) return;

      const statusNow = playbackStatusRef.current;
      if (
        !target.changedSegment &&
        isAudioStream &&
        resolved.ok &&
        resolved.engine.seekAudio &&
        (statusNow === 'playing' || (statusNow === 'paused' && pausedResumeIndexRef.current === null))
      ) {
        resolved.engine.seekAudio(target.timeMs);
        lastAudioTimeMsRef.current = target.timeMs;
        lastDisplayedTimeMsRef.current = target.timeMs;
        setActiveSegmentCurrentTimeMs(target.timeMs);
        if (statusNow === 'paused') {
          pausedTimeMsRef.current = target.timeMs;
          lockCheckpointAtIndex(target.queueIndex, target.timeMs);
        }
        return;
      }

      const targetEntry = queue[target.queueIndex];
      setActiveQueueIndex(target.queueIndex);
      if (prefsRef.current.autoPageNavigation && targetEntry) {
        setCurrentPage(targetEntry.pageNumber);
      }

      if (statusNow === 'playing' || statusNow === 'loading') {
        speakFromQueueIndex(target.queueIndex, undefined, undefined, target.timeMs);
      } else if (statusNow === 'paused') {
        repositionWhilePaused(target.queueIndex);
        pausedTimeMsRef.current = target.timeMs;
        lastAudioTimeMsRef.current = target.timeMs;
        setActiveSegmentCurrentTimeMs(target.timeMs);
        audioSyncSessionRef.current?.positionAt(target.queueIndex, target.timeMs);
        lockCheckpointAtIndex(target.queueIndex, target.timeMs);
      } else if (targetEntry) {
        audioSyncSessionRef.current?.positionAt(target.queueIndex, target.timeMs);
        pausedTimeMsRef.current = target.timeMs;
        lastAudioTimeMsRef.current = target.timeMs;
        setActiveSegmentCurrentTimeMs(target.timeMs);
        setJumpToSentenceRequest({
          sentenceId: targetEntry.sentenceId,
          pageNumber: targetEntry.pageNumber,
          nonce: Date.now(),
        });
      }
    },
    [lockCheckpointAtIndex, repositionWhilePaused, resolveActiveEngine, speakFromQueueIndex]
  );

  const handleToggleAutoPageNavigation = useCallback((enabled: boolean) => {
    setPrefs((prev) => {
      const next: UserPreferences = { ...prev, autoPageNavigation: enabled };
      prefsRef.current = next;
      return next;
    });
  }, []);

  const pausePlaybackForSleepTimer = useCallback(() => {
    sleepTimerDeadlineRef.current = null;
    setSleepTimerMode('off');
    setSleepTimerRemainingSec(null);
    if (playbackStatusRef.current === 'playing') {
      handlePlayPause();
    } else if (playbackStatusRef.current === 'loading') {
      handlePlayPause();
    }
  }, [handlePlayPause]);

  const handleSelectSleepTimer = useCallback(
    (mode: 'off' | 'end_of_page' | number) => {
      if (mode === 'off') {
        sleepTimerDeadlineRef.current = null;
        setSleepTimerMode('off');
        setSleepTimerRemainingSec(null);
        return;
      }
      if (mode === 'end_of_page') {
        sleepTimerDeadlineRef.current = null;
        setSleepTimerMode('end_of_page');
        setSleepTimerRemainingSec(null);
        return;
      }
      const totalSecs = Math.max(60, Math.round(mode * 60));
      sleepTimerDeadlineRef.current = Date.now() + totalSecs * 1000;
      setSleepTimerMode(mode);
      setSleepTimerRemainingSec(totalSecs);
    },
    []
  );

  useEffect(() => {
    if (typeof sleepTimerMode !== 'number') return;
    const interval = window.setInterval(() => {
      const deadline = sleepTimerDeadlineRef.current;
      if (!deadline) return;
      const remSec = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      setSleepTimerRemainingSec(remSec);
      if (remSec <= 0) {
        pausePlaybackForSleepTimer();
      }
    }, 1000);
    return () => window.clearInterval(interval);
  }, [pausePlaybackForSleepTimer, sleepTimerMode]);

  const handleSeekIndex = useCallback(
    (idx: number) => {
      const queue = readingQueueRef.current;
      if (queue.length === 0) return;
      const clamped = Math.max(0, Math.min(idx, queue.length - 1));
      setActiveQueueIndex(clamped);
      const targetPage = queue[clamped].pageNumber;
      setCurrentPage(targetPage);
      if (playbackStatusRef.current === 'playing' || playbackStatusRef.current === 'loading') {
        speakFromQueueIndex(clamped);
      } else if (playbackStatusRef.current === 'paused') {
        repositionWhilePaused(clamped);
      } else {
        audioSyncSessionRef.current?.positionAt(clamped, 0);
        pausedTimeMsRef.current = 0;
        lastAudioTimeMsRef.current = 0;
        setActiveSegmentCurrentTimeMs(0);
        setJumpToPageRequest({ page: targetPage, nonce: Date.now() });
      }
    },
    [repositionWhilePaused, speakFromQueueIndex]
  );

  // Helper to invalidate stale paused utterance when voice/speed/pitch changes while paused
  const markPausedSettingsDirty = useCallback(() => {
    if (playbackStatusRef.current !== 'paused') return;
    playRunIdRef.current++;
    browserEngineRef.current?.stop();
    piperEngineRef.current?.stop();
    aiEngineRef.current?.stop();
    pausedResumeIndexRef.current = activeQueueIndexRef.current;
    pausedCharOffsetRef.current = lastSpokenCharOffsetRef.current;
    pausedTimeMsRef.current = lastAudioTimeMsRef.current;
  }, []);

  // Speed change: never starts playback unexpectedly if idle/paused
  const handleSpeedChange = useCallback(
    (rawSpeed: number) => {
      const nextSpeed = clampSpeed(rawSpeed);
      setPrefs((prev) => ({ ...prev, speed: nextSpeed }));
      prefsRef.current = { ...prefsRef.current, speed: nextSpeed };
      audioSyncSessionRef.current?.updateSpeed(nextSpeed);

      const resolved = resolveActiveEngine(prefsRef.current);
      if (!resolved.ok) return;
      const { engine, isAudioStream } = resolved;
      if (playbackStatusRef.current === 'playing') {
        if (isAudioStream) {
          engine.setRate(nextSpeed);
          engine.syncNow?.();
        } else {
          speakFromQueueIndex(
            activeQueueIndexRef.current,
            undefined,
            lastSpokenCharOffsetRef.current || undefined
          );
        }
      } else if (playbackStatusRef.current === 'paused') {
        if (isAudioStream) {
          engine.setRate(nextSpeed);
        } else {
          markPausedSettingsDirty();
        }
      }
    },
    [markPausedSettingsDirty, resolveActiveEngine, speakFromQueueIndex]
  );

  const handleVolumeChange = useCallback((vol: number) => {
    const clamped = Math.max(0, Math.min(1, vol));
    setPrefs((prev) => ({ ...prev, volume: clamped }));
    prefsRef.current = { ...prefsRef.current, volume: clamped };
    aiEngineRef.current?.setVolume(clamped);
    piperEngineRef.current?.setVolume(clamped);
    browserEngineRef.current?.setVolume(clamped);
  }, []);

  const handleProviderChange = useCallback(
    (provider: TTSProviderId) => {
      const wasPlaying = playbackStatusRef.current === 'playing';
      const resumeOffset = lastSpokenCharOffsetRef.current || undefined;
      stopPlayback();
      setSpeechError(null);
      setPrefs((prev) => ({ ...prev, ttsProvider: provider, userChosenProvider: true }));
      prefsRef.current = { ...prefsRef.current, ttsProvider: provider, userChosenProvider: true };
      if (wasPlaying) {
        speakFromQueueIndex(activeQueueIndexRef.current, undefined, resumeOffset);
      }
    },
    [speakFromQueueIndex, stopPlayback]
  );

  const handleNarrationStyleChange = useCallback(
    (styleId: NarrationStyleId) => {
      setPrefs((prev) => ({ ...prev, narrationStyle: styleId }));
      prefsRef.current = { ...prefsRef.current, narrationStyle: styleId };
      if (playbackStatusRef.current === 'playing' && prefsRef.current.ttsProvider === 'gemini') {
        speakFromQueueIndex(
          activeQueueIndexRef.current,
          undefined,
          lastSpokenCharOffsetRef.current || undefined
        );
      } else if (playbackStatusRef.current === 'paused' && prefsRef.current.ttsProvider === 'gemini') {
        markPausedSettingsDirty();
      }
    },
    [markPausedSettingsDirty, speakFromQueueIndex]
  );

  const handlePitchChange = useCallback(
    (pitch: number) => {
      const clamped = Math.max(0.85, Math.min(1.15, Number(pitch.toFixed(2))));
      setPrefs((prev) => ({ ...prev, pitch: clamped }));
      prefsRef.current = { ...prefsRef.current, pitch: clamped };
      if (playbackStatusRef.current === 'playing' && prefsRef.current.ttsProvider === 'browser') {
        speakFromQueueIndex(
          activeQueueIndexRef.current,
          undefined,
          lastSpokenCharOffsetRef.current || undefined
        );
      } else if (playbackStatusRef.current === 'paused' && prefsRef.current.ttsProvider === 'browser') {
        markPausedSettingsDirty();
      }
    },
    [markPausedSettingsDirty, speakFromQueueIndex]
  );

  const handleSelectBrowserVoice = useCallback(
    (uri: string) => {
      setPrefs((prev) => ({ ...prev, selectedBrowserVoiceURI: uri }));
      prefsRef.current = { ...prefsRef.current, selectedBrowserVoiceURI: uri };
      if (playbackStatusRef.current === 'playing' && prefsRef.current.ttsProvider === 'browser') {
        speakFromQueueIndex(
          activeQueueIndexRef.current,
          undefined,
          lastSpokenCharOffsetRef.current || undefined
        );
      } else if (playbackStatusRef.current === 'paused' && prefsRef.current.ttsProvider === 'browser') {
        markPausedSettingsDirty();
      }
    },
    [markPausedSettingsDirty, speakFromQueueIndex]
  );

  const handleSelectPiperVoice = useCallback(
    (voiceId: string) => {
      setPrefs((prev) => ({ ...prev, selectedPiperVoice: voiceId }));
      prefsRef.current = { ...prefsRef.current, selectedPiperVoice: voiceId };
      audioSyncSessionRef.current?.regenerateFromIndex(
        activeQueueIndexRef.current,
        voiceId,
        prefsRef.current.speed
      );
      lastAudioTimeMsRef.current = 0;
      lastDisplayedTimeMsRef.current = 0;
      pausedTimeMsRef.current = null;
      setActiveSegmentCurrentTimeMs(0);
      setSyncManifestRevision((r) => r + 1);
      if (playbackStatusRef.current === 'playing' && prefsRef.current.ttsProvider === 'piper') {
        speakFromQueueIndex(
          activeQueueIndexRef.current,
          undefined,
          lastSpokenCharOffsetRef.current || undefined
        );
      } else if (playbackStatusRef.current === 'paused' && prefsRef.current.ttsProvider === 'piper') {
        markPausedSettingsDirty();
        pausedTimeMsRef.current = 0;
      }
    },
    [markPausedSettingsDirty, speakFromQueueIndex]
  );

  const refreshAudioCacheStats = useCallback(async () => {
    const engine = piperEngineRef.current;
    if (!engine) return;
    try {
      const stats = await engine.getCacheStats();
      setAudioCacheStats({
        count: Math.max(stats.indexedDbEntries, stats.memoryEntries),
        totalBytes: Math.max(stats.indexedDbBytes, stats.memoryBytes),
      });
    } catch {
      // Ignore non-fatal cache stats failure
    }
  }, []);

  useEffect(() => {
    void refreshAudioCacheStats();
  }, [piperAvailable, activeQueueIndex, refreshAudioCacheStats]);

  const handleClearAudioCache = useCallback(async () => {
    const engine = piperEngineRef.current;
    if (!engine || clearingAudioCache) return;
    setClearingAudioCache(true);
    try {
      await engine.clearCache({ includeServer: piperAvailable });
      await refreshAudioCacheStats();
    } finally {
      setClearingAudioCache(false);
    }
  }, [clearingAudioCache, piperAvailable, refreshAudioCacheStats]);

  const handleRecordHistory = useCallback((entry: GenerationHistoryEntry) => {
    setGenerationHistory(appendGenerationHistory(entry));
  }, []);

  const handleDeleteHistoryEntry = useCallback((id: string) => {
    setGenerationHistory(deleteGenerationHistoryEntry(id));
  }, []);

  const handleClearHistory = useCallback(() => {
    clearGenerationHistory();
    setGenerationHistory([]);
  }, []);

  const refreshBackendMetrics = useCallback(async () => {
    const engine = piperEngineRef.current;
    if (!engine) return;
    setRefreshingMetrics(true);
    try {
      const m = await engine.fetchBackendMetrics();
      setBackendMetrics(m);
    } finally {
      setRefreshingMetrics(false);
    }
  }, []);

  useEffect(() => {
    const engine = piperEngineRef.current;
    if (!engine) return;
    return engine.subscribeTelemetry(() => {
      setTelemetryTick((t) => t + 1);
    });
  }, []);

  useEffect(() => {
    if (
      activeSection === 'performance' ||
      activeSection === 'audio' ||
      activeSection === 'voices'
    ) {
      void refreshBackendMetrics();
    }
  }, [activeSection, refreshBackendMetrics]);

  useEffect(() => {
    if (activeSection !== 'performance' || !performanceAutoRefresh) return;
    const id = window.setInterval(() => {
      void refreshBackendMetrics();
      void refreshAudioCacheStats();
    }, 5000);
    return () => window.clearInterval(id);
  }, [activeSection, performanceAutoRefresh, refreshBackendMetrics, refreshAudioCacheStats]);

  const handleClearServerCache = useCallback(
    async (expiredOnly: boolean) => {
      const engine = piperEngineRef.current;
      if (!engine) return;
      await engine.clearBackendCache(expiredOnly);
      await refreshBackendMetrics();
    },
    [refreshBackendMetrics]
  );

  const handleSendToTts = useCallback(
    (clipText: string, voiceId?: string, speedVal?: number, autoPlay = false) => {
      setTtsPrefillRequest({
        nonce: Date.now(),
        text: clipText,
        voiceId,
        speed: speedVal,
        autoPlay,
      });
      setActiveSection('tts');
    },
    []
  );

  const handleLoadVoiceCatalog = useCallback(async (remote = false) => {
    const engine = piperEngineRef.current;
    if (!engine) return;
    setLoadingVoiceCatalog(true);
    setVoiceManagementNotice(null);
    try {
      const cat = await engine.fetchVoiceCatalog(remote);
      setDefaultPiperVoice(cat.defaultVoice);
      setPiperVoiceCatalog(cat.voices);
      if (cat.remoteError) {
        setVoiceManagementNotice(cat.remoteError);
      }
    } catch (err) {
      setVoiceManagementNotice(
        err instanceof Error ? err.message : 'Unable to load Piper voice catalog.'
      );
    } finally {
      setLoadingVoiceCatalog(false);
    }
  }, []);

  const handleInstallPiperVoice = useCallback(
    async (voiceId: string, forceRedownload = false) => {
      const engine = piperEngineRef.current;
      if (!engine || installingVoiceId) return;
      setInstallingVoiceId(voiceId);
      setVoiceManagementNotice(null);
      try {
        const report = await engine.installVoice(voiceId, forceRedownload);
        setVoiceValidationResult(report);
        await refreshPiperStatus();
        await handleLoadVoiceCatalog(false);
        handleSelectPiperVoice(voiceId);
        setVoiceManagementNotice(`Installed and validated local voice '${report.id}'.`);
      } catch (err) {
        setVoiceManagementNotice(
          err instanceof Error ? err.message : `Failed to install voice '${voiceId}'.`
        );
      } finally {
        setInstallingVoiceId(null);
      }
    },
    [handleLoadVoiceCatalog, handleSelectPiperVoice, installingVoiceId, refreshPiperStatus]
  );

  const handleValidatePiperVoice = useCallback(async (voiceId: string) => {
    const engine = piperEngineRef.current;
    if (!engine) return;
    setValidatingVoiceId(voiceId);
    setVoiceManagementNotice(null);
    try {
      const report = await engine.validateVoice(voiceId);
      setVoiceValidationResult(report);
    } catch (err) {
      setVoiceManagementNotice(
        err instanceof Error ? err.message : `Validation failed for '${voiceId}'.`
      );
    } finally {
      setValidatingVoiceId(null);
    }
  }, []);

  const handleSetDefaultPiperVoice = useCallback(
    async (voiceId: string) => {
      const engine = piperEngineRef.current;
      if (!engine) return;
      setVoiceManagementNotice(null);
      try {
        const res = await engine.setDefaultVoice(voiceId);
        setDefaultPiperVoice(res.defaultVoice);
        await refreshPiperStatus();
        await handleLoadVoiceCatalog(false);
        handleSelectPiperVoice(res.defaultVoice);
        setVoiceManagementNotice(`Default local voice set to '${res.defaultVoice}'.`);
      } catch (err) {
        setVoiceManagementNotice(
          err instanceof Error ? err.message : `Failed to set default voice '${voiceId}'.`
        );
      }
    },
    [handleLoadVoiceCatalog, handleSelectPiperVoice, refreshPiperStatus]
  );

  const handleRemovePiperVoice = useCallback(
    async (voiceId: string) => {
      const engine = piperEngineRef.current;
      if (!engine || removingVoiceId) return;
      setRemovingVoiceId(voiceId);
      setVoiceManagementNotice(null);
      try {
        if (prefsRef.current.selectedPiperVoice === voiceId) {
          stopPlayback();
        }
        const res = await engine.removeVoice(voiceId);
        await refreshPiperStatus();
        await handleLoadVoiceCatalog(false);
        setVoiceManagementNotice(
          `Removed unused local voice '${res.removed}' (freed ${(res.freedBytes / (1024 * 1024)).toFixed(1)} MB).`
        );
      } catch (err) {
        setVoiceManagementNotice(
          err instanceof Error ? err.message : `Failed to remove voice '${voiceId}'.`
        );
      } finally {
        setRemovingVoiceId(null);
      }
    },
    [handleLoadVoiceCatalog, refreshPiperStatus, removingVoiceId, stopPlayback]
  );

  const handlePreviewSpecificPiperVoice = useCallback(
    async (voiceId: string) => {
      const engine = piperEngineRef.current;
      if (!engine) return;
      stopPlayback();
      setSpeechError(null);
      setPreviewingVoice(true);
      try {
        await engine.previewVoice(voiceId, prefsRef.current.speed, prefsRef.current.volume);
      } catch (err) {
        setVoiceManagementNotice(
          err instanceof Error ? err.message : `Unable to preview '${voiceId}'.`
        );
      } finally {
        setPreviewingVoice(false);
      }
    },
    [stopPlayback]
  );

  const handleSelectAiVoice = useCallback(
    (voiceId: string) => {
      setPrefs((prev) => ({ ...prev, selectedAiVoice: voiceId }));
      prefsRef.current = { ...prefsRef.current, selectedAiVoice: voiceId };
      if (playbackStatusRef.current === 'playing' && prefsRef.current.ttsProvider === 'gemini') {
        speakFromQueueIndex(
          activeQueueIndexRef.current,
          undefined,
          lastSpokenCharOffsetRef.current || undefined
        );
      } else if (playbackStatusRef.current === 'paused' && prefsRef.current.ttsProvider === 'gemini') {
        markPausedSettingsDirty();
      }
    },
    [markPausedSettingsDirty, speakFromQueueIndex]
  );

  const handlePreviewVoice = useCallback(async () => {
    stopPlayback();
    setSpeechError(null);
    const activePrefs = prefsRef.current;
    const resolved = resolveActiveEngine(activePrefs);
    if (!resolved.ok) {
      setSpeechError(resolved.error);
      return;
    }
    setPreviewingVoice(true);
    try {
      const { providerId, engine, voiceId } = resolved;
      await engine.previewVoice(
        voiceId,
        activePrefs.speed,
        activePrefs.volume,
        providerId === 'gemini'
          ? {
            styleId: activePrefs.narrationStyle,
            stylePrompt: getNarrationStylePrompt(activePrefs.narrationStyle),
          }
          : providerId === 'browser'
            ? { pitch: activePrefs.pitch }
            : undefined
      );
    } catch (err) {
      setSpeechError(err instanceof Error ? err.message : 'Unable to preview voice.');
    } finally {
      setPreviewingVoice(false);
    }
  }, [resolveActiveEngine, stopPlayback]);

  // Read arbitrary user-selected text immediately
  const handleReadSelection = useCallback(
    (selectedText: string) => {
      const clean = selectedText.trim();
      if (!clean) return;
      stopPlayback();
      setReadingMode('selection');
      setSpeechError(null);
      playRunIdRef.current++;
      const runId = playRunIdRef.current;

      const activePrefs = prefsRef.current;
      const resolved = resolveActiveEngine(activePrefs);
      if (!resolved.ok) {
        setSpeechError(resolved.error);
        setPlaybackStatus('idle');
        return;
      }
      const { engine, voiceId, isAudioStream } = resolved;
      setPlaybackStatus(isAudioStream ? 'loading' : 'playing');

      void engine.speak(
        {
          text: clean,
          rate: activePrefs.speed,
          volume: activePrefs.volume,
          pitch: activePrefs.pitch,
          voiceId,
          styleId: activePrefs.narrationStyle,
          stylePrompt: getNarrationStylePrompt(activePrefs.narrationStyle),
        },
        {
          onStart: () => {
            if (runId === playRunIdRef.current) setPlaybackStatus('playing');
          },
          onEnd: () => {
            if (runId === playRunIdRef.current) setPlaybackStatus('idle');
          },
          onError: (msg) => {
            if (runId === playRunIdRef.current) {
              setSpeechError(msg);
              setPlaybackStatus('idle');
            }
          },
        }
      );
    },
    [resolveActiveEngine, stopPlayback]
  );

  // Direct reading triggers from document interactions
  const handleClickSentence = useCallback(
    (sentence: SentenceItem) => {
      const idx = findQueueIndexBySentence(readingQueueRef.current, sentence.id);
      if (idx >= 0) {
        setResumePrompt(null);
        speakFromQueueIndex(idx, 'document');
      } else if (sentence.text.trim()) {
        // Header/footer sentences skipped from auto-queue can still be read on explicit click
        handleReadSelection(sentence.text);
      }
    },
    [handleReadSelection, speakFromQueueIndex]
  );

  const handleReadParagraph = useCallback(
    (paragraph: ParagraphItem) => {
      const idx = findQueueIndexByParagraph(readingQueueRef.current, paragraph.id);
      if (idx >= 0) {
        setResumePrompt(null);
        speakFromQueueIndex(idx, 'document');
      } else if (paragraph.text.trim()) {
        handleReadSelection(paragraph.text);
      }
    },
    [handleReadSelection, speakFromQueueIndex]
  );

  const handleReadPage = useCallback(
    (pageNumber: number) => {
      const idx = findQueueIndexByPage(readingQueueRef.current, pageNumber);
      if (idx >= 0) {
        setResumePrompt(null);
        speakFromQueueIndex(idx, 'page');
      }
    },
    [speakFromQueueIndex]
  );

  const handleReadChapter = useCallback(
    (chapter: ChapterItem) => {
      const idx = chapter.paragraphId
        ? findQueueIndexByParagraph(readingQueueRef.current, chapter.paragraphId)
        : findQueueIndexByPage(readingQueueRef.current, chapter.pageNumber);
      setCurrentPage(chapter.pageNumber);
      setJumpToPageRequest({ page: chapter.pageNumber, nonce: Date.now() });
      if (idx >= 0) {
        setResumePrompt(null);
        speakFromQueueIndex(idx, 'chapter');
      }
    },
    [speakFromQueueIndex]
  );

  // Run OCR on a scanned / image-only PDF page
  const handleRunOcr = useCallback(
    async (pageNumber: number) => {
      if (!pdfDoc || !activeDocMeta) return;
      if (!isOnlineRef.current) {
        setOcrError(
          'Offline mode is active: cloud OCR requires an internet connection. Previously extracted text remains cached locally.'
        );
        return;
      }
      setOcrError(null);
      setOcrLoadingPages((prev) => ({ ...prev, [pageNumber]: true }));

      try {
        const rendered = await renderPageForOcr(pdfDoc, pageNumber);
        const res = await fetch('/api/ai/ocr', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            imageBase64: rendered.imageBase64,
            mimeType: rendered.mimeType,
          }),
          signal: AbortSignal.timeout(50_000),
        });
        const data = (await res.json().catch(() => ({}))) as {
          paragraphs?: string[];
          error?: string;
        };

        if (!res.ok) {
          throw new Error(data.error || `OCR failed with status ${res.status}.`);
        }

        const extractedParas = data.paragraphs ?? [];
        if (extractedParas.length === 0) {
          throw new Error(
            'OCR completed, but no readable text was detected in this scanned image.'
          );
        }

        const newPageModel = buildOcrPageModel(
          pageNumber,
          extractedParas,
          rendered.width,
          rendered.height
        );

        const nextPages = pageModelsRef.current.map((pm) =>
          pm.pageNumber === pageNumber ? newPageModel : pm
        );
        pageModelsRef.current = nextPages;
        setPageModels(nextPages);

        const nextOcrPages = {
          ...(activeDocMetaRef.current?.ocrPages ?? activeDocMeta.ocrPages ?? {}),
          [pageNumber]: extractedParas,
        };
        if (activeDocMetaRef.current && activeDocMetaRef.current.id === activeDocMeta.id) {
          activeDocMetaRef.current = {
            ...activeDocMetaRef.current,
            hasTextLayer: true,
            ocrPages: nextOcrPages,
          };
        }
        setActiveDocMeta((prev) =>
          prev && prev.id === activeDocMeta.id
            ? { ...prev, hasTextLayer: true, ocrPages: nextOcrPages }
            : prev
        );
        await updateDocumentMeta(activeDocMeta.id, {
          hasTextLayer: true,
          ocrPages: nextOcrPages,
        });
        void saveCachedExtractedText({
          docId: activeDocMeta.id,
          schemaVersion: EXTRACTION_CACHE_VERSION,
          pageCount: pdfDoc.numPages,
          hasAnyExtractableText: nextPages.some((p) => p.hasExtractableText),
          pages: nextPages,
          chapters: chapters.length > 0 ? chapters : detectChaptersFromPages(nextPages),
          updatedAt: Date.now(),
        });
      } catch (err) {
        setOcrError(err instanceof Error ? err.message : 'Unable to extract text with OCR.');
      } finally {
        setOcrLoadingPages((prev) => ({ ...prev, [pageNumber]: false }));
      }
    },
    [activeDocMeta, chapters, pdfDoc]
  );

  // Bookmarks CRUD
  const handleAddBookmark = useCallback(
    async (title: string) => {
      if (!activeDocMeta) return;
      const pageModel = pageModels.find((p) => p.pageNumber === currentPage);
      const excerpt = pageModel?.sentences[0]?.text.slice(0, 120) ?? '';
      const item: BookmarkItem = {
        id: `bm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        docId: activeDocMeta.id,
        page: currentPage,
        title,
        excerpt,
        createdAt: Date.now(),
      };
      await saveBookmark(item);
      setBookmarks(await listBookmarks(activeDocMeta.id));
    },
    [activeDocMeta, currentPage, pageModels]
  );

  const handleDeleteBookmark = useCallback(
    async (id: string) => {
      if (!activeDocMeta) return;
      await deleteBookmark(id);
      setBookmarks(await listBookmarks(activeDocMeta.id));
    },
    [activeDocMeta]
  );

  // Notes CRUD
  const handleAddNote = useCallback(
    async (content: string, quote?: string) => {
      if (!activeDocMeta) return;
      const item: ReadingNoteItem = {
        id: `note-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        docId: activeDocMeta.id,
        page: currentPage,
        sentenceId: activeSentenceId ?? undefined,
        quote,
        content,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      await saveNote(item);
      setNotes(await listNotes(activeDocMeta.id));
    },
    [activeDocMeta, activeSentenceId, currentPage]
  );

  const handleDeleteNote = useCallback(
    async (id: string) => {
      if (!activeDocMeta) return;
      await deleteNote(id);
      setNotes(await listNotes(activeDocMeta.id));
    },
    [activeDocMeta]
  );

  // Optional AI & Offline Local Assistant
  const handleAskAssistant = useCallback(
    async (question: string) => {
      if (!activeDocMeta) return;
      setAssistantError(null);
      const userMsg: AssistantMessage = {
        id: `u-${Date.now()}`,
        role: 'user',
        content: question,
        pageNumber: currentPage,
        createdAt: Date.now(),
      };
      setAssistantMessages((prev) => [...prev, userMsg]);
      setAssistantLoading(true);

      const currentModel = pageModels.find((p) => p.pageNumber === currentPage);
      const fullText = pageModels
        .map((p) => `[Page ${p.pageNumber}]\n${p.rawText}`)
        .join('\n\n')
        .slice(0, 24000);

      // Local offline excerpt responder whenever offline or cloud AI is unconfigured
      if (!isOnlineRef.current || !aiAvailable) {
        const localAnswer = buildOfflineLocalExcerptAnswer(
          question,
          currentModel?.rawText || fullText,
          currentPage
        );
        const reply: AssistantMessage = {
          id: `a-${Date.now()}`,
          role: 'assistant',
          content: localAnswer,
          pageNumber: currentPage,
          createdAt: Date.now(),
        };
        setAssistantMessages((prev) => [...prev, reply]);
        setAssistantLoading(false);
        return;
      }

      try {
        const contextText = currentModel?.rawText
          ? `--- Current Page (${currentPage}) ---\n${currentModel.rawText}\n\n--- Document Excerpt ---\n${fullText}`
          : fullText;

        const res = await fetch('/api/ai/assistant', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            question,
            documentTitle: activeDocMeta.title,
            pageNumber: currentPage,
            contextText,
          }),
          signal: AbortSignal.timeout(50_000),
        });
        const data = (await res.json().catch(() => ({}))) as {
          answer?: string;
          error?: string;
        };

        if (!res.ok || !data.answer) {
          throw new Error(data.error || 'Assistant request failed.');
        }

        const reply: AssistantMessage = {
          id: `a-${Date.now()}`,
          role: 'assistant',
          content: data.answer,
          pageNumber: currentPage,
          createdAt: Date.now(),
        };
        setAssistantMessages((prev) => [...prev, reply]);
      } catch {
        const localFallback = buildOfflineLocalExcerptAnswer(
          question,
          currentModel?.rawText || fullText,
          currentPage
        );
        setAssistantMessages((prev) => [
          ...prev,
          {
            id: `a-${Date.now()}`,
            role: 'assistant',
            content: localFallback,
            pageNumber: currentPage,
            createdAt: Date.now(),
          },
        ]);
      } finally {
        setAssistantLoading(false);
      }
    },
    [activeDocMeta, aiAvailable, currentPage, pageModels]
  );

  // Search navigation
  const jumpToSearchMatch = useCallback(
    (nextIndex: number) => {
      if (searchMatches.length === 0) return;
      const wrapped = (nextIndex + searchMatches.length) % searchMatches.length;
      setActiveSearchIndex(wrapped);
      const hit = searchMatches[wrapped];
      if (hit) {
        setCurrentPage(hit.pageNumber);
        setJumpToPageRequest({ page: hit.pageNumber, nonce: Date.now() });
      }
    },
    [searchMatches]
  );

  // Keyboard shortcuts (scoped to PDF Reader workspace)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (activeSectionRef.current !== 'reader') return;
      const target = e.target as HTMLElement | null;
      const isEditable =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setSearchOpen(true);
        return;
      }

      if (isEditable) return;

      if (e.code === 'Space') {
        e.preventDefault();
        handlePlayPause();
      } else if (e.key.toLowerCase() === 's' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        handleStopNarration();
      } else if (e.key === 'ArrowRight' && e.shiftKey) {
        e.preventDefault();
        handleNextParagraph();
      } else if (e.key === 'ArrowLeft' && e.shiftKey) {
        e.preventDefault();
        handlePrevParagraph();
      } else if ((e.key === 'ArrowRight' || e.key.toLowerCase() === 'l') && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        handleSkipSeconds(10);
      } else if ((e.key === 'ArrowLeft' || e.key.toLowerCase() === 'j') && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        handleSkipSeconds(-10);
      } else if (e.key === '.' && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        handleNextSentence();
      } else if (e.key === ',' && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        handlePrevSentence();
      } else if (e.key === ']' && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        handleSpeedChange(Math.min(2.0, Number((prefsRef.current.speed + 0.25).toFixed(2))));
      } else if (e.key === '[' && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        handleSpeedChange(Math.max(0.5, Number((prefsRef.current.speed - 0.25).toFixed(2))));
      } else if (e.key.toLowerCase() === 'm' && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        if (prefsRef.current.volume > 0) {
          lastNonZeroVolumeRef.current = prefsRef.current.volume;
          handleVolumeChange(0);
        } else {
          handleVolumeChange(lastNonZeroVolumeRef.current || 1);
        }
      } else if (e.key.toLowerCase() === 'r' && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        handleResumeFromCheckpoint();
      } else if (e.key.toLowerCase() === 't' && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        const order: Array<'off' | 'end_of_page' | number> = ['off', 5, 15, 30, 60, 'end_of_page'];
        const curIdx = order.indexOf(sleepTimerModeRef.current);
        handleSelectSleepTimer(order[(curIdx + 1) % order.length]);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    handleNextParagraph,
    handleNextSentence,
    handlePlayPause,
    handlePrevParagraph,
    handlePrevSentence,
    handleResumeFromCheckpoint,
    handleSelectSleepTimer,
    handleSkipSeconds,
    handleSpeedChange,
    handleStopNarration,
    handleVolumeChange,
  ]);

  const totalSeconds = useMemo(() => {
    const safeSpeed = Math.max(0.5, Math.min(2.0, prefs.speed || 1));
    const segments = audioSyncSessionRef.current?.getSegments();
    if (!segments || segments.length !== readingQueue.length) {
      return getTotalDurationSeconds(readingQueue, safeSpeed);
    }
    let sum = 0;
    for (let i = 0; i < readingQueue.length; i += 1) {
      const seg = segments[i];
      if (seg?.status === 'skipped') continue;
      const baseSec =
        seg && seg.actualDurationMs !== null
          ? seg.actualDurationMs / 1000
          : readingQueue[i].estimatedSecondsAt1x;
      sum += baseSec / safeSpeed;
    }
    return sum;
  }, [readingQueue, prefs.speed, syncManifestRevision]);

  const elapsedSeconds = useMemo(() => {
    const safeSpeed = Math.max(0.5, Math.min(2.0, prefs.speed || 1));
    const segments = audioSyncSessionRef.current?.getSegments();
    if (!segments || segments.length !== readingQueue.length || readingQueue.length === 0) {
      return getElapsedSeconds(readingQueue, activeQueueIndex, safeSpeed);
    }
    const clampedIdx = Math.max(0, Math.min(activeQueueIndex, readingQueue.length - 1));
    let elapsed = 0;
    for (let i = 0; i < clampedIdx; i += 1) {
      const seg = segments[i];
      if (seg?.status === 'skipped') continue;
      const baseSec =
        seg && seg.actualDurationMs !== null
          ? seg.actualDurationMs / 1000
          : readingQueue[i].estimatedSecondsAt1x;
      elapsed += baseSec / safeSpeed;
    }
    if (activeSegmentCurrentTimeMs > 0) {
      elapsed += (activeSegmentCurrentTimeMs / 1000) / safeSpeed;
    }
    return elapsed;
  }, [readingQueue, activeQueueIndex, prefs.speed, activeSegmentCurrentTimeMs, syncManifestRevision]);

  const sampleDocs = useMemo(() => libraryDocs.filter((d) => d.isSample), [libraryDocs]);

  const clientTelemetry = piperEngineRef.current!.getTelemetrySnapshot();
  const prefetchStats = piperEngineRef.current!.getPrefetchStats();
  const historyTotalAudioSec = useMemo(
    () => generationHistory.reduce((sum, entry) => sum + (entry.durationSec || 0), 0),
    [generationHistory]
  );
  const estimatedQueueRemainingSec = Math.max(0, totalSeconds - elapsedSeconds);

  return (
    <div className="flex h-screen flex-col md:flex-row overflow-hidden bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      {/* Drag-and-Drop Overlay */}
      {isDraggingFile && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs">
          <div className="rounded-xl border-2 border-dashed border-blue-400 bg-white px-10 py-8 text-center shadow-xl dark:bg-slate-900">
            <FileUp className="mx-auto mb-3 h-8 w-8 text-blue-600 dark:text-blue-400" />
            <div className="font-display text-lg font-bold text-slate-900 dark:text-white">
              Drop PDF to open in PDF Reader
            </div>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              Text will be extracted for synchronized audio narration and saved locally.
            </p>
          </div>
        </div>
      )}

      {/* Primary Dashboard Navigation */}
      <DashboardNav
        activeSection={activeSection}
        onSelectSection={(sec) => {
          setActiveSection(sec);
          if (sec === 'voices' && piperVoiceCatalog.length === 0) {
            void handleLoadVoiceCatalog(false);
          }
        }}
        theme={prefs.theme}
        onToggleTheme={() =>
          setPrefs((prev) => ({ ...prev, theme: prev.theme === 'dark' ? 'light' : 'dark' }))
        }
        piperAvailable={piperAvailable}
        isOnline={isOnline}
        retryingConnection={retryingProvider}
        onRetryConnection={() => void handleRetryProvider()}
        historyCount={generationHistory.length}
        cachedAudioCount={audioCacheStats.count}
        voicesCount={piperVoices.length}
        activeDocumentTitle={activeDocMeta?.title ?? null}
      />

      {/* Dedicated Section Canvas */}
      <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {activeSection === 'tts' && (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <TextToSpeechSection
              piperEngine={piperEngineRef.current!}
              piperAvailable={piperAvailable}
              piperVoices={piperVoices}
              piperCatalog={piperVoiceCatalog}
              selectedPiperVoice={prefs.selectedPiperVoice}
              voiceSelectionMode={prefs.voiceSelectionMode}
              speed={prefs.speed}
              volume={prefs.volume}
              spokenContent={prefs.spokenContent}
              prefillRequest={ttsPrefillRequest}
              onSelectPiperVoice={handleSelectPiperVoice}
              onChangeVoiceSelectionMode={(mode) =>
                setPrefs((prev) => ({ ...prev, voiceSelectionMode: mode }))
              }
              onSpeedChange={handleSpeedChange}
              onVolumeChange={handleVolumeChange}
              onRetryConnection={() => void handleRetryProvider()}
              onRecordHistory={handleRecordHistory}
              onOpenAudioLibrary={() => setActiveSection('audio')}
              onGoToVoices={() => {
                setActiveSection('voices');
                if (piperVoiceCatalog.length === 0) void handleLoadVoiceCatalog(false);
              }}
            />
          </div>
        )}

        {activeSection === 'voices' && (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <Suspense
              fallback={
                <div className="flex h-48 items-center justify-center text-sm text-[#475569] dark:text-[#94A3B8]">
                  Loading Voice Library…
                </div>
              }
            >
              <VoiceLibrarySection
                piperVoices={piperVoices}
                defaultPiperVoice={defaultPiperVoice}
                selectedPiperVoice={prefs.selectedPiperVoice}
                unavailableModels={unavailablePiperModels}
                catalog={piperVoiceCatalog}
                loadingCatalog={loadingVoiceCatalog}
                installingVoiceId={installingVoiceId}
                validatingVoiceId={validatingVoiceId}
                removingVoiceId={removingVoiceId}
                previewingVoice={previewingVoice}
                validationResult={voiceValidationResult}
                notice={voiceManagementNotice}
                errorMessage={speechError}
                onRefreshVoices={() => void refreshPiperStatus()}
                onLoadCatalog={(remote) => void handleLoadVoiceCatalog(remote)}
                onSelectVoice={handleSelectPiperVoice}
                onSetDefaultVoice={(voiceId) => void handleSetDefaultPiperVoice(voiceId)}
                onValidateVoice={(voiceId) => void handleValidatePiperVoice(voiceId)}
                onPreviewVoice={(voiceId) => void handlePreviewSpecificPiperVoice(voiceId)}
                onInstallVoice={(voiceId, force) => void handleInstallPiperVoice(voiceId, force)}
                onRemoveVoice={(voiceId) => void handleRemovePiperVoice(voiceId)}
                onOpenVoiceTraining={() => setVoiceTrainingOpen(true)}
                onDismissError={() => setSpeechError(null)}
              />
            </Suspense>
          </div>
        )}

        {activeSection === 'audio' && (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <Suspense
              fallback={
                <div className="flex h-48 items-center justify-center text-sm text-[#475569] dark:text-[#94A3B8]">
                  Loading Audio Library…
                </div>
              }
            >
              <AudioLibrarySection
                backendMetrics={backendMetrics}
                clearingCache={clearingAudioCache}
                onClearLocalCache={handleClearAudioCache}
                onClearServerCache={handleClearServerCache}
                onSendToTts={(clipText, voiceId) =>
                  handleSendToTts(clipText, voiceId, prefs.speed, false)
                }
                onGoToTts={() => setActiveSection('tts')}
                onCacheUpdated={() => {
                  void refreshAudioCacheStats();
                  void refreshBackendMetrics();
                }}
              />
            </Suspense>
          </div>
        )}

        {activeSection === 'history' && (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <Suspense
              fallback={
                <div className="flex h-48 items-center justify-center text-sm text-[#475569] dark:text-[#94A3B8]">
                  Loading Generation History…
                </div>
              }
            >
              <GenerationHistorySection
                entries={generationHistory}
                onReplayEntry={(entry) =>
                  handleSendToTts(entry.inputText, entry.voiceId, entry.speed, true)
                }
                onDeleteEntry={handleDeleteHistoryEntry}
                onClearHistory={handleClearHistory}
                onGoToTts={() => setActiveSection('tts')}
              />
            </Suspense>
          </div>
        )}

        {activeSection === 'performance' && (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <Suspense
              fallback={
                <div className="flex h-48 items-center justify-center text-sm text-[#475569] dark:text-[#94A3B8]">
                  Loading Performance Monitor…
                </div>
              }
            >
              <PerformanceSection
                piperAvailable={piperAvailable}
                selectedVoiceId={prefs.selectedPiperVoice}
                activeFrontendTasks={playbackStatus === 'loading' ? 1 : 0}
                appStartedAt={appStartedAtRef.current}
                estimatedQueueRemainingSec={estimatedQueueRemainingSec}
                historyTotalAudioSec={historyTotalAudioSec}
                backendMetrics={backendMetrics}
                clientTelemetry={clientTelemetry}
                prefetchStats={prefetchStats}
                localCacheBytes={audioCacheStats.totalBytes}
                localCacheCount={audioCacheStats.count}
                refreshing={refreshingMetrics}
                autoRefresh={performanceAutoRefresh}
                onToggleAutoRefresh={setPerformanceAutoRefresh}
                onRefresh={() => {
                  void refreshBackendMetrics();
                  void refreshAudioCacheStats();
                }}
                onResetCounters={() => {
                  piperEngineRef.current?.resetTelemetry();
                }}
                onCancelPrefetches={() => {
                  piperEngineRef.current?.cancelPrefetches();
                  setTelemetryTick((t) => t + 1);
                  void refreshBackendMetrics();
                }}
              />
            </Suspense>
          </div>
        )}

        {activeSection === 'settings' && (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <Suspense
              fallback={
                <div className="flex h-48 items-center justify-center text-sm text-[#475569] dark:text-[#94A3B8]">
                  Loading Settings…
                </div>
              }
            >
              <SettingsSection
                prefs={prefs}
                piperAvailable={piperAvailable}
                piperApiKey={piperApiKey}
                aiAvailable={aiAvailable}
                isOnline={isOnline}
                retryingConnection={retryingProvider}
                localCacheCount={audioCacheStats.count}
                localCacheBytes={audioCacheStats.totalBytes}
                historyCount={generationHistory.length}
                onUpdatePrefs={(patch) => {
                  const { speed: nextSpeed, volume: nextVolume, ...rest } = patch;
                  if (Object.keys(rest).length > 0) {
                    setPrefs((prev) => ({ ...prev, ...rest }));
                  }
                  if (typeof nextSpeed === 'number') {
                    handleSpeedChange(nextSpeed);
                  }
                  if (typeof nextVolume === 'number') {
                    handleVolumeChange(nextVolume);
                  }
                }}
                onUpdateSpokenContent={handleUpdateSpokenContent}
                onChangePiperApiKey={handleChangePiperApiKey}
                onProviderChange={handleProviderChange}
                onToggleExternalProviders={handleToggleExternalProviders}
                onRetryConnection={() => void handleRetryProvider()}
                onClearLocalCache={handleClearAudioCache}
                onClearServerCache={handleClearServerCache}
                onClearHistory={handleClearHistory}
              />
            </Suspense>
          </div>
        )}

        {activeSection === 'reader' && (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[#EAEFF5] dark:bg-[#080E1A]">
            {/* Top Reading Toolbar */}
            <TopBar
        documentTitle={activeDocMeta?.title ?? null}
        currentPage={currentPage}
        pageCount={pdfDoc?.numPages ?? 0}
        zoom={zoom}
        theme={prefs.theme}
        isOnline={isOnline}
        piperAvailable={piperAvailable}
        isFullscreen={isFullscreen}
        leftSidebarOpen={leftSidebarOpen}
        rightSidebarOpen={rightSidebarOpen}
        searchOpen={searchOpen}
        searchQuery={searchQuery}
        searchMatches={searchMatches}
        activeSearchIndex={activeSearchIndex}
        onToggleLeftSidebar={() =>
          setLeftSidebarOpen((v) => {
            const next = !v;
            if (next && window.innerWidth < 1280) setRightSidebarOpen(false);
            return next;
          })
        }
        onToggleRightSidebar={() =>
          setRightSidebarOpen((v) => {
            const next = !v;
            if (next && window.innerWidth < 1280) setLeftSidebarOpen(false);
            return next;
          })
        }
        onPageChange={handleJumpToPage}
        onZoomChange={setZoom}
        onFitWidth={() => setZoom(1.5)}
        onToggleSearch={() => {
          setSearchOpen((prev) => {
            if (prev) setSearchQuery('');
            return !prev;
          });
        }}
        onSearchQueryChange={setSearchQuery}
        onNextSearchMatch={() => jumpToSearchMatch(activeSearchIndex + 1)}
        onPrevSearchMatch={() => jumpToSearchMatch(activeSearchIndex - 1)}
        onToggleTheme={() =>
          setPrefs((prev) => ({ ...prev, theme: prev.theme === 'dark' ? 'light' : 'dark' }))
        }
        onToggleFullscreen={handleToggleFullscreen}
        onUploadFile={(file) => void handleUploadFile(file)}
      />

      {/* Error banner for invalid PDF upload */}
      {docLoadError && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 border-b border-red-200 bg-red-50 px-4 py-2 text-xs text-red-800 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-200"
        >
          <span>{docLoadError}</span>
          <button
            type="button"
            onClick={() => setDocLoadError(null)}
            className="font-medium underline"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* 3-Pane Workspace: Left Navigation | Center PDF Viewer | Right Notes/Bookmarks/AI */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <LeftSidebar
          open={leftSidebarOpen}
          onCloseMobile={() => {
            if (window.innerWidth < 1024) setLeftSidebarOpen(false);
          }}
          pdfDoc={pdfDoc}
          pageCount={pdfDoc?.numPages ?? 0}
          currentPage={currentPage}
          speakingPage={playbackStatus !== 'idle' ? (activeQueueItem?.pageNumber ?? null) : null}
          checkpointPage={checkpoint?.pageNumber ?? null}
          chapters={chapters}
          libraryDocs={libraryDocs}
          activeDocId={activeDocMeta?.id ?? null}
          positionsByDoc={positionsByDoc}
          onSelectPage={handleJumpToPage}
          onReadChapter={handleReadChapter}
          onOpenDocument={(id) => void openDocumentById(id)}
          onDeleteDocument={(id) => void handleDeleteDocument(id)}
          onUploadFile={(file) => void handleUploadFile(file)}
        />

        <PdfViewer
          pdfDoc={pdfDoc}
          activeDocMeta={activeDocMeta}
          pageModels={pageModels}
          zoom={zoom}
          currentPage={currentPage}
          jumpToPageRequest={jumpToPageRequest}
          jumpToSentenceRequest={jumpToSentenceRequest}
          activeSentenceId={activeSentenceId}
          activeSentencePage={activeSentenceId ? (activeQueueItem?.pageNumber ?? null) : null}
          wordHighlightStore={wordHighlightStoreRef.current!}
          wordHighlightActive={wordBoundarySeen}
          isPlaying={playbackStatus === 'playing'}
          isPaused={playbackStatus === 'paused'}
          isLoadingAudio={playbackStatus === 'loading'}
          checkpoint={checkpoint}
          searchMatches={searchMatches}
          activeSearchMatchId={activeSearchMatch?.id ?? null}
          resumePrompt={resumePrompt}
          ocrLoadingPages={ocrLoadingPages}
          ocrError={ocrError}
          extractionProgress={extractionProgress}
          sampleDocs={sampleDocs}
          onVisiblePageChange={setCurrentPage}
          onZoomChange={setZoom}
          onClickSentence={handleClickSentence}
          onReadParagraph={handleReadParagraph}
          onReadPage={handleReadPage}
          onReadSelection={handleReadSelection}
          onQuoteToNote={(quote, pageNum) => {
            setSelectedQuote(quote);
            setCurrentPage(pageNum);
            setRightSidebarOpen(true);
          }}
          onRunOcr={(pageNum) => void handleRunOcr(pageNum)}
          onResumeReading={() => {
            setResumePrompt(null);
            speakFromQueueIndex(activeQueueIndex);
          }}
          onDismissResume={() => setResumePrompt(null)}
          onJumpToCheckpoint={handleJumpToCheckpoint}
          onResumeFromCheckpoint={handleResumeFromCheckpoint}
          onClearCheckpoint={handleClearCheckpoint}
          onUploadFile={(file) => void handleUploadFile(file)}
          onOpenSampleDoc={(id) => void openDocumentById(id)}
        />

        <RightSidebar
          open={rightSidebarOpen}
          onCloseMobile={() => {
            if (window.innerWidth < 1280) setRightSidebarOpen(false);
          }}
          activeDocTitle={activeDocMeta?.title ?? null}
          currentPage={currentPage}
          currentSentenceText={activeQueueItem?.text ?? ''}
          selectedQuote={selectedQuote}
          onClearSelectedQuote={() => setSelectedQuote('')}
          bookmarks={bookmarks}
          notes={notes}
          aiAvailable={aiAvailable}
          isOnline={isOnline}
          localAiCapabilities={localAiCapabilities}
          assistantMessages={assistantMessages}
          assistantLoading={assistantLoading}
          assistantError={assistantError}
          decisions={preprocessingDecisions}
          spokenContent={prefs.spokenContent}
          openInspectorNonce={openInspectorNonce}
          onUpdateSpokenContent={handleUpdateSpokenContent}
          onAddBookmark={(title) => void handleAddBookmark(title)}
          onDeleteBookmark={(id) => void handleDeleteBookmark(id)}
          onJumpToPage={handleJumpToPage}
          onAddNote={(content, quote) => void handleAddNote(content, quote)}
          onDeleteNote={(id) => void handleDeleteNote(id)}
          onAskAssistant={(q) => void handleAskAssistant(q)}
        />
      </div>

      {/* Persistent Bottom Audiobook Player */}
      <AudioPlayerBar
        status={playbackStatus}
        hasReadableContent={readingQueue.length > 0}
        currentPage={currentPage}
        pageCount={pdfDoc?.numPages ?? 0}
        activeParagraphNumber={activeQueueItem ? activeQueueItem.paragraphIndex + 1 : 0}
        activeQueueIndex={activeQueueIndex}
        queueLength={readingQueue.length}
        elapsedSeconds={elapsedSeconds}
        totalSeconds={totalSeconds}
        speed={prefs.speed}
        volume={prefs.volume}
        pitch={prefs.pitch}
        narrationStyle={prefs.narrationStyle}
        readingMode={readingMode}
        ttsProvider={prefs.ttsProvider}
        allowExternalTtsProviders={prefs.allowExternalTtsProviders}
        piperAvailable={piperAvailable}
        piperVoices={piperVoices}
        selectedPiperVoice={prefs.selectedPiperVoice}
        aiAvailable={aiAvailable}
        isOnline={isOnline}
        retryingProvider={retryingProvider}
        browserVoices={browserVoices}
        selectedBrowserVoiceURI={prefs.selectedBrowserVoiceURI}
        aiVoices={aiVoices}
        selectedAiVoice={prefs.selectedAiVoice}
        languageFilter={prefs.languageFilter}
        genderFilter={prefs.genderFilter}
        previewingVoice={previewingVoice}
        speechError={speechError}
        wordHighlightActive={wordBoundarySeen}
        checkpoint={checkpoint}
        cachedAudioCount={audioCacheStats.count}
        cachedAudioBytes={audioCacheStats.totalBytes}
        clearingAudioCache={clearingAudioCache}
        onClearAudioCache={() => void handleClearAudioCache()}
        defaultPiperVoice={defaultPiperVoice}
        unavailablePiperModels={unavailablePiperModels}
        piperVoiceCatalog={piperVoiceCatalog}
        loadingVoiceCatalog={loadingVoiceCatalog}
        installingVoiceId={installingVoiceId}
        validatingVoiceId={validatingVoiceId}
        removingVoiceId={removingVoiceId}
        voiceValidationResult={voiceValidationResult}
        voiceManagementNotice={voiceManagementNotice}
        onLoadVoiceCatalog={(remote) => void handleLoadVoiceCatalog(remote)}
        onInstallPiperVoice={(voiceId, force) => void handleInstallPiperVoice(voiceId, force)}
        onRemovePiperVoice={(voiceId) => void handleRemovePiperVoice(voiceId)}
        onSetDefaultPiperVoice={(voiceId) => void handleSetDefaultPiperVoice(voiceId)}
        onValidatePiperVoice={(voiceId) => void handleValidatePiperVoice(voiceId)}
        onPreviewSpecificPiperVoice={(voiceId) => void handlePreviewSpecificPiperVoice(voiceId)}
        onOpenVoiceTrainingStudio={() => setVoiceTrainingOpen(true)}
        onPlayPause={handlePlayPause}
        onStop={handleStopNarration}
        onRestart={handleRestartNarration}
        onPrevParagraph={handlePrevParagraph}
        onNextParagraph={handleNextParagraph}
        onPrevSentence={handlePrevSentence}
        onNextSentence={handleNextSentence}
        onSkipBackward={() => handleSkipSeconds(-10)}
        onSkipForward={() => handleSkipSeconds(10)}
        onPrevPage={handleAudioPrevPage}
        onNextPage={handleAudioNextPage}
        onSeekIndex={handleSeekIndex}
        onSpeedChange={handleSpeedChange}
        onVolumeChange={handleVolumeChange}
        onPitchChange={handlePitchChange}
        onNarrationStyleChange={handleNarrationStyleChange}
        onReadingModeChange={setReadingMode}
        autoPageNavigation={prefs.autoPageNavigation}
        onToggleAutoPageNavigation={handleToggleAutoPageNavigation}
        sleepTimerMode={sleepTimerMode}
        sleepTimerRemainingSec={sleepTimerRemainingSec}
        onSelectSleepTimer={handleSelectSleepTimer}
        onResumeFromCheckpoint={handleResumeFromCheckpoint}
        onProviderChange={handleProviderChange}
        onToggleExternalProviders={handleToggleExternalProviders}
        onRetryProvider={() => void handleRetryProvider()}
        onSelectBrowserVoice={handleSelectBrowserVoice}
        onSelectPiperVoice={handleSelectPiperVoice}
        onRefreshPiperVoices={() => void refreshPiperStatus()}
        onSelectAiVoice={handleSelectAiVoice}
        onLanguageFilterChange={(lang) => setPrefs((prev) => ({ ...prev, languageFilter: lang }))}
        onGenderFilterChange={(gender: VoiceGender) =>
          setPrefs((prev) => ({ ...prev, genderFilter: gender }))
        }
        onPreviewVoice={() => void handlePreviewVoice()}
        onDismissError={() => setSpeechError(null)}
        onJumpToCheckpoint={handleJumpToCheckpoint}
        spokenContent={prefs.spokenContent}
        skippedDecisionCount={skippedDecisionCount}
        transformedDecisionCount={transformedDecisionCount}
        onUpdateSpokenContent={handleUpdateSpokenContent}
        onOpenDecisionInspector={() => {
          setRightSidebarOpen(true);
          setOpenInspectorNonce((n) => n + 1);
        }}
      />
          </div>
        )}
      </main>

      {voiceTrainingOpen && piperEngineRef.current && (
        <Suspense fallback={null}>
          <VoiceTrainingModal
            open={voiceTrainingOpen}
            piperEngine={piperEngineRef.current}
            installedVoices={piperVoices}
            onClose={() => setVoiceTrainingOpen(false)}
            onVoiceActivated={async () => {
              await refreshPiperStatus();
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
