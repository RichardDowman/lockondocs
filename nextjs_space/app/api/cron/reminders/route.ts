export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import {
  sendAppEmail,
  baseUrl,
  reminderSoonEmailHtml,
  reminderExpiredEmailHtml,
} from "@/lib/email";
import { EMAIL_REMINDER_SOON_DAYS, daysUntil, todayUtc } from "@/lib/reminders";
import {
  CRON_TIME_BUDGET_MS,
  auditCronRun,
  cronJson,
  releaseLease,
  startCronRun,
} from "@/lib/cron";

const JOB = "reminders";
const BATCH = 20;
// A document whose send failed is not retried by the same evening's catch-up
// calls, only by the next day's run, so one bad address cannot fail every call.
const FAILED_RETRY_AFTER_MS = 20 * 3_600_000;

// POST /api/cron/reminders
//
// Sends the branded expiry reminder emails (one "expiring soon" at 30 days and
// one "expired" per expiry cycle). Called by cron-job.org with its own secret
// (CRON_SECRET_REMINDERS). Works in short chunks inside an 18 second budget
// and reports what is left, so later catch-up calls finish the work.
//
// Never sends twice: each document is claimed by a conditional update of its
// sent flag BEFORE the email goes out, so an overlapping or repeated call finds
// the flag already set. If the send fails the claim is reverted. A crash between
// claim and send can lose one email but can never duplicate one.
export async function POST(req: NextRequest) {
  const start = await startCronRun(req, JOB, "CRON_SECRET_REMINDERS");
  if (start.refused) return start.refused;
  const { mode, testUserId, key, holder } = start;
  const began = Date.now();

  let soonSent = 0;
  let expiredSent = 0;
  let failed = 0;
  let deferred = 0;
  let alreadyDone = 0;
  let wouldSend = 0;
  let examined = 0;
  let done = false;
  const attempted: string[] = [];

  try {
    const now = new Date();
    const today = todayUtc(now);
    const soonCutoff = new Date(
      today.getTime() + (EMAIL_REMINDER_SOON_DAYS + 1) * 86_400_000,
    );
    const base = baseUrl() || "https://vault.lockondocs.app";
    const dateFmt = new Intl.DateTimeFormat("en-US", {
      day: "numeric",
      month: "long",
      year: "numeric",
      timeZone: "UTC",
    });

    const where = (exclude: string[]): Prisma.DocumentWhereInput => ({
      expiryDate: { not: null, lt: soonCutoff },
      reminderDismissedAt: null,
      user: { emailRemindersEnabled: true, suspendedAt: null, deletedAt: null },
      OR: [{ reminderSoonSentAt: null }, { reminderExpiredSentAt: null }],
      ...(testUserId ? { userId: testUserId } : {}),
      ...(exclude.length ? { id: { notIn: exclude } } : {}),
    });

    while (Date.now() - began < CRON_TIME_BUDGET_MS) {
      const docs = await prisma.document.findMany({
        where: where(attempted),
        orderBy: { id: "asc" },
        take: BATCH,
        select: {
          id: true,
          name: true,
          expiryDate: true,
          reminderSoonSentAt: true,
          reminderExpiredSentAt: true,
          userId: true,
          folder: { select: { name: true } },
          user: { select: { email: true, name: true } },
        },
      });
      if (docs.length === 0) {
        done = true;
        break;
      }

      const recentFailures = await prisma.emailLog.findMany({
        where: {
          documentId: { in: docs.map((d) => d.id) },
          status: "failed",
          type: { in: ["reminder_soon", "reminder_expired"] },
          createdAt: { gt: new Date(Date.now() - FAILED_RETRY_AFTER_MS) },
        },
        select: { documentId: true, type: true },
      });
      const failedKeys = new Set(recentFailures.map((f) => `${f.documentId}:${f.type}`));

      for (const d of docs) {
        if (Date.now() - began >= CRON_TIME_BUDGET_MS) break;
        attempted.push(d.id);
        if (!d.expiryDate || !d.user?.email) continue;
        examined += 1;
        const days = daysUntil(d.expiryDate, now);
        const expired = days < 0;
        const flagValue = (v: Date | null) =>
          expired ? { reminderExpiredSentAt: v } : { reminderSoonSentAt: v };
        const logType = expired ? "reminder_expired" : "reminder_soon";
        if (expired ? d.reminderExpiredSentAt : d.reminderSoonSentAt) {
          alreadyDone += 1;
          continue;
        }
        if (failedKeys.has(`${d.id}:${logType}`)) {
          deferred += 1;
          continue;
        }
        if (mode === "dry-run") {
          wouldSend += 1;
          continue;
        }

        // Claim first. Only one caller can move the flag from null to a value,
        // and only while the expiry date is still the one we read.
        const claimAt = new Date();
        const claim = await prisma.document.updateMany({
          where: { id: d.id, expiryDate: d.expiryDate, ...flagValue(null) },
          data: flagValue(claimAt),
        });
        if (claim.count !== 1) {
          alreadyDone += 1;
          continue;
        }

        let ok: boolean;
        if (mode === "test") {
          ok = true; // Fixture run: email sending is stubbed out.
        } else {
          const args = {
            recipientName: d.user.name,
            documentName: d.name,
            folderName: d.folder?.name ?? "",
            expiryLabel: dateFmt.format(d.expiryDate),
            daysRemaining: days,
            ctaUrl: `${base}/document/${d.id}`,
          };
          ok = await sendAppEmail({
            recipientEmail: d.user.email,
            subject: expired ? `Expired: ${d.name}` : `Expiring soon: ${d.name}`,
            html: expired ? reminderExpiredEmailHtml(args) : reminderSoonEmailHtml(args),
            logType,
            userId: d.userId,
            documentId: d.id,
          });
        }

        if (ok) {
          if (expired) expiredSent += 1;
          else soonSent += 1;
        } else {
          failed += 1;
          await prisma.document.updateMany({
            where: { id: d.id, ...flagValue(claimAt) },
            data: flagValue(null),
          });
        }
      }
    }

    const remaining = done ? 0 : await prisma.document.count({ where: where(attempted) });
    if (remaining === 0) done = true;
    const counts = {
      examined,
      soonSent,
      expiredSent,
      failed,
      deferred,
      alreadyDone,
      remaining,
      done,
      ...(mode === "dry-run" ? { wouldSend } : {}),
    };
    const sent = soonSent + expiredSent;
    // Every attempted send failing (for example the mail provider is down) is
    // reported as a failure so cron-job.org raises an alert.
    const allFailed = failed > 0 && sent === 0;
    await auditCronRun(JOB, mode, counts);
    await releaseLease(key, holder, allFailed ? "send_failed" : "ok", counts);
    return cronJson({ ok: !allFailed, mode, ...counts }, allFailed ? 502 : 200);
  } catch (err: any) {
    console.error("cron reminders error:", err?.message ?? err);
    const counts = { examined, soonSent, expiredSent, failed, error: true };
    await auditCronRun(JOB, mode, counts);
    await releaseLease(key, holder, "error", counts);
    return cronJson({ ok: false, mode, error: "run_failed", soonSent, expiredSent, failed }, 500);
  }
}
