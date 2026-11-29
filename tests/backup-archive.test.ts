import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { BACKUP_UPLOAD_LIMIT } from "../src/lib/backup-format";

for (const name of [
  "DATABASE_URL",
  "PGHOST",
  "REDIS_URL",
  "TURNSTILE_SECRET_KEY",
  "RESEND_API_KEY",
  "EMAIL_FROM",
  "EMAIL_DEV_LOG",
])
  delete process.env[name];

const origin = "http://localhost:3000";
Object.assign(process.env, {
  NODE_ENV: "test",
  LOCAL_DATABASE_PATH: ":memory:",
  BETTER_AUTH_URL: origin,
  BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
  KEY_ENCRYPTION_SECRET: randomBytes(32).toString("hex"),
});

const { getAuth } = await import("../src/server/auth");
const { getDb } = await import("../src/db");
const { questions } = await import("../src/db/schema");
const { GET: exportBackup } = await import("../src/app/api/export/route");
const { POST: restoreBackup } =
  await import("../src/app/api/backup/restore/route");
const { GET: getWorkspace } = await import("../src/app/api/workspace/route");
const { GET: health } = await import("../src/app/api/health/route");

type TestUser = { id: string; cookie: string };

async function register(name: string): Promise<TestUser> {
  const response = await (
    await getAuth()
  ).handler(
    new Request(origin + "/api/auth/sign-up/email", {
      method: "POST",
      headers: { origin, "Content-Type": "application/json" },
      body: JSON.stringify({
        name,
        email: randomUUID() + "@backup.test",
        password: "Backup-Test-" + randomUUID(),
      }),
    }),
  );
  assert.equal(response.status, 200);
  const { user } = await response.json();
  return {
    id: user.id,
    cookie: response.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; "),
  };
}

function req(account: TestUser, path: string, body?: Blob) {
  return new Request(origin + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { origin, cookie: account.cookie, "X-Workspace-User": account.id },
    body,
  });
}

after(async () => {
  const state = globalThis as typeof globalThis & {
    interviewDatabase?: Promise<{ close: () => Promise<void> }>;
  };
  await (await state.interviewDatabase)?.close();
});

test("an account over the legacy upload limit can export, preview, and restore its compressed backup", async (context) => {
  const owner = await register("Backup owner");
  const destination = await register("Restore owner");
  const db = await getDb();
  const count = 700;
  const answer = "备份资料".repeat(2500);
  for (let first = 0; first < count; first += 35) {
    await db.insert(questions).values(
      Array.from({ length: 35 }, (_, offset) => {
        const index = first + offset;
        const title = "长资料 " + index;
        return {
          id: randomUUID(),
          ownerId: owner.id,
          title,
          answer,
          position: index,
          contentHash: createHash("sha256")
            .update(title)
            .update(answer)
            .digest("hex"),
        };
      }),
    );
  }

  const plain = await exportBackup(req(owner, "/api/export"));
  assert.equal(plain.status, 413);
  const download = await exportBackup(req(owner, "/api/export?format=gzip"));
  assert.equal(download.status, 200);
  assert.match(
    download.headers.get("content-disposition") ?? "",
    /\.json\.gz"/,
  );
  assert.equal(download.headers.get("content-type"), "application/gzip");
  const compressed = await download.blob();
  assert.ok(compressed.size < BACKUP_UPLOAD_LIMIT);
  const uncompressedSize = gunzipSync(
    Buffer.from(await compressed.arrayBuffer()),
  ).length;
  assert.ok(uncompressedSize > BACKUP_UPLOAD_LIMIT);
  context.diagnostic(
    `${uncompressedSize} JSON bytes, ${compressed.size} gzip bytes`,
  );

  const bad = await restoreBackup(
    req(
      destination,
      "/api/backup/restore?preview=1",
      compressed.slice(0, -8, "application/gzip"),
    ),
  );
  assert.equal(bad.status, 400);
  const preview = await restoreBackup(
    req(destination, "/api/backup/restore?preview=1", compressed),
  );
  assert.equal(preview.status, 200);
  assert.equal((await preview.json()).questions, count);
  const before = await getWorkspace(req(destination, "/api/workspace"));
  assert.equal((await before.json()).questions.length, 0);

  const restore = await restoreBackup(
    req(destination, "/api/backup/restore", compressed),
  );
  assert.equal(restore.status, 200);
  assert.equal((await restore.json()).restored.questions, count);
  const after = await getWorkspace(req(destination, "/api/workspace"));
  const restored = (await after.json()).questions;
  assert.equal(restored.length, count);
  assert.ok(
    restored.every(
      (question: { answer: string }) => question.answer === answer,
    ),
  );
});

test("readiness reports configured Redis failures and recovers when Redis is ready", async () => {
  const state = globalThis as typeof globalThis & {
    interviewRedisClient?: { status: string; ping: () => Promise<string> };
  };
  const original = state.interviewRedisClient;
  process.env.REDIS_URL = "redis://127.0.0.1:1";
  try {
    state.interviewRedisClient = {
      status: "ready",
      async ping() {
        throw new Error("test Redis read failure");
      },
    };
    assert.equal((await health()).status, 503);
    state.interviewRedisClient.status = "reconnecting";
    assert.equal((await health()).status, 503);
    state.interviewRedisClient = {
      status: "ready",
      async ping() {
        return "PONG";
      },
    };
    assert.equal((await health()).status, 200);
  } finally {
    delete process.env.REDIS_URL;
    state.interviewRedisClient = original;
  }
  assert.equal((await health()).status, 200);
});
