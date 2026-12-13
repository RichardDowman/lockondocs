// Local checks for /api/cron/* (preview only). Run against the local dev server:
//   yarn tsx --require dotenv/config scripts/test-cron.ts
// Sends no real email and changes no real user data: live data is only read in
// dry-run mode, and write paths run in test mode against a disposable fixture
// user that is deleted at the end. Secrets are read from .env, never printed.
import { randomBytes } from "crypto";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const BASE = process.env.CRON_TEST_BASE ?? "http://localhost:3000";
const SECRETS: Record<string, string> = {
  reminders: process.env.CRON_SECRET_REMINDERS ?? "",
  "storage-verify": process.env.CRON_SECRET_STORAGE_VERIFY ?? "",
};
let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, extra = "") {
  if (ok) pass += 1;
  else fail += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? "  " + extra : ""}`);
}
async function call(job: string, opts: { method?: string; auth?: string | null; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  const auth = opts.auth === undefined ? `Bearer ${SECRETS[job]}` : opts.auth;
  if (auth) headers.authorization = auth;
  const res = await fetch(`${BASE}/api/cron/${job}`, { method: opts.method ?? "POST", headers });
  let body: any = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, body };
}
async function liveSnapshot() {
  const [soon, expired, emails, audits, backups] = await Promise.all([
    prisma.document.count({ where: { reminderSoonSentAt: { not: null } } }),
    prisma.document.count({ where: { reminderExpiredSentAt: { not: null } } }),
    prisma.emailLog.count(),
    prisma.auditLog.count({ where: { action: { startsWith: "cron." } } }),
    prisma.backupLog.count(),
  ]);
  return JSON.stringify({ soon, expired, emails, audits, backups });
}

async function main() {
  for (const job of Object.keys(SECRETS)) {
    check(`${job}: secret configured (32+ chars)`, SECRETS[job].length >= 32);
    let r = await call(job, { auth: null });
    check(`${job}: missing secret -> 401`, r.status === 401, `got ${r.status}`);
    r = await call(job, { auth: `Bearer ${randomBytes(36).toString("hex")}` });
    check(`${job}: wrong secret -> 401`, r.status === 401, `got ${r.status}`);
    r = await call(job, { auth: `Bearer ${SECRETS[job].slice(0, -1)}` });
    check(`${job}: secret missing last char -> 401`, r.status === 401, `got ${r.status}`);
    r = await call(job, { auth: SECRETS[job] });
    check(`${job}: secret without Bearer -> 401`, r.status === 401, `got ${r.status}`);
    const other = job === "reminders" ? "storage-verify" : "reminders";
    r = await call(job, { auth: `Bearer ${SECRETS[other]}`, headers: { "x-cron-dry-run": "1" } });
    check(`${job}: other job's secret -> 401`, r.status === 401, `got ${r.status}`);
    r = await call(job, { method: "GET" });
    check(`${job}: GET -> 405`, r.status === 405, `got ${r.status}`);
    r = await call(job, { method: "PUT" });
    check(`${job}: PUT -> 405`, r.status === 405, `got ${r.status}`);
  }

  // Dry run on real data: counts only, nothing sent or written.
  const before = await liveSnapshot();
  let r = await call("reminders", { headers: { "x-cron-dry-run": "1" } });
  check("reminders: dry run -> 200", r.status === 200 && r.body?.mode === "dry-run", JSON.stringify(r.body));
  r = await call("storage-verify", { headers: { "x-cron-dry-run": "1" } });
  check("storage-verify: dry run -> 200 or 502", (r.status === 200 || r.status === 502) && r.body?.mode === "dry-run", `${r.status} ${JSON.stringify(r.body)}`);
  const after = await liveSnapshot();
  check("dry runs changed no live flags, emails, audit or backup rows", before === after);
  const bodyText = JSON.stringify(r.body);
  check("responses carry no emails or paths", !/@|uploads\//.test(bodyText));

  // Fixture user for the write paths (test mode: email sending is stubbed).
  const tag = randomBytes(6).toString("hex");
  const user = await prisma.user.create({
    data: { email: `cron-fixture-${tag}@example.invalid`, password: "x", name: "Cron Fixture", emailRemindersEnabled: true },
  });
  const t = { "x-cron-test-user": user.id };
  try {
    const folder = await prisma.folder.create({ data: { userId: user.id, name: "Fixture" } });
    const day = 86_400_000;
    const today = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()));
    const mk = (name: string, offsetDays: number) =>
      prisma.document.create({
        data: {
          userId: user.id,
          folderId: folder.id,
          name,
          cloudStoragePath: `cron-fixture/${tag}/${name}.jpg`,
          fileSize: 1000,
          expiryDate: new Date(today.getTime() + offsetDays * day),
        },
      });
    const soonDoc = await mk("soon", 10);
    const expiredDoc = await mk("expired", -5);
    await mk("later", 60);

    r = await call("reminders", { headers: t });
    check("test run: 1 soon + 1 expired sent, done", r.status === 200 && r.body?.soonSent === 1 && r.body?.expiredSent === 1 && r.body?.done === true && r.body?.remaining === 0, JSON.stringify(r.body));
    const flags = await prisma.document.findMany({ where: { userId: user.id }, select: { name: true, reminderSoonSentAt: true, reminderExpiredSentAt: true } });
    const f = Object.fromEntries(flags.map((x) => [x.name, x]));
    check("flags set only where an email was sent", !!f.soon.reminderSoonSentAt && !f.soon.reminderExpiredSentAt && !!f.expired.reminderExpiredSentAt && !f.expired.reminderSoonSentAt && !f.later.reminderSoonSentAt);

    r = await call("reminders", { headers: t });
    check("repeat call sends nothing", r.status === 200 && r.body?.soonSent === 0 && r.body?.expiredSent === 0 && r.body?.alreadyDone === 2, JSON.stringify(r.body));

    // Overlap: reset the fixture flags, then fire 6 calls at once.
    await prisma.document.updateMany({ where: { userId: user.id }, data: { reminderSoonSentAt: null, reminderExpiredSentAt: null } });
    const burst = await Promise.all(Array.from({ length: 6 }, () => call("reminders", { headers: t })));
    const sent = burst.reduce((n, x) => n + (x.body?.soonSent ?? 0) + (x.body?.expiredSent ?? 0), 0);
    const skipped = burst.filter((x) => x.body?.skipped === "already_running").length;
    check("6 overlapping calls: exactly 2 emails in total", sent === 2, `sent=${sent} skipped=${skipped} statuses=${burst.map((x) => x.status).join(",")}`);
    check("overlapping calls all return 200", burst.every((x) => x.status === 200));

    // Lease held by another run: the call must step aside.
    await prisma.cronLease.upsert({
      where: { job: "reminders:test" },
      update: { holder: "other", lockedUntil: new Date(Date.now() + 30_000) },
      create: { job: "reminders:test", holder: "other", lockedUntil: new Date(Date.now() + 30_000) },
    });
    await prisma.document.updateMany({ where: { id: soonDoc.id }, data: { reminderSoonSentAt: null } });
    r = await call("reminders", { headers: t });
    check("held lease -> skipped already_running, nothing sent", r.status === 200 && r.body?.skipped === "already_running", JSON.stringify(r.body));
    const still = await prisma.document.findUnique({ where: { id: soonDoc.id }, select: { reminderSoonSentAt: true } });
    check("held lease left the document untouched", still?.reminderSoonSentAt === null);
    // Expired lease: the next call takes over.
    await prisma.cronLease.update({ where: { job: "reminders:test" }, data: { lockedUntil: new Date(Date.now() - 1000) } });
    r = await call("reminders", { headers: t });
    check("expired lease is taken over, pending email sent once", r.status === 200 && r.body?.soonSent === 1, JSON.stringify(r.body));

    // Storage verification on the fixture only.
    r = await call("storage-verify", { headers: t });
    check("storage test run counts fixture only", r.body?.mode === "test" && r.body?.documents === 3 && r.body?.users === 1 && r.body?.totalBytes === 3000 && r.body?.checked === 3, `${r.status} ${JSON.stringify(r.body)}`);
    check("fake fixture files are not reported present", r.body?.present === 0, `missing=${r.body?.missing} unverified=${r.body?.unverified}`);
    void expiredDoc;
  } finally {
    await prisma.user.delete({ where: { id: user.id } });
    for (const job of ["reminders:test", "reminders:dry-run", "storage-verify:test", "storage-verify:dry-run"]) {
      await prisma.cronLease.delete({ where: { job } }).catch(() => undefined);
    }
  }
  const final = await liveSnapshot();
  check("live flags, emails, audit and backup rows unchanged at the end", final === before);
  const leftover = await prisma.user.count({ where: { email: { startsWith: "cron-fixture-" } } });
  check("fixture removed", leftover === 0);
  console.log(`\n${pass} passed, ${fail} failed`);
  await prisma.$disconnect();
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => {
  console.error(e?.message ?? e);
  await prisma.$disconnect();
  process.exit(1);
});
