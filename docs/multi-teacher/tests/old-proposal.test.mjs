// Re-checks the problems found in the 11 Dec 2026 proposal (fixtures/old-proposal-2026-12-11.rules),
// this time WITH sign-in claims set exactly as that plan intended (its section 3.3).
// Each test PASSES when the problem is REAL; each has a control showing the cause.
// P8 checks a claim in the old plan and passes when that claim is FALSE.
// Run like rules.test.mjs (see README.md): node --test old-proposal.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { initializeTestEnvironment, assertFails, assertSucceeds } from "@firebase/rules-unit-testing";
import { doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc, collection, query, where, orderBy, limit } from "firebase/firestore";

const OLD = readFileSync(new URL("./fixtures/old-proposal-2026-12-11.rules", import.meta.url), "utf8");
const NEW = readFileSync(new URL("../firestore.rules.proposed", import.meta.url), "utf8");
const A = "orgA", B = "orgB";
// Claims exactly as the old plan intended them (old plan section 3.3)
const claims = {
  owner: { role: "tutor", orgId: A }, t1: { role: "teacher", orgId: A },
  owner2: { role: "tutor", orgId: B }, studentWithClaim: { role: "student", orgId: A }
};
let oldEnv, newEnv;

async function seed(env) {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const d = ctx.firestore(); const put = (p, x) => setDoc(doc(d, p), x);
    await put("users/owner", { role: "tutor", orgId: A });
    await put("users/t1", { role: "teacher", orgId: A });
    await put("users/owner2", { role: "tutor", orgId: B });
    await put("users/u1", { role: "student" });
    await put("users/studentWithClaim", { role: "student" });
    // fully backfilled data, as after old-plan Phase 0
    await put("students/s1", { name: "a", orgId: A, teacherIds: ["t1"], user: "u1" });
    await put("students/s2", { name: "b", orgId: A, teacherIds: ["t1"], user: "studentWithClaim" });
    await put("notifications/n1", { user: "t1", read: false });
    await put("config/vapid", { publicKey: "p", privateKey: "SECRET" });
    for (let i = 0; i < 150; i++) {
      await put("lessons/l" + i, { orgId: A, teacherIds: ["t1"], student: "s1", user: "u1", status: "scheduled", start: new Date(Date.UTC(2026, 11, 1, 0, i)) });
    }
  });
}

before(async () => {
  oldEnv = await initializeTestEnvironment({ projectId: "demo-verify-old", firestore: { rules: OLD, host: "127.0.0.1", port: 8085 } });
  newEnv = await initializeTestEnvironment({ projectId: "demo-verify-new", firestore: { rules: NEW, host: "127.0.0.1", port: 8085 } });
  await seed(oldEnv); await seed(newEnv);
});
after(async () => { await oldEnv.cleanup(); await newEnv.cleanup(); });
const o = (uid, c = claims[uid]) => oldEnv.authenticatedContext(uid, c).firestore();

test("P1 old rules: owner WITH claims is refused today's unfiltered query; same query + orgId works", async () => {
  await assertFails(getDocs(query(collection(o("owner"), "students"), orderBy("name"))));
  await assertFails(getDocs(query(collection(o("owner"), "lessons"), where("status", "==", "done"))));
  const ok = await assertSucceeds(getDocs(query(collection(o("owner"), "students"), where("orgId", "==", A), orderBy("name"))));
  assert.equal(ok.size, 2);
});

test("P2 old rules: a student WITHOUT a claim is refused their own data; with a claim it works", async () => {
  await assertFails(getDocs(query(collection(o("u1", {}), "students"), where("user", "==", "u1"))));
  await assertFails(getDocs(query(collection(o("u1", {}), "lessons"), where("user", "==", "u1"), orderBy("start"))));
  await assertSucceeds(getDocs(query(collection(o("studentWithClaim"), "students"), where("user", "==", "studentWithClaim"))));
});

test("P3 old rules: the real push path is refused with or without claims; the new rules allow it", async () => {
  await assertFails(setDoc(doc(o("owner"), "pushSubscriptions/owner/devices/abc"), { endpoint: "x" }));
  await assertFails(setDoc(doc(o("u1", {}), "pushSubscriptions/u1/devices/abc"), { endpoint: "x" }));
  // control: the new rules allow the same write
  await assertSucceeds(setDoc(doc(newEnv.authenticatedContext("owner").firestore(), "pushSubscriptions/owner/devices/abc"), { endpoint: "x" }));
});

test("P4 old rules: a teacher can read the push private key", async () => {
  const snap = await assertSucceeds(getDoc(doc(o("t1"), "config/vapid")));
  assert.equal(snap.data().privateKey, "SECRET");
});

test("P5 old rules: the old plan's own teacher query (section 5, no orgId) is refused", async () => {
  await assertFails(getDocs(query(collection(o("t1"), "students"), where("teacherIds", "array-contains", "t1"), orderBy("name"))));
  await assertSucceeds(getDocs(query(collection(o("t1"), "students"), where("orgId", "==", A), where("teacherIds", "array-contains", "t1"), orderBy("name"))));
});

test("P6 old rules: an owner of ANOTHER org can edit, move and create users here, and touch their notifications", async () => {
  const d = o("owner2");
  await assertSucceeds(updateDoc(doc(d, "users/t1"), { orgId: B }));
  await assertSucceeds(setDoc(doc(d, "users/newguy"), { role: "tutor", orgId: A }));
  await assertSucceeds(setDoc(doc(d, "notifications/fake"), { user: "t1", title: "Pay here", read: false }));
  await assertSucceeds(deleteDoc(doc(d, "notifications/n1")));
});

test("P7 old rules: a teacher can change a lesson's status directly, skipping the server", async () => {
  await assertSucceeds(updateDoc(doc(o("t1"), "lessons/l1"), { status: "done" }));
  await assertSucceeds(updateDoc(doc(o("t1"), "lessons/l2"), { status: "anything" }));
});

test("P8 claim in old plan: get() in rules breaks for queries over more than ~10 docs. FALSE if this passes", async () => {
  const n = (uid) => newEnv.authenticatedContext(uid).firestore();
  const t = await assertSucceeds(getDocs(query(collection(n("t1"), "lessons"), where("orgId", "==", A), where("teacherIds", "array-contains", "t1"), orderBy("start"))));
  assert.equal(t.size, 150);
  const own = await assertSucceeds(getDocs(query(collection(n("owner"), "lessons"), orderBy("start"))));
  assert.equal(own.size, 150);
});
