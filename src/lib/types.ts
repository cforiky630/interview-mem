import type { ContentValidationView } from "./content-validation";

export type StoredCard = {
  due: string;
  stability: number;
  difficulty: number;
  elapsed_days: number;
  scheduled_days: number;
  reps: number;
  lapses: number;
  state: number;
  last_review?: string;
  engine: "FSRS-7";
  raw: Record<string, unknown>;
  [key: string]: unknown;
};
export type DeckGroupView = {
  id: string;
  deckId: string;
  parentId: string | null;
  title: string;
  category?: string;
  description: string;
  position: number;
  createdAt: string;
  updatedAt: string;
};
export type QuestionAnnotationColor = "accent" | "amber" | "sky" | "rose";
export type QuestionAnnotation = {
  id: string;
  quote: string;
  comment: string;
  color: QuestionAnnotationColor;
  conceptId?: string | null;
  createdAt: string;
  updatedAt: string;
};
export type ConceptFolderView = {
  id: string;
  parentId: string | null;
  title: string;
  color: string;
  count: number;
  directCount: number;
  createdAt: string;
  updatedAt: string;
};
export type ConceptView = {
  id: string;
  term: string;
  aliases: string[];
  normalizedKey: string;
  definition: string;
  folderId: string | null;
  folderPath: string;
  groupName: string;
  color: QuestionAnnotationColor;
  sourceQuestionId: string | null;
  createdAt: string;
  updatedAt: string;
};
export type QuestionView = {
  id: string;
  detailLoaded?: boolean;
  detailStale?: boolean;
  detailTarget?: QuestionDetailVersions;
  hasAnswer?: boolean;
  noteLength?: number;
  annotationCount?: number;
  duplicateKey?: string;
  releaseVersion?: number;
  sourceQuestionId?: string;
  deckId: string | null;
  groupId: string | null;
  position: number;
  parentId: string | null;
  title: string;
  answer: string;
  tags: string[];
  revision: number;
  majorRevision: number;
  needsEditing: boolean;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  isOwner: boolean;
  deckTitle: string;
  folderPath?: string;
  note: string;
  noteVersion: number;
  annotations: QuestionAnnotation[];
  annotationsVersion: number;
  favorite: boolean;
  fsrs: StoredCard | null;
  studyVersion: number;
  reviewedRevision: number;
  validation?: ContentValidationView | null;
};

export type QuestionDetailVersions = Pick<QuestionView,
  "revision" | "noteVersion" | "annotationsVersion"
>;

export type WorkspaceCardPatch = Pick<QuestionView,
  "id" | "favorite" | "noteVersion" | "noteLength" | "annotationsVersion" |
  "annotationCount" | "fsrs" | "studyVersion" | "reviewedRevision"
>;

export type WorkspaceSyncResponse =
  | { cursor: string; workspace: Workspace }
  | { cursor: string; cards?: WorkspaceCardPatch[]; questions?: QuestionView[]; removed?: string[];
      overview?: WorkspaceReviewOverview;
      concepts?: Pick<Workspace, "concepts" | "conceptFolders"> };

export type WorkspaceReviewOverview = Pick<Workspace, "activity" | "recentReviews"> & {
  stats: Omit<Workspace["stats"], "due" | "new" | "total" | "reviewable">;
};
export type DuplicateHit = {
  id: string;
  title: string;
  deckId: string | null;
  path: string;
  scope: "global" | "sameFolder" | "batch";
};
export type FolderConflictStrategy = "abort" | "merge" | "keepBoth";
export type FolderConflictItem = {
  sourceId: string;
  existingId: string;
  title: string;
  targetParentId: string | null;
};
export type PublishStatus = "unpublished" | "changes" | "synced";
export type PendingDeckUpdate = {
  fromVersion: number;
  toVersion: number;
  fromLabel?: string;
  toLabel?: string;
  added: number;
  updated: number;
  removed: number;
  groupsChanged: boolean;
  titleChanged: boolean;
  summary: string;
  publishedAt: string;
};
export type UnpublishedDeckDiff = {
  added: number;
  updated: number;
  removed: number;
  metaChanged: boolean;
  groupsChanged: boolean;
};
export type FollowedAuthorView = {
  authorId: string;
  authorName: string;
  autoSubscribeNew: boolean;
  createdAt: string;
  publicDeckCount: number;
  subscribedDeckCount: number;
  unsubscribedDeckCount: number;
};
export type DeckView = {
  id: string;
  parentId: string | null;
  title: string;
  description: string;
  groups: DeckGroupView[];
  color: string;
  visibility: string;
  isOwner: boolean;
  ownerId?: string;
  ownerName: string;
  publishedVersion: number;
  seenVersion: number;
  syncedVersion?: number;
  dismissedVersion?: number;
  pendingUpdate?: PendingDeckUpdate | null;
  publishStatus?: PublishStatus;
  unpublishedDiff?: UnpublishedDeckDiff | null;
  directCount?: number;
  count: number;
  due: number;
  newCount: number;
  updatedAt: string;
  releaseLabel?: string;
  publishedAt?: string | null;
  releaseSummary: string;
  sourceDeleted: boolean;
};
export type FolderPlacement = Pick<
  DeckView,
  "id" | "parentId" | "title" | "updatedAt"
>;

export type CatalogDeck = {
  id: string;
  title: string;
  description: string;
  color: string;
  ownerId: string;
  ownerName: string;
  publishedVersion: number;
  releaseLabel: string;
  releaseSummary: string;
  publishedAt: string;
  count: number;
  groupCount: number;
  subscriberCount: number;
  tags: string[];
  subscribed: boolean;
  syncedVersion: number | null;
  syncedLabel?: string | null;
  hasUpdate: boolean;
  authorFollowed: boolean;
  isOwner: boolean;
  updatedAt: string;
};
export type CatalogAuthorView = {
  id: string;
  name: string;
  deckCount: number;
  questionCount: number;
  followerCount: number;
  subscriberCount: number;
  followed: boolean;
  autoSubscribeNew: boolean;
  subscribedDeckCount: number;
  unsubscribedDeckCount: number;
  latestPublishedAt: string;
  isSelf: boolean;
  decks: {
    id: string;
    title: string;
    count: number;
    color: string;
    subscribed: boolean;
  }[];
};
export type RichCatalogResponse = {
  decks: CatalogDeck[];
  authors: CatalogAuthorView[];
  sharedDeck?: CatalogDeck | null;
  focusedAuthor?: CatalogAuthorView | null;
};
export type CatalogSubscriptionOverlap = {
  deckId: string;
  title: string;
  relation: "ancestor" | "descendant" | "overlap";
  overlapCount: number;
};
export type CatalogDeckPreview = {
  deck: CatalogDeck;
  groups: {
    id: string;
    parentId: string | null;
    category: string;
    title: string;
    description: string;
    position: number;
    count: number;
  }[];
  sampleQuestions: {
    id: string;
    title: string;
    groupId: string | null;
    tags: string[];
    hasAnswer: boolean;
  }[];
  totalQuestions: number;
  overlaps?: CatalogSubscriptionOverlap[];
};
export type TrashedQuestion = {
  id: string;
  title: string;
  deckId: string | null;
  deckTitle: string;
  folderPath?: string;
  deletedAt: string;
  expiresAt: string;
};
export type Workspace = {
  compact?: boolean;
  preview?: import("./workspace-viewport").WorkspacePreview;
  libraryCounts?: import("./workspace-viewport").LibraryQuickCounts;
  user: { id: string; name: string; email: string };
  decks: DeckView[];
  questions: QuestionView[];
  concepts: ConceptView[];
  conceptFolders: ConceptFolderView[];
  followedAuthors?: FollowedAuthorView[];
  stats: {
    due: number;
    new: number;
    reviewedToday: number;
    newLearnedToday: number;
    totalReviews: number;
    streak: number;
    total: number;
    reviewable?: number;
    retention: number | null;
  };
  activity: { date: string; count: number }[];
  recentReviews: {
    id: string;
    questionId: string;
    title: string;
    questionAnswer?: string | null;
    hasQuestionAnswer?: boolean;
    questionRevision?: number;
    rating: number;
    answer: string | null;
    createdAt: string;
    due: string;
  }[];
  settings: {
    hasKey: boolean;
    keyHint: string;
    provider: string;
    baseUrl: string;
    model: string;
    dailyGoal: number;
    dailyNewLimit: number;
    theme: string;
    timeZone: string;
  };
};
type DeckDetails = Pick<DeckView, "title" | "description">;
export type ChatEdit =
  | {
      target: "question";
      id: string;
      revision: number;
      fields: Partial<Pick<QuestionView, "title" | "answer" | "tags">>;
    }
  | {
      target: "deck";
      id: string;
      expected: DeckDetails;
      fields: Partial<DeckDetails>;
    }
  | {
      target: "note";
      id: string;
      expectedVersion: number;
      fields: { note: string };
    };
export type ChatToolStep = {
  name: string;
  label: string;
};
export type ChatQuestionReference = {
  id: string;
  title: string;
  deckTitle: string;
};
export type ChatConceptFields = Pick<
  ConceptView,
  "term" | "definition" | "aliases" | "folderId" | "folderPath"
>;
type ChatConceptSnapshot = ChatConceptFields & { updatedAt: string };
export type ChatConceptChange =
  | { action: "create"; after: ChatConceptFields }
  | { action: "edit"; id: string; before: ChatConceptSnapshot; after: ChatConceptFields; annotations?: { count: number; digest: string } }
  | { action: "delete"; id: string; before: ChatConceptSnapshot; annotations?: { count: number; digest: string } };
export type ChatConceptDecision = "approve" | "reject";
export type ChatConceptApproval = {
  status: "pending" | "applied" | "rejected";
  changes: ChatConceptChange[];
  decidedAt?: string;
};
export type ChatMessageMeta = {
  reasoning?: string;
  toolSteps?: ChatToolStep[];
  references?: ChatQuestionReference[];
  conceptApproval?: ChatConceptApproval;
};
export type ChatMessage = {
  id: string;
  role: string;
  content: string;
  edits?: ChatEdit[] | null;
  reasoning?: string;
  toolSteps?: ChatToolStep[];
  references?: ChatQuestionReference[];
  conceptApproval?: ChatConceptApproval;
  createdAt: string;
};
export type ConversationScope = "question" | "deck" | "workspace";
export type Conversation = {
  id: string;
  messagesLoaded?: boolean;
  historyLabel?: string;
  scope?: ConversationScope;
  deckId?: string | null;
  questionId: string | null;
  quote: string;
  attempt: string;
  questionTitle: string;
  answerSnapshot: string;
  questionRevision: number;
  createdAt: string;
  messages: ChatMessage[];
};
