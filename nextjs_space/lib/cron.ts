import { createHash, randomUUID, timingSafeEqual } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "./db";
import { recordAudit } from "./audit";

// Shared helpers for the scheduled job endpoints under /api/cron/<job>.
// Each job has its own secret (32+ characters) in .env, compared in constant
// time. A row in CronLease acts as a short database lease so two calls for the
// same job can never run at the same time. Responses and audit records carry
// counts only, never names, emails or file paths.

export const CRON_MIN_SECRET_LENGTH = 32;
// Longer than the 30 second cron-job.org timeout, so a call that dies mid-run
// frees the job again shortly after, without manual clean-up.
export const CRON_LEASE_TTL_MS = 45_000;
// Each call stops starting new work after this budget, well inside the 30
// second request limit, and reports what is left for the next catch-up call.
export const CRON_TIME_BUDGET_MS = 18_000;

export type CronMode = "live" | "dry-run" | "test";

export function cronJson(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "no-store, max-age=0" },
  });
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Checks the Authorization: Bearer header against the named env secret in
 * constant time (both sides are hashed to equal-length digests first).
 */
export function checkCronSecret(
  req: NextRequest,
  envName: string,
): "ok" | "unconfigured" | "unauthorized" {
  const expected = process.env[envName] ?? "";
  if (expected.length < CRON_MIN_SECRET_LENGTH) return "unconfigured";
  const auth = req.headers.get("authorization") ?? "";
  const provided = /^bearer\s+/i.test(auth) ? auth.replace(/^bearer\s+/i, "") : "";
  const match = timingSafeEqual(digest(provided), digest(expected));
  return match && provided.length > 0 ? "ok" : "unauthorized";
}

/**
 * Test modes are honoured only outside production builds, so the deployed app
 * always runs live. "dry-run" counts real candidates without sending or
 * writing; "test" works only on one disposable fixture user's documents with
 * email sending stubbed out. Both use their own lease key so they can never
 * block the live job.
 */
export function cronMode(req: NextRequest): { mode: CronMode; testUserId: string | null } {
  if (process.env.NODE_ENV === "production") return { mode: "live", testUserId: null };
  const testUserId = (req.headers.get("x-cron-test-user") ?? "").trim();
  if (testUserId) return { mode: "test", testUserId };
  if (req.headers.get("x-cron-dry-run") === "1") return { mode: "dry-run", testUserId: null };
  return { mode: "live", testUserId: null };
}

export function leaseKey(job: string, mode: CronMode): string {
  return mode === "live" ? job : `${job}:${mode}`;
}

/** Atomically claims the job lease. Returns a holder id, or null if busy. */
export async function acquireLease(key: string): Promise<string | null> {
  const holder = randomUUID();
  const now = new Date();
  const until = new Date(now.getTime() + CRON_LEASE_TTL_MS);
  const rows = await prisma.$queryRaw<{ job: string }[]>`
    INSERT INTO "CronLease" ("job", "holder", "lockedUntil", "lastStartedAt", "updatedAt")
    VALUES (${key}, ${holder}, ${until}, ${now}, ${now})
    ON CONFLICT ("job") DO UPDATE
      SET "holder" = EXCLUDED."holder",
          "lockedUntil" = EXCLUDED."lockedUntil",
          "lastStartedAt" = EXCLUDED."lastStartedAt",
          "updatedAt" = EXCLUDED."updatedAt"
      WHERE "CronLease"."lockedUntil" < ${now}
    RETURNING "job"`;
  return rows.length > 0 ? holder : null;
}

/** Releases the lease (only if we still hold it) and stores the run summary. */
export async function releaseLease(
  key: string,
  holder: string,
  status: string,
  summary: Record<string, unknown>,
  state?: Record<string, unknown>,
): Promise<void> {
  const now = new Date();
  try {
    await prisma.cronLease.updateMany({
      where: { job: key, holder },
      data: {
        lockedUntil: now,
        lastFinishedAt: now,
        lastStatus: status,
        lastSummary: summary as any,
        ...(state ? { state: state as any } : {}),
      },
    });
  } catch (e) {
    // If release fails the lease simply expires after CRON_LEASE_TTL_MS.
    console.error("releaseLease failed:", (e as any)?.message ?? e);
  }
}

/** Counts-only audit record for a live run. Test modes are never audited. */
export async function auditCronRun(
  job: string,
  mode: CronMode,
  counts: Record<string, number | boolean | string>,
): Promise<void> {
  if (mode !== "live") return;
  const detail = Object.entries(counts)
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  await recordAudit({ userId: null, action: `cron.${job}.run`, detail, ip: null });
}

/** Standard guard: secret check plus lease. Returns a response on refusal. */
export async function startCronRun(
  req: NextRequest,
  job: string,
  envName: string,
): Promise<
  | { refused: NextResponse }
  | { refused: null; mode: CronMode; testUserId: string | null; key: string; holder: string }
> {
  const auth = checkCronSecret(req, envName);
  if (auth === "unconfigured") {
    return { refused: cronJson({ ok: false, error: "not_configured" }, 503) };
  }
  if (auth === "unauthorized") {
    return { refused: cronJson({ ok: false, error: "unauthorized" }, 401) };
  }
  const { mode, testUserId } = cronMode(req);
  const key = leaseKey(job, mode);
  const holder = await acquireLease(key);
  if (!holder) {
    // Another call for this job is still running. Treated as a success so a
    // slow run never counts towards cron-job.org's auto-disable threshold.
    return { refused: cronJson({ ok: true, skipped: "already_running" }, 200) };
  }
  return { refused: null, mode, testUserId, key, holder };
}

/** Calendar date (YYYY-MM-DD) in Europe/London, used for once-a-day work. */
export function londonDate(d: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}
