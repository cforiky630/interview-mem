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
const workspace = await request("/api/workspace", {
  headers: { Cookie: cookie, "X-Workspace-User": user.id },
});
assert.equal(
  workspace.status,
  200,
  "The authenticated workspace is unavailable.",
);
assert.equal((await workspace.json()).user?.id, user.id);
console.log(
  "Readiness, registration, sign-in, and authenticated workspace passed.",
);
