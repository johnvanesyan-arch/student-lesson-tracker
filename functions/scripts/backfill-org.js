#!/usr/bin/env node
// One-off backfill for multi-teacher scoping, Phase 0 (docs/multi-teacher/PLAN.md, section 12).
//
// Puts every existing record into one org and gives every student an (empty) teacher list:
//   orgs/{org}                          created if missing
//   users                               orgId
//   groups                              orgId, teachers: []           (no teacher = owner only)
//   students                            orgId, teachers: [], cover: [], teacherIds (computed)
//   lessons, history                    orgId, teacherIds copied from the student
//   payments, skips, groupPosts, referrals   orgId
//
// Safe by design:
//   * Dry run unless --apply is given. The dry run reports exactly what would change.
//   * Idempotent: only fields that are missing or out of date are written, so a second run
//     writes nothing. Existing teacher assignments are never replaced.
//   * Never moves a record between orgs: a record that already has another orgId is reported
//     as a conflict and left alone.
//   * Never changes anyone's role (decision D8: roles change in Phase 3, one person at a time).
//   * Refuses to run unless --owner names an existing account with role "tutor".
//
// Usage (from the functions folder, with credentials for the project, for example
// GOOGLE_APPLICATION_CREDENTIALS pointing at a service-account key, or `gcloud auth
// application-default login`):
//
//   node scripts/backfill-org.js --project student-lesson-tracker-e42f5 --owner <uid> --org <orgId> --org-name "School name"
//   node scripts/backfill-org.js ... --apply
//
// --database defaults to "default" (this project's database id), or the emulator's default
// database when FIRESTORE_EMULATOR_HOST is set.

const { computeTeacherIds, sameList } = require("../lib/access");

const PLAIN = ["payments", "skips", "groupPosts", "referrals"];

function parseArgs(argv) {
  const out = { apply: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") out.apply = true;
    else if (a.startsWith("--")) out[a.slice(2)] = argv[++i];
  }
  return out;
}

async function all(db, name) {
  const snap = await db.collection(name).get();
  return snap.docs.map((d) => ({ ref: d.ref, id: d.id, data: d.data() }));
}

// Works out the fields that must change on one record, or null if none do.
// Returns { conflict: true } when the record belongs to another org.
function plan(data, orgId, extra) {
  if (data.orgId && data.orgId !== orgId) return { conflict: true };
  const patch = {};
  if (data.orgId !== orgId) patch.orgId = orgId;
  Object.keys(extra || {}).forEach((k) => {
    const want = extra[k];
    const have = data[k];
    if (Array.isArray(want) ? !(Array.isArray(have) && sameList(have, want)) : have !== want) patch[k] = want;
  });
  return Object.keys(patch).length ? { patch: patch } : null;
}

async function backfill(db, opts) {
  const orgId = opts.org;
  const owner = opts.owner;
  const apply = !!opts.apply;
  const now = opts.now || new Date();
  const log = opts.log || console.log;
  if (!orgId || !owner) throw new Error("--owner and --org are required.");

  const ownerSnap = await db.collection("users").doc(owner).get();
  if (!ownerSnap.exists) throw new Error("No account " + owner + " in users.");
  if (ownerSnap.data().role !== "tutor") {
    throw new Error("Account " + owner + " has role \"" + ownerSnap.data().role + "\", not \"tutor\". Refusing to run.");
  }

  const report = {};
  const writes = [];
  const count = (name, key) => {
    report[name] = report[name] || { scanned: 0, update: 0, conflict: 0, orphan: 0 };
    if (key) report[name][key] += 1;
  };
  const consider = (name, doc, extra) => {
    count(name, "scanned");
    const p = plan(doc.data, orgId, extra);
    if (!p) return;
    if (p.conflict) {
      count(name, "conflict");
      log("  conflict: " + name + "/" + doc.id + " belongs to org " + doc.data.orgId + "; left alone");
      return;
    }
    count(name, "update");
    writes.push({ ref: doc.ref, patch: p.patch });
  };

  // org
  const orgRef = db.collection("orgs").doc(orgId);
  const orgSnap = await orgRef.get();
  count("orgs", "scanned");
  if (!orgSnap.exists) {
    count("orgs", "update");
    writes.push({ ref: orgRef, create: { name: opts.orgName || "", ownerUid: owner, createdAt: now } });
  }

  // users: orgId only. Roles are not touched.
  for (const u of await all(db, "users")) consider("users", u, {});

  // groups: a missing teacher list becomes empty. An existing one is kept as it is.
  const groups = await all(db, "groups");
  for (const g of groups) consider("groups", g, Array.isArray(g.data.teachers) ? {} : { teachers: [] });
  const groupData = groups.map((g) => Object.assign({ id: g.id }, g.data, Array.isArray(g.data.teachers) ? {} : { teachers: [] }));

  // students: computed access list
  const students = await all(db, "students");
  const byId = {};
  for (const s of students) {
    const teachers = Array.isArray(s.data.teachers) ? s.data.teachers : [];
    const cover = Array.isArray(s.data.cover) ? s.data.cover : [];
    const teacherIds = computeTeacherIds(Object.assign({ id: s.id }, s.data, { teachers: teachers, cover: cover }), groupData, now);
    byId[s.id] = { teacherIds: teacherIds, orgId: s.data.orgId || orgId };
    const extra = { teacherIds: teacherIds };
    if (!Array.isArray(s.data.teachers)) extra.teachers = [];
    if (!Array.isArray(s.data.cover)) extra.cover = [];
    consider("students", s, extra);
  }

  // lessons and history: copy the student's list. A record whose student no longer exists
  // gets orgId and an empty list, and is counted as an orphan.
  for (const name of ["lessons", "history"]) {
    for (const d of await all(db, name)) {
      const st = byId[d.data.student];
      if (!st) count(name, "orphan");
      consider(name, d, { teacherIds: st ? st.teacherIds : [] });
    }
  }

  for (const name of PLAIN) {
    for (const d of await all(db, name)) consider(name, d, {});
  }

  log((apply ? "APPLY" : "DRY RUN") + ": org " + orgId + ", owner " + owner);
  Object.keys(report).forEach((k) => {
    const r = report[k];
    log("  " + k.padEnd(12) + " scanned " + r.scanned + ", to update " + r.update +
      (r.conflict ? ", conflicts " + r.conflict : "") + (r.orphan ? ", orphans " + r.orphan : ""));
  });

  if (apply) {
    for (let i = 0; i < writes.length; i += 400) {
      const batch = db.batch();
      writes.slice(i, i + 400).forEach((w) => {
        if (w.create) batch.create(w.ref, w.create);
        else batch.update(w.ref, w.patch);
      });
      await batch.commit();
    }
    log("  wrote " + writes.length + " records");
  }

  const missing = await verify(db, orgId);
  log("  still missing orgId/teacherIds: " + missing.total + (missing.total ? " " + JSON.stringify(missing.byCollection) : ""));
  return { report: report, writes: writes.length, missing: missing };
}

// Records that still lack the new fields. After --apply this must be 0 (conflicts excepted).
async function verify(db, orgId) {
  const byCollection = {};
  let total = 0;
  const check = (name, docs, needsTeacherIds) => {
    const n = docs.filter((d) => !d.data.orgId || (needsTeacherIds && !Array.isArray(d.data.teacherIds))).length;
    if (n) byCollection[name] = n;
    total += n;
  };
  check("users", await all(db, "users"), false);
  check("groups", await all(db, "groups"), false);
  for (const name of ["students", "lessons", "history"]) check(name, await all(db, name), true);
  for (const name of PLAIN) check(name, await all(db, name), false);
  return { total: total, byCollection: byCollection, orgId: orgId };
}

module.exports = { backfill, verify, plan };

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  const { initializeApp } = require("firebase-admin/app");
  const { getFirestore } = require("firebase-admin/firestore");
  const app = initializeApp(args.project ? { projectId: args.project } : undefined);
  const dbId = args.database || (process.env.FIRESTORE_EMULATOR_HOST ? "" : "default");
  const db = dbId ? getFirestore(app, dbId) : getFirestore(app);
  backfill(db, { owner: args.owner, org: args.org, orgName: args["org-name"], apply: args.apply })
    .then((r) => process.exit(r.missing.total && args.apply ? 2 : 0))
    .catch((e) => { console.error("backfill failed: " + e.message); process.exit(1); });
}
