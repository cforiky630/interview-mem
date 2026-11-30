import { NextResponse } from "next/server";
import { z } from "zod";
import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  inArray,
  sql,
  type SQLWrapper,
} from "drizzle-orm";
import { getDb } from "@/db";
import { conversations, messages } from "@/db/schema";
import { body, route } from "@/server/api";
import { accessibleQuestion } from "@/server/workspace";
import { deckIdSchema, questionIdSchema } from "@/server/resource-ids";
import { assertDeckChatAccess } from "@/server/ai-tools";
import { chatBodySchema, chatScopeParamSchema } from "@/server/chat-stream";
import { handleQuestionChat } from "@/server/chat-question";
import { handleScopedChat } from "@/server/chat-scoped";
import { formatThreadHistoryLabel } from "@/lib/ai-quote";

export const runtime = "nodejs";

const whitespace =
  "[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\uFEFF]+";
const nonSupplementary = "[^\u{10000}-\u{10ffff}]";

function clippedPreview(value: SQLWrapper, maxLength: number) {
  // Keep enough characters to detect that a normalized preview needs an ellipsis.
  return sql`left(shiyi_trim(regexp_replace(${value}, ${whitespace}, ' ', 'g')), ${maxLength + 2})`;
}

function normalizedBreaks(value: SQLWrapper) {
  return sql`shiyi_trim(replace(replace(${value}, ${"\r\n"}, ${"\n"}), ${"\r"}, ${"\n"}))`;
}

function textUnits(value: SQLWrapper) {
  return sql`(length(${value}) + length(regexp_replace(${value}, ${nonSupplementary}, '', 'g')))`;
}

function highlightPreview(fallbackAnswer: string) {
  const quote = normalizedBreaks(conversations.quote);
  const answer = normalizedBreaks(
    sql`coalesce(nullif(${conversations.answerSnapshot}, ''), ${fallbackAnswer})`,
  );
  const q = sql`normalized.quote`;
  const a = sql`normalized.answer`;
  return sql<string>`case
    when shiyi_trim(${conversations.attempt}) <> '' or shiyi_trim(${conversations.quote}) = '' then ''
    when ${textUnits(quote)} < 80 then ${clippedPreview(conversations.quote, 24)}
    when (select left(${a}, length(${q})) = ${q}
          and (${q} = ${a} or ${textUnits(q)} >= 4800 or ${textUnits(q)} >= ${textUnits(a)} * 0.85)
          from (values (${quote}, ${answer})) as normalized(quote, answer)) then ''
    else ${clippedPreview(conversations.quote, 24)} end`;
}

export const GET = route(async (request, user) => {
  const url = new URL(request.url);
  const scope = chatScopeParamSchema.parse(
    url.searchParams.get("scope") ?? "question",
  );
  const db = await getDb();
  const view = url.searchParams.get("view");
  const requested = z
    .string()
    .min(1)
    .max(120)
    .nullable()
    .parse(url.searchParams.get("conversationId"));
  const onlyThread = view === "thread";
  const summary = view === "summary";
  const condition = onlyThread
    ? eq(conversations.id, requested ?? "")
    : undefined;
  let scopeCondition;
  let fallbackAnswer: string | undefined;

  if (scope === "question") {
    const questionId = questionIdSchema.parse(
      url.searchParams.get("questionId"),
    );
    const question = await accessibleQuestion(user.id, questionId);
    fallbackAnswer = question.answer;
    scopeCondition = eq(conversations.questionId, questionId);
  } else if (scope === "deck") {
    const deckId = deckIdSchema.parse(url.searchParams.get("deckId"));
    await assertDeckChatAccess(user.id, deckId);
    scopeCondition = eq(conversations.deckId, deckId);
  }
  const { quote, attempt, answerSnapshot, ...threadFields } =
    getTableColumns(conversations);
  function selectedText(column: SQLWrapper) {
    if (!summary) return sql<string>`to_json(${column})`;
    if (!requested) return sql<string>`''::text`;
    return sql<string>`to_json(case when ${conversations.id} = ${requested} then ${column} else '' end)`;
  }
  const firstContent = sql`first_message.content`;
  const threads = await db
    .select({
      ...threadFields,
      quote: selectedText(quote),
      attempt: selectedText(attempt),
      answerSnapshot: selectedText(answerSnapshot),
      firstUser: summary
        ? sql<string | null>`(select case when ${firstContent} = '' then ''
      else coalesce(nullif(${clippedPreview(firstContent, 32)}, ''), ' ') end from ${messages} as first_message
      where first_message.conversation_id = ${conversations}.${sql.identifier(conversations.id.name)}
        and first_message.role = 'user'
      order by first_message.created_at limit 1)`
        : sql<null>`null`,
      hasAttempt:
        summary && scope === "question"
          ? sql<boolean>`shiyi_trim(${attempt}) <> ''`
          : sql<boolean>`false`,
      highlight:
        summary && scope === "question"
          ? highlightPreview(fallbackAnswer ?? "")
          : sql<string>`''::text`,
    })
    .from(conversations)
    .where(
      and(
        eq(conversations.userId, user.id),
        eq(conversations.scope, scope),
        scopeCondition,
        condition,
      ),
    )
    .orderBy(desc(conversations.updatedAt))
    .limit(30);
  const ids = threads
    .filter((thread) => !summary || thread.id === requested)
    .map((thread) => thread.id);
  const allMessages = ids.length
    ? await db
        .select()
        .from(messages)
        .where(inArray(messages.conversationId, ids))
        .orderBy(asc(messages.createdAt))
    : [];
  const grouped = Map.groupBy(allMessages, (message) => message.conversationId);
  return NextResponse.json(
    threads.map(({ firstUser, hasAttempt, highlight, ...t }) => {
      if (summary && t.id !== requested) {
        const historyLabel = formatThreadHistoryLabel(scope, {
          firstUser: firstUser ?? "",
          hasAttempt,
          highlight,
        });
        return { ...t, messages: [], messagesLoaded: false, historyLabel };
      }
      return {
        ...t,
        ...(view ? { messagesLoaded: true } : {}),
        messages: (grouped.get(t.id) ?? []).map(({ meta, ...rest }) => ({
          ...rest,
          ...(meta?.reasoning ? { reasoning: meta.reasoning } : {}),
          ...(meta?.toolSteps?.length ? { toolSteps: meta.toolSteps } : {}),
          ...(meta?.references?.length ? { references: meta.references } : {}),
          ...(meta?.conceptApproval
            ? { conceptApproval: meta.conceptApproval }
            : {}),
        })),
      };
    }),
  );
});

export const POST = route(async (request, user) => {
  // Leave room for the permitted attempt, message and quote including JSON escapes.
  const data = await body(request, chatBodySchema, 192 * 1024);
  if (data.scope === "question") {
    return await handleQuestionChat(request, user, data);
  }
  return await handleScopedChat(request, user, data);
}, true);
