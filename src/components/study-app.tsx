"use client";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useTransition,
  type ComponentProps,
  type CSSProperties,
} from "react";
import dynamic from "next/dynamic";
import {
  BookMarked,
  BookOpen,
  LayoutDashboard,
  Layers2,
  RotateCcw,
  Rss,
  Star,
  History,
  LogOut,
  Menu,
  Loader2,
  Search,
  Cloud,
  RefreshCw,
  Upload,
  WifiOff,
  Sun,
  Moon,
  X,
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Plug,
  Sparkles,
  Folder,
} from "lucide-react";
import { toast } from "sonner";
import { authClient } from "@/lib/auth-client";
import {
  api,
  applyAllDeckUpdates,
  applyDeckUpdate,
  dismissDeckUpdate,
} from "@/lib/client";
import { buildConceptFolderIndex } from "@/lib/concepts";
import { clampAiDockWidth } from "@/lib/ai-stream";
import { useDeviceProfile } from "@/lib/device-profile";
import {
  ROOT_FOLDER_LABEL,
  buildFolderIndex,
  folderQuestionScope,
  recordRecentQuestionId,
} from "@/lib/folders";
import type { QuestionView, DeckView, Workspace } from "@/lib/types";
import {
  positionInLoadedLibrary,
  type LibraryReadingPosition,
  type LibraryReadingScope,
  type ReadingOutlineItem,
} from "@/lib/library-pages";
import { cn, createUuid } from "@/lib/utils";
import { buildReviewQueue, isQuestionReviewable } from "@/lib/review-queue";
import {
  readReviewSession,
  saveReviewSession,
  type ReviewSession,
} from "@/lib/review-session";
import { normalizedNoteTitle } from "@/lib/markdown-source";
import { linkedQuestionIds } from "@/lib/workspace-search";
import {
  practiceDraftKey,
  readPracticeDraft,
  savePracticeDraft,
} from "@/lib/drafts";
import {
  hydrateServerTheme,
  initAppearance,
  setAppearancePalette,
  setAppearanceSession,
  toggleAppearancePalette,
  toggleAppearanceTheme,
  useAppearance,
  type Palette,
} from "@/lib/theme";
import {
  LIBRARY_INBOX_LABEL,
  buildSearchFromRoute,
  extractAuthorParam,
  extractSubscribeParam,
  parseRouteFromSearch,
  type AppView,
  type LibraryQuickView,
  type RouteState,
} from "@/lib/navigation";
import { Button } from "./ui/button";
import { ConfirmDialog } from "./ui/confirm-dialog";
import { AuthScreen } from "./auth-screen";
import { Dashboard } from "./dashboard";
const Library = dynamic(
  () => import("./library").then((m) => m.Library),
  {
    ssr: false,
    loading: () => (
      <div className="view-loading">
        <Loader2 className="spin" size={20} />
      </div>
    ),
  },
);
const Catalog = dynamic(
  () => import("./catalog").then((m) => m.Catalog),
  {
    ssr: false,
    loading: () => (
      <div className="view-loading">
        <Loader2 className="spin" size={20} />
      </div>
    ),
  },
);
const ReviewHub = dynamic(
  () => import("./review-hub").then((m) => m.ReviewHub),
  {
    ssr: false,
    loading: () => (
      <div className="view-loading">
        <Loader2 className="spin" size={20} />
      </div>
    ),
  },
);
import { useAiAnswerDraft } from "./use-ai-answer-draft";
import { useAppShortcuts } from "./use-app-shortcuts";
import { fetchLibraryOutline, fetchLibraryPosition, type LibraryPageCache } from "./use-library-pages";
import { usePageScroll } from "./use-page-scroll";
import { browserWorkspaceViewport, loadWorkspaceBootstrap, useWorkspaceSync, type WorkspaceBootstrap } from "./use-workspace-sync";
import { viewportQuery } from "@/lib/workspace-viewport";
import { UserMenu } from "./user-menu";
import type { AiIslandMode, AiTrigger } from "./ai-island";
const AiIsland = dynamic(
  () => import("./ai-island").then((m) => m.AiIsland),
  { ssr: false },
);
type QuestionReaderModule = {
  QuestionReader: typeof import("./question-reader").QuestionReader;
  ReviewComplete: typeof import("./question-reader").ReviewComplete;
};
let loadedQuestionReaderModule: QuestionReaderModule | null = null;
let questionReaderPromise: Promise<QuestionReaderModule> | null = null;

function preloadQuestionReader(): Promise<QuestionReaderModule> {
  if (loadedQuestionReaderModule) {
    return Promise.resolve(loadedQuestionReaderModule);
  }
  if (!questionReaderPromise) {
    questionReaderPromise = import("./question-reader")
      .then((mod) => {
        const loaded = {
          QuestionReader: mod.QuestionReader,
          ReviewComplete: mod.ReviewComplete,
        };
        loadedQuestionReaderModule = loaded;
        return loaded;
      })
      .catch((error) => {
        questionReaderPromise = null;
        throw error;
      });
  }
  return questionReaderPromise;
}

function QuestionReaderShell({
  question,
  onBack,
  backLabel = "返回资料",
  prevNext,
  detailError,
  onRetry,
}: {
  question: QuestionView;
  onBack: () => void;
  backLabel?: string;
  prevNext?: ComponentProps<
    typeof import("./question-reader").QuestionReader
  >["prevNext"];
  detailError: boolean;
  onRetry?: () => void;
}) {
  return (
    <div className="reader-layout notebook-reader">
      <div className="reader-body">
        <div className="reader-toolbar">
          <button type="button" className="back-link" onClick={onBack}>
            <ArrowLeft size={16} />
            {backLabel}
          </button>
          {prevNext && prevNext.total > 1 && (
            <div className="reader-outline-wrap">
              <div className="reader-step-nav" role="group" aria-label="切换上下题">
                <button
                  type="button"
                  className="icon-button"
                  disabled={!prevNext.hasPrev}
                  aria-label="上一题"
                  onClick={prevNext.onPrev}
                >
                  <ChevronLeft size={15} />
                </button>
                <span className="reader-step-count">
                  {prevNext.index + 1}/{prevNext.total}
                </span>
                <button
                  type="button"
                  className="icon-button"
                  disabled={!prevNext.hasNext}
                  aria-label="下一题"
                  onClick={prevNext.onNext}
                >
                  <ChevronRight size={15} />
                </button>
              </div>
            </div>
          )}
        </div>
        <div className="reader-workspace">
          <article className="question-article">
            <header className="question-card-heading">
              <div className="question-breadcrumb reader-breadcrumb">
                <span>{question.folderPath || question.deckTitle}</span>
              </div>
              <h1>{question.title}</h1>
              {question.tags.length > 0 && (
                <div className="question-card-foot">
                  <div className="question-tags">
                    {question.tags.map((tag) => (
                      <span key={tag} title={`#${tag}`}>
                        <span className="tag-hash" aria-hidden="true">
                          #
                        </span>
                        <span className="tag-text">{tag}</span>
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </header>
            <div className="reader-tab-panel">
              {detailError ? (
                <div className="reader-detail-state" role="alert">
                  <p>暂时无法读取正文内容</p>
                  {onRetry && (
                    <Button variant="outline" size="sm" onClick={onRetry}>
                      重试
                    </Button>
                  )}
                </div>
              ) : (
                <div
                  className="reader-detail-loading"
                  role="status"
                  aria-label="正在读取正文"
                >
                  <span className="reader-skeleton-line" />
                  <span className="reader-skeleton-line is-medium" />
                  <span className="reader-skeleton-line is-short" />
                </div>
              )}
            </div>
          </article>
        </div>
      </div>
    </div>
  );
}

function LoadedQuestionReader(
  props: ComponentProps<typeof import("./question-reader").QuestionReader>,
) {
  const [, setReady] = useState(() => loadedQuestionReaderModule !== null);
  const [chunkError, setChunkError] = useState(false);
  const mod = loadedQuestionReaderModule;
  useEffect(() => {
    if (mod || chunkError) return;
    let active = true;
    void preloadQuestionReader()
      .then(() => {
        if (active) setReady(true);
      })
      .catch(() => {
        if (active) setChunkError(true);
      });
    return () => {
      active = false;
    };
  }, [mod, chunkError]);

  if (mod) {
    const Reader = mod.QuestionReader;
    return <Reader {...props} />;
  }
  if (props.review) {
    return chunkError ? (
      <div className="empty-state" role="status">
        <h3>暂时无法打开阅读器</h3>
        <Button variant="outline" onClick={() => setChunkError(false)}>
          重试
        </Button>
      </div>
    ) : (
      <div className="view-loading">
        <Loader2 className="spin" size={20} />
      </div>
    );
  }
  return (
    <QuestionReaderShell
      question={props.question}
      onBack={props.onBack}
      backLabel={props.backLabel}
      prevNext={props.prevNext}
      detailError={Boolean(props.detailError || chunkError)}
      onRetry={() => {
        if (chunkError) setChunkError(false);
        props.onRetryDetail?.();
      }}
    />
  );
}

function LoadedReviewComplete(
  props: ComponentProps<typeof import("./question-reader").ReviewComplete>,
) {
  const [, setReady] = useState(() => loadedQuestionReaderModule !== null);
  const mod = loadedQuestionReaderModule;
  useEffect(() => {
    if (mod) return;
    let active = true;
    void preloadQuestionReader()
      .then(() => {
        if (active) setReady(true);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [mod]);

  if (!mod) {
    return (
      <div className="view-loading">
        <Loader2 className="spin" size={20} />
      </div>
    );
  }
  const Complete = mod.ReviewComplete;
  return <Complete {...props} />;
}
const HistoryView = dynamic(() =>
  import("./history").then((m) => m.HistoryView),
);
const ConceptsView = dynamic(
  () => import("./concepts-view").then((m) => m.ConceptsView),
  {
    loading: () => (
      <div className="view-loading">
        <Loader2 className="spin" size={20} />
      </div>
    ),
  },
);
const AiAnswerDialog = dynamic(() =>
  import("./ai-answer-dialog").then((m) => m.AiAnswerDialog),
);
const GlobalSearch = dynamic(() =>
  import("./global-search").then((module) => module.GlobalSearch),
);
const CreateFolderDialog = dynamic(() =>
  import("./folder-dialogs").then((m) => m.CreateFolderDialog),
);
const EditFolderDialog = dynamic(() =>
  import("./folder-dialogs").then((m) => m.EditFolderDialog),
);
const GroupIntoNewFolderDialog = dynamic(() =>
  import("./folder-dialogs").then((m) => m.GroupIntoNewFolderDialog),
);
const DissolveFolderDialog = dynamic(() =>
  import("./folder-dialogs").then((m) => m.DissolveFolderDialog),
);
const DeleteFolderTrashDialog = dynamic(() =>
  import("./folder-dialogs").then((m) => m.DeleteFolderTrashDialog),
);
const FolderMoveDialog = dynamic(() =>
  import("./folder-move-dialog").then((m) => m.FolderMoveDialog),
);
import type { MoveSelection } from "./folder-move-dialog";
const CreateQuestionDialog = dynamic(() =>
  import("./dialogs").then((m) => m.CreateQuestionDialog),
);
const ImportDialog = dynamic(() =>
  import("./import-dialog").then((m) => m.ImportDialog),
);
const PublishDialog = dynamic(() =>
  import("./dialogs").then((m) => m.PublishDialog),
);
const PublishBatchDialog = dynamic(() =>
  import("./publish-batch-dialog").then((m) => m.PublishBatchDialog),
);
const SettingsCard = dynamic(() =>
  import("./settings-card").then((m) => m.SettingsCard),
);
import type { SettingsTab } from "./settings-card";
const DeleteQuestionDialog = dynamic(() =>
  import("./delete-question-dialog").then((m) => m.DeleteQuestionDialog),
);

import type { ImportSeed } from "./import-dialog";

type View = AppView;
export type { Palette };

function clearCardPracticeDrafts(
  userId: string,
  questionId: string,
  revision: number,
  answer: string,
) {
  const key = practiceDraftKey(userId, questionId, revision);
  if (readPracticeDraft(key) === answer) savePracticeDraft(key, "");
  const paraPrefix = practiceDraftKey(userId, questionId, revision, "paragraph");
  try {
    const toRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(paraPrefix)) toRemove.push(k);
    }
    for (const k of toRemove) localStorage.removeItem(k);
  } catch {
    /* Ignore storage access failures. */
  }
}

function TopbarAppearanceCluster() {
  const { theme: activeTheme, palette } = useAppearance();
  return (
    <div className="topbar-cluster" role="group" aria-label="外观切换">
      <button
        type="button"
        className="palette-quick-btn"
        onClick={toggleAppearancePalette}
        aria-label={
          palette === "forest" ? "切换至熏衣紫主题色" : "切换至青瓷绿主题色"
        }
        title={
          palette === "forest"
            ? "当前：青瓷（点击切换熏衣紫）"
            : "当前：熏衣（点击切换青瓷绿）"
        }
      >
        <span className="palette-quick-dots" aria-hidden="true">
          <i
            style={{
              background: palette === "forest" ? "#1A6347" : "#5D4B99",
            }}
          />
          <i
            style={{
              background: palette === "forest" ? "#4EC496" : "#A796F0",
            }}
          />
        </span>
      </button>
      <button
        type="button"
        className="topbar-theme-btn"
        onClick={toggleAppearanceTheme}
        aria-label={activeTheme === "dark" ? "切换浅色模式" : "切换深色模式"}
        title={activeTheme === "dark" ? "切换浅色模式" : "切换深色模式"}
      >
        {activeTheme === "dark" ? <Sun size={15} /> : <Moon size={15} />}
      </button>
    </div>
  );
}

function SidebarMobileAppearance() {
  const { palette } = useAppearance();
  return (
    <div className="sidebar-mobile-appearance">
      <div className="sidebar-appearance-group" role="group" aria-label="色系切换">
        <button
          type="button"
          className={palette === "forest" ? "is-active" : ""}
          aria-pressed={palette === "forest"}
          onClick={() => setAppearancePalette("forest")}
        >
          <span className="appearance-swatch" style={{ background: "#1A6347" }} />
          青瓷
        </button>
        <button
          type="button"
          className={palette === "lavender" ? "is-active" : ""}
          aria-pressed={palette === "lavender"}
          onClick={() => setAppearancePalette("lavender")}
        >
          <span className="appearance-swatch" style={{ background: "#5D4B99" }} />
          熏衣
        </button>
      </div>
    </div>
  );
}

export function StudyApp() {
  const { data: session, isPending } = authClient.useSession();
  const initial = useRef<Promise<WorkspaceBootstrap | null> | null>(null);
  const resolvedSession = useRef(false);
  const [bootUser, setBootUser] = useState<string>();
  const preload = useCallback(() => (
    initial.current ??= loadWorkspaceBootstrap().catch(() => null)
  ), []);
  useEffect(() => {
    initAppearance();
    let active = true;
    void preload().then((result) => {
      if (active) setBootUser(result?.workspace.user.id);
    });
    return () => {
      active = false;
    };
  }, [preload]);
  if (!isPending) resolvedSession.current = true;
  const sessionId = session?.user.id ?? (isPending && !resolvedSession.current ? bootUser : undefined);
  if (isPending && !sessionId)
    return (
      <div className="app-loading">
        <span className="brand-mark">
          <BookOpen size={27} />
        </span>
        <p>让知识，慢慢留下来。</p>
        <Loader2 size={20} className="spin" />
      </div>
    );
  if (!sessionId) return <AuthScreen />;
  return (
    <WorkspaceApp
      key={sessionId}
      sessionId={sessionId}
      sessionUser={session?.user}
      preload={preload}
    />
  );
}

function WorkspaceApp({ sessionId, sessionUser, preload }: {
  sessionId: string;
  sessionUser?: Workspace["user"];
  preload: () => Promise<WorkspaceBootstrap | null>;
}) {
  const initialRoute = useRef<RouteState | null>(null);
  const initialShared = useRef<string | null>(null);
  const initialAuthor = useRef<string | null>(null);
  if (initialRoute.current === null) {
    if (typeof window !== "undefined") {
      const sub = extractSubscribeParam(window.location.search);
      const author = extractAuthorParam(window.location.search);
      initialShared.current = sub;
      initialAuthor.current = author;
      initialRoute.current = sub
        ? { view: "catalog", ...(author ? { authorId: author } : {}) }
        : parseRouteFromSearch(window.location.search, true);
    } else {
      initialRoute.current = { view: "today" };
    }
  }
  const {
    data,
    error,
    syncError,
    pending,
    refresh,
    mutate,
    toggleFavorite,
    loadQuestion,
    loadWorkspaceIndex,
    rememberLibraryQuestion,
    syncLibraryFavorites,
    syncCreatedQuestion,
    libraryRevision,
    onLibraryRevalidated,
  } = useWorkspaceSync(sessionId, preload);
  const device = useDeviceProfile();
  const [view, setView] = useState<View>(initialRoute.current.view);
  const [navigationTarget, setNavigationTarget] = useState<View>(
    initialRoute.current.view,
  );
  const [isNavigating, startTransition] = useTransition();
  const [deckId, setDeckId] = useState<string | null | undefined>(
    initialRoute.current.view === "library"
      ? (initialRoute.current.deckId ?? null)
      : initialRoute.current.originDeckId,
  );
  const [quickView, setQuickView] = useState<LibraryQuickView | null>(() =>
    initialRoute.current?.view === "library"
      ? (initialRoute.current.quickView ?? null)
      : (initialRoute.current?.originQuickView ?? null),
  );
  const [subGroupId, setSubGroupId] = useState<string | null>(() =>
    initialRoute.current?.view === "library"
      ? (initialRoute.current.groupId ?? null)
      : (initialRoute.current?.originGroupId ?? null),
  );
  const [conceptFolderId, setConceptFolderId] = useState<string | null>(() =>
    initialRoute.current?.view === "concepts"
      ? (initialRoute.current.conceptFolderId ?? null)
      : (initialRoute.current?.originConceptFolderId ?? null),
  );
  const [focusConceptId, setFocusConceptId] = useState<string | null>(() =>
    initialRoute.current?.view === "concepts"
      ? (initialRoute.current.conceptId ?? null)
      : null,
  );
  const [focusConceptNonce, setFocusConceptNonce] = useState(0);
  const [recentVersion, setRecentVersion] = useState(0);
  const [selectionResetToken, setSelectionResetToken] = useState(0);
  const [questionId, setQuestionId] = useState<string | null>(
    initialRoute.current.questionId ?? null,
  );
  const [openedCreatedQuestion, setOpenedCreatedQuestion] = useState(false);
  const [readingIds, setReadingIds] = useState<string[]>([]);
  const [libraryCache] = useState<LibraryPageCache>(() => new Map());
  const [readingScope, setReadingScope] = useState<LibraryReadingScope | null>(null);
  const [readingPosition, setReadingPosition] = useState<LibraryReadingPosition>();
  const loadedReadingPosition = useMemo(
    () => positionInLoadedLibrary(readingScope, questionId),
    [readingScope, questionId],
  );
  const [readingOutline, setReadingOutline] = useState<ReadingOutlineItem[]>();
  const [outlinePending, setOutlinePending] = useState(false);
  const outlineRequest = useRef<AbortController | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [drawerDragX, setDrawerDragX] = useState(0);
  const drawerTouch = useRef<{
    x: number;
    y: number;
    time: number;
    locked: "h" | "v" | null;
  } | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [importSeed, setImportSeed] = useState<ImportSeed>();
  const [importTargetFolderId, setImportTargetFolderId] = useState<
    string | null | undefined
  >(undefined);
  const importCommitted = useRef<(() => void) | null>(null);
  const [createFolderParentId, setCreateFolderParentId] = useState<
    string | null | undefined
  >(undefined);
  const [editFolderTarget, setEditFolderTarget] = useState<DeckView | null>(
    null,
  );
  const [dissolveFolderTarget, setDissolveFolderTarget] =
    useState<DeckView | null>(null);
  const [deleteFolderTrashTarget, setDeleteFolderTrashTarget] =
    useState<DeckView | null>(null);
  const [moveSelection, setMoveSelection] = useState<MoveSelection | null>(
    null,
  );
  const [groupIntoNewSelection, setGroupIntoNewSelection] = useState<{
    parentId: string | null;
    folderIds: string[];
    questionIds: string[];
    subscriptionDeckIds: string[];
  } | null>(null);
  const [createQuestionOpen, setCreateQuestionOpen] = useState(false);
  const [createQuestionFolderId, setCreateQuestionFolderId] = useState<
    string | null
  >(null);
  const [settingsState, setSettingsState] = useState<{
    open: boolean;
    tab: SettingsTab;
  }>({ open: false, tab: "study" });
  const [settingsMounted, setSettingsMounted] = useState(false);
  const openSettings = useCallback(
    (tab: SettingsTab = "study", options?: { toggle?: boolean }) => {
      setSettingsMounted(true);
      setSettingsState((prev) => {
        if (options?.toggle && prev.open && prev.tab === tab) {
          return { ...prev, open: false };
        }
        return { open: true, tab };
      });
    },
    [],
  );
  const toggleSettings = useCallback(() => {
    setSettingsMounted(true);
    setSettingsState((prev) => ({
      open: !prev.open,
      tab: prev.open ? prev.tab : "study",
    }));
  }, []);
  const [publishId, setPublishId] = useState<string | null>(null);
  const [batchPublishOpen, setBatchPublishOpen] = useState(false);
  const [sharedDeckId, setSharedDeckId] = useState<string | null>(
    initialShared.current,
  );
  const [catalogAuthorId, setCatalogAuthorId] = useState<string | null>(
    initialAuthor.current ??
      (initialRoute.current.view === "catalog"
        ? (initialRoute.current.authorId ?? null)
        : null),
  );
  const [questionToDelete, setQuestionToDelete] = useState<QuestionView | null>(null);
  const [globalSearchOpen, setGlobalSearchOpen] = useState<boolean | null>(null);
  const mobileSearchOpen =
    device.isMobileShell && view === "today" && globalSearchOpen === true;
  const [aiMode, setAiMode] = useState<AiIslandMode>("collapsed");
  const [aiDockWidth, setAiDockWidth] = useState<number | null>(null);
  const [aiDockResizing, setAiDockResizing] = useState(false);
  const [aiTrigger, setAiTrigger] = useState<AiTrigger | null>(null);
  const [hasOpenedAi, setHasOpenedAi] = useState(false);
  const triggerSeq = useRef(0);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiUnread, setAiUnread] = useState(false);
  const [confirmState, setConfirmState] = useState<{
    open: boolean;
    title: string;
    description: string;
    confirmLabel: string;
    variant?: "default" | "danger";
    action: () => void | Promise<void>;
  } | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const origin = useRef<RouteState>({
    view: initialRoute.current.originView ?? "library",
    ...(initialRoute.current.originDeckId !== undefined
      ? { deckId: initialRoute.current.originDeckId }
      : {}),
    ...(initialRoute.current.originQuickView
      ? { quickView: initialRoute.current.originQuickView }
      : {}),
    ...(initialRoute.current.originGroupId
      ? { groupId: initialRoute.current.originGroupId }
      : {}),
    ...(initialRoute.current.originConceptFolderId
      ? { conceptFolderId: initialRoute.current.originConceptFolderId }
      : {}),
    ...(initialRoute.current.originReviewSessionId
      ? { reviewSessionId: initialRoute.current.originReviewSessionId }
      : {}),
  });
  const [reviewSession, setReviewSession] = useState(() =>
    readReviewSession(sessionId),
  );
  const [reviewRouteId, setReviewRouteId] = useState(
    initialRoute.current.reviewSessionId,
  );
  const currentSession =
    reviewSession?.id === reviewRouteId ? reviewSession : null;
  const reviewSessionActive = Boolean(currentSession);
  const reviewOrigin = currentSession
    ? parseRouteFromSearch(currentSession.originSearch)
    : null;
  const canResumeReview =
    !!reviewSession && reviewSession.index < reviewSession.queue.length;
  const [activeReview, setActiveReview] = useState<{
    sessionId: string;
    index: number;
    question: QuestionView;
  }>();
  const [reviewBusy, setReviewBusy] = useState(false);
  const grading = useRef(false);
  const queueQuestion = currentSession?.queue[currentSession.index];
  const questionsById = useMemo(() => {
    const byId = new Map<string, QuestionView>();
    for (const question of data?.questions ?? []) {
      if (!byId.has(question.id)) byId.set(question.id, question);
    }
    return byId;
  }, [data?.questions]);
  const latestReview = queueQuestion
    ? questionsById.get(queueQuestion.id)
    : undefined;
  const heldReview =
    currentSession &&
    activeReview?.sessionId === currentSession.id &&
    activeReview.index === currentSession.index
      ? activeReview.question
      : undefined;
  const canStartReview =
    !data?.preview && latestReview &&
    latestReview.detailLoaded !== false &&
    isQuestionReviewable(latestReview) &&
    (currentSession?.mode === "cram" ||
      latestReview.studyVersion === queueQuestion?.studyVersion);
  const reviewSnapshot = heldReview ?? (canStartReview ? latestReview : undefined);
  const reviewRevealed =
    !!reviewSnapshot && currentSession?.revealedRevision === reviewSnapshot.revision;
  if (view === "review" && currentSession && !heldReview && reviewSnapshot) {
    setActiveReview({
      sessionId: currentSession.id,
      index: currentSession.index,
      question: reviewSnapshot,
    });
  }
  useEffect(() => {
    saveReviewSession(sessionId, reviewSession);
  }, [sessionId, reviewSession]);

  const currentQuestion = questionId ? questionsById.get(questionId) : undefined;
  const destination = browserWorkspaceViewport();
  const viewportKey = viewportQuery(destination).toString();
  const destinationQuestionReady = destination?.kind === "question" && questionsById.has(destination.questionId);
  const awaitingViewport = Boolean(
    data?.preview &&
      viewportQuery(data.preview).toString() !== viewportKey &&
      !(
        destination?.kind === "library" &&
        (data.preview.kind === "library" ||
          (data.preview.kind === "today" && Boolean(data.libraryCounts)))
      ) &&
      !destinationQuestionReady,
  );
  const pageKey =
    view === "question"
      ? `question:${questionId}`
      : view === "review"
        ? currentSession
          ? `review:${currentSession.id}:${currentSession.index}`
          : "review:hub"
        : view === "library"
          ? `library:${quickView ? `quick:${quickView}` : deckId ? `folder:${deckId}${subGroupId ? `:group:${subGroupId}` : ""}` : "root"}`
          : view === "concepts"
            ? `concepts:${conceptFolderId ?? "root"}`
            : view;
  const rememberScroll = usePageScroll(
    mobileSearchOpen ? "today:search" : pageKey,
    !!data && !awaitingViewport,
  );

  // Legacy URL compatibility: if ?group=<gid> points to a migrated owned subfolder, open it directly as folderId.
  useEffect(() => {
    if (!data || !subGroupId) return;
    const migratedOwned = data.decks.find(
      (d) => d.id === subGroupId && d.isOwner,
    );
    if (migratedOwned) {
      setDeckId(migratedOwned.id);
      setSubGroupId(null);
      if (typeof window !== "undefined") {
        const nextSearch = buildSearchFromRoute({
          view: "library",
          deckId: migratedOwned.id,
        });
        window.history.replaceState(
          null,
          "",
          `${window.location.pathname}${nextSearch}`,
        );
      }
    }
  }, [data, subGroupId]);
  useEffect(() => {
    if (!data) return;
    if (view === "question" || view === "review") {
      void preloadQuestionReader().catch(() => {});
      return;
    }
    const connection = (
      navigator as Navigator & {
        connection?: { saveData?: boolean; effectiveType?: string };
      }
    ).connection;
    if (
      connection?.saveData ||
      /(^|-)2g$/.test(connection?.effectiveType ?? "")
    )
      return;
    // 首页可用后再空闲预热阅读器，让手机第一次点题目时不必等待整块脚本。
    const warm = () => {
      void preloadQuestionReader().catch(() => {});
    };
    if (typeof window.requestIdleCallback === "function") {
      const id = window.requestIdleCallback(warm, { timeout: 500 });
      return () => window.cancelIdleCallback(id);
    }
    const id = window.setTimeout(warm, 150);
    return () => window.clearTimeout(id);
  }, [data?.user.id, view === "question" || view === "review"]);
  useEffect(() => {
    try {
      const saved = localStorage.getItem("shiyi.aiDockWidth");
      if (saved) {
        const parsed = Number.parseInt(saved, 10);
        if (Number.isFinite(parsed) && parsed > 0) {
          setAiDockWidth(clampAiDockWidth(parsed, window.innerWidth));
        }
      }
    } catch {
      /* Ignore storage restrictions. */
    }
  }, []);
  const handleAiDockWidthChange = useCallback((next: number | null) => {
    const clamped =
      next === null
        ? null
        : clampAiDockWidth(
            next,
            typeof window !== "undefined" ? window.innerWidth : 1440,
          );
    setAiDockWidth(clamped);
    try {
      if (clamped === null) {
        localStorage.removeItem("shiyi.aiDockWidth");
      } else {
        localStorage.setItem("shiyi.aiDockWidth", String(clamped));
      }
    } catch {
      /* Ignore storage restrictions. */
    }
  }, []);
  useEffect(() => {
    if (!sidebarOpen) {
      setDrawerDragX(0);
      drawerTouch.current = null;
    }
  }, [sidebarOpen]);
  const viewRef = useRef(view);
  viewRef.current = view;
  useEffect(() => {
    const controller = new AbortController();
    async function openLinkedNote(event: Event) {
      const target = (event as CustomEvent<unknown>).detail;
      if (typeof target !== "string" || !data) return;
      if (!normalizedNoteTitle(target)) return;
      let matches: string[];
      try {
        matches = data.compact
          ? (await api<{ ids: string[] }>("/api/workspace/search?" + new URLSearchParams({ mode: "link", q: target }),
            undefined, { userId: data.user.id, signal: controller.signal })).ids
          : linkedQuestionIds(data.questions, target);
      } catch {
        if (!controller.signal.aborted) toast.error("暂时无法读取关联条目。");
        return;
      }
      if (controller.signal.aborted) return;
      if (matches.length !== 1) {
        toast.info(
          matches.length
            ? "找到多个同名条目，请在资料中搜索。"
            : "当前账号还没有这个关联条目。",
        );
        return;
      }
      openQuestionRef.current({ id: matches[0] }, []);
    }
    window.addEventListener("shiyi:open-note", openLinkedNote);
    return () => {
      controller.abort();
      window.removeEventListener("shiyi:open-note", openLinkedNote);
    };
  }, [data?.questions]);
  useEffect(() => {
    if (!sessionId) return;
    const shared = extractSubscribeParam(window.location.search);
    const author = extractAuthorParam(window.location.search);
    if (shared) {
      setSharedDeckId(shared);
      setCatalogAuthorId(author);
      setView("catalog");
      setNavigationTarget("catalog");
      return;
    }
    const hydrated = parseRouteFromSearch(window.location.search, true);
    if (hydrated.view === "catalog") {
      setCatalogAuthorId(hydrated.authorId ?? null);
    }
    const canonical = buildSearchFromRoute(hydrated);
    if (window.location.search !== canonical) {
      window.history.replaceState(
        null,
        "",
        `${window.location.pathname}${canonical}`,
      );
    }
  }, [sessionId]);
  const restoreRoute = useCallback((next: RouteState) => {
    setOpenedCreatedQuestion(false);
    setReviewRouteId(next.reviewSessionId);
    setCatalogAuthorId(next.view === "catalog" ? (next.authorId ?? null) : null);
    if (next.view === "library") {
      setDeckId(next.deckId ?? null);
      setQuickView(next.quickView ?? null);
      setSubGroupId(next.groupId ?? null);
    } else if (next.view === "concepts") {
      setConceptFolderId(next.conceptFolderId ?? null);
      setFocusConceptId(next.conceptId ?? null);
      if (next.conceptId) setFocusConceptNonce((n) => n + 1);
    } else if (next.view === "question") {
      origin.current = {
        view: next.originView ?? "library",
        deckId: next.originDeckId,
        quickView: next.originQuickView,
        groupId: next.originGroupId,
        conceptFolderId: next.originConceptFolderId,
        reviewSessionId: next.originReviewSessionId,
      };
      setDeckId(next.originDeckId);
      setQuickView(next.originQuickView ?? null);
      setSubGroupId(next.originGroupId ?? null);
      setConceptFolderId(next.originConceptFolderId ?? null);
      setQuestionId(next.questionId ?? null);
    }
  }, []);
  useEffect(() => {
    function onPopState() {
      setSidebarOpen(false);
      setGlobalSearchOpen((open) => (open === null ? null : false));
      const shared = extractSubscribeParam(window.location.search);
      const author = extractAuthorParam(window.location.search);
      if (shared) {
        setSharedDeckId(shared);
        setCatalogAuthorId(author);
        setNavigationTarget("catalog");
        startTransition(() => {
          setReviewRouteId(undefined);
          setView("catalog");
        });
        return;
      }
      setSharedDeckId(null);
      const next = parseRouteFromSearch(window.location.search);
      setNavigationTarget(next.view);
      startTransition(() => {
        restoreRoute(next);
        setView(next.view);
      });
    }
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [restoreRoute]);
  useEffect(() => {
    setAppearanceSession(sessionId);
    return () => {
      setAppearanceSession(null);
    };
  }, [sessionId]);
  useEffect(() => {
    if (!data) return;
    hydrateServerTheme(sessionId, data.settings.theme);
  }, [sessionId, data?.settings.theme]);
  const preferredAiOpenMode = useRef<"docked" | "floating">("docked");
  const handleAiModeChange = useCallback((next: AiIslandMode) => {
    if (next !== "collapsed") preferredAiOpenMode.current = next;
    setAiMode(next);
  }, []);
  useAppShortcuts({
    view,
    reviewRevealed,
    isEditing: false,
    aiMode,
    onToggleAi: () =>
      setAiMode((current) =>
        current === "collapsed" ? preferredAiOpenMode.current : "collapsed",
      ),
    onCloseAi: () => setAiMode("collapsed"),
    onCloseSidebar: () => setSidebarOpen(false),
    onToggleSettings: toggleSettings,
    onQuickSearch: focusCurrentSearch,
  });
  const toggleAi = useCallback((open?: boolean) => {
    setAiMode((current) => {
      if (open === false) return "collapsed";
      if (open === true)
        return current === "collapsed" ? preferredAiOpenMode.current : current;
      return current === "collapsed"
        ? preferredAiOpenMode.current
        : "collapsed";
    });
  }, []);
  const askAi = useCallback(
    (request: Omit<AiTrigger, "nonce">) => {
      setAiTrigger({ ...request, nonce: ++triggerSeq.current });
      setAiMode((current) =>
        current === "collapsed" ? preferredAiOpenMode.current : current,
      );
    },
    [],
  );
  const aiHiddenInReview =
    view === "review" && reviewSessionActive && !reviewRevealed;
  useEffect(() => {
    if (aiHiddenInReview && aiMode !== "collapsed") {
      setAiMode("collapsed");
    }
  }, [aiHiddenInReview, aiMode]);
  useEffect(() => {
    if (aiMode !== "collapsed" && !aiHiddenInReview) {
      setAiUnread(false);
    }
  }, [aiMode, aiHiddenInReview]);
  useEffect(() => {
    if (aiMode !== "collapsed" || aiTrigger !== null) {
      setHasOpenedAi(true);
    }
  }, [aiMode, aiTrigger]);
  const viewedQuestionId =
    view === "question" &&
    questionId &&
    data?.questions.some((q) => q.id === questionId)
      ? questionId
      : null;
  useEffect(() => {
    if (!viewedQuestionId) return;
    recordRecentQuestionId(sessionId, viewedQuestionId);
    setRecentVersion((n) => n + 1);
  }, [sessionId, viewedQuestionId]);
  const answerDraft = useAiAnswerDraft(data, mutate, () =>
    openSettings("ai"),
  );
  function openImport(targetFolderId?: string | null) {
    setImportSeed(undefined);
    setImportTargetFolderId(targetFolderId);
    importCommitted.current = null;
    setImportOpen(true);
  }
  function pushRouteUrl(route: RouteState, replace = false) {
    if (typeof window === "undefined") return;
    const nextSearch = buildSearchFromRoute(route);
    if (nextSearch === window.location.search) return;
    const url = `${window.location.pathname}${nextSearch}`;
    if (replace) window.history.replaceState(null, "", url);
    else window.history.pushState(null, "", url);
  }
  function navigate(next: View) {
    changePage(
      next,
      () => {
        if (
          next === "library" ||
          next === "favorites" ||
          next === "inbox" ||
          next === "archived" ||
          next === "today" ||
          next === "history"
        ) {
          setDeckId(null);
          setQuickView(null);
          setSubGroupId(null);
        }
        if (next === "concepts") {
          setConceptFolderId(null);
          setFocusConceptId(null);
        }
        if (next === "catalog") {
          setSharedDeckId(null);
          setCatalogAuthorId(null);
        }
        if (next !== "question") {
          setReadingIds([]);
        }
      },
      { route: { view: next } },
    );
    setSidebarOpen(false);
  }
  function openConceptFolder(fid: string | null) {
    const normalized = fid ?? null;
    changePage(
      "concepts",
      () => {
        setConceptFolderId(normalized);
        setFocusConceptId(null);
      },
      {
        route: {
          view: "concepts",
          ...(normalized ? { conceptFolderId: normalized } : {}),
        },
      },
    );
    setSidebarOpen(false);
  }
  function openConcept(conceptId: string) {
    const targetFolderId =
      data?.concepts?.find((c) => c.id === conceptId)?.folderId ?? null;
    setFocusConceptId(conceptId);
    setFocusConceptNonce((n) => n + 1);
    changePage(
      "concepts",
      () => {
        setConceptFolderId(targetFolderId);
      },
      {
        route: {
          view: "concepts",
          ...(targetFolderId ? { conceptFolderId: targetFolderId } : {}),
          conceptId,
        },
      },
    );
    setSidebarOpen(false);
  }
  function changePage(
    next: View,
    prepare?: () => void,
    options?: { replace?: boolean; skipHistory?: boolean; route?: RouteState },
  ) {
    rememberScroll();
    if (!options?.skipHistory) {
      pushRouteUrl(options?.route ?? { view: next }, options?.replace);
    }
    setNavigationTarget(next);
    // 导航反馈先提交，长文的 Markdown 渲染可被下一次触控打断。
    startTransition(() => {
      if (globalSearchOpen) setGlobalSearchOpen(false);
      setReviewRouteId(options?.route?.reviewSessionId);
      prepare?.();
      setView(next);
    });
  }
  function openDeck(id?: string | null, nextSubGroupId?: string | null) {
    const normalized = id ?? null;
    const normalizedSub = normalized && nextSubGroupId ? nextSubGroupId : null;
    changePage(
      "library",
      () => {
        setDeckId(normalized);
        setQuickView(null);
        setSubGroupId(normalizedSub);
      },
      {
        route: {
          view: "library",
          ...(normalized ? { deckId: normalized } : {}),
          ...(normalizedSub ? { groupId: normalizedSub } : {}),
        },
      },
    );
    setSidebarOpen(false);
  }
  function openSubGroup(nextSubGroupId: string | null) {
    const normalizedDeck = deckId ?? null;
    const normalizedSub = normalizedDeck && nextSubGroupId ? nextSubGroupId : null;
    changePage(
      "library",
      () => {
        setSubGroupId(normalizedSub);
      },
      {
        route: {
          view: "library",
          ...(normalizedDeck ? { deckId: normalizedDeck } : {}),
          ...(normalizedSub ? { groupId: normalizedSub } : {}),
        },
      },
    );
  }
  function selectLibraryQuickView(nextQuick: LibraryQuickView | null) {
    changePage(
      "library",
      () => {
        setQuickView(nextQuick);
        setDeckId(null);
        setSubGroupId(null);
      },
      {
        route: {
          view: "library",
          ...(nextQuick ? { quickView: nextQuick } : {}),
        },
      },
    );
    setSidebarOpen(false);
  }
  function openQuestionMove(question: QuestionView) {
    setMoveSelection({
      questionIds: [question.id],
      label: question.title,
      initialTargetId: question.deckId,
    });
  }

  function openQuestion(
    question: Pick<QuestionView, "id">,
    orderedIds?: string[],
    historyMode: "push" | "replace" = "push",
    options?: { scope?: LibraryReadingScope; newlyCreated?: boolean },
  ) {
    void preloadQuestionReader().catch(() => {});
    void loadQuestion(question.id);
    if (historyMode === "push") setReadingScope(options?.scope ?? null);
    if (view !== "question") {
      origin.current = {
        view,
        deckId,
        quickView: quickView ?? undefined,
        groupId: subGroupId ?? undefined,
        conceptFolderId,
        reviewSessionId: currentSession?.id,
      };
    }
    if (orderedIds !== undefined) {
      setReadingIds(orderedIds);
    } else if (view !== "question") {
      setReadingIds([]);
    }
    changePage(
      "question",
      () => {
        setQuestionId(question.id);
        setOpenedCreatedQuestion(Boolean(options?.newlyCreated));
      },
      {
        replace: historyMode === "replace",
        route: {
          view: "question",
          questionId: question.id,
          originView: origin.current.view,
          originDeckId: origin.current.deckId,
          originGroupId: origin.current.groupId,
          originReviewSessionId: origin.current.reviewSessionId,
          ...(origin.current.quickView
            ? { originQuickView: origin.current.quickView }
            : {}),
          ...(origin.current.view === "concepts" &&
          origin.current.conceptFolderId
            ? { originConceptFolderId: origin.current.conceptFolderId }
            : {}),
        },
      },
    );
  }

  function openLibraryQuestion(question: QuestionView, orderedIds?: string[], scope?: LibraryReadingScope) {
    if (scope) rememberLibraryQuestion(question);
    openQuestion(question, orderedIds, "push", { scope });
  }

  function jumpToReadingQuestion(question: ReadingOutlineItem) {
    if (!readingScope) {
      openQuestion(question, undefined, "replace");
      return;
    }
    const position = loadedReadingPosition ?? readingPosition;
    const neighbor = [position?.previous, position?.next].find((item) => item?.id === question.id);
    if (neighbor) {
      rememberLibraryQuestion(neighbor);
      openQuestion(neighbor, undefined, "replace");
      return;
    }
    const currentUrl = window.location.search;
    void fetchLibraryPosition(sessionId, readingScope, question.id).then((position) => {
      if (window.location.search !== currentUrl) return;
      rememberLibraryQuestion(position.question);
      openQuestion(position.question, undefined, "replace");
    }).catch(() => {
      if (window.location.search === currentUrl) toast.error("无法打开题目，请重试。");
    });
  }

  function loadReadingOutline() {
    if (!readingScope || readingOutline || outlineRequest.current) return;
    const controller = new AbortController();
    outlineRequest.current = controller;
    setOutlinePending(true);
    void fetchLibraryOutline(sessionId, readingScope, controller.signal)
      .then((result) => { if (!controller.signal.aborted) setReadingOutline(result.rows); })
      .catch(() => { if (!controller.signal.aborted) toast.error("阅读目录暂时无法读取，请重试。"); })
      .finally(() => {
        if (outlineRequest.current !== controller) return;
        outlineRequest.current = null;
        setOutlinePending(false);
      });
  }
  function returnToQuestionOrigin() {
    const route = origin.current;
    changePage(route.view, () => restoreRoute(route), { route });
  }
  const openQuestionRef = useRef(openQuestion);
  openQuestionRef.current = openQuestion;
  const openConceptFolderRef = useRef(openConceptFolder);
  openConceptFolderRef.current = openConceptFolder;
  const handleSelectConceptFolder = useCallback((fid: string | null) => {
    openConceptFolderRef.current(fid);
  }, []);
  const handleClearFocusConcept = useCallback(() => {
    setFocusConceptId(null);
    if (
      typeof window !== "undefined" &&
      viewRef.current === "concepts"
    ) {
      const params = new URLSearchParams(window.location.search);
      if (params.has("concept")) {
        params.delete("concept");
        const nextSearch = params.toString()
          ? `?${params.toString()}`
          : "";
        window.history.replaceState(
          null,
          "",
          `${window.location.pathname}${nextSearch}`,
        );
      }
    }
  }, []);
  const handleOpenConceptQuestion = useCallback((q: QuestionView) => {
    openQuestionRef.current(q, []);
  }, []);
  function beginReview(
    questions: QuestionView[],
    mode: ReviewSession["mode"],
    label = "",
  ) {
    void preloadQuestionReader().catch(() => {});
    if (questions[0]) {
      void loadQuestion(questions[0].id);
    }
    const nextSession: ReviewSession = {
      id: createUuid(),
      originSearch: currentSession?.originSearch ?? window.location.search,
      mode,
      label,
      queue: questions.map(({ id, studyVersion }) => ({ id, studyVersion })),
      index: 0,
      results: [],
      eventId: createUuid(),
      revealedRevision: null,
    };
    changePage(
      "review",
      () => {
        setReviewSession(nextSession);
        setActiveReview(undefined);
      },
      {
        replace: !!currentSession,
        route: { view: "review", reviewSessionId: nextSession.id },
      },
    );
    setSidebarOpen(false);
  }

  async function startReview(
    targetDeck?: string,
    single?: QuestionView,
    targetGroup?: string | null,
  ) {
    if (!data) return;
    if (single) {
      beginReview([single], "fsrs");
      return;
    }
    const workspace = data.preview ? await loadWorkspaceIndex() : data;
    if (!workspace) return;
    const scope = targetDeck
      ? folderQuestionScope(buildFolderIndex(workspace.decks), targetDeck, targetGroup)
      : {};
    const { queue } = buildReviewQueue(workspace.questions, {
      dailyNewLimit: workspace.settings.dailyNewLimit,
      newLearnedToday: workspace.stats.newLearnedToday,
      ...scope,
    });
    beginReview(queue, "fsrs");
  }

  function startCram(items: QuestionView[], label: string) {
    beginReview(items.filter(isQuestionReviewable), "cram", label);
  }

  function resumeReview() {
    if (!reviewSession || !canResumeReview) return;
    const route: RouteState = { view: "review", reviewSessionId: reviewSession.id };
    changePage("review", undefined, { route });
    setSidebarOpen(false);
  }

  function finishReview(route: RouteState = reviewOrigin ?? { view: "today" }) {
    changePage(
      route.view,
      () => {
        setReviewSession(null);
        setActiveReview(undefined);
        restoreRoute(route);
      },
      { replace: true, route },
    );
  }

  function updateReviewSession(
    session: ReviewSession,
    update: (current: ReviewSession) => ReviewSession,
  ) {
    setReviewSession((current) =>
      current?.eventId === session.eventId ? update(current) : current,
    );
  }

  function advanceReview(session: ReviewSession, index: number, rating?: number) {
    const eventId = createUuid();
    const questionId = session.queue[session.index].id;
    updateReviewSession(session, (current) => ({
      ...current,
      index,
      eventId,
      revealedRevision: null,
      results: rating === undefined
        ? current.results
        : [...current.results, { questionId, rating }],
    }));
  }

  function confirmReviewRevision(nextAction: "提交评分" | "使用 AI 点评") {
    if (!currentSession) return;
    setConfirmState({
      open: true,
      title: "题目已有更新",
      description: `本次作答已保留。请切换到新版并重新对照参考答案，再${nextAction}。`,
      confirmLabel: "切换到新版",
      action: () => {
        if (viewRef.current !== "review") return;
        const eventId = createUuid();
        setActiveReview(undefined);
        updateReviewSession(currentSession, (state) => ({
          ...state,
          revealedRevision: null,
          eventId,
        }));
      },
    });
  }

  function askAiDuringReview(request: Omit<AiTrigger, "nonce">) {
    if (
      request.attempt &&
      latestReview &&
      request.attempt.questionRevision !== latestReview.revision
    ) {
      confirmReviewRevision("使用 AI 点评");
      return;
    }
    askAi(request);
  }

  async function grade(rating: number, answer = "") {
    if (!currentSession || !reviewSnapshot || grading.current || isNavigating) return;
    const session = currentSession;
    const q = reviewSnapshot;
    if (session.mode === "cram") {
      clearCardPracticeDrafts(sessionId, q.id, q.revision, answer);
      advanceReview(session, session.index + 1, rating);
      rememberScroll();
      return;
    }
    if (
      !latestReview ||
      latestReview.studyVersion !== q.studyVersion ||
      !isQuestionReviewable(latestReview)
    ) {
      toast.info("这道题的复习进度已在其他页面更新，或题目已不可复习。本次已跳过。");
      advanceReview(session, session.index + 1);
      return;
    }
    if (latestReview.revision !== q.revision) {
      confirmReviewRevision("提交评分");
      return;
    }
    grading.current = true;
    setReviewBusy(true);
    try {
      const result = await mutate("/api/reviews", {
        questionId: q.id,
        eventId: session.eventId,
        expectedVersion: q.studyVersion,
        questionRevision: q.revision,
        rating,
        answer,
      });
      if (result) {
        clearCardPracticeDrafts(sessionId, q.id, q.revision, answer);
        advanceReview(session, session.index + 1, rating);
        rememberScroll();
      }
    } finally {
      grading.current = false;
      setReviewBusy(false);
    }
  }
  useEffect(() => {
    if (awaitingViewport) void refresh(true);
  }, [awaitingViewport, viewportKey, refresh]);
  useEffect(() => {
    if (
      view !== "question" ||
      !currentQuestion ||
      !data?.preview ||
      readingScope ||
      openedCreatedQuestion
    ) return;
    // A direct link paints the selected question before expanding its reading navigation.
    const timer = window.setTimeout(() => void loadWorkspaceIndex(), 0);
    return () => window.clearTimeout(timer);
  }, [
    view,
    currentQuestion?.id,
    data?.preview?.kind,
    loadWorkspaceIndex,
    readingScope,
    openedCreatedQuestion,
  ]);
  useEffect(() => {
    if (view !== "question") setReadingScope(null);
  }, [view]);
  useEffect(() => {
    setReadingOutline(undefined);
    setOutlinePending(false);
    return () => {
      outlineRequest.current?.abort();
      outlineRequest.current = null;
    };
  }, [readingScope]);
  useEffect(() => {
    if (view !== "question" || !readingScope || !questionId || loadedReadingPosition) return;
    const controller = new AbortController();
    void fetchLibraryPosition(sessionId, readingScope, questionId, controller.signal)
      .then((position) => { if (!controller.signal.aborted) setReadingPosition(position); })
      .catch(() => { if (!controller.signal.aborted) setReadingPosition(undefined); });
    return () => controller.abort();
  }, [view, readingScope, questionId, sessionId, loadedReadingPosition]);
  const [failedDetail, setFailedDetail] = useState<string>();
  const [detailRetry, setDetailRetry] = useState(0);
  const handledDetailRetryRef = useRef(0);
  const requiredDetail = view === "question" ? currentQuestion : view === "review" ? latestReview : undefined;
  const requestedDetail = requiredDetail?.detailLoaded === false || requiredDetail?.detailStale ? requiredDetail.id : undefined;
  useEffect(() => {
    const forceRetry = detailRetry !== handledDetailRetryRef.current;
    handledDetailRetryRef.current = detailRetry;
    if (!requestedDetail) return;
    let active = true;
    setFailedDetail(undefined);
    void loadQuestion(requestedDetail, forceRetry).then((loaded) => {
      if (active && !loaded) setFailedDetail(requestedDetail);
    });
    return () => {
      active = false;
    };
  }, [
    requestedDetail, requiredDetail?.detailTarget?.revision ?? requiredDetail?.revision,
    requiredDetail?.releaseVersion, requiredDetail?.duplicateKey,
    requiredDetail?.detailTarget?.noteVersion ?? requiredDetail?.noteVersion,
    requiredDetail?.detailTarget?.annotationsVersion ?? requiredDetail?.annotationsVersion,
    detailRetry, loadQuestion,
  ]);
  const currentReview =
    latestReview && reviewSnapshot
      ? latestReview.revision === reviewSnapshot.revision
        ? latestReview
        : {
            ...latestReview,
            title: reviewSnapshot.title,
            answer: reviewSnapshot.answer,
            tags: reviewSnapshot.tags,
            revision: reviewSnapshot.revision,
            majorRevision: reviewSnapshot.majorRevision,
            validation: reviewSnapshot.validation,
          }
      : undefined;
  useEffect(() => {
    if (
      !data || data.preview || view !== "review" || !currentSession || !queueQuestion ||
      reviewBusy
    ) return;
    const { queue, index, mode, eventId } = currentSession;
    // The server may have accepted a score before the tab could save its next position.
    const existing = data.recentReviews.find(
      (result) => result.id === eventId && result.questionId === queueQuestion.id,
    );
    if (latestReview?.detailLoaded === false && !existing) return;
    if (currentReview && !existing) return;
    if (existing?.questionRevision && existing.answer !== null) {
      clearCardPracticeDrafts(sessionId, queueQuestion.id, existing.questionRevision, existing.answer);
    }
    const next = queue.findIndex((item, position) => {
      if (position <= index) return false;
      const question = questionsById.get(item.id);
      return !!question && isQuestionReviewable(question) &&
        (mode === "cram" || question.studyVersion === item.studyVersion);
    });
    advanceReview(currentSession, next >= 0 ? next : queue.length, existing?.rating);
  }, [data, view, currentSession, queueQuestion, currentReview, latestReview, reviewBusy, sessionId, questionsById]);
  if (!data)
    return (
      <div className="app-loading">
        <span className="brand-mark">
          <BookOpen size={27} />
        </span>
        <h2>{error ? "暂时没有连接上资料库" : "正在打开你的知识空间"}</h2>
        <p>{error || "给积累一点时间。"}</p>
        {error ? (
          <>
            <Button variant="outline" onClick={() => void refresh()}>
              重新连接
            </Button>
            <Button variant="ghost" onClick={() => void authClient.signOut()}>
              退出登录
            </Button>
          </>
        ) : (
          <Loader2 size={21} className="spin" />
        )}
      </div>
    );
  const account = sessionUser ?? data.user;
  function focusCurrentSearch() {
    if (!data || isNavigating) return false;
    if (view === "today" && !mobileSearchOpen) {
      setGlobalSearchOpen(true);
      return true;
    }
    const label = mobileSearchOpen
      ? "全局搜索"
      : view === "concepts"
        ? "搜索概念"
        : ["library", "favorites", "inbox", "archived"].includes(view)
          ? "搜索题目"
          : null;
    if (!label) return false;
    const input = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
    if (!input?.getClientRects().length || input.disabled) return false;
    input.focus();
    return true;
  }
  function signOutPrompt() {
    setConfirmState({
      open: true,
      title: "退出登录",
      description: "退出当前账号？",
      confirmLabel: "退出登录",
      variant: "danger",
      action: () => {
        void authClient.signOut();
        changePage("today");
      },
    });
  }
  const isReaderView =
    (view === "question" && Boolean(currentQuestion)) ||
    (view === "review" && reviewSessionActive && Boolean(currentReview));
  const readingFromInbox =
    origin.current.view === "inbox" ||
    (origin.current.view === "library" && origin.current.quickView === "inbox");
  const readingList = readingIds.length
    ? readingIds
        .map((id) => questionsById.get(id))
        .filter((q): q is QuestionView => !!q)
    : view === "question" &&
        currentQuestion &&
        ["library", "favorites", "inbox", "archived"].includes(
          origin.current.view,
        )
      ? data.questions.filter((q) => {
          if (origin.current.view === "archived") return q.archived;
          if (q.archived) return false;
          if (origin.current.view === "favorites") return q.favorite;
          if (readingFromInbox) return q.isOwner && q.needsEditing;
          if (origin.current.deckId === null)
            return q.isOwner && q.deckId === null;
          if (origin.current.deckId !== undefined) {
            return q.deckId === origin.current.deckId &&
              (!origin.current.groupId || q.groupId === origin.current.groupId);
          }
          return true;
        })
      : [];
  const readingIndex = currentQuestion
    ? readingList.findIndex((q) => q.id === currentQuestion.id)
    : -1;
  const scopedPosition = loadedReadingPosition ?? (
    readingScope && readingPosition?.question.id === currentQuestion?.id
      ? readingPosition
      : undefined
  );
  const folderIndex = buildFolderIndex(data.decks);
  const topLevelSidebarFolders = [
    ...(folderIndex.ownedChildren.get(null) ?? []),
    ...(folderIndex.subscriptionsByFolder.get(null) ?? []),
  ];
  const weakIds = new Set(
    currentSession?.results.filter((r) => r.rating <= 2).map((r) => r.questionId),
  );
  const weakQuestions = Array.from(weakIds, (id) => questionsById.get(id))
    .filter((q): q is QuestionView => !!q && isQuestionReviewable(q));
  const returnLabels: Partial<Record<View, string>> = {
    question: "返回原题",
    library: reviewOrigin?.deckId ? "返回文件夹" : "返回资料",
    review: "返回复习中心",
    concepts: "返回概念",
    history: "返回记录",
    catalog: "返回发现资料",
    inbox: "返回" + LIBRARY_INBOX_LABEL,
    favorites: "返回收藏",
  };
  const reviewReturnLabel = returnLabels[reviewOrigin?.view ?? "today"] ?? "回到今日";
  const reviewResumeLabel = reviewSession?.mode === "cram" ? "继续本轮突击" : "继续本轮复习";
  const resumableReview = canResumeReview ? { label: reviewResumeLabel, open: resumeReview } : undefined;
  const libraryView = view === "question" ? origin.current.view : view;
  const showLibrary = ["library", "favorites", "inbox", "archived"].includes(
    libraryView,
  );
  const loadingLibrary =
    awaitingViewport &&
    data.preview?.kind === "library" &&
    view !== "question" &&
    showLibrary;
  const activeNavView = view === "question" ? origin.current.view : view;
  const activeDeckId = view === "question" ? origin.current.deckId : deckId;
  const activeFolderObj =
    typeof activeDeckId === "string"
      ? (folderIndex.byId.get(activeDeckId) ?? null)
      : null;
  const conceptFolderIndex = buildConceptFolderIndex(data.conceptFolders ?? []);
  const activeConceptFolderObj = conceptFolderId
    ? (conceptFolderIndex.byId.get(conceptFolderId) ?? null)
    : null;
  const effectiveQuickView: LibraryQuickView | null =
    libraryView === "favorites"
      ? "favorites"
      : libraryView === "inbox"
        ? "inbox"
        : libraryView === "archived"
          ? "archived"
          : quickView;
  const displayedView = isNavigating ? navigationTarget : view;
  const isImmersiveMobile = isReaderView;
  const hasMobileDeckBack =
    device.isMobileShell &&
    ((["library", "favorites", "inbox", "archived"].includes(displayedView) &&
      (Boolean(activeFolderObj) || Boolean(effectiveQuickView))) ||
      (displayedView === "concepts" && Boolean(activeConceptFolderObj)));
  const mobileView = ["question", "favorites", "inbox", "archived"].includes(
    navigationTarget,
  )
    ? navigationTarget === "question" && origin.current.view === "concepts"
      ? "concepts"
      : "library"
    : navigationTarget === "history"
      ? "review"
      : navigationTarget;
  const nav = [
    { id: "today" as const, label: "今日", mobileLabel: "今日", icon: LayoutDashboard },
    { id: "library" as const, label: ROOT_FOLDER_LABEL, mobileLabel: "资料", icon: Layers2 },
    {
      id: "concepts" as const,
      label: "概念",
      mobileLabel: "概念",
      icon: BookMarked,
      count: data.concepts?.length ?? 0,
    },
    {
      id: "review" as const,
      label: "复习中心",
      mobileLabel: "复习",
      icon: RotateCcw,
      count: data.stats.due,
    },
    { id: "catalog" as const, label: "发现资料", mobileLabel: "发现", icon: Rss },
  ];
  return (
    <div
      className={cn(
        "app-shell",
        isReaderView && "mobile-reader-active",
        isImmersiveMobile && "mobile-immersive",
        mobileSearchOpen && "mobile-global-search-open",
        aiMode === "docked" && !aiHiddenInReview && "ai-pushed",
        aiDockResizing && "ai-resizing",
      )}
      style={
        aiDockWidth !== null
          ? ({ "--ai-dock-width": `${aiDockWidth}px` } as CSSProperties)
          : undefined
      }
      onPointerDownCapture={rememberScroll}
      onKeyDownCapture={rememberScroll}
    >
      <button
        type="button"
        className={cn("sidebar-backdrop", sidebarOpen && "is-open")}
        aria-hidden="true"
        tabIndex={-1}
        inert={!sidebarOpen}
        style={
          drawerDragX < 0
            ? { opacity: Math.max(0, 1 + drawerDragX / 280), transition: "none" }
            : undefined
        }
        onClick={() => setSidebarOpen(false)}
      />
      <aside
        className={cn("sidebar", sidebarOpen && "sidebar-open")}
        style={
          drawerDragX < 0
            ? { translate: `${drawerDragX}px 0`, transition: "none" }
            : undefined
        }
        onTouchStart={(event) => {
          if (!sidebarOpen || event.touches.length !== 1) return;
          const touch = event.touches[0];
          drawerTouch.current = {
            x: touch.clientX,
            y: touch.clientY,
            time: Date.now(),
            locked: null,
          };
        }}
        onTouchMove={(event) => {
          const state = drawerTouch.current;
          if (!state || event.touches.length !== 1) return;
          const touch = event.touches[0];
          const dx = touch.clientX - state.x;
          const dy = touch.clientY - state.y;
          if (!state.locked) {
            if (Math.hypot(dx, dy) < 8) return;
            state.locked =
              dx < 0 && Math.abs(dx) > Math.abs(dy) * 1.25 ? "h" : "v";
          }
          if (state.locked === "h") {
            setDrawerDragX(Math.min(0, dx));
          }
        }}
        onTouchEnd={(event) => {
          const state = drawerTouch.current;
          drawerTouch.current = null;
          if (!state || state.locked !== "h") {
            setDrawerDragX(0);
            return;
          }
          const endX = event.changedTouches[0]?.clientX ?? state.x;
          const dx = endX - state.x;
          const velocity = dx / Math.max(1, Date.now() - state.time);
          if (dx < -72 || velocity < -0.45) {
            setSidebarOpen(false);
          }
          setDrawerDragX(0);
        }}
        onTouchCancel={() => {
          drawerTouch.current = null;
          setDrawerDragX(0);
        }}
      >
        <div className="sidebar-head">
          <button
            className="brand brand-button"
            aria-label="Shiyi 返回今日"
            onClick={() => navigate("today")}
          >
            <span className="brand-mark">
              <BookOpen size={17} />
            </span>
            <span className="brand-wordmark">Shiyi</span>
          </button>
          <button
            type="button"
            className="icon-button sidebar-close-btn"
            aria-label="关闭导航"
            onClick={() => setSidebarOpen(false)}
          >
            <X size={18} />
          </button>
        </div>
        <nav className="primary-nav">
          {nav.map(({ id, label, icon: Icon, count }) => (
            <button
              key={id}
              className={cn("nav-item", activeNavView === id && "active")}
              onClick={() => navigate(id)}
            >
              <Icon size={18} strokeWidth={1.6} />
              <span>{label}</span>
              {!!count && <small>{count}</small>}
            </button>
          ))}
        </nav>
        <nav className="secondary-nav">
          {[
            { id: "favorites" as const, label: "我的收藏", icon: Star },
            { id: "history" as const, label: "回顾记录", icon: History },
          ].map(({ id, label, icon: Icon }) => (
            <button
              className={cn("nav-item", activeNavView === id && "active")}
              key={id}
              onClick={() => navigate(id)}
            >
              <Icon size={17} strokeWidth={1.5} />
              <span>{label}</span>
            </button>
          ))}
        </nav>
        <div className="sidebar-decks">
          <div className="nav-section-label">文件夹</div>
          {topLevelSidebarFolders.slice(0, 8).map((d) => (
            <button
              className={cn(
                "sidebar-deck",
                activeNavView === "library" &&
                  !effectiveQuickView &&
                  activeDeckId === d.id &&
                  "selected",
              )}
              onClick={() => openDeck(d.id)}
              key={d.id}
            >
              {d.isOwner ? (
                <Folder size={13} className={`deck-dot-icon color-${d.color}`} />
              ) : (
                <Rss size={12} className="deck-dot-icon" />
              )}
              <span>{d.title}</span>
              <small>{d.count}</small>
            </button>
          ))}
          {topLevelSidebarFolders.length > 8 && (
            <button
              className="sidebar-deck"
              onClick={() => navigate("library")}
            >
              <Layers2 size={13} />
              <span>查看全部（{topLevelSidebarFolders.length}）</span>
            </button>
          )}
        </div>
        <div className="sidebar-bottom">
          <SidebarMobileAppearance />
          <button
            type="button"
            className="sidebar-mobile-ai-btn"
            data-settings-trigger="ai"
            onClick={() => {
              setSidebarOpen(false);
              openSettings("ai");
            }}
          >
            <span
              className={cn(
                "ai-status-dot",
                data.settings.hasKey && "is-connected",
              )}
              aria-hidden="true"
            />
            <span className="sidebar-mobile-ai-label">
              <strong>AI 模型配置</strong>
              <small>
                {data.settings.hasKey
                  ? data.settings.model || "已连接"
                  : "未配置连接"}
              </small>
            </span>
            <Sparkles size={15} />
          </button>
          <UserMenu
            user={account}
            settingsOpen={settingsState.open}
            hasAiKey={data.settings.hasKey}
            aiModel={data.settings.model}
            onOpenSettings={(tab) => openSettings(tab)}
            onBeforeOpenMenu={() =>
              setSettingsState((prev) =>
                prev.open ? { ...prev, open: false } : prev,
              )
            }
            onSignOut={signOutPrompt}
            onCloseMobileDrawer={() => setSidebarOpen(false)}
          />
          <button
            type="button"
            className="sidebar-mobile-logout"
            onClick={signOutPrompt}
          >
            <LogOut size={15} />
            <span>退出登录</span>
          </button>
        </div>
      </aside>
      <main className="main-layout" aria-busy={isNavigating}>
        {isNavigating && (
          <div className="page-transition-progress" aria-hidden="true" />
        )}
        <header className={cn("topbar", hasMobileDeckBack && "has-mobile-back")}>
          <div>
            {hasMobileDeckBack ? (
              <button
                type="button"
                className="icon-button mobile-back-btn"
                aria-label="返回上一级"
                onClick={() => {
                  if (displayedView === "concepts" && activeConceptFolderObj) {
                    openConceptFolder(activeConceptFolderObj.parentId ?? null);
                  } else if (effectiveQuickView) {
                    selectLibraryQuickView(null);
                  } else if (
                    activeFolderObj &&
                    !activeFolderObj.isOwner &&
                    subGroupId
                  ) {
                    const currentGrp = activeFolderObj.groups.find(
                      (g) => g.id === subGroupId,
                    );
                    openSubGroup(currentGrp?.parentId ?? null);
                  } else if (activeFolderObj?.parentId) {
                    openDeck(activeFolderObj.parentId);
                  } else {
                    openDeck(null);
                  }
                }}
              >
                <ArrowLeft size={20} />
              </button>
            ) : (
              <button
                className="icon-button mobile-menu"
                aria-label="打开导航"
                aria-expanded={sidebarOpen}
                onClick={() => setSidebarOpen(true)}
              >
                <Menu size={21} />
              </button>
            )}
            <span className="topbar-breadcrumb">
              {displayedView === "today" ? (
                <strong>今日</strong>
              ) : displayedView === "concepts" ? (
                <strong>概念</strong>
              ) : displayedView === "library" ? (
                <strong>{ROOT_FOLDER_LABEL}</strong>
              ) : displayedView === "favorites" || displayedView === "inbox" || displayedView === "archived" ? (
                <strong>
                  {{
                    favorites: "我的收藏",
                    inbox: LIBRARY_INBOX_LABEL,
                    archived: "已归档",
                  }[displayedView]}
                </strong>
              ) : displayedView === "question" ? (
                <>
                  <button
                    type="button"
                    className="topbar-crumb-link"
                    onClick={returnToQuestionOrigin}
                  >
                    {
                      {
                        today: "今日",
                        library: ROOT_FOLDER_LABEL,
                        concepts: "概念",
                        favorites: "我的收藏",
                        inbox: LIBRARY_INBOX_LABEL,
                        archived: "已归档",
                        history: "回顾记录",
                        review: "答题",
                        catalog: "发现资料",
                        question: ROOT_FOLDER_LABEL,
                      }[origin.current.view]
                    }
                  </button>
                  <span className="topbar-crumb-sep" aria-hidden="true">
                    /
                  </span>
                  <strong>{currentQuestion?.folderPath ?? "学习卡"}</strong>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className="topbar-crumb-link"
                    onClick={() => navigate("today")}
                  >
                    今日
                  </button>
                  <span className="topbar-crumb-sep" aria-hidden="true">
                    /
                  </span>
                  <strong>
                    {
                      {
                        review: reviewSessionActive ? "答题" : "复习中心",
                        catalog: "发现资料",
                        history: "回顾记录",
                      }[displayedView]
                    }
                  </strong>
                </>
              )}
            </span>
          </div>
          <div className="topbar-actions">
            <span
              className={cn(
                "sync-state",
                syncError && "sync-offline",
                !pending && !syncError && "sync-idle",
              )}
            >
              {pending ? (
                <RefreshCw size={13} className="spin" />
              ) : syncError ? (
                <WifiOff size={13} />
              ) : (
                <Cloud size={14} />
              )}
              <span className={syncError ? "" : "sr-only"}>
                {pending ? "正在同步" : syncError ? "连接中断" : "已同步"}
              </span>
            </span>
            {device.isMobileShell && displayedView === "today" && (
              <button
                type="button"
                className="icon-button"
                aria-label={mobileSearchOpen ? "关闭全局搜索" : "全局搜索"}
                aria-expanded={mobileSearchOpen}
                onClick={() => setGlobalSearchOpen(!mobileSearchOpen)}
              >
                {mobileSearchOpen ? <X size={18} /> : <Search size={18} />}
              </button>
            )}
            {![
              "today",
              "library",
              "concepts",
              "favorites",
              "inbox",
              "archived",
            ].includes(displayedView) && (
              <button
                type="button"
                className="icon-button topbar-import-btn"
                aria-label="导入题目"
                title="导入题目"
                onClick={() => openImport()}
              >
                <Upload size={16} />
              </button>
            )}
            <span className="topbar-divider" />
            <TopbarAppearanceCluster />
            <button
              type="button"
              className={cn(
                "topbar-ai-config-btn",
                data.settings.hasKey && "is-connected",
                settingsState.open && settingsState.tab === "ai" && "is-active",
              )}
              data-settings-trigger="ai"
              aria-label="AI 模型配置"
              aria-expanded={settingsState.open && settingsState.tab === "ai"}
              aria-controls="settings-modal"
              title={
                data.settings.hasKey
                  ? `AI 模型连接：${data.settings.model || "已连接"}`
                  : "配置 AI 模型连接"
              }
              onClick={() => openSettings("ai", { toggle: true })}
            >
              <Plug size={15} />
              <span className="ai-status-dot" aria-hidden="true" />
            </button>
            {!aiHiddenInReview && (
              <button
                type="button"
                className={cn(
                  "icon-button topbar-ai-trigger",
                  aiMode !== "collapsed" && "is-active",
                  aiBusy && "is-busy",
                  aiUnread && aiMode === "collapsed" && "has-unread",
                )}
                title={
                  aiMode !== "collapsed"
                    ? "收起 AI 助手 (Ctrl/⌘ + J)"
                    : aiBusy
                      ? "AI 正在后台回复中（点击查看）"
                      : aiUnread
                        ? "AI 已回复完成（点击查看）"
                        : "AI 助手 (Ctrl/⌘ + J)"
                }
                aria-label={
                  aiMode !== "collapsed"
                    ? "收起 AI 助手"
                    : aiBusy
                      ? "打开 AI 助手（正在后台回复中）"
                      : aiUnread
                        ? "打开 AI 助手（有已完成的新回复）"
                        : "打开 AI 助手"
                }
                aria-pressed={aiMode !== "collapsed"}
                onClick={() => toggleAi()}
              >
                <Sparkles size={16} />
                {(aiBusy || (aiUnread && aiMode === "collapsed")) && (
                  <span className="ai-trigger-dot" aria-hidden="true" />
                )}
              </button>
            )}
          </div>
        </header>
        <div className="workspace-content">
          {syncError && (
            <div className="connection-banner">
              <WifiOff size={14} />{" "}
              当前显示上次读取的内容。请恢复网络后再保存或复习。
              <button onClick={() => void refresh(true)}>重试连接</button>
            </div>
          )}
          {awaitingViewport && !loadingLibrary && (
            <div className="view-loading" role="status" aria-label="正在读取资料"><Loader2 className="spin" size={20} /></div>
          )}
          {!awaitingViewport && view === "today" && (
            <Dashboard
              data={data}
              hidden={mobileSearchOpen}
              onReview={() => startReview()}
              onPractice={(question) => startReview(undefined, question)}
              onCram={startCram}
              onQuestion={(q, ids) => openQuestion(q, ids)}
              onApplyAllUpdates={async (deckIds) => {
                const res = await applyAllDeckUpdates(mutate, deckIds);
                if (res) {
                  toast.success(
                    `已更新 ${Number(res.updated ?? 0)} 份订阅资料。`,
                  );
                }
              }}
              onDeck={openDeck}
              onSearch={() => setGlobalSearchOpen(true)}
              onCatalog={() => navigate("catalog")}
              onLibrary={() => navigate("library")}
              onInbox={() => selectLibraryQuickView("inbox")}
              onSeed={async () => {
                const result = await mutate("/api/workspace", {});
                if (result)
                  toast.success(
                    Number(result.added)
                      ? `已载入 ${result.added} 道示例题，可自由编辑或归档。`
                      : "示例资料已经载入过了。",
                  );
              }}
            />
          )}
          {globalSearchOpen !== null && (
            <GlobalSearch
              open={globalSearchOpen && view === "today"}
              inline={device.isMobileShell}
              data={data}
              revision={libraryRevision}
              onOpenChange={setGlobalSearchOpen}
              onSelect={(result) => {
                setGlobalSearchOpen(false);
                if (result.kind === "concept") openConcept(result.id);
                else openQuestion({ id: result.id }, []);
              }}
            />
          )}
          {showLibrary &&
            (!awaitingViewport || loadingLibrary) && (
              <div hidden={view === "question"}>
                <Library
                  data={data}
                  loading={loadingLibrary}
                  loadWorkspaceIndex={loadWorkspaceIndex}
                  listingActive={view !== "question" || openedCreatedQuestion}
                  listingCache={libraryCache}
                  listingRevision={libraryRevision}
                  onListingRows={syncLibraryFavorites}
                  onListingRevalidated={onLibraryRevalidated}
                  mobile={device.isMobileShell}
                  folderId={
                    libraryView === "library" && !effectiveQuickView
                      ? (deckId ?? null)
                      : null
                  }
                  quickView={effectiveQuickView}
                  subGroupId={subGroupId}
                  recentVersion={recentVersion}
                  selectionResetToken={selectionResetToken}
                  mutate={mutate}
                  onSelectFolder={(fid, gid) => openDeck(fid, gid)}
                  onSelectSubGroup={(gid) => openSubGroup(gid)}
                  onSelectQuickView={(q) => selectLibraryQuickView(q)}
                  onOpenQuestion={openLibraryQuestion}
                  onPractice={(question) => startReview(undefined, question)}
                  onReviewFolder={(fid, gid) => startReview(fid, undefined, gid)}
                  onCram={startCram}
                  onCreateFolder={(parentId) => setCreateFolderParentId(parentId)}
                  onEditFolder={(folder) => setEditFolderTarget(folder)}
                  onDissolveFolder={(folder) => setDissolveFolderTarget(folder)}
                  onDeleteFolderTrash={(folder) =>
                    setDeleteFolderTrashTarget(folder)
                  }
                  onOpenMoveDialog={(sel) => setMoveSelection(sel)}
                  onOpenGroupIntoNew={(sel) => setGroupIntoNewSelection(sel)}
                  onPublishFolder={(fid) => setPublishId(fid)}
                  onBatchPublish={() => setBatchPublishOpen(true)}
                  onCreateQuestion={(fid) => {
                    setCreateQuestionFolderId(fid);
                    setCreateQuestionOpen(true);
                  }}
                  onImport={(fid) => openImport(fid)}
                  onDeleteQuestion={setQuestionToDelete}
                  onFavorite={(q) => {
                    rememberLibraryQuestion(q);
                    void toggleFavorite(q);
                  }}
                  onGenerateAnswer={answerDraft.open}
                  onApplyUpdate={async (id, targetVersion) => {
                    const targetDeck = data.decks.find((d) => d.id === id);
                    const toLabel = targetDeck?.pendingUpdate?.toLabel;
                    const res = await applyDeckUpdate(mutate, id, targetVersion);
                    if (res) {
                      toast.success(
                        toLabel
                          ? `已更新到「${toLabel}」。`
                          : "已更新到最新内容。",
                      );
                    }
                  }}
                  onDismissUpdate={async (id, version) => {
                    await dismissDeckUpdate(mutate, id, version);
                  }}
                  onUnsubscribe={(id) => {
                    setConfirmState({
                      open: true,
                      title: "取消订阅资料",
                      description:
                        "取消订阅后不再接收更新，已有的个人笔记和复习记录仍会保留。",
                      confirmLabel: "取消订阅",
                      variant: "danger",
                      action: async () => {
                        const result = await mutate("/api/decks", {
                          action: "unsubscribe",
                          deckId: id,
                        });
                        if (result) openDeck(null);
                      },
                    });
                  }}
                  onOpenAiDedup={() => {
                    askAi({
                      quote: "",
                      prompt:
                        "请扫描我资料库中语义相近或内容高度重叠的题目，列出对比并给出合并建议。",
                    });
                  }}
                />
              </div>
            )}
          {!awaitingViewport && (view === "concepts" ||
            (view === "question" && origin.current.view === "concepts")) && (
            <div hidden={view !== "concepts"}>
              <ConceptsView
                data={data}
                mutate={mutate}
                folderId={conceptFolderId}
                focusConceptId={focusConceptId}
                focusNonce={focusConceptNonce}
                onSelectFolder={handleSelectConceptFolder}
                onClearFocusConcept={handleClearFocusConcept}
                onOpenQuestion={handleOpenConceptQuestion}
                resumeReview={resumableReview}
              />
            </div>
          )}
          {view === "question" && currentQuestion && (
            <LoadedQuestionReader
              key={currentQuestion.id}
              question={currentQuestion}
              data={data}
              detailLoading={currentQuestion.detailLoaded === false}
              detailError={failedDetail === currentQuestion.id}
              onRetryDetail={() => setDetailRetry((attempt) => attempt + 1)}
              onBack={returnToQuestionOrigin}
              backLabel={
                origin.current.view === "concepts"
                  ? "返回概念"
                  : origin.current.view === "history"
                    ? "返回记录"
                    : origin.current.view === "review"
                      ? "返回答题"
                      : readingFromInbox
                        ? "返回" + LIBRARY_INBOX_LABEL
                        : origin.current.view === "favorites"
                          ? "返回收藏"
                          : origin.current.view === "today"
                            ? "返回今日"
                            : "返回资料"
              }
              prevNext={
                scopedPosition ? {
                  index: scopedPosition.index,
                  total: scopedPosition.total,
                  hasPrev: !!scopedPosition.previous,
                  hasNext: !!scopedPosition.next,
                  prevTitle: scopedPosition.previous?.title,
                  nextTitle: scopedPosition.next?.title,
                  onPrev: () => { if (scopedPosition.previous) jumpToReadingQuestion(scopedPosition.previous); },
                  onNext: () => { if (scopedPosition.next) jumpToReadingQuestion(scopedPosition.next); },
                } : !readingScope && readingIndex !== -1 && readingList.length > 1
                  ? {
                      index: readingIndex,
                      total: readingList.length,
                      hasPrev: readingIndex > 0,
                      hasNext: readingIndex < readingList.length - 1,
                      prevTitle: readingList[readingIndex - 1]?.title,
                      nextTitle: readingList[readingIndex + 1]?.title,
                      onPrev: () => {
                        const target = readingList[readingIndex - 1];
                        if (target) openQuestion(target, undefined, "replace");
                      },
                      onNext: () => {
                        const target = readingList[readingIndex + 1];
                        if (target) openQuestion(target, undefined, "replace");
                      },
                    }
                  : undefined
              }
              onBatchImport={(seed, onCommitted) => {
                setImportSeed(seed);
                setImportTargetFolderId(seed.deckId ?? null);
                importCommitted.current = onCommitted;
                setImportOpen(true);
              }}
              onDelete={() => setQuestionToDelete(currentQuestion)}
              onMove={() => openQuestionMove(currentQuestion)}
              onGenerateAnswer={answerDraft.open}
              onFavorite={() => void toggleFavorite(currentQuestion)}
              mutate={mutate}
              onSingleReview={() => startReview(undefined, currentQuestion)}
              aiOpen={aiMode !== "collapsed"}
              aiDocked={aiMode === "docked" && !aiHiddenInReview}
              onToggleAi={toggleAi}
              onAskAi={askAi}
              onBeforeOpenAnnotations={() => {
                if (aiMode === "docked") setAiMode("collapsed");
              }}
              readingList={readingScope ? readingOutline : readingList}
              onLoadReadingOutline={readingScope ? loadReadingOutline : undefined}
              readingOutlinePending={outlinePending}
              onJumpQuestion={jumpToReadingQuestion}
              onOpenFolder={(fid) => openDeck(fid)}
              onOpenConcept={openConcept}
            />
          )}
          {!awaitingViewport && view === "question" && !currentQuestion && (
            <div className="empty-state">
              <BookOpen size={32} />
              <h3>题目已不可访问</h3>
              <Button variant="outline" onClick={() => navigate("library")}>
                返回资料
              </Button>
            </div>
          )}
          {view === "review" && requestedDetail && requiredDetail?.detailLoaded === false && (
            <div className="empty-state" role="status">
              {failedDetail === requestedDetail ? (
                <>
                  <h3>暂时无法读取题目</h3>
                  <Button variant="outline" onClick={() => setDetailRetry((attempt) => attempt + 1)}>
                    重试
                  </Button>
                </>
              ) : <Loader2 size={24} className="spin" aria-label="正在读取题目" />}
            </div>
          )}
          {!awaitingViewport && view === "review" && !reviewSessionActive && (
            <ReviewHub
              data={data}
              onStartReview={(targetDeck) => startReview(targetDeck)}
              resumeReview={resumableReview}
              onStartCram={startCram}
              onOpenDeck={(targetDeck) => openDeck(targetDeck)}
              onOpenHistory={() => navigate("history")}
              onOpenInbox={() => selectLibraryQuickView("inbox")}
              onImport={() => openImport(null)}
            />
          )}
          {!awaitingViewport && view === "review" &&
            currentSession &&
            (currentReview ? (
              <LoadedQuestionReader
                key={`review:${currentSession.id}:${currentSession.index}`}
                question={currentReview}
                data={data}
                review
                cram={currentSession.mode === "cram"}
                cramLabel={currentSession.label}
                onBack={() => finishReview()}
                onDelete={() => setQuestionToDelete(currentReview)}
                onMove={() => openQuestionMove(currentReview)}
                onGenerateAnswer={answerDraft.open}
                onFavorite={() => void toggleFavorite(currentReview)}
                mutate={mutate}
                progress={{ current: currentSession.index + 1, total: currentSession.queue.length }}
                onGrade={(rating, answer) => void grade(rating, answer)}
                busy={reviewBusy}
                aiOpen={aiMode !== "collapsed"}
                aiDocked={aiMode === "docked" && !aiHiddenInReview}
                onToggleAi={toggleAi}
                onAskAi={askAiDuringReview}
                onBeforeOpenAnnotations={() => {
                  if (aiMode === "docked") setAiMode("collapsed");
                }}
                reviewRevealed={reviewRevealed}
                onRevealedChange={(revealed) => updateReviewSession(currentSession, (state) => ({
                  ...state,
                  revealedRevision: revealed ? currentReview.revision : null,
                }))}
                onOpenConcept={openConcept}
              />
            ) : currentSession.index >= currentSession.queue.length ? (
              <LoadedReviewComplete
                count={currentSession.results.length}
                ratings={currentSession.results.map(({ rating }) => rating)}
                cram={currentSession.mode === "cram"}
                cramLabel={currentSession.label}
                backLabel={reviewReturnLabel}
                weakCount={weakQuestions.length}
                onDrillWeak={() => startCram(weakQuestions, "薄弱巩固")}
                onBack={() => finishReview()}
                onLibrary={
                  reviewOrigin?.view !== "library" ||
                  reviewOrigin.deckId ||
                  reviewOrigin.quickView
                    ? () => finishReview({ view: "library" })
                    : undefined
                }
              />
            ) : (
              <div className="view-loading"><Loader2 className="spin" size={20} /></div>
            ))}
          {!awaitingViewport && view === "catalog" && (
            <Catalog
              data={data}
              mutate={mutate}
              initialAuthorId={catalogAuthorId}
              initialSharedDeckId={sharedDeckId}
              onOpenDeck={(id) => openDeck(id)}
              onMoveSubscription={(deck) =>
                setMoveSelection({
                  subscriptionDeckIds: [deck.id],
                  label: deck.title,
                  initialTargetId: deck.parentId,
                })
              }
              onClearDeepLink={() => {
                setSharedDeckId(null);
                pushRouteUrl(
                  {
                    view: "catalog",
                    ...(catalogAuthorId ? { authorId: catalogAuthorId } : {}),
                  },
                  true,
                );
              }}
              onSelectAuthorUrl={(authorId) => {
                setCatalogAuthorId(authorId);
                pushRouteUrl(
                  {
                    view: "catalog",
                    ...(authorId ? { authorId } : {}),
                  },
                  false,
                );
              }}
            />
          )}
          {!awaitingViewport && view === "history" && (
            <HistoryView data={data} onQuestion={openQuestion} />
          )}
        </div>
      </main>
      <nav className="mobile-bottom-nav" aria-label="手机主导航">
        {nav.map(({ id, mobileLabel, icon: Icon, count }) => (
          <button
            key={id}
            className={mobileView === id ? "active" : ""}
            aria-current={mobileView === id ? "page" : undefined}
            onClick={() => navigate(id)}
          >
            <span className="mobile-nav-icon-wrap">
              <Icon size={20} />
              {id === "review" && !!count && (
                <span className="mobile-nav-badge" aria-label={`${count} 题待复习`}>
                  {count > 99 ? "99+" : count}
                </span>
              )}
            </span>
            <span>{mobileLabel}</span>
          </button>
        ))}
      </nav>
      {importOpen && (
        <ImportDialog
          open={!settingsState.open}
          onClose={() => {
            setImportOpen(false);
            setImportSeed(undefined);
            setImportTargetFolderId(undefined);
            importCommitted.current = null;
          }}
          data={data}
          seed={importSeed}
          onImported={() => {
            importCommitted.current?.();
            importCommitted.current = null;
          }}
          preferredDeck={
            importSeed?.deckId !== undefined
              ? importSeed.deckId
              : importTargetFolderId !== undefined
                ? importTargetFolderId
                : deckId && data.decks.find((d) => d.id === deckId)?.isOwner
                  ? deckId
                  : null
          }
          mutate={mutate}
          onView={(fid) => openDeck(fid)}
          onOpenQuestion={openQuestion}
          onInbox={() => selectLibraryQuickView("inbox")}
          onSettings={() => openSettings("ai")}
        />
      )}
      {createFolderParentId !== undefined && (
        <CreateFolderDialog
          open
          parentId={createFolderParentId}
          decks={data.decks}
          onClose={() => setCreateFolderParentId(undefined)}
          mutate={mutate}
          onCreated={(id) => openDeck(id)}
        />
      )}
      {editFolderTarget && (
        <EditFolderDialog
          folder={
            data.decks.find((d) => d.id === editFolderTarget.id) ??
            editFolderTarget
          }
          onClose={() => setEditFolderTarget(null)}
          mutate={mutate}
        />
      )}
      {moveSelection && (
        <FolderMoveDialog
          selection={moveSelection}
          decks={data.decks}
          mutate={mutate}
          onClose={() => setMoveSelection(null)}
          onDone={() => setSelectionResetToken((n) => n + 1)}
        />
      )}
      {groupIntoNewSelection && (
        <GroupIntoNewFolderDialog
          open
          parentId={groupIntoNewSelection.parentId}
          decks={data.decks}
          folderIds={groupIntoNewSelection.folderIds}
          questionIds={groupIntoNewSelection.questionIds}
          subscriptionDeckIds={groupIntoNewSelection.subscriptionDeckIds}
          mutate={mutate}
          onClose={() => setGroupIntoNewSelection(null)}
          onDone={(createdId) => {
            setSelectionResetToken((n) => n + 1);
            openDeck(createdId);
          }}
        />
      )}
      {dissolveFolderTarget && (
        <DissolveFolderDialog
          folder={
            data.decks.find((d) => d.id === dissolveFolderTarget.id) ??
            dissolveFolderTarget
          }
          decks={data.decks}
          mutate={mutate}
          onClose={() => setDissolveFolderTarget(null)}
          onDone={(parentId) => {
            if (deckId === dissolveFolderTarget.id) openDeck(parentId);
          }}
        />
      )}
      {deleteFolderTrashTarget && (
        <DeleteFolderTrashDialog
          folder={
            data.decks.find((d) => d.id === deleteFolderTrashTarget.id) ??
            deleteFolderTrashTarget
          }
          decks={data.decks}
          mutate={mutate}
          onClose={() => setDeleteFolderTrashTarget(null)}
          onSwitchToDissolve={(folder) => setDissolveFolderTarget(folder)}
          onDone={(parentId) => {
            if (deckId === deleteFolderTrashTarget.id) openDeck(parentId);
          }}
        />
      )}
      {createQuestionOpen && (
        <CreateQuestionDialog
          open={createQuestionOpen}
          defaultDeckId={createQuestionFolderId}
          data={data}
          mutate={mutate}
          onClose={() => {
            setCreateQuestionOpen(false);
            setCreateQuestionFolderId(null);
          }}
          onCreated={(id) => {
            openQuestion({ id }, [], "push", { newlyCreated: true });
            syncCreatedQuestion(id);
          }}
        />
      )}
      {settingsMounted && (
        <SettingsCard
          open={settingsState.open}
          tab={settingsState.tab}
          onTabChange={(tab) =>
            setSettingsState((prev) => ({ ...prev, tab }))
          }
          onClose={() =>
            setSettingsState((prev) => ({ ...prev, open: false }))
          }
          account={account}
          data={data}
          mutate={mutate}
          onRefreshWorkspace={() => refresh(false)}
          onSignOut={() => {
            setSettingsState((prev) => ({ ...prev, open: false }));
            signOutPrompt();
          }}
        />
      )}
      {publishId && (
        <PublishDialog
          deck={data.decks.find((d) => d.id === publishId) ?? null}
          decks={data.decks}
          onClose={() => setPublishId(null)}
          mutate={mutate}
        />
      )}
      {batchPublishOpen && (
        <PublishBatchDialog
          open={batchPublishOpen}
          userId={data.user.id}
          decks={data.decks}
          mutate={mutate}
          onClose={() => setBatchPublishOpen(false)}
        />
      )}
      {answerDraft.question && !settingsState.open && <AiAnswerDialog draft={answerDraft} />}
      {questionToDelete && (
        <DeleteQuestionDialog
          question={questionToDelete}
          mutate={mutate}
          onClose={() => setQuestionToDelete(null)}
          onDone={() => {
            if (view === "question" && questionId === questionToDelete.id) {
              setQuestionId(null);
              returnToQuestionOrigin();
            }
          }}
        />
      )}
      <ConfirmDialog
        open={!!confirmState?.open}
        onOpenChange={(next) => {
          if (!next && !confirmBusy) {
            setConfirmState((prev) => (prev ? { ...prev, open: false } : null));
          }
        }}
        title={confirmState?.title ?? ""}
        description={confirmState?.description ?? ""}
        confirmLabel={confirmState?.confirmLabel}
        variant={confirmState?.variant}
        busy={confirmBusy}
        onConfirm={async () => {
          if (!confirmState || confirmBusy) return;
          setConfirmBusy(true);
          try {
            await confirmState.action();
            setConfirmState((prev) =>
              prev ? { ...prev, open: false } : null,
            );
          } finally {
            setConfirmBusy(false);
          }
        }}
      />
      {hasOpenedAi && (
        <AiIsland
          key={data.user.id}
          data={data}
          question={
            view === "question"
              ? currentQuestion
              : view === "review" && reviewSessionActive && reviewRevealed
                ? currentReview
                : undefined
          }
          activeDeck={
            (view === "library" || view === "question") && activeDeckId
              ? data.decks.find((d) => d.id === activeDeckId)
              : undefined
          }
          conceptFolderId={
            view === "concepts"
              ? data.conceptFolders?.some((folder) => folder.id === conceptFolderId)
                ? conceptFolderId
                : null
              : undefined
          }
          mode={aiMode}
          allowDock
          hidden={aiHiddenInReview}
          trigger={aiTrigger}
          dockWidth={aiDockWidth}
          onDockWidthChange={handleAiDockWidthChange}
          onResizingDockChange={setAiDockResizing}
          onModeChange={handleAiModeChange}
          onOpenQuestion={(target) => openQuestion(target, [])}
          onSettings={() => openSettings("ai")}
          onBusyChange={setAiBusy}
          onUnreadChange={setAiUnread}
          mutate={mutate}
        />
      )}
    </div>
  );
}
