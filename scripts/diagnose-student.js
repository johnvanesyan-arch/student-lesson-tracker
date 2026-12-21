#!/usr/bin/env node
// Read-only: prints one student's weekly times, lessons around a date range, remembered
// skipped times and recent history, to find out why the scheduler booked a lesson.
// It only reads; it never writes.
//
//   GOOGLE_OAUTH_ACCESS_TOKEN=$(gcloud auth print-access-token) node scripts/diagnose-student.js Aris 2026-12-15 2027-01-20
//
// Optional: PROJECT (default student-lesson-tracker-e42f5), DATABASE (default "default"),
// FIRESTORE_BASE (to point at the emulator).
"use strict";

const PROJECT = process.env.PROJECT || "student-lesson-tracker-e42f5";
const DATABASE = process.env.DATABASE || "default";
const BASE = process.env.FIRESTORE_BASE || "https://firestore.googleapis.com";
const TOKEN = process.env.GOOGLE_OAUTH_ACCESS_TOKEN;
const [name, fromArg, toArg] = process.argv.slice(2);
const DOCS = BASE + "/v1/projects/" + PROJECT + "/databases/" + DATABASE + "/documents";

function fail(m) { console.error("ERROR: " + m); process.exit(2); }
if (!TOKEN) fail("set GOOGLE_OAUTH_ACCESS_TOKEN, for example from `gcloud auth print-access-token`.");
if (!name) fail("usage: node scripts/diagnose-student.js <name> [from YYYY-MM-DD] [to YYYY-MM-DD]");
const from = new Date((fromArg || new Date(Date.now() - 14 * 86400000).toISOString().slice(0, 10)) + "T00:00:00Z");
const to = new Date((toArg || new Date(Date.now() + 42 * 86400000).toISOString().slice(0, 10)) + "T23:59:59Z");

function val(v) {
  if (!v) return null;
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("timestampValue" in v) return v.timestampValue;
  if ("nullValue" in v) return null;
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(val);
  if ("mapValue" in v) { const o = {}; Object.entries(v.mapValue.fields || {}).forEach(([k, x]) => { o[k] = val(x); }); return o; }
  return JSON.stringify(v);
}
function plain(doc) { const o = { id: doc.name.split("/").pop() }; Object.entries(doc.fields || {}).forEach(([k, v]) => { o[k] = val(v); }); return o; }

async function query(collection, filters) {
  const where = filters.length === 1 ? { fieldFilter: filters[0] } : { compositeFilter: { op: "AND", filters: filters.map((f) => ({ fieldFilter: f })) } };
  const res = await fetch(DOCS + ":runQuery", {
    method: "POST",
    headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json", "x-goog-user-project": PROJECT },
    body: JSON.stringify({ structuredQuery: { from: [{ collectionId: collection }], where: where } })
  });
  const text = await res.text();
  if (!res.ok) fail("query " + collection + " answered " + res.status + ": " + text.slice(0, 300));
  return JSON.parse(text).filter((r) => r.document).map((r) => plain(r.document));
}
const eq = (field, v) => ({ field: { fieldPath: field }, op: "EQUAL", value: v });
const ts = (d) => (d ? String(d).slice(0, 19).replace("T", " ") : "-");

async function main() {
  const res = await fetch(DOCS + "/students?pageSize=300", { headers: { Authorization: "Bearer " + TOKEN, "x-goog-user-project": PROJECT } });
  const text = await res.text();
  if (!res.ok) fail("list students answered " + res.status + ": " + text.slice(0, 300));
  const students = (JSON.parse(text).documents || []).map(plain).filter((s) => String(s.name || "").toLowerCase().indexOf(name.toLowerCase()) !== -1);
  if (!students.length) fail("no student whose name contains \"" + name + "\"");
  const settings = await fetch(DOCS + "/config/app", { headers: { Authorization: "Bearer " + TOKEN, "x-goog-user-project": PROJECT } }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (settings && settings.fields) console.log("School time zone: " + (val(settings.fields.timezone) || "(not set)"));
  console.log("All times below are UTC. Range: " + from.toISOString().slice(0, 10) + " to " + to.toISOString().slice(0, 10) + "\n");

  for (const s of students) {
    console.log("=== " + s.name + "  (id " + s.id + ")");
    console.log("remaining " + s.remaining + " / bought " + s.bought + ", paused " + !!s.paused + ", archived " + !!s.archived + ", updated " + ts(s.updatedAt));
    console.log("weekly times: " + JSON.stringify(s.slots || []));
    const lessons = (await query("lessons", [eq("student", { stringValue: s.id })]))
      .filter((l) => l.start && new Date(l.start) >= from && new Date(l.start) <= to)
      .sort((a, b) => new Date(a.start) - new Date(b.start));
    console.log("\nLessons (start | status | source | created | updated | other):");
    lessons.forEach((l) => {
      const extra = ["skippedDate", "cancelledByArchive", "requestType", "requestStatus", "lateCancel", "noShow", "group"]
        .filter((k) => l[k]).map((k) => k + "=" + l[k]).join(" ");
      console.log("  " + ts(l.start) + " | " + l.status + " | " + (l.source || "(none)") + " | " + ts(l.createdAt) + " | " + ts(l.updatedAt) + (extra ? " | " + extra : "") + "  [" + l.id + "]");
    });
    const skips = (await query("skips", [eq("student", { stringValue: s.id })])).sort((a, b) => new Date(a.start) - new Date(b.start));
    console.log("\nRemembered skipped times (start | reason | created):");
    skips.forEach((k) => console.log("  " + ts(k.start) + " | " + k.reason + " | " + ts(k.createdAt) + (k.group ? " | group " + k.group : "")));
    if (!skips.length) console.log("  (none)");
    const history = (await query("history", [eq("student", { stringValue: s.id })]))
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 15);
    console.log("\nLatest history (created | type | change | left after | note):");
    history.forEach((h) => console.log("  " + ts(h.createdAt) + " | " + h.type + " | " + h.delta + " | " + h.after + " | " + (h.note || "")));
    console.log("");
  }
}
main().catch((e) => fail(e.message));
