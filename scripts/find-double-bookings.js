#!/usr/bin/env node
// Read-only: lists upcoming times where one student has more than one lesson, with at least
// one of them still booked (for example a cancelled lesson and a lesson the scheduler added
// at the same time). It only reads; it never writes.
//
//   GOOGLE_OAUTH_ACCESS_TOKEN=$(gcloud auth print-access-token) node scripts/find-double-bookings.js
//
// Optional: PROJECT (default student-lesson-tracker-e42f5), DATABASE (default "default"),
// FIRESTORE_BASE (to point at the emulator). Exit code 0: none found, 1: some found, 2: the check failed.
"use strict";

const PROJECT = process.env.PROJECT || "student-lesson-tracker-e42f5";
const DATABASE = process.env.DATABASE || "default";
const BASE = process.env.FIRESTORE_BASE || "https://firestore.googleapis.com";
const TOKEN = process.env.GOOGLE_OAUTH_ACCESS_TOKEN;
const DOCS = BASE + "/v1/projects/" + PROJECT + "/databases/" + DATABASE + "/documents";
const headers = { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json", "x-goog-user-project": PROJECT };

function fail(m) { console.error("ERROR: " + m); process.exit(2); }
if (!TOKEN) fail("set GOOGLE_OAUTH_ACCESS_TOKEN, for example from `gcloud auth print-access-token`.");
const str = (f, k) => (f && f[k] && (f[k].stringValue || f[k].timestampValue)) || "";

async function main() {
  const since = new Date(Date.now() - 86400000).toISOString();
  const res = await fetch(DOCS + ":runQuery", { method: "POST", headers: headers, body: JSON.stringify({ structuredQuery: {
    from: [{ collectionId: "lessons" }],
    where: { fieldFilter: { field: { fieldPath: "start" }, op: "GREATER_THAN_OR_EQUAL", value: { timestampValue: since } } }
  } }) });
  const text = await res.text();
  if (!res.ok) fail("query answered " + res.status + ": " + text.slice(0, 300));
  const lessons = JSON.parse(text).filter((r) => r.document).map((r) => {
    const f = r.document.fields || {};
    return { id: r.document.name.split("/").pop(), student: str(f, "student"), start: str(f, "start"), status: str(f, "status"), source: str(f, "source") || "(none)", created: str(f, "createdAt") };
  });
  const names = {};
  const sres = await fetch(DOCS + "/students?pageSize=500", { headers: headers });
  if (sres.ok) ((await sres.json()).documents || []).forEach((d) => { names[d.name.split("/").pop()] = str(d.fields, "name"); });

  const groups = {};
  lessons.forEach((l) => { const k = l.student + "|" + new Date(l.start).getTime(); (groups[k] = groups[k] || []).push(l); });
  const doubles = Object.values(groups).filter((g) => g.length > 1 && g.some((l) => l.status === "scheduled"))
    .sort((a, b) => new Date(a[0].start) - new Date(b[0].start));
  console.log("Checked " + lessons.length + " lessons from " + since.slice(0, 10) + " on (times in UTC).");
  if (!doubles.length) { console.log("RESULT: no double bookings."); process.exit(0); }
  doubles.forEach((g) => {
    console.log("\n" + (names[g[0].student] || g[0].student) + " at " + g[0].start.slice(0, 16).replace("T", " "));
    g.forEach((l) => console.log("  " + l.status + " | " + l.source + " | created " + l.created.slice(0, 19).replace("T", " ") + "  [" + l.id + "]"));
  });
  console.log("\nRESULT: " + doubles.length + " double booking(s).");
  process.exit(1);
}
main().catch((e) => fail(e.message));
