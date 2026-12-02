"use client";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  FileText,
  Folder,
  FolderPlus,
  ListChecks,
  Loader2,
  Plus,
  RotateCcw,
  Sparkles,
  Trash2,
} from "lucide-react";
import { api, discardImportPreviewBatches } from "@/lib/client";
import { createUuid } from "@/lib/utils";
import { readPracticeDraft, savePracticeDraft } from "@/lib/drafts";
import {
  ROOT_FOLDER_LABEL,
  buildFolderIndex,
} from "@/lib/folders";
import {
  extractRelativeFolderSegments,
  planFolderImport,
  type FolderImportStructureMode,
  type VirtualFolderNode,
} from "@/lib/folder-import";
import type { ImportType } from "@/lib/importer";
import type { ImportFile } from "@/lib/import-files";
import { IMPORT_LIMITS } from "@/lib/import-material";
import type { ProofreadItemResult } from "@/lib/ai-proofread";
import type { ImportMethod, ImportPreview } from "@/lib/import-preview";
import type { QuestionView, Workspace } from "@/lib/types";
import type { Mutate } from "./dialogs";
import { DeckFolderPickerField } from "./folder-picker";
import { Button } from "./ui/button";
import { Dialog } from "./ui/dialog";
import {
  ImportPreviewCard,
  type ImportCandidate,
} from "./import-preview-card";
import { ImportSourceInput } from "./import-source-input";
import "./import-dialog.css";

export type ImportEditContext = {
  id: string;
  title: string;
  revision: number;
  major: boolean;
  tags: string[];
};
export type ImportSeed = {
  raw: string;
  deckId?: string | null;
  editQuestion?: ImportEditContext;
};
type PreviewSource = {
  batchId: string;
  name: string;
  warning?: string;
  fileId?: string;
};
type SavedDraft = {
  raw: string;
  inputType: ImportType;
  method: ImportMethod;
  deckId: string;
  structureMode?: FolderImportStructureMode;
  stripOuterFolder?: boolean;
  proofreadEnabled?: boolean;
  sourceName?: string;
  batchId?: string;
  sources?: PreviewSource[];
  files?: ImportFile[];
  fileMode?: boolean;
  step?: "source" | "preview";
  signature: string;
  questions: (Omit<ImportCandidate, "batchId"> & { batchId?: string })[];
  replaceKey?: string;
};

function writeDraft(storage: string, draft: SavedDraft | null) {
  savePracticeDraft(storage, draft?.raw ?? "");
  if (draft) savePracticeDraft(`${storage}:type`, draft.inputType);
  savePracticeDraft(`${storage}:review`, draft ? JSON.stringify(draft) : "");
}

function VirtualFolderTree({
  nodes,
  depth = 0,
}: {
  nodes: readonly VirtualFolderNode[];
  depth?: number;
}) {
  return (
    <ul className="import-virtual-tree-list">
      {nodes.map((node) => (
        <li key={node.pathKey}>
          <div
            className="import-virtual-tree-row"
            style={{ paddingLeft: `${depth * 16}px` }}
          >
            {node.status === "create" ? (
              <FolderPlus size={14} className="is-create" />
            ) : (
              <Folder size={14} className="is-reuse" />
            )}
            <span className="import-virtual-tree-name">{node.title}</span>
            <span
              className={`import-virtual-status ${node.status === "create" ? "is-create" : "is-reuse"}`}
            >
              {node.status === "create" ? "新建文件夹" : "沿用已有文件夹"}
            </span>
            {node.directQuestionCount > 0 && (
              <small className="muted">+{node.directQuestionCount} 题</small>
            )}
          </div>
          {node.children.length > 0 && (
            <VirtualFolderTree nodes={node.children} depth={depth + 1} />
          )}
        </li>
      ))}
    </ul>
  );
}

export function ImportDialog({
  open,
  onClose,
  data,
  preferredDeck,
  mutate,
  onView,
  onOpenQuestion,
  onInbox,
  onSettings,
  seed,
  onImported,
}: {
  open: boolean;
  onClose: () => void;
  data: Workspace;
  preferredDeck?: string | null;
  mutate: Mutate;
  onView: (id: string | null) => void;
  onOpenQuestion: (question: QuestionView, ids: string[]) => void;
  onInbox: () => void;
  onSettings: () => void;
  seed?: ImportSeed;
  onImported?: () => void;
}) {
  const folderIndex = useMemo(() => buildFolderIndex(data.decks), [data.decks]);
  const sourceFolderFieldId = useId();
  const previewFolderFieldId = useId();
  const own = useMemo(
    () => data.decks.filter((d) => d.isOwner),
    [data.decks],
  );
  const storage = `shiyi:import:${data.user.id}${seed?.editQuestion ? `:edit:${seed.editQuestion.id}` : ""}`;
  const [raw, setRaw] = useState("");
  const [inputType, setInputType] = useState<ImportType>("qa");
  const [method, setMethod] = useState<ImportMethod>("rules");
  const [deckId, setDeckId] = useState(() => {
    const initial = preferredDeck ?? null;
    return initial && own.some((d) => d.id === initial) ? initial : "";
  });
  const [structureMode, setStructureMode] =
    useState<FolderImportStructureMode>("preserve");
  const [stripOuterOverride, setStripOuterOverride] = useState<boolean | null>(
    null,
  );
  const [sourceName, setSourceName] = useState("");
  const [files, setFiles] = useState<ImportFile[]>([]);
  const [fileMode, setFileMode] = useState(false);
  const [reading, setReading] = useState(false);
  const [questions, setQuestions] = useState<ImportCandidate[]>([]);
  const [step, setStep] = useState<"source" | "preview">("source");
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [replaceKey, setReplaceKey] = useState("");
  const [undo, setUndo] = useState<{
    questions: ImportCandidate[];
    sources: PreviewSource[];
    files: ImportFile[];
    fileMode: boolean;
    previewSignature: string;
    replaceKey: string;
    expandedKey: string | null;
  } | null>(null);
  const [sources, setSources] = useState<PreviewSource[]>([]);
  const uncommittedBatchIdsRef = useRef<Set<string>>(new Set());
  const activeSourceBatchIdsRef = useRef<Set<string>>(new Set());
  activeSourceBatchIdsRef.current = new Set(sources.map((s) => s.batchId));

  function flushDiscard(batchIds: string[]) {
    const unique = [...new Set(batchIds.filter(Boolean))];
    if (!unique.length) return;
    for (const id of unique) uncommittedBatchIdsRef.current.delete(id);
    void discardImportPreviewBatches(unique, data.user.id).catch(() => {
      for (const id of unique) uncommittedBatchIdsRef.current.add(id);
    });
  }

  const [previewSignature, setPreviewSignature] = useState("");
  const [busy, setBusy] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [progress, setProgress] = useState(0);
  const [proofreadEnabled, setProofreadEnabled] = useState(false);
  const [proofreading, setProofreading] = useState(false);
  const [proofreadProgress, setProofreadProgress] = useState<{
    current: number;
    total: number;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<{
    added: number;
    duplicates: number;
    updated: number;
    createdFolders: number;
    reusedFolders: number;
    questionIds: string[];
  } | null>(null);
  const controller = useRef<AbortController | null>(null);
  const proofreadController = useRef<AbortController | null>(null);
  const aiPreviews = useRef<{
    options: string;
    items: Map<string, ImportPreview>;
  } | null>(null);
  const committing = useRef(false);
  const [loaded, setLoaded] = useState(false);
  const previewHeading = useRef<HTMLHeadingElement>(null);

  const destination = deckId
    ? folderIndex.pathOf(deckId)
    : ROOT_FOLDER_LABEL;

  // Note: deckId is intentionally omitted from parse signature so changing target folder in preview never forces re-parsing!
  const signature = useMemo(
    () =>
      JSON.stringify(
        fileMode
          ? ["files", files.map((file) => file.id), inputType, method]
          : [raw, inputType, method, sourceName],
      ),
    [raw, inputType, method, sourceName, fileMode, files],
  );
  const hasPreview = sources.length > 0;
  const canParse = fileMode ? files.length > 0 : !!raw.trim();
  const stale = hasPreview && signature !== previewSignature;
  const selected = questions.filter((q) => q.selected);
  const duplicateDetectedCount = questions.filter(
    (q) => (q.duplicateMatches?.length ?? 0) > 0,
  ).length;
  const overBatch =
    selected.reduce((total, q) => total + q.title.length + q.answer.length, 0) >
    IMPORT_LIMITS.batchChars;

  // Compute virtual local folder import plan.
  const hasNestedPaths = useMemo(() => {
    const names =
      step === "preview" && sources.length
        ? sources.map((s) => s.name)
        : fileMode
          ? files.map((f) => f.name)
          : sourceName
            ? [sourceName]
            : [];
    return names.some((n) => extractRelativeFolderSegments(n).length > 0);
  }, [step, sources, fileMode, files, sourceName]);

  const previewSourceCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const q of selected) {
      map.set(q.batchId, (map.get(q.batchId) ?? 0) + 1);
    }
    return map;
  }, [selected]);

  const rawPlanProbe = useMemo(() => {
    if (!hasNestedPaths || seed?.editQuestion) return null;
    const planSources =
      step === "preview" && sources.length
        ? sources.map((s) => ({
            batchId: s.batchId,
            sourceName: s.name,
            questionCount: previewSourceCounts.get(s.batchId) ?? 0,
          }))
        : files.map((f) => ({
            batchId: f.id,
            sourceName: f.name,
            questionCount: 1,
          }));
    return planFolderImport({
      existingFolders: data.decks,
      baseFolderId: deckId || null,
      sources: planSources,
      structureMode,
      stripOuterFolder: false,
    });
  }, [
    hasNestedPaths,
    seed?.editQuestion,
    step,
    sources,
    previewSourceCounts,
    files,
    data.decks,
    deckId,
    structureMode,
  ]);

  const effectiveStripOuter =
    stripOuterOverride !== null
      ? stripOuterOverride
      : Boolean(rawPlanProbe?.outerMatchesBase);

  const folderPlan = useMemo(() => {
    if (!hasNestedPaths || seed?.editQuestion) return null;
    const planSources =
      step === "preview" && sources.length
        ? sources.map((s) => ({
            batchId: s.batchId,
            sourceName: s.name,
            questionCount: previewSourceCounts.get(s.batchId) ?? 0,
          }))
        : files.map((f) => ({
            batchId: f.id,
            sourceName: f.name,
            questionCount: 1,
          }));
    return planFolderImport({
      existingFolders: data.decks,
      baseFolderId: deckId || null,
      sources: planSources,
      structureMode,
      stripOuterFolder: effectiveStripOuter,
    });
  }, [
    hasNestedPaths,
    seed?.editQuestion,
    step,
    sources,
    previewSourceCounts,
    files,
    data.decks,
    deckId,
    structureMode,
    effectiveStripOuter,
  ]);

  const folderPlanErrors = folderPlan
    ? [...folderPlan.depthErrors, ...folderPlan.nameErrors]
    : [];

  const invalid =
    overBatch ||
    folderPlanErrors.length > 0 ||
    selected.some(
      (q) =>
        !q.title.trim() || q.title.length > 200 || q.answer.length > 100_000,
    ) ||
    (!!replaceKey && !selected.some((q) => q.key === replaceKey));

  useEffect(() => {
    try {
      const saved = JSON.parse(
        readPracticeDraft(`${storage}:review`) || "null",
      ) as SavedDraft | null;
      if (
        saved &&
        (!seed || saved.raw === seed.raw) &&
        typeof saved.raw === "string" &&
        saved.raw.length <= IMPORT_LIMITS.sourceChars &&
        ["qa", "questions"].includes(saved.inputType) &&
        ["rules", "ai", "whole"].includes(saved.method) &&
        Array.isArray(saved.questions) &&
        saved.questions.length <= IMPORT_LIMITS.questions &&
        saved.questions.every(
          (q) =>
            typeof q.key === "string" &&
            typeof q.title === "string" &&
            typeof q.answer === "string" &&
            Array.isArray(q.tags),
        )
      ) {
        setRaw(saved.raw);
        setInputType(saved.inputType);
        setMethod(saved.method);
        setProofreadEnabled(!!saved.proofreadEnabled);
        setSourceName(saved.sourceName || "");
        if (!saved.deckId || own.some((d) => d.id === saved.deckId)) {
          setDeckId(saved.deckId);
        }
        if (
          saved.structureMode === "preserve" ||
          saved.structureMode === "flatten"
        ) {
          setStructureMode(saved.structureMode);
        }
        if (typeof saved.stripOuterFolder === "boolean") {
          setStripOuterOverride(saved.stripOuterFolder);
        }
        const previousFiles = Array.isArray(saved.files)
          ? saved.files
              .filter(
                (file) =>
                  typeof file?.id === "string" &&
                  typeof file.name === "string" &&
                  typeof file.raw === "string",
              )
              .slice(0, IMPORT_LIMITS.files)
          : [];
        const rawSources =
          (Array.isArray(saved.sources) ? saved.sources : undefined) ??
          (saved.batchId
            ? [
                {
                  batchId: saved.batchId,
                  name: saved.sourceName ?? "",
                },
              ]
            : []);
        const previousSources = rawSources.map((source, index) => {
          const matchedByIndex =
            rawSources.length === previousFiles.length &&
            previousFiles[index]?.name === source.name
              ? previousFiles[index]?.id
              : undefined;
          const matchedByName = source.name
            ? previousFiles.find((file) => file.name === source.name)?.id
            : undefined;
          return {
            ...source,
            ...(source.fileId || matchedByIndex || matchedByName
              ? { fileId: source.fileId ?? matchedByIndex ?? matchedByName }
              : {}),
          };
        });
        setSources(previousSources);
        for (const src of previousSources) {
          if (src.batchId) uncommittedBatchIdsRef.current.add(src.batchId);
        }
        setFiles(previousFiles);
        setFileMode(!!saved.fileMode && previousFiles.length > 0);
        setPreviewSignature(saved.signature);
        setQuestions(
          saved.questions.flatMap(
            ({
              key,
              title,
              answer,
              tags,
              selected,
              batchId,
              duplicateMatches,
              proofreadStatus,
              corrections,
            }) => {
              const id = batchId ?? saved.batchId;
              return id &&
                previousSources.some((source) => source.batchId === id)
                ? [
                    {
                      key,
                      title,
                      answer,
                      tags,
                      selected,
                      batchId: id,
                      ...(Array.isArray(duplicateMatches)
                        ? { duplicateMatches }
                        : {}),
                      ...(proofreadStatus && proofreadStatus !== "checking"
                        ? { proofreadStatus }
                        : {}),
                      ...(Array.isArray(corrections) ? { corrections } : {}),
                    },
                  ]
                : [];
            },
          ),
        );
        setReplaceKey(saved.replaceKey ?? "");
        if (previousSources.length && saved.step !== "source") {
          setStep("preview");
          setExpandedKey(
            saved.questions[0]?.answer.trim() ? saved.questions[0].key : null,
          );
        }
      } else if (seed) {
        setRaw(seed.raw);
        setInputType("qa");
        setMethod("rules");
      } else {
        setRaw(readPracticeDraft(storage));
        setInputType(
          readPracticeDraft(`${storage}:type`) === "questions"
            ? "questions"
            : "qa",
        );
      }
    } catch {
      setRaw(readPracticeDraft(storage));
    }
    setLoaded(true);
    return () => {
      controller.current?.abort();
      controller.current = null;
      proofreadController.current?.abort();
      proofreadController.current = null;
      const orphanIds = Array.from(uncommittedBatchIdsRef.current).filter(
        (id) => !activeSourceBatchIdsRef.current.has(id),
      );
      if (orphanIds.length) {
        flushDiscard(orphanIds);
      }
    };
  }, [storage]);

  useEffect(() => {
    if (!loaded || result) return;
    writeDraft(storage, {
      raw,
      inputType,
      method,
      deckId,
      structureMode,
      ...(stripOuterOverride !== null
        ? { stripOuterFolder: stripOuterOverride }
        : {}),
      proofreadEnabled,
      sourceName,
      sources,
      files,
      fileMode,
      step,
      signature: previewSignature,
      questions,
      replaceKey,
    });
  }, [
    loaded,
    raw,
    inputType,
    method,
    deckId,
    structureMode,
    stripOuterOverride,
    proofreadEnabled,
    sourceName,
    sources,
    files,
    fileMode,
    step,
    previewSignature,
    questions,
    replaceKey,
    result,
    storage,
  ]);

  useEffect(() => {
    if (loaded && seed && !hasPreview && !fileMode && method === "rules") {
      const timer = setTimeout(() => void parse(), 0);
      return () => clearTimeout(timer);
    }
  }, [loaded, storage]);

  useEffect(() => {
    if (step === "preview")
      previewHeading.current?.focus({ preventScroll: true });
  }, [step]);

  function abortProofread() {
    const old = proofreadController.current;
    proofreadController.current = null;
    old?.abort();
    setProofreading(false);
    setProofreadProgress(null);
    setQuestions((items) =>
      items.map((q) =>
        q.proofreadStatus === "checking"
          ? { ...q, proofreadStatus: undefined }
          : q,
      ),
    );
  }
  function stop() {
    const old = controller.current;
    controller.current = null;
    old?.abort();
    setBusy(false);
    setProgress(0);
    abortProofread();
  }
  function close() {
    if (committing.current) return;
    stop();
    onClose();
  }

  async function runProofread(targets: ImportCandidate[]) {
    if (!data.settings.hasKey) {
      onSettings();
      return;
    }
    const eligible = targets.filter(
      (q) =>
        q.title.trim() &&
        q.title.length <= 200 &&
        q.title.length + q.answer.length <= IMPORT_LIMITS.aiChars,
    );
    if (!eligible.length) {
      setError("当前题目为空或超过单题 25000 字符的 AI 纠错上限。");
      return;
    }
    proofreadController.current?.abort();
    const next = new AbortController();
    proofreadController.current = next;
    const chunks: ImportCandidate[][] = [];
    let batch: ImportCandidate[] = [];
    let chars = 0;
    for (const item of eligible) {
      const len = item.title.length + item.answer.length;
      if (batch.length >= 6 || (batch.length > 0 && chars + len > 14_000)) {
        chunks.push(batch);
        batch = [];
        chars = 0;
      }
      batch.push(item);
      chars += len;
    }
    if (batch.length) chunks.push(batch);

    const eligibleKeys = new Set(eligible.map((q) => q.key));
    setQuestions((items) =>
      items.map((q) =>
        eligibleKeys.has(q.key)
          ? { ...q, proofreadStatus: "checking", corrections: undefined }
          : q,
      ),
    );
    setProofreading(true);
    setProofreadProgress({ current: 0, total: chunks.length });
    setError("");
    let openedIssueCard = false;
    try {
      for (const [index, chunk] of chunks.entries()) {
        next.signal.throwIfAborted();
        const response = await api<{ items: ProofreadItemResult[] }>(
          "/api/import/proofread",
          {
            questions: chunk.map(({ key, title, answer }) => ({
              key,
              title,
              answer,
            })),
          },
          { userId: data.user.id, signal: next.signal },
        );
        if (proofreadController.current !== next) return;
        const resultMap = new Map(
          response.items.map((item) => [item.key, item.corrections] as const),
        );
        let firstIssueKey: string | null = null;
        setQuestions((items) =>
          items.map((q) => {
            const found = resultMap.get(q.key);
            if (!found) return q;
            if (!firstIssueKey && found.length > 0) firstIssueKey = q.key;
            return {
              ...q,
              corrections: found,
              proofreadStatus: found.length > 0 ? "has_issues" : "clean",
            };
          }),
        );
        if (firstIssueKey && !openedIssueCard) {
          openedIssueCard = true;
          setExpandedKey(firstIssueKey);
        }
        setProofreadProgress({ current: index + 1, total: chunks.length });
      }
    } catch (e) {
      if (proofreadController.current === next && !next.signal.aborted) {
        setError(
          e instanceof Error
            ? e.message
            : "AI 纠错未能完成，已保留全部原文。",
        );
        setQuestions((items) =>
          items.map((q) =>
            q.proofreadStatus === "checking"
              ? { ...q, proofreadStatus: undefined }
              : q,
          ),
        );
      }
    } finally {
      if (proofreadController.current === next) {
        proofreadController.current = null;
        setProofreading(false);
        setProofreadProgress(null);
      }
    }
  }

  async function parse() {
    if (
      controller.current ||
      proofreadController.current ||
      !canParse ||
      reading ||
      committing.current
    )
      return;
    if ((method === "ai" || proofreadEnabled) && !data.settings.hasKey) {
      onSettings();
      return;
    }
    const materials = fileMode ? files : [{ id: "", name: sourceName, raw }];
    if (method === "ai") {
      const large = materials.find(
        (file) => file.raw.length > IMPORT_LIMITS.aiChars,
      );
      if (large) {
        setError(
          `${large.name ? `「${large.name}」` : "原文"}超过 AI 解析的 25000 字符上限，可改用自动切分。`,
        );
        return;
      }
    }
    const next = new AbortController();
    controller.current = next;
    setBusy(true);
    setError("");
    setResult(null);
    let parsedCandidates: ImportCandidate[] | null = null;
    try {
      const options = { deckId: deckId || null, inputType, method };
      const request = { userId: data.user.id, signal: next.signal };
      const inputs = materials.map((material) => {
        const batchId = createUuid();
        uncommittedBatchIdsRef.current.add(batchId);
        return {
          batchId,
          raw: material.raw,
          ...(material.name ? { sourceName: material.name } : {}),
        };
      });
      let previews: ImportPreview[];
      if (inputs.length > 1 && method !== "ai") {
        ({ previews } = await api<{ previews: ImportPreview[] }>(
          "/api/import/preview",
          { ...options, sources: inputs },
          request,
        ));
      } else {
        previews = [];
        const aiOptions = JSON.stringify(options);
        for (const [index, input] of inputs.entries()) {
          next.signal.throwIfAborted();
          setProgress(index + 1);
          const id = materials[index].id;
          if (
            method === "ai" &&
            id &&
            aiPreviews.current?.options !== aiOptions
          )
            aiPreviews.current = { options: aiOptions, items: new Map() };
          const cache =
            method === "ai" && id ? aiPreviews.current?.items : undefined;
          let preview = cache?.get(id);
          if (!preview) {
            try {
              preview = await api<ImportPreview>(
                "/api/import/preview",
                { ...options, ...input },
                request,
              );
              cache?.set(id, preview);
            } catch (error) {
              if (input.sourceName && error instanceof Error)
                throw new Error(`「${input.sourceName}」：${error.message}`);
              throw error;
            }
          }
          previews.push(preview);
          if (
            previews.reduce((total, item) => total + item.questions.length, 0) >
            IMPORT_LIMITS.questions
          )
            throw new Error("本批超过 200 道题，请分批导入。");
        }
      }
      if (controller.current !== next) return;
      const candidates = previews.flatMap(({ batchId, questions }) =>
        questions.map(({ key, title, answer, tags, duplicateMatches }) => {
          // Global Soft Dedup: non-empty exact duplicates default to unchecked (skip), user can override; blank stubs stay checked with same-folder notice.
          const defaultSkip =
            !seed?.editQuestion &&
            Boolean(answer.trim()) &&
            Boolean(duplicateMatches && duplicateMatches.length > 0);
          return {
            key,
            title,
            answer,
            tags,
            batchId,
            ...(duplicateMatches?.length ? { duplicateMatches } : {}),
            selected: !defaultSkip,
          };
        }),
      );
      setQuestions(candidates);
      if (seed?.editQuestion) {
        const matches = candidates.filter(
          (q) =>
            q.title.trim().replace(/\s+/g, " ").replace(/？/g, "?") ===
            seed
              .editQuestion!.title.trim()
              .replace(/\s+/g, " ")
              .replace(/？/g, "?"),
        );
        setReplaceKey(matches.length === 1 ? matches[0].key : "");
      }
      const nextSources = previews.map((preview, index) => ({
        batchId: preview.batchId,
        name: materials[index].name,
        warning: preview.warning,
        ...(materials[index].id ? { fileId: materials[index].id } : {}),
      }));
      setSources(nextSources);
      setPreviewSignature(signature);
      setUndo(null);
      setExpandedKey(candidates[0]?.answer.trim() ? candidates[0].key : null);
      aiPreviews.current = null;
      setStep("preview");
      parsedCandidates = candidates;
    } catch (e) {
      if (controller.current === next && !next.signal.aborted)
        setError(e instanceof Error ? e.message : "解析失败，请重试。");
    } finally {
      if (controller.current === next) {
        controller.current = null;
        setBusy(false);
        setProgress(0);
      }
    }
    if (parsedCandidates && proofreadEnabled) {
      void runProofread(parsedCandidates);
    }
  }

  async function commit() {
    if (
      !hasPreview ||
      stale ||
      !selected.length ||
      invalid ||
      proofreading ||
      committing.current
    )
      return;
    committing.current = true;
    setSaving(true);
    setError("");
    try {
      const batches = sources
        .map((source) => {
          const placement = folderPlan?.placements.get(source.batchId);
          const relativeFolderPath =
            !seed?.editQuestion &&
            structureMode === "preserve" &&
            placement?.relativeSegments.length
              ? placement.relativeSegments
              : undefined;
          return {
            batchId: source.batchId,
            ...(relativeFolderPath ? { relativeFolderPath } : {}),
            questions: selected
              .filter((q) => q.batchId === source.batchId)
              .map(({ key, title, answer, tags }) => ({
                key,
                title,
                answer,
                tags:
                  key === replaceKey && seed?.editQuestion
                    ? seed.editQuestion.tags
                    : tags,
              })),
          };
        })
        .filter((batch) => batch.questions.length);

      // Any selected candidate that had a duplicate match is explicitly overridden by user -> pass in forceIncludeKeys.
      const forceIncludeKeys = selected
        .filter((q) => (q.duplicateMatches?.length ?? 0) > 0)
        .map((q) => q.key);

      const saved = await mutate("/api/import/commit", {
        ...(batches.length === 1 ? batches[0] : { batches }),
        targetFolderId: deckId || null,
        ...(forceIncludeKeys.length ? { forceIncludeKeys } : {}),
        ...(replaceKey && seed?.editQuestion
          ? {
              replace: {
                id: seed.editQuestion.id,
                key: replaceKey,
                expectedRevision: seed.editQuestion.revision,
                major: seed.editQuestion.major,
              },
            }
          : {}),
      });
      if (saved) {
        const committedIds = new Set(batches.map((b) => b.batchId));
        for (const id of committedIds) uncommittedBatchIdsRef.current.delete(id);
        const leftoverIds = Array.from(uncommittedBatchIdsRef.current).filter(
          (id) => !committedIds.has(id),
        );
        if (leftoverIds.length) flushDiscard(leftoverIds);
        setResult({
          added: Number(saved.added),
          duplicates: Number(saved.duplicates),
          updated: Number(saved.updated ?? 0),
          createdFolders: Number(saved.createdFolders ?? 0),
          reusedFolders: Number(saved.reusedFolders ?? 0),
          questionIds: Array.isArray(saved.questionIds)
            ? saved.questionIds.filter((id): id is string => typeof id === "string")
            : [],
        });
        const remainingText = fileMode ? raw : "";
        const remainingFiles = fileMode ? [] : files;
        writeDraft(
          storage,
          remainingText.trim() || remainingFiles.length
            ? {
                raw: remainingText,
                files: remainingFiles,
                fileMode: !!remainingFiles.length,
                sourceName: fileMode ? sourceName : "",
                inputType,
                method,
                deckId,
                step: "source",
                signature: "",
                questions: [],
              }
            : null,
        );
        onImported?.();
      } else {
        setError("本次未能保存，预览和草稿已保留。");
      }
    } finally {
      committing.current = false;
      setSaving(false);
    }
  }

  function change(key: string, patch: Partial<ImportCandidate>) {
    if (patch.selected === false && key === replaceKey) setReplaceKey("");
    setQuestions((items) =>
      items.map((q) => (q.key === key ? { ...q, ...patch } : q)),
    );
  }
  function rememberPreview() {
    setUndo({
      questions,
      sources,
      files,
      fileMode,
      previewSignature,
      replaceKey,
      expandedKey,
    });
  }
  function resetPreview() {
    setSources([]);
    setQuestions([]);
    setPreviewSignature("");
    setUndo(null);
    setExpandedKey(null);
    setReplaceKey("");
    setStep("source");
  }
  async function discardPreview() {
    if (locked) return;
    const ids = [
      ...new Set(
        [
          ...Array.from(uncommittedBatchIdsRef.current),
          ...sources.map((s) => s.batchId),
        ].filter(Boolean),
      ),
    ];
    if (ids.length) {
      setDiscarding(true);
      setError("");
      try {
        await discardImportPreviewBatches(ids, data.user.id);
        for (const id of ids) uncommittedBatchIdsRef.current.delete(id);
      } catch (err) {
        setError(
          err instanceof Error
            ? `清空未保存内容失败：${err.message}`
            : "清空未保存内容失败，请重试。",
        );
        return;
      } finally {
        setDiscarding(false);
      }
    }
    aiPreviews.current = null;
    if (fileMode || sources.some((s) => s.fileId || s.name)) {
      setFiles([]);
      setFileMode(false);
    } else {
      setRaw("");
      setSourceName("");
    }
    resetPreview();
  }
  function matchesOptions(sig: string) {
    try {
      const parsed = JSON.parse(sig) as unknown[];
      return (
        Array.isArray(parsed) &&
        parsed[0] === "files" &&
        parsed[2] === inputType &&
        parsed[3] === method
      );
    } catch {
      return false;
    }
  }
  function removeSource(batchId: string) {
    const target = sources.find((s) => s.batchId === batchId);
    if (!target) return;
    rememberPreview();
    const remainingSources = sources.filter((s) => s.batchId !== batchId);
    const remainingQuestions = questions.filter((q) => q.batchId !== batchId);
    const remainingFiles = files.filter(
      (f) => f.id !== target.fileId && (!target.name || f.name !== target.name),
    );
    if (replaceKey && !remainingQuestions.some((q) => q.key === replaceKey))
      setReplaceKey("");
    if (expandedKey && !remainingQuestions.some((q) => q.key === expandedKey))
      setExpandedKey(remainingQuestions[0]?.key ?? null);
    setSources(remainingSources);
    setQuestions(remainingQuestions);
    setFiles(remainingFiles);
    if (!remainingFiles.length) setFileMode(false);
    if (!remainingSources.length) {
      setPreviewSignature("");
    } else if (
      fileMode &&
      matchesOptions(previewSignature) &&
      remainingFiles.every((f) =>
        remainingSources.some(
          (s) => s.fileId === f.id || (s.name && s.name === f.name),
        ),
      )
    ) {
      setPreviewSignature(
        JSON.stringify([
          "files",
          remainingFiles.map((file) => file.id),
          inputType,
          method,
        ]),
      );
    }
  }
  function remove(index: number) {
    const removed = questions[index];
    if (!removed) return;
    if (removed.key === replaceKey) setReplaceKey("");
    rememberPreview();
    const remaining = questions.filter((_, i) => i !== index);
    if (removed.key === expandedKey)
      setExpandedKey(
        remaining[Math.min(index, remaining.length - 1)]?.key ?? null,
      );
    setQuestions(remaining);
    const hasMoreInBatch = remaining.some((q) => q.batchId === removed.batchId);
    if (!hasMoreInBatch) {
      const target = sources.find((s) => s.batchId === removed.batchId);
      if (target && (target.fileId || target.name)) {
        const remainingSources = sources.filter(
          (s) => s.batchId !== removed.batchId,
        );
        const remainingFiles = files.filter(
          (f) =>
            f.id !== target.fileId && (!target.name || f.name !== target.name),
        );
        setSources(remainingSources);
        setFiles(remainingFiles);
        if (!remainingFiles.length) setFileMode(false);
        if (!remainingSources.length) {
          setPreviewSignature("");
        } else if (
          fileMode &&
          matchesOptions(previewSignature) &&
          remainingFiles.every((f) =>
            remainingSources.some(
              (s) => s.fileId === f.id || (s.name && s.name === f.name),
            ),
          )
        ) {
          setPreviewSignature(
            JSON.stringify([
              "files",
              remainingFiles.map((file) => file.id),
              inputType,
              method,
            ]),
          );
        }
      }
    }
  }
  function merge(index: number) {
    if (index < 1) return;
    const previous = questions[index - 1],
      current = questions[index];
    if (previous.batchId !== current.batchId) return;
    const title =
      inputType === "questions" && !previous.answer && !current.answer
        ? `${previous.title}；${current.title}`
        : previous.title;
    if (title.length > 200) {
      setError("合并后的题目超过 200 字，请先调整标题。");
      return;
    }
    if (current.key === replaceKey) setReplaceKey(previous.key);
    rememberPreview();
    if (expandedKey === current.key) setExpandedKey(previous.key);
    setQuestions((items) =>
      items.flatMap((q, i) =>
        i === index
          ? []
          : i === index - 1
            ? [
                {
                  ...q,
                  title,
                  selected: q.selected || current.selected,
                  answer:
                    inputType === "questions" &&
                    !previous.answer &&
                    !current.answer
                      ? ""
                      : `${q.answer}\n\n## ${current.title}\n\n${current.answer}`,
                },
              ]
            : [q],
      ),
    );
  }
  function addQuestion() {
    const source =
      questions.find((q) => q.key === expandedKey)?.batchId ??
      sources.at(-1)?.batchId;
    if (!source) return;
    rememberPreview();
    const key = createUuid();
    const sourcePosition = sources.findIndex((item) => item.batchId === source);
    const laterSources = new Set(
      sources.slice(sourcePosition + 1).map((item) => item.batchId),
    );
    const nextGroup = questions.findIndex((item) =>
      laterSources.has(item.batchId),
    );
    const index = nextGroup < 0 ? questions.length : nextGroup;
    setQuestions([
      ...questions.slice(0, index),
      { key, title: "", answer: "", tags: [], selected: true, batchId: source },
      ...questions.slice(index),
    ]);
    setExpandedKey(key);
    requestAnimationFrame(() => {
      document
        .getElementById(`import-card-${key}`)
        ?.scrollIntoView({ block: "nearest" });
    });
  }

  const locked =
    busy || proofreading || reading || saving || discarding || !!result;
  const parseLabel = hasPreview ? "重新解析" : "解析并预览";
  const importedIds = new Set(result?.questionIds);
  const importedQuestions = result
    ? data.questions.filter((q) => q.isOwner && importedIds.has(q.id))
    : [];
  const hasMissingResults =
    !!result && result.added + result.updated > 0 && !importedQuestions.length;
  const toInbox = importedQuestions.length
    ? importedQuestions.every((q) => !q.answer.trim())
    : hasMissingResults && selected.every((q) => !q.answer.trim());
  const allSelected =
    questions.length > 0 && selected.length === questions.length;
  const proofreadPendingTotal = questions.reduce(
    (sum, q) =>
      sum + (q.corrections?.filter((c) => c.status === "pending").length ?? 0),
    0,
  );

  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (!value) close();
      }}
      title={seed?.editQuestion ? "预览题目切分" : "导入资料"}
      className="import-workflow"
    >
      {!result && <div className="import-step-bar">
        <div className="import-steps" role="group" aria-label="导入步骤">
          <button
            type="button"
            aria-pressed={step === "source"}
            disabled={locked}
            onClick={() => setStep("source")}
          >
            <FileText size={16} /> 原文资料
          </button>
          <button
            type="button"
            aria-pressed={step === "preview"}
            disabled={!hasPreview || locked}
            onClick={() => setStep("preview")}
          >
            <ListChecks size={16} /> 解析预览
          </button>
        </div>
        {step === "preview" && (
          <p className="import-destination">
            导入到 <strong title={destination}>{destination}</strong>
          </p>
        )}
      </div>}

      {result ? (
        <section className="import-stage" aria-labelledby="import-results-heading">
          <h3 id="import-results-heading">本次入库</h3>
          {importedQuestions.length ? (
            <ul className="import-receipt-list">
              {importedQuestions.map((question) => (
                <li key={question.id}>
                  <button type="button" className="import-receipt-item" onClick={() => {
                    close();
                    onOpenQuestion(question, importedQuestions.map(({ id }) => id));
                  }}>
                    <span><strong>{question.title}</strong>
                      <small>{question.folderPath || ROOT_FOLDER_LABEL}</small>
                    </span>
                    <ArrowRight size={15} />
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">{hasMissingResults ? "可打开目标文件夹查看。" : "这批没有新增或更新的题目。"}</p>
          )}
        </section>
      ) : step === "source" ? (
        <section
          className="import-stage import-source-stage"
          aria-label="原文资料"
        >
          <div className="import-source-options">
            <div className="import-choice" role="tablist" aria-label="资料内容">
              {(
                [
                  ["qa", "题目与答案"],
                  ["questions", "只有题目"],
                ] as const
              ).map(([id, label]) => (
                <button
                  type="button"
                  role="tab"
                  aria-selected={inputType === id}
                  key={id}
                  disabled={locked}
                  onClick={() => {
                    setInputType(id);
                    if (id === "questions" && method === "whole")
                      setMethod("rules");
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="import-choice" role="group" aria-label="解析方式">
              {(
                [
                  ["rules", "自动切分"],
                  ["ai", "AI 解析"],
                  ...(inputType === "qa" ? [["whole", "整篇保留"]] : []),
                ] as [ImportMethod, string][]
              ).map(([id, label]) => (
                <button
                  type="button"
                  key={id}
                  aria-pressed={method === id}
                  disabled={locked}
                  onClick={() => setMethod(id)}
                >
                  {id === "ai" && <Sparkles size={14} />} {label}
                </button>
              ))}
            </div>
            <label
              className="import-proofread-switch"
              title="开启后由 AI 仅检查客观错别字、术语与概念硬伤，不直接修改原文，以 Diff 对照形式交由你决定"
            >
              <input
                type="checkbox"
                role="switch"
                {...({ switch: "" } as Record<string, string>)}
                aria-label="AI 纠错"
                checked={proofreadEnabled}
                disabled={locked}
                onChange={(event) => setProofreadEnabled(event.target.checked)}
              />
              <span>
                <Sparkles size={14} aria-hidden="true" />
                AI 纠错
              </span>
            </label>
            <div className="field import-destination-field">
              <label htmlFor={sourceFolderFieldId}>导入到文件夹</label>
              <DeckFolderPickerField
                id={sourceFolderFieldId}
                ariaLabel="导入到文件夹"
                decks={data.decks}
                mutate={mutate}
                value={deckId || null}
                onChange={(id) => setDeckId(id ?? "")}
                rootLabel={ROOT_FOLDER_LABEL}
                disabled={locked}
              />
            </div>
          </div>

          <ImportSourceInput
            raw={raw}
            onRawChange={(value) => {
              setRaw(value);
              setSourceName("");
              setError("");
              if (!value.trim() && !files.length && hasPreview) resetPreview();
            }}
            files={files}
            onFilesChange={(nextFiles) => {
              setError("");
              setStripOuterOverride(null);
              if (!nextFiles.length) {
                setFiles([]);
                if (fileMode) setFileMode(false);
                if (
                  hasPreview &&
                  (sources.some((s) => s.fileId || s.name) || !raw.trim())
                )
                  resetPreview();
                return;
              }
              if (hasPreview && nextFiles.length < files.length) {
                const nextIds = new Set(nextFiles.map((file) => file.id));
                const nextNames = new Set(nextFiles.map((file) => file.name));
                const matchedSources = sources.filter(
                  (source) =>
                    (source.fileId && nextIds.has(source.fileId)) ||
                    (source.name && nextNames.has(source.name)),
                );
                const allRemainingParsed = nextFiles.every((file) =>
                  matchedSources.some(
                    (source) =>
                      source.fileId === file.id ||
                      (source.name && source.name === file.name),
                  ),
                );
                if (allRemainingParsed && matchedSources.length) {
                  const keptBatchIds = new Set(
                    matchedSources.map((source) => source.batchId),
                  );
                  const remainingQuestions = questions.filter((q) =>
                    keptBatchIds.has(q.batchId),
                  );
                  setSources(matchedSources);
                  setQuestions(remainingQuestions);
                  if (
                    replaceKey &&
                    !remainingQuestions.some((q) => q.key === replaceKey)
                  )
                    setReplaceKey("");
                  if (
                    expandedKey &&
                    !remainingQuestions.some((q) => q.key === expandedKey)
                  )
                    setExpandedKey(remainingQuestions[0]?.key ?? null);
                  setUndo(null);
                  if (fileMode && matchesOptions(previewSignature)) {
                    setPreviewSignature(
                      JSON.stringify([
                        "files",
                        nextFiles.map((file) => file.id),
                        inputType,
                        method,
                      ]),
                    );
                  }
                }
              }
              setFiles(nextFiles);
            }}
            fileMode={fileMode}
            onModeChange={(value) => {
              setFileMode(value);
              setError("");
            }}
            onReadingChange={setReading}
            questionsOnly={inputType === "questions"}
            disabled={locked}
          />
          {fileMode &&
            method === "ai" &&
            files.length > 1 &&
            data.settings.hasKey && (
              <p className="import-file-notice">
                AI 将逐个解析 {files.length} 个文件。
              </p>
            )}
        </section>
      ) : (
        <section
          className="import-stage import-preview-stage"
          aria-label="解析结果"
          aria-busy={busy || proofreading || saving || discarding}
        >
          <div className="import-review-header">
            <h2 ref={previewHeading} tabIndex={-1}>
              {questions.length} 条解析结果
              {duplicateDetectedCount > 0 && (
                <small className="import-review-dup-badge">
                  · {duplicateDetectedCount} 条重复
                </small>
              )}
              {proofreadPendingTotal > 0 && (
                <small className="import-review-proofread-badge">
                  · {proofreadPendingTotal} 处待确认纠错
                </small>
              )}
            </h2>
            <div>
              {!result && hasPreview && questions.length > 0 && !stale && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={locked}
                  onClick={() => void runProofread(questions)}
                >
                  <Sparkles size={14} /> AI 纠错核查
                </Button>
              )}
              {undo && !result && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={locked}
                  onClick={() => {
                    setQuestions(undo.questions);
                    setSources(undo.sources);
                    setFiles(undo.files);
                    setFileMode(undo.fileMode);
                    setPreviewSignature(undo.previewSignature);
                    setReplaceKey(undo.replaceKey);
                    setExpandedKey(undo.expandedKey);
                    setUndo(null);
                  }}
                >
                  <RotateCcw size={14} /> 撤销
                </Button>
              )}
              {!result && questions.length > 1 && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={locked}
                  onClick={() => {
                    const nextSelected = !allSelected;
                    if (!nextSelected && replaceKey) setReplaceKey("");
                    setQuestions((items) =>
                      items.map((q) => ({ ...q, selected: nextSelected })),
                    );
                  }}
                >
                  {allSelected ? "取消全选" : "全选"}
                </Button>
              )}
              {hasPreview &&
                !result &&
                questions.length < IMPORT_LIMITS.questions && (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={locked || stale}
                    onClick={addQuestion}
                  >
                    <Plus size={15} /> 添加题目
                  </Button>
                )}
              {!result && hasPreview && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="danger-text"
                  disabled={locked}
                  onClick={() => void discardPreview()}
                >
                  {discarding ? (
                    <Loader2 size={14} className="spin" />
                  ) : (
                    <Trash2 size={14} />
                  )}{" "}
                  清空预览
                </Button>
              )}
            </div>
          </div>

          {stale && (
            <p className="import-notice">
              <span>原文或解析方式已改变，请重新解析后保存。</span>
              <button
                type="button"
                className="text-button danger-text"
                disabled={locked}
                onClick={() => void discardPreview()}
              >
                {discarding ? "正在清空…" : "清空未保存内容"}
              </button>
            </p>
          )}
          {!stale && overBatch && (
            <p className="import-notice">
              选中的资料超过 15 万字符，请减少本次确认的条目。
            </p>
          )}

          {!result && hasPreview && !stale && !seed?.editQuestion && (
            <div className="import-folder-plan-card">
              <div className="import-folder-plan-bar">
                <div className="field import-destination-field">
                  <label htmlFor={previewFolderFieldId}>目标文件夹</label>
                  <DeckFolderPickerField
                    id={previewFolderFieldId}
                    ariaLabel="预览目标文件夹"
                    decks={data.decks}
                    mutate={mutate}
                    value={deckId || null}
                    onChange={(id) => setDeckId(id ?? "")}
                    rootLabel={ROOT_FOLDER_LABEL}
                    disabled={locked}
                  />
                </div>

                {hasNestedPaths && (
                  <div
                    className="import-choice"
                    role="group"
                    aria-label="本地目录处理方式"
                  >
                    <button
                      type="button"
                      aria-pressed={structureMode === "preserve"}
                      disabled={locked}
                      onClick={() => setStructureMode("preserve")}
                    >
                      保留原有目录结构
                    </button>
                    <button
                      type="button"
                      aria-pressed={structureMode === "flatten"}
                      disabled={locked}
                      onClick={() => setStructureMode("flatten")}
                    >
                      全部放到当前位置
                    </button>
                  </div>
                )}
              </div>

              {hasNestedPaths &&
                structureMode === "preserve" &&
                folderPlan && (
                  <div className="import-virtual-plan">
                    <div className="import-virtual-plan-head">
                      <span className="small">
                        虚拟目录预览（取消导入不会产生任何空文件夹）：
                        {folderPlan.foldersToCreate > 0 && (
                          <strong> 将新建 {folderPlan.foldersToCreate} 个</strong>
                        )}
                        {folderPlan.foldersToReuse > 0 && (
                          <span>
                            {folderPlan.foldersToCreate > 0 ? "，" : " "}
                            沿用已有 {folderPlan.foldersToReuse} 个
                          </span>
                        )}
                        {folderPlan.foldersToCreate === 0 &&
                          folderPlan.foldersToReuse === 0 && (
                            <span> 直接存入「{destination}」</span>
                          )}
                      </span>
                      {folderPlan.commonOuterFolder && (
                        <label className="checkbox-inline">
                          <input
                            type="checkbox"
                            checked={effectiveStripOuter}
                            disabled={locked}
                            onChange={(e) =>
                              setStripOuterOverride(e.target.checked)
                            }
                          />
                          <span>
                            剥离外层目录「{folderPlan.commonOuterFolder}」
                          </span>
                        </label>
                      )}
                    </div>
                    {folderPlan.tree.length > 0 && (
                      <VirtualFolderTree nodes={folderPlan.tree} />
                    )}
                    {folderPlanErrors.length > 0 && (
                      <div className="conflict-box" role="alert">
                        <div className="conflict-box-head">
                          <AlertTriangle size={14} />
                          <strong>部分目录无法按当前结构导入</strong>
                        </div>
                        <ul className="small muted">
                          {folderPlanErrors.slice(0, 4).map((msg, i) => (
                            <li key={i}>{msg}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                )}
            </div>
          )}

          {seed?.editQuestion && !!questions.length && !result && (
            <label className="field import-replace-field">
              当前题的处理
              <select
                aria-label="当前题的处理"
                value={replaceKey}
                disabled={busy || saving || stale}
                onChange={(e) => {
                  setReplaceKey(e.target.value);
                  if (e.target.value)
                    change(e.target.value, { selected: true });
                }}
              >
                <option value="">保留当前题，全部新增</option>
                {questions.map((q, i) => (
                  <option key={q.key} value={q.key}>
                    用第 {i + 1} 题更新当前题：{q.title}
                  </option>
                ))}
              </select>
            </label>
          )}
          {!questions.length && (
            <p className="import-list-empty">
              <span>
                暂无可入库题目：未检测到标题格式或已全部移除，可返回调整原文或切换解析方式。
              </span>
              <button
                type="button"
                className="text-button"
                onClick={() => setStep("source")}
              >
                返回原文资料
              </button>
            </p>
          )}

          {sources.map((source) => {
            const items = questions.flatMap((q, index) =>
              q.batchId === source.batchId ? [{ q, index }] : [],
            );
            if (!items.length) return null;
            const placement = folderPlan?.placements.get(source.batchId);
            return (
              <section
                className="import-review-group"
                key={source.batchId}
                aria-label={source.name || undefined}
              >
                {source.name && (
                  <h3>
                    <FileText size={15} aria-hidden="true" />
                    <span>{source.name}</span>
                    {placement && (
                      <small className="import-source-dest">
                        → {placement.displayPath}
                      </small>
                    )}
                    <span>{items.length} 道</span>
                    {!result && (
                      <button
                        type="button"
                        className="text-button import-remove-source danger-text"
                        disabled={locked}
                        aria-label={`移除文件 ${source.name}`}
                        onClick={() => removeSource(source.batchId)}
                      >
                        移除此文件
                      </button>
                    )}
                  </h3>
                )}
                {source.warning && (
                  <p className="import-notice">{source.warning}</p>
                )}
                <div className="import-review-list">
                  {items.map(({ q, index }) => (
                    <ImportPreviewCard
                      key={q.key}
                      item={q}
                      index={index}
                      expanded={expandedKey === q.key}
                      replacing={replaceKey === q.key}
                      disabled={locked}
                      onToggle={() =>
                        setExpandedKey(expandedKey === q.key ? null : q.key)
                      }
                      onChange={(patch) => change(q.key, patch)}
                      onMerge={
                        questions[index - 1]?.batchId === q.batchId
                          ? () => merge(index)
                          : undefined
                      }
                      onRemove={() => remove(index)}
                    />
                  ))}
                </div>
              </section>
            );
          })}
        </section>
      )}
      {error && (
        <p className="form-error import-error" role="alert">
          {error}
        </p>
      )}
      {step === "source" &&
        (method === "ai" || proofreadEnabled) &&
        !data.settings.hasKey && (
          <p className="import-notice">
            先配置自己的 AI 连接。
            <button className="text-button" onClick={onSettings}>
              去配置
            </button>
          </p>
        )}
      <div className="dialog-footer import-footer">
        {result ? (
          <>
            <p className="import-receipt" role="status">
              <Check size={17} />
              <span>
                {result.updated
                  ? `已更新 ${result.updated} 道，新增 ${result.added} 道题`
                  : `已入库 ${result.added} 道题`}
                {result.createdFolders
                  ? `，新建 ${result.createdFolders} 个文件夹`
                  : ""}
                {result.reusedFolders
                  ? `，沿用 ${result.reusedFolders} 个文件夹`
                  : ""}
                {result.duplicates
                  ? `，跳过 ${result.duplicates} 道重复内容`
                  : ""}
              </span>
            </p>
            <Button
              onClick={() => {
                close();
                if (toInbox) onInbox();
                else if (hasMissingResults) onView(deckId || null);
              }}
            >
              {toInbox ? "去补答案" : hasMissingResults ? "查看目标文件夹" : "完成"}
              {toInbox || hasMissingResults ? <ArrowRight size={15} /> : <Check size={15} />}
            </Button>
          </>
        ) : (
          <>
            {(busy || proofreading) && (
              <span className="import-progress" role="status">
                <Loader2 size={15} className="spin" />
                {proofreading
                  ? `正在 AI 纠错${proofreadProgress && proofreadProgress.total > 1 ? ` ${proofreadProgress.current} / ${proofreadProgress.total}` : ""}`
                  : `正在解析${fileMode && method === "ai" && files.length > 1 && progress > 0 ? ` ${progress} / ${files.length}` : ""}`}
              </span>
            )}
            {busy ? (
              <Button variant="outline" onClick={stop}>
                停止解析
              </Button>
            ) : proofreading ? (
              <Button variant="outline" onClick={abortProofread}>
                停止纠错
              </Button>
            ) : (
              (step === "source" || stale) && (
                <Button
                  variant={step === "source" ? "default" : "outline"}
                  disabled={!canParse || saving || reading}
                  onClick={() => void parse()}
                >
                  {method === "ai" ? (
                    <Sparkles size={15} />
                  ) : (
                    <ListChecks size={15} />
                  )}{" "}
                  {parseLabel}
                </Button>
              )
            )}
            {step === "preview" && (
              <Button
                disabled={
                  !hasPreview ||
                  stale ||
                  !selected.length ||
                  invalid ||
                  busy ||
                  proofreading ||
                  saving ||
                  discarding
                }
                onClick={() => void commit()}
              >
                {saving ? (
                  <Loader2 size={15} className="spin" />
                ) : (
                  <Check size={15} />
                )}
                {replaceKey ? "确认保存" : "确认入库"} {selected.length} 条
              </Button>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}
