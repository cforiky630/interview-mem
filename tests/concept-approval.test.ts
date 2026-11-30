import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import dns from "node:dns/promises";
import { test } from "node:test";
import type {
  ChatConceptApproval,
  ChatMessage,
  ConceptView,
  Conversation,
  Workspace,
} from "../src/lib/types";

const origin = "http://localhost:3000";
Object.assign(process.env, {
  NODE_ENV: "test",
  LOCAL_DATABASE_PATH: ":memory:",
  BETTER_AUTH_URL: origin,
  BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
  KEY_ENCRYPTION_SECRET: randomBytes(32).toString("hex"),
});
delete process.env.DATABASE_URL;
delete process.env.PGHOST;

const { getAuth } = await import("../src/server/auth");
const { executeWorkspaceTool } = await import("../src/server/ai-tools");
const chat = await import("../src/app/api/chat/route");
const approval = await import("../src/app/api/chat/concept-approval/route");
const concepts = await import("../src/app/api/concepts/route");
const questions = await import("../src/app/api/questions/route");
const settings = await import("../src/app/api/settings/route");
const workspace = await import("../src/app/api/workspace/route");

type Account = { id: string; cookie: string };

async function register(name: string): Promise<Account> {
  const auth = await getAuth();
  const response = await auth.handler(
    new Request(`${origin}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({
        name,
        email: `${name}@approval.test`,
        password: "concept-test-password-123",
      }),
    }),
  );
  assert.equal(response.status, 200);
  return {
    id: (await response.json()).user.id,
    cookie: response.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; "),
  };
}

function req(
  user: Account,
  path: string,
  payload?: unknown,
  requestOrigin = origin,
) {
  return new Request(`${origin}${path}`, {
    method: payload === undefined ? "GET" : "POST",
    headers: {
      origin: requestOrigin,
      cookie: user.cookie,
      "x-workspace-user": user.id,
      "content-type": "application/json",
    },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
}

async function json<T = Record<string, unknown>>(
  response: Response,
): Promise<T> {
  const data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  return data as T;
}

function conceptRequest(user: Account, payload: unknown) {
  return concepts.POST(req(user, "/api/concepts", payload));
}

async function getConcepts(user: Account) {
  return json<ConceptView[]>(await concepts.GET(req(user, "/api/concepts")));
}

test("concept tools scope reads and persist proposals that only the owner can approve", async (t) => {
  const owner = await register("approval-owner");
  const other = await register("approval-other");
  const { folder } = await json<{ folder: { id: string } }>(
    await conceptRequest(owner, { action: "createFolder", title: "数据库" }),
  );
  const { folder: target } = await json<{ folder: { id: string } }>(
    await conceptRequest(owner, { action: "createFolder", title: "索引" }),
  );
  const fullDefinition = "版本链与读视图。".repeat(180);
  const { concept: existing } = await json<{ concept: ConceptView }>(
    await conceptRequest(owner, {
      action: "create",
      term: "MVCC",
      definition: fullDefinition,
      aliases: ["版本并发控制"],
      folderId: folder.id,
    }),
  );
  const question = await json<{ id: string }>(
    await questions.POST(
      req(owner, "/api/questions", {
        action: "create",
        title: "旧索引术语的原始资料",
        answer: "旧索引术语在这里。",
      }),
    ),
  );
  const linked = await json<{ concept: ConceptView }>(
    await questions.POST(
      req(owner, "/api/questions", {
        action: "addAnnotation",
        id: question.id,
        quote: "旧索引术语",
        comment: "原始批注保留",
        saveAsConcept: true,
      }),
    ),
  );
  await json(
    await conceptRequest(other, {
      action: "createFolder",
      title: "另一个用户的文件夹",
    }),
  );

  const folderResult = await executeWorkspaceTool(
    owner.id,
    "workspace",
    null,
    "list_concept_folders",
    "{}",
  );
  assert.deepEqual(
    (folderResult.output as { folders: { title: string }[] }).folders
      .map((item) => item.title)
      .sort(),
    ["数据库", "索引"],
  );
  const scoped = await executeWorkspaceTool(
    owner.id,
    "workspace",
    null,
    "search_concepts",
    JSON.stringify({ query: "" }),
    undefined,
    folder.id,
  );
  assert.deepEqual(
    (scoped.output as { matches: ConceptView[] }).matches.map(
      (item) => item.id,
    ),
    [existing.id],
  );
  const full = await executeWorkspaceTool(
    owner.id,
    "workspace",
    null,
    "get_concept",
    JSON.stringify({ id: existing.id }),
  );
  assert.equal(
    (full.output as { concept: ConceptView }).concept.definition,
    fullDefinition,
  );
  const foreign = await executeWorkspaceTool(
    other.id,
    "workspace",
    null,
    "get_concept",
    JSON.stringify({ id: existing.id }),
  );
  assert.ok("error" in (foreign.output as object));

  await json(
    await settings.POST(
      req(owner, "/api/settings", {
        action: "saveConnection",
        baseUrl: "https://api.openai.com/v1",
        key: "fake-concept-approval-key",
        model: "mock-model",
      }),
    ),
  );
  t.mock.method(dns, "lookup", async () => [
    { address: "93.184.216.34", family: 4 },
  ]);
  let proposalChanges: unknown = [];
  let received:
    | {
        messages: { content: string }[];
        tools: { function: { name: string } }[];
      }
    | undefined;
  t.mock.method(globalThis, "fetch", async (_url: URL, init: RequestInit) => {
    received = JSON.parse(String(init.body));
    const latest = received!.messages.at(-1)!.content;
    if (latest === "生成提案")
      return Response.json({
        choices: [
          {
            message: {
              tool_calls: [
                {
                  id: randomUUID(),
                  type: "function",
                  function: {
                    name: "propose_concept_changes",
                    arguments: JSON.stringify({ changes: proposalChanges }),
                  },
                },
              ],
            },
          },
        ],
      });
    return Response.json({
      choices: [{ message: { content: "请在审批卡片中决定。" } }],
    });
  });

  async function propose(changes: unknown) {
    proposalChanges = changes;
    const response = await chat.POST(
      req(owner, "/api/chat", {
        scope: "workspace",
        message: "生成提案",
        conceptFolderId: folder.id,
      }),
    );
    assert.equal(response.status, 200);
    assert.match(await response.text(), /event: done/);
    const threads = await json<Conversation[]>(
      await chat.GET(req(owner, "/api/chat?scope=workspace")),
    );
    const msg = threads[0].messages.at(-1) as ChatMessage & {
      conceptApproval: ChatConceptApproval;
    };
    assert.equal(msg.conceptApproval.status, "pending");
    return { conversationId: threads[0].id, message: msg };
  }
  function decide(
    user: Account,
    messageId: string,
    decision: "approve" | "reject",
  ) {
    return approval.POST(
      req(user, "/api/chat/concept-approval", { messageId, decision }),
    );
  }

  const proposed = await propose([
    {
      action: "create",
      term: "一致性读",
      definition: "使用读视图选择可见版本。",
    },
    {
      action: "edit",
      id: existing.id,
      definition: "每次一致性读检查版本可见性。",
      folderId: target.id,
    },
    { action: "delete", id: linked.concept.id },
  ]);
  assert.match(received!.messages[0].content, /当前概念范围[\s\S]*数据库/);
  assert.ok(
    received!.tools.some(
      (tool) => tool.function.name === "propose_concept_changes",
    ),
  );
  const preview = proposed.message.conceptApproval.changes;
  assert.equal(
    preview[0].action === "create" && preview[0].after.folderId,
    folder.id,
  );
  assert.equal(
    preview[1].action === "edit" && preview[1].before.definition,
    fullDefinition,
  );
  assert.equal(
    preview[2].action === "delete" && preview[2].annotations?.count,
    1,
  );

  const pending = await chat.POST(
    req(owner, "/api/chat", {
      scope: "workspace",
      conversationId: proposed.conversationId,
      message: "批准",
    }),
  );
  assert.match(await pending.text(), /event: done/);
  assert.equal(
    (await getConcepts(owner)).find((item) => item.id === existing.id)
      ?.definition,
    fullDefinition,
  );
  assert.equal((await getConcepts(owner)).length, 2);
  assert.equal(
    (await decide(other, proposed.message.id, "approve")).status,
    404,
  );
  assert.equal(
    (
      await approval.POST(
        req(
          owner,
          "/api/chat/concept-approval",
          { messageId: proposed.message.id, decision: "approve" },
          "https://other.example",
        ),
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await approval.POST(
        req(owner, "/api/chat/concept-approval", {
          messageId: proposed.message.id,
          decision: "approve",
          changes: [],
        }),
      )
    ).status,
    400,
  );

  const approved = await Promise.all([
    decide(owner, proposed.message.id, "approve"),
    decide(owner, proposed.message.id, "approve"),
  ]);
  const [first, repeated] = await Promise.all(
    approved.map((response) =>
      json<{ approval: ChatConceptApproval }>(response),
    ),
  );
  assert.equal(first.approval.status, "applied");
  assert.deepEqual(repeated, first);
  assert.equal(
    (await decide(owner, proposed.message.id, "reject")).status,
    409,
  );
  const saved = await getConcepts(owner);
  assert.equal(
    saved.find((item) => item.id === existing.id)?.folderId,
    target.id,
  );
  assert.equal(
    saved.find((item) => item.id === existing.id)?.definition,
    "每次一致性读检查版本可见性。",
  );
  assert.equal(saved.filter((item) => item.term === "一致性读").length, 1);
  assert.equal(
    saved.some((item) => item.id === linked.concept.id),
    false,
  );
  const state = await json<Workspace>(
    await workspace.GET(req(owner, "/api/workspace")),
  );
  const annotation = state.questions.find((item) => item.id === question.id)!
    .annotations[0];
  assert.equal(annotation.comment, "原始批注保留");
  assert.equal(annotation.conceptId, null);

  const replied = await chat.POST(
    req(owner, "/api/chat", {
      scope: "workspace",
      conversationId: proposed.conversationId,
      message: "审批结果是什么？",
    }),
  );
  assert.match(await replied.text(), /event: done/);
  assert.ok(
    received!.messages.some((item) => item.content.includes("已批准并执行")),
  );

  const stale = await propose([
    { action: "create", term: "不应部分写入", definition: "未批准的新增。" },
    { action: "edit", id: existing.id, definition: "旧提案的修改。" },
  ]);
  await json(
    await conceptRequest(owner, {
      action: "edit",
      id: existing.id,
      definition: "用户刚保存的新释义。",
    }),
  );
  const declined = await decide(owner, stale.message.id, "approve");
  assert.equal(declined.status, 409);
  assert.equal((await declined.json()).code, "CONCEPT_APPROVAL_STALE");
  const rejected = await json<{ approval: ChatConceptApproval }>(
    await decide(owner, stale.message.id, "reject"),
  );
  assert.equal(rejected.approval.status, "rejected");
  assert.equal((await decide(owner, stale.message.id, "approve")).status, 409);
  const final = await getConcepts(owner);
  assert.equal(
    final.find((item) => item.id === existing.id)?.definition,
    "用户刚保存的新释义。",
  );
  assert.equal(
    final.some((item) => item.term === "不应部分写入"),
    false,
  );
});
