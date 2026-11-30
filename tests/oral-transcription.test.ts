import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import dns from "node:dns/promises";
import { test } from "node:test";
import { MAX_ORAL_RECORDING_BYTES } from "../src/lib/oral-audio";

Object.assign(process.env, {
  NODE_ENV: "test",
  LOCAL_DATABASE_PATH: ":memory:",
  BETTER_AUTH_URL: "http://localhost:3000",
  BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
  KEY_ENCRYPTION_SECRET: randomBytes(32).toString("hex"),
});
delete process.env.DATABASE_URL;
delete process.env.PGHOST;
delete process.env.AI_TRANSCRIPTION_API_KEY;
delete process.env.AI_TRANSCRIPTION_BASE_URL;
delete process.env.AI_TRANSCRIPTION_MODEL;

const { getAuth } = await import("../src/server/auth");
const { POST: transcribe } =
  await import("../src/app/api/reviews/transcribe/route");
const { POST: settings } = await import("../src/app/api/settings/route");

const origin = "http://localhost:3000";
const audioBytes = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]);

async function register(name: string) {
  const auth = await getAuth();
  const response = await auth.handler(
    new Request(`${origin}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({
        name,
        email: `${name}@oral.test`,
        password: "oral-test-password-123",
      }),
    }),
  );
  assert.equal(response.status, 200);
  return response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
}

function audioRequest(
  cookie?: string,
  audio = new Blob([audioBytes], { type: "audio/webm;codecs=opus" }),
  headers: Record<string, string> = {},
) {
  return new Request(`${origin}/api/reviews/transcribe`, {
    method: "POST",
    headers: { origin, ...(cookie ? { cookie } : {}), ...headers },
    body: audio,
  });
}

test("oral transcription validates identity, origin, format and the streamed upload limit", async () => {
  const cookie = await register("oral-input");
  assert.equal((await transcribe(audioRequest())).status, 401);
  assert.equal(
    (
      await transcribe(
        audioRequest(cookie, undefined, { origin: "https://other.example" }),
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await transcribe(
        audioRequest(cookie, undefined, {
          "x-workspace-user": "previous-user",
        }),
      )
    ).status,
    409,
  );
  assert.equal(
    (
      await transcribe(
        audioRequest(cookie, new Blob([audioBytes], { type: "text/plain" })),
      )
    ).status,
    415,
  );
  assert.equal(
    (
      await transcribe(
        audioRequest(cookie, new Blob([], { type: "audio/mp4" })),
      )
    ).status,
    400,
  );
  const tooLarge = new Blob([new Uint8Array(MAX_ORAL_RECORDING_BYTES + 1)], {
    type: "audio/webm",
  });
  const oversized = audioRequest(cookie, tooLarge);
  assert.equal(oversized.headers.get("content-length"), null);
  assert.equal((await transcribe(oversized)).status, 413);
});

test("oral transcription sends the binary file to the selected provider and can retry", async (t) => {
  const cookie = await register("oral-provider");
  const response = await settings(
    new Request(`${origin}/api/settings`, {
      method: "POST",
      headers: { origin, cookie, "content-type": "application/json" },
      body: JSON.stringify({
        action: "saveConnection",
        baseUrl: "https://api.openai.com/v1",
        model: "configured-chat-model",
        key: "test-account-ai-key",
      }),
    }),
  );
  assert.equal(response.status, 200);

  t.mock.method(dns, "lookup", async () => [
    { address: "93.184.216.34", family: 4 },
  ]);
  const requests: {
    url: string;
    authorization: string | null;
    model: FormDataEntryValue | null;
    name: string;
    type: string;
  }[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.ok(init.body instanceof FormData);
    const file = init.body.get("file");
    assert.ok(file instanceof File);
    assert.deepEqual(new Uint8Array(await file.arrayBuffer()), audioBytes);
    requests.push({
      url: url.href,
      authorization: new Headers(init.headers).get("Authorization"),
      model: init.body.get("model"),
      name: file.name,
      type: file.type,
    });
    if (requests.length === 1) return new Response(null, { status: 503 });
    return Response.json({ text: "  MVCC 使用多个数据版本。  " });
  });

  assert.equal((await transcribe(audioRequest(cookie))).status, 502);
  const retry = await transcribe(audioRequest(cookie));
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), { text: "MVCC 使用多个数据版本。" });
  assert.match(retry.headers.get("cache-control") ?? "", /no-store/);
  assert.deepEqual(requests[1], {
    url: "https://api.openai.com/v1/audio/transcriptions",
    authorization: "Bearer test-account-ai-key",
    model: "gpt-transcribe",
    name: "answer.webm",
    type: "audio/webm",
  });

  t.after(() => {
    delete process.env.AI_TRANSCRIPTION_API_KEY;
    delete process.env.AI_TRANSCRIPTION_BASE_URL;
    delete process.env.AI_TRANSCRIPTION_MODEL;
  });
  process.env.AI_TRANSCRIPTION_API_KEY = "test-dedicated-voice-key";
  process.env.AI_TRANSCRIPTION_BASE_URL = "https://speech.example.com/v1";
  process.env.AI_TRANSCRIPTION_MODEL = "custom-audio-model";
  const dedicated = await transcribe(
    audioRequest(cookie, new Blob([audioBytes], { type: "audio/mp4" })),
  );
  assert.equal(dedicated.status, 200);
  assert.deepEqual(requests[2], {
    url: "https://speech.example.com/v1/audio/transcriptions",
    authorization: "Bearer test-dedicated-voice-key",
    model: "custom-audio-model",
    name: "answer.mp4",
    type: "audio/mp4",
  });
});
