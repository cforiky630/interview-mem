import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const target = new URL(process.argv[2]);
assert.ok(
  target.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(target.hostname),
  "Use an isolated local smoke-test server.",
);
const origin = target.origin;

function request(path, options) {
  return fetch(new URL(path, origin), {
    ...options,
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
}

async function authenticate(path, payload) {
  const response = await request(path, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  assert.equal(response.status, 200, `${path} did not succeed.`);
  return response;
}

const health = await request("/api/health");
assert.equal(health.status, 200, "The application dependencies are not ready.");
const email = `smoke-${randomUUID()}@example.test`;
const password = `Smoke-${randomUUID()}`;
const signUp = await authenticate("/api/auth/sign-up/email", {
  name: "Deployment smoke test",
  email,
  password,
});
const { user } = await signUp.json();
assert.ok(user?.id, "Registration did not return a user.");
const signIn = await authenticate("/api/auth/sign-in/email", {
  email,
  password,
});
const cookie = signIn.headers
  .getSetCookie()
  .map((value) => value.split(";")[0])
  .join("; ");
assert.ok(cookie, "Sign-in did not return a session.");
const sessionHeaders = { Cookie: cookie, "X-Workspace-User": user.id };
const workspace = await request("/api/workspace", {
  headers: sessionHeaders,
});
assert.equal(
  workspace.status,
  200,
  "The authenticated workspace is unavailable.",
);
assert.equal((await workspace.json()).user?.id, user.id);

const bootstrap = await request("/api/workspace/bootstrap?view=today", {
  headers: sessionHeaders,
});
assert.equal(bootstrap.status, 200, "Workspace bootstrap is unavailable.");
const initial = await bootstrap.json();
assert.equal(initial.workspace?.user.id, user.id);
assert.equal(initial.workspace?.preview?.kind, "today");
assert.ok(
  initial.cursor,
  "Workspace bootstrap did not return its change cursor.",
);

function writeQuestion(payload) {
  return request("/api/questions", {
    method: "POST",
    headers: {
      ...sessionHeaders,
      Origin: origin,
      "Content-Type": "application/json",
      "X-Workspace-Sync": "2",
    },
    body: JSON.stringify(payload),
  });
}
const answer = "Workspace smoke-test Markdown.";
const creation = await writeQuestion({
  action: "create",
  deckId: null,
  title: "Workspace smoke test",
  answer,
});
assert.equal(creation.status, 200, "Question creation failed.");
const { id } = await creation.json();
assert.ok(id, "Question creation did not return an ID.");
const favorite = await writeQuestion({
  action: "favorite",
  id,
  favorite: true,
});
assert.equal(favorite.status, 200, "The first favorite write failed.");
assert.equal((await favorite.json()).favorite, true);

const changes = await request("/api/workspace/changes", {
  headers: { ...sessionHeaders, "X-Workspace-Cursor": initial.cursor },
});
assert.equal(changes.status, 200, "Workspace changes are unavailable.");
const delta = await changes.json();
assert.ok(
  delta.questions?.some(
    (question) => question.id === id && question.answer === "",
  ),
);
assert.ok(delta.cards?.some((card) => card.id === id && card.favorite));
const detail = await request("/api/questions?id=" + encodeURIComponent(id), {
  headers: sessionHeaders,
});
assert.equal(detail.status, 200, "Question detail is unavailable.");
assert.equal((await detail.json()).answer, answer);
console.log(
  "Readiness, registration, sign-in, legacy workspace, bootstrap, question writes, change cursor and question detail passed.",
);
