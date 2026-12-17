// Phase 3 of multi-teacher scoping: converting an existing tutor into a teacher (PLAN section 12, step 12).
// Same emulators as the other suites; run with `npm test` from the functions folder.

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
const { setRole } = require("../scripts/set-role.js");

const db = getFirestore();
const auth = getAuth();
const quiet = () => {};
let server;
let base;
const tokens = {};

async function clearAll() {
  await fetch("http://" + process.env.FIRESTORE_EMULATOR_HOST + "/emulator/v1/projects/" + PROJECT + "/databases/(default)/documents", { method: "DELETE" });
  await fetch("http://" + process.env.FIREBASE_AUTH_EMULATOR_HOST + "/emulator/v1/projects/" + PROJECT + "/accounts", { method: "DELETE" });
}

async function makeUser(uid, role, orgId) {
  await auth.createUser({ uid: uid, email: uid + "@x.test", password: "password123" });
  await db.doc("users/" + uid).set(Object.assign({ name: uid, email: uid + "@x.test", role: role }, orgId ? { orgId: orgId } : {}));
  const r = await fetch("http://" + process.env.FIREBASE_AUTH_EMULATOR_HOST +
    "/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: uid + "@x.test", password: "password123", returnSecureToken: true })
  });
  tokens[uid] = (await r.json()).idToken;
}

async function call(uid, method, path, body) {
  const r = await fetch(base + path, {
    method: method,
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + tokens[uid] },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

const role = async (uid) => (await db.doc("users/" + uid).get()).data().role;

// owner and co-tutor "maria" in org1; students sA and sB with nobody assigned yet.
async function seed() {
  await makeUser("owner", "tutor", "org1");
  await makeUser("maria", "tutor", "org1");
  const st = (id) => db.doc("students/" + id).set({
    name: id, user: "", orgId: "org1", teachers: [], cover: [], teacherIds: [],
    remaining: 5, bought: 10, perWeek: 0, threshold: 0, slots: [], paused: false, archived: false
  });
  await st("sA");
  await st("sB");
}

before(async () => {
  server = http.createServer(fns.api);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = "http://127.0.0.1:" + server.address().port + "/api";
});
after(async () => { await new Promise((r) => server.close(r)); });
beforeEach(async () => { await clearAll(); await seed(); });

test("step 12 end to end: assign while still a tutor, convert, then only their students; rollback restores", async () => {
  // 12b: the owner assigns sA to Maria while she is still a tutor; she still sees everything.
  assert.equal((await call("owner", "PATCH", "/students/sA", { teachers: ["maria"] })).status, 200);
  assert.deepEqual((await db.doc("students/sA").get()).data().teacherIds, ["maria"]);
  assert.equal((await call("maria", "GET", "/students/sB")).status, 200);

  // 12c: dry run changes nothing, apply converts.
  const dry = await setRole(db, { uid: "maria", org: "org1", to: "teacher", log: quiet });
  assert.equal(dry.applied, false);
  assert.equal(dry.visible, 1);
  assert.equal(await role("maria"), "tutor");
  await setRole(db, { uid: "maria", org: "org1", to: "teacher", apply: true, log: quiet });
  assert.equal(await role("maria"), "teacher");

  // 12d: same token, no sign-out: only her student, no money or staff.
  assert.equal((await call("maria", "GET", "/students/sA")).status, 200);
  assert.equal((await call("maria", "GET", "/students/sB")).status, 404);
  assert.equal((await call("maria", "GET", "/payments")).status, 403);
  assert.equal((await call("maria", "GET", "/tutors")).status, 403);
  assert.equal((await call("maria", "GET", "/me")).body.role, "teacher");

  // Rollback for one person.
  await setRole(db, { uid: "maria", org: "org1", to: "tutor", apply: true, log: quiet });
  assert.equal((await call("maria", "GET", "/students/sB")).status, 200);
});

test("refuses to convert someone who would see no students, unless --allow-empty", async () => {
  await assert.rejects(setRole(db, { uid: "maria", org: "org1", to: "teacher", apply: true, log: quiet }), /would see no students/);
  assert.equal(await role("maria"), "tutor");
  const r = await setRole(db, { uid: "maria", org: "org1", to: "teacher", apply: true, allowEmpty: true, log: quiet });
  assert.equal(r.applied, true);
});

test("refuses to leave the org without an owner", async () => {
  await db.doc("users/maria").update({ role: "teacher" });
  await db.doc("students/sA").update({ teachers: ["owner"], teacherIds: ["owner"] });
  await assert.rejects(setRole(db, { uid: "owner", org: "org1", to: "teacher", apply: true, log: quiet }), /last tutor/);
  assert.equal(await role("owner"), "tutor");
});

test("refuses other orgs, students and unknown accounts; repeating is a no-op", async () => {
  await makeUser("other", "tutor", "org2");
  await makeUser("stud", "student", "org1");
  await assert.rejects(setRole(db, { uid: "other", org: "org1", to: "teacher", apply: true, log: quiet }), /belongs to org/);
  await assert.rejects(setRole(db, { uid: "stud", org: "org1", to: "teacher", apply: true, log: quiet }), /Only tutor and teacher/);
  await assert.rejects(setRole(db, { uid: "ghost", org: "org1", to: "teacher", log: quiet }), /No account/);
  await assert.rejects(setRole(db, { uid: "maria", org: "org1", to: "owner", log: quiet }), /must be/);
  const r = await setRole(db, { uid: "owner", org: "org1", to: "tutor", apply: true, log: quiet });
  assert.equal(r.applied, false);
});

test("an account without an org gets the org when converted", async () => {
  await db.doc("users/maria").set({ name: "maria", role: "tutor" });
  await db.doc("students/sA").update({ teachers: ["maria"], teacherIds: ["maria"] });
  await setRole(db, { uid: "maria", org: "org1", to: "teacher", apply: true, log: quiet });
  const u = (await db.doc("users/maria").get()).data();
  assert.equal(u.role, "teacher");
  assert.equal(u.orgId, "org1");
  assert.equal((await call("maria", "GET", "/students/sA")).status, 200);
});
