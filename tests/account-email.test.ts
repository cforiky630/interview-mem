import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

const origin = "http://localhost:3000";
const password = "Profile-test-password!123";
Object.assign(process.env, {
  NODE_ENV: "test",
  LOCAL_DATABASE_PATH: ":memory:",
  BETTER_AUTH_URL: origin,
  BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
  KEY_ENCRYPTION_SECRET: randomBytes(32).toString("hex"),
  RESEND_API_KEY: "test-key",
  EMAIL_FROM: "test-sender@example.test",
});
for (const name of [
  "DATABASE_URL",
  "PGHOST",
  "REDIS_URL",
  "TURNSTILE_SECRET_KEY",
])
  delete process.env[name];

const authRoute = await import("../src/app/api/auth/[...all]/route");
const workspaceRoute = await import("../src/app/api/workspace/route");

type Account = { id: string; cookie: string; address: string };

function authRequest(
  path: string,
  body?: Record<string, string>,
  account?: Account,
  expectedUser = account?.id,
) {
  const request = new Request(`${origin}/api/auth/${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      origin,
      "Content-Type": "application/json",
      "X-Real-IP": account?.address ?? "192.0.2.70",
      ...(account ? { cookie: account.cookie } : {}),
      ...(expectedUser ? { "X-Workspace-User": expectedUser } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return body ? authRoute.POST(request) : authRoute.GET(request);
}

after(async () => {
  const state = globalThis as typeof globalThis & {
    interviewDatabase?: Promise<{ close: () => Promise<void> }>;
  };
  await (await state.interviewDatabase)?.close();
});

test("changing a login email requires a code for the current account and new address", async (t) => {
  const deliveries: Array<{ email: string; otp: string; subject: string }> = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (input: string, init: RequestInit) => {
      assert.equal(input, "https://api.resend.com/emails");
      const { to, text, subject } = JSON.parse(String(init.body));
      const otp = text.match(/\b[0-9]{6}\b/)?.[0];
      assert.ok(otp, "the mocked mail should contain a verification code");
      deliveries.push({ email: to[0], otp, subject });
      return Response.json({ id: "mock-mail" });
    },
  );

  async function register(
    email: string,
    name: string,
    address: string,
  ): Promise<Account> {
    const signup = await authRequest("sign-up/email", {
      name,
      email,
      password,
    });
    assert.equal(signup.status, 200, await signup.text());
    const delivery = deliveries.at(-1);
    assert.equal(delivery?.email, email);
    const verified = await authRequest("email-otp/verify-email", {
      email,
      otp: delivery!.otp,
    });
    assert.equal(verified.status, 200);
    const { user } = await verified.json();
    const cookie = verified.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    assert.ok(cookie);
    return { id: user.id, cookie, address };
  }

  const oldEmail = "profile-owner@example.test";
  const otherEmail = "profile-other@example.test";
  const newEmail = "profile-new@example.test";
  const owner = await register(oldEmail, "拾忆用户", "192.0.2.71");
  const other = await register(otherEmail, "另一个账号", "192.0.2.72");
  const requestCode = "email-otp/request-email-change";
  const saveEmail = "email-otp/change-email";

  assert.equal((await authRequest(requestCode, { newEmail })).status, 401);
  const stale = await authRequest(requestCode, { newEmail }, other, owner.id);
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, "ACCOUNT_CHANGED");

  const mailCount = deliveries.length;
  assert.equal(
    (await authRequest(requestCode, { newEmail: otherEmail }, owner)).status,
    200,
  );
  assert.equal(deliveries.length, mailCount);
  assert.equal(
    (
      await authRequest(
        requestCode,
        { newEmail: newEmail.toUpperCase() },
        owner,
      )
    ).status,
    200,
  );
  const delivery = deliveries.at(-1);
  assert.equal(delivery?.email, newEmail);
  assert.equal(delivery?.subject, "拾忆 · 更换邮箱验证码");
  const otp = delivery!.otp;

  const unsignedChange = await authRequest(saveEmail, { newEmail, otp });
  assert.equal(unsignedChange.status, 401);
  const wrongAccount = await authRequest(saveEmail, { newEmail, otp }, other);
  assert.equal(wrongAccount.status, 400);
  assert.equal((await wrongAccount.json()).code, "INVALID_OTP");
  const wrongAddress = await authRequest(
    saveEmail,
    { newEmail: "different@example.test", otp },
    owner,
  );
  assert.equal(wrongAddress.status, 400);
  const wrongCode = await authRequest(
    saveEmail,
    { newEmail, otp: otp === "000000" ? "000001" : "000000" },
    owner,
  );
  assert.equal(wrongCode.status, 400);
  assert.equal(
    (await (await authRequest("get-session", undefined, owner)).json()).user
      .email,
    oldEmail,
  );

  const saved = await authRequest(saveEmail, { newEmail, otp }, owner);
  assert.equal(saved.status, 200, await saved.text());
  const { user } = await (
    await authRequest("get-session", undefined, owner)
  ).json();
  assert.equal(user.id, owner.id);
  assert.equal(user.emailVerified, true);
  assert.equal(user.email, newEmail);
  assert.equal(user.name, "拾忆用户");
  assert.equal(
    (await (await authRequest("get-session", undefined, other)).json()).user
      .email,
    otherEmail,
  );

  const workspace = await workspaceRoute.GET(
    new Request(`${origin}/api/workspace`, {
      headers: { origin, cookie: owner.cookie, "X-Workspace-User": owner.id },
    }),
  );
  assert.equal(workspace.status, 200);
  assert.equal((await workspace.json()).user.email, newEmail);
  assert.equal(
    (await authRequest("sign-in/email", { email: oldEmail, password })).status,
    401,
  );
  const signedIn = await authRequest("sign-in/email", {
    email: newEmail,
    password,
  });
  assert.equal(signedIn.status, 200);
  assert.equal((await signedIn.json()).user.id, owner.id);
});
