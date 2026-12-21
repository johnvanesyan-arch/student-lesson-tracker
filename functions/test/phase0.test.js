// Phase 0 of multi-teacher scoping: stamping of new records and the backfill.
// See docs/multi-teacher/PLAN.md, sections 8.3 and 12.
//
// Needs the Firestore and Auth emulators running under the project "demo-phase0": the test
// users are created in that project, so any other project name makes every sign-in fail with
// EMAIL_NOT_FOUND. From the repository root:
//   npx firebase-tools@15 emulators:exec --config firebase.test.json --only firestore,auth \
//     --project demo-phase0 "cd functions && npm test"
// (The emulators' own addresses are passed in; without them 127.0.0.1:8085 and :9099 are used.)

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
const { getFirestore } = require("firebase-admin/firestore");
const { getAuth } = require("firebase-admin/auth");
const { backfill } = require("../scripts/backfill-org.js");
const { computeTeacherIds, accessFields } = require("../lib/access.js");

const db = getFirestore();
const auth = getAuth();
let server;
let base;

async function clearAll() {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  await fetch("http://" + host + "/emulator/v1/projects/" + PROJECT + "/databases/(default)/documents", { method: "DELETE" });
  await fetch("http://" + process.env.FIREBASE_AUTH_EMULATOR_HOST + "/emulator/v1/projects/" + PROJECT + "/accounts", { method: "DELETE" });
}

async function signIn(email, password) {
  const r = await fetch("http://" + process.env.FIREBASE_AUTH_EMULATOR_HOST +
    "/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: email, password: password, returnSecureToken: true })
  });
  const j = await r.json();
  if (!j.idToken) throw new Error("sign-in failed: " + JSON.stringify(j));
  return j.idToken;
}

async function makeTutor(uid, orgId) {
  await auth.createUser({ uid: uid, email: uid + "@x.test", password: "password123" });
  await db.collection("users").doc(uid).set(Object.assign({ name: uid, role: "tutor" }, orgId ? { orgId: orgId } : {}));
  return signIn(uid + "@x.test", "password123");
}

async function call(token, method, path, body) {
  const r = await fetch(base + path, {
    method: method,
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: body ? JSON.stringify(body) : undefined
  });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, body: j };
}

async function docsWhere(coll, field, value) {
  const snap = await db.collection(coll).where(field, "==", value).get();
  return snap.docs.map((d) => Object.assign({ id: d.id }, d.data()));
}

const NEXT_WEEKDAY = (new Date().getUTCDay() + 2) % 7;
const studentBody = (name) => ({ name: name, bought: 4, remaining: 4, perWeek: 1, threshold: 1, amount: "100",
  slots: [{ day: NEXT_WEEKDAY, time: "10:00", duration: 60 }], allowClash: true });

before(async () => {
  server = http.createServer(fns.api);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = "http://127.0.0.1:" + server.address().port + "/api";
});
after(async () => { await new Promise((r) => server.close(r)); });
beforeEach(clearAll);

/* ---------- lib/access ---------- */

test("computeTeacherIds: own teachers + active cover + group teachers and group cover, sorted, no duplicates", () => {
  const now = new Date("2026-12-17T12:00:00Z");
  const student = { id: "s1", teachers: ["t2", "t1"], cover: [
    { uid: "c1", until: new Date("2026-12-18T00:00:00Z") },
    { uid: "cOld", until: new Date("2026-12-17T11:59:00Z") }
  ] };
  const groups = [
    { id: "g1", members: ["s1", "s9"], teachers: ["tg", "t1"], cover: [
      { uid: "gc", until: new Date("2026-12-18T00:00:00Z") },
      { uid: "gcOld", until: new Date("2026-12-17T11:00:00Z") }
    ] },
    { id: "g2", members: ["s9"], teachers: ["tz"], cover: [{ uid: "gz", until: new Date("2026-12-18T00:00:00Z") }] }
  ];
  assert.deepEqual(computeTeacherIds(student, groups, now), ["c1", "gc", "t1", "t2", "tg"]);
  assert.deepEqual(computeTeacherIds({ id: "s2" }, groups, now), []);
});

test("accessFields: nothing before the student has an org", () => {
  assert.deepEqual(accessFields({ id: "s" }), {});
  assert.deepEqual(accessFields({ id: "s", orgId: "o", teacherIds: ["t"] }), { orgId: "o", teacherIds: ["t"] });
});

/* ---------- stamping through the real API ---------- */

test("after backfill: new student, its lessons, history and payment carry orgId + teacherIds", async () => {
  const token = await makeTutor("owner", "org1");
  const res = await call(token, "POST", "/students", studentBody("Ann"));
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const id = res.body.student.id;

  const s = (await db.collection("students").doc(id).get()).data();
  assert.equal(s.orgId, "org1");
  assert.deepEqual(s.teachers, []);
  assert.deepEqual(s.cover, []);
  assert.deepEqual(s.teacherIds, []);

  const lessons = await docsWhere("lessons", "student", id);
  assert.ok(lessons.length >= 1, "weekly lessons were generated");
  lessons.forEach((l) => { assert.equal(l.orgId, "org1"); assert.deepEqual(l.teacherIds, []); });

  const hist = await docsWhere("history", "student", id);
  assert.equal(hist.length, 1);
  assert.equal(hist[0].orgId, "org1");
  assert.deepEqual(hist[0].teacherIds, []);

  const pays = await docsWhere("payments", "student", id);
  assert.equal(pays[0].orgId, "org1");
});

test("a manual lesson copies the student's current teacherIds", async () => {
  const token = await makeTutor("owner", "org1");
  await db.collection("students").doc("s1").set({ name: "Bo", user: "", orgId: "org1", teachers: ["t1"], cover: [],
    teacherIds: ["t1"], remaining: 5, bought: 5, slots: [] });
  const start = new Date(Date.now() + 3 * 86400000);
  const res = await call(token, "POST", "/lessons", { studentId: "s1", start: start.toISOString(), duration: 60, allowClash: true });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const l = (await db.collection("lessons").doc(res.body.lesson.id).get()).data();
  assert.equal(l.orgId, "org1");
  assert.deepEqual(l.teacherIds, ["t1"]);
});

test("group: created with orgId and an empty teacher list; its lessons are stamped per member", async () => {
  const token = await makeTutor("owner", "org1");
  const a = await call(token, "POST", "/students", Object.assign(studentBody("Cy"), { slots: [] }));
  const res = await call(token, "POST", "/groups", { name: "G", members: [a.body.student.id],
    slots: [{ day: NEXT_WEEKDAY, time: "15:00", duration: 60 }], allowClash: true });
  assert.ok(res.status === 201 || res.status === 200, JSON.stringify(res.body));
  const groups = (await db.collection("groups").get()).docs.map((d) => d.data());
  assert.equal(groups[0].orgId, "org1");
  assert.deepEqual(groups[0].teachers, []);
  const lessons = (await docsWhere("lessons", "student", a.body.student.id)).filter((l) => l.source === "group");
  assert.ok(lessons.length >= 1, "group lessons were generated");
  lessons.forEach((l) => assert.equal(l.orgId, "org1"));
});

test("before backfill (no orgId on the tutor): new records get no orgId and nothing breaks", async () => {
  const token = await makeTutor("owner", null);
  const res = await call(token, "POST", "/students", studentBody("Di"));
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const id = res.body.student.id;
  const s = (await db.collection("students").doc(id).get()).data();
  assert.equal(s.orgId, undefined);
  assert.deepEqual(s.teacherIds, []);
  const lessons = await docsWhere("lessons", "student", id);
  assert.ok(lessons.length >= 1);
  lessons.forEach((l) => { assert.equal(l.orgId, undefined); assert.equal(l.teacherIds, undefined); });
});

/* ---------- backfill ---------- */

async function seedLegacy() {
  const put = (p, d) => db.doc(p).set(d);
  await put("users/owner", { name: "Owner", role: "tutor" });
  await put("users/cotutor", { name: "Co", role: "tutor" });
  await put("users/u1", { name: "Stu", role: "student" });
  await put("students/s1", { name: "S1", user: "u1", remaining: 3 });
  await put("students/s2", { name: "S2", user: "", remaining: 3, teachers: ["cotutor"],
    cover: [{ uid: "sub", until: new Date(Date.now() + 86400000) }, { uid: "old", until: new Date(Date.now() - 86400000) }] });
  await put("groups/g1", { name: "G", members: ["s1"], teachers: ["gteach"] });
  await put("groups/g2", { name: "H", members: ["s2"] });
  await put("lessons/l1", { student: "s1", user: "u1", status: "scheduled" });
  await put("lessons/l2", { student: "s2", user: "", status: "done" });
  await put("lessons/lOrphan", { student: "gone", user: "", status: "done" });
  await put("history/h1", { student: "s1", user: "u1", type: "package" });
  await put("payments/p1", { student: "s1", amount: 1 });
  await put("skips/k1", { student: "s1" });
  await put("groupPosts/gp1", { group: "g1" });
  await put("referrals/r1", { referrer: "s1" });
  await put("notifications/n1", { user: "u1" });
  await put("config/app", { timezone: "UTC" });
}

const quiet = () => {};

test("backfill refuses an owner that is missing or not a tutor", async () => {
  await seedLegacy();
  await assert.rejects(backfill(db, { owner: "nobody", org: "o", log: quiet }), /No account/);
  await assert.rejects(backfill(db, { owner: "u1", org: "o", log: quiet }), /not "tutor"/);
  await assert.rejects(backfill(db, { owner: "owner", log: quiet }), /required/);
});

test("backfill dry run writes nothing", async () => {
  await seedLegacy();
  const r = await backfill(db, { owner: "owner", org: "org1", log: quiet });
  assert.ok(r.writes > 0);
  assert.ok(r.missing.total > 0);
  assert.equal((await db.doc("students/s1").get()).data().orgId, undefined);
  assert.equal((await db.doc("orgs/org1").get()).exists, false);
});

test("backfill --apply stamps everything, keeps roles and teachers, and a second run writes nothing", async () => {
  await seedLegacy();
  const r = await backfill(db, { owner: "owner", org: "org1", orgName: "School", apply: true, log: quiet });
  assert.equal(r.missing.total, 0, JSON.stringify(r.missing));

  const org = (await db.doc("orgs/org1").get()).data();
  assert.equal(org.name, "School");
  assert.equal(org.ownerUid, "owner");

  // roles unchanged (D8: converted in Phase 3, not here)
  assert.equal((await db.doc("users/cotutor").get()).data().role, "tutor");
  assert.equal((await db.doc("users/owner").get()).data().orgId, "org1");

  const s1 = (await db.doc("students/s1").get()).data();
  assert.deepEqual(s1.teachers, []);
  assert.deepEqual(s1.cover, []);
  assert.deepEqual(s1.teacherIds, ["gteach"]); // from group g1
  const s2 = (await db.doc("students/s2").get()).data();
  assert.deepEqual(s2.teachers, ["cotutor"]); // existing assignment kept
  assert.deepEqual(s2.teacherIds, ["cotutor", "sub"]); // expired cover left out
  assert.deepEqual((await db.doc("groups/g2").get()).data().teachers, []);
  assert.deepEqual((await db.doc("groups/g1").get()).data().teachers, ["gteach"]);

  assert.deepEqual((await db.doc("lessons/l1").get()).data().teacherIds, ["gteach"]);
  assert.deepEqual((await db.doc("lessons/l2").get()).data().teacherIds, ["cotutor", "sub"]);
  assert.deepEqual((await db.doc("history/h1").get()).data().teacherIds, ["gteach"]);
  const orphan = (await db.doc("lessons/lOrphan").get()).data();
  assert.equal(orphan.orgId, "org1");
  assert.deepEqual(orphan.teacherIds, []);
  assert.equal(r.report.lessons.orphan, 1);
  for (const p of ["payments/p1", "skips/k1", "groupPosts/gp1", "referrals/r1"]) {
    assert.equal((await db.doc(p).get()).data().orgId, "org1", p);
  }
  // not touched
  assert.equal((await db.doc("notifications/n1").get()).data().orgId, undefined);
  assert.equal((await db.doc("config/app").get()).data().orgId, undefined);

  const again = await backfill(db, { owner: "owner", org: "org1", apply: true, log: quiet });
  assert.equal(again.writes, 0);
});

test("backfill never moves a record from another org", async () => {
  await seedLegacy();
  await db.doc("students/s1").update({ orgId: "orgX" });
  const r = await backfill(db, { owner: "owner", org: "org1", apply: true, log: quiet });
  assert.equal(r.report.students.conflict, 1);
  assert.equal((await db.doc("students/s1").get()).data().orgId, "orgX");
});

/* ---------- the other creation paths ---------- */

test("invite sign-up: the new student account gets the student's orgId", async () => {
  const token = await makeTutor("owner", "org1");
  const s = await call(token, "POST", "/students", Object.assign(studentBody("Ed"), { slots: [] }));
  const inv = await call(token, "POST", "/students/" + s.body.student.id + "/invite", {});
  assert.equal(inv.status, 200, JSON.stringify(inv.body));
  const reg = await fetch(base + "/invite/" + inv.body.token + "/register", { method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Ed", email: "ed@x.test", password: "password123" }) });
  assert.equal(reg.status, 201);
  const users = await docsWhere("users", "email", "ed@x.test");
  assert.equal(users[0].role, "student");
  assert.equal(users[0].orgId, "org1");
});

test("referral sign-up: new student, account and referral record get the referrer's orgId", async () => {
  await db.doc("students/ref1").set({ name: "Ref", user: "", orgId: "org1", teachers: ["t1"], teacherIds: ["t1"],
    referralCode: "code123", remaining: 1 });
  const reg = await fetch(base + "/invite/code123/register", { method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Fay", email: "fay@x.test", password: "password123" }) });
  assert.equal(reg.status, 201);
  const st = await docsWhere("students", "referredBy", "ref1");
  assert.equal(st[0].orgId, "org1");
  assert.deepEqual(st[0].teachers, []); // the friend is not given the referrer's teachers
  assert.deepEqual(st[0].teacherIds, []);
  assert.equal((await docsWhere("users", "email", "fay@x.test"))[0].orgId, "org1");
  assert.equal((await docsWhere("referrals", "referrer", "ref1"))[0].orgId, "org1");
});

test("new staff account and group post get the org", async () => {
  const token = await makeTutor("owner", "org1");
  const t = await call(token, "POST", "/tutors", { name: "Gus", email: "gus@x.test", password: "password123" });
  assert.equal(t.status, 201, JSON.stringify(t.body));
  const staff = (await db.doc("users/" + t.body.uid).get()).data();
  assert.equal(staff.orgId, "org1");
  assert.equal(staff.role, "teacher"); // "tutor" in Phase 0; new staff are teachers since Phase 2 (section 8.4)

  await db.doc("groups/g1").set({ name: "G", members: [], teachers: [], orgId: "org1", slots: [] });
  const p = await call(token, "POST", "/groups/g1/posts", { title: "Sheet", url: "https://example.com/a" });
  assert.ok(p.status === 201 || p.status === 200, JSON.stringify(p.body));
  assert.equal((await docsWhere("groupPosts", "group", "g1"))[0].orgId, "org1");
});
