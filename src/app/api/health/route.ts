import { sql } from "drizzle-orm";
import { getDb } from "@/db";
import { getRedis } from "@/server/redis";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const PROBE_TIMEOUT_MS = 2000;

async function dependenciesReady() {
  const redis = getRedis();
  if (redis && redis.status !== "ready") return false;
  const db = await getDb();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), PROBE_TIMEOUT_MS);
  });
  try {
    const probes = Promise.all([
      db.execute(sql`select 1`),
      redis?.ping(),
    ]).then(([, pong]) => !redis || pong === "PONG");
    return await Promise.race([probes, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export async function GET() {
  const ready = await dependenciesReady().catch(() => false);
  return Response.json(
    { status: ready ? "ok" : "unavailable" },
    { status: ready ? 200 : 503, headers: { "Cache-Control": "no-store" } },
  );
}
