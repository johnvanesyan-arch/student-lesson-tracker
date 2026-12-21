// Checks the private student fields and the lesson counts against the local
// Firestore and Auth emulators. It never touches the live project: the project id
// starts with "demo-", which the emulators treat as offline-only.
//
// Run from the repository root (needs Java 11+ and the packages in functions/):
//   (cd functions && npm ci)
//   npx firebase-tools@15 emulators:exec --config firebase.test.json \
//     --only firestore,auth --project demo-lesson-app "node tests/emulator-check.js"
//
// Exit code 0 means every check passed.
//
// firebase.test.json is used instead of firebase.json because firebase.json applies
// the rules to the live database ID "default", while the emulator test uses the
// plain default database, as the code does when FIRESTORE_EMULATOR_HOST is set.
process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099";
process.env.GCLOUD_PROJECT = "demo-lesson-app";
process.env.FIREBASE_CONFIG = JSON.stringify({ projectId: "demo-lesson-app" });
const path = require("path").join(__dirname, "..", "functions") + "/";
const fns = require(path + "index.js");
const { getFirestore } = require(require.resolve("firebase-admin/firestore", { paths: [path] }));
const http = require("http");
const db = getFirestore();
let failures = 0;
function check(name, cond, extra) { console.log((cond ? "PASS " : "FAIL ") + name + (extra !== undefined ? "  " + JSON.stringify(extra) : "")); if (!cond) failures++; }

async function main() {
  await fetch("http://127.0.0.1:8080/emulator/v1/projects/demo-lesson-app/databases/(default)/documents", { method: "DELETE" });
  await fetch("http://127.0.0.1:9099/emulator/v1/projects/demo-lesson-app/accounts", { method: "DELETE" });
  const server = http.createServer(fns.api).listen(5055);
  const base = "http://127.0.0.1:5055/api";
  const call = async (method, p, body, token) => {
    const r = await fetch(base + p, { method, headers: Object.assign({ "Content-Type": "application/json" }, token ? { Authorization: "Bearer " + token } : {}), body: body ? JSON.stringify(body) : undefined });
    let j = {}; try { j = await r.json(); } catch (e) {}
    return { status: r.status, body: j };
  };
  const signIn = async (email, password) => {
    const r = await fetch("http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=x", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password, returnSecureToken: true }) });
    return (await r.json()).idToken;
  };
  const rest = (p, token) => fetch("http://127.0.0.1:8080/v1/projects/demo-lesson-app/databases/(default)/documents/" + p, { headers: { Authorization: "Bearer " + token } }).then((r) => r.status);
  const remainingOf = async (id) => (await db.collection("students").doc(id).get()).data().remaining;
  const historyCount = async (id) => (await db.collection("history").where("student", "==", id).get()).size;

  check("bootstrap", (await call("POST", "/bootstrap", { name: "Tutor", email: "t@x.test", password: "password1" })).status === 201);
  const T = await signIn("t@x.test", "password1");

  // ---- 1. private fields
  const c = await call("POST", "/students", { name: "Ann", bought: 10, remaining: 10, perWeek: 0, threshold: 2, note: "secret tutor note", phone: "+971 1", slots: [] }, T);
  check("create student", c.status === 201 && c.body.student.note === "secret tutor note" && c.body.student.phone === "+971 1", c.body);
  const ann = c.body.student.id;
  const pubDoc = (await db.collection("students").doc(ann).get()).data();
  check("student record has no note/phone", pubDoc.note === undefined && pubDoc.phone === undefined, pubDoc);
  const privDoc = (await db.collection("studentPrivate").doc(ann).get()).data();
  check("studentPrivate has them", privDoc.note === "secret tutor note" && privDoc.phone === "+971 1");

  const inv = await call("POST", "/students/" + ann + "/invite", {}, T);
  check("register via invite", (await call("POST", "/invite/" + inv.body.token + "/register", { email: "ann@x.test", password: "password1" })).status === 201);
  const A = await signIn("ann@x.test", "password1");
  check("rules: student reads own record", (await rest("students/" + ann, A)) === 200);
  check("rules: student cannot read studentPrivate", (await rest("studentPrivate/" + ann, A)) === 403);
  check("rules: tutor reads studentPrivate", (await rest("studentPrivate/" + ann, T)) === 200);

  const g = await call("GET", "/students/" + ann, null, T);
  check("GET student includes private", g.body.student.note === "secret tutor note");
  const p1 = await call("PATCH", "/students/" + ann, { note: "changed note", remaining: 10, remainingBefore: 10, bought: 10, boughtBefore: 10 }, T);
  check("PATCH note goes to private", p1.status === 200 && p1.body.student.note === "changed note" && (await db.collection("studentPrivate").doc(ann).get()).data().note === "changed note" && (await db.collection("students").doc(ann).get()).data().note === undefined, p1.body);
  const p2 = await call("PATCH", "/students/" + ann, { name: "Ann B" }, T);
  check("PATCH without note keeps note and phone", p2.body.student.note === "changed note" && p2.body.student.phone === "+971 1", p2.body.student);

  // legacy migration
  const legacy = await db.collection("students").add({ name: "Old", note: "legacy note", phone: "123", remaining: 3, bought: 3, slots: [], user: "" });
  check("scheduler run", (await call("POST", "/scheduler/run", {}, T)).status === 200);
  const lp = (await legacy.get()).data(); const lv = (await db.collection("studentPrivate").doc(legacy.id).get()).data();
  check("legacy fields moved", lp.note === undefined && lp.phone === undefined && lv.note === "legacy note" && lv.phone === "123", { lp, lv });
  const ex = await call("GET", "/export", null, T);
  check("export includes private", ex.body.students.find((s) => s.id === legacy.id).note === "legacy note");

  // ---- 2. counts
  const past = new Date(Date.now() - 2 * 3600000).toISOString();
  const L = await call("POST", "/lessons", { studentId: ann, start: past, allowClash: true }, T);
  const lid = L.body.lesson.id;
  let r0 = await remainingOf(ann); let h0 = await historyCount(ann);
  const dones = await Promise.all([1, 2, 3, 4, 5].map(() => call("POST", "/students/" + ann + "/lesson-done", { lessonId: lid }, T)));
  const okCount = dones.filter((d) => d.status === 200).length;
  check("5 parallel 'done' on one lesson: exactly one succeeds", okCount === 1, dones.map((d) => d.status));
  check("...count dropped by exactly 1", (await remainingOf(ann)) === r0 - 1, { before: r0, after: await remainingOf(ann) });
  check("...one history line", (await historyCount(ann)) === h0 + 1);
  check("...others told why", dones.filter((d) => d.status === 409).every((d) => /already marked done/.test(d.body.error)), dones.map((d) => d.body.error));

  r0 = await remainingOf(ann);
  const undos = await Promise.all([1, 2, 3].map(() => call("POST", "/lessons/" + lid + "/undo-done", {}, T)));
  check("3 parallel undo: exactly one succeeds, +1", undos.filter((d) => d.status === 200).length === 1 && (await remainingOf(ann)) === r0 + 1, undos.map((d) => d.status));

  r0 = await remainingOf(ann);
  const patches = await Promise.all([1, 2, 3].map(() => call("PATCH", "/lessons/" + lid, { status: "done" }, T)));
  check("3 parallel PATCH status=done: count -1 only", patches.every((d) => d.status === 200) && (await remainingOf(ann)) === r0 - 1, { codes: patches.map((d) => d.status), r0, now: await remainingOf(ann) });

  r0 = await remainingOf(ann);
  const pk = await Promise.all([1, 2, 3, 4, 5].map(() => call("POST", "/students/" + ann + "/package", { size: 2, amount: 10 }, T)));
  check("5 parallel packages of 2: +10", pk.every((d) => d.status === 200) && (await remainingOf(ann)) === r0 + 10, { r0, now: await remainingOf(ann) });
  check("...bought follows remaining", (await db.collection("students").doc(ann).get()).data().bought === r0 + 10);

  // stale edit form
  const L2 = await call("POST", "/lessons", { studentId: ann, start: new Date(Date.now() - 3 * 3600000).toISOString(), allowClash: true }, T);
  const formValue = await remainingOf(ann);
  await call("POST", "/students/" + ann + "/lesson-done", { lessonId: L2.body.lesson.id }, T);
  const stale = await call("PATCH", "/students/" + ann, { name: "Ann C", remaining: formValue, remainingBefore: formValue }, T);
  check("stale edit form does not undo a lesson marked done meanwhile", stale.status === 200 && (await remainingOf(ann)) === formValue - 1, { formValue, now: await remainingOf(ann) });
  const set = await call("PATCH", "/students/" + ann, { remaining: 7, remainingBefore: formValue }, T);
  check("edit form that changes the count still sets it", set.status === 200 && (await remainingOf(ann)) === 7);

  const adj = await Promise.all([call("POST", "/students/" + ann + "/adjust", { remaining: 4 }, T), call("POST", "/students/" + ann + "/package", { size: 1 }, T)]);
  const fin = await remainingOf(ann);
  check("adjust + package at once: result is one of the two orders", (fin === 5 || fin === 4) && adj.every((d) => d.status === 200), fin);
  const hist = (await db.collection("history").where("student", "==", ann).orderBy("createdAt").get()).docs.map((d) => d.data());
  check("last history line matches the stored count", hist[hist.length - 1].after === fin, hist.slice(-2));

  // empty package
  await call("POST", "/students/" + ann + "/adjust", { remaining: 0 }, T);
  const L3 = await call("POST", "/lessons", { studentId: ann, start: new Date(Date.now() - 4 * 3600000).toISOString(), allowClash: true }, T);
  const empty = await call("POST", "/students/" + ann + "/lesson-done", { lessonId: L3.body.lesson.id }, T);
  check("done with no lessons left: 400 with message", empty.status === 400 && /No lessons left/.test(empty.body.error), empty);

  // day done in parallel
  await call("POST", "/students/" + ann + "/adjust", { remaining: 5 }, T);
  const today = new Date(); const day = today.toISOString().slice(0, 10);
  r0 = await remainingOf(ann);
  const days = await Promise.all([1, 2].map(() => call("POST", "/day/done", { date: day }, T)));
  const marked = days.reduce((a, d) => a + d.body.done, 0);
  check("2 parallel 'day done': each lesson charged once", (await remainingOf(ann)) === r0 - marked, { r0, marked, now: await remainingOf(ann), days: days.map((d) => d.body) });

  // groups
  const b = await call("POST", "/students", { name: "Ben", bought: 5, remaining: 5, perWeek: 0, threshold: 1, slots: [] }, T);
  const ben = b.body.student.id;
  const grp = await call("POST", "/groups", { name: "G1", members: [ben], slots: [{ day: 3, time: "03:17", duration: 60 }], allowClash: true }, T);
  check("group created", grp.status === 201 || grp.status === 200, grp.body);
  const gid = (grp.body.group || {}).id;
  if (gid) {
    const gstart = new Date(Date.now() - 5 * 3600000); gstart.setUTCSeconds(0, 0);
    await db.collection("lessons").add({ student: ben, user: "", source: "group", group: gid, groupName: "G1", start: require(require.resolve("firebase-admin/firestore", { paths: [path] })).Timestamp.fromDate(gstart), duration: 60, status: "scheduled", createdAt: new Date() });
    r0 = await remainingOf(ben);
    const gd = await Promise.all([1, 2, 3].map(() => call("POST", "/group-lessons/done", { groupId: gid, start: gstart.toISOString() }, T)));
    check("3 parallel group 'done': -1 only", (await remainingOf(ben)) === r0 - 1, { codes: gd.map((d) => [d.status, d.body]), r0, now: await remainingOf(ben) });
    r0 = await remainingOf(ben);
    const gu = await Promise.all([1, 2].map(() => call("POST", "/group-lessons/undo", { groupId: gid, start: gstart.toISOString() }, T)));
    check("2 parallel group undo: +1 only", (await remainingOf(ben)) === r0 + 1, gu.map((d) => [d.status, d.body]));
    r0 = await remainingOf(ben);
    const gp = await Promise.all([1, 2].map(() => call("POST", "/groups/" + gid + "/package", { size: 3 }, T)));
    check("2 parallel group packages of 3: +6", (await remainingOf(ben)) === r0 + 6, gp.map((d) => d.status));
  }

  // referral bonus once
  const code = (await call("GET", "/my/referral", null, A)).body.code;
  check("referral signup", (await call("POST", "/invite/" + code + "/register", { name: "Cat", email: "cat@x.test", password: "password1" })).status === 201);
  const cat = (await db.collection("students").where("inviteEmail", "==", "cat@x.test").get()).docs[0].id;
  check("referral student record has no note/phone", (await db.collection("students").doc(cat).get()).data().note === undefined);
  const annBefore = await remainingOf(ann);
  const rp = await Promise.all([1, 2, 3].map(() => call("POST", "/students/" + cat + "/package", { size: 10 }, T)));
  check("3 parallel qualifying packages: referral bonus paid once", rp.every((d) => d.status === 200) && (await remainingOf(ann)) === annBefore + 1 && (await remainingOf(cat)) === 31, { ann: await remainingOf(ann), annBefore, cat: await remainingOf(cat) });

  // ---- 3. invites, referral limits, clashes, reminders
  const authAdmin = require(require.resolve("firebase-admin/auth", { paths: [path] })).getAuth();
  check("new accounts are not marked as verified", (await authAdmin.getUserByEmail("ann@x.test")).emailVerified === false);

  const dan = (await call("POST", "/students", { name: "Dan", bought: 4, remaining: 4, perWeek: 0, threshold: 1, slots: [] }, T)).body.student.id;
  const danInvite = (await call("POST", "/students/" + dan + "/invite", {}, T)).body.token;
  const regs = await Promise.all(["dan1@x.test", "dan2@x.test"].map((email) =>
    call("POST", "/invite/" + danInvite + "/register", { email, password: "password1" })));
  const accounts = (await Promise.all(["dan1@x.test", "dan2@x.test"].map((e) => authAdmin.getUserByEmail(e).then(() => 1, () => 0)))).reduce((a, b) => a + b, 0);
  check("2 parallel sign-ups on one invite: one account", regs.filter((r) => r.status === 201).length === 1 && accounts === 1, { codes: regs.map((r) => r.status), accounts });

  const more = [];
  for (const e of ["r2@x.test", "r3@x.test", "r4@x.test"]) {
    more.push((await call("POST", "/invite/" + code + "/register", { name: e, email: e, password: "password1" })).status);
  }
  check("referral link: 3 sign-ups a day, the 4th refused", more[0] === 201 && more[1] === 201 && more[2] === 429, more);

  // A move request onto a time the tutor already teaches at.
  const at = new Date(Date.now() + 3 * 86400000); at.setUTCMinutes(7, 0, 0);
  const benLesson = (await call("POST", "/lessons", { studentId: ben, start: at.toISOString(), allowClash: true }, T)).body.lesson;
  const annLesson = (await call("POST", "/lessons", { studentId: ann, start: new Date(at.getTime() + 86400000).toISOString(), allowClash: true }, T)).body.lesson;
  const rq = await call("POST", "/lessons/" + annLesson.id + "/request", { type: "reschedule", start: at.toISOString() }, A);
  check("student can ask to move onto a busy time", rq.status === 200, rq.body);
  const tutorUid = (await authAdmin.getUserByEmail("t@x.test")).uid;
  const notes = (await db.collection("notifications").where("user", "==", tutorUid).get()).docs.map((d) => d.data());
  check("tutor is told about the clash", notes.some((n) => /asked to move/.test(n.title) && /clashes with/.test(n.body)), notes.filter((n) => /move/.test(n.title)).map((n) => n.body));
  const d1 = await call("POST", "/lessons/" + annLesson.id + "/decision", { approve: true }, T);
  check("approving a clashing move asks first", d1.status === 409 && d1.body.clash === true, d1.body);
  const d2 = await call("POST", "/lessons/" + annLesson.id + "/decision", { approve: true, allowClash: true }, T);
  check("...and goes ahead when confirmed", d2.status === 200 && d2.body.lesson.start === at.toISOString(), d2.body.lesson && d2.body.lesson.start);

  // Reminders still go out from the five-minute part of the scheduler.
  const soonLesson = (await call("POST", "/lessons", { studentId: ann, start: new Date(Date.now() + 20 * 60000).toISOString(), allowClash: true }, T)).body.lesson;
  await call("POST", "/scheduler/run", {}, T);
  const annUid = (await authAdmin.getUserByEmail("ann@x.test")).uid;
  const rem = (await db.collection("notifications").where("user", "==", annUid).get()).docs.map((d) => d.data()).filter((n) => n.dedupeKey === "rem:0.5:" + soonLesson.id);
  check("half-hour reminder sent", rem.length === 1, rem.length);

  // ---- 4. archiving takes upcoming lessons off the calendar, restoring puts them back
  const scheduledOf = async (id) => (await db.collection("lessons").where("student", "==", id).where("status", "==", "scheduled").get()).docs.map((d) => Object.assign({ id: d.id }, d.data()));
  const eve = (await call("POST", "/students", { name: "Eve", bought: 10, remaining: 10, perWeek: 1, threshold: 1, slots: [{ day: 2, time: "09:41", duration: 60 }], allowClash: true }, T)).body.student.id;
  const evePast = (await call("POST", "/lessons", { studentId: eve, start: new Date(Date.now() - 6 * 3600000).toISOString(), allowClash: true }, T)).body.lesson.id;
  const eveManual = (await call("POST", "/lessons", { studentId: eve, start: new Date(Date.now() + 5 * 86400000 + 2 * 3600000).toISOString(), allowClash: true }, T)).body.lesson.id;
  const eveInvite = (await call("POST", "/students/" + eve + "/invite", {}, T)).body.token;
  await call("POST", "/invite/" + eveInvite + "/register", { email: "eve@x.test", password: "password1" });
  const E = await signIn("eve@x.test", "password1");
  await call("POST", "/lessons/" + eveManual + "/request", { type: "cancel", note: "away" }, E);
  const before = await scheduledOf(eve);
  const futureBefore = before.filter((l) => l.start.toDate() > new Date()).length;
  const arch = await call("PATCH", "/students/" + eve, { archived: true }, T);
  const left = await scheduledOf(eve);
  check("archive cancels every future lesson", arch.status === 200 && arch.body.lessonsCancelled === futureBefore && left.length === 1 && left[0].id === evePast, { futureBefore, cancelled: arch.body.lessonsCancelled, left: left.map((l) => l.id) });
  const manualNow = (await db.collection("lessons").doc(eveManual).get()).data();
  check("...marks them and closes an open request", manualNow.status === "cancelled" && manualNow.cancelledByArchive === true && manualNow.requestStatus === "", manualNow);
  await call("POST", "/scheduler/run", {}, T);
  check("scheduler books nothing for an archived student", (await scheduledOf(eve)).length === 1);
  const restored = await call("PATCH", "/students/" + eve, { archived: false }, T);
  const back = await scheduledOf(eve);
  const times = back.map((l) => l.start.toDate().getTime());
  check("restore puts the lessons back", restored.status === 200 && restored.body.lessonsRestored === futureBefore && back.length === before.length, { restored: restored.body.lessonsRestored, before: before.length, after: back.length });
  check("...without booking any time twice", new Set(times).size === times.length);
  check("...and clears the mark", (await db.collection("lessons").where("student", "==", eve).where("cancelledByArchive", "==", true).get()).empty);

  // A student archived before this change still had lessons booked; the hourly job cancels them.
  const old = (await call("POST", "/students", { name: "Old archived", bought: 3, remaining: 3, perWeek: 0, threshold: 0, slots: [] }, T)).body.student.id;
  await call("POST", "/lessons", { studentId: old, start: new Date(Date.now() + 2 * 86400000).toISOString(), allowClash: true }, T);
  await db.collection("students").doc(old).update({ archived: true });
  await call("POST", "/scheduler/run", {}, T);
  check("lessons of an already archived student are cancelled by the scheduler", (await scheduledOf(old)).length === 0);

  // ---- 5. a cancelled or deleted weekly time is never booked again by the scheduler
  // Lessons made by older versions of the app have no "source"; cancelling one used to leave
  // its time free, and the scheduler booked a second lesson on that date (seen live, 26 Dec 2026).
  const wd1 = (new Date().getDay() + 2) % 7, wd2 = (new Date().getDay() + 4) % 7;
  const ari = (await call("POST", "/students", { name: "Ari", bought: 12, remaining: 12, perWeek: 2, threshold: 1, allowClash: true,
    slots: [{ day: wd1, time: "08:17", duration: 60 }, { day: wd2, time: "08:17", duration: 60 }] }, T)).body.student.id;
  const ariLessons = (await scheduledOf(ari)).sort((a, b) => a.start.toMillis() - b.start.toMillis());
  const ariAt = async (ms) => (await scheduledOf(ari)).filter((l) => l.start.toMillis() === ms);
  check("weekly lessons booked for the test", ariLessons.length >= 4, ariLessons.length);
  const [lc, ld, lw, lr] = ariLessons;
  const { FieldValue: FV } = require(require.resolve("firebase-admin/firestore", { paths: [path] }));
  await db.collection("lessons").doc(lc.id).update({ source: FV.delete() });
  await db.collection("lessons").doc(ld.id).update({ source: FV.delete() });
  await call("PATCH", "/lessons/" + lc.id, { status: "cancelled" }, T);
  await call("DELETE", "/lessons/" + ld.id, null, T);
  await call("PATCH", "/lessons/" + lw.id, { status: "cancelled" }, T);
  await call("POST", "/scheduler/run", {}, T);
  check("cancelled lesson without a source: its time is not booked again", (await ariAt(lc.start.toMillis())).length === 0);
  check("deleted lesson without a source: its time is not booked again", (await ariAt(ld.start.toMillis())).length === 0);
  check("cancelled weekly lesson: its time is not booked again", (await ariAt(lw.start.toMillis())).length === 0);
  // Changing only the length of the weekly lessons clears the remembered times; the cancelled
  // lessons still keep their dates free.
  await call("PATCH", "/students/" + ari, { allowClash: true, slots: [{ day: wd1, time: "08:17", duration: 45 }, { day: wd2, time: "08:17", duration: 45 }] }, T);
  await call("POST", "/scheduler/run", {}, T);
  check("after a change of weekly times, cancelled dates stay free",
    (await ariAt(lc.start.toMillis())).length === 0 && (await ariAt(lw.start.toMillis())).length === 0,
    (await scheduledOf(ari)).map((l) => l.start.toDate().toISOString()));
  const ariTimes = (await scheduledOf(ari)).map((l) => l.start.toMillis());
  check("...and no time is booked twice", new Set(ariTimes).size === ariTimes.length);
  // Restore still brings a cancelled lesson back, once.
  await call("PATCH", "/lessons/" + lc.id, { status: "scheduled" }, T);
  await call("POST", "/scheduler/run", {}, T);
  check("restoring a cancelled lesson puts exactly one lesson back", (await ariAt(lc.start.toMillis())).length === 1);
  check("...and a lesson that was never cancelled is untouched", (await ariAt(lr.start.toMillis())).length === 1);

  // delete removes private
  await call("DELETE", "/students/" + legacy.id, null, T);
  check("delete removes private doc", !(await db.collection("studentPrivate").doc(legacy.id).get()).exists);

  server.close();
  console.log(failures ? failures + " FAILED" : "ALL PASSED");
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(2); });
