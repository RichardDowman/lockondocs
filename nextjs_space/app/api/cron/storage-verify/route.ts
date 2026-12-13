export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { HeadObjectCommand } from "@aws-sdk/client-s3";
import { prisma } from "@/lib/db";
import { createS3Client, getBucketConfig } from "@/lib/aws-config";
import {
  auditCronRun,
  cronJson,
  londonDate,
  releaseLease,
  startCronRun,
} from "@/lib/cron";

const JOB = "storage-verify";
// Files spot-checked per run. The position rotates through every document
// over successive days, so the whole library is covered over time.
const SAMPLE = 20;
const HEAD_TIMEOUT_MS = 4_000;

function humanSize(bytes: number): string {
  const units = ["bytes", "KB", "MB", "GB", "TB"];
  let b = bytes;
  for (const u of units) {
    if (Math.abs(b) < 1024) return u === "bytes" ? `${Math.round(b)} bytes` : `${b.toFixed(1)} ${u}`;
    b /= 1024;
  }
  return `${b.toFixed(1)} PB`;
}

async function headStatus(key: string): Promise<"present" | "missing" | "unverified"> {
  const { bucketName } = getBucketConfig();
  if (!bucketName || !key) return "unverified";
  try {
    await createS3Client().send(new HeadObjectCommand({ Bucket: bucketName, Key: key }), {
      abortSignal: AbortSignal.timeout(HEAD_TIMEOUT_MS),
    });
    return "present";
  } catch (e: any) {
    const code = e?.$metadata?.httpStatusCode;
    if (code === 404 || e?.name === "NotFound" || e?.name === "NoSuchKey") return "missing";
    return "unverified";
  }
}

// POST /api/cron/storage-verify
//
// Daily storage verification, replacing the old VM script. Records document
// count, total size and owner count, and spot-checks that a rotating sample of
// stored files really exists in cloud storage. Writes one BackupLog "storage"
// entry per London calendar day, so repeat and catch-up calls do nothing once
// the day's entry exists. Counts only: no names, emails or file paths.
export async function POST(req: NextRequest) {
  const start = await startCronRun(req, JOB, "CRON_SECRET_STORAGE_VERIFY");
  if (start.refused) return start.refused;
  const { mode, testUserId, key, holder } = start;
  const runDate = londonDate();

  try {
    if (mode === "live") {
      const existing = await prisma.backupLog.findFirst({
        where: {
          type: "storage",
          createdAt: { gt: new Date(Date.now() - 26 * 3_600_000) },
          meta: { path: ["runDate"], equals: runDate },
        },
        select: { id: true },
      });
      if (existing) {
        const counts = { alreadyRecorded: true, runDate };
        await releaseLease(key, holder, "ok", counts);
        return cronJson({ ok: true, mode, ...counts });
      }
    }

    const scope = testUserId ? { userId: testUserId } : {};
    const [agg, owners] = await Promise.all([
      prisma.document.aggregate({ where: scope, _count: { _all: true }, _sum: { fileSize: true } }),
      prisma.document.groupBy({ by: ["userId"], where: scope, _count: { _all: true } }),
    ]);
    const documents = agg._count._all;
    const totalBytes = agg._sum.fileSize ?? 0;
    const users = owners.length;

    // Rotating spot check. Test modes start from the beginning and never move
    // the live cursor.
    const lease = await prisma.cronLease.findUnique({ where: { job: key }, select: { state: true } });
    const cursor = mode === "live" ? ((lease?.state as any)?.cursor as string | undefined) : undefined;
    let sample = await prisma.document.findMany({
      where: { ...scope, ...(cursor ? { id: { gt: cursor } } : {}) },
      orderBy: { id: "asc" },
      take: SAMPLE,
      select: { id: true, cloudStoragePath: true },
    });
    if (sample.length < SAMPLE && cursor) {
      const wrap = await prisma.document.findMany({
        where: { ...scope, id: { lte: cursor } },
        orderBy: { id: "asc" },
        take: SAMPLE - sample.length,
        select: { id: true, cloudStoragePath: true },
      });
      sample = sample.concat(wrap);
    }

    const results: string[] = [];
    for (let i = 0; i < sample.length; i += 5) {
      const batch = sample.slice(i, i + 5);
      results.push(...(await Promise.all(batch.map((d) => headStatus(d.cloudStoragePath)))));
    }
    const checked = results.length;
    const present = results.filter((r) => r === "present").length;
    const missing = results.filter((r) => r === "missing").length;
    const unverified = results.filter((r) => r === "unverified").length;
    const nextCursor = sample.length ? sample[sample.length - 1].id : undefined;

    const status = missing > 0 ? "failed" : "success";
    let message = `${documents} documents totalling ${humanSize(totalBytes)} across ${users} users; spot check ${present} of ${checked} files present`;
    if (missing) message += `, ${missing} missing`;
    if (unverified) message += `, ${unverified} could not be checked`;

    const meta = {
      source: "cron-job.org",
      runDate,
      documents,
      totalBytes,
      users,
      spotCheck: { checked, present, missing, unverified },
    };

    if (mode === "live") {
      await prisma.backupLog.create({ data: { type: "storage", status, message, meta } });
    }
    const counts = { documents, totalBytes, users, checked, present, missing, unverified };
    await auditCronRun(JOB, mode, counts);
    await releaseLease(
      key,
      holder,
      status,
      counts,
      mode === "live" && nextCursor ? { cursor: nextCursor } : undefined,
    );
    // Missing files are an integrity problem, so the call is reported as a
    // failure and cron-job.org raises an alert. Later calls that day see the
    // recorded entry and succeed, which sends the recovery alert.
    return cronJson({ ok: missing === 0, mode, runDate, ...counts }, missing > 0 ? 502 : 200);
  } catch (err: any) {
    console.error("cron storage-verify error:", err?.message ?? err);
    // Uses failedRunDate, not runDate, so the day's catch-up calls still retry.
    if (mode === "live") {
      try {
        await prisma.backupLog.create({
          data: { type: "storage", status: "failed", message: "Storage verification run failed", meta: { source: "cron-job.org", failedRunDate: runDate, error: true } },
        });
      } catch {
        // Recording the failure must not mask the original error.
      }
    }
    await auditCronRun(JOB, mode, { error: true });
    await releaseLease(key, holder, "error", { error: true });
    return cronJson({ ok: false, mode, error: "run_failed" }, 500);
  }
}
