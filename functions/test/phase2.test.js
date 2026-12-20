// Phase 2 of multi-teacher scoping: server permissions (PLAN 8.2, 4.4), restamping,
// targeted notifications (9), clash checks per teacher, cover expiry (11), staff accounts (8.4).
// Same emulators as phase0.test.js; run with `npm test` from the functions folder.

const PROJECT = "demo-phase0";
process.env.GCLOUD_PROJECT = PROJECT;
process.env.GOOGLE_CLOUD_PROJECT = PROJECT;
process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8085";
process.env.FIREBASE_AUTH_EMULATOR_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || "127.0.0.1:9099";
process.env.FIREBASE_CONFIG = JSON.stringify({ projectId: PROJECT });

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const fns = require("../index.js");
const { getFirestore, Timestamp } = require("firebase-admin/firestore");
const { getAuth } = require("firebase-admin/auth");

const db = getFirestore();
const auth = getAuth();
let server;
let base;
const tokens = {};

async function clearAll() {
  await fetch("http://" + process.env.FIRESTORE_EMULATOR_HOST + "/emulator/v1/projects/" + PROJECT + "/databases/(default)/documents", { method: "DELETE" });
  await fetch("http://" + process.env.FIREBASE_AUTH_EMULATOR_HOST + "/emulator/v1/projects/" + PROJECT + "/accounts", { method: "DELETE" });
}

async function signIn(email) {
  const r = await fetch("http://" + process.env.FIREBASE_AUTH_EMULATOR_HOST +
    "/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: email, password: "password123", returnSecureToken: true })
  });
  const j = await r.json();
  if (!j.idToken) throw new Error("sign-in failed: " + JSON.stringify(j));
  return j.idToken;
}

async function makeUser(uid, role, orgId) {
  await auth.createUser({ uid: uid, email: uid + "@x.test", password: "password123" });
  await db.doc("users/" + uid).set({ name: uid, email: uid + "@x.test", role: role, orgId: orgId });
  tokens[uid] = await signIn(uid + "@x.test");
}

async function call(uid, method, path, body) {
  const r = await fetch(base + path, {
    method: method,
    headers: Object.assign({ "Content-Type": "application/json" }, uid ? { Authorization: "Bearer " + tokens[uid] } : {}),
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

const get = async (path) => (await db.doc(path).get()).data();
const at = (hoursFromNow) => Timestamp.fromDate(new Date(Date.now() + hoursFromNow * 3600000));
const recipients = async (type) => (await db.collection("notifications").where("type", "==", type).get())
  .docs.map((d) => d.data().user).sort();

// Org org1: owner, teachers tA and tB. Org org2: teacher tX. Student account u1 (student sA).
//   sA: own teacher tA, member of group g (taught by tB)  -> teacherIds [tA, tB]
//   sB: own teacher tB                                     -> teacherIds [tB]
//   sO: no teacher (owner's own student)                   -> teacherIds []
async function seed() {
  await makeUser("owner", "tutor", "org1");
  await makeUser("tA", "teacher", "org1");
  await makeUser("tB", "teacher", "org1");
  await makeUser("tX", "teacher", "org2");
  await makeUser("u1", "student", "org1");
  const st = (id, user, teachers, teacherIds) => db.doc("students/" + id).set({
    name: id, user: user, orgId: "org1", teachers: teachers, cover: [], teacherIds: teacherIds,
    remaining: 5, bought: 10, unpaid: true, slots: [], perWeek: 0, paused: false, archived: false, threshold: 0
  });
  await st("sA", "u1", ["tA"], ["tA", "tB"]);
  await st("sB", "", ["tB"], ["tB"]);
  await st("sO", "", [], []);
  await db.doc("groups/g").set({ name: "G", orgId: "org1", members: ["sA"], teachers: ["tB"], slots: [{ day: 3, time: "17:00", duration: 60 }] });
  const ls = (id, student, user, teacherIds, hours, extra) => db.doc("lessons/" + id).set(Object.assign({
    student: student, user: user, orgId: "org1", teacherIds: teacherIds, status: "scheduled",
    start: at(hours), duration: 60, source: "manual", note: "", requestStatus: ""
  }, extra || {}));
  await ls("lA_group", "sA", "u1", ["tA", "tB"], 24, { source: "group", group: "g", groupName: "G" });
  await ls("lA_own", "sA", "u1", ["tA", "tB"], 48);
  const same = at(30); // lB and lO start at exactly the same moment
  await ls("lB", "sB", "", ["tB"], 30, { start: same });
  await ls("lO", "sO", "", [], 30, { start: same });
}

before(async () => {
  server = http.createServer(fns.api);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = "http://127.0.0.1:" + server.address().port + "/api";
});
after(async () => { await new Promise((r) => server.close(r)); });
beforeEach(async () => { await clearAll(); await seed(); });

/* ---------- seeing ---------- */

test("a teacher sees their students and gets 404 for anyone else's, including another org's teacher", async () => {
  assert.equal((await call("tA", "GET", "/students/sA")).status, 200);
  assert.equal((await call("tA", "GET", "/students/sB")).status, 404);
  assert.equal((await call("tA", "GET", "/students/sO")).status, 404);
  assert.equal((await call("tX", "GET", "/students/sA")).status, 404);
  assert.equal((await call("owner", "GET", "/students/sB")).status, 200);
});

test("/me reports role and org", async () => {
  const r = await call("tA", "GET", "/me");
  assert.equal(r.body.role, "teacher");
  assert.equal(r.body.orgId, "org1");
});

test("groups list: teacher gets their students' groups, without money; classmates they can't see by name only", async () => {
  await db.doc("groups/g").update({ members: ["sA", "sB"] });
  const a = await call("tA", "GET", "/groups");
  assert.equal(a.status, 200);
  assert.equal(a.body.groups.length, 1);
  const g = a.body.groups[0];
  assert.equal(g.teaching, false);
  const sA = g.memberDetails.find((m) => m.id === "sA");
  const sB = g.memberDetails.find((m) => m.id === "sB");
  assert.equal(sA.unpaid, undefined);
  assert.equal(sA.remaining, 5);
  assert.deepEqual(sB, { id: "sB", name: "sB", limited: true });
  const own = await call("owner", "GET", "/groups");
  assert.equal(own.body.groups[0].memberDetails.find((m) => m.id === "sA").unpaid, true);
  await db.doc("groups/g").update({ members: ["sB"] });
  assert.equal((await call("tA", "GET", "/groups")).body.groups.length, 0);
});

/* ---------- acting: per lesson (D9) ---------- */

test("teacher marks their own individual lesson done; the package and history follow", async () => {
  const r = await call("tA", "POST", "/students/sA/lesson-done", { lessonId: "lA_own" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await get("lessons/lA_own")).status, "done");
  assert.equal((await get("students/sA")).remaining, 4);
  const h = (await db.collection("history").where("student", "==", "sA").get()).docs.map((d) => d.data());
  assert.equal(h.length, 1);
  assert.deepEqual(h[0].teacherIds, ["tA", "tB"]);
});

test("individual teacher cannot mark the group teacher's lesson, and vice versa", async () => {
  assert.equal((await call("tA", "POST", "/students/sA/lesson-done", { lessonId: "lA_group" })).status, 403);
  assert.equal((await call("tB", "POST", "/students/sA/lesson-done", { lessonId: "lA_own" })).status, 403);
  assert.equal((await get("lessons/lA_group")).status, "scheduled");
  assert.equal((await get("lessons/lA_own")).status, "scheduled");
});

test("lesson-done with no lesson picked: a teacher gets their next lesson, not the group lesson before it", async () => {
  const r = await call("tA", "POST", "/students/sA/lesson-done", {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await get("lessons/lA_group")).status, "scheduled");
  assert.equal((await get("lessons/lA_own")).status, "done");
  // tB teaches sA only in the group: the group lesson is theirs
  await call("tB", "POST", "/students/sA/lesson-done", {});
  assert.equal((await get("lessons/lA_group")).status, "done");
});

test("lesson edits: own lesson yes; package flag owner-only; other lessons refused", async () => {
  assert.equal((await call("tA", "PATCH", "/lessons/lA_own", { note: "good" })).status, 200);
  assert.equal((await get("lessons/lA_own")).note, "good");
  assert.equal((await call("tA", "PATCH", "/lessons/lA_own", { alreadyCounted: true })).status, 403);
  assert.equal((await call("tA", "PATCH", "/lessons/lA_own", { note: "again", alreadyCounted: false })).status, 200); // unchanged flag, as the form sends it
  assert.equal((await call("tA", "PATCH", "/lessons/lA_group", { note: "x" })).status, 403);
  assert.equal((await call("tA", "PATCH", "/lessons/lB", { note: "x" })).status, 404);
  assert.equal((await call("tA", "POST", "/lessons/lB/undo-done", {})).status, 404);
});

test("adding lessons: own student yes, others no", async () => {
  const start = new Date(Date.now() + 72 * 3600000).toISOString();
  const ok = await call("tA", "POST", "/lessons", { studentId: "sA", start: start, duration: 60 });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.deepEqual((await get("lessons/" + ok.body.lesson.id)).teacherIds, ["tA", "tB"]);
  assert.equal((await call("tA", "POST", "/lessons", { studentId: "sB", start: start })).status, 404);
  assert.equal((await call("tB", "POST", "/lessons", { studentId: "sA", start: start })).status, 403); // group teacher only
});

test("group lessons: only the group's teachers act on them", async () => {
  const start = (await get("lessons/lA_group")).start.toDate().toISOString();
  assert.equal((await call("tA", "PATCH", "/group-lessons", { groupId: "g", start: start, note: "x" })).status, 404);
  assert.equal((await call("tB", "PATCH", "/group-lessons", { groupId: "g", start: start, note: "hi" })).status, 200);
  assert.equal((await get("lessons/lA_group")).note, "hi");
  assert.equal((await call("tA", "GET", "/groups/g/posts")).status, 404);
  assert.equal((await call("tB", "GET", "/groups/g/posts")).status, 200);
});

test("mark the whole day: a teacher marks only the lessons they teach", async () => {
  await db.doc("lessons/lA_own").update({ start: at(-1) });
  await db.doc("lessons/lA_group").update({ start: at(-1.5) });
  await db.doc("lessons/lB").update({ start: at(-2) });
  const today = new Date(Date.now() - 3600000).toISOString().slice(0, 10);
  const r = await call("tA", "POST", "/day/done", { date: today });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await get("lessons/lA_own")).status, "done");
  assert.equal((await get("lessons/lA_group")).status, "scheduled");
  assert.equal((await get("lessons/lB")).status, "scheduled");
});

test("owner-only endpoints refuse teachers; teacher endpoints refuse students", async () => {
  for (const [m, p, b] of [["GET", "/payments"], ["GET", "/export"], ["GET", "/referrals"], ["GET", "/tutors"],
    ["POST", "/students", { name: "x", bought: 1, remaining: 1 }], ["DELETE", "/lessons/lA_own"],
    ["POST", "/students/sA/package", { size: 5 }], ["POST", "/schedule/skip-date", { date: "2027-01-01" }],
    ["POST", "/settings/timezone", { timezone: "UTC" }], ["POST", "/scheduler/run"], ["POST", "/groups", { name: "x" }]]) {
    assert.equal((await call("tA", m, p, b)).status, 403, m + " " + p);
  }
  assert.equal((await call("u1", "GET", "/students/sA")).status, 403);
  assert.equal((await call("u1", "GET", "/groups")).status, 403);
  assert.equal((await call("owner", "GET", "/payments")).status, 200);
});

test("a group-only teacher reads a student but cannot change their link, materials or message them", async () => {
  // tB sees sA only through the group; tA is sA's own teacher.
  assert.equal((await call("tB", "GET", "/students/sA")).status, 200);
  assert.equal((await call("tB", "POST", "/students/sA/link", { callUrl: "https://x.test/b" })).status, 403);
  assert.equal((await call("tB", "POST", "/students/sA/materials", { title: "x", url: "https://x.test/m" })).status, 403);
  assert.equal((await call("tB", "POST", "/students/sA/notify", { title: "hi" })).status, 403);
  assert.equal((await call("tA", "POST", "/students/sA/link", { callUrl: "https://x.test/a" })).status, 200);
  assert.equal((await get("students/sA")).callUrl, "https://x.test/a");
  const m = await call("tA", "POST", "/students/sA/materials", { title: "W1", url: "https://x.test/w1" });
  assert.equal(m.status, 201, JSON.stringify(m.body));
  const id = (await get("students/sA")).materials[0].id;
  assert.equal((await call("tB", "DELETE", "/students/sA/materials/" + id)).status, 403);
  assert.equal((await get("students/sA")).materials.length, 1);
});

/* ---------- assigning and restamping ---------- */

test("owner assigns teachers: student, lessons and history are restamped", async () => {
  await db.doc("history/h1").set({ student: "sB", user: "", orgId: "org1", teacherIds: ["tB"], type: "lesson" });
  const r = await call("owner", "PATCH", "/students/sB", { teachers: ["tA", "nobody", "u1", "tX"] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const s = await get("students/sB");
  assert.deepEqual(s.teachers, ["tA"]); // unknown, student and other-org uids dropped
  assert.deepEqual(s.teacherIds, ["tA"]);
  assert.deepEqual((await get("lessons/lB")).teacherIds, ["tA"]);
  assert.deepEqual((await get("history/h1")).teacherIds, ["tA"]);
  assert.equal((await call("tA", "GET", "/students/sB")).status, 200);
  assert.equal((await call("tB", "GET", "/students/sB")).status, 404);
});

test("group membership and group teachers flow into members' access", async () => {
  const add = await call("owner", "POST", "/groups/g/members", { studentId: "sB" });
  assert.equal(add.status, 200, JSON.stringify(add.body));
  assert.deepEqual((await get("students/sB")).teacherIds, ["tB"]);
  const patch = await call("owner", "PATCH", "/groups/g", { teachers: ["tA"] });
  assert.equal(patch.status, 200, JSON.stringify(patch.body));
  assert.deepEqual((await get("students/sB")).teacherIds, ["tA", "tB"]);
  assert.deepEqual((await get("students/sA")).teacherIds, ["tA"]);
  assert.deepEqual((await get("lessons/lB")).teacherIds, ["tA", "tB"]);
  assert.equal((await call("owner", "DELETE", "/groups/g/members/sB")).status, 200);
  assert.deepEqual((await get("students/sB")).teacherIds, ["tB"]);
});

test("new student created with a teacher is stamped from the start", async () => {
  const r = await call("owner", "POST", "/students", { name: "New", bought: 2, remaining: 2, perWeek: 0, threshold: 0, teachers: ["tA"] });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const s = await get("students/" + r.body.student.id);
  assert.deepEqual(s.teachers, ["tA"]);
  assert.deepEqual(s.teacherIds, ["tA"]);
  const h = (await db.collection("history").where("student", "==", r.body.student.id).get()).docs[0].data();
  assert.deepEqual(h.teacherIds, ["tA"]);
});

/* ---------- staff accounts ---------- */

test("owner can reset a staff password; nobody else can, and not across orgs", async () => {
  const ok = await call("owner", "POST", "/tutors/tA/reset-password", { password: "newpass123" });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const r = await fetch("http://" + process.env.FIREBASE_AUTH_EMULATOR_HOST +
    "/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "tA@x.test", password: "newpass123", returnSecureToken: true })
  });
  assert.equal(r.status, 200);
  assert.equal((await call("owner", "POST", "/tutors/tA/reset-password", { password: "short" })).status, 400);
  assert.equal((await call("owner", "POST", "/tutors/owner/reset-password", { password: "newpass123" })).status, 400);
  assert.equal((await call("owner", "POST", "/tutors/tX/reset-password", { password: "newpass123" })).status, 404);
  assert.equal((await call("owner", "POST", "/tutors/nobody/reset-password", { password: "newpass123" })).status, 404);
  assert.equal((await call("tB", "POST", "/tutors/tA/reset-password", { password: "newpass123" })).status, 403);
});

test("new staff are teachers; removing one takes them off students and groups", async () => {
  const add = await call("owner", "POST", "/tutors", { name: "Neu", email: "neu@x.test", password: "password123" });
  assert.equal(add.status, 201);
  assert.equal((await get("users/" + add.body.uid)).role, "teacher");
  const list = await call("owner", "GET", "/tutors");
  assert.ok(list.body.tutors.some((t) => t.uid === "tA" && t.role === "teacher"));
  assert.ok(!list.body.tutors.some((t) => t.uid === "tX")); // other org

  const del = await call("owner", "DELETE", "/tutors/tB");
  assert.equal(del.status, 200, JSON.stringify(del.body));
  assert.deepEqual((await get("students/sB")).teachers, []);
  assert.deepEqual((await get("students/sB")).teacherIds, []);
  assert.deepEqual((await get("groups/g")).teachers, []);
  assert.deepEqual((await get("students/sA")).teacherIds, ["tA"]);
  assert.deepEqual((await get("lessons/lB")).teacherIds, []);
});

/* ---------- notifications ---------- */

test("a reschedule request reaches the owner and the student's teachers, not other teachers", async () => {
  await db.doc("students/sB").update({ user: "u1" });
  await db.doc("lessons/lB").update({ user: "u1" });
  const r = await call("u1", "POST", "/lessons/lB/request", { type: "cancel" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(await recipients("request"), ["owner", "tB"]);
});

test("upcoming-lessons summary: owner gets all, each teacher only what they teach", async () => {
  await db.doc("lessons/lA_group").update({ start: at(1) });
  await db.doc("lessons/lA_own").update({ start: at(1.5) });
  await db.doc("lessons/lB").update({ start: at(1.2) });
  await db.doc("lessons/lO").update({ start: at(5) });
  await call("owner", "POST", "/scheduler/run");
  const got = (await db.collection("notifications").where("type", "==", "summary").get()).docs.map((d) => d.data());
  const of = (u) => got.find((n) => n.user === u);
  assert.equal(of("owner").title, "4 lessons coming up");
  assert.equal(of("tA").title, "1 lesson coming up"); // lA_own; not the group lesson
  assert.equal(of("tB").title, "2 lessons coming up"); // group lesson + lB
  assert.equal(of("tX"), undefined);
});

/* ---------- clashes ---------- */

test("clash warning only between lessons that share a teacher; the owner's own students still clash", async () => {
  const when = (await get("lessons/lB")).start.toDate().toISOString(); // lB (tB) and lO (owner) at the same time
  const r1 = await call("owner", "POST", "/lessons", { studentId: "sA", start: when, duration: 60 });
  assert.equal(r1.status, 201, "sA (tA) does not clash with lB (tB) or lO (owner): " + JSON.stringify(r1.body));
  await db.doc("students/sC").set({ name: "sC", user: "", orgId: "org1", teachers: [], cover: [], teacherIds: [], remaining: 3, slots: [], perWeek: 0 });
  const r2 = await call("owner", "POST", "/lessons", { studentId: "sC", start: when, duration: 60 });
  assert.equal(r2.status, 409, "sC (owner) clashes with lO (owner)");
  assert.match(r2.body.error, /sO/);
});

/* ---------- cover ---------- */

test("active cover lets the substitute act; expired cover is removed by the scheduler and access restamped", async () => {
  await db.doc("students/sB").update({ cover: [{ uid: "tA", until: at(2) }], teacherIds: ["tA", "tB"] });
  await db.doc("lessons/lB").update({ teacherIds: ["tA", "tB"] });
  assert.equal((await call("tA", "PATCH", "/lessons/lB", { note: "covering" })).status, 200);
  await db.doc("students/sB").update({ cover: [{ uid: "tA", until: at(-0.1) }] });
  assert.equal((await call("tA", "PATCH", "/lessons/lB", { note: "late" })).status, 403); // visible but no longer theirs
  await call("owner", "POST", "/scheduler/run");
  const s = await get("students/sB");
  assert.deepEqual(s.cover, []);
  assert.deepEqual(s.teacherIds, ["tB"]);
  assert.deepEqual((await get("lessons/lB")).teacherIds, ["tB"]);
  assert.equal((await call("tA", "GET", "/students/sB")).status, 404);
});

test("owner sets cover: the substitute sees and teaches the student, is told once, and losing cover removes access", async () => {
  const until = new Date(Date.now() + 2 * 86400000).toISOString();
  const r = await call("owner", "POST", "/students/sB/cover", { cover: [{ uid: "tA", until: until }] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual((await get("students/sB")).teacherIds, ["tA", "tB"]);
  assert.deepEqual((await get("lessons/lB")).teacherIds, ["tA", "tB"]);
  assert.equal((await call("tA", "GET", "/students/sB")).status, 200);
  assert.equal((await call("tA", "PATCH", "/lessons/lB", { note: "covering" })).status, 200);
  assert.deepEqual(await recipients("schedule"), ["tA"]);

  // Sending the same list again does not notify again.
  assert.equal((await call("owner", "POST", "/students/sB/cover", { cover: [{ uid: "tA", until: until }] })).status, 200);
  assert.deepEqual(await recipients("schedule"), ["tA"]);

  // Clearing the list removes access straight away.
  assert.equal((await call("owner", "POST", "/students/sB/cover", { cover: [] })).status, 200);
  assert.deepEqual((await get("students/sB")).teacherIds, ["tB"]);
  assert.equal((await call("tA", "GET", "/students/sB")).status, 404);
});

test("cover with a later start: nothing changes until the start, then the scheduler lets them in", async () => {
  const day = 86400000;
  const from = new Date(Date.now() + 3 * day).toISOString();
  const until = new Date(Date.now() + 10 * day).toISOString();
  const r = await call("owner", "POST", "/students/sB/cover", { cover: [{ uid: "tA", until: until, from: from }] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.cover[0].from, from);
  const s = await get("students/sB");
  assert.equal(s.cover[0].from.toDate().toISOString(), from);
  assert.deepEqual(s.teacherIds, ["tB"]); // not yet
  assert.equal((await call("tA", "GET", "/students/sB")).status, 404);
  const notes = (await db.collection("notifications").where("user", "==", "tA").get()).docs.map((d) => d.data().body);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /^From .* until /);

  // Saving the same list again keeps the start and does not notify again; the scheduler waits too.
  assert.equal((await call("owner", "POST", "/students/sB/cover", { cover: [{ uid: "tA", until: until, from: from }] })).status, 200);
  await call("owner", "POST", "/scheduler/run");
  assert.ok((await get("students/sB")).cover[0].from);
  assert.deepEqual((await get("students/sB")).teacherIds, ["tB"]);
  assert.equal((await db.collection("notifications").where("user", "==", "tA").get()).size, 1);

  // The start date comes: the next scheduler run restamps the student and the lessons.
  await db.doc("students/sB").update({ cover: [{ uid: "tA", until: at(240), from: at(-0.5) }] });
  await call("owner", "POST", "/scheduler/run");
  assert.deepEqual((await get("students/sB")).teacherIds, ["tA", "tB"]);
  assert.deepEqual((await get("lessons/lB")).teacherIds, ["tA", "tB"]);
  assert.equal((await call("tA", "GET", "/students/sB")).status, 200);
  assert.equal((await call("tA", "PATCH", "/lessons/lB", { note: "covering" })).status, 200);
});

// A fixed-offset zone where the hour right now is in [lo, hi).
function zoneWithHour(lo, hi) {
  for (let off = -12; off <= 14; off++) {
    const tz = off === 0 ? "Etc/GMT" : "Etc/GMT" + (off > 0 ? "-" : "+") + Math.abs(off); // Etc signs are reversed
    const h = Number(new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "2-digit", hour12: false }).format(new Date())) % 24;
    if (h >= lo && h < hi) return tz;
  }
  throw new Error("no zone with hour in " + lo + "-" + hi);
}

test("cover start reminder: sent once on the start day, from 7 am, listing everything it covers", async () => {
  await makeUser("tC", "teacher", "org1");
  const starts = async () => (await db.collection("notifications").where("user", "==", "tC").get()).docs
    .map((d) => d.data()).filter((n) => n.title === "Your cover starts today");
  const started = { uid: "tC", until: at(100), from: at(-1), for: "tB" };
  await db.doc("students/sB").update({ cover: [started] });
  await db.doc("groups/g").update({ cover: [started] });

  // Before 7 am school time: access starts, the reminder waits.
  assert.equal((await call("owner", "POST", "/settings/timezone", { timezone: zoneWithHour(0, 6) })).status, 200);
  await call("owner", "POST", "/scheduler/run");
  assert.deepEqual((await get("students/sB")).teacherIds, ["tB", "tC"]);
  assert.equal((await starts()).length, 0);

  // From 7 am: one reminder naming the student and the group; later runs do not repeat it.
  assert.equal((await call("owner", "POST", "/settings/timezone", { timezone: zoneWithHour(8, 22) })).status, 200);
  await call("owner", "POST", "/scheduler/run");
  await call("owner", "POST", "/scheduler/run");
  const got = await starts();
  assert.equal(got.length, 1);
  assert.match(got[0].body, /sB/);
  assert.match(got[0].body, /G/);

  // Cover without a start date, or a start more than a day ago, gets no reminder.
  await clearAll(); await seed(); await makeUser("tC", "teacher", "org1");
  await call("owner", "POST", "/settings/timezone", { timezone: zoneWithHour(8, 22) });
  await db.doc("students/sB").update({ cover: [{ uid: "tC", until: at(100) }] });
  await db.doc("groups/g").update({ cover: [{ uid: "tC", until: at(100), from: at(-30) }] });
  await call("owner", "POST", "/scheduler/run");
  assert.equal((await starts()).length, 0);
});

test("cover start: bad dates are refused; a start in the past or today means now", async () => {
  const day = 86400000;
  const iso = (ms) => new Date(Date.now() + ms).toISOString();
  const bad = [
    { uid: "tA", from: iso(5 * day), until: iso(4 * day) }, // starts after it ends
    { uid: "tA", from: iso(91 * day), until: iso(95 * day) }, // starts too far ahead
    { uid: "tA", from: iso(10 * day), until: iso(101 * day) } // lasts too long
  ];
  for (const entry of bad) {
    const r = await call("owner", "POST", "/students/sB/cover", { cover: [entry] });
    assert.equal(r.status, 400, JSON.stringify(entry));
  }
  assert.deepEqual((await get("students/sB")).cover, []);
  // 90 days from a later start is fine even past 90 days from today.
  assert.equal((await call("owner", "POST", "/students/sB/cover", { cover: [{ uid: "tA", from: iso(10 * day), until: iso(99 * day) }] })).status, 200);
  // A start already past is stored without `from` and gives access at once.
  const now = await call("owner", "POST", "/students/sB/cover", { cover: [{ uid: "tA", from: iso(-day), until: iso(day) }] });
  assert.equal(now.status, 200);
  assert.equal(now.body.cover[0].from, undefined);
  assert.deepEqual((await get("students/sB")).teacherIds, ["tA", "tB"]);
});

test("cover all and group cover with a later start: stored with the start, access only once it comes", async () => {
  await makeUser("tC", "teacher", "org1");
  const day = 86400000;
  const from = new Date(Date.now() + 2 * day).toISOString();
  const until = new Date(Date.now() + 9 * day).toISOString();
  const r = await call("owner", "POST", "/tutors/tB/cover", { by: "tC", from: from, until: until });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const sB = await get("students/sB");
  assert.equal(sB.cover[0].for, "tB");
  assert.equal(sB.cover[0].from.toDate().toISOString(), from);
  assert.deepEqual(sB.teacherIds, ["tB"]);
  assert.equal((await get("groups/g")).cover[0].from.toDate().toISOString(), from);
  assert.deepEqual((await get("students/sA")).teacherIds, ["tA", "tB"]);
  // Repeating the same request changes nothing.
  const again = await call("owner", "POST", "/tutors/tB/cover", { by: "tC", from: from, until: until });
  assert.deepEqual(again.body.changed, []);
  assert.deepEqual(again.body.groups, []);

  // The start comes: the scheduler lets tC in on the student and the group's members.
  await db.doc("students/sB").update({ cover: [{ uid: "tC", until: at(200), from: at(-0.2), for: "tB" }] });
  await db.doc("groups/g").update({ cover: [{ uid: "tC", until: at(200), from: at(-0.2), for: "tB" }] });
  await call("owner", "POST", "/scheduler/run");
  assert.deepEqual((await get("students/sB")).teacherIds, ["tB", "tC"]);
  assert.deepEqual((await get("students/sA")).teacherIds, ["tA", "tB", "tC"]);
  assert.deepEqual((await get("lessons/lA_group")).teacherIds, ["tA", "tB", "tC"]);

  // Ending the cover all removes the entries.
  const end = await call("owner", "POST", "/tutors/tB/cover", { by: "tC", end: true });
  assert.equal(end.status, 200);
  assert.deepEqual((await get("students/sB")).cover, []);
  assert.deepEqual((await get("groups/g")).cover, []);
});

test("cover: owner only, and bad entries are refused without changing anything", async () => {
  const soon = new Date(Date.now() + 86400000).toISOString();
  assert.equal((await call("tB", "POST", "/students/sB/cover", { cover: [{ uid: "tA", until: soon }] })).status, 403);
  const bad = [
    [{ uid: "tA", until: new Date(Date.now() - 60000).toISOString() }], // ended
    [{ uid: "tA", until: new Date(Date.now() + 91 * 86400000).toISOString() }], // too long
    [{ uid: "tA", until: "not a date" }],
    [{ uid: "tB", until: soon }], // already their teacher
    [{ uid: "nobody", until: soon }],
    [{ uid: "tX", until: soon }], // other org
    [{ uid: "u1", until: soon }], // a student account
    [{ until: soon }]
  ];
  for (const cover of bad) {
    assert.equal((await call("owner", "POST", "/students/sB/cover", { cover: cover })).status, 400, JSON.stringify(cover));
  }
  assert.equal((await call("owner", "POST", "/students/sB/cover", {})).status, 400);
  assert.deepEqual((await get("students/sB")).cover, []);
  assert.deepEqual((await get("students/sB")).teacherIds, ["tB"]);
});

const coverNotices = async (uid) => (await db.collection("notifications").where("user", "==", uid).get())
  .docs.filter((d) => /^You are covering/.test(d.data().title)).length;

test("cover all of one teacher's students: own students only, groups listed, one notice, repeat is a no-op, end removes", async () => {
  const until = new Date(Date.now() + 3 * 86400000).toISOString();
  // tB already sees sA through the group, but may not act on sA's individual lesson.
  assert.equal((await call("tB", "PATCH", "/lessons/lA_own", { note: "x" })).status, 403);

  const r = await call("owner", "POST", "/tutors/tA/cover", { by: "tB", until: until });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.changed.map((x) => x.id), ["sA"]);
  assert.deepEqual(r.body.groups, []);
  assert.equal((await call("tB", "PATCH", "/lessons/lA_own", { note: "covering" })).status, 200);
  assert.equal(await coverNotices("tB"), 1);

  const again = await call("owner", "POST", "/tutors/tA/cover", { by: "tB", until: until });
  assert.deepEqual(again.body.changed, []);
  assert.equal(await coverNotices("tB"), 1);

  // The other way round: tB's own student sB and tB's group g go to tA, with one notice.
  const other = await call("owner", "POST", "/tutors/tB/cover", { by: "tA", until: until });
  assert.deepEqual(other.body.changed.map((x) => x.id), ["sB"]);
  assert.deepEqual(other.body.groups.map((g) => g.id), ["g"]);
  assert.equal((await call("tA", "GET", "/students/sB")).status, 200);
  assert.deepEqual((await get("groups/g")).teachers, ["tB"]);
  assert.deepEqual((await get("groups/g")).cover.map((c) => c.uid), ["tA"]);
  const start = (await get("lessons/lA_group")).start.toDate().toISOString();
  assert.equal((await call("tA", "PATCH", "/group-lessons", { groupId: "g", start: start, note: "sub" })).status, 200);
  assert.equal(await coverNotices("tA"), 1);
  const endB = await call("owner", "POST", "/tutors/tB/cover", { by: "tA", end: true });
  assert.deepEqual(endB.body.groups.map((g) => g.id), ["g"]);
  assert.deepEqual((await get("groups/g")).cover, []);
  assert.equal((await call("tA", "PATCH", "/group-lessons", { groupId: "g", start: start, note: "late" })).status, 404);

  const ended = await call("owner", "POST", "/tutors/tA/cover", { by: "tB", end: true });
  assert.deepEqual(ended.body.changed.map((x) => x.id), ["sA"]);
  assert.deepEqual((await get("students/sA")).cover, []);
  assert.equal((await call("tB", "PATCH", "/lessons/lA_own", { note: "late" })).status, 403);
});

test("cover all: owner only; refuses self-cover, other orgs and bad dates; skips students the substitute already teaches", async () => {
  const soon = new Date(Date.now() + 86400000).toISOString();
  assert.equal((await call("tB", "POST", "/tutors/tA/cover", { by: "tB", until: soon })).status, 403);
  assert.equal((await call("owner", "POST", "/tutors/tA/cover", { by: "tA", until: soon })).status, 400);
  assert.equal((await call("owner", "POST", "/tutors/tA/cover", { by: "tX", until: soon })).status, 400);
  assert.equal((await call("owner", "POST", "/tutors/tA/cover", { by: "tB", until: new Date(Date.now() - 1000).toISOString() })).status, 400);
  assert.equal((await call("owner", "POST", "/tutors/tA/cover", { until: soon })).status, 400);
  await db.doc("students/sA").update({ teachers: ["tA", "tB"] });
  const r = await call("owner", "POST", "/tutors/tA/cover", { by: "tB", until: soon });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.changed, []);
  assert.deepEqual(r.body.skipped.map((x) => x.id), ["sA"]);
});

/* ---------- group cover ---------- */

test("group cover: the substitute sees the members and runs the group's lessons, not their own; expiry removes it", async () => {
  await makeUser("tC", "teacher", "org1");
  const until = new Date(Date.now() + 2 * 86400000).toISOString();
  const start = (await get("lessons/lA_group")).start.toDate().toISOString();
  assert.equal((await call("tC", "GET", "/students/sA")).status, 404);
  assert.equal((await call("tC", "PATCH", "/group-lessons", { groupId: "g", start: start, note: "x" })).status, 404);

  const r = await call("owner", "POST", "/groups/g/cover", { cover: [{ uid: "tC", until: until }] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual((await get("students/sA")).teacherIds, ["tA", "tB", "tC"]);
  assert.deepEqual((await get("lessons/lA_group")).teacherIds, ["tA", "tB", "tC"]);
  assert.equal((await call("tC", "GET", "/students/sA")).status, 200);
  assert.equal((await call("tC", "PATCH", "/group-lessons", { groupId: "g", start: start, note: "sub" })).status, 200);
  assert.equal((await call("tC", "GET", "/groups/g/posts")).status, 200);
  assert.equal((await call("tC", "PATCH", "/lessons/lA_own", { note: "x" })).status, 403); // sA's own lesson is tA's
  const groups = (await call("tC", "GET", "/groups")).body.groups;
  assert.equal(groups.length, 1);
  assert.equal(groups[0].teaching, true);
  assert.equal(typeof groups[0].cover[0].until, "string");
  assert.equal(await coverNotices("tC"), 1);
  assert.equal((await call("owner", "POST", "/groups/g/cover", { cover: [{ uid: "tC", until: until }] })).status, 200);
  assert.equal(await coverNotices("tC"), 1);

  // Ended cover is taken off by the scheduler, and the members are restamped.
  await db.doc("groups/g").update({ cover: [{ uid: "tC", until: at(-1) }] });
  await call("owner", "POST", "/scheduler/run");
  assert.deepEqual((await get("groups/g")).cover, []);
  assert.deepEqual((await get("students/sA")).teacherIds, ["tA", "tB"]);
  assert.deepEqual((await get("lessons/lA_group")).teacherIds, ["tA", "tB"]);
  assert.equal((await call("tC", "GET", "/students/sA")).status, 404);
});

test("group cover: owner only, bad entries refused; removing the substitute's account takes them off", async () => {
  await makeUser("tC", "teacher", "org1");
  const soon = new Date(Date.now() + 86400000).toISOString();
  assert.equal((await call("tB", "POST", "/groups/g/cover", { cover: [{ uid: "tC", until: soon }] })).status, 403);
  assert.equal((await call("owner", "POST", "/groups/nope/cover", { cover: [] })).status, 404);
  const bad = [
    [{ uid: "tC", until: new Date(Date.now() - 60000).toISOString() }],
    [{ uid: "tC", until: new Date(Date.now() + 91 * 86400000).toISOString() }],
    [{ uid: "tB", until: soon }], // already teaches the group
    [{ uid: "tX", until: soon }], // other org
    [{ uid: "u1", until: soon }]
  ];
  for (const cover of bad) {
    assert.equal((await call("owner", "POST", "/groups/g/cover", { cover: cover })).status, 400, JSON.stringify(cover));
  }
  assert.equal((await get("groups/g")).cover, undefined);

  assert.equal((await call("owner", "POST", "/groups/g/cover", { cover: [{ uid: "tC", until: soon }] })).status, 200);
  assert.equal((await call("owner", "DELETE", "/tutors/tC")).status, 200);
  assert.deepEqual((await get("groups/g")).cover, []);
  assert.deepEqual((await get("students/sA")).teacherIds, ["tA", "tB"]);
});

/* ---------- review fixes (cover) ---------- */

test("cover kept for someone who has since become a permanent teacher is dropped, not refused", async () => {
  await makeUser("tC", "teacher", "org1");
  const soon = new Date(Date.now() + 86400000).toISOString();
  assert.equal((await call("owner", "POST", "/groups/g/cover", { cover: [{ uid: "tA", until: soon }] })).status, 200);
  await db.doc("groups/g").update({ teachers: ["tB", "tA"] });
  const r = await call("owner", "POST", "/groups/g/cover", { cover: [{ uid: "tA", until: soon }, { uid: "tC", until: soon }] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual((await get("groups/g")).cover.map((c) => c.uid), ["tC"]);
  // A new entry for a permanent teacher is still refused.
  assert.equal((await call("owner", "POST", "/groups/g/cover", { cover: [{ uid: "tB", until: soon }] })).status, 400);

  assert.equal((await call("owner", "POST", "/students/sB/cover", { cover: [{ uid: "tA", until: soon }] })).status, 200);
  await db.doc("students/sB").update({ teachers: ["tB", "tA"] });
  const s = await call("owner", "POST", "/students/sB/cover", { cover: [{ uid: "tA", until: soon }, { uid: "tC", until: soon }] });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.deepEqual((await get("students/sB")).cover.map((c) => c.uid), ["tC"]);
});

test("ending cover all also ends it where the absent teacher has since left, or the group was archived", async () => {
  const until = new Date(Date.now() + 3 * 86400000).toISOString();
  assert.equal((await call("owner", "POST", "/tutors/tB/cover", { by: "tA", until: until })).status, 200);
  assert.equal((await get("groups/g")).cover[0].for, "tB");
  // Meanwhile tB is taken off sB, and the group is archived.
  await db.doc("students/sB").update({ teachers: [] });
  await db.doc("groups/g").update({ archived: true });
  // Cover tA has on sB for another reason would stay; here there is none.
  const r = await call("owner", "POST", "/tutors/tB/cover", { by: "tA", end: true });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.changed.map((x) => x.id), ["sB"]);
  assert.deepEqual(r.body.groups.map((x) => x.id), ["g"]);
  assert.deepEqual((await get("students/sB")).cover, []);
  assert.deepEqual((await get("groups/g")).cover, []);
  assert.deepEqual((await get("students/sA")).teacherIds, ["tA", "tB"]);

  // Cover made for a different absence is left alone.
  await db.doc("students/sO").update({ cover: [{ uid: "tA", until: at(24), for: "someoneElse" }] });
  await call("owner", "POST", "/tutors/tB/cover", { by: "tA", end: true });
  assert.equal((await get("students/sO")).cover.length, 1);
});

test("editing a cover list keeps the cover-all mark on entries that stay", async () => {
  const until = new Date(Date.now() + 3 * 86400000).toISOString();
  await call("owner", "POST", "/tutors/tB/cover", { by: "tA", until: until });
  await makeUser("tC", "teacher", "org1");
  const cover = (await call("owner", "GET", "/groups")).body.groups.find((g) => g.id === "g").cover;
  assert.equal(cover[0].for, "tB");
  assert.equal((await call("owner", "POST", "/groups/g/cover", { cover: cover.concat([{ uid: "tC", until: until }]) })).status, 200);
  assert.deepEqual((await get("groups/g")).cover.map((c) => c.for || ""), ["tB", ""]);
});

test("cover all skips archived students and groups when adding", async () => {
  await db.doc("students/sB").update({ archived: true });
  await db.doc("groups/g").update({ archived: true });
  const r = await call("owner", "POST", "/tutors/tB/cover", { by: "tA", until: new Date(Date.now() + 86400000).toISOString() });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.changed, []);
  assert.deepEqual(r.body.groups, []);
});

/* ---------- merged with the live code (studentPrivate) ---------- */

test("private fields: the owner gets notes and phone; a teacher gets them blank from every route", async () => {
  await db.doc("studentPrivate/sA").set({ note: "tutor note", phone: "+971 1" });
  const own = await call("owner", "GET", "/students/sA");
  assert.equal(own.body.student.note, "tutor note");
  assert.equal(own.body.student.phone, "+971 1");
  const t = await call("tA", "GET", "/students/sA");
  assert.equal(t.status, 200);
  assert.equal(t.body.student.note, "");
  assert.equal(t.body.student.phone, "");
  const done = await call("tA", "POST", "/students/sA/lesson-done", { lessonId: "lA_own" });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.student.note, "");
  assert.equal(done.body.student.phone, "");
  // History written inside the new transactions still carries org and teachers.
  const h = (await db.collection("history").where("student", "==", "sA").get()).docs.map((d) => d.data());
  assert.ok(h.length && h.every((x) => x.orgId === "org1" && Array.isArray(x.teacherIds) && x.teacherIds.indexOf("tA") !== -1));
});

test("a new student's private fields go to studentPrivate, with access fields on the record", async () => {
  const r = await call("owner", "POST", "/students", { name: "New", bought: 4, remaining: 4, perWeek: 0, threshold: 1, note: "n", phone: "p", teachers: ["tA"], amount: "0", slots: [] });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const id = r.body.student.id;
  const s = await get("students/" + id);
  assert.equal(s.note, undefined);
  assert.deepEqual(s.teacherIds, ["tA"]);
  assert.equal(s.orgId, "org1");
  assert.equal((await get("studentPrivate/" + id)).note, "n");
});

/* ---------- teacher pay ---------- */

const monthOf = async (id) => { const d = (await get("lessons/" + id)).start.toDate(); return d.getUTCFullYear() + "-" + String(d.getUTCMonth() + 1).padStart(2, "0"); };

test("pay rates: owner sets them, with history; teachers cannot; bad values refused", async () => {
  const r = await call("owner", "POST", "/tutors/tA/pay", { rate: "60", groupRate: 90.5 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const u = await get("users/tA");
  assert.equal(u.payRate, 60);
  assert.equal(u.groupPayRate, 90.5);
  assert.equal(u.payRates.length, 1);
  assert.equal((await call("owner", "POST", "/tutors/tA/pay", { rate: 70, groupRate: "" })).status, 200);
  assert.equal((await get("users/tA")).payRates.length, 2);
  assert.equal((await get("users/tA")).groupPayRate, null);
  const list = (await call("owner", "GET", "/tutors")).body.tutors;
  assert.equal(list.find((t) => t.uid === "tA").payRate, 70);
  assert.equal((await call("tA", "POST", "/tutors/tA/pay", { rate: 999 })).status, 403);
  assert.equal((await call("owner", "POST", "/tutors/tA/pay", { rate: -1 })).status, 400);
  assert.equal((await call("owner", "POST", "/tutors/tA/pay", { rate: "abc" })).status, 400);
  assert.equal((await call("owner", "POST", "/tutors/tX/pay", { rate: 10 })).status, 404);
});

test("who taught: recorded when marked done, by the marker or the usual teacher; cleared on undo", async () => {
  // A teacher marking: that teacher, and a teacher cannot name someone else.
  assert.equal((await call("tA", "POST", "/students/sA/lesson-done", { lessonId: "lA_own", taughtBy: "tB" })).status, 200);
  assert.equal((await get("lessons/lA_own")).taughtBy, "tA");
  // The owner marking: the only teacher; nobody assigned: the owner.
  assert.equal((await call("owner", "POST", "/students/sB/lesson-done", { lessonId: "lB" })).status, 200);
  assert.equal((await get("lessons/lB")).taughtBy, "tB");
  assert.equal((await call("owner", "POST", "/students/sO/lesson-done", { lessonId: "lO" })).status, 200);
  assert.equal((await get("lessons/lO")).taughtBy, "owner");
  // Undo clears it; with running cover the substitute is the default; the owner may name someone.
  assert.equal((await call("owner", "PATCH", "/lessons/lB", { status: "scheduled" })).status, 200);
  assert.equal((await get("lessons/lB")).taughtBy, undefined);
  await db.doc("students/sB").update({ cover: [{ uid: "tA", until: at(72) }] });
  assert.equal((await call("owner", "PATCH", "/lessons/lB", { status: "done" })).status, 200);
  assert.equal((await get("lessons/lB")).taughtBy, "tA");
  assert.equal((await call("owner", "PATCH", "/lessons/lB", { taughtBy: "tB" })).status, 200);
  assert.equal((await get("lessons/lB")).taughtBy, "tB");
  assert.equal((await call("owner", "PATCH", "/lessons/lB", { taughtBy: "tX" })).status, 400); // other org
  // Group: the group's teacher; the owner can name another.
  const start = (await get("lessons/lA_group")).start.toDate().toISOString();
  assert.equal((await call("owner", "POST", "/group-lessons/done", { groupId: "g", start: start, taughtBy: "tA" })).status, 200);
  assert.equal((await get("lessons/lA_group")).taughtBy, "tA");
});

test("pay report: hours times rate, a group session paid once at the group rate, teachers see only their own", async () => {
  await call("owner", "POST", "/settings/timezone", { timezone: "UTC" });
  await call("owner", "POST", "/tutors/tA/pay", { rate: 60, groupRate: 90 });
  await call("owner", "POST", "/tutors/tB/pay", { rate: 50, groupRate: 80 });
  // Group g gets a second member, so its session has two lesson records.
  const gStart = (await get("lessons/lA_group")).start;
  await db.doc("groups/g").update({ members: ["sA", "sB"] });
  await db.doc("lessons/lB_group").set({ student: "sB", user: "", orgId: "org1", teacherIds: ["tB"], status: "scheduled",
    start: gStart, duration: 90, source: "group", group: "g", groupName: "G", note: "", requestStatus: "" });
  await db.doc("lessons/lA_group").update({ duration: 90 });
  assert.equal((await call("tB", "POST", "/group-lessons/done", { groupId: "g", start: gStart.toDate().toISOString() })).status, 200);
  assert.equal((await call("tA", "POST", "/students/sA/lesson-done", { lessonId: "lA_own" })).status, 200);
  assert.equal((await call("owner", "POST", "/students/sB/lesson-done", { lessonId: "lB" })).status, 200);
  const sameMonth = (await monthOf("lA_group")) === (await monthOf("lA_own")) && (await monthOf("lA_own")) === (await monthOf("lB"));

  const month = await monthOf("lA_group");
  const r = await call("owner", "GET", "/pay?month=" + month);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const tB = r.body.teachers.find((t) => t.uid === "tB");
  assert.equal(tB.groupLessons, 1); // two members, one session
  assert.equal(tB.lines.find((l) => l.group).amount, 120); // 1.5 h x 80
  if (sameMonth) {
    assert.equal(tB.lessons, 1);
    assert.equal(tB.amount, 120 + 50);
    const tA = r.body.teachers.find((t) => t.uid === "tA");
    assert.equal(tA.amount, 60);
  }
  // A teacher sees only their own line, never another teacher's or the unassigned list.
  const mine = await call("tA", "GET", "/pay?month=" + month);
  assert.deepEqual(mine.body.teachers.map((t) => t.uid), ["tA"]);
  assert.deepEqual(mine.body.unassigned, []);
  assert.equal((await call("u1", "GET", "/pay")).status, 403);
});

test("pay report: lessons nobody is set for are listed for the owner, and can be given a teacher", async () => {
  await call("owner", "POST", "/settings/timezone", { timezone: "UTC" });
  await call("owner", "POST", "/tutors/tB/pay", { rate: 50 });
  await db.doc("students/sB").update({ teachers: ["tA", "tB"] });
  assert.equal((await call("owner", "POST", "/students/sB/lesson-done", { lessonId: "lB" })).status, 200);
  assert.equal((await get("lessons/lB")).taughtBy, ""); // two teachers: not decided
  const month = await monthOf("lB");
  let r = await call("owner", "GET", "/pay?month=" + month);
  assert.equal(r.body.unassigned.length, 1);
  assert.deepEqual(r.body.unassigned[0].lessonIds, ["lB"]);
  assert.equal((await call("tB", "POST", "/pay/taught-by", { lessonIds: ["lB"], taughtBy: "tB" })).status, 403);
  assert.equal((await call("owner", "POST", "/pay/taught-by", { lessonIds: ["lO"], taughtBy: "tB" })).status, 400); // not done
  assert.equal((await call("owner", "POST", "/pay/taught-by", { lessonIds: ["lB"], taughtBy: "tB" })).status, 200);
  r = await call("owner", "GET", "/pay?month=" + month);
  assert.equal(r.body.unassigned.length, 0);
  assert.equal(r.body.teachers.find((t) => t.uid === "tB").amount, 50);
});

test("pay report: a rate change applies from its date; earlier lessons use the first rate; no rate means unpriced", async () => {
  await call("owner", "POST", "/settings/timezone", { timezone: "UTC" });
  await db.doc("lessons/lA_own").update({ start: at(24) });
  await db.doc("lessons/lA_group").update({ start: at(26) });
  assert.equal((await call("tA", "POST", "/students/sA/lesson-done", { lessonId: "lA_own" })).status, 200);
  const month = await monthOf("lA_own");
  let r = await call("owner", "GET", "/pay?month=" + month);
  let tA = r.body.teachers.find((t) => t.uid === "tA");
  assert.equal(tA.unpriced, 1);
  assert.equal(tA.lines[0].amount, null);
  // Rate 40 from far back, 80 from after the lesson: the lesson keeps 40.
  await db.doc("users/tA").update({ payRate: 80, payRates: [
    { from: at(25), rate: 80, groupRate: null },
    { from: at(-240), rate: 40, groupRate: null }
  ] });
  r = await call("owner", "GET", "/pay?month=" + month);
  tA = r.body.teachers.find((t) => t.uid === "tA");
  assert.equal(tA.amount, 40);
  // Only a later rate: the lesson uses that first rate.
  await db.doc("users/tA").update({ payRates: [{ from: at(25), rate: 80, groupRate: null }] });
  r = await call("owner", "GET", "/pay?month=" + month);
  assert.equal(r.body.teachers.find((t) => t.uid === "tA").amount, 80);
});

/* ---------- student no-show ---------- */

test("no-show: stored as done with noShow, uses a lesson, is paid, can be undone or changed", async () => {
  await call("owner", "POST", "/settings/timezone", { timezone: "UTC" });
  await call("owner", "POST", "/tutors/tA/pay", { rate: 60 });
  const before = (await get("students/sA")).remaining;
  const r = await call("tA", "POST", "/students/sA/lesson-done", { lessonId: "lA_own", noShow: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  let l = await get("lessons/lA_own");
  assert.equal(l.status, "done");
  assert.equal(l.noShow, true);
  assert.equal(l.taughtBy, "tA");
  assert.equal((await get("students/sA")).remaining, before - 1);
  const hist = (await db.collection("history").where("student", "==", "sA").get()).docs.map((d) => d.data().note);
  assert.ok(hist.some((n) => /^No-show: /.test(n)), JSON.stringify(hist));
  const note = (await db.collection("notifications").where("user", "==", "u1").get()).docs.map((d) => d.data().title);
  assert.ok(note.indexOf("Missed lesson recorded") !== -1);

  // Paid like a taught lesson, and marked as a no-show in the pay lines.
  const month = await monthOf("lA_own");
  const pay = (await call("tA", "GET", "/pay?month=" + month)).body.teachers[0];
  const line = pay.lines.find((x) => x.lessonIds.indexOf("lA_own") !== -1);
  assert.equal(line.noShow, true);
  assert.equal(line.amount, 60);

  // The owner can turn it into a normal done lesson, and back; undo clears it and gives the lesson back.
  assert.equal((await call("owner", "PATCH", "/lessons/lA_own", { status: "done", noShow: false })).status, 200);
  assert.equal((await get("lessons/lA_own")).noShow, undefined);
  assert.equal((await get("students/sA")).remaining, before - 1); // no second charge
  assert.equal((await call("owner", "PATCH", "/lessons/lA_own", { status: "done", noShow: true })).status, 200);
  assert.equal((await get("lessons/lA_own")).noShow, true);
  assert.equal((await call("tA", "POST", "/lessons/lA_own/undo-done")).status, 200);
  l = await get("lessons/lA_own");
  assert.equal(l.status, "scheduled");
  assert.equal(l.noShow, undefined);
  assert.equal(l.taughtBy, undefined);
  assert.equal((await get("students/sA")).remaining, before);
});

/* ---------- late cancellation ---------- */

test("late cancellation: setting, owner only; default 12 hours", async () => {
  assert.equal((await call("u1", "GET", "/settings")).body.lateCancelHours, 12);
  assert.equal((await call("tA", "POST", "/settings/late-cancel", { hours: 24 })).status, 403);
  assert.equal((await call("owner", "POST", "/settings/late-cancel", { hours: -1 })).status, 400);
  assert.equal((await call("owner", "POST", "/settings/late-cancel", { hours: 2.5 })).status, 400);
  assert.equal((await call("owner", "POST", "/settings/late-cancel", { hours: 24 })).status, 200);
  assert.equal((await call("u1", "GET", "/settings")).body.lateCancelHours, 24);
});

test("late cancellation: approved late request uses the lesson and pays the teacher; waive keeps the credit", async () => {
  await call("owner", "POST", "/settings/late-cancel", { hours: 72 }); // lA_own is 48 h away: late
  const before = (await get("students/sA")).remaining;
  let r = await call("u1", "POST", "/lessons/lA_own/request", { type: "cancel", note: "sick" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await get("lessons/lA_own")).requestLate, true);
  const staffNote = (await db.collection("notifications").where("user", "==", "tA").get()).docs.map((d) => d.data().title);
  assert.ok(staffNote.some((t) => /cancel a lesson late/.test(t)), JSON.stringify(staffNote));

  r = await call("tA", "POST", "/lessons/lA_own/decision", { approve: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.late, true);
  const l = await get("lessons/lA_own");
  assert.equal(l.status, "done");
  assert.equal(l.noShow, true);
  assert.equal(l.lateCancel, true);
  assert.equal(l.taughtBy, "tA");
  assert.equal(l.requestStatus, "approved");
  assert.equal((await get("students/sA")).remaining, before - 1);
  const told = (await db.collection("notifications").where("user", "==", "u1").get()).docs.map((d) => d.data().title);
  assert.ok(told.indexOf("Your cancellation was approved") !== -1);
  // Undo gives it back and clears the marks.
  assert.equal((await call("owner", "POST", "/lessons/lA_own/undo-done")).status, 200);
  assert.equal((await get("lessons/lA_own")).lateCancel, undefined);
  assert.equal((await get("students/sA")).remaining, before);

  // Waive: cancelled, credit kept.
  assert.equal((await call("u1", "POST", "/lessons/lA_own/request", { type: "cancel" })).status, 200);
  r = await call("owner", "POST", "/lessons/lA_own/decision", { approve: true, waive: true });
  assert.equal(r.status, 200);
  assert.equal((await get("lessons/lA_own")).status, "cancelled");
  assert.equal((await get("lessons/lA_own")).lateWaived, true);
  assert.equal((await get("students/sA")).remaining, before);
});

test("late cancellation: in time or rule off means a normal cancel; no lessons left is refused", async () => {
  await call("owner", "POST", "/settings/late-cancel", { hours: 12 }); // 48 h away: in time
  assert.equal((await call("u1", "POST", "/lessons/lA_own/request", { type: "cancel" })).status, 200);
  assert.equal((await get("lessons/lA_own")).requestLate, false);
  assert.equal((await call("u1", "POST", "/lessons/lA_own/withdraw")).status, 200);
  await call("owner", "POST", "/settings/late-cancel", { hours: 0 });
  assert.equal((await call("u1", "POST", "/lessons/lA_own/request", { type: "cancel" })).status, 200);
  assert.equal((await get("lessons/lA_own")).requestLate, false);
  assert.equal((await call("owner", "POST", "/lessons/lA_own/decision", { approve: true })).status, 200);
  assert.equal((await get("lessons/lA_own")).status, "cancelled");

  // Late with an empty package: refused, nothing changes.
  await call("owner", "POST", "/settings/late-cancel", { hours: 72 });
  await db.doc("lessons/lA_own").update({ status: "scheduled", requestStatus: "" });
  await db.doc("students/sA").update({ remaining: 0 });
  assert.equal((await call("u1", "POST", "/lessons/lA_own/request", { type: "cancel" })).status, 200);
  const r = await call("owner", "POST", "/lessons/lA_own/decision", { approve: true });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /Waive/);
  assert.equal((await get("lessons/lA_own")).status, "scheduled");
  assert.equal((await get("lessons/lA_own")).requestStatus, "pending");
});

test("group: 'Done for all' records members who said they cannot attend as no-shows", async () => {
  const start = (await get("lessons/lA_group")).start.toDate().toISOString();
  assert.equal((await call("u1", "POST", "/lessons/lA_group/absent", { note: "away" })).status, 200);
  assert.equal((await call("u1", "POST", "/lessons/lA_group/request", { type: "cancel" })).status, 400); // groups cannot be cancelled
  assert.equal((await call("tB", "POST", "/group-lessons/done", { groupId: "g", start: start })).status, 200);
  const l = await get("lessons/lA_group");
  assert.equal(l.status, "done");
  assert.equal(l.noShow, true);
});

/* ---------- profit ---------- */

test("profit: lessons valued at the latest paid-for package price, minus teacher pay, per teacher; owner only", async () => {
  await call("owner", "POST", "/settings/timezone", { timezone: "UTC" });
  const now = new Date();
  const day = (d, h) => Timestamp.fromDate(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), d, h || 10)));
  const month = now.getUTCFullYear() + "-" + String(now.getUTCMonth() + 1).padStart(2, "0");
  // Lessons on the 10th (group, both members), 11th (sA own), 12th (sB own).
  await db.doc("groups/g").update({ members: ["sA", "sB"] });
  await db.doc("lessons/lA_group").update({ start: day(10) });
  await db.doc("lessons/lB_group").set({ student: "sB", user: "", orgId: "org1", teacherIds: ["tB"], status: "scheduled",
    start: day(10), duration: 60, source: "group", group: "g", groupName: "G", note: "", requestStatus: "" });
  await db.doc("lessons/lA_own").update({ start: day(11) });
  await db.doc("lessons/lB").update({ start: day(12) });
  // sA: 500 for 10 (50 each). sB: 400 for 10 (40) long ago; 600 for 10 (60) bought on the 11th; a free one on the 11th too.
  const pay = (id, student, amount, size, createdAt, paidAt) => db.doc("payments/" + id).set({ student: student, orgId: "org1", amount: amount, size: size,
    paid: !!paidAt, paidAt: paidAt || null, createdAt: createdAt, note: "" });
  await pay("p1", "sA", 500, 10, at(-24 * 400));
  await pay("p2", "sB", 400, 10, at(-24 * 400));
  await pay("p3", "sB", 600, 10, day(11), day(11));
  await pay("p4", "sB", 0, 1, day(11, 12), day(11, 12));
  await call("owner", "POST", "/tutors/tA/pay", { rate: 60 });
  await call("owner", "POST", "/tutors/tB/pay", { rate: 50, groupRate: 80 });

  assert.equal((await call("tB", "POST", "/group-lessons/done", { groupId: "g", start: day(10).toDate().toISOString() })).status, 200);
  assert.equal((await call("tA", "POST", "/students/sA/lesson-done", { lessonId: "lA_own" })).status, 200);
  assert.equal((await call("tB", "POST", "/students/sB/lesson-done", { lessonId: "lB" })).status, 200);

  const r = await call("owner", "GET", "/pay?month=" + month);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const f = r.body.profit;
  // Group: sA 50 + sB 40 (the 60 package came after) = 90, pay 80. sA own: 50, pay 60. sB own: 60, pay 50.
  const tA = f.byTeacher.find((t) => t.uid === "tA");
  const tB = f.byTeacher.find((t) => t.uid === "tB");
  assert.deepEqual([tA.earned, tA.pay, tA.profit], [50, 60, -10]);
  assert.deepEqual([tB.earned, tB.pay, tB.profit], [150, 130, 20]);
  assert.equal(f.earned, 200);
  assert.equal(f.pay, 190);
  assert.equal(f.profit, 10);
  assert.equal(f.cashIn, 600);
  assert.equal(f.unpricedLessons, 0);

  // Teachers get no prices or profit.
  const t = await call("tB", "GET", "/pay?month=" + month);
  assert.equal(t.body.profit, null);
  assert.equal(t.body.teachers[0].earned, undefined);
});

/* ---------- recording teacher pay ---------- */

test("payouts: owner records a month as paid; teacher sees only their own; difference shows; undo; checks", async () => {
  await call("owner", "POST", "/settings/timezone", { timezone: "UTC" });
  const now = new Date();
  const month = now.getUTCFullYear() + "-" + String(now.getUTCMonth() + 1).padStart(2, "0");
  const day = (d) => Timestamp.fromDate(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), d, 10)));
  await db.doc("lessons/lA_own").update({ start: day(11) });
  await db.doc("lessons/lB").update({ start: day(12) });
  await call("owner", "POST", "/tutors/tA/pay", { rate: 60 });
  await call("owner", "POST", "/tutors/tB/pay", { rate: 50 });
  assert.equal((await call("tA", "POST", "/students/sA/lesson-done", { lessonId: "lA_own" })).status, 200);

  // Only the owner, only a real month, only staff of this school, a real amount.
  assert.equal((await call("tA", "POST", "/pay/paid", { uid: "tA", month: month, amount: 60 })).status, 403);
  assert.equal((await call("owner", "POST", "/pay/paid", { uid: "tA", month: "2026-13", amount: 60 })).status, 400);
  assert.equal((await call("owner", "POST", "/pay/paid", { uid: "tX", month: month, amount: 60 })).status, 404);
  assert.equal((await call("owner", "POST", "/pay/paid", { uid: "tA", month: month, amount: -5 })).status, 400);
  assert.equal((await call("owner", "POST", "/pay/paid", { uid: "tA", month: month, amount: "" })).status, 400);

  assert.equal((await call("owner", "POST", "/pay/paid", { uid: "tA", month: month, amount: 60, note: "bank" })).status, 200);
  assert.deepEqual(await recipients("pay"), ["tA"]);

  const o = await call("owner", "GET", "/pay?month=" + month);
  const rowA = o.body.teachers.find((t) => t.uid === "tA");
  assert.equal(rowA.amount, 60);
  assert.equal(rowA.payout.amount, 60);
  assert.equal(rowA.payout.note, "bank");
  assert.ok(rowA.payout.paidAt);
  const rowB = o.body.teachers.find((t) => t.uid === "tB");
  assert.equal(rowB ? rowB.payout : null, null);

  // A teacher sees their own record, and no one else's.
  const ta = await call("tA", "GET", "/pay?month=" + month);
  assert.equal(ta.body.teachers.length, 1);
  assert.equal(ta.body.teachers[0].payout.amount, 60);
  await call("owner", "POST", "/pay/paid", { uid: "tB", month: month, amount: 10 });
  const tb = await call("tB", "GET", "/pay?month=" + month);
  assert.deepEqual(tb.body.teachers.map((t) => t.uid), ["tB"]);
  assert.equal(tb.body.teachers[0].payout.amount, 10);

  // A lesson marked after the payment: the record stays, the pay now differs.
  assert.equal((await call("tB", "POST", "/students/sB/lesson-done", { lessonId: "lB" })).status, 200);
  const o2 = await call("owner", "GET", "/pay?month=" + month);
  const b2 = o2.body.teachers.find((t) => t.uid === "tB");
  assert.deepEqual([b2.amount, b2.payout.amount], [50, 10]);

  // Recording again replaces it; another month is separate; undo removes it.
  await call("owner", "POST", "/pay/paid", { uid: "tB", month: month, amount: 50 });
  assert.equal((await db.collection("payouts").where("uid", "==", "tB").get()).size, 1);
  const other = await call("owner", "GET", "/pay?month=2020-01");
  assert.equal(other.body.teachers.filter((t) => t.payout).length, 0);
  assert.equal((await call("tA", "POST", "/pay/unpaid", { uid: "tB", month: month })).status, 403);
  assert.equal((await call("owner", "POST", "/pay/unpaid", { uid: "tB", month: month })).status, 200);
  assert.equal((await call("owner", "POST", "/pay/unpaid", { uid: "tB", month: month })).status, 404);
  const o3 = await call("owner", "GET", "/pay?month=" + month);
  assert.equal(o3.body.teachers.find((t) => t.uid === "tB").payout, null);

  // Another school's owner cannot undo this school's record.
  await db.doc("payouts/tA_" + month).update({ orgId: "org2" });
  assert.equal((await call("owner", "POST", "/pay/unpaid", { uid: "tA", month: month })).status, 404);
});

/* ---------- time off ---------- */

const dayIso = (daysFromNow) => new Date(Date.now() + daysFromNow * 86400000).toISOString().slice(0, 10);

test("time off: teacher asks, owner sees lessons and ranked cover, approves, sets cover for exactly those days", async () => {
  await call("owner", "POST", "/settings/timezone", { timezone: "UTC" });
  // Bad requests change nothing.
  assert.equal((await call("tB", "POST", "/time-off", { firstDay: dayIso(3), lastDay: dayIso(1) })).status, 400);
  assert.equal((await call("tB", "POST", "/time-off", { firstDay: dayIso(-5), lastDay: dayIso(-2) })).status, 400);
  assert.equal((await call("tB", "POST", "/time-off", { firstDay: dayIso(1), lastDay: dayIso(95) })).status, 400);
  assert.equal((await call("tB", "POST", "/time-off", { firstDay: "2027-02-30" })).status, 400);
  assert.equal((await call("u1", "POST", "/time-off", { firstDay: dayIso(1) })).status, 403);

  // tB is away today to in 3 days: the group lesson (+24 h) and sB's lesson (+30 h) are theirs.
  const r = await call("tB", "POST", "/time-off", { firstDay: dayIso(0), lastDay: dayIso(3), note: "family", uid: "tA" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.status, "pending");
  const id = r.body.id;
  assert.equal((await get("timeOff/" + id)).uid, "tB"); // a teacher cannot ask for someone else
  assert.deepEqual(await recipients("timeoff"), ["owner"]);
  assert.equal((await call("tB", "POST", "/time-off", { firstDay: dayIso(2), lastDay: dayIso(4) })).status, 400); // overlaps

  // Others cannot see or answer it.
  assert.deepEqual((await call("tA", "GET", "/time-off")).body.items, []);
  assert.equal((await call("tA", "POST", "/time-off/" + id + "/decide", { approve: true })).status, 403);
  assert.equal((await call("tA", "POST", "/time-off/" + id + "/cancel")).status, 404);

  const o = await call("owner", "GET", "/time-off");
  const item = o.body.items.find((x) => x.id === id);
  assert.deepEqual([item.lessons, item.uncovered], [2, 2]);
  assert.deepEqual(item.uncoveredLessons.map((l) => l.id).sort(), ["lA_group", "lB"]);
  // tA is free at those times; the owner teaches sO at the same moment as lB.
  assert.deepEqual(item.suggestions.map((x) => [x.uid, x.clashes]), [["tA", 0], ["owner", 1]]);
  assert.equal(item.suggestions.some((x) => x.uid === "tX"), false);
  const t = await call("tB", "GET", "/time-off");
  assert.equal(t.body.items[0].suggestions, undefined);

  // Cover only once approved.
  assert.equal((await call("owner", "POST", "/time-off/" + id + "/cover", { by: "tA" })).status, 400);
  assert.equal((await call("owner", "POST", "/time-off/" + id + "/decide", { approve: true })).status, 200);
  assert.equal((await call("owner", "POST", "/time-off/" + id + "/decide", { approve: false })).status, 400);
  assert.equal((await db.collection("notifications").where("user", "==", "tB").where("type", "==", "timeoff").get()).size, 1);
  assert.equal((await call("tB", "POST", "/time-off/" + id + "/cancel")).status, 400); // approved: owner only

  const c = await call("owner", "POST", "/time-off/" + id + "/cover", { by: "tA" });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  const sB = await get("students/sB");
  assert.equal(sB.cover[0].uid, "tA");
  assert.equal(sB.cover[0].for, "tB");
  const stored = await get("timeOff/" + id);
  assert.equal(sB.cover[0].until.toMillis(), stored.until.toMillis());
  assert.equal(new Date(stored.until.toMillis()).toISOString(), dayIso(4) + "T00:00:00.000Z");
  assert.equal((await get("groups/g")).cover[0].uid, "tA");
  assert.ok((await get("students/sB")).teacherIds.includes("tA"));
  const after = (await call("owner", "GET", "/time-off")).body.items.find((x) => x.id === id);
  assert.deepEqual([after.lessons, after.uncovered, after.coverBy], [2, 0, "tA"]);

  // Owner cancels: the teacher is told; the cover stays until the owner ends it.
  assert.equal((await call("owner", "POST", "/time-off/" + id + "/cancel")).status, 200);
  assert.equal((await get("timeOff/" + id)).status, "cancelled");
  assert.equal((await get("students/sB")).cover.length, 1);
  assert.equal((await call("owner", "GET", "/time-off")).body.items.length, 0);
});

test("time off: owner adds it (approved at once), only for this school; uncovered lessons warn the owner once", async () => {
  await call("owner", "POST", "/settings/timezone", { timezone: "UTC" });
  assert.equal((await call("owner", "POST", "/time-off", { uid: "tX", firstDay: dayIso(1) })).status, 404);
  const r = await call("owner", "POST", "/time-off", { uid: "tA", firstDay: dayIso(0), lastDay: dayIso(2) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.status, "approved");
  assert.deepEqual(await recipients("timeoff"), ["tA"]);
  // tA's own lesson (+48 h) has nobody covering: one warning, however often the scheduler runs.
  await call("owner", "POST", "/scheduler/run");
  await call("owner", "POST", "/scheduler/run");
  const warn = (await db.collection("notifications").where("user", "==", "owner").where("type", "==", "timeoff").get()).docs.map((d) => d.data().title);
  assert.deepEqual(warn, ["1 lesson not covered during tA's time off"]);

  // A teacher withdraws their own pending request; the owner is told.
  const p = await call("tB", "POST", "/time-off", { firstDay: dayIso(10) });
  assert.equal((await call("tB", "POST", "/time-off/" + p.body.id + "/cancel")).status, 200);
  assert.equal((await get("timeOff/" + p.body.id)).status, "withdrawn");
  assert.equal((await call("tB", "GET", "/time-off")).body.items.length, 0);
});

/* ---------- changing who taught ---------- */

test("who taught: owner moves a marked lesson to another teacher; pay follows; both teachers are told", async () => {
  await call("owner", "POST", "/settings/timezone", { timezone: "UTC" });
  const now = new Date();
  const month = now.getUTCFullYear() + "-" + String(now.getUTCMonth() + 1).padStart(2, "0");
  await db.doc("lessons/lB").update({ start: Timestamp.fromDate(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 12, 10))) });
  await call("owner", "POST", "/tutors/tA/pay", { rate: 60 });
  await call("owner", "POST", "/tutors/tB/pay", { rate: 50 });
  assert.equal((await call("tB", "POST", "/students/sB/lesson-done", { lessonId: "lB" })).status, 200);
  assert.equal((await get("lessons/lB")).taughtBy, "tB");

  assert.equal((await call("tB", "POST", "/pay/taught-by", { lessonIds: ["lB"], taughtBy: "tA" })).status, 403);
  assert.equal((await call("owner", "POST", "/pay/taught-by", { lessonIds: ["lB"], taughtBy: "tX" })).status, 400);
  assert.equal((await call("owner", "POST", "/pay/taught-by", { lessonIds: ["lB"], taughtBy: "tA" })).status, 200);
  assert.equal((await get("lessons/lB")).taughtBy, "tA");

  const p = (await call("owner", "GET", "/pay?month=" + month)).body.teachers;
  assert.equal(p.find((t) => t.uid === "tA").amount, 60);
  assert.equal((p.find((t) => t.uid === "tB") || { amount: 0 }).amount, 0);
  const notes = async (uid) => (await db.collection("notifications").where("user", "==", uid).where("type", "==", "pay").get()).docs.map((d) => d.data().title);
  assert.deepEqual(await notes("tB"), ["Lesson moved off your pay"]);
  assert.deepEqual(await notes("tA"), ["Lesson added to your pay"]);

  // Saving the same teacher again tells nobody.
  assert.equal((await call("owner", "POST", "/pay/taught-by", { lessonIds: ["lB"], taughtBy: "tA" })).status, 200);
  assert.equal((await notes("tA")).length, 1);
  // Moving it to the owner: only the teacher who loses it is told.
  assert.equal((await call("owner", "POST", "/pay/taught-by", { lessonIds: ["lB"], taughtBy: "owner" })).status, 200);
  assert.deepEqual((await notes("tA")).sort(), ["Lesson added to your pay", "Lesson moved off your pay"]);
  assert.equal((await notes("tA")).length, 2);
  assert.equal((await db.collection("notifications").where("user", "==", "owner").where("type", "==", "pay").get()).size, 0);
});

/* ---------- unmarked lesson reminders ---------- */

test("unmarked lessons: teachers reminded once the next morning (cover first, requests left out); owner summary after 3 days", async () => {
  const sent = async (uid) => (await db.collection("notifications").where("user", "==", uid).where("type", "==", "unmarked").get()).docs.map((d) => d.data());
  // Before 9 am school time nothing is sent.
  await call("owner", "POST", "/settings/timezone", { timezone: zoneWithHour(0, 8) });
  await db.doc("lessons/lB").update({ start: at(-30) });
  await call("owner", "POST", "/scheduler/run");
  assert.equal((await db.collection("notifications").where("type", "==", "unmarked").get()).size, 0);

  const tz = zoneWithHour(10, 22);
  await call("owner", "POST", "/settings/timezone", { timezone: tz });
  const h = Number(new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "2-digit", hour12: false }).format(new Date())) % 24;
  const yesterday = at(-(h + 3)); // about 9 pm yesterday, school time
  await db.doc("lessons/lB").update({ start: yesterday });                 // sB: tB
  await db.doc("lessons/lA_group").update({ start: yesterday });           // group g: tB
  await db.doc("students/sA").update({ cover: [{ uid: "tB", until: at(100), from: at(-120) }] });
  await db.doc("lessons/lA_own").update({ start: yesterday });             // sA: tA, but tB covers
  await db.doc("lessons/lB_req").set({ student: "sB", user: "", orgId: "org1", teacherIds: ["tB"], status: "scheduled", start: yesterday,
    duration: 60, source: "manual", note: "", requestStatus: "pending", requestType: "cancel" });
  await db.doc("lessons/lO").update({ start: at(-24 * 4 - 1) });          // owner's own, 4 days ago
  await db.doc("lessons/lB_old").set({ student: "sB", user: "", orgId: "org1", teacherIds: ["tB"], status: "scheduled", start: at(-24 * 5),
    duration: 60, source: "manual", note: "", requestStatus: "" });

  await call("owner", "POST", "/scheduler/run");
  await call("owner", "POST", "/scheduler/run");
  const b = await sent("tB");
  assert.equal(b.length, 1);
  assert.equal(b[0].title, "3 lessons not marked yet");
  assert.match(b[0].body, /sB/); assert.match(b[0].body, /sA/); assert.match(b[0].body, /G/);
  assert.equal((await sent("tA")).length, 0);
  assert.ok((await get("lessons/lB")).markReminderAt);
  assert.equal((await get("lessons/lB_req")).markReminderAt, undefined);

  const o = await sent("owner");
  assert.equal(o.length, 1);
  assert.equal(o[0].title, "2 lessons unmarked for 3+ days");
  assert.match(o[0].body, /You: 1/);
  assert.match(o[0].body, /tB: 1/);

  // Each lesson is reminded about once: a new day sends nothing more to tB.
  await db.collection("notifications").where("type", "==", "unmarked").get().then((s) => Promise.all(s.docs.map((d) => d.ref.delete())));
  await call("owner", "POST", "/scheduler/run");
  assert.equal((await sent("tB")).length, 0);
});

/* ---------- phone numbers for teachers ---------- */

test("phones: hidden from teachers unless the owner turns it on per teacher; own students and running cover only; notes stay private", async () => {
  await db.doc("studentPrivate/sA").set({ phone: "+971 50 111", note: "owner only" });
  await db.doc("studentPrivate/sB").set({ phone: "+971 50 222", note: "owner only" });
  const phoneOf = async (uid, id) => { const r = await call(uid, "GET", "/students/" + id); return [r.body.phoneShared, r.body.student.phone, r.body.student.note]; };

  assert.deepEqual(await phoneOf("tA", "sA"), [false, "", ""]);
  // Only the owner switches it, only for teachers of this school.
  assert.equal((await call("tA", "POST", "/tutors/tA/see-phones", { allow: true })).status, 403);
  assert.equal((await call("owner", "POST", "/tutors/tX/see-phones", { allow: true })).status, 404);
  assert.equal((await call("owner", "POST", "/tutors/owner/see-phones", { allow: true })).status, 400);
  assert.equal((await call("owner", "POST", "/tutors/tA/see-phones", { allow: true })).status, 200);
  assert.equal((await call("owner", "GET", "/tutors")).body.tutors.find((t) => t.uid === "tA").seePhones, true);

  assert.deepEqual(await phoneOf("tA", "sA"), [true, "+971 50 111", ""]);
  // tB teaches sA only through the group: no phone, and tB was not switched on anyway.
  assert.deepEqual(await phoneOf("tB", "sA"), [false, "", ""]);
  await call("owner", "POST", "/tutors/tB/see-phones", { allow: true });
  assert.deepEqual(await phoneOf("tB", "sA"), [false, "", ""]);
  assert.deepEqual(await phoneOf("tB", "sB"), [true, "+971 50 222", ""]);
  // Cover: only while it runs.
  await db.doc("students/sB").update({ cover: [{ uid: "tA", until: at(48), from: at(24) }] });
  await call("owner", "POST", "/scheduler/run");
  assert.equal((await call("tA", "GET", "/students/sB")).status, 404); // not started: no access at all
  await db.doc("students/sB").update({ cover: [{ uid: "tA", until: at(48) }], teacherIds: ["tA", "tB"] });
  await call("owner", "POST", "/scheduler/run");
  assert.deepEqual(await phoneOf("tA", "sB"), [true, "+971 50 222", ""]);
  // Switched off again.
  await call("owner", "POST", "/tutors/tA/see-phones", { allow: false });
  assert.deepEqual(await phoneOf("tA", "sA"), [false, "", ""]);
});

/* ---------- group attendance ---------- */

test("group attendance: per student and per session, by period; owner and the group's teachers only", async () => {
  await db.doc("groups/g").update({ members: ["sA", "sB"] });
  await db.doc("students/sX").set({ name: "sX", user: "", orgId: "org1", teachers: [], cover: [], teacherIds: [], remaining: 1, slots: [] });
  const rec = (id, student, daysAgo, status, extra) => db.doc("lessons/" + id).set(Object.assign({ student: student, user: "", orgId: "org1", teacherIds: ["tB"],
    status: status, start: Timestamp.fromDate(new Date(Math.floor(Date.now() / 3600000) * 3600000 - daysAgo * 86400000)), duration: 60, source: "group", group: "g", groupName: "G",
    note: "", requestStatus: "" }, extra || {}));
  await rec("s1a", "sA", 10, "done");
  await rec("s1b", "sB", 10, "done", { noShow: true, absentNotice: { note: "ill", at: Timestamp.now() } });
  await rec("s2a", "sA", 5, "done", { noShow: true });
  await rec("s2b", "sB", 5, "done");
  await rec("s2x", "sX", 5, "done");      // a student who has since left the group
  await rec("s3a", "sA", 2, "cancelled");
  await rec("s3b", "sB", 2, "cancelled");
  await rec("s4a", "sA", 1, "scheduled");
  await rec("s4b", "sB", 1, "scheduled");
  await rec("s5a", "sA", 40, "done");

  const r = await call("tB", "GET", "/groups/g/attendance?days=90");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.sessions, { held: 3, cancelled: 1, unmarked: 1 });
  assert.equal(r.body.averagePresent, 1.3);
  const m = (id) => { const x = r.body.members.find((p) => p.id === id); return [x.attended, x.missed, x.told, x.rate, x.current]; };
  assert.deepEqual(m("sA"), [2, 1, 0, 67, true]);
  assert.deepEqual(m("sB"), [1, 1, 1, 50, true]);
  assert.deepEqual(m("sX"), [1, 0, 0, 100, false]);
  assert.deepEqual(r.body.members.map((p) => p.id), ["sA", "sB", "sX"]);
  assert.deepEqual(r.body.recent[0].absent, ["sA"]);
  assert.equal(r.body.recent[0].present, 2);

  const r30 = await call("owner", "GET", "/groups/g/attendance?days=30");
  assert.deepEqual(r30.body.members.find((p) => p.id === "sA").rate, 50);
  assert.equal(r30.body.sessions.held, 2);

  assert.equal((await call("tA", "GET", "/groups/g/attendance")).status, 404);
  assert.equal((await call("tX", "GET", "/groups/g/attendance")).status, 404);
  assert.equal((await call("u1", "GET", "/groups/g/attendance")).status, 403);
});

/* ---------- group waiting list ---------- */

test("waiting list: owner only; students and enquiries; a freed place tells the owner who is first; adding takes them off", async () => {
  await db.doc("groups/g").update({ maxSize: 1, members: ["sA"] });
  // Teachers and students cannot see or change it.
  assert.equal((await call("tB", "GET", "/groups/g/waitlist")).status, 403);
  assert.equal((await call("tB", "POST", "/groups/g/waitlist", { name: "x" })).status, 403);

  assert.equal((await call("owner", "POST", "/groups/g/waitlist", { studentId: "sA" })).status, 409); // already a member
  assert.equal((await call("owner", "POST", "/groups/g/waitlist", { name: "" })).status, 400);
  assert.equal((await call("owner", "POST", "/groups/g/waitlist", { studentId: "sB", note: "evenings" })).status, 201);
  assert.equal((await call("owner", "POST", "/groups/g/waitlist", { studentId: "sB" })).status, 409); // already waiting
  const enq = await call("owner", "POST", "/groups/g/waitlist", { name: "Dana", contact: "+971 50 999", note: "asked by phone" });
  assert.equal(enq.status, 201);

  let w = (await call("owner", "GET", "/groups/g/waitlist")).body;
  assert.equal(w.hasPlace, false);
  assert.deepEqual(w.waitlist.map((x) => [x.name, x.enquiry]), [["sB", false], ["Dana", true]]);
  assert.equal((await call("owner", "GET", "/groups")).body.groups.find((g) => g.id === "g").waiting, 2);
  assert.equal((await call("tB", "GET", "/groups")).body.groups.find((g) => g.id === "g").waiting, undefined);
  // The group is full: adding from the list is refused.
  assert.equal((await call("owner", "POST", "/groups/g/waitlist/" + w.waitlist[0].id + "/add", {})).status, 409);

  // A place frees up: the owner is told who is first, once.
  assert.equal((await call("owner", "DELETE", "/groups/g/members/sA")).status, 200);
  const notes = async () => (await db.collection("notifications").where("user", "==", "owner").where("type", "==", "group").get()).docs.map((d) => d.data());
  const n = await notes();
  assert.equal(n.length, 1);
  assert.equal(n[0].title, "A place is free in G");
  assert.match(n[0].body, /First on the waiting list: sB \(2 waiting\)/);

  // Nobody joined automatically; the owner adds sB from the list.
  assert.deepEqual((await get("groups/g")).members, []);
  assert.equal((await call("owner", "POST", "/groups/g/waitlist/" + w.waitlist[0].id + "/add", {})).status, 200);
  assert.deepEqual((await get("groups/g")).members, ["sB"]);
  w = (await call("owner", "GET", "/groups/g/waitlist")).body;
  assert.deepEqual(w.waitlist.map((x) => x.name), ["Dana"]);

  // The enquiry must become a student first.
  await db.doc("groups/g").update({ maxSize: 2 });
  const dana = w.waitlist[0].id;
  assert.equal((await call("owner", "POST", "/groups/g/waitlist/" + dana + "/add", {})).status, 400);
  assert.equal((await call("owner", "POST", "/groups/g/waitlist/" + dana + "/add", { studentId: "sO" })).status, 200);
  assert.deepEqual((await get("groups/g")).members, ["sB", "sO"]);
  assert.equal((await call("owner", "GET", "/groups/g/waitlist")).body.waitlist.length, 0);

  // Raising the size with people waiting also tells the owner.
  await call("owner", "POST", "/groups/g/waitlist", { name: "Eli" });
  assert.equal((await call("owner", "PATCH", "/groups/g", { maxSize: 3 })).status, 200);
  assert.ok((await notes()).some((x) => /Eli/.test(x.body)));
  // Removing someone from the list.
  const eli = (await call("owner", "GET", "/groups/g/waitlist")).body.waitlist[0].id;
  assert.equal((await call("owner", "POST", "/groups/g/waitlist/" + eli + "/remove", {})).status, 200);
  assert.equal((await call("owner", "POST", "/groups/g/waitlist/" + eli + "/remove", {})).status, 404);
});

/* ---------- review fixes ---------- */

test("time off: a group session counts once; cover the substitute has for another period is kept, an overlapping one is joined", async () => {
  await call("owner", "POST", "/settings/timezone", { timezone: "UTC" });
  // sB joins group g: the session at +24 h now has two member records.
  await db.doc("groups/g").update({ members: ["sA", "sB"] });
  await db.doc("lessons/lB_group").set({ student: "sB", user: "", orgId: "org1", teacherIds: ["tB"], status: "scheduled", start: (await get("lessons/lA_group")).start,
    duration: 60, source: "group", group: "g", groupName: "G", note: "", requestStatus: "" });
  const dayStartIso = (n) => Timestamp.fromDate(new Date(dayIso(n) + "T00:00:00.000Z"));
  // tA already covers sB later on (days 20 to 25), and the group from day 2 to day 6.
  await db.doc("students/sB").update({ cover: [{ uid: "tA", from: dayStartIso(20), until: dayStartIso(25), for: "tB" }] });
  await db.doc("groups/g").update({ cover: [{ uid: "tA", from: dayStartIso(2), until: dayStartIso(6), for: "tB" }] });

  const r = await call("owner", "POST", "/time-off", { uid: "tB", firstDay: dayIso(0), lastDay: dayIso(3) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const item = (await call("owner", "GET", "/time-off")).body.items.find((x) => x.id === r.body.id);
  assert.deepEqual([item.lessons, item.uncovered], [2, 2]);
  assert.deepEqual(item.uncoveredLessons.map((l) => l.name).sort(), ["G", "sB"]);

  const c = await call("owner", "POST", "/time-off/" + r.body.id + "/cover", { by: "tA" });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  // sB: the later cover is untouched and reported as skipped.
  const sB = await get("students/sB");
  assert.equal(sB.cover.length, 1);
  assert.equal(sB.cover[0].from.toMillis(), dayStartIso(20).toMillis());
  assert.equal(sB.cover[0].until.toMillis(), dayStartIso(25).toMillis());
  assert.deepEqual(c.body.skipped.map((x) => x.id), ["sB"]);
  // g: one entry from now (no start date) to the later end of the two.
  const g = await get("groups/g");
  assert.equal(g.cover.length, 1);
  assert.equal(g.cover[0].from, undefined);
  assert.equal(g.cover[0].until.toMillis(), dayStartIso(6).toMillis());
});

test("time off for the owner: their own students' lessons count, and cover goes to their own students only", async () => {
  await call("owner", "POST", "/settings/timezone", { timezone: "UTC" });
  const r = await call("owner", "POST", "/time-off", { firstDay: dayIso(0), lastDay: dayIso(2) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await get("timeOff/" + r.body.id)).uid, "owner");
  const item = (await call("owner", "GET", "/time-off")).body.items.find((x) => x.id === r.body.id);
  assert.deepEqual([item.lessons, item.uncovered], [1, 1]); // lO (sO has no teachers)
  const c = await call("owner", "POST", "/time-off/" + r.body.id + "/cover", { by: "tA" });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  assert.deepEqual((await get("students/sO")).cover.map((x) => x.uid), ["tA"]);
  assert.ok((await get("students/sO")).teacherIds.includes("tA"));
  assert.equal((await get("students/sB")).cover.length, 0);
  assert.equal((await get("groups/g")).cover, undefined);
});

test("who taught: giving a lesson nobody was set for to a teacher tells that teacher", async () => {
  await call("owner", "POST", "/settings/timezone", { timezone: "UTC" });
  await db.doc("lessons/lB").update({ status: "done", taughtBy: "" });
  const notes = async (uid) => (await db.collection("notifications").where("user", "==", uid).where("type", "==", "pay").get()).docs.map((d) => d.data().title);
  assert.equal((await call("owner", "POST", "/pay/taught-by", { lessonIds: ["lB"], taughtBy: "tA" })).status, 200);
  assert.deepEqual(await notes("tA"), ["Lesson added to your pay"]);
  assert.equal((await call("owner", "POST", "/pay/taught-by", { lessonIds: ["lB"], taughtBy: "tA" })).status, 200);
  assert.equal((await notes("tA")).length, 1);
});

test("unmarked lessons: the substitute is reminded about a lesson they covered even after the cover has ended", async () => {
  const sent = async (uid) => (await db.collection("notifications").where("user", "==", uid).where("type", "==", "unmarked").get()).docs.map((d) => d.data());
  const tz = zoneWithHour(10, 22);
  const h = Number(new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "2-digit", hour12: false }).format(new Date())) % 24;
  await db.doc("lessons/lA_own").update({ start: at(-(h + 3)) }); // sA (tA), yesterday evening school time
  await db.doc("students/sA").update({ cover: [{ uid: "tB", from: at(-120), until: at(5) }] });
  // An hourly run while the cover still runs (before 9 am: no reminders yet).
  await call("owner", "POST", "/settings/timezone", { timezone: zoneWithHour(0, 8) });
  await call("owner", "POST", "/scheduler/run");
  assert.deepEqual((await get("lessons/lA_own")).responsible, ["tB"]);
  // The cover ends; the next morning's run takes it off and sends the reminder.
  await db.doc("students/sA").update({ cover: [{ uid: "tB", from: at(-120), until: at(-0.5) }] });
  await call("owner", "POST", "/settings/timezone", { timezone: tz });
  await call("owner", "POST", "/scheduler/run");
  assert.equal((await get("students/sA")).cover.length, 0);
  assert.equal((await sent("tB")).length, 1);
  assert.match((await sent("tB"))[0].body, /sA/);
  assert.equal((await sent("tA")).length, 0);
});
