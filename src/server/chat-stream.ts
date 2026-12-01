import { z } from "zod";
import { deckIdSchema, questionIdSchema } from "@/server/resource-ids";
import type { ProviderToolCall } from "@/server/ai";
import { MAX_REVIEW_ANSWER_LENGTH } from "@/lib/review-queue";
import type { ChatMessageMeta, ChatToolStep } from "@/lib/types";
import type { ToolQuestionRef } from "@/server/ai-tools";
import { conceptFolderIdSchema } from "./concept-fields";

const TERMINAL_FINISH_REASONS = new Set([
  "stop",
  "end_turn",
  "eos",
  "tool_calls",
  "function_call",
]);
const MAX_TRACKED_TOOL_CALLS = 64;

export const chatScopeParamSchema = z.enum(["question", "deck", "workspace"]);

export const chatBodySchema = z.object({
  scope: chatScopeParamSchema.default("question"),
  questionId: questionIdSchema.optional(),
  questionRevision: z.number().int().positive().optional(),
  deckId: deckIdSchema.optional(),
  conceptFolderId: conceptFolderIdSchema.nullable().optional(),
  conversationId: z.string().uuid().optional(),
  message: z.string().trim().min(1).max(4000),
  quote: z.string().max(5000).default(""),
  attempt: z.string().max(MAX_REVIEW_ANSWER_LENGTH).default(""),
});

export type ChatBody = z.infer<typeof chatBodySchema>;

export type StreamChunkHandlers = {
  onReasoning: (text: string) => void;
  onContent: (delta: string) => void;
};

type ProviderChatTurn = {
  complete: boolean;
  finishReason?: string;
  toolCalls: ProviderToolCall[];
};

type ProviderChatPart = {
  content?: unknown;
  reasoning?: unknown;
  reasoning_content?: unknown;
  tool_calls?: unknown;
};

export function isCompleteChatTurn({
  complete,
  finishReason,
}: ProviderChatTurn) {
  return finishReason === undefined
    ? complete
    : TERMINAL_FINISH_REASONS.has(finishReason.toLowerCase());
}

export function isCompleteTextTurn(turn: ProviderChatTurn, text: string) {
  if (!text.trim() || turn.toolCalls.length) return false;
  // Some compatible gateways end a plain-text stream at EOF without a finish packet.
  return isCompleteChatTurn(turn) || turn.finishReason === undefined;
}

function emitTurnText(
  part: ProviderChatPart | undefined,
  handlers: StreamChunkHandlers,
) {
  const reasoning =
    typeof part?.reasoning_content === "string"
      ? part.reasoning_content
      : part?.reasoning;
  if (typeof reasoning === "string" && reasoning)
    handlers.onReasoning(reasoning);
  if (typeof part?.content === "string" && part.content)
    handlers.onContent(part.content);
}

function appendToolCalls(calls: Map<number, ProviderToolCall>, parts: unknown) {
  if (!Array.isArray(parts)) return;
  for (const [position, part] of parts.entries()) {
    if (!part || typeof part !== "object") continue;
    const id = typeof part.id === "string" && part.id ? part.id : "";
    const givenIndex = part.index;
    let index = position;
    if (Number.isSafeInteger(givenIndex) && givenIndex >= 0) {
      index = givenIndex;
    } else if (id) {
      const known = [...calls].find(([, call]) => call.id === id);
      if (known) index = known[0];
      else while (calls.get(index)?.id) index += 1;
    }
    const previous = calls.get(index);
    if (!previous && calls.size >= MAX_TRACKED_TOOL_CALLS)
      throw new Error("Too many provider tool calls");
    const call = previous ?? {
      id: "",
      type: "function" as const,
      function: { name: "", arguments: "" },
    };
    if (id) call.id = id;
    const name = part.function?.name;
    if (typeof name === "string" && name && name !== call.function.name)
      call.function.name += name;
    const args = part.function?.arguments;
    if (typeof args === "string") call.function.arguments += args;
    else if (args !== undefined) call.function.arguments = JSON.stringify(args);
    calls.set(index, call);
  }
}

function orderedToolCalls(
  calls: Map<number, ProviderToolCall>,
): ProviderToolCall[] {
  return [...calls.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, call]) => call)
    .filter((call) => call.function.name);
}

/**
 * Consume an OpenAI-compatible SSE stream, collecting reasoning tokens,
 * content deltas, finish reason, and chunked tool calls in arrival order.
 */
async function readChatSseStream(
  upstream: Response,
  handlers: StreamChunkHandlers,
): Promise<ProviderChatTurn> {
  if (!upstream.body) throw new Error("Missing provider stream");
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let bytes = 0;
  let complete = false;
  let finishReason: string | undefined;
  const toolCallMap = new Map<number, ProviderToolCall>();

  try {
    while (true) {
      const { value, done } = await reader.read();
      pending += done
        ? decoder.decode()
        : decoder.decode(value, { stream: true });
      if (value) bytes += value.byteLength;
      if (bytes > 2_000_000) {
        throw new Error("Provider output limit");
      }
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? "";
      if (done && pending) {
        lines.push(pending);
        pending = "";
      }
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload) continue;
        if (payload === "[DONE]") {
          complete = true;
          break;
        }
        const chunk = JSON.parse(payload);
        if (chunk.error) throw new Error("Provider stream error");
        const choice = chunk.choices?.[0];
        if (typeof choice?.finish_reason === "string") {
          finishReason = choice.finish_reason;
        }
        emitTurnText(choice?.delta, handlers);
        appendToolCalls(toolCallMap, choice?.delta?.tool_calls);
      }
      if (complete || done) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }

  return { complete, finishReason, toolCalls: orderedToolCalls(toolCallMap) };
}

export async function readProviderChatTurn(
  upstream: Response,
  handlers: StreamChunkHandlers,
): Promise<ProviderChatTurn> {
  const contentType = upstream.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("text/event-stream"))
    return readChatSseStream(upstream, handlers);

  // Compatible providers can return a complete JSON message despite stream: true.
  const raw = await upstream.text();
  if (!contentType.includes("json") && !raw.trimStart().startsWith("{"))
    return readChatSseStream(new Response(raw), handlers);
  const payload = JSON.parse(raw) as {
    error?: unknown;
    choices?: Array<{ message?: ProviderChatPart; finish_reason?: unknown }>;
  } | null;
  const choice = payload?.choices?.[0];
  if (payload?.error || !choice?.message)
    throw new Error("Missing provider message");
  const toolCalls = new Map<number, ProviderToolCall>();
  emitTurnText(choice.message, handlers);
  appendToolCalls(toolCalls, choice.message.tool_calls);
  return {
    complete: true,
    finishReason:
      typeof choice.finish_reason === "string"
        ? choice.finish_reason
        : undefined,
    toolCalls: orderedToolCalls(toolCalls),
  };
}

export function buildMessageMeta(
  reasoning: string,
  toolSteps: ChatToolStep[],
  refs: Map<string, ToolQuestionRef>,
): ChatMessageMeta | null {
  if (!reasoning && !toolSteps.length && !refs.size) return null;
  return {
    ...(reasoning ? { reasoning } : {}),
    ...(toolSteps.length ? { toolSteps } : {}),
    ...(refs.size ? { references: Array.from(refs.values()) } : {}),
  };
}

export function sseResponse(
  run: (
    send: (event: string, value: unknown) => void,
    isClosed: () => boolean,
  ) => Promise<void>,
  onCleanup: () => void,
  onAbort: () => void,
) {
  const encoder = new TextEncoder();
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  const clearHeartbeat = () => {
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
  };
  const stream = new ReadableStream({
    async start(controller) {
      let closed = false;
      heartbeat = setInterval(() => {
        if (!closed) {
          try {
            controller.enqueue(encoder.encode(": ping\n\n"));
          } catch {
            closed = true;
            clearHeartbeat();
            onAbort();
          }
        }
      }, 18_000);
      heartbeat.unref?.();
      const send = (event: string, value: unknown) => {
        if (!closed) {
          try {
            controller.enqueue(
              encoder.encode(
                `event: ${event}\ndata: ${JSON.stringify(value)}\n\n`,
              ),
            );
          } catch {
            closed = true;
            clearHeartbeat();
            onAbort();
          }
        }
      };
      try {
        await run(send, () => closed);
      } finally {
        clearHeartbeat();
        onCleanup();
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {
            /* disconnected client */
          }
        }
      }
    },
    cancel() {
      clearHeartbeat();
      onAbort();
      onCleanup();
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
    },
  });
}
