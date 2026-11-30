import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "@/db";
import { conversations, messages, studyCards } from "@/db/schema";
import {
  MAX_CONCEPTS,
  normalizeConceptAliases,
  normalizeConceptKey,
} from "@/lib/concepts";
import type {
  ChatConceptApproval,
  ChatConceptChange,
  ChatConceptDecision,
  ChatConceptFields,
  ConceptView,
} from "@/lib/types";
import type { ProviderTool } from "./ai";
import {
  conceptAliasesSchema,
  conceptDefinitionSchema,
  conceptFolderIdSchema,
  conceptIdSchema,
  conceptTermSchema,
} from "./concept-fields";
import {
  createConcept,
  deleteConcept,
  editConcept,
  formatServerConceptFolderPath,
  linkedConceptAnnotationFilter,
  loadUserConceptSnapshotInTx,
} from "./concepts";
import { AppError } from "./errors";
import { lockUserTree, type DbTx } from "./folders";

const MAX_CHANGES = 8;
const proposalSchema = z.strictObject({
  changes: z
    .array(
      z.discriminatedUnion("action", [
        z.strictObject({
          action: z.literal("create"),
          term: conceptTermSchema,
          definition: conceptDefinitionSchema,
          aliases: conceptAliasesSchema.optional(),
          folderId: conceptFolderIdSchema.nullable().optional(),
        }),
        z.strictObject({
          action: z.literal("edit"),
          id: conceptIdSchema,
          term: conceptTermSchema.optional(),
          definition: conceptDefinitionSchema.optional(),
          aliases: conceptAliasesSchema.optional(),
          folderId: conceptFolderIdSchema.nullable().optional(),
        }),
        z.strictObject({ action: z.literal("delete"), id: conceptIdSchema }),
      ]),
    )
    .min(1)
    .max(MAX_CHANGES),
});

export const conceptProposalTool: ProviderTool = {
  type: "function",
  function: {
    name: "propose_concept_changes",
    description:
      "提交概念变更供用户审批。一次提交一组，允许新增、修改、移动（edit + folderId）和删除。只生成预览，用户批准后才执行。",
    parameters: {
      type: "object",
      required: ["changes"],
      properties: {
        changes: {
          type: "array",
          minItems: 1,
          maxItems: MAX_CHANGES,
          items: {
            type: "object",
            required: ["action"],
            properties: {
              action: { type: "string", enum: ["create", "edit", "delete"] },
              id: {
                type: "string",
                description: "修改或删除时填写检索结果中的概念 ID。",
              },
              term: {
                type: "string",
                description: "名称。新增时必填，修改时只填写需要改动的字段。",
              },
              definition: {
                type: "string",
                description: "完整释义。新增时必填。修改前先读取原释义。",
              },
              aliases: {
                type: "array",
                items: { type: "string" },
                description: "完整别名列表。",
              },
              folderId: {
                type: ["string", "null"],
                description:
                  "检索得到的目标概念文件夹 ID，null 移到根目录。省略时修改保留原位置，新增放在当前概念文件夹。",
              },
            },
          },
        },
      },
    },
  },
};

function fieldSnapshot(concept: ConceptView) {
  const { term, definition, aliases, folderId, folderPath, updatedAt } =
    concept;
  return { term, definition, aliases, folderId, folderPath, updatedAt };
}

function sameFields(a: ChatConceptFields, b: ChatConceptFields) {
  return (
    a.term === b.term &&
    a.definition === b.definition &&
    a.folderId === b.folderId &&
    a.folderPath === b.folderPath &&
    JSON.stringify(a.aliases) === JSON.stringify(b.aliases)
  );
}

function affectsAnnotations(change: ChatConceptChange) {
  return (
    change.action === "delete" ||
    (change.action === "edit" &&
      change.before.definition !== change.after.definition)
  );
}

async function annotationSnapshot(
  tx: DbTx,
  userId: string,
  changes: ChatConceptChange[],
  lockRows = false,
) {
  const signatures = new Map<string, string[]>();
  for (const change of changes) {
    if (change.action !== "create" && affectsAnnotations(change))
      signatures.set(change.id, []);
  }
  if (signatures.size) {
    const query = tx
      .select({
        questionId: studyCards.questionId,
        annotations: studyCards.annotations,
      })
      .from(studyCards)
      .where(
        and(
          eq(studyCards.userId, userId),
          linkedConceptAnnotationFilter([...signatures.keys()]),
        ),
      )
      .orderBy(studyCards.questionId);
    const cards = await (lockRows ? query.for("update") : query);
    for (const card of cards) {
      for (const item of card.annotations ?? []) {
        if (item.conceptId)
          signatures
            .get(item.conceptId)
            ?.push(JSON.stringify([card.questionId, item.id, item.updatedAt]));
      }
    }
  }
  return new Map(
    [...signatures].map(([id, versions]) => [
      id,
      {
        count: versions.length,
        digest: createHash("sha256")
          .update(JSON.stringify(versions.sort()))
          .digest("hex"),
      },
    ]),
  );
}

function checkProposedNames(
  changes: ChatConceptChange[],
  current: ConceptView[],
) {
  const names = new Map(
    current.map((concept) => [concept.normalizedKey, concept.id]),
  );
  const proposed = new Set<string>();
  let finalCount = current.length;
  for (const change of changes) {
    if (change.action === "delete") {
      finalCount--;
      continue;
    }
    if (change.action === "create") finalCount++;
    const key = normalizeConceptKey(change.after.term);
    if (!key) throw new AppError(400, "概念名称不能为空或仅包含分隔符号。");
    const existingId = names.get(key);
    if (
      proposed.has(key) ||
      (existingId && (change.action === "create" || existingId !== change.id))
    ) {
      throw new AppError(
        409,
        `概念「${change.after.term}」已存在或在本提案中重复。`,
        "CONCEPT_EXISTS",
      );
    }
    proposed.add(key);
  }
  if (finalCount > MAX_CONCEPTS)
    throw new AppError(400, `概念库最多保存 ${MAX_CONCEPTS} 条概念。`);
}

export async function prepareConceptApproval(
  userId: string,
  rawArgs: string,
  currentFolderId: string | null = null,
): Promise<ChatConceptApproval> {
  let raw: unknown;
  try {
    if (rawArgs.length <= 256_000) raw = JSON.parse(rawArgs);
  } catch {
    throw new AppError(400, "概念变更参数无效。请提交完整的 JSON 对象。");
  }
  const parsed = proposalSchema.safeParse(raw);
  if (!parsed.success)
    throw new AppError(
      400,
      `概念变更参数无效。每份提案包含 1 至 ${MAX_CHANGES} 项。`,
    );

  return (await getDb()).transaction(async (tx) => {
    await lockUserTree(tx, userId);
    const snapshot = await loadUserConceptSnapshotInTx(tx, userId);
    const folders = new Map(
      snapshot.conceptFolders.map((folder) => [folder.id, folder]),
    );
    const byId = new Map(
      snapshot.concepts.map((concept) => [concept.id, concept]),
    );
    const seen = new Set<string>();
    const changes: ChatConceptChange[] = [];
    function preview(
      term: string,
      definition: string,
      aliases: string[],
      folderId: string | null,
    ): ChatConceptFields {
      if (folderId && !folders.has(folderId))
        throw new AppError(404, "目标概念文件夹不存在。");
      return {
        term,
        definition,
        aliases: normalizeConceptAliases(aliases, term),
        folderId,
        folderPath: formatServerConceptFolderPath(folders, folderId),
      };
    }
    for (const change of parsed.data.changes) {
      if (change.action === "create") {
        changes.push({
          action: "create",
          after: preview(
            change.term,
            change.definition,
            change.aliases ?? [],
            change.folderId === undefined ? currentFolderId : change.folderId,
          ),
        });
        continue;
      }
      const concept = byId.get(change.id);
      if (!concept)
        throw new AppError(404, "概念不存在，请先查询准确的概念 ID。");
      if (seen.has(change.id))
        throw new AppError(
          400,
          "同一个概念只能在一份提案中修改一次。请合并变更字段。",
        );
      seen.add(change.id);
      const before = fieldSnapshot(concept);
      if (change.action === "delete") {
        changes.push({ action: "delete", id: change.id, before });
      } else {
        const after = preview(
          change.term ?? before.term,
          change.definition ?? before.definition,
          change.aliases ?? before.aliases,
          change.folderId === undefined ? before.folderId : change.folderId,
        );
        if (!sameFields(before, after))
          changes.push({ action: "edit", id: change.id, before, after });
      }
    }
    if (!changes.length)
      throw new AppError(400, "这份建议和现有概念一致，无需审批。");
    checkProposedNames(changes, snapshot.concepts);
    const annotations = await annotationSnapshot(tx, userId, changes);
    for (const change of changes) {
      if (change.action !== "create")
        change.annotations = annotations.get(change.id);
    }
    return { status: "pending", changes };
  });
}

export async function decideConceptApproval(
  userId: string,
  messageId: string,
  decision: ChatConceptDecision,
): Promise<ChatConceptApproval> {
  return (await getDb()).transaction(async (tx) => {
    // 概念变更和审批结果一起提交。用户树锁同时串行化手工编辑和重复审批。
    await lockUserTree(tx, userId);
    const [saved] = await tx
      .select({ meta: messages.meta })
      .from(messages)
      .innerJoin(conversations, eq(messages.conversationId, conversations.id))
      .where(
        and(
          eq(messages.id, messageId),
          eq(messages.role, "assistant"),
          eq(conversations.userId, userId),
          eq(conversations.scope, "workspace"),
        ),
      );
    const approval = saved?.meta?.conceptApproval;
    if (!approval) throw new AppError(404, "找不到这份概念变更提案。");
    const status = decision === "approve" ? "applied" : "rejected";
    if (approval.status === status) return approval;
    if (approval.status !== "pending")
      throw new AppError(
        409,
        "这份提案已经处理。",
        "CONCEPT_APPROVAL_RESOLVED",
      );

    if (decision === "approve") {
      const snapshot = await loadUserConceptSnapshotInTx(tx, userId);
      const byId = new Map(
        snapshot.concepts.map((concept) => [concept.id, concept]),
      );
      const folders = new Map(
        snapshot.conceptFolders.map((folder) => [folder.id, folder]),
      );
      const annotations = await annotationSnapshot(
        tx,
        userId,
        approval.changes,
        true,
      );
      const stale = () =>
        new AppError(
          409,
          "概念、文件夹或关联批注已变化。请让 AI 基于最新内容重新生成提案。",
          "CONCEPT_APPROVAL_STALE",
        );
      for (const change of approval.changes) {
        if (change.action !== "create") {
          const current = byId.get(change.id);
          if (
            !current ||
            current.updatedAt !== change.before.updatedAt ||
            !sameFields(current, change.before) ||
            annotations.get(change.id)?.digest !== change.annotations?.digest
          )
            throw stale();
        }
        if (change.action !== "delete") {
          const { folderId, folderPath } = change.after;
          if (
            (folderId && !folders.has(folderId)) ||
            formatServerConceptFolderPath(folders, folderId) !== folderPath
          )
            throw stale();
        }
      }
      checkProposedNames(approval.changes, snapshot.concepts);
      for (const change of approval.changes) {
        if (change.action === "delete")
          await deleteConcept(userId, change.id, tx);
      }
      for (const change of approval.changes) {
        if (change.action === "create") {
          await createConcept(userId, change.after, tx);
        } else if (change.action === "edit") {
          const { term, definition, aliases, folderId } = change.after;
          await editConcept(
            userId,
            {
              id: change.id,
              term,
              definition,
              aliases,
              ...(folderId !== change.before.folderId ? { folderId } : {}),
            },
            tx,
          );
        }
      }
    }
    const decided: ChatConceptApproval = {
      ...approval,
      status,
      decidedAt: new Date().toISOString(),
    };
    await tx
      .update(messages)
      .set({ meta: { ...saved.meta, conceptApproval: decided } })
      .where(eq(messages.id, messageId));
    return decided;
  });
}
