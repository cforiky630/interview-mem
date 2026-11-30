import { NextResponse } from "next/server";
import { z } from "zod";
import { sql } from "drizzle-orm";
import { getDb } from "@/db";
import type { QuestionAnnotation } from "@/lib/types";
import { body, route } from "@/server/api";
import { questionIdSchema } from "@/server/resource-ids";
import { MAX_CONCEPTS, MAX_CONCEPT_GROUP_LENGTH } from "@/lib/concepts";
import { MAX_FOLDER_TITLE_LENGTH } from "@/lib/folders";
import {
  createConcept,
  createConceptFolder,
  deleteConcept,
  deleteConceptFolder,
  dissolveConceptFolder,
  editConcept,
  editConceptFolder,
  groupIntoNewConceptFolder,
  importConceptsFromAnnotations,
  listConcepts,
  moveConceptFolder,
  moveConceptsToFolder,
  moveConceptsToGroup,
  renameConceptGroup,
} from "@/server/concepts";
import { withWorkspaceEtag } from "@/server/workspace";
import {
  conceptAliasesSchema as aliasesSchema,
  conceptDefinitionSchema as definitionSchema,
  conceptFolderIdSchema as folderIdSchema,
  conceptIdSchema,
  conceptTermSchema as termSchema,
} from "@/server/concept-fields";

export const runtime = "nodejs";

const colorSchema = z.enum(["accent", "amber", "sky", "rose"]);
const folderColorSchema = z.enum(["sage", "blue", "sand", "rose"]);
const conflictStrategySchema = z.enum(["abort", "merge", "keepBoth"]);
const folderTitleSchema = z
  .string()
  .trim()
  .min(1, "请输入文件夹名称。")
  .max(MAX_FOLDER_TITLE_LENGTH, `文件夹名称最多 ${MAX_FOLDER_TITLE_LENGTH} 个字符。`);

const groupNameSchema = z
  .string()
  .trim()
  .max(MAX_CONCEPT_GROUP_LENGTH, `分组名称最多 ${MAX_CONCEPT_GROUP_LENGTH} 字。`);
const schema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("create"),
    term: termSchema,
    definition: definitionSchema,
    aliases: aliasesSchema.optional().default([]),
    folderId: folderIdSchema.nullable().optional(),
    groupName: groupNameSchema.optional(),
    color: colorSchema.optional().default("accent"),
    sourceQuestionId: questionIdSchema.nullable().optional().default(null),
  }),
  z.object({
    action: z.literal("edit"),
    id: conceptIdSchema,
    term: termSchema.optional(),
    definition: definitionSchema.optional(),
    aliases: aliasesSchema.optional(),
    folderId: folderIdSchema.nullable().optional(),
    groupName: groupNameSchema.optional(),
    color: colorSchema.optional(),
  }),
  z.object({
    action: z.literal("delete"),
    id: conceptIdSchema,
  }),
  z.object({
    action: z.literal("moveConcepts"),
    ids: z.array(conceptIdSchema).min(1).max(MAX_CONCEPTS),
    folderId: folderIdSchema.nullable(),
  }),
  z.object({
    action: z.literal("createFolder"),
    parentId: folderIdSchema.nullable().optional().default(null),
    title: folderTitleSchema,
    color: folderColorSchema.optional().default("sage"),
  }),
  z.object({
    action: z.literal("editFolder"),
    id: folderIdSchema,
    title: folderTitleSchema,
    color: folderColorSchema.optional(),
  }),
  z.object({
    action: z.literal("moveFolder"),
    folderId: folderIdSchema,
    targetParentId: folderIdSchema.nullable(),
    conflictStrategy: conflictStrategySchema.optional().default("abort"),
  }),
  z.object({
    action: z.literal("groupIntoNewFolder"),
    parentId: folderIdSchema.nullable().optional().default(null),
    title: folderTitleSchema,
    color: folderColorSchema.optional().default("sage"),
    folderIds: z.array(folderIdSchema).max(200).optional().default([]),
    conceptIds: z.array(conceptIdSchema).max(MAX_CONCEPTS).optional().default([]),
    conflictStrategy: conflictStrategySchema.optional().default("abort"),
  }),
  z.object({
    action: z.literal("dissolveFolder"),
    folderId: folderIdSchema,
    conflictStrategy: conflictStrategySchema.optional().default("abort"),
  }),
  z.object({
    action: z.literal("deleteFolder"),
    folderId: folderIdSchema,
  }),
  z.object({
    action: z.literal("renameGroup"),
    fromGroup: z
      .string()
      .trim()
      .min(1, "请指定要重命名的分组。")
      .max(MAX_CONCEPT_GROUP_LENGTH),
    toGroup: groupNameSchema,
  }),
  z.object({
    action: z.literal("moveGroup"),
    ids: z.array(conceptIdSchema).min(1).max(MAX_CONCEPTS),
    groupName: groupNameSchema,
  }),
  z.object({
    action: z.literal("importFromAnnotations"),
    items: z
      .array(
        z.object({
          questionId: questionIdSchema,
          annotationId: z.string().trim().min(1).max(120),
        }),
      )
      .max(MAX_CONCEPTS)
      .optional(),
    folderId: folderIdSchema.nullable().optional(),
    groupName: groupNameSchema.optional(),
  }),
]);

export const GET = route(async (request, user) => {
  if (new URL(request.url).searchParams.get("context") === "annotations") {
    const db = await getDb();
    const result = await db.execute<{ questionId: string; annotations: QuestionAnnotation[] }>(sql`
      with visible(id) as (
        select id from questions where owner_id = ${user.id} and deleted_at is null and purged_at is null
        union
        select item->>'id' from subscriptions s
        join deck_releases r on r.deck_id = s.deck_id and r.version = s.seen_version
        cross join lateral jsonb_array_elements(r.question_summaries) as item
        where s.user_id = ${user.id}
      )
      select c.question_id as "questionId", c.annotations from study_cards c join visible v on v.id = c.question_id
      where c.user_id = ${user.id} and jsonb_array_length(c.annotations) > 0
    `);
    return NextResponse.json(result.rows);
  }
  return NextResponse.json(await listConcepts(user.id));
});

export const POST = route(async (request, user) => {
  const response = await (async () => {
    const data = await body(request, schema);

  if (data.action === "create") {
    const result = await createConcept(user.id, {
      term: data.term,
      definition: data.definition,
      aliases: data.aliases,
      folderId: data.folderId,
      groupName: data.groupName,
      color: data.color,
      sourceQuestionId: data.sourceQuestionId,
    });
    return NextResponse.json({
      ok: true,
      concept: result.concept,
      ...(result.folder ? { folder: result.folder } : {}),
    });
  }

  if (data.action === "edit") {
    const result = await editConcept(user.id, {
      id: data.id,
      term: data.term,
      definition: data.definition,
      aliases: data.aliases,
      folderId: data.folderId,
      groupName: data.groupName,
      color: data.color,
    });
    return NextResponse.json({
      ok: true,
      concept: result.concept,
      ...(result.folder ? { folder: result.folder } : {}),
    });
  }

  if (data.action === "delete") {
    return NextResponse.json(await deleteConcept(user.id, data.id));
  }

  if (data.action === "moveConcepts") {
    return NextResponse.json(
      await moveConceptsToFolder(user.id, data.ids, data.folderId),
    );
  }

  if (data.action === "createFolder") {
    return NextResponse.json(
      await createConceptFolder(user.id, {
        parentId: data.parentId,
        title: data.title,
        color: data.color,
      }),
    );
  }

  if (data.action === "editFolder") {
    return NextResponse.json(
      await editConceptFolder(user.id, {
        id: data.id,
        title: data.title,
        color: data.color,
      }),
    );
  }

  if (data.action === "moveFolder") {
    return NextResponse.json(
      await moveConceptFolder(user.id, {
        folderId: data.folderId,
        targetParentId: data.targetParentId,
        conflictStrategy: data.conflictStrategy,
      }),
    );
  }

  if (data.action === "groupIntoNewFolder") {
    return NextResponse.json(
      await groupIntoNewConceptFolder(user.id, {
        parentId: data.parentId,
        title: data.title,
        color: data.color,
        folderIds: data.folderIds,
        conceptIds: data.conceptIds,
        conflictStrategy: data.conflictStrategy,
      }),
    );
  }

  if (data.action === "dissolveFolder") {
    return NextResponse.json(
      await dissolveConceptFolder(user.id, {
        folderId: data.folderId,
        conflictStrategy: data.conflictStrategy,
      }),
    );
  }

  if (data.action === "deleteFolder") {
    return NextResponse.json(
      await deleteConceptFolder(user.id, data.folderId),
    );
  }

  if (data.action === "renameGroup") {
    return NextResponse.json(
      await renameConceptGroup(user.id, data.fromGroup, data.toGroup),
    );
  }

  if (data.action === "moveGroup") {
    return NextResponse.json(
      await moveConceptsToGroup(user.id, data.ids, data.groupName),
    );
  }

  return NextResponse.json(
    await importConceptsFromAnnotations(user.id, {
      items: data.items,
      folderId: data.folderId,
      groupName: data.groupName,
    }),
  );
  })();
  return withWorkspaceEtag(user.id, response, request);
}, true);
