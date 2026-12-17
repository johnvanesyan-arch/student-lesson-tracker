// Checks ../firestore.rules.proposed against the Firestore emulator.
//
// Three groups of checks:
//   A. Regression: every query the CURRENT client (public/js/data.js) sends,
//      for the owner and for a student, still works under the new rules.
//   B. Isolation: the teacher queries from the plan (section 5) return only the
//      teacher's own documents; anything wider is refused.
//   C. Everything that must stay closed (writes, money, config, other people).
//
// How to run: see README.md in this folder.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { initializeTestEnvironment, assertFails, assertSucceeds } from "@firebase/rules-unit-testing";
import {
  doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc, addDoc,
  collection, query, where, orderBy, limit
} from "firebase/firestore";

// RULES_FILE lets the same suite check another rules file (for example the live one).
const RULES = readFileSync(process.env.RULES_FILE || new URL("../firestore.rules.proposed", import.meta.url), "utf8");
const HOST = process.env.FIRESTORE_HOST || "127.0.0.1";
const PORT = Number(process.env.FIRESTORE_PORT || 8085);

const ORG = "orgA";
const OTHER_ORG = "orgB";
const FROM = new Date("2026-11-01T00:00:00Z");
const TO = new Date("2027-01-31T00:00:00Z");

let env;
const db = (uid) => env.authenticatedContext(uid).firestore();

before(async () => {
  env = await initializeTestEnvironment({
    projectId: "demo-multiteacher",
    firestore: { rules: RULES, host: HOST, port: PORT }
  });
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const d = ctx.firestore();
    const put = (path, data) => setDoc(doc(d, path), data);

    // Profiles. role + orgId are written by the server only.
    await put("users/owner", { name: "Owner", role: "tutor", orgId: ORG });
    await put("users/t1", { name: "Teacher One", role: "teacher", orgId: ORG });
    await put("users/t2", { name: "Teacher Two", role: "teacher", orgId: ORG });
    await put("users/tB", { name: "Other-school teacher", role: "teacher", orgId: OTHER_ORG });
    await put("users/u1", { name: "Student One", role: "student" }); // no orgId: an existing student
    await put("users/u2", { name: "Student Two", role: "student" });

    // s1 -> t1, s2 -> t2, s3 -> t1 and t2 (shared), sB -> another org but lists t1.
    // sOld has no orgId / teacherIds at all (a document the backfill missed).
    const student = (id, user, teacherIds, orgId) => put("students/" + id, Object.assign(
      { name: id, user: user, remaining: 5, bought: 10, unpaid: false },
      orgId ? { orgId: orgId } : {},
      teacherIds ? { teacherIds: teacherIds } : {}
    ));
    await student("s1", "u1", ["t1"], ORG);
    await student("s2", "u2", ["t2"], ORG);
    await student("s3", "", ["t1", "t2"], ORG);
    await student("sB", "uB", ["t1"], OTHER_ORG);
    await student("sOld", "", null, null);

    const lesson = (id, studentId, user, teacherIds, orgId, status, day) => put("lessons/" + id, {
      student: studentId, user: user, teacherIds: teacherIds, orgId: orgId,
      status: status, start: new Date("2026-12-" + day + "T10:00:00Z"), source: "weekly"
    });
    await lesson("l1", "s1", "u1", ["t1"], ORG, "scheduled", "18");
    await lesson("l1done", "s1", "u1", ["t1"], ORG, "done", "10");
    await lesson("l2", "s2", "u2", ["t2"], ORG, "scheduled", "18");
    await lesson("lB", "sB", "uB", ["t1"], OTHER_ORG, "scheduled", "18");

    const hist = (id, studentId, user, teacherIds, orgId, type, day) => put("history/" + id, {
      student: studentId, user: user, teacherIds: teacherIds, orgId: orgId,
      type: type, delta: 1, after: 5, createdAt: new Date("2026-12-" + day + "T09:00:00Z")
    });
    await hist("h1", "s1", "u1", ["t1"], ORG, "package", "01");
    await hist("h2", "s2", "u2", ["t2"], ORG, "package", "02");

    await put("notifications/n1", { user: "t1", title: "hi", read: false, createdAt: new Date() });
    await put("notifications/n2", { user: "t2", title: "hi", read: false, createdAt: new Date() });
    await put("payments/p1", { student: "s1", user: "u1", amount: 600, paid: false, orgId: ORG });
    await put("config/vapid", { publicKey: "pub", privateKey: "secret" });
    await put("orgs/" + ORG, { name: "School" });
    await put("studentPrivate/s1", { note: "tutor note", phone: "+971 1" });
    await put("groups/g1", { name: "Group", members: ["s1", "s2"], orgId: ORG, teacherIds: ["t1"] });
  });
});

after(async () => { if (env) await env.cleanup(); });

const ids = (snap) => snap.docs.map((d) => d.id).sort();

/* ---------- A. the current client keeps working ---------- */

test("A1 owner: every current tutor query from data.js still succeeds", async () => {
  const d = db("owner");
  // watchStudents(true)
  const st = await assertSucceeds(getDocs(query(collection(d, "students"), orderBy("name"))));
  assert.deepEqual(ids(st), ["s1", "s2", "s3", "sB", "sOld"]);
  // watchLessons(true) / fetchLessonsRange
  await assertSucceeds(getDocs(query(collection(d, "lessons"), where("start", ">=", FROM), where("start", "<=", TO), orderBy("start"))));
  // watchLessonsByStatus
  await assertSucceeds(getDocs(query(collection(d, "lessons"), where("status", "==", "done"))));
  // fetchScheduledForStudent
  await assertSucceeds(getDocs(query(collection(d, "lessons"), where("student", "==", "s1"), where("status", "==", "scheduled"), orderBy("start"), limit(20))));
  // watchPackageStarts
  await assertSucceeds(getDocs(query(collection(d, "history"), where("type", "in", ["package", "start"]))));
  // historyForStudent
  await assertSucceeds(getDocs(query(collection(d, "history"), where("student", "==", "s1"), orderBy("createdAt", "desc"), limit(100))));
  // loadProfile and the owner reading other profiles
  await assertSucceeds(getDoc(doc(d, "users/owner")));
  await assertSucceeds(getDoc(doc(d, "users/t1")));
});

test("A2 student: every current student query from data.js still succeeds and returns only their own", async () => {
  const d = db("u1");
  const st = await assertSucceeds(getDocs(query(collection(d, "students"), where("user", "==", "u1"))));
  assert.deepEqual(ids(st), ["s1"]);
  const ls = await assertSucceeds(getDocs(query(collection(d, "lessons"), where("user", "==", "u1"), where("start", ">=", FROM), orderBy("start"))));
  assert.deepEqual(ids(ls), ["l1", "l1done"]);
  await assertSucceeds(getDocs(query(collection(d, "lessons"), where("user", "==", "u1"), where("start", ">=", FROM), where("start", "<=", TO), orderBy("start"))));
  await assertSucceeds(getDocs(query(collection(d, "notifications"), where("user", "==", "u1"), orderBy("createdAt", "desc"), limit(60))));
  await assertSucceeds(getDocs(query(collection(d, "history"), where("user", "==", "u1"), orderBy("createdAt", "desc"), limit(50))));
  await assertSucceeds(getDocs(query(collection(d, "history"), where("user", "==", "u1"))));
  await assertSucceeds(getDoc(doc(d, "users/u1")));
});

test("A3 push subscriptions: own device path works, someone else's does not", async () => {
  await assertSucceeds(setDoc(doc(db("u1"), "pushSubscriptions/u1/devices/abc"), { endpoint: "x" }));
  await assertSucceeds(deleteDoc(doc(db("u1"), "pushSubscriptions/u1/devices/abc")));
  await assertSucceeds(setDoc(doc(db("t1"), "pushSubscriptions/t1/devices/abc"), { endpoint: "x" }));
  await assertFails(setDoc(doc(db("t1"), "pushSubscriptions/u1/devices/abc"), { endpoint: "x" }));
});

test("A4 notifications: read and mark read your own only", async () => {
  await assertSucceeds(getDocs(query(collection(db("t1"), "notifications"), where("user", "==", "t1"), orderBy("createdAt", "desc"), limit(60))));
  await assertSucceeds(updateDoc(doc(db("t1"), "notifications/n1"), { read: true }));
  await assertFails(updateDoc(doc(db("t1"), "notifications/n1"), { title: "changed" }));
  await assertFails(getDoc(doc(db("t1"), "notifications/n2")));
  await assertFails(updateDoc(doc(db("t1"), "notifications/n2"), { read: true }));
});

/* ---------- B. teacher isolation, with the plan's query shapes ---------- */

const teacherStudents = (d, uid) => query(collection(d, "students"),
  where("orgId", "==", ORG), where("teacherIds", "array-contains", uid), orderBy("name"));

test("B1 teacher students query returns only their students (shared student included)", async () => {
  const snap = await assertSucceeds(getDocs(teacherStudents(db("t1"), "t1")));
  assert.deepEqual(ids(snap), ["s1", "s3"]);
  const snap2 = await assertSucceeds(getDocs(teacherStudents(db("t2"), "t2")));
  assert.deepEqual(ids(snap2), ["s2", "s3"]);
});

test("B2 teacher lesson queries (window, by status, per student, range)", async () => {
  const d = db("t1");
  const base = [where("orgId", "==", ORG), where("teacherIds", "array-contains", "t1")];
  const win = await assertSucceeds(getDocs(query(collection(d, "lessons"), ...base, where("start", ">=", FROM), where("start", "<=", TO), orderBy("start"))));
  assert.deepEqual(ids(win), ["l1", "l1done"]);
  const done = await assertSucceeds(getDocs(query(collection(d, "lessons"), ...base, where("status", "==", "done"))));
  assert.deepEqual(ids(done), ["l1done"]);
  const per = await assertSucceeds(getDocs(query(collection(d, "lessons"), ...base, where("student", "==", "s1"), where("status", "==", "scheduled"), orderBy("start"), limit(20))));
  assert.deepEqual(ids(per), ["l1"]);
  // Done lessons changed since a date (the live app's query, scoped for a teacher).
  await assertSucceeds(getDocs(query(collection(d, "lessons"), ...base, where("status", "==", "done"), where("updatedAt", ">=", new Date("2026-01-01")))));
});

test("B3 teacher history queries (package starts, per student)", async () => {
  const d = db("t1");
  const base = [where("orgId", "==", ORG), where("teacherIds", "array-contains", "t1")];
  const pk = await assertSucceeds(getDocs(query(collection(d, "history"), ...base, where("type", "in", ["package", "start"]))));
  assert.deepEqual(ids(pk), ["h1"]);
  const per = await assertSucceeds(getDocs(query(collection(d, "history"), ...base, where("student", "==", "s1"), orderBy("createdAt", "desc"), limit(100))));
  assert.deepEqual(ids(per), ["h1"]);
});

test("B4 teacher direct reads: own student yes, colleague's student no, other org no", async () => {
  const d = db("t1");
  await assertSucceeds(getDoc(doc(d, "students/s1")));
  await assertSucceeds(getDoc(doc(d, "lessons/l1")));
  await assertFails(getDoc(doc(d, "students/s2")));
  await assertFails(getDoc(doc(d, "lessons/l2")));
  await assertFails(getDoc(doc(d, "history/h2")));
  await assertFails(getDoc(doc(d, "students/sB"))); // lists t1, but in another org
  await assertFails(getDoc(doc(d, "lessons/lB")));
  await assertFails(getDoc(doc(d, "students/sOld"))); // never backfilled: closed, not open
});

test("B5 any teacher query wider than the plan's shape is refused (rules are not filters)", async () => {
  const d = db("t1");
  // the old tutor queries, sent by a teacher (e.g. an old cached client)
  await assertFails(getDocs(query(collection(d, "students"), orderBy("name"))));
  await assertFails(getDocs(query(collection(d, "lessons"), where("status", "==", "done"))));
  // missing the org filter
  await assertFails(getDocs(query(collection(d, "students"), where("teacherIds", "array-contains", "t1"), orderBy("name"))));
  // missing the teacher filter
  await assertFails(getDocs(query(collection(d, "students"), where("orgId", "==", ORG))));
  // asking for a colleague's documents
  await assertFails(getDocs(teacherStudents(d, "t2")));
  // asking for another org
  await assertFails(getDocs(query(collection(d, "students"), where("orgId", "==", OTHER_ORG), where("teacherIds", "array-contains", "t1"))));
});

test("B6 a teacher from another org sees nothing here", async () => {
  const d = db("tB");
  await assertFails(getDocs(teacherStudents(d, "tB")));
  await assertFails(getDoc(doc(d, "students/s1")));
});

test("B7 removing a teacher takes effect on the next request (no token refresh)", async () => {
  await assertSucceeds(getDoc(doc(db("t2"), "students/s2")));
  await env.withSecurityRulesDisabled((ctx) => updateDoc(doc(ctx.firestore(), "users/t2"), { role: "removed" }));
  await assertFails(getDoc(doc(db("t2"), "students/s2")));
  await assertFails(getDocs(teacherStudents(db("t2"), "t2")));
  await env.withSecurityRulesDisabled((ctx) => updateDoc(doc(ctx.firestore(), "users/t2"), { role: "teacher" }));
});

test("B8 a signed-in user with no profile document sees nothing", async () => {
  const d = db("ghost");
  await assertFails(getDoc(doc(d, "students/s1")));
  await assertFails(getDocs(teacherStudents(d, "ghost")));
});

/* ---------- C. what stays closed ---------- */

test("C1 no client writes to students / lessons / history, for anyone", async () => {
  for (const uid of ["owner", "t1", "u1"]) {
    const d = db(uid);
    await assertFails(updateDoc(doc(d, "students/s1"), { remaining: 99 }));
    await assertFails(updateDoc(doc(d, "lessons/l1"), { status: "done" }));
    await assertFails(addDoc(collection(d, "history"), { student: "s1", user: "u1" }));
    await assertFails(deleteDoc(doc(d, "lessons/l1")));
  }
});

test("C2 profiles: nobody writes them, a teacher reads only their own", async () => {
  await assertFails(updateDoc(doc(db("t1"), "users/t1"), { role: "tutor" }));
  await assertFails(updateDoc(doc(db("t1"), "users/t1"), { name: "x" }));
  await assertFails(updateDoc(doc(db("owner"), "users/t1"), { role: "tutor" }));
  await assertSucceeds(getDoc(doc(db("t1"), "users/t1")));
  await assertFails(getDoc(doc(db("t1"), "users/owner")));
  await assertFails(getDoc(doc(db("t1"), "users/t2")));
  await assertFails(getDoc(doc(db("u1"), "users/u2")));
});

test("C3 money, push keys and other server-only collections are closed to every client", async () => {
  for (const uid of ["owner", "t1", "u1"]) {
    const d = db(uid);
    await assertFails(getDoc(doc(d, "payments/p1")));
    await assertFails(getDoc(doc(d, "config/vapid")));
    await assertFails(getDoc(doc(d, "orgs/" + ORG)));
    await assertFails(getDoc(doc(d, "groups/g1")));
  }
});

test("C4 a student cannot read another student's data", async () => {
  const d = db("u1");
  await assertFails(getDoc(doc(d, "students/s2")));
  await assertFails(getDoc(doc(d, "lessons/l2")));
  await assertFails(getDocs(query(collection(d, "students"), where("user", "==", "u2"))));
  await assertFails(getDocs(teacherStudents(d, "u1")));
});

test("C5 studentPrivate (notes, phone): the owner reads it; a teacher and a student cannot", async () => {
  await assertSucceeds(getDoc(doc(db("owner"), "studentPrivate/s1")));
  await assertSucceeds(getDocs(collection(db("owner"), "studentPrivate")));
  await assertFails(getDoc(doc(db("t1"), "studentPrivate/s1")));
  await assertFails(getDocs(collection(db("t1"), "studentPrivate")));
  await assertFails(getDoc(doc(db("u1"), "studentPrivate/s1")));
});
