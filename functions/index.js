const { setGlobalOptions } = require("firebase-functions/v2");
const { onRequest } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, Timestamp, FieldValue } = require("firebase-admin/firestore");
const { getAuth } = require("firebase-admin/auth");
const express = require("express");
const webpush = require("web-push");
const { accessFields, orgField, newStudentFields, computeTeacherIds, activeCover, liveCover, sameList } = require("./lib/access");

// The functions run in the same region as the Firestore database (me-central1, Doha).
// Every request makes several database calls one after another, and each call that
// crosses continents adds a round trip. firebase.json's Hosting rewrite names the
// same region.
const FUNCTIONS_REGION = "me-central1";
setGlobalOptions({ region: FUNCTIONS_REGION });

const adminApp = initializeApp();
// This project's Firestore database has the ID "default" (not "(default)").
// Locally the emulator uses the plain default database.
const DATABASE_ID = process.env.FIRESTORE_EMULATOR_HOST ? "" : "default";
const db = DATABASE_ID ? getFirestore(adminApp, DATABASE_ID) : getFirestore(adminApp);
const auth = getAuth();
const TS = Timestamp;

const SCHEDULE_HORIZON_DAYS = 21;
// When the student is told about a lesson. The first one goes out as soon as the
// lesson comes into the next day. The second one half an hour before it starts, so
// the background job only has to look at the last half hour of every lesson.
const REMINDERS = [
  { hours: 24, after: 0.5, title: "Lesson coming up" },
  { hours: 0.5, after: 0, title: "Lesson in about half an hour" }
];
const DEFAULT_TIMEZONE = "UTC";
const DEFAULT_CURRENCY = "AED";

/* ---------- helpers ---------- */

function toDate(value) {
  if (!value) return null;
  if (value instanceof Date) return isNaN(value.getTime()) ? null : value;
  if (typeof value.toDate === "function") return value.toDate();
  const d = new Date(String(value).replace(" ", "T"));
  return isNaN(d.getTime()) ? null : d;
}

function iso(value) {
  const d = toDate(value);
  return d ? d.toISOString() : null;
}

function serialize(snap) {
  const o = Object.assign({ id: snap.id }, snap.data());
  ["start", "requestStart", "createdAt", "updatedAt"].forEach((k) => {
    if (o[k] !== undefined) o[k] = iso(o[k]);
  });
  if (o.absentNotice) o.absentNotice = { note: o.absentNotice.note || "", at: iso(o.absentNotice.at) };
  o.created = o.createdAt || null;
  return o;
}

function num(value, min, max) {
  const n = Number(value);
  if (!isFinite(n) || n < min || (max !== undefined && n > max)) return null;
  return n;
}

function int(value, min, max) {
  const n = num(value, min, max);
  return n === null ? null : Math.floor(n);
}

function cleanText(value, max) {
  return String(value == null ? "" : value).trim().slice(0, max || 300);
}

function isValidSlot(slot) {
  if (!slot || typeof slot !== "object") return false;
  const day = Number(slot.day);
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(slot.time || ""));
  const duration = Number(slot.duration || 60);
  return Number.isInteger(day) && day >= 0 && day <= 6 && !!m && duration >= 10 && duration <= 240;
}

function randomToken() {
  return require("node:crypto").randomBytes(18).toString("hex");
}

function lessonsLeft(n) {
  return n + (n === 1 ? " lesson" : " lessons");
}

function zonedParts(date, timeZone) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false
  });
  const parts = {};
  fmt.formatToParts(date).forEach((p) => { parts[p.type] = p.value; });
  return parts;
}

// A Date for a wall-clock time in the given timezone.
function zonedDate(y, m, d, hh, mm, timeZone) {
  const guess = new Date(Date.UTC(y, m - 1, d, hh, mm, 0));
  const p = zonedParts(guess, timeZone);
  const hour = Number(p.hour) === 24 ? 0 : Number(p.hour);
  const asUTC = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), hour, Number(p.minute), 0);
  return new Date(guess.getTime() - (asUTC - guess.getTime()));
}

async function appTimezone() {
  const snap = await db.collection("config").doc("app").get();
  const tz = snap.exists ? snap.data().timezone : null;
  if (!tz) return DEFAULT_TIMEZONE;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch (e) {
    return DEFAULT_TIMEZONE;
  }
}

// Late-cancellation cut-off in hours: a student cancelling later than this before an
// individual lesson uses the lesson up. 0 turns the rule off.
const DEFAULT_LATE_CANCEL_HOURS = 12;
function lateCancelHours(data) {
  const h = data && data.lateCancelHours;
  return typeof h === "number" && h >= 0 && h <= 168 ? h : DEFAULT_LATE_CANCEL_HOURS;
}

async function appSettings() {
  const snap = await db.collection("config").doc("app").get();
  const data = snap.exists ? snap.data() : {};
  return { timezone: await appTimezone(), currency: cleanText(data.currency, 8) || DEFAULT_CURRENCY, lateCancelHours: lateCancelHours(data) };
}

// null = no price given, ok:false = not a usable number.
function parseMoney(value) {
  if (value === undefined || value === null || String(value).trim() === "") return { ok: true, value: null };
  const n = Number(value);
  if (!isFinite(n) || n < 0 || n > 1000000) return { ok: false, value: null };
  return { ok: true, value: Math.round(n * 100) / 100 };
}

function dayText(day) {
  return new Date(Date.UTC(day.y, day.m - 1, day.d)).toLocaleDateString("en-US", {
    timeZone: "UTC", weekday: "long", day: "numeric", month: "long"
  });
}

function dayKey(day) {
  return day.y + "-" + String(day.m).padStart(2, "0") + "-" + String(day.d).padStart(2, "0");
}

function parseDay(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ""));
  if (!m) return null;
  return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
}

function whenText(date, timeZone) {
  const d = toDate(date);
  if (!d) return "";
  const text = d.toLocaleString("en-US", {
    timeZone: timeZone, weekday: "short", day: "numeric", month: "short",
    hour: "numeric", minute: "2-digit"
  });
  return text.replace(",", "");
}

/* ---------- push ---------- */

let vapidCache = null;

async function ensureVapid() {
  if (vapidCache) return vapidCache;
  const ref = db.collection("config").doc("vapid");
  let keys = null;
  // The pair is made inside a transaction, so two devices turning on notifications at
  // the same moment can never end up with two different pairs. A swapped pair means
  // every push is refused and the reminders stop arriving without any visible error.
  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (snap.exists) {
        keys = snap.data();
        return;
      }
      const fresh = webpush.generateVAPIDKeys();
      keys = {
        publicKey: fresh.publicKey,
        privateKey: fresh.privateKey,
        subject: process.env.VAPID_SUBJECT || "mailto:admin@lesson-app.local",
        createdAt: TS.now()
      };
      tx.create(ref, keys);
    });
  } catch (e) {
    // The transaction could not be done. Whatever is stored is used instead.
    const snap = await ref.get();
    if (!snap.exists) throw e;
    keys = snap.data();
  }
  vapidCache = keys;
  webpush.setVapidDetails(keys.subject, keys.publicKey, keys.privateKey);
  return vapidCache;
}

async function pushToUser(userId, payload) {
  const devices = await db.collection("pushSubscriptions").doc(userId).collection("devices").get();
  if (devices.empty) return 0;
  await ensureVapid();
  let sent = 0;
  for (const device of devices.docs) {
    const data = device.data();
    try {
      await webpush.sendNotification({ endpoint: data.endpoint, keys: data.keys }, JSON.stringify(payload), { TTL: 86400 });
      sent += 1;
    } catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) {
        await device.ref.delete();
      } else {
        console.error("push send failed:", e.statusCode || "-", e.message);
      }
    }
  }
  return sent;
}

async function notifyUser(userId, opts) {
  if (!userId) return null;
  const dedupeKey = opts.dedupeKey || "manual:" + randomToken();
  const existing = await db.collection("notifications")
    .where("user", "==", userId).where("dedupeKey", "==", dedupeKey).limit(1).get();
  if (!existing.empty) return null;

  const ref = await db.collection("notifications").add({
    user: userId,
    type: opts.type || "schedule",
    title: opts.title,
    body: opts.body || "",
    read: false,
    dedupeKey: dedupeKey,
    link: opts.link || "/",
    meta: opts.meta || null,
    createdAt: TS.now()
  });
  const sent = await pushToUser(userId, { id: ref.id, title: opts.title, body: opts.body || "", url: opts.link || "/", tag: ref.id });
  return { id: ref.id, sent: sent };
}

// The owners of the school ("tutor" accounts). Until the backfill gives accounts an org,
// every tutor counts; after it, only those of the same org.
async function ownerIds(orgId) {
  const snap = await db.collection("users").where("role", "==", "tutor").get();
  return snap.docs
    .filter((d) => !orgId || !d.data().orgId || d.data().orgId === orgId)
    .map((d) => d.id);
}

async function notifyAll(ids, opts) {
  let count = 0;
  for (const id of Array.from(new Set(ids))) {
    const r = await notifyUser(id, opts);
    if (r) count += 1;
  }
  return count;
}

// Owners only: money, referrals, the school as a whole.
async function notifyOwners(opts, orgId) {
  return notifyAll(await ownerIds(orgId), opts);
}

// About one student: the owners and the student's teachers (own, cover, group).
// docs/multi-teacher/PLAN.md, section 9.
async function notifyStaff(student, opts) {
  const ids = await ownerIds(student && student.orgId);
  const teachers = student && Array.isArray(student.teacherIds) ? student.teacherIds : [];
  return notifyAll(ids.concat(teachers), opts);
}

/* ---------- data helpers ---------- */

async function getStudent(id) {
  const snap = await db.collection("students").doc(id).get();
  return snap.exists ? Object.assign({ id: snap.id }, snap.data()) : null;
}

/* ---------- private student fields ---------- */
// The tutor's notes about a student and the student's phone number are kept in
// studentPrivate/{studentId}, which only tutors can read. The student record itself
// can be read by the student it belongs to, so nothing private may be stored there.
const PRIVATE_FIELDS = ["note", "phone"];

function privateRef(studentId) {
  return db.collection("studentPrivate").doc(studentId);
}

// Splits a student's fields into the ones on the student record and the private ones.
function splitPrivate(value) {
  const pub = Object.assign({}, value);
  const priv = {};
  PRIVATE_FIELDS.forEach((k) => {
    if (k in pub) {
      priv[k] = pub[k];
      delete pub[k];
    }
  });
  return { pub: pub, priv: priv };
}

// The student with their private fields added. A record not yet moved by
// movePrivateFields still has them on the student record, so those are used then.
async function withPrivate(student) {
  if (!student) return student;
  const snap = await privateRef(student.id).get();
  const priv = snap.exists ? snap.data() : {};
  const out = Object.assign({}, student);
  PRIVATE_FIELDS.forEach((k) => {
    out[k] = priv[k] !== undefined ? priv[k] : (student[k] || "");
  });
  return out;
}

// What the tutor's screen gets back after a change: the stored student with the
// private fields. A teacher gets them blank, as the database rules give them nothing
// from studentPrivate (the owner's notes and the phone number).
async function studentResponse(studentId, viewer) {
  const snap = await db.collection("students").doc(studentId).get();
  if (!snap.exists) return null;
  if (viewer && !isOwner(viewer)) {
    const o = serialize(snap);
    PRIVATE_FIELDS.forEach((k) => { o[k] = ""; });
    return o;
  }
  return withPrivate(serialize(snap));
}

// Moves private fields that are still on student records (written before this
// change) to studentPrivate. Runs with the scheduler; does nothing once all are moved.
async function movePrivateFields(students) {
  const ops = [];
  for (const s of students) {
    if (!PRIVATE_FIELDS.some((k) => s[k] !== undefined)) continue;
    const priv = {};
    const clear = { updatedAt: TS.now() };
    PRIVATE_FIELDS.forEach((k) => {
      if (s[k] !== undefined) priv[k] = s[k];
      clear[k] = FieldValue.delete();
      delete s[k];
    });
    // Copy and removal go in the same batch, so a record is never left without its notes.
    ops.push((batch) => {
      batch.set(privateRef(s.id), priv, { merge: true });
      batch.update(db.collection("students").doc(s.id), clear);
    });
  }
  // Each op writes twice, so 200 ops stay well under the 500-write batch limit.
  for (let i = 0; i < ops.length; i += 200) {
    const batch = db.batch();
    ops.slice(i, i + 200).forEach((op) => op(batch));
    await batch.commit();
  }
  return ops.length;
}

async function getLesson(id) {
  const snap = await db.collection("lessons").doc(id).get();
  return snap.exists ? Object.assign({ id: snap.id }, snap.data()) : null;
}

function historyData(studentId, student, type, delta, after, note) {
  return Object.assign({
    student: studentId,
    user: (student && student.user) || "",
    type: type,
    delta: delta,
    after: after,
    note: note || "",
    createdAt: TS.now()
  }, accessFields(student || {}));
}

async function addHistory(student, type, delta, after, note) {
  await db.collection("history").add(historyData(student.id, student, type, delta, after, note));
}

// A request that cannot go ahead because of what is stored right now, for example a
// lesson that another tap has already marked done. The API answers with its status
// and message instead of a server error.
class Refused extends Error {
  constructor(message, status, code) {
    super(message);
    this.status = status || 409;
    this.code = code || "";
  }
}

/* ---------- lesson counts ---------- */
// Every change to a student's "remaining" count reads the current value and writes
// the new one inside one transaction, together with its history line. Two changes at
// the same moment (a double tap, two tutors, a package added while a day is marked
// done) are then applied one after the other instead of one overwriting the other.

// Adds (or with a negative delta takes away) lessons. `delta` may also be a function
// that gets the stored count and returns the new one (for "set the count to N").
// `extra` may return more fields to write on the student, given the stored student
// and the new count. Returns the student as written, or null when nothing changed.
async function changeCount(studentId, delta, type, note, extra) {
  const ref = db.collection("students").doc(studentId);
  const historyRef = db.collection("history").doc();
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new Refused("Student not found.", 404);
    const s = snap.data();
    const before = Number(s.remaining || 0);
    const remaining = Math.max(0, typeof delta === "function" ? delta(before) : before + delta);
    if (remaining === before && !extra) return null;
    const fields = Object.assign({ remaining: remaining, updatedAt: TS.now() }, extra ? extra(s, remaining) : {});
    tx.update(ref, fields);
    tx.set(historyRef, historyData(studentId, s, type, remaining - before, remaining, note));
    return Object.assign({ id: studentId }, s, fields);
  });
}

/* ---------- skipped weekly times ---------- */
// The scheduler fills in every weekly time that is still free. A weekly lesson that was
// cancelled, moved or deleted must not come back, so the time it used to occupy is remembered here.
// A lesson whose time came from a weekly or group schedule: when it is cancelled, moved or
// deleted, the scheduler must not fill that time again. Lessons made by older versions of the
// app have no source at all; they were booked from the weekly times, so they count as weekly.
// Only a lesson added on a specific date ("manual") gives up nothing.
function fromRecurringTime(lesson) {
  return !!lesson && lesson.source !== "manual";
}

async function addSkip(studentId, start, reason, groupId) {
  const when = toDate(start);
  if (!studentId || !when) return;
  const data = {
    student: studentId,
    start: TS.fromDate(when),
    reason: cleanText(reason, 120),
    createdAt: TS.now()
  };
  // A group's remembered times carry the group, so changing a student's own weekly
  // times never wipes them.
  if (groupId) data.group = groupId;
  await db.collection("skips").doc(studentId + "_" + when.getTime()).set(data);
}

async function removeSkip(studentId, start) {
  const when = toDate(start);
  if (!studentId || !when) return;
  await db.collection("skips").doc(studentId + "_" + when.getTime()).delete();
}

async function skipTimes(studentId) {
  const snap = await db.collection("skips").where("student", "==", studentId).get();
  return snap.docs.map((d) => {
    const t = d.data().start;
    return t && typeof t.toDate === "function" ? t.toDate().getTime() : 0;
  });
}

async function clearSkips(studentId) {
  const snap = await db.collection("skips").where("student", "==", studentId).get();
  if (snap.empty) return 0;
  const batch = db.batch();
  let count = 0;
  snap.docs.forEach((d) => {
    if (d.data().group) return; // a group's times are cleared with the group
    batch.delete(d.ref);
    count += 1;
  });
  if (count) await batch.commit();
  return count;
}

/* ---------- payments ---------- */
async function addPayment(student, size, amount, paid, note) {
  await db.collection("payments").add(Object.assign({
    student: student.id,
    user: student.user || "",
    size: size,
    amount: amount === null ? 0 : amount,
    paid: !!paid,
    paidAt: paid ? TS.now() : null,
    note: cleanText(note, 200),
    createdAt: TS.now()
  }, orgField(student)));
}

// The student record carries a summary of whether anything is still unpaid,
// so the student's own screen can show it without reading the payment records.
async function refreshUnpaid(studentId) {
  if (!studentId) return;
  const snap = await db.collection("payments").where("student", "==", studentId).get();
  const unpaid = snap.docs.some((d) => d.data().paid === false);
  await db.collection("students").doc(studentId).update({ unpaid: unpaid, updatedAt: TS.now() });
}

function serializePayment(snap) {
  const o = Object.assign({ id: snap.id }, snap.data());
  ["paidAt", "createdAt"].forEach((k) => {
    if (o[k] !== undefined) o[k] = iso(o[k]);
  });
  o.created = o.createdAt || null;
  return o;
}

// Fills in recurring lessons for the coming weeks, never more than the lessons the student has left.
async function generateForStudent(student, timeZone) {
  if (!student || student.paused || student.archived) return 0;
  const slots = Array.isArray(student.slots) ? student.slots : [];
  if (!slots.length) return 0;

  const scheduled = await db.collection("lessons")
    .where("student", "==", student.id).where("status", "==", "scheduled").get();
  let allowed = Number(student.remaining || 0) - scheduled.size;
  if (allowed <= 0) return 0;

  const have = new Set(scheduled.docs.map((d) => {
    const t = d.data().start;
    return t && typeof t.toDate === "function" ? t.toDate().getTime() : 0;
  }));
  (await skipTimes(student.id)).forEach((t) => have.add(t));
  // A time that already has a cancelled lesson was given up on purpose. It is never booked
  // again automatically, even when no skip was recorded for it (older lessons, or skips
  // cleared by a change of weekly times). Putting the lesson back is done with Restore.
  const cancelled = await db.collection("lessons")
    .where("student", "==", student.id).where("status", "==", "cancelled")
    .where("start", ">=", TS.now()).get();
  cancelled.docs.forEach((d) => {
    const t = d.data().start;
    if (t && typeof t.toDate === "function") have.add(t.toDate().getTime());
  });

  const now = new Date();
  const candidates = [];
  for (let i = 0; i <= SCHEDULE_HORIZON_DAYS; i++) {
    const day = new Date(now.getTime() + i * 86400000);
    const p = zonedParts(day, timeZone);
    const weekday = new Date(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day))).getUTCDay();
    for (const slot of slots) {
      if (Number(slot.day) !== weekday) continue;
      const parts = String(slot.time).split(":");
      const dt = zonedDate(Number(p.year), Number(p.month), Number(p.day), Number(parts[0]), Number(parts[1]), timeZone);
      if (dt <= now) continue;
      candidates.push({ dt: dt, duration: Number(slot.duration) || 60 });
    }
  }
  candidates.sort((a, b) => a.dt - b.dt);

  const batch = db.batch();
  let made = 0;
  for (const c of candidates) {
    if (made >= allowed) break;
    if (have.has(c.dt.getTime())) continue;
    have.add(c.dt.getTime()); // the same day and time is never created twice
    batch.set(db.collection("lessons").doc(), Object.assign({
      student: student.id,
      user: student.user || "",
      source: "weekly",
      start: TS.fromDate(c.dt),
      duration: c.duration,
      status: "scheduled",
      note: "",
      requestType: "",
      requestStart: null,
      requestNote: "",
      requestStatus: "",
      createdAt: TS.now(),
      updatedAt: TS.now()
    }, accessFields(student)));
    made += 1;
  }
  if (made) await batch.commit();
  return made;
}

async function dropFutureLessons(studentId) {
  const snap = await db.collection("lessons")
    .where("student", "==", studentId)
    .where("status", "==", "scheduled")
    .where("start", ">=", TS.now())
    .orderBy("start")
    .get();
  const batch = db.batch();
  let count = 0;
  snap.docs.forEach((d) => {
    const data = d.data();
    if (data.requestStatus === "pending") return;
    if (data.source === "manual") return; // lessons added on a specific date are never removed by a change of weekly times
    if (data.source === "group") return; // group lessons belong to the group, not to the student's own weekly times
    batch.delete(d.ref);
    count += 1;
  });
  if (count) await batch.commit();
  return count;
}

/* ---------- archiving ---------- */
// An archived student has stopped, so their upcoming lessons come off the calendar.
// They are cancelled, not deleted, and marked, so restoring the student brings back
// the ones that are still in the future. Lessons that already happened are left for
// the tutor to mark. An open request on a cancelled lesson is closed with it.
async function cancelForArchive(studentId) {
  const snap = await db.collection("lessons")
    .where("student", "==", studentId).where("status", "==", "scheduled").get();
  const now = Date.now();
  const ops = [];
  snap.docs.forEach((d) => {
    const data = d.data();
    const when = toDate(data.start);
    if (!when || when.getTime() <= now) return;
    const change = { status: "cancelled", cancelledByArchive: true, updatedAt: TS.now() };
    if (data.requestStatus === "pending") {
      Object.assign(change, { requestType: "", requestStart: null, requestNote: "", requestStatus: "" });
    }
    ops.push((batch) => batch.update(d.ref, change));
  });
  await commitChunks(ops);
  return ops.length;
}

// Puts back the lessons that archiving cancelled, if they are still in the future.
async function restoreAfterArchive(studentId) {
  const snap = await db.collection("lessons")
    .where("student", "==", studentId).where("cancelledByArchive", "==", true).get();
  const now = Date.now();
  const ops = [];
  let restored = 0;
  snap.docs.forEach((d) => {
    const data = d.data();
    const when = toDate(data.start);
    const future = !!when && when.getTime() > now && data.status === "cancelled";
    const change = { cancelledByArchive: FieldValue.delete(), updatedAt: TS.now() };
    if (future) {
      change.status = "scheduled";
      restored += 1;
    }
    ops.push((batch) => batch.update(d.ref, change));
  });
  await commitChunks(ops);
  return restored;
}

/* ---------- groups ---------- */

function cleanUrl(value) {
  const text = cleanText(value, 500);
  if (!text) return "";
  if (!/^https?:\/\/[^\s]+$/i.test(text)) return false;
  return text;
}

async function getGroup(id) {
  if (!id) return null;
  const snap = await db.collection("groups").doc(id).get();
  return snap.exists ? Object.assign({ id: snap.id }, snap.data()) : null;
}

function serializeGroup(snap) {
  const o = Object.assign({ id: snap.id }, snap.data());
  ["createdAt", "updatedAt"].forEach((k) => {
    if (o[k] !== undefined) o[k] = iso(o[k]);
  });
  if (Array.isArray(o.cover)) {
    o.cover = o.cover.filter((c) => c && c.uid).map(coverOut);
  }
  return o;
}

function serializePost(snap) {
  const o = Object.assign({ id: snap.id }, snap.data());
  if (o.createdAt !== undefined) o.createdAt = iso(o.createdAt);
  return o;
}

async function studentsMap() {
  const snap = await db.collection("students").get();
  const map = {};
  snap.docs.forEach((d) => {
    map[d.id] = Object.assign({ id: d.id }, d.data());
  });
  return map;
}

// Firestore takes 500 writes per batch, and one group action can touch many lessons.
async function commitChunks(ops) {
  for (let i = 0; i < ops.length; i += 400) {
    const batch = db.batch();
    ops.slice(i, i + 400).forEach((op) => op(batch));
    await batch.commit();
  }
}

// The names shown on a group lesson, so a student sees their classmates without a new query.
function memberSnapshot(group, map) {
  return (Array.isArray(group.members) ? group.members : [])
    .map((id) => (map[id] ? { id: id, name: map[id].name } : null))
    .filter(Boolean);
}

async function deleteGroupSkips(groupId, onlyStudentId) {
  const snap = await db.collection("skips").where("group", "==", groupId).get();
  const ops = [];
  snap.docs.forEach((d) => {
    if (onlyStudentId && d.data().student !== onlyStudentId) return;
    ops.push((batch) => batch.delete(d.ref));
  });
  await commitChunks(ops);
  return ops.length;
}

// Future scheduled lessons of a group, optionally only one member's.
async function dropFutureGroupLessons(groupId, onlyStudentId) {
  const snap = await db.collection("lessons").where("group", "==", groupId).get();
  const now = Date.now();
  const ops = [];
  snap.docs.forEach((d) => {
    const data = d.data();
    if (data.status !== "scheduled") return;
    if (onlyStudentId && data.student !== onlyStudentId) return;
    const when = toDate(data.start);
    if (!when || when.getTime() <= now) return;
    ops.push((batch) => batch.delete(d.ref));
  });
  await commitChunks(ops);
  return ops.length;
}

// The group name and the classmates' names on upcoming lessons follow the group.
async function refreshGroupSnapshots(group, map) {
  const snap = await db.collection("lessons").where("group", "==", group.id).get();
  const students = map || await studentsMap();
  const snapshot = memberSnapshot(group, students);
  const now = Date.now();
  const ops = [];
  snap.docs.forEach((d) => {
    const when = toDate(d.data().start);
    if (!when || when.getTime() <= now) return;
    ops.push((batch) => batch.update(d.ref, { groupName: group.name, groupMembers: snapshot, updatedAt: TS.now() }));
  });
  await commitChunks(ops);
  return ops.length;
}

// Every lesson record of a group at one date and time.
async function groupLessonsAt(groupId, start) {
  const when = toDate(start);
  if (!groupId || !when) return [];
  const snap = await db.collection("lessons").where("group", "==", groupId).get();
  return snap.docs
    .map((d) => Object.assign({ id: d.id }, d.data()))
    .filter((l) => {
      const t = toDate(l.start);
      return t && t.getTime() === when.getTime();
    });
}

async function groupPosts(groupId) {
  const snap = await db.collection("groupPosts").where("group", "==", groupId).get();
  const list = snap.docs.map(serializePost);
  list.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  return list;
}

function readGroupBody(body) {
  const name = cleanText(body.name, 120);
  if (!name) return { error: "Give the group a name." };
  const raw = Array.isArray(body.slots) ? body.slots.filter(isValidSlot).slice(0, 14) : [];
  const slots = raw.map((s) => ({ day: Number(s.day), time: String(s.time), duration: Number(s.duration) || 60 }));
  if (!slots.length) return { error: "Add the group's weekly day and time." };
  const seen = {};
  for (const s of slots) {
    const key = s.day + "|" + s.time;
    if (seen[key]) return { error: "You have " + s.time + " twice on the same day. Remove one row." };
    seen[key] = true;
  }
  let maxSize = 0;
  const rawMax = body.maxSize;
  if (rawMax !== undefined && rawMax !== null && String(rawMax).trim() !== "" && Number(rawMax) !== 0) {
    maxSize = int(rawMax, 1, 100);
    if (maxSize === null) return { error: "Maximum students must be a whole number of 1 or more, or left empty." };
  }
  const callUrl = cleanUrl(body.callUrl);
  if (callUrl === false) return { error: "The video call link must start with http:// or https://." };
  return {
    value: {
      name: name,
      note: cleanText(body.note, 300),
      slots: slots,
      maxSize: maxSize,
      paused: !!body.paused,
      archived: !!body.archived,
      callUrl: callUrl
    }
  };
}

async function validMemberIds(list) {
  const ids = Array.isArray(list) ? list.map((v) => cleanText(v, 60)).filter(Boolean) : [];
  const out = [];
  for (const id of Array.from(new Set(ids))) {
    const student = await getStudent(id);
    if (student) out.push(id);
  }
  return out;
}

// Fills in the group's weekly times for every member who still has lessons left.
// A member with nothing left simply gets no record, so the lesson goes ahead for the rest.
async function generateForGroup(group, map, timeZone, onlyStudentId) {
  if (!group || group.paused || group.archived) return 0;
  const slots = Array.isArray(group.slots) ? group.slots : [];
  const members = Array.isArray(group.members) ? group.members : [];
  if (!slots.length || !members.length) return 0;

  const now = new Date();
  const candidates = [];
  for (let i = 0; i <= SCHEDULE_HORIZON_DAYS; i++) {
    const day = new Date(now.getTime() + i * 86400000);
    const p = zonedParts(day, timeZone);
    const weekday = new Date(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day))).getUTCDay();
    for (const slot of slots) {
      if (Number(slot.day) !== weekday) continue;
      const parts = String(slot.time).split(":");
      const dt = zonedDate(Number(p.year), Number(p.month), Number(p.day), Number(parts[0]), Number(parts[1]), timeZone);
      if (dt <= now) continue;
      candidates.push({ dt: dt, duration: Number(slot.duration) || 60 });
    }
  }
  candidates.sort((a, b) => a.dt - b.dt);
  if (!candidates.length) return 0;

  const snapshot = memberSnapshot(group, map);
  const ops = [];
  for (const id of members) {
    if (onlyStudentId && id !== onlyStudentId) continue;
    const student = map[id];
    if (!student || student.paused || student.archived) continue;
    const scheduled = await db.collection("lessons")
      .where("student", "==", id).where("status", "==", "scheduled").get();
    const allowed = Number(student.remaining || 0) - scheduled.size;
    if (allowed <= 0) continue;
    const have = new Set(scheduled.docs.map((d) => {
      const t = toDate(d.data().start);
      return t ? t.getTime() : 0;
    }));
    (await skipTimes(id)).forEach((t) => have.add(t));
    let made = 0;
    for (const c of candidates) {
      if (made >= allowed) break;
      const ms = c.dt.getTime();
      if (have.has(ms)) continue;
      have.add(ms);
      const data = {
        student: id,
        user: student.user || "",
        source: "group",
        group: group.id,
        groupName: group.name,
        groupMembers: snapshot,
        start: TS.fromDate(c.dt),
        duration: c.duration,
        status: "scheduled",
        note: "",
        requestType: "",
        requestStart: null,
        requestNote: "",
        requestStatus: "",
        createdAt: TS.now(),
        updatedAt: TS.now()
      };
      Object.assign(data, accessFields(student));
      ops.push((batch) => batch.set(db.collection("lessons").doc(), data));
      made += 1;
    }
  }
  await commitChunks(ops);
  return ops.length;
}

// After a student's own count changes, their groups may have room for more lessons.
async function generateForStudentGroups(student, timeZone) {
  if (!student) return 0;
  const snap = await db.collection("groups").where("members", "array-contains", student.id).get();
  const map = {};
  map[student.id] = student;
  let made = 0;
  for (const doc of snap.docs) {
    made += await generateForGroup(Object.assign({ id: doc.id }, doc.data()), map, timeZone, student.id);
  }
  return made;
}

/* ---------- scheduler ---------- */

// `docs` are the scheduled lessons of the next 25 hours, already read by runReminders.
async function sendReminders(timeZone, map, docs) {
  const now = new Date();
  for (const doc of docs) {
    const lesson = doc.data();
    const start = toDate(lesson.start);
    if (!start) continue;
    // The student is taken from the list that was already read, so no extra read is needed.
    const student = map[lesson.student] || null;
    // A paused or archived student is on hold, so they are not reminded about what is booked.
    if (student && (student.paused || student.archived)) continue;
    let target = lesson.user;
    const studentName = student ? student.name : "";
    if (!target && student) target = student.user;
    if (!target) continue;
    const label = lesson.groupName || studentName;
    const hours = (start.getTime() - now.getTime()) / 3600000;
    for (const r of REMINDERS) {
      if (hours <= r.hours && hours > r.after) {
        await notifyUser(target, {
          type: "reminder",
          title: r.title,
          body: (label ? label + " — " : "") + whenText(start, timeZone),
          dedupeKey: "rem:" + r.hours + ":" + doc.id
        });
      }
    }
  }
}

async function packageAlerts(students) {
  for (const s of students) {
    if (s.paused || s.archived || !s.user) continue;
    const remaining = Number(s.remaining || 0);
    const threshold = Number(s.threshold || 0);
    if (remaining > threshold) continue;
    const key = s.id + ":" + remaining;
    await notifyUser(s.user, {
      type: "package",
      title: remaining <= 0 ? "Your lesson package has ended" : "Your lesson package is ending",
      body: remaining <= 0 ? "Talk to your tutor about a new package." : lessonsLeft(remaining) + " left in your package.",
      dedupeKey: "pkg:" + key
    });
    await notifyStaff(s, {
      type: "package",
      title: s.name + " needs a new package",
      body: remaining <= 0 ? "No lessons left." : lessonsLeft(remaining) + " left.",
      dedupeKey: "pkg-tutor:" + key
    });
  }
}

// A summary about two hours before the first lesson of the next 12 hours.
async function tutorSummary(timeZone, map) {
  const now = new Date();
  const horizon = new Date(now.getTime() + 12 * 3600000);
  const snap = await db.collection("lessons")
    .where("status", "==", "scheduled")
    .where("start", ">=", TS.fromDate(now))
    .where("start", "<=", TS.fromDate(horizon))
    .orderBy("start")
    .limit(100)
    .get();
  if (snap.empty) return;
  const lessons = snap.docs.map((d) => ({ id: d.id, data: d.data() }));
  const first = toDate(lessons[0].data.start);
  if (!first || first.getTime() - now.getTime() > 2 * 3600000) return;

  // A group lesson counts once, however many members it has.
  const entries = [];
  const byKey = {};
  for (const l of lessons) {
    const start = toDate(l.data.start);
    if (!start || start.getTime() - now.getTime() > 12 * 3600000) continue;
    const key = l.data.group ? "g:" + l.data.group + ":" + start.getTime() : "s:" + l.id;
    if (byKey[key]) {
      byKey[key].count += 1;
      continue;
    }
    byKey[key] = { id: l.id, start: start, group: l.data.group || "", groupName: l.data.groupName || "", student: l.data.student, count: 1 };
    entries.push(byKey[key]);
  }
  const label = (e) => {
    if (e.group) return whenText(e.start, timeZone) + " " + (e.groupName || "Group") + " (" + e.count + (e.count === 1 ? " student)" : " students)");
    const student = map[e.student] || null;
    return whenText(e.start, timeZone) + " " + (student ? student.name : "lesson");
  };
  const send = (uid, list) => notifyUser(uid, {
    type: "summary",
    title: list.length + (list.length === 1 ? " lesson coming up" : " lessons coming up"),
    body: list.map(label).join(", "),
    dedupeKey: "summary:" + list[0].id
  });

  // Owners get the whole school, as before. Each teacher gets the lessons they teach:
  // a group lesson belongs to the group's teachers, an individual one to the student's
  // own teachers and cover (PLAN section 9).
  const owners = await ownerIds();
  for (const uid of owners) await send(uid, entries);

  const groupsById = {};
  for (const id of new Set(entries.filter((e) => e.group).map((e) => e.group))) groupsById[id] = await getGroup(id);
  const perTeacher = {};
  for (const e of entries) {
    const s = map[e.student];
    const teachers = e.group
      ? groupTeachers(groupsById[e.group])
      : (s ? (s.teachers || []).concat(activeCover(s)) : []);
    for (const uid of new Set(teachers)) {
      if (owners.indexOf(uid) !== -1) continue;
      (perTeacher[uid] = perTeacher[uid] || []).push(e);
    }
  }
  for (const uid of Object.keys(perTeacher)) {
    const list = perTeacher[uid];
    if (list[0].start.getTime() - now.getTime() > 2 * 3600000) continue; // their next lesson is not close yet
    await send(uid, list);
  }
}

// The students a list of lessons belongs to, read in one call instead of the whole
// collection.
async function studentsFor(lessonDocs) {
  const ids = Array.from(new Set(lessonDocs.map((d) => d.data().student).filter(Boolean)));
  const map = {};
  if (!ids.length) return map;
  const snaps = await db.getAll(...ids.map((id) => db.collection("students").doc(id)));
  snaps.forEach((snap) => {
    if (snap.exists) map[snap.id] = Object.assign({ id: snap.id }, snap.data());
  });
  return map;
}

// Lessons left unmarked (still "scheduled" after they happened). From 9 am school time each
// teacher gets one reminder about the lessons of the previous two days, each lesson once
// (markReminderAt is set on it). Owners get one summary a day of lessons unmarked for 3 days or
// more, per teacher. Who is responsible: cover running at the lesson's start, else the student's
// or group's own teachers, else the owners (their own students).
const UNMARKED_NOTICE_HOUR = 9;
const UNMARKED_ESCALATE_DAYS = 3;

function lessonResponsible(l, holder, owners) {
  if (!holder) return owners;
  const at = toDate(l.start).getTime();
  const covering = (Array.isArray(holder.cover) ? holder.cover : [])
    .filter((c) => c && c.uid && toDate(c.until) && toDate(c.until).getTime() > at && !(toDate(c.from) && toDate(c.from).getTime() > at))
    .map((c) => c.uid);
  if (covering.length) return Array.from(new Set(covering));
  const own = (Array.isArray(holder.teachers) ? holder.teachers : []).filter(Boolean);
  return own.length ? Array.from(new Set(own)) : owners;
}

// Who was responsible for each lesson of the last three days that is still unmarked, stored on the
// lesson as `responsible` ([] = the owners). Runs every hour before ended cover is taken off the
// record, so a substitute stays responsible for the lessons they covered after the cover ends.
async function stampResponsible(map) {
  const now = Date.now();
  const snap = await db.collection("lessons").where("status", "==", "scheduled")
    .where("start", ">=", TS.fromDate(new Date(now - 3 * 86400000))).where("start", "<", TS.fromDate(new Date(now))).get();
  const groups = {};
  const ops = [];
  for (const d of snap.docs) {
    const l = d.data();
    if (Array.isArray(l.responsible) || !toDate(l.start)) continue;
    let holder = map[l.student] || null;
    if (l.group) {
      if (groups[l.group] === undefined) groups[l.group] = await getGroup(l.group);
      holder = groups[l.group];
    }
    const who = holder ? lessonResponsible(l, holder, []) : [];
    ops.push((batch) => batch.update(d.ref, { responsible: who }));
  }
  await commitChunks(ops);
}

async function unmarkedReminders(timeZone) {
  const now = new Date();
  const p = zonedParts(now, timeZone);
  if ((Number(p.hour) % 24) < UNMARKED_NOTICE_HOUR) return;
  const today = zonedDate(Number(p.year), Number(p.month), Number(p.day), 0, 0, timeZone);
  const dayKey = p.year + "-" + p.month + "-" + p.day;
  const oldest = new Date(now.getTime() - 60 * 86400000);
  const snap = await db.collection("lessons").where("status", "==", "scheduled")
    .where("start", ">=", TS.fromDate(oldest)).where("start", "<", TS.fromDate(today)).get();
  if (snap.empty) return;
  const lessons = snap.docs.map((d) => Object.assign({ id: d.id, ref: d.ref }, d.data()));
  const map = await studentsFor(snap.docs);
  const groups = {};
  const ownersByOrg = {};
  const users = {};
  const nameOf = async (uid) => {
    if (users[uid] === undefined) {
      const u = await db.collection("users").doc(uid).get();
      users[uid] = u.exists ? u.data().name || u.data().email || "A teacher" : "A teacher";
    }
    return users[uid];
  };
  // One entry per individual lesson or group session.
  const entries = {};
  for (const l of lessons) {
    const student = map[l.student];
    if (student && (student.paused || student.archived)) continue;
    let holder = student || null;
    if (l.group) {
      if (groups[l.group] === undefined) groups[l.group] = await getGroup(l.group);
      holder = groups[l.group];
    }
    const org = l.orgId || "";
    if (!ownersByOrg[org]) ownersByOrg[org] = await ownerIds(org || undefined);
    const start = toDate(l.start);
    const key = l.group ? "g:" + l.group + ":" + start.getTime() : "s:" + l.id;
    if (!entries[key]) {
      entries[key] = { start: start, label: l.group ? (l.groupName || (holder && holder.name) || "Group") : (student ? student.name : "a lesson"),
        who: Array.isArray(l.responsible) ? (l.responsible.length ? l.responsible : ownersByOrg[org]) : lessonResponsible(l, holder, ownersByOrg[org]),
        owners: ownersByOrg[org], refs: [], reminded: true, pending: false };
    }
    entries[key].refs.push(l.ref);
    if (!l.markReminderAt) entries[key].reminded = false;
    if (l.requestStatus === "pending") entries[key].pending = true;
  }
  const list = Object.keys(entries).map((k) => entries[k]).sort((a, b) => a.start - b.start);

  // Teachers: the lessons of the last two days not reminded about yet (an open request is
  // waiting for a decision, not for marking, so it is left out).
  const recentFrom = today.getTime() - 2 * 86400000;
  const perTeacher = {};
  for (const e of list) {
    if (e.reminded || e.pending || e.start.getTime() < recentFrom) continue;
    for (const uid of e.who) (perTeacher[uid] = perTeacher[uid] || []).push(e);
  }
  const marked = new Set();
  for (const uid of Object.keys(perTeacher)) {
    const mine = perTeacher[uid];
    await notifyUser(uid, {
      type: "unmarked",
      title: mine.length + (mine.length === 1 ? " lesson not marked yet" : " lessons not marked yet"),
      body: mine.map((e) => whenText(e.start, timeZone) + " " + e.label).join(", ") + ". Mark each one done, no-show or cancelled.",
      dedupeKey: "unmarked:" + uid + ":" + dayKey
    });
    mine.forEach((e) => marked.add(e));
  }
  for (const e of marked) {
    for (const ref of e.refs) await ref.update({ markReminderAt: TS.now() });
  }

  // Owners: who has lessons unmarked for 3 days or more, once a day.
  const late = list.filter((e) => e.start.getTime() <= now.getTime() - UNMARKED_ESCALATE_DAYS * 86400000);
  const perOwner = {};
  for (const e of late) {
    for (const o of e.owners) {
      const byTeacher = (perOwner[o] = perOwner[o] || {});
      for (const uid of e.who) {
        const row = (byTeacher[uid] = byTeacher[uid] || { count: 0, oldest: e.start });
        row.count += 1;
        if (e.start < row.oldest) row.oldest = e.start;
      }
    }
  }
  for (const o of Object.keys(perOwner)) {
    const rows = [];
    let total = 0;
    for (const uid of Object.keys(perOwner[o])) {
      const r = perOwner[o][uid];
      total += r.count;
      rows.push((uid === o ? "You" : await nameOf(uid)) + ": " + r.count + " (oldest " +
        r.oldest.toLocaleDateString("en-GB", { timeZone: timeZone, day: "numeric", month: "short" }) + ")");
    }
    await notifyUser(o, {
      type: "unmarked",
      title: total + (total === 1 ? " lesson" : " lessons") + " unmarked for " + UNMARKED_ESCALATE_DAYS + "+ days",
      body: rows.sort().join(", ") + ". Packages and teacher pay are not up to date until they are marked.",
      dedupeKey: "unmarked-owner:" + o + ":" + dayKey
    });
  }
}

// Reminders and the tutor's summary look at the next hours only, so they run every
// five minutes and read just the lessons in that window and their students.
async function runReminders(timeZone) {
  const now = new Date();
  const soon = new Date(now.getTime() + 25 * 3600000);
  const upcoming = await db.collection("lessons")
    .where("status", "==", "scheduled")
    .where("start", ">=", TS.fromDate(now))
    .where("start", "<=", TS.fromDate(soon))
    .orderBy("start")
    .limit(300)
    .get();
  const map = await studentsFor(upcoming.docs);
  await sendReminders(timeZone, map, upcoming.docs);
  await tutorSummary(timeZone, map);
}

// Filling in weekly lessons up to three weeks ahead, package alerts and moving old
// private fields read every student and group. None of it is urgent: every change
// the tutor makes fills in lessons straight away, so this runs once an hour.
async function runHourly(timeZone) {
  const snap = await db.collection("students").get();
  const students = snap.docs.map((d) => Object.assign({ id: d.id }, d.data()));
  const map = {};
  students.forEach((s) => {
    map[s.id] = s;
  });
  await movePrivateFields(students);
  // Students archived before archiving cancelled their lessons still have some booked.
  for (const s of students) {
    if (s.archived) await cancelForArchive(s.id);
  }

  // Before ended cover is taken off: who was responsible for the lessons that just happened.
  try { await stampResponsible(map); } catch (e) { console.error("responsible stamp failed", e); }

  // Cover that has ended is taken off, cover whose start date has come is let in, and who may
  // see the student is worked out again (PLAN section 11). Done first, so the lessons made below
  // carry the right list.
  const coverStarts = {};
  for (const s of students) {
    const cover = Array.isArray(s.cover) ? s.cover : [];
    if (!cover.length) continue;
    const live = liveCover(s);
    if (!s.archived) noteCoverStarts(live, s.name, coverStarts);
    const starting = coverStarting(live, [s]);
    if (live.length === cover.length && !starting) continue;
    // Restamp first (computeTeacherIds already leaves ended and future entries out), then remove
    // the ended entries. If the restamp fails, they stay and the next run tries again.
    s.teacherIds = await restampStudent(s.id);
    if (live.length !== cover.length) {
      await db.collection("students").doc(s.id).update({ cover: live });
      s.cover = live;
    }
  }

  // Groups first, so a group time wins over an individual weekly time at the same moment.
  // Ended group cover comes off first too, and the members are worked out again.
  const groupsSnap = await db.collection("groups").get();
  for (const doc of groupsSnap.docs) {
    const g = Object.assign({ id: doc.id }, doc.data());
    const cover = Array.isArray(g.cover) ? g.cover : [];
    if (cover.length) {
      const live = liveCover(g);
      if (!g.archived) noteCoverStarts(live, g.name || "a group", coverStarts);
      const members = Array.from(new Set(Array.isArray(g.members) ? g.members : []));
      const starting = coverStarting(live, members.map((id) => map[id]).filter(Boolean));
      if (live.length !== cover.length || starting) {
        // Members first, then the group, for the same reason as above.
        for (const id of members) {
          const ids = await restampStudent(id);
          if (ids && map[id]) map[id].teacherIds = ids;
        }
        if (live.length !== cover.length) {
          await doc.ref.update({ cover: live });
          g.cover = live;
        }
      }
    }
    await generateForGroup(g, map, timeZone);
  }
  for (const s of students) {
    await generateForStudent(s, timeZone);
  }
  await sendCoverStarts(coverStarts, timeZone);
  try { await warnUncoveredTimeOff(); } catch (e) { console.error("time off warning failed", e); }
  try { await unmarkedReminders(timeZone); } catch (e) { console.error("unmarked reminders failed", e); }
  await packageAlerts(students);
}

// `full` runs everything (the tutor's "run now" button). The scheduled run does the
// hourly part in its first run of each hour.
async function runScheduler(full) {
  const timeZone = await appTimezone();
  if (full || new Date().getUTCMinutes() < 5) await runHourly(timeZone);
  await runReminders(timeZone);
}

/* ---------- http api ---------- */

const app = express();
app.use(express.json({ limit: "1mb" }));

const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (e instanceof Refused) {
    if (!res.headersSent) res.status(e.status).json({ error: e.message });
    return;
  }
  console.error("api error", req.method, req.path, e.message);
  if (!res.headersSent) res.status(500).json({ error: "Something went wrong on the server." });
});

// Thrown when the account is perfectly valid but its profile could not be read.
// That is not the same as being signed out, and it must not be taken for "no role".
class ProfileUnavailable extends Error {}

async function authUser(req) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) return null;
  let decoded;
  try {
    decoded = await auth.verifyIdToken(token);
  } catch (e) {
    return null;
  }
  let profile;
  try {
    const snap = await db.collection("users").doc(decoded.uid).get();
    profile = snap.exists ? snap.data() : {};
  } catch (e) {
    throw new ProfileUnavailable("Could not read the account.");
  }
  return {
    uid: decoded.uid,
    email: decoded.email || "",
    name: profile.name || "",
    role: profile.role || "student",
    orgId: profile.orgId || ""
  };
}

async function requireUser(req, res) {
  let user = null;
  try {
    user = await authUser(req);
  } catch (e) {
    if (e instanceof ProfileUnavailable) {
      // The database was briefly unreachable. Saying "please sign in again" would
      // send a tutor out of their own app, so this is reported as a busy server.
      res.status(503).json({ error: "The server is busy. Please try again in a moment." });
      return null;
    }
    res.status(401).json({ error: "Please sign in again." });
    return null;
  }
  if (!user) {
    res.status(401).json({ error: "Please sign in again." });
    return null;
  }
  return user;
}

async function requireTutor(req, res) {
  const user = await requireUser(req, res);
  if (!user) return null;
  if (user.role !== "tutor") {
    res.status(403).json({ error: "Only the tutor can do that." });
    return null;
  }
  return user;
}

/* ---------- teachers (docs/multi-teacher/PLAN.md, sections 4 and 8) ----------
   "tutor" = owner of the school: everything, as before.
   "teacher" = staff: SEES the students whose teacherIds list them, and ACTS on a lesson
   only when they teach it: a group lesson belongs to the group's teachers, an individual
   lesson to the student's own teachers and active cover. */

function isOwner(user) {
  return !!user && user.role === "tutor";
}

async function requireStaff(req, res) {
  const user = await requireUser(req, res);
  if (!user) return null;
  if (user.role !== "tutor" && user.role !== "teacher") {
    res.status(403).json({ error: "Only staff can do that." });
    return null;
  }
  return user;
}

function listHas(list, uid) {
  return Array.isArray(list) && list.indexOf(uid) !== -1;
}

function sameOrg(user, doc) {
  return !!user.orgId && !!doc && doc.orgId === user.orgId;
}

function canSeeStudent(user, student) {
  if (!student) return false;
  if (isOwner(user)) return true;
  return sameOrg(user, student) && listHas(student.teacherIds, user.uid);
}

function teachesGroup(user, group) {
  if (!group) return false;
  if (isOwner(user)) return true;
  return sameOrg(user, group) && groupTeachers(group).indexOf(user.uid) !== -1;
}

// Who runs a group's lessons right now: its teachers plus anyone covering it (PLAN section 11).
function groupTeachers(group) {
  if (!group) return [];
  return (Array.isArray(group.teachers) ? group.teachers : []).concat(activeCover(group));
}

function teachesStudent(user, student) {
  if (!student) return false;
  if (isOwner(user)) return true;
  return sameOrg(user, student) &&
    (listHas(student.teachers, user.uid) || activeCover(student).indexOf(user.uid) !== -1);
}

async function canActOnLesson(user, lesson, student, group) {
  if (isOwner(user)) return true;
  if (!lesson) return false;
  if (lesson.group) return teachesGroup(user, group && group.id === lesson.group ? group : await getGroup(lesson.group));
  const s = student && student.id === lesson.student ? student : await getStudent(lesson.student);
  return teachesStudent(user, s);
}

// A student the caller may see, or a 404 (not 403), so ids cannot be probed.
async function staffStudent(user, id, res) {
  const student = await getStudent(id);
  if (!student || !canSeeStudent(user, student)) {
    res.status(404).json({ error: "Student not found." });
    return null;
  }
  return student;
}

async function staffLesson(user, id, res) {
  const lesson = await getLesson(id);
  if (!lesson) {
    res.status(404).json({ error: "Lesson not found." });
    return null;
  }
  if (!(await canActOnLesson(user, lesson))) {
    // A teacher who can see the lesson but does not teach it gets a reason; others a 404.
    const student = await getStudent(lesson.student);
    if (canSeeStudent(user, student)) res.status(403).json({ error: "This lesson is taught by another teacher." });
    else res.status(404).json({ error: "Lesson not found." });
    return null;
  }
  return lesson;
}

// Staff uids the owner may assign: tutors and teachers of the same org (tutors too, so
// existing co-tutors can be given their students before they become teachers, D8).
async function validStaffIds(list, orgId) {
  const ids = Array.from(new Set((Array.isArray(list) ? list : []).map((v) => String(v)))).slice(0, 10);
  const out = [];
  for (const id of ids) {
    if (!id || id.indexOf("/") !== -1) continue;
    const snap = await db.collection("users").doc(id).get();
    if (!snap.exists) continue;
    const u = snap.data();
    if (u.role !== "teacher" && u.role !== "tutor") continue;
    if (orgId && u.orgId && u.orgId !== orgId) continue;
    out.push(id);
  }
  return out;
}

// Works out who may see a student and copies it onto the student, their lessons and
// their history. Call after any change to the student's teachers, cover or groups.
async function restampStudent(studentId) {
  const student = await getStudent(studentId);
  if (!student) return null;
  const groupsSnap = await db.collection("groups").where("members", "array-contains", studentId).get();
  const groups = groupsSnap.docs.map((d) => Object.assign({ id: d.id }, d.data()));
  const teacherIds = computeTeacherIds(student, groups);
  const ops = [];
  if (!sameList(student.teacherIds, teacherIds)) {
    ops.push((batch) => batch.update(db.collection("students").doc(studentId), { teacherIds: teacherIds }));
  }
  if (student.orgId) {
    for (const coll of ["lessons", "history"]) {
      const snap = await db.collection(coll).where("student", "==", studentId).get();
      snap.docs.forEach((d) => {
        const x = d.data();
        if (x.orgId === student.orgId && sameList(x.teacherIds, teacherIds)) return;
        ops.push((batch) => batch.update(d.ref, { orgId: student.orgId, teacherIds: teacherIds }));
      });
    }
  }
  await commitChunks(ops);
  return teacherIds;
}

async function restampMany(ids) {
  for (const id of Array.from(new Set(ids || []))) await restampStudent(id);
}

app.get("/health", wrap(async (req, res) => {
  res.json({ ok: true, push: true });
}));

// The app has to know who the signed-in person is before it can show anything.
// This copy comes straight from the server, so it also answers when the device's
// own connection to the database is being restarted.
app.get("/me", wrap(async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;
  res.json({ uid: user.uid, email: user.email, name: user.name, role: user.role, orgId: user.orgId });
}));

app.get("/bootstrap", wrap(async (req, res) => {
  const tutors = await db.collection("users").where("role", "==", "tutor").limit(1).get();
  if (!tutors.empty) return res.json({ needsTutor: false });
  // Somebody may be creating the first account right now.
  const claim = await db.collection("config").doc("tutor").get();
  res.json({ needsTutor: !claim.exists });
}));

app.post("/bootstrap", wrap(async (req, res) => {
  const name = cleanText(req.body.name, 80);
  const email = cleanText(req.body.email, 120).toLowerCase();
  const password = String(req.body.password || "");
  if (!name || !email || !email.includes("@")) return res.status(400).json({ error: "Enter your name and a valid email." });
  if (password.length < 8) return res.status(400).json({ error: "Use a password of at least 8 characters." });

  const tutors = await db.collection("users").where("role", "==", "tutor").limit(1).get();
  if (!tutors.empty) return res.status(409).json({ error: "A tutor account already exists." });

  // Only one person may create the first tutor account. The claim is taken inside a
  // transaction, so two people opening the setup page in the same second cannot both
  // win, and a second tutor can never be created by accident.
  const claim = db.collection("config").doc("tutor");
  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(claim);
      if (snap.exists) throw new Error("taken");
      tx.create(claim, { email: email, createdAt: TS.now() });
    });
  } catch (e) {
    return res.status(409).json({ error: "A tutor account already exists." });
  }

  let user;
  try {
    user = await auth.createUser({ email: email, password: password, displayName: name, emailVerified: false });
  } catch (e) {
    // Nothing was created, so the claim is handed back and the page can be used again.
    await claim.delete().catch(() => {});
    return res.status(400).json({ error: "Could not create the account. Is that email already used?" });
  }
  try {
    await db.collection("users").doc(user.uid).set({ name: name, email: email, role: "tutor", createdAt: TS.now() });
  } catch (e) {
    await claim.delete().catch(() => {});
    await auth.deleteUser(user.uid).catch(() => {});
    return res.status(500).json({ error: "Something went wrong. Please try again." });
  }
  res.status(201).json({ ok: true, email: email });
}));

app.get("/push/public-key", wrap(async (req, res) => {
  const keys = await ensureVapid();
  res.json({ publicKey: keys.publicKey });
}));

app.post("/push/test", wrap(async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;
  const result = await notifyUser(user.uid, { type: "schedule", title: "Test notification", body: "Notifications are working on this device." });
  res.json({ ok: true, pushed: result ? result.sent : 0 });
}));

app.post("/settings/timezone", wrap(async (req, res) => {
  const user = await requireTutor(req, res);
  if (!user) return;
  const timezone = cleanText(req.body.timezone, 80);
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
  } catch (e) {
    return res.status(400).json({ error: "Unknown timezone." });
  }
  await db.collection("config").doc("app").set({ timezone: timezone, updatedAt: TS.now() }, { merge: true });
  res.json({ ok: true, timezone: timezone });
}));

app.post("/scheduler/run", wrap(async (req, res) => {
  const user = await requireTutor(req, res);
  if (!user) return;
  await runScheduler(true);
  res.json({ ok: true });
}));

/* invites */

// Sign-ups through referral links, per UTC day: at most this many per link and in all.
// Assumption: a small tutoring business gets far fewer genuine referral sign-ups than
// this; the limits only stop someone creating accounts in bulk with a link.
const REFERRAL_SIGNUPS_PER_LINK_PER_DAY = 3;
const REFERRAL_SIGNUPS_PER_DAY = 20;

// Takes one sign-up slot for today, or returns false when the day's limit is reached.
async function takeReferralSignupSlot(code) {
  const ref = db.collection("config").doc("referralSignups");
  const today = new Date().toISOString().slice(0, 10);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.exists && snap.data().day === today ? snap.data() : { day: today, total: 0, perLink: {} };
    const perLink = data.perLink || {};
    const used = Number(perLink[code] || 0);
    if (Number(data.total || 0) >= REFERRAL_SIGNUPS_PER_DAY || used >= REFERRAL_SIGNUPS_PER_LINK_PER_DAY) return false;
    perLink[code] = used + 1;
    tx.set(ref, { day: today, total: Number(data.total || 0) + 1, perLink: perLink, updatedAt: TS.now() });
    return true;
  });
}

async function studentByToken(token) {
  const snap = await db.collection("students").where("inviteToken", "==", token).limit(1).get();
  return snap.empty ? null : Object.assign({ id: snap.docs[0].id }, snap.docs[0].data());
}

app.get("/invite/:token", wrap(async (req, res) => {
  const student = await studentByToken(req.params.token);
  if (student) {
    res.json({ name: student.name, email: student.inviteEmail || "", used: !!student.user });
    return;
  }
  const referrer = await studentByReferralCode(req.params.token);
  if (referrer) {
    res.json({ name: "", email: "", used: false, referred: true, referrer: referrer.name });
    return;
  }
  res.status(404).json({ error: "This invite link is not valid any more." });
}));

app.post("/invite/:token/register", wrap(async (req, res) => {
  const student = await studentByToken(req.params.token);
  if (!student) {
    // A referral link: a brand new student who came through a friend's link.
    const referrer = await studentByReferralCode(req.params.token);
    if (!referrer) return res.status(404).json({ error: "This invite link is not valid any more." });
    const newName = cleanText(req.body.name, 80);
    const newEmail = cleanText(req.body.email, 120).toLowerCase();
    const newPassword = String(req.body.password || "");
    if (!newName) return res.status(400).json({ error: "Enter your name." });
    if (!newEmail || !newEmail.includes("@")) return res.status(400).json({ error: "Enter a valid email address." });
    if (newPassword.length < 8) return res.status(400).json({ error: "Use a password of at least 8 characters." });
    // A referral link needs no sign-in, so the number of accounts it can make is limited.
    if (!(await takeReferralSignupSlot(req.params.token))) {
      return res.status(429).json({ error: "Too many sign-ups through this link today. Please try again tomorrow or ask your tutor for an invite." });
    }
    let newUser;
    try {
      newUser = await auth.createUser({ email: newEmail, password: newPassword, displayName: newName, emailVerified: false });
    } catch (e) {
      return res.status(400).json({ error: "Could not create the account. That email may already be registered." });
    }
    const ref = await db.collection("students").add(Object.assign({
      user: newUser.uid, inviteToken: "", inviteEmail: newEmail, name: newName,
      bought: 0, packageSize: 0, remaining: 0, perWeek: 0, threshold: 2, paused: false,
      slots: [], referralCode: randomToken(), referredBy: referrer.id,
      createdAt: TS.now(), updatedAt: TS.now()
    }, newStudentFields(referrer.orgId)));
    await db.collection("users").doc(newUser.uid).set(Object.assign({ name: newName, email: newEmail, role: "student", createdAt: TS.now() }, orgField(referrer)));
    await db.collection("referrals").add(Object.assign({ referrer: referrer.id, newStudent: ref.id, code: req.params.token, bonus: false, createdAt: TS.now() }, orgField(referrer)));
    if (referrer.user) {
      await notifyUser(referrer.user, { type: "referral", title: "Your friend signed up", body: newName + " joined through your link. You get a free lesson when they buy a package of " + REFERRAL_MIN_PACKAGE + " lessons or more." });
    }
    await notifyUser(newUser.uid, { type: "welcome", title: "Welcome, " + newName, body: "Your lessons, package and notifications will appear here." });
    res.status(201).json({ ok: true, email: newEmail });
    return;
  }
  if (student.user) return res.status(409).json({ error: "This invite has already been used. Sign in instead." });

  const name = cleanText(req.body.name, 80) || student.name;
  const email = cleanText(req.body.email, 120).toLowerCase();
  const password = String(req.body.password || "");
  if (!email || !email.includes("@")) return res.status(400).json({ error: "Enter a valid email address." });
  if (password.length < 8) return res.status(400).json({ error: "Use a password of at least 8 characters." });

  // The invite is claimed in a transaction before the account is made, so two people
  // opening the same link at the same moment cannot both create an account for it.
  const token = req.params.token;
  const studentRef = db.collection("students").doc(student.id);
  const claimed = await db.runTransaction(async (tx) => {
    const snap = await tx.get(studentRef);
    if (!snap.exists) return false;
    const now = snap.data();
    if (now.user || now.inviteToken !== token) return false;
    tx.update(studentRef, { inviteToken: "", updatedAt: TS.now() });
    return true;
  });
  if (!claimed) return res.status(409).json({ error: "This invite has already been used. Sign in instead." });

  let user;
  try {
    user = await auth.createUser({ email: email, password: password, displayName: name, emailVerified: false });
  } catch (e) {
    // No account was made, so the link is handed back and can be used again.
    await studentRef.update({ inviteToken: token, updatedAt: TS.now() }).catch(() => {});
    return res.status(400).json({ error: "Could not create the account. That email may already be registered." });
  }

  const ops = [
    (batch) => batch.set(db.collection("users").doc(user.uid), Object.assign({ name: name, email: email, role: "student", createdAt: TS.now() }, orgField(student))),
    (batch) => batch.update(studentRef, { user: user.uid, updatedAt: TS.now() })
  ];
  for (const coll of ["lessons", "history"]) {
    const rows = await db.collection(coll).where("student", "==", student.id).get();
    rows.docs.forEach((d) => {
      if (!d.data().user) ops.push((batch) => batch.update(d.ref, { user: user.uid }));
    });
  }
  await commitChunks(ops);

  await notifyUser(user.uid, { type: "welcome", title: "Welcome, " + name, body: "Your lessons, package and notifications will appear here." });
  res.status(201).json({ ok: true, email: email });
}));

// The student's own referral link, so they can bring a friend.
app.get("/my/referral", wrap(async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;
  const snap = await db.collection("students").where("user", "==", user.uid).limit(1).get();
  if (snap.empty) return res.json({ code: "", link: "" });
  const student = Object.assign({ id: snap.docs[0].id }, snap.docs[0].data());
  const code = await ensureReferralCode(student);
  res.json({ code: code, link: "/invite/" + code });
}));

// Every referral, so the tutor can see what was given and why.
app.get("/referrals", wrap(async (req, res) => {
  if (!(await requireTutor(req, res))) return;
  const snap = await db.collection("referrals").orderBy("createdAt", "desc").limit(200).get();
  const map = await studentsMap();
  const list = snap.docs.map((d) => {
    const r = d.data();
    const referrer = map[r.referrer];
    const fresh = map[r.newStudent];
    return {
      id: d.id,
      referrer: referrer ? referrer.name : "Removed student",
      referrerId: r.referrer,
      newStudent: fresh ? fresh.name : "Removed student",
      newStudentId: r.newStudent,
      bonus: r.bonus === true,
      skipped: r.skipped === true,
      note: r.note || "",
      createdAt: iso(r.createdAt)
    };
  });
  res.json({ referrals: list });
}));

/* students */

function readStudentBody(body) {
  const name = cleanText(body.name, 120);
  const bought = int(body.bought, 1, 1000);
  const remaining = int(body.remaining, 0, 1000);
  const perWeek = num(body.perWeek, 0, 14);
  const threshold = int(body.threshold, 0, 100);
  const slots = Array.isArray(body.slots) ? body.slots.filter(isValidSlot).slice(0, 14) : [];
  if (!name) return { error: "Enter the student's name." };
  if (bought === null) return { error: "Lessons bought must be at least 1." };
  if (remaining === null) return { error: "Lessons left cannot be negative." };
  if (perWeek === null) return { error: "Lessons per week must be between 0 and 14." };
  if (threshold === null) return { error: "Alert threshold cannot be negative." };
  return {
    value: {
      name: name,
      note: cleanText(body.note, 300),
      bought: bought,
      packageSize: int(body.packageSize, 1, 1000) || bought,
      remaining: remaining,
      perWeek: perWeek,
      threshold: threshold,
      paused: !!body.paused,
      archived: !!body.archived,
      slots: slots,
      phone: cleanText(body.phone, 40),
      inviteEmail: cleanText(body.inviteEmail, 120).toLowerCase()
    }
  };
}

app.post("/students", wrap(async (req, res) => {
  const me = await requireTutor(req, res);
  if (!me) return;
  const parsed = readStudentBody(req.body);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const price = parseMoney(req.body.amount);
  if (!price.ok) return res.status(400).json({ error: "Price must be a number, for example 600." });
  const chosenTeachers = await validStaffIds(req.body.teachers, me.orgId);
  if (!req.body.allowClash) {
    for (const slot of parsed.value.slots || []) {
      const names = await weeklyClash(slot.day, slot.time, { teachers: chosenTeachers });
      if (names.length) {
        return res.status(409).json({ clash: true, error: clashText(names, DAY_NAMES[Number(slot.day)] + " " + slot.time) });
      }
    }
  }
  const access = newStudentFields(me.orgId);
  access.teachers = chosenTeachers;
  access.teacherIds = access.teachers.slice().sort();
  const split = splitPrivate(parsed.value);
  const ref = db.collection("students").doc();
  const batch = db.batch();
  batch.set(ref, Object.assign({ user: "", inviteToken: "", createdAt: TS.now(), updatedAt: TS.now() }, split.pub, access));
  batch.set(privateRef(ref.id), Object.assign({ updatedAt: TS.now() }, split.priv));
  await batch.commit();
  const student = Object.assign({ id: ref.id }, split.pub, access, { user: "" });
  await addHistory(student, "start", student.remaining, student.remaining, "Package of " + student.bought + " lessons");
  await addPayment(student, student.bought, price.value, !!req.body.paid, "First package");
  await refreshUnpaid(student.id);
  await generateForStudent(student, await appTimezone());
  res.status(201).json({ student: await studentResponse(ref.id) });
}));

app.patch("/students/:id", wrap(async (req, res) => {
  const me = await requireTutor(req, res);
  if (!me) return;
  const current = await withPrivate(await getStudent(req.params.id));
  if (!current) return res.status(404).json({ error: "Student not found." });

  const merged = readStudentBody(Object.assign({}, current, req.body));
  if (merged.error) return res.status(400).json({ error: merged.error });
  const next = merged.value;
  const slotsChanged = JSON.stringify(current.slots || []) !== JSON.stringify(next.slots);
  const nameChanged = current.name !== next.name;
  const pausedChanged = !!current.paused !== !!next.paused;
  const archivedNow = !current.archived && !!next.archived;
  const restoredNow = !!current.archived && !next.archived;
  if (slotsChanged && !req.body.allowClash) {
    for (const slot of next.slots || []) {
      const names = await weeklyClash(slot.day, slot.time, { studentId: current.id,
        teachers: req.body.teachers !== undefined ? await validStaffIds(req.body.teachers, current.orgId || me.orgId) : current.teachers });
      if (names.length) {
        return res.status(409).json({ clash: true, error: clashText(names, DAY_NAMES[Number(slot.day)] + " " + slot.time) });
      }
    }
  }

  let teachersChanged = false;
  if (req.body.teachers !== undefined) {
    const teachers = await validStaffIds(req.body.teachers, current.orgId || me.orgId);
    if (teachers.join() !== (current.teachers || []).join()) {
      next.teachers = teachers;
      teachersChanged = true;
    }
  }
  // The edit form holds the counts as they were when it was opened. A count the tutor
  // did not touch (equal to the "...Before" value the form sends) keeps the value
  // stored now, so a lesson marked done while the form was open is not undone.
  // Without a "...Before" value (an older copy of the app) the sent count is used.
  const untouched = (key) => req.body[key] === undefined ||
    (req.body[key + "Before"] !== undefined && Number(req.body[key]) === Number(req.body[key + "Before"]));
  const keepRemaining = untouched("remaining");
  const keepBought = untouched("bought");
  const split = splitPrivate(next);
  const studentRef = db.collection("students").doc(current.id);
  const historyRef = db.collection("history").doc();
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(studentRef);
    if (!snap.exists) throw new Refused("Student not found.", 404);
    const stored = snap.data();
    const before = Number(stored.remaining || 0);
    const fields = Object.assign({}, split.pub, { updatedAt: TS.now() });
    PRIVATE_FIELDS.forEach((k) => { fields[k] = FieldValue.delete(); });
    if (keepRemaining) fields.remaining = before;
    if (keepBought) fields.bought = Number(stored.bought || 0) || fields.bought;
    tx.update(studentRef, fields);
    tx.set(privateRef(current.id), Object.assign({ updatedAt: TS.now() }, split.priv), { merge: true });
    if (fields.remaining !== before) {
      tx.set(historyRef, historyData(current.id, stored, "adjust", fields.remaining - before, fields.remaining,
        cleanText(req.body.adjustNote, 200) || "Edited by tutor"));
    }
  });
  if (teachersChanged) await restampStudent(current.id);
  const student = await getStudent(current.id);
  const timeZone = await appTimezone();

  let lessonsCancelled = 0;
  let lessonsRestored = 0;
  if (archivedNow) lessonsCancelled = await cancelForArchive(current.id);
  // Put back before the weekly times are filled in below, so they are not booked twice.
  if (restoredNow) lessonsRestored = await restoreAfterArchive(current.id);
  if (slotsChanged) {
    await dropFutureLessons(student.id);
    await clearSkips(student.id);
    if (student.user) {
      await notifyUser(student.user, { type: "schedule", title: "Your lesson schedule changed", body: "Check your upcoming lessons." });
    }
  }
  if (pausedChanged && student.user) {
    await notifyUser(student.user, {
      type: "schedule",
      title: next.paused ? "Your lessons are on hold" : "Your lessons are running again",
      body: next.paused
        ? "Your tutor has paused your lessons for now. The lessons already on your calendar are still shown, so please talk to your tutor to confirm."
        : "Your tutor has switched your lessons back on."
    });
  }
  if (nameChanged) {
    // The classmates' names on upcoming group lessons follow the new name.
    const groupsSnap = await db.collection("groups").where("members", "array-contains", student.id).get();
    for (const doc of groupsSnap.docs) {
      await refreshGroupSnapshots(Object.assign({ id: doc.id }, doc.data()));
    }
  }
  await generateForStudent(student, timeZone);
  await generateForStudentGroups(student, timeZone);
  res.json({ student: await studentResponse(current.id), lessonsCancelled: lessonsCancelled, lessonsRestored: lessonsRestored });
}));

app.delete("/students/:id", wrap(async (req, res) => {
  if (!(await requireTutor(req, res))) return;
  const student = await getStudent(req.params.id);
  if (!student) return res.status(404).json({ error: "Student not found." });

  const groupsSnap = await db.collection("groups").where("members", "array-contains", student.id).get();

  const batch = db.batch();
  for (const coll of ["lessons", "history", "skips", "payments"]) {
    const rows = await db.collection(coll).where("student", "==", student.id).get();
    rows.docs.forEach((d) => batch.delete(d.ref));
  }
  if (student.user) {
    const notes = await db.collection("notifications").where("user", "==", student.user).get();
    notes.docs.forEach((d) => batch.delete(d.ref));
    const devices = await db.collection("pushSubscriptions").doc(student.user).collection("devices").get();
    devices.docs.forEach((d) => batch.delete(d.ref));
  }
  batch.delete(db.collection("students").doc(student.id));
  batch.delete(privateRef(student.id));
  await batch.commit();

  for (const doc of groupsSnap.docs) {
    const g = doc.data();
    await doc.ref.update({
      members: (Array.isArray(g.members) ? g.members : []).filter((id) => id !== student.id),
      updatedAt: TS.now()
    });
    await refreshGroupSnapshots(Object.assign({ id: doc.id }, g));
    await noteWaitlistOpening(await getGroup(doc.id));
  }
  const waits = await db.collection("groupWaitlist").where("studentId", "==", student.id).get();
  for (const d of waits.docs) await d.ref.delete();

  if (student.user) {
    try {
      await auth.deleteUser(student.user);
    } catch (e) {
      // account already gone
    }
  }
  res.json({ ok: true });
}));

app.post("/students/:id/invite", wrap(async (req, res) => {
  if (!(await requireTutor(req, res))) return;
  const student = await getStudent(req.params.id);
  if (!student) return res.status(404).json({ error: "Student not found." });
  if (student.user) return res.status(409).json({ error: student.name + " already has an account." });
  const token = randomToken();
  await db.collection("students").doc(student.id).update({ inviteToken: token, updatedAt: TS.now() });
  const origin = req.headers.origin || "https://" + (req.headers.host || "localhost");
  res.json({ token: token, url: origin + "/invite/" + token });
}));

// Puts a lesson back on the schedule and gives the lesson back to the student.
// The lesson's status is checked inside the transaction, so undoing the same lesson
// twice gives the lesson back only once.
async function undoLessonDone(lesson, student, timeZone) {
  const lessonRef = db.collection("lessons").doc(lesson.id);
  const studentRef = db.collection("students").doc(student.id);
  const historyRef = db.collection("history").doc();
  const result = await db.runTransaction(async (tx) => {
    const [lSnap, sSnap] = await Promise.all([tx.get(lessonRef), tx.get(studentRef)]);
    if (!lSnap.exists) throw new Refused("Lesson not found.", 404, "gone");
    if (!sSnap.exists) throw new Refused("Student not found.", 404, "gone");
    const l = lSnap.data();
    if (l.status !== "done") throw new Refused("That lesson is not marked as done.", 409, "not-done");
    const s = sSnap.data();
    const counted = !!l.alreadyCounted;
    const before = Number(s.remaining || 0);
    const remaining = counted ? before : before + 1;
    tx.update(lessonRef, { status: "scheduled", markedByDay: null, taughtBy: FieldValue.delete(), noShow: FieldValue.delete(), lateCancel: FieldValue.delete(), updatedAt: TS.now() });
    if (!counted) tx.update(studentRef, { remaining: remaining, updatedAt: TS.now() });
    const note = (l.groupName ? "Group lesson on " : "Lesson on ") + whenText(l.start, timeZone) +
      (counted ? " (already counted in the package)" : "") + " put back";
    tx.set(historyRef, historyData(student.id, s, "undo", counted ? 0 : 1, remaining, note));
    return { remaining: remaining, counted: counted };
  });
  const remaining = result.remaining;
  const counted = result.counted;
  if (student.user) {
    await notifyUser(student.user, {
      type: "schedule",
      title: "Your lesson is back on the schedule",
      body: whenText(lesson.start, timeZone) + (counted ? "" : " — you have " + lessonsLeft(remaining) + " left.")
    });
  }
  return remaining;
}

/* ---------- who taught a lesson (teacher pay) ---------- */

// Who is paid for a lesson that is being marked done. A teacher marking it: that teacher.
// The owner marking it: a running cover teacher, else the only teacher, else the owner
// when nobody is assigned; "" when several teachers share it (the owner picks later).
function defaultTeacher(me, x) {
  if (!isOwner(me)) return me.uid;
  const cover = activeCover(x);
  if (cover.length) return cover[0];
  const list = Array.isArray(x && x.teachers) ? x.teachers.filter((u) => typeof u === "string" && u) : [];
  if (!list.length) return me.uid;
  return list.length === 1 ? list[0] : "";
}

// The teacher for one lesson: the group's for a group lesson, the student's otherwise.
async function lessonTeacher(me, lesson, student) {
  if (!isOwner(me)) return me.uid;
  const group = lesson && lesson.group ? await getGroup(lesson.group) : null;
  return defaultTeacher(me, group || student);
}

// The owner may name who taught (body.taughtBy). Returns the uid, "" for "not set", or null
// when the value is not a staff account of this school. Teachers cannot name anyone.
async function chosenTeacher(me, value) {
  if (!isOwner(me) || value === undefined) return undefined;
  const uid = cleanText(value, 128);
  if (!uid) return "";
  return (await validStaffIds([uid], me.orgId)).length ? uid : null;
}

// Marks one lesson done and takes one lesson from the student's package.
// A lesson that was already counted when the package was set up keeps the count
// as it is, so the package is not charged for it twice.
// The lesson must still be on the schedule and the package must still have a lesson
// left at the moment of writing, both checked inside the transaction. A second tap
// on "done" is then refused instead of taking a second lesson off the package.
// Refused codes: "no-lessons" (package empty), "not-scheduled" (already done or cancelled).
// `noShow`: the student did not come. It is stored as done (the package pays for it and the
// teacher is paid) with noShow: true, so everything that counts done lessons still works.
async function markLessonDone(lesson, student, timeZone, marker, taughtBy, noShow) {
  const lessonRef = lesson ? db.collection("lessons").doc(lesson.id) : null;
  const studentRef = db.collection("students").doc(student.id);
  const historyRef = db.collection("history").doc();
  const result = await db.runTransaction(async (tx) => {
    const [sSnap, lSnap] = await Promise.all([tx.get(studentRef), lessonRef ? tx.get(lessonRef) : Promise.resolve(null)]);
    if (!sSnap.exists) throw new Refused("Student not found.", 404, "gone");
    let l = null;
    if (lessonRef) {
      if (!lSnap.exists) throw new Refused("Lesson not found.", 404, "gone");
      l = lSnap.data();
      if (l.status !== "scheduled") {
        throw new Refused(l.status === "done" ? "That lesson is already marked done." : "That lesson is no longer on the schedule.", 409, "not-scheduled");
      }
    }
    const s = sSnap.data();
    const counted = !!(l && l.alreadyCounted);
    const before = Number(s.remaining || 0);
    if (!counted && before <= 0) throw new Refused("No lessons left. Add a new package first.", 400, "no-lessons");
    const remaining = counted ? before : before - 1;
    if (lessonRef) {
      const change = { status: "done", requestStatus: "", taughtBy: taughtBy || "", updatedAt: TS.now() };
      if (noShow) change.noShow = true;
      if (noShow === "late") change.lateCancel = true;
      if (marker) change.markedByDay = marker;
      tx.update(lessonRef, change);
    }
    if (!counted) tx.update(studentRef, { remaining: remaining, updatedAt: TS.now() });
    const note = (noShow === "late" ? "Late cancellation: " : noShow ? "No-show: " : "") + (l
      ? (l.groupName ? "Group lesson on " : "Lesson on ") + whenText(l.start, timeZone) + (counted ? " (already counted in the package)" : "")
      : "Lesson taken");
    tx.set(historyRef, historyData(student.id, s, "lesson", counted ? 0 : -1, remaining, note));
    return { remaining: remaining, counted: counted };
  });
  const remaining = result.remaining;
  const counted = result.counted;
  if (student.user) {
    await notifyUser(student.user, {
      type: "schedule",
      title: noShow === "late" ? "Your cancellation was approved" : noShow ? "Missed lesson recorded" : "Lesson marked done",
      body: (noShow === "late"
        ? "The lesson on " + whenText(lesson.start, timeZone) + " was cancelled too close to its start, so it counts as a used lesson. "
        : noShow ? "You were marked absent" + (lesson && lesson.start ? " for " + whenText(lesson.start, timeZone) : "") + ", so the lesson counts. " : "") +
        (counted ? "Your tutor recorded an earlier lesson." : "You have " + lessonsLeft(remaining) + " left.")
    });
  }
  return remaining;
}

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

// The tutor cannot be in two places at once: this finds the lessons that clash.
// Who teaches something: the teachers listed, or the owner when nobody is listed.
// Two lessons clash only when they share a teacher, so teachers work in parallel,
// and with nobody assigned (as before teachers existed) everything clashes as it did.
function teachingSet(list) {
  const l = (Array.isArray(list) ? list : []).filter(Boolean);
  return l.length ? l : ["(owner)"];
}

// The people a student's individual lessons belong to: own teachers and active cover.
function studentTeachers(s) {
  return s ? (s.teachers || []).concat(activeCover(s)) : [];
}

function shareTeacher(a, b) {
  const x = teachingSet(a);
  const y = teachingSet(b);
  return x.some((u) => y.indexOf(u) !== -1);
}

async function lessonClash(start, excludeStudentId, teachers) {
  const snap = await db.collection("lessons")
    .where("status", "==", "scheduled")
    .where("start", "==", TS.fromDate(start))
    .get();
  if (snap.empty) return [];
  const map = await studentsMap();
  const groupsById = {};
  for (const d of snap.docs) {
    const g = d.data().group;
    if (g && !(g in groupsById)) groupsById[g] = await getGroup(g);
  }
  const names = [];
  snap.docs.forEach((d) => {
    const l = d.data();
    if (excludeStudentId && l.student === excludeStudentId) return;
    const other = l.group
      ? groupTeachers(groupsById[l.group])
      : (map[l.student] ? (map[l.student].teachers || []).concat(activeCover(map[l.student])) : []);
    if (!shareTeacher(teachers, other)) return;
    const s = map[l.student];
    names.push(l.groupName || (s ? s.name : "another student"));
  });
  return names;
}

// A weekly time the tutor is already teaching at. A student who is already in the
// group at that time is not a clash, because the group time wins.
async function weeklyClash(day, time, subject) {
  const own = subject || {};
  const members = Array.isArray(own.members) ? own.members : [];
  const hasSlot = (slots) => (Array.isArray(slots) ? slots : []).some((sl) =>
    Number(sl.day) === Number(day) && String(sl.time) === String(time));
  const [studentsSnap, groupsSnap] = await Promise.all([
    db.collection("students").get(),
    db.collection("groups").get()
  ]);
  const names = [];
  studentsSnap.docs.forEach((d) => {
    const s = d.data();
    if (own.studentId && d.id === own.studentId) return;
    if (own.groupId && members.indexOf(d.id) !== -1) return;
    if (s.paused) return;
    if (!shareTeacher(own.teachers, s.teachers)) return;
    if (hasSlot(s.slots)) names.push(s.name);
  });
  groupsSnap.docs.forEach((d) => {
    const g = d.data();
    if (own.groupId && d.id === own.groupId) return;
    const gMembers = Array.isArray(g.members) ? g.members : [];
    if (own.groupId && gMembers.some((id) => members.indexOf(id) !== -1)) return;
    if (own.studentId && gMembers.indexOf(own.studentId) !== -1) return;
    if (!shareTeacher(own.teachers, g.teachers)) return;
    if (hasSlot(g.slots)) names.push(g.name);
  });
  return names;
}

// The clash message the tutor reads.
function clashText(names, when) {
  return "You already have " + names.join(", ") + " at " + when + ". Add it anyway?";
}

app.post("/students/:id/lesson-done", wrap(async (req, res) => {
  const me = await requireStaff(req, res);
  if (!me) return;
  const student = await staffStudent(me, req.params.id, res);
  if (!student) return;

  let lesson = null;
  if (req.body.lessonId) {
    lesson = await getLesson(req.body.lessonId);
    if (lesson && lesson.student !== student.id) lesson = null;
    if (lesson && !(await canActOnLesson(me, lesson, student))) {
      return res.status(403).json({ error: "This lesson is taught by another teacher." });
    }
  }
  if (!lesson) {
    // The next scheduled lesson the caller teaches. For the owner that is simply the next one.
    const snap = await db.collection("lessons")
      .where("student", "==", student.id).where("status", "==", "scheduled").orderBy("start").limit(isOwner(me) ? 1 : 20).get();
    for (const d of snap.docs) {
      const l = Object.assign({ id: d.id }, d.data());
      if (await canActOnLesson(me, l, student)) { lesson = l; break; }
    }
    if (!lesson && !teachesStudent(me, student)) {
      return res.status(403).json({ error: "There is no lesson of yours to mark for this student." });
    }
  }
  // Whether a lesson is left, and whether the lesson is still open, is checked inside
  // markLessonDone's transaction; a refusal becomes the answer to this request.
  const chosen = await chosenTeacher(me, req.body.taughtBy);
  if (chosen === null) return res.status(400).json({ error: "Choose a teacher of this school." });
  const taughtBy = chosen !== undefined ? chosen : await lessonTeacher(me, lesson, student);
  const timeZone = await appTimezone();
  if (req.body.noShow === true && !lesson) return res.status(400).json({ error: "Choose the lesson the student missed." });
  await markLessonDone(lesson, student, timeZone, undefined, taughtBy, req.body.noShow === true);
  res.json({ student: await studentResponse(student.id, me), lesson: lesson });
}));

// The tutor can set a new password for a student who cannot sign in.
app.post("/students/:id/reset-password", wrap(async (req, res) => {
  if (!(await requireTutor(req, res))) return;
  const student = await getStudent(req.params.id);
  if (!student) return res.status(404).json({ error: "Student not found." });
  if (!student.user) return res.status(400).json({ error: student.name + " has not created an account yet." });
  const password = String(req.body.password || "");
  if (password.length < 8) return res.status(400).json({ error: "Use a password of at least 8 characters." });
  try {
    await auth.updateUser(student.user, { password: password });
  } catch (e) {
    return res.status(400).json({ error: "Could not change the password. Try again." });
  }
  res.json({ ok: true });
}));

app.post("/students/:id/package", wrap(async (req, res) => {
  if (!(await requireTutor(req, res))) return;
  const size = int(req.body.size, 1, 1000);
  if (size === null) return res.status(400).json({ error: "Package size must be at least 1." });
  const price = parseMoney(req.body.amount);
  if (!price.ok) return res.status(400).json({ error: "Price must be a number, for example 600." });
  const student = await getStudent(req.params.id);
  if (!student) return res.status(404).json({ error: "Student not found." });
  // "bought" is everything the student can still take, so leftover lessons stay counted.
  const updated = await changeCount(student.id, size, "package", cleanText(req.body.note, 200),
    (s, remaining) => ({ bought: remaining, packageSize: size }));
  const remaining = updated.remaining;
  await addPayment(updated, size, price.value, !!req.body.paid, cleanText(req.body.note, 200));
  await refreshUnpaid(updated.id);
  if (updated.user) {
    await notifyUser(updated.user, { type: "package", title: "New package added", body: "+" + size + " lessons. You now have " + lessonsLeft(remaining) + "." });
  }
  await maybeGrantReferralBonus(updated, size);
  const fresh = await getStudent(student.id);
  await generateForStudent(fresh, await appTimezone());
  await generateForStudentGroups(fresh, await appTimezone());
  res.json({ student: await studentResponse(student.id) });
}));

app.post("/students/:id/adjust", wrap(async (req, res) => {
  if (!(await requireTutor(req, res))) return;
  const remaining = int(req.body.remaining, 0, 1000);
  if (remaining === null) return res.status(400).json({ error: "Lessons left cannot be negative." });
  const student = await getStudent(req.params.id);
  if (!student) return res.status(404).json({ error: "Student not found." });
  // The tutor sets the count to a number, so the change is worked out from the value
  // stored at the moment of writing, not from the one read above.
  const updated = await changeCount(student.id, () => remaining, "adjust", cleanText(req.body.note, 200));
  if (!updated) return res.json({ student: await studentResponse(student.id) });
  if (updated.user) {
    await notifyUser(updated.user, { type: "package", title: "Your lesson count was updated", body: "You now have " + lessonsLeft(remaining) + " left." });
  }
  await generateForStudent(updated, await appTimezone());
  await generateForStudentGroups(updated, await appTimezone());
  res.json({ student: await studentResponse(student.id) });
}));

// Money on its own: a payment for a single lesson or part of a package, without adding
// any lessons to the student.
app.post("/students/:id/payment", wrap(async (req, res) => {
  if (!(await requireTutor(req, res))) return;
  const student = await getStudent(req.params.id);
  if (!student) return res.status(404).json({ error: "Student not found." });
  const price = parseMoney(req.body.amount);
  if (!price.ok) return res.status(400).json({ error: "Price must be a number, for example 600." });
  const paid = !!req.body.paid;
  const note = cleanText(req.body.note, 200) || "Payment";
  await addPayment(student, 0, price.value, paid, note);
  await refreshUnpaid(student.id);
  res.json({ ok: true });
}));

// A link and materials for a student who is not in a group.
app.post("/students/:id/materials", wrap(async (req, res) => {
  const me = await requireStaff(req, res);
  if (!me) return;
  const student = await staffStudent(me, req.params.id, res);
  if (!student) return;
  if (!teachesStudent(me, student)) {
    return res.status(403).json({ error: "Only " + student.name + "'s own teachers can do that." });
  }
  const title = cleanText(req.body.title, 120);
  const url = cleanText(req.body.url, 400);
  if (!url || !/^https?:\/\//i.test(url)) return res.status(400).json({ error: "The link must start with http:// or https://." });
  const note = cleanText(req.body.note, 300);
  const list = Array.isArray(student.materials) ? student.materials : [];
  const item = { id: randomToken(), title: title || url, url: url, note: note, createdAt: TS.now() };
  list.unshift(item);
  await db.collection("students").doc(student.id).update({ materials: list.slice(0, 30), updatedAt: TS.now() });
  if (student.user) {
    await notifyUser(student.user, { type: "material", title: "New material for you", body: item.title });
  }
  res.status(201).json({ material: item });
}));

app.delete("/students/:id/materials/:materialId", wrap(async (req, res) => {
  const me = await requireStaff(req, res);
  if (!me) return;
  const student = await staffStudent(me, req.params.id, res);
  if (!student) return;
  if (!teachesStudent(me, student)) {
    return res.status(403).json({ error: "Only " + student.name + "'s own teachers can do that." });
  }
  const list = (Array.isArray(student.materials) ? student.materials : []).filter((m) => m.id !== req.params.materialId);
  await db.collection("students").doc(student.id).update({ materials: list, updatedAt: TS.now() });
  res.json({ ok: true });
}));

// The personal video call link of a student who is not in a group.
// Cover: another teacher takes a student until a date (PLAN section 11). The owner sends the
// whole list; it replaces the old one. While an entry is active the cover teacher sees the
// student and acts on their individual lessons; the scheduler removes it when it ends.
const COVER_MAX_DAYS = 90;
const COVER_MAX_ENTRIES = 5;

// Why one cover entry cannot be used, or "" when it can. Shared by single and bulk cover.
// `from` is optional: a cover that starts later. It can be up to COVER_MAX_DAYS ahead, and the
// cover itself lasts at most COVER_MAX_DAYS from when it starts.
function coverEntryError(student, uid, until, now, from) {
  if (!uid) return "Choose who covers.";
  if (!until || until.getTime() <= now) return "The cover must end in the future.";
  const start = from && from.getTime() > now ? from.getTime() : now;
  if (from && from.getTime() >= until.getTime()) return "The cover must start before it ends.";
  if (start > now + COVER_MAX_DAYS * 86400000) return "Cover can start at most " + COVER_MAX_DAYS + " days ahead.";
  if (until.getTime() > start + COVER_MAX_DAYS * 86400000) {
    return "Cover can last " + COVER_MAX_DAYS + " days at most. For longer, make them a regular teacher instead.";
  }
  if (listHas(student.teachers, uid)) return "That person already teaches " + student.name + ".";
  return "";
}

// The start date sent with a cover entry: a Date in the future, or null for "starts now".
// A date that is missing, bad or already past means now.
function coverFrom(value, now) {
  const d = value ? toDate(value) : null;
  return d && d.getTime() > now ? d : null;
}

// A cover entry to store. Cover made by "Cover all" carries `for` (the absent teacher), so ending
// it later finds the entry even if that teacher has since left the student or group; an entry
// that stays in an edited list keeps it. `from` is kept only while it is still ahead.
function coverEntry(uid, until, previous, from) {
  const old = (Array.isArray(previous) ? previous : []).find((c) => c && c.uid === uid);
  const entry = { uid: uid, until: TS.fromDate(until) };
  if (from) entry.from = TS.fromDate(from);
  if (old && old.for) entry.for = old.for;
  return entry;
}

// A cover entry as the API sends it.
function coverOut(c) {
  const out = { uid: c.uid, until: iso(c.until) };
  if (c.from) out.from = iso(c.from);
  if (c.for) out.for = c.for;
  return out;
}

// True when an entry's start date has come but some of these students do not list the cover
// teacher yet, so the scheduler must restamp them.
function coverStarting(live, students) {
  const now = Date.now();
  return live.some((c) => {
    const from = toDate(c.from);
    return from && from.getTime() <= now && students.some((st) => !listHas(st.teacherIds, c.uid));
  });
}

// Cover with a start date that came in the last day: one reminder per cover teacher and start,
// listing every student and group it covers. The dedupe key makes it once only, even though
// the scheduler sees the same entries every hour until they end.
const COVER_START_WINDOW = 86400000;

function noteCoverStarts(live, name, bucket) {
  const now = Date.now();
  live.forEach((c) => {
    const from = toDate(c.from);
    if (!from || from.getTime() > now || from.getTime() <= now - COVER_START_WINDOW) return;
    const key = c.uid + ":" + from.getTime();
    if (!bucket[key]) bucket[key] = { uid: c.uid, from: from, until: toDate(c.until), names: [] };
    if (bucket[key].until < toDate(c.until)) bucket[key].until = toDate(c.until);
    bucket[key].names.push(name || "a student");
  });
}

// Not before this hour of the school's day, so nobody is woken at midnight when cover begins;
// a later hourly run sends it, still within the window.
const COVER_START_NOTICE_HOUR = 7;

async function sendCoverStarts(bucket, timeZone, now) {
  const hour = Number(zonedParts(now || new Date(), timeZone).hour) % 24;
  if (hour < COVER_START_NOTICE_HOUR) return;
  for (const key of Object.keys(bucket)) {
    const b = bucket[key];
    await notifyUser(b.uid, {
      type: "schedule",
      title: "Your cover starts today",
      body: "Until " + whenText(b.until, timeZone) + ": " + b.names.join(", ") + ". They are in your list now.",
      dedupeKey: "coverstart:" + key
    });
  }
}

// "Until 5 Jan" or "From 2 Jan until 5 Jan", for cover notices.
function coverWhen(from, until, timeZone) {
  return (from ? "From " + whenText(from, timeZone) + " until " : "Until ") + whenText(until, timeZone);
}

app.post("/students/:id/cover", wrap(async (req, res) => {
  const me = await requireTutor(req, res);
  if (!me) return;
  const student = await getStudent(req.params.id);
  if (!student) return res.status(404).json({ error: "Student not found." });
  const raw = Array.isArray(req.body.cover) ? req.body.cover : null;
  if (!raw) return res.status(400).json({ error: "Send the cover list." });
  if (raw.length > COVER_MAX_ENTRIES) return res.status(400).json({ error: "At most " + COVER_MAX_ENTRIES + " cover teachers at a time." });

  const now = Date.now();
  const kept = (Array.isArray(student.cover) ? student.cover : []).map((c) => c && c.uid);
  const byUid = {};
  for (const entry of raw) {
    const uid = cleanText(entry && entry.uid, 128);
    const until = toDate(entry && entry.until);
    const from = coverFrom(entry && entry.from, now);
    if (uid && listHas(student.teachers, uid) && kept.indexOf(uid) !== -1) continue; // now a permanent teacher
    const problem = coverEntryError(student, uid, until, now, from);
    if (problem) return res.status(400).json({ error: problem });
    if (!byUid[uid] || byUid[uid].until.getTime() < until.getTime()) byUid[uid] = { until: until, from: from };
  }
  const valid = await validStaffIds(Object.keys(byUid), student.orgId || me.orgId);
  if (valid.length !== Object.keys(byUid).length) return res.status(400).json({ error: "Cover must be a staff account of this school." });

  // Someone already on the list (started or not) was told before and is not told again.
  const before = liveCover(student).map((c) => c.uid);
  const cover = valid.map((uid) => coverEntry(uid, byUid[uid].until, student.cover, byUid[uid].from));
  await db.collection("students").doc(student.id).update({ cover: cover, updatedAt: TS.now() });
  await restampStudent(student.id);

  // Tell each new cover teacher which student they now have.
  const timeZone = await appTimezone();
  for (const c of cover) {
    if (before.indexOf(c.uid) !== -1) continue;
    await notifyUser(c.uid, {
      type: "schedule",
      title: "You are covering " + student.name,
      body: c.from
        ? coverWhen(c.from.toDate(), c.until.toDate(), timeZone) + ". They appear in your students list when the cover starts."
        : coverWhen(null, c.until.toDate(), timeZone) + ". They are in your students list now."
    });
  }
  res.json({ cover: cover.map(coverOut) });
}));

// Cover for a group: the substitute counts as one of the group's teachers until the entry ends,
// so they see its members and run its lessons. Same shape and limits as a student's cover.
app.post("/groups/:id/cover", wrap(async (req, res) => {
  const me = await requireTutor(req, res);
  if (!me) return;
  const group = await getGroup(req.params.id);
  if (!group) return res.status(404).json({ error: "Group not found." });
  const raw = Array.isArray(req.body.cover) ? req.body.cover : null;
  if (!raw) return res.status(400).json({ error: "Send the cover list." });
  if (raw.length > COVER_MAX_ENTRIES) return res.status(400).json({ error: "At most " + COVER_MAX_ENTRIES + " cover teachers at a time." });

  const now = Date.now();
  const label = { teachers: group.teachers, name: group.name || "this group" };
  const kept = (Array.isArray(group.cover) ? group.cover : []).map((c) => c && c.uid);
  const byUid = {};
  for (const entry of raw) {
    const uid = cleanText(entry && entry.uid, 128);
    const until = toDate(entry && entry.until);
    const from = coverFrom(entry && entry.from, now);
    if (uid && listHas(label.teachers, uid) && kept.indexOf(uid) !== -1) continue; // now a permanent teacher
    const problem = coverEntryError(label, uid, until, now, from);
    if (problem) return res.status(400).json({ error: problem });
    if (!byUid[uid] || byUid[uid].until.getTime() < until.getTime()) byUid[uid] = { until: until, from: from };
  }
  const valid = await validStaffIds(Object.keys(byUid), group.orgId || me.orgId);
  if (valid.length !== Object.keys(byUid).length) return res.status(400).json({ error: "Cover must be a staff account of this school." });

  const before = liveCover(group).map((c) => c.uid);
  const cover = valid.map((uid) => coverEntry(uid, byUid[uid].until, group.cover, byUid[uid].from));
  await db.collection("groups").doc(group.id).update({ cover: cover, updatedAt: TS.now() });
  await restampMany(Array.isArray(group.members) ? group.members : []);

  const timeZone = await appTimezone();
  for (const c of cover) {
    if (before.indexOf(c.uid) !== -1) continue;
    await notifyUser(c.uid, {
      type: "schedule",
      title: "You are covering " + (group.name || "a group"),
      body: coverWhen(c.from ? c.from.toDate() : null, c.until.toDate(), timeZone) + ". The group's lessons are yours to run then."
    });
  }
  res.json({ cover: cover.map(coverOut) });
}));

// True when an existing entry already covers from `from` (now when null) until `until`.
function coversSpan(entry, from, until) {
  const start = toDate(entry.from);
  return toDate(entry.until).getTime() >= until.getTime() && (!start || (from && start.getTime() <= from.getTime()));
}

// The substitute may already cover this student or group for some period. Their new entry for
// `from`..`until` either is already inside it ("same"), joins it into one entry when the two
// overlap or touch ("next"), or is a different period, which is left as it is ("skip").
function mergeCoverEntry(current, by, from, until, absent, now) {
  const mine = current.find((c) => c.uid === by);
  const rest = current.filter((c) => c.uid !== by);
  if (!mine) return { next: rest.concat([Object.assign(coverEntry(by, until, null, from), { for: absent })]), added: true };
  if (coversSpan(mine, from, until)) return { same: true };
  const oldStart = Math.max(msOf(mine.from), now);
  const oldEnd = msOf(mine.until);
  const newStart = from ? from.getTime() : now;
  if (newStart > oldEnd || oldStart > until.getTime()) return { skip: "already covered by them for another period" };
  const start = Math.min(oldStart, newStart);
  const end = Math.max(oldEnd, until.getTime());
  if (end - start > COVER_MAX_DAYS * 86400000) return { skip: "together with their other cover it would be longer than " + COVER_MAX_DAYS + " days" };
  const entry = coverEntry(by, new Date(end), null, start > now ? new Date(start) : null);
  entry.for = mine.for || absent;
  return { next: rest.concat([entry]) };
}

// Owners teach the students and groups that have no teachers of their own.
function hasNoTeachers(x) {
  return !(Array.isArray(x && x.teachers) && x.teachers.some((u) => typeof u === "string" && u));
}

async function isOwnerUid(uid) {
  const snap = await db.collection("users").doc(uid).get();
  return snap.exists && snap.data().role === "tutor";
}

// Cover for all of one teacher's own students at once (a teacher away for a while), or end it.
// Body: { by, until } or { by, end: true }. Covers the students whose own teachers include :uid
// and the groups whose teachers include :uid.
// Shared by the cover-all route and time off: returns { status, body }.
async function coverAll(me, absent, by, untilValue, fromValue, end) {
  if (!by) return { status: 400, body: { error: "Choose who covers." } };
  if (by === absent) return { status: 400, body: { error: "Choose someone else to cover." } };
  const until = end ? null : toDate(untilValue);
  const now = Date.now();
  const from = end ? null : coverFrom(fromValue, now);
  if (!end) {
    const problem = coverEntryError({ teachers: [], name: "" }, by, until, now, from);
    if (problem) return { status: 400, body: { error: problem } };
  }
  if (!(await validStaffIds([by], me.orgId)).length) return { status: 400, body: { error: "Cover must be a staff account of this school." } };

  // Adding: the absent teacher's own non-archived students and groups. Ending: those, archived
  // ones too, and anything still carrying cover made for this absence (`for`), even where the
  // absent teacher is no longer a teacher.
  // An owner who is away: their own students and groups are those with no teachers.
  const absentOwner = await isOwnerUid(absent);
  const teaches = (x) => listHas(x.teachers, absent) || (absentOwner && hasNoTeachers(x));
  const madeFor = (x) => (Array.isArray(x.cover) ? x.cover : []).some((c) => c && c.uid === by && c.for === absent);
  const inScope = (x) => (!me.orgId || !x.orgId || x.orgId === me.orgId) &&
    (end ? (teaches(x) || madeFor(x)) : (teaches(x) && !x.archived));
  const snap = end || absentOwner ? await db.collection("students").get()
    : await db.collection("students").where("teachers", "array-contains", absent).get();
  const students = snap.docs.map((d) => Object.assign({ id: d.id }, d.data())).filter(inScope);
  const changed = [];
  const skipped = [];
  for (const st of students) {
    const current = (Array.isArray(st.cover) ? st.cover : []).filter((c) => c && c.uid);
    let next;
    if (end) {
      next = current.filter((c) => c.uid !== by);
      if (next.length === current.length) continue;
    } else {
      if (listHas(st.teachers, by)) { skipped.push({ id: st.id, name: st.name, reason: "already their teacher" }); continue; }
      const m = mergeCoverEntry(current, by, from, until, absent, now);
      if (m.same) continue; // already covered for at least that time
      if (m.skip) { skipped.push({ id: st.id, name: st.name, reason: m.skip }); continue; }
      if (m.added && m.next.length > COVER_MAX_ENTRIES) { skipped.push({ id: st.id, name: st.name, reason: "already has " + COVER_MAX_ENTRIES + " cover teachers" }); continue; }
      next = m.next;
    }
    await db.collection("students").doc(st.id).update({ cover: next, updatedAt: TS.now() });
    await restampStudent(st.id);
    changed.push({ id: st.id, name: st.name });
  }

  const groupsSnap = end || absentOwner ? await db.collection("groups").get()
    : await db.collection("groups").where("teachers", "array-contains", absent).get();
  const groups = groupsSnap.docs.map((d) => Object.assign({ id: d.id }, d.data())).filter(inScope);
  const changedGroups = [];
  for (const g of groups) {
    const current = (Array.isArray(g.cover) ? g.cover : []).filter((c) => c && c.uid);
    let next;
    if (end) {
      next = current.filter((c) => c.uid !== by);
      if (next.length === current.length) continue;
    } else {
      if (listHas(g.teachers, by)) { skipped.push({ id: g.id, name: g.name, group: true, reason: "already teaches the group" }); continue; }
      const m = mergeCoverEntry(current, by, from, until, absent, now);
      if (m.same) continue;
      if (m.skip) { skipped.push({ id: g.id, name: g.name, group: true, reason: m.skip }); continue; }
      if (m.added && m.next.length > COVER_MAX_ENTRIES) { skipped.push({ id: g.id, name: g.name, group: true, reason: "already has " + COVER_MAX_ENTRIES + " cover teachers" }); continue; }
      next = m.next;
    }
    await db.collection("groups").doc(g.id).update({ cover: next, updatedAt: TS.now() });
    await restampMany(Array.isArray(g.members) ? g.members : []);
    changedGroups.push({ id: g.id, name: g.name || "" });
  }

  if (changed.length || changedGroups.length) {
    const timeZone = await appTimezone();
    const parts = [];
    if (changed.length) parts.push(changed.length + (changed.length === 1 ? " student" : " students"));
    if (changedGroups.length) parts.push(changedGroups.length + (changedGroups.length === 1 ? " group" : " groups"));
    const names = changed.concat(changedGroups).map((x) => x.name).join(", ");
    await notifyUser(by, end
      ? { type: "schedule", title: "Your cover has ended", body: parts.join(" and ") + " back with their teacher: " + names + "." }
      : { type: "schedule", title: "You are covering " + parts.join(" and "),
          body: coverWhen(from, until, timeZone) + ": " + names + "." });
  }
  return { status: 200, body: { changed: changed, groups: changedGroups, skipped: skipped } };
}

app.post("/tutors/:uid/cover", wrap(async (req, res) => {
  const me = await requireTutor(req, res);
  if (!me) return;
  const r = await coverAll(me, req.params.uid, cleanText(req.body.by, 128), req.body.until, req.body.from, req.body.end === true);
  res.status(r.status).json(r.body);
}));

/* time off (docs/multi-teacher/PLAN.md, "Teacher time off") */

// A teacher asks for days off (pending); the owner approves or declines. The owner can also add
// time off for anyone, approved at once. Approved time off lists the lessons it touches, warns
// about those nobody covers, and ranks who could cover them; setting cover uses cover-all for
// exactly those dates. Nothing is cancelled or moved automatically.
const TIME_OFF_MAX_DAYS = 90;
const TIME_OFF_AHEAD_DAYS = 365;
const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function dayStart(day, tz) {
  const m = DAY_RE.exec(String(day || ""));
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (d.getUTCFullYear() !== Number(m[1]) || d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) return null;
  return zonedDate(Number(m[1]), Number(m[2]), Number(m[3]), 0, 0, tz);
}

function nextDay(day) {
  const m = DAY_RE.exec(day);
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1));
  return d.toISOString().slice(0, 10);
}

function timeOffDays(t) {
  return t.firstDay === t.lastDay ? t.firstDay : t.firstDay + " to " + t.lastDay;
}

const msOf = (v) => { const d = toDate(v); return d ? d.getTime() : 0; };

// Cover on a student or group that is running at a given moment, from someone other than `absent`.
function coveredAt(x, absent, at) {
  return (Array.isArray(x && x.cover) ? x.cover : []).some((c) => c && c.uid && c.uid !== absent && msOf(c.until) > at && !(msOf(c.from) > at));
}

// The scheduled lessons in the time off that the absent teacher teaches (their own students' and
// their groups'), each marked covered or not, and every staff member ranked as cover.
async function timeOffImpact(t, staff, others) {
  const from = toDate(t.from);
  const until = toDate(t.until);
  const snap = await db.collection("lessons").where("start", ">=", TS.fromDate(from)).where("start", "<", TS.fromDate(until)).get();
  // A group session has one record per member: it is counted once.
  const seen = new Set();
  const all = snap.docs.map((d) => Object.assign({ id: d.id }, d.data()))
    .filter((l) => l.status === "scheduled" && (!t.orgId || !l.orgId || l.orgId === t.orgId))
    .filter((l) => {
      const key = l.group ? "g:" + l.group + ":" + msOf(l.start) : "s:" + l.id;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  const map = await studentsMap();
  // An owner who is away teaches the students and groups that have no teachers.
  const absentOwner = await isOwnerUid(t.uid);
  const groups = {};
  const lessons = [];
  for (const l of all) {
    let owner = null;
    if (l.group) {
      if (groups[l.group] === undefined) groups[l.group] = await getGroup(l.group);
      owner = groups[l.group];
    } else owner = map[l.student];
    if (!owner || !(listHas(owner.teachers, t.uid) || (absentOwner && hasNoTeachers(owner)))) continue;
    const at = msOf(l.start);
    const shared = !l.group && Array.isArray(owner.teachers) && owner.teachers.some((u) => u && u !== t.uid);
    lessons.push({ id: l.id, start: at, end: at + (Number(l.duration) || 60) * 60000, group: l.group || "",
      name: l.group ? (owner.name || l.groupName || "Group") : (owner.name || "Student"),
      covered: coveredAt(owner, t.uid, at) || shared });
  }
  // Who could cover: everyone else on the staff, by clashes with these lessons, then by how busy
  // they are in the period. Anyone away at the same time goes last.
  const busy = (uid, isOwnerUid) => all.filter((l) => (Array.isArray(l.teacherIds) && l.teacherIds.length ? listHas(l.teacherIds, uid) : isOwnerUid));
  const suggestions = staff.filter((u) => u.uid !== t.uid).map((u) => {
    const theirs = busy(u.uid, u.role === "tutor").filter((l) => !lessons.some((x) => x.id === l.id));
    const clashes = lessons.filter((x) => theirs.some((l) => msOf(l.start) < x.end && x.start < msOf(l.start) + (Number(l.duration) || 60) * 60000)).length;
    const away = others.some((o) => o.uid === u.uid && o.status === "approved" && msOf(o.from) < msOf(t.until) && msOf(t.from) < msOf(o.until));
    return { uid: u.uid, name: u.name || u.email || "", role: u.role, clashes: clashes, load: theirs.length, away: away };
  }).sort((a, b) => (a.away - b.away) || (a.clashes - b.clashes) || (a.load - b.load) || a.name.localeCompare(b.name));
  return { lessons: lessons, suggestions: suggestions };
}

async function orgStaff(orgId) {
  const snap = await db.collection("users").where("role", "in", ["tutor", "teacher"]).get();
  return snap.docs.map((d) => Object.assign({ uid: d.id }, d.data())).filter((u) => !orgId || !u.orgId || u.orgId === orgId);
}

function serializeTimeOff(t, names) {
  return { id: t.id, uid: t.uid, name: names[t.uid] || "", firstDay: t.firstDay, lastDay: t.lastDay, note: t.note || "",
    status: t.status, from: toDate(t.from).toISOString(), until: toDate(t.until).toISOString(),
    coverBy: t.coverBy || "", coverName: t.coverBy ? names[t.coverBy] || "" : "", createdAt: t.createdAt ? toDate(t.createdAt).toISOString() : null };
}

async function getTimeOff(me, id, res) {
  if (!id || id.indexOf("/") !== -1) { res.status(404).json({ error: "Not found." }); return null; }
  const snap = await db.collection("timeOff").doc(id).get();
  const t = snap.exists ? Object.assign({ id: snap.id }, snap.data()) : null;
  if (!t || (me.orgId && t.orgId && t.orgId !== me.orgId) || (!isOwner(me) && t.uid !== me.uid)) {
    res.status(404).json({ error: "Not found." });
    return null;
  }
  return t;
}

app.post("/time-off", wrap(async (req, res) => {
  const me = await requireStaff(req, res);
  if (!me) return;
  const owner = isOwner(me);
  const uid = owner && req.body.uid ? cleanText(req.body.uid, 128) : me.uid;
  if (uid !== me.uid && !(await validStaffIds([uid], me.orgId)).length) return res.status(404).json({ error: "Choose a teacher of this school." });
  const tz = await appTimezone();
  const firstDay = String(req.body.firstDay || "");
  const lastDay = String(req.body.lastDay || firstDay);
  const from = dayStart(firstDay, tz);
  const lastStart = dayStart(lastDay, tz);
  if (!from || !lastStart) return res.status(400).json({ error: "Choose the first and last day." });
  if (lastStart < from) return res.status(400).json({ error: "The last day cannot be before the first day." });
  const until = dayStart(nextDay(lastDay), tz);
  const now = Date.now();
  if (until.getTime() <= now) return res.status(400).json({ error: "Those days have already passed." });
  if (from.getTime() > now + TIME_OFF_AHEAD_DAYS * 86400000) return res.status(400).json({ error: "Time off can be asked for up to a year ahead." });
  if (until.getTime() - from.getTime() > TIME_OFF_MAX_DAYS * 86400000 + 3600000) {
    return res.status(400).json({ error: "Time off can be at most " + TIME_OFF_MAX_DAYS + " days at once." });
  }
  const mine = await db.collection("timeOff").where("uid", "==", uid).get();
  const clash = mine.docs.map((d) => d.data()).find((o) => (o.status === "pending" || o.status === "approved") && msOf(o.from) < until.getTime() && from.getTime() < msOf(o.until));
  if (clash) return res.status(400).json({ error: "There is already time off for " + timeOffDays(clash) + " that overlaps these days." });

  const status = owner ? "approved" : "pending";
  const doc = { uid: uid, orgId: me.orgId || "", firstDay: firstDay, lastDay: lastDay, from: TS.fromDate(from), until: TS.fromDate(until),
    note: cleanText(req.body.note, 200), status: status, createdAt: TS.now(), createdBy: me.uid, coverBy: "" };
  const ref = await db.collection("timeOff").add(doc);
  if (!owner) {
    const impact = await timeOffImpact(Object.assign({ id: ref.id }, doc), [], []);
    const n = impact.lessons.length;
    await notifyOwners({ type: "timeoff", title: (me.name || "A teacher") + " asked for time off",
      body: timeOffDays(doc) + " · " + n + (n === 1 ? " lesson" : " lessons") + (doc.note ? " · " + doc.note : ""),
      dedupeKey: "timeoff:" + ref.id }, me.orgId);
  } else if (uid !== me.uid) {
    await notifyUser(uid, { type: "timeoff", title: "Time off added: " + timeOffDays(doc), body: doc.note || "", dedupeKey: "timeoff-added:" + ref.id });
  }
  res.json({ ok: true, id: ref.id, status: status });
}));

// The owner: every current and coming time off of the school, with the lessons it touches and
// cover suggestions. A teacher: their own, with how many lessons and who covers.
app.get("/time-off", wrap(async (req, res) => {
  const me = await requireStaff(req, res);
  if (!me) return;
  const owner = isOwner(me);
  const staff = await orgStaff(me.orgId);
  const names = {};
  staff.forEach((u) => { names[u.uid] = u.name || u.email || ""; });
  const snap = owner ? await db.collection("timeOff").get() : await db.collection("timeOff").where("uid", "==", me.uid).get();
  const recent = Date.now() - 7 * 86400000;
  const all = snap.docs.map((d) => Object.assign({ id: d.id }, d.data()))
    .filter((t) => (!me.orgId || !t.orgId || t.orgId === me.orgId) && msOf(t.until) > recent);
  const shown = all.filter((t) => (owner ? t.status === "pending" || t.status === "approved" : t.status !== "withdrawn"))
    .sort((a, b) => msOf(a.from) - msOf(b.from));
  const items = [];
  for (const t of shown) {
    const out = serializeTimeOff(t, names);
    if (t.status === "pending" || t.status === "approved") {
      const impact = await timeOffImpact(t, owner ? staff : [], all);
      out.lessons = impact.lessons.length;
      out.uncovered = impact.lessons.filter((l) => !l.covered).length;
      if (owner) {
        out.uncoveredLessons = impact.lessons.filter((l) => !l.covered).slice(0, 20)
          .map((l) => ({ id: l.id, name: l.name, group: !!l.group, start: new Date(l.start).toISOString() }));
        out.suggestions = impact.suggestions;
      }
    }
    items.push(out);
  }
  res.json({ items: items });
}));

app.post("/time-off/:id/decide", wrap(async (req, res) => {
  const me = await requireTutor(req, res);
  if (!me) return;
  const t = await getTimeOff(me, req.params.id, res);
  if (!t) return;
  if (t.status !== "pending") return res.status(400).json({ error: "This time off was already answered." });
  const approve = req.body.approve === true;
  await db.collection("timeOff").doc(t.id).update({ status: approve ? "approved" : "declined", decidedAt: TS.now(), decidedBy: me.uid });
  await notifyUser(t.uid, { type: "timeoff", title: "Time off " + (approve ? "approved" : "declined") + ": " + timeOffDays(t),
    body: approve ? "The owner will arrange cover for your lessons." : "Talk to the owner if you still need these days.", dedupeKey: "timeoff-decided:" + t.id });
  res.json({ ok: true });
}));

// A teacher withdraws their own request while it is pending; the owner can cancel any time off.
// Cover already set stays until the owner ends it.
app.post("/time-off/:id/cancel", wrap(async (req, res) => {
  const me = await requireStaff(req, res);
  if (!me) return;
  const t = await getTimeOff(me, req.params.id, res);
  if (!t) return;
  const owner = isOwner(me);
  if (!owner && t.status !== "pending") return res.status(400).json({ error: "Approved time off can only be changed by the owner." });
  if (t.status !== "pending" && t.status !== "approved") return res.status(400).json({ error: "This time off is already closed." });
  await db.collection("timeOff").doc(t.id).update({ status: owner ? "cancelled" : "withdrawn", decidedAt: TS.now(), decidedBy: me.uid });
  if (owner && t.uid !== me.uid) {
    await notifyUser(t.uid, { type: "timeoff", title: "Time off cancelled: " + timeOffDays(t), body: "", dedupeKey: "timeoff-cancelled:" + t.id });
  } else if (!owner) {
    await notifyOwners({ type: "timeoff", title: (me.name || "A teacher") + " withdrew a time off request", body: timeOffDays(t), dedupeKey: "timeoff-withdrawn:" + t.id }, me.orgId);
  }
  res.json({ ok: true, coverBy: t.coverBy || "" });
}));

// Cover for the whole time off: cover-all from the first day to the end of the last day.
app.post("/time-off/:id/cover", wrap(async (req, res) => {
  const me = await requireTutor(req, res);
  if (!me) return;
  const t = await getTimeOff(me, req.params.id, res);
  if (!t) return;
  if (t.status !== "approved") return res.status(400).json({ error: "Approve the time off first." });
  const by = cleanText(req.body.by, 128);
  const r = await coverAll(me, t.uid, by, toDate(t.until).toISOString(), toDate(t.from).toISOString(), false);
  if (r.status === 200) await db.collection("timeOff").doc(t.id).update({ coverBy: by, updatedAt: TS.now() });
  res.status(r.status).json(r.body);
}));

// Hourly: approved time off starting within two days that still has lessons nobody covers
// warns the owners once.
async function warnUncoveredTimeOff() {
  const now = Date.now();
  const snap = await db.collection("timeOff").where("status", "==", "approved").get();
  for (const d of snap.docs) {
    const t = Object.assign({ id: d.id }, d.data());
    if (msOf(t.from) > now + 2 * 86400000 || msOf(t.until) <= now) continue;
    const impact = await timeOffImpact(t, [], []);
    const n = impact.lessons.filter((l) => !l.covered).length;
    if (!n) continue;
    const who = await db.collection("users").doc(t.uid).get();
    const name = who.exists ? who.data().name || "A teacher" : "A teacher";
    await notifyOwners({ type: "timeoff", title: n + (n === 1 ? " lesson" : " lessons") + " not covered during " + name + "'s time off",
      body: timeOffDays(t) + ". Set cover in the Inbox.", dedupeKey: "timeoff-uncovered:" + t.id }, t.orgId);
  }
}

app.post("/students/:id/link", wrap(async (req, res) => {
  const me = await requireStaff(req, res);
  if (!me) return;
  const student = await staffStudent(me, req.params.id, res);
  if (!student) return;
  if (!teachesStudent(me, student)) {
    return res.status(403).json({ error: "Only " + student.name + "'s own teachers can do that." });
  }
  const url = cleanText(req.body.callUrl, 400);
  if (url && !/^https?:\/\//i.test(url)) return res.status(400).json({ error: "The link must start with http:// or https://." });
  await db.collection("students").doc(student.id).update({ callUrl: url, updatedAt: TS.now() });
  res.json({ ok: true });
}));

app.post("/students/:id/notify", wrap(async (req, res) => {
  const me = await requireStaff(req, res);
  if (!me) return;
  const title = cleanText(req.body.title, 120);
  const text = cleanText(req.body.body, 300);
  if (!title) return res.status(400).json({ error: "Write a short message first." });
  const student = await staffStudent(me, req.params.id, res);
  if (!student) return;
  if (!teachesStudent(me, student)) {
    return res.status(403).json({ error: "Only " + student.name + "'s own teachers can do that." });
  }
  if (!student.user) return res.status(400).json({ error: student.name + " has not created an account yet." });
  const result = await notifyUser(student.user, { type: "schedule", title: title, body: text });
  res.json({ ok: true, pushed: result ? result.sent : 0 });
}));

/* lessons */

app.post("/lessons", wrap(async (req, res) => {
  const me = await requireStaff(req, res);
  if (!me) return;
  const student = await staffStudent(me, cleanText(req.body.studentId, 60), res);
  if (!student) return;
  if (!teachesStudent(me, student)) {
    return res.status(403).json({ error: "Only " + student.name + "'s own teachers can add lessons." });
  }
  if (!isOwner(me) && req.body.alreadyCounted) {
    return res.status(403).json({ error: "Only the owner can add a lesson that was already counted in the package." });
  }
  const start = toDate(req.body.start);
  if (!start) return res.status(400).json({ error: "Choose a date and time." });
  const duration = int(req.body.duration, 10, 240) || 60;

  // A lesson the student already had before the package was set up. It is on
  // the schedule for the record, but marking it done must not take a second
  // lesson off the package.
  const alreadyCounted = !!req.body.alreadyCounted;
  if (alreadyCounted && start.getTime() > Date.now()) {
    return res.status(400).json({ error: "Only a lesson that already happened can be counted in the package." });
  }

  // Do not stack a second lesson on a time the student already has.
  const existing = await db.collection("lessons")
    .where("student", "==", student.id)
    .where("status", "==", "scheduled")
    .get();
  const clash = existing.docs.find((d) => {
    const t = d.data().start;
    return t && typeof t.toDate === "function" && t.toDate().getTime() === start.getTime();
  });
  if (clash) return res.status(409).json({ error: student.name + " already has a lesson on that date at that time." });

  // The tutor cannot teach two students at the same time.
  if (!req.body.allowClash) {
    const busy = await lessonClash(start, student.id, (student.teachers || []).concat(activeCover(student)));
    if (busy.length) {
      return res.status(409).json({ clash: true, error: clashText(busy, whenText(start, await appTimezone())) });
    }
  }

  const ref = await db.collection("lessons").add(Object.assign({
    student: student.id,
    user: student.user || "",
    source: "manual",
    start: TS.fromDate(start),
    duration: duration,
    status: "scheduled",
    note: cleanText(req.body.note, 300),
    alreadyCounted: alreadyCounted,
    requestType: "",
    requestStart: null,
    requestNote: "",
    requestStatus: "",
    createdAt: TS.now(),
    updatedAt: TS.now()
  }, accessFields(student)));
  if (student.user) {
    await notifyUser(student.user, { type: "schedule", title: "New lesson scheduled", body: whenText(start, await appTimezone()) });
  }
  res.status(201).json({ lesson: serialize(await ref.get()) });
}));

app.patch("/lessons/:id", wrap(async (req, res) => {
  const me = await requireStaff(req, res);
  if (!me) return;
  const allowed = await staffLesson(me, req.params.id, res);
  if (!allowed) return;
  // A teacher's form may echo the flag back unchanged; only a change is refused.
  if (!isOwner(me) && req.body.alreadyCounted !== undefined && !!req.body.alreadyCounted !== !!allowed.alreadyCounted) {
    return res.status(403).json({ error: "Only the owner can change how a lesson counts in the package." });
  }
  const patch = { updatedAt: TS.now() };
  let newStart = null;
  if (req.body.start !== undefined) {
    const start = toDate(req.body.start);
    if (!start) return res.status(400).json({ error: "Choose a valid date and time." });
    patch.start = TS.fromDate(start);
    patch.responsible = FieldValue.delete();
    newStart = start;
  }
  if (req.body.duration !== undefined) patch.duration = int(req.body.duration, 10, 240) || 60;
  if (req.body.note !== undefined) patch.note = cleanText(req.body.note, 300);
  if (req.body.status !== undefined) {
    if (["scheduled", "done", "cancelled"].indexOf(req.body.status) === -1) return res.status(400).json({ error: "Unknown status." });
    patch.status = req.body.status;
  }
  // Who is paid for it: the owner may name them; otherwise the usual rule when it becomes done.
  const chosen = await chosenTeacher(me, req.body.taughtBy);
  if (chosen === null) return res.status(400).json({ error: "Choose a teacher of this school." });
  const fallbackTeacher = await lessonTeacher(me, allowed, allowed.student ? await getStudent(allowed.student) : null);
  const timeZone = await appTimezone();

  // The lesson and its student's count are read and written in one transaction, so
  // the count follows the lesson as it is stored now, not as it was a moment ago.
  const lessonRef = db.collection("lessons").doc(req.params.id);
  const historyRef = db.collection("history").doc();
  const lesson = await db.runTransaction(async (tx) => {
    const lSnap = await tx.get(lessonRef);
    if (!lSnap.exists) throw new Refused("Lesson not found.", 404);
    const current = Object.assign({ id: lSnap.id }, lSnap.data());
    const ownerRef = current.student ? db.collection("students").doc(current.student) : null;
    const oSnap = ownerRef ? await tx.get(ownerRef) : null;

    const change = Object.assign({}, patch);
    const flagged = req.body.alreadyCounted === undefined ? !!current.alreadyCounted : !!req.body.alreadyCounted;
    if (flagged !== !!current.alreadyCounted) change.alreadyCounted = flagged;
    if ((change.status || current.status) === "done") {
      if (chosen !== undefined) change.taughtBy = chosen;
      else if (current.status !== "done") change.taughtBy = fallbackTeacher;
      if (req.body.noShow !== undefined) change.noShow = req.body.noShow === true ? true : FieldValue.delete();
      if (req.body.noShow === false) change.lateCancel = FieldValue.delete();
    } else if (current.status === "done") {
      change.taughtBy = FieldValue.delete();
      change.noShow = FieldValue.delete();
      change.lateCancel = FieldValue.delete();
    }
    tx.update(lessonRef, change);

    // The package pays for a lesson that is done and was not already counted, so the
    // count follows the lesson when its status or its flag changes. A cancelled
    // lesson never changes the count: the student keeps the credit.
    const newStatus = change.status || current.status;
    const statusSwap = (current.status === "done" && newStatus === "scheduled") ||
      (current.status === "scheduled" && newStatus === "done");
    const flagSwap = flagged !== !!current.alreadyCounted;
    const wasCharged = current.status === "done" && !current.alreadyCounted;
    const isCharged = newStatus === "done" && !flagged;
    if ((statusSwap || (flagSwap && current.status === "done")) && wasCharged !== isCharged && oSnap && oSnap.exists) {
      const owner = oSnap.data();
      const before = Number(owner.remaining || 0);
      const left = Math.max(0, before + (isCharged ? -1 : 1));
      tx.update(ownerRef, { remaining: left, updatedAt: TS.now() });
      tx.set(historyRef, historyData(current.student, owner, isCharged ? "lesson" : "undo", left - before, left,
        (current.groupName ? "Group lesson on " : "Lesson on ") + whenText(current.start, timeZone) +
        (flagged ? " (already counted in the package)" : "") + (isCharged ? "" : " put back")));
    }
    return current;
  });
  const oldStart = toDate(lesson.start);

  // A weekly or group time that is given up must not be filled in again by the scheduler.
  const recurring = fromRecurringTime(lesson);
  const groupId = lesson.source === "group" ? lesson.group : "";
  if (recurring && oldStart && oldStart.getTime() > Date.now()) {
    const moved = !!newStart && newStart.getTime() !== oldStart.getTime();
    if (moved) await addSkip(lesson.student, oldStart, "Lesson moved", groupId);
    if (patch.status === "cancelled") {
      await addSkip(lesson.student, oldStart, "Lesson cancelled", groupId);
      if (moved) await addSkip(lesson.student, newStart, "Lesson cancelled", groupId);
    }
    if (patch.status === "scheduled" && lesson.status === "cancelled") {
      await removeSkip(lesson.student, newStart || oldStart);
    }
  }
  const updated = await getLesson(lesson.id);
  const student = await getStudent(lesson.student);
  const target = lesson.user || (student && student.user);
  if (target) {
    const moved = patch.start !== undefined || patch.status !== undefined;
    await notifyUser(target, {
      type: "schedule",
      title: moved ? "A lesson was updated" : "Lesson note updated",
      body: whenText(updated.start, await appTimezone()) + (updated.status === "cancelled" ? " — cancelled" : "")
    });
  }
  res.json({ lesson: serialize(await db.collection("lessons").doc(lesson.id).get()) });
}));

app.delete("/lessons/:id", wrap(async (req, res) => {
  if (!(await requireTutor(req, res))) return;
  const lesson = await getLesson(req.params.id);
  if (!lesson) return res.status(404).json({ error: "Lesson not found." });
  if (fromRecurringTime(lesson)) {
    const start = toDate(lesson.start);
    if (start && start.getTime() > Date.now()) {
      await addSkip(lesson.student, start, "Lesson deleted", lesson.source === "group" ? lesson.group : "");
    }
  }
  await db.collection("lessons").doc(lesson.id).delete();
  const student = await getStudent(lesson.student);
  const target = lesson.user || (student && student.user);
  if (target) {
    await notifyUser(target, { type: "schedule", title: "A lesson was removed", body: whenText(lesson.start, await appTimezone()) });
  }
  res.json({ ok: true });
}));

app.post("/lessons/:id/request", wrap(async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;
  const lesson = await getLesson(req.params.id);
  if (!lesson) return res.status(404).json({ error: "Lesson not found." });
  const student = await getStudent(lesson.student);
  const owns = lesson.user === user.uid || (student && student.user === user.uid);
  if (!owns && user.role !== "tutor") return res.status(403).json({ error: "That lesson is not yours." });
  if (lesson.group) return res.status(400).json({ error: "Group lessons are changed by your tutor. Use \"I can't attend\" to let them know." });
  if (lesson.status !== "scheduled") return res.status(400).json({ error: "Only upcoming lessons can be changed." });
  if (toDate(lesson.start) <= new Date()) return res.status(400).json({ error: "That lesson has already started." });

  const type = req.body.type === "cancel" ? "cancel" : "reschedule";
  const patch = { requestType: type, requestNote: cleanText(req.body.note, 300), requestStatus: "pending", updatedAt: TS.now() };
  // A cancellation asked for inside the cut-off counts as a used lesson when approved (unless waived).
  const cutoff = (await appSettings()).lateCancelHours;
  patch.requestLate = type === "cancel" && cutoff > 0 && toDate(lesson.start).getTime() - Date.now() < cutoff * 3600000;
  if (type === "reschedule") {
    const start = toDate(req.body.start);
    if (!start) return res.status(400).json({ error: "Choose the new date and time." });
    if (start <= new Date()) return res.status(400).json({ error: "Choose a time in the future." });
    patch.requestStart = TS.fromDate(start);
  }
  await db.collection("lessons").doc(lesson.id).update(patch);

  const timeZone = await appTimezone();
  const who = student ? student.name : "A student";
  // The student cannot see the tutor's other lessons, so the request is accepted
  // either way; the tutor is told about a clash here and asked again on approval.
  const busy = type === "reschedule" ? await lessonClash(toDate(patch.requestStart), lesson.student, studentTeachers(student)) : [];
  await notifyStaff(student, {
    type: "request",
    title: who + (type === "cancel" ? (patch.requestLate ? " asked to cancel a lesson late" : " asked to cancel a lesson") : " asked to move a lesson"),
    body: whenText(lesson.start, timeZone) + (patch.requestLate ? " (less than " + cutoff + " hours before: it counts as used if you approve)" : "") +
      (type === "reschedule" && patch.requestStart ? " → " + whenText(patch.requestStart, timeZone) : "") +
      (busy.length ? " (clashes with " + busy.join(", ") + ")" : "") +
      (patch.requestNote ? " — " + patch.requestNote : "")
  });
  res.json({ lesson: serialize(await db.collection("lessons").doc(lesson.id).get()) });
}));

// A student (or the tutor) can take back a request that has not been answered yet.
app.post("/lessons/:id/withdraw", wrap(async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;
  const lesson = await getLesson(req.params.id);
  if (!lesson) return res.status(404).json({ error: "Lesson not found." });
  const student = await getStudent(lesson.student);
  const owns = lesson.user === user.uid || (student && student.user === user.uid);
  if (!owns && user.role !== "tutor") return res.status(403).json({ error: "That lesson is not yours." });
  if (lesson.group) return res.status(400).json({ error: "Group lessons are changed by your tutor." });
  if (lesson.requestStatus !== "pending") return res.status(400).json({ error: "There is no open request for this lesson." });

  await db.collection("lessons").doc(lesson.id).update({
    requestType: "", requestStart: null, requestNote: "", requestStatus: "", requestLate: false, updatedAt: TS.now()
  });

  await notifyStaff(student, {
    type: "request",
    title: (student ? student.name : "A student") + " took back their request",
    body: whenText(lesson.start, await appTimezone())
  });
  res.json({ lesson: serialize(await db.collection("lessons").doc(lesson.id).get()) });
}));

app.post("/lessons/:id/decision", wrap(async (req, res) => {
  const me = await requireStaff(req, res);
  if (!me) return;
  const lesson = await staffLesson(me, req.params.id, res);
  if (!lesson) return;
  if (lesson.requestStatus !== "pending") return res.status(400).json({ error: "There is no open request for this lesson." });

  const approve = !!req.body.approve;
  // Moving to a time the tutor already teaches at needs a second yes.
  if (approve && lesson.requestType === "reschedule" && lesson.requestStart && !req.body.allowClash) {
    const newStart = toDate(lesson.requestStart);
    const busy = await lessonClash(newStart, lesson.student, studentTeachers(await getStudent(lesson.student)));
    if (busy.length) {
      return res.status(409).json({ clash: true, error: clashText(busy, whenText(newStart, await appTimezone())) });
    }
  }
  const student = await getStudent(lesson.student);
  const target = lesson.user || (student && student.user);

  // A late cancellation that is approved and not waived: recorded as used (done, no-show,
  // late) instead of cancelled. markLessonDone tells the student.
  if (approve && lesson.requestType === "cancel" && lesson.requestLate && req.body.waive !== true) {
    if (!student) return res.status(404).json({ error: "Student not found." });
    const timeZone = await appTimezone();
    try {
      await markLessonDone(lesson, student, timeZone, undefined, await lessonTeacher(me, lesson, student), "late");
    } catch (e) {
      if (e instanceof Refused && e.code === "no-lessons") {
        return res.status(400).json({ error: student.name + " has no lessons left to use. Waive it, or add a package first." });
      }
      throw e;
    }
    await db.collection("lessons").doc(lesson.id).update({ requestStatus: "approved", updatedAt: TS.now() });
    return res.json({ lesson: serialize(await db.collection("lessons").doc(lesson.id).get()), late: true });
  }
  const patch = { requestStatus: approve ? "approved" : "declined", updatedAt: TS.now() };
  if (approve && lesson.requestLate) patch.lateWaived = true;
  if (approve && lesson.requestType === "reschedule" && lesson.requestStart) {
    patch.start = lesson.requestStart;
    patch.responsible = FieldValue.delete();
  }
  if (approve && lesson.requestType === "cancel") patch.status = "cancelled";
  await db.collection("lessons").doc(lesson.id).update(patch);
  const updated = await getLesson(lesson.id);

  // The weekly time that was given up must not come back a minute later.
  if (approve && fromRecurringTime(lesson) && lesson.source !== "group") {
    const oldStart = toDate(lesson.start);
    if (oldStart && oldStart.getTime() > Date.now()) {
      if (lesson.requestType === "cancel") await addSkip(lesson.student, oldStart, "Cancel approved");
      if (lesson.requestType === "reschedule" && lesson.requestStart) await addSkip(lesson.student, oldStart, "Move approved");
    }
  }

  if (target) {
    const start = toDate(updated.start);
    await notifyUser(target, {
      type: "decision",
      title: approve ? "Your request was approved" : "Your request was declined",
      body: approve
        ? (lesson.requestType === "cancel" ? "The lesson is cancelled." : "New time: " + whenText(start, await appTimezone()))
        : "The lesson stays on " + whenText(start, await appTimezone()) + "."
    });
  }
  res.json({ lesson: serialize(await db.collection("lessons").doc(lesson.id).get()) });
}));

// Every lesson of a day that has already happened, marked done in one go.
app.post("/day/done", wrap(async (req, res) => {
  const me = await requireStaff(req, res);
  if (!me) return;
  const day = parseDay(req.body.date);
  if (!day) return res.status(400).json({ error: "Choose a date." });
  const timeZone = await appTimezone();
  const win = dayWindow(day, timeZone);
  const snap = await db.collection("lessons")
    .where("status", "==", "scheduled")
    .where("start", ">=", TS.fromDate(win.from))
    .where("start", "<=", TS.fromDate(win.to))
    .orderBy("start")
    .get();
  const now = Date.now();
  let done = 0;
  let skipped = 0;
  const names = [];
  for (const doc of snap.docs) {
    const lesson = Object.assign({ id: doc.id }, doc.data());
    const start = toDate(lesson.start);
    if (!start || start.getTime() > now) continue; // only what has already happened
    if (!(await canActOnLesson(me, lesson))) continue; // a teacher marks only their own lessons
    const student = await getStudent(lesson.student);
    if (!student) { skipped++; continue; }
    // A lesson that was already counted in the package does not use a lesson up; an
    // empty package, or a lesson marked done meanwhile, is checked in the transaction.
    try {
      await markLessonDone(lesson, student, timeZone, "day:" + dayKey(day), await lessonTeacher(me, lesson, student));
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      if (e.code !== "not-scheduled") skipped++;
      continue;
    }
    done += 1;
    names.push(student.name);
  }
  res.json({ ok: true, done: done, skipped: skipped, names: names });
}));

// Puts back the lessons that were marked done for a whole day in one go.
app.post("/day/undo", wrap(async (req, res) => {
  const me = await requireStaff(req, res);
  if (!me) return;
  const day = parseDay(req.body.date);
  if (!day) return res.status(400).json({ error: "Choose a date." });
  const timeZone = await appTimezone();
  const win = dayWindow(day, timeZone);
  const marker = "day:" + dayKey(day);
  const snap = await db.collection("lessons")
    .where("status", "==", "done")
    .where("start", ">=", TS.fromDate(win.from))
    .where("start", "<=", TS.fromDate(win.to))
    .orderBy("start")
    .get();
  let putBack = 0;
  const names = [];
  for (const doc of snap.docs) {
    const lesson = Object.assign({ id: doc.id }, doc.data());
    if (lesson.markedByDay !== marker) continue;
    if (!(await canActOnLesson(me, lesson))) continue;
    const student = await getStudent(lesson.student);
    if (!student) continue;
    try {
      await undoLessonDone(lesson, student, timeZone);
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      continue; // already put back by another request
    }
    putBack += 1;
    names.push(student.name);
  }
  res.json({ ok: true, putBack: putBack, names: names });
}));

async function studentByReferralCode(code) {
  const snap = await db.collection("students").where("referralCode", "==", code).limit(1).get();
  return snap.empty ? null : Object.assign({ id: snap.docs[0].id }, snap.docs[0].data());
}

// The free lesson is only earned when the referred student buys a package of at least
// this many lessons.
const REFERRAL_MIN_PACKAGE = 10;

async function ensureReferralCode(student) {
  if (student.referralCode) return student.referralCode;
  const code = randomToken();
  await db.collection("students").doc(student.id).update({ referralCode: code, updatedAt: TS.now() });
  return code;
}

// How many packages a student has bought. Each one unlocks one referral bonus.
async function packagesBought(studentId) {
  const snap = await db.collection("history").where("student", "==", studentId).get();
  return snap.docs.filter((d) => d.data().type === "package" || d.data().type === "start").length;
}

async function bonusesGiven(referrerId) {
  const snap = await db.collection("referrals").where("referrer", "==", referrerId).get();
  return snap.docs.filter((d) => d.data().bonus === true).length;
}

// A student who came through a friend's link gets a free lesson, and so does the friend.
// The bonus is only given with the new student's first package, and only while the friend
// still has a free slot for the package they bought. That stops anyone farming lessons.
async function maybeGrantReferralBonus(student, size) {
  if (!student) return null;
  // The free lesson is only earned when the referred student buys a package of at least
  // ten lessons. A smaller package leaves the referral waiting for a bigger one.
  if (Number(size) < REFERRAL_MIN_PACKAGE) return null;
  const refSnap = await db.collection("referrals").where("newStudent", "==", student.id).get();
  for (const doc of refSnap.docs) {
    const ref = doc.data();
    if (ref.bonus === true) continue;
    const referrer = await getStudent(ref.referrer);
    if (!referrer) continue;
    const slots = (await packagesBought(referrer.id)) - (await bonusesGiven(referrer.id));
    if (slots <= 0) {
      await doc.ref.update({ skipped: true, note: "This student has already used their bonus for the package they bought." });
      await notifyOwners({ type: "referral", title: "No referral bonus left", body: referrer.name + " has already used their bonus for this package." }, referrer.orgId);
      continue;
    }
    // The bonus is claimed and both counts raised in one transaction, so two packages
    // added at the same moment cannot both pay out the same referral.
    const note = "Free lesson for a friend who bought a package of " + size + " lessons";
    const people = [student.id, referrer.id];
    const given = await db.runTransaction(async (tx) => {
      const refNow = await tx.get(doc.ref);
      if (!refNow.exists || refNow.data().bonus === true) return false;
      const snaps = await Promise.all(people.map((id) => tx.get(db.collection("students").doc(id))));
      if (snaps.some((sn) => !sn.exists)) return false;
      snaps.forEach((sn) => {
        const s = sn.data();
        const remaining = Number(s.remaining || 0) + 1;
        tx.update(sn.ref, { remaining: remaining, bought: Number(s.bought || 0) + 1, updatedAt: TS.now() });
        tx.set(db.collection("history").doc(), historyData(sn.id, s, "referral", 1, remaining, note));
      });
      tx.update(doc.ref, { bonus: true, bonusAt: TS.now() });
      return true;
    });
    if (!given) continue;
    for (const s of [student, referrer]) {
      if (s.user) {
        await notifyUser(s.user, { type: "referral", title: "You have been given a free lesson", body: "Your friend bought a package of " + size + " lessons, so a free lesson was added to your package." });
      }
    }
    return true;
  }
  return null;
}
/* ---------- groups ---------- */

app.get("/groups", wrap(async (req, res) => {
  const me = await requireStaff(req, res);
  if (!me) return;
  const [groupsSnap, map] = await Promise.all([db.collection("groups").get(), studentsMap()]);
  // A teacher gets the groups they teach and the groups of the students they can see.
  // Classmates they cannot see are listed by name only, and nobody but the owner gets "unpaid".
  const visible = groupsSnap.docs.filter((d) => {
    if (isOwner(me)) return true;
    const g = Object.assign({ id: d.id }, d.data());
    return teachesGroup(me, g) || (Array.isArray(g.members) ? g.members : []).some((id) => canSeeStudent(me, map[id]));
  });
  const groups = visible.map((d) => {
    const g = serializeGroup(d);
    g.teaching = teachesGroup(me, Object.assign({ id: d.id }, d.data()));
    g.memberDetails = (Array.isArray(g.members) ? g.members : []).map((id) => {
      const s = map[id];
      if (!s) return null;
      if (!canSeeStudent(me, s)) return { id: s.id, name: s.name, limited: true };
      if (!isOwner(me)) {
        return { id: s.id, name: s.name, remaining: Number(s.remaining || 0), bought: Number(s.bought || 0),
          paused: !!s.paused, hasAccount: !!s.user };
      }
      return {
        id: s.id,
        name: s.name,
        remaining: Number(s.remaining || 0),
        bought: Number(s.bought || 0),
        paused: !!s.paused,
        unpaid: s.unpaid === true,
        hasAccount: !!s.user
      };
    }).filter(Boolean);
    return g;
  });
  if (isOwner(me)) {
    const waiting = {};
    (await db.collection("groupWaitlist").get()).docs.forEach((d) => {
      const w = d.data();
      if (me.orgId && w.orgId && w.orgId !== me.orgId) return;
      waiting[w.groupId] = (waiting[w.groupId] || 0) + 1;
    });
    groups.forEach((g) => { g.waiting = waiting[g.id] || 0; });
  }
  groups.sort((a, b) => a.name.localeCompare(b.name));
  res.json({ groups: groups });
}));

app.post("/groups", wrap(async (req, res) => {
  const me = await requireTutor(req, res);
  if (!me) return;
  const groupTeachers = await validStaffIds(req.body.teachers, me.orgId);
  const parsed = readGroupBody(req.body);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const members = await validMemberIds(req.body.members);
  if (parsed.value.maxSize && members.length > parsed.value.maxSize) {
    return res.status(400).json({ error: "That is more students than the maximum size of this group." });
  }
  if (!req.body.allowClash) {
    for (const slot of parsed.value.slots || []) {
      const names = await weeklyClash(slot.day, slot.time, { members: members, teachers: groupTeachers });
      if (names.length) {
        return res.status(409).json({ clash: true, error: clashText(names, DAY_NAMES[Number(slot.day)] + " " + slot.time) });
      }
    }
  }
  const ref = await db.collection("groups").add(Object.assign({ members: members, teachers: groupTeachers, createdAt: TS.now(), updatedAt: TS.now() }, parsed.value, orgField(me)));
  const group = await getGroup(ref.id);
  const map = await studentsMap();
  await generateForGroup(group, map, await appTimezone());
  await restampMany(members);
  for (const id of members) {
    const student = map[id];
    if (student && student.user) {
      await notifyUser(student.user, { type: "group", title: "You joined " + group.name, body: "Your group lessons are now on your schedule." });
    }
  }
  res.status(201).json({ group: serializeGroup(await ref.get()) });
}));

// Members are changed through the member endpoints, so a simple save never drops anyone.
app.patch("/groups/:id", wrap(async (req, res) => {
  const me = await requireTutor(req, res);
  if (!me) return;
  const current = await getGroup(req.params.id);
  if (!current) return res.status(404).json({ error: "Group not found." });

  const parsed = readGroupBody(Object.assign({}, current, req.body));
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const next = parsed.value;
  const slotsChanged = JSON.stringify(current.slots || []) !== JSON.stringify(next.slots);
  const nameChanged = current.name !== next.name;
  const callChanged = (current.callUrl || "") !== (next.callUrl || "");
  if (slotsChanged && !req.body.allowClash) {
    for (const slot of next.slots || []) {
      const names = await weeklyClash(slot.day, slot.time, { groupId: current.id, members: Array.isArray(current.members) ? current.members : [],
        teachers: req.body.teachers !== undefined ? await validStaffIds(req.body.teachers, current.orgId || me.orgId) : current.teachers });
      if (names.length) {
        return res.status(409).json({ clash: true, error: clashText(names, DAY_NAMES[Number(slot.day)] + " " + slot.time) });
      }
    }
  }

  let teachersChanged = false;
  if (req.body.teachers !== undefined) {
    const teachers = await validStaffIds(req.body.teachers, current.orgId || me.orgId);
    if (teachers.join() !== (current.teachers || []).join()) {
      next.teachers = teachers;
      teachersChanged = true;
    }
  }
  await db.collection("groups").doc(current.id).update(Object.assign({ updatedAt: TS.now() }, next));
  const group = await getGroup(current.id);
  const map = await studentsMap();
  const timeZone = await appTimezone();

  if (slotsChanged) {
    await dropFutureGroupLessons(group.id);
    await deleteGroupSkips(group.id);
  }
  if (nameChanged || slotsChanged) await refreshGroupSnapshots(group, map);
  await generateForGroup(group, map, timeZone);
  if (teachersChanged || slotsChanged) await restampMany(Array.isArray(group.members) ? group.members : []);

  for (const id of (Array.isArray(group.members) ? group.members : [])) {
    const student = map[id];
    if (!student || !student.user) continue;
    if (nameChanged || slotsChanged) {
      await notifyUser(student.user, { type: "schedule", title: "Your group " + group.name + " was updated", body: "Check your upcoming lessons." });
    }
    if (callChanged && group.callUrl) {
      await notifyUser(student.user, { type: "group", title: "New video call link in " + group.name, body: "Open your group to join the lesson." });
    }
  }
  await noteWaitlistOpening(group);
  res.json({ group: serializeGroup(await db.collection("groups").doc(group.id).get()) });
}));

app.delete("/groups/:id", wrap(async (req, res) => {
  if (!(await requireTutor(req, res))) return;
  const group = await getGroup(req.params.id);
  if (!group) return res.status(404).json({ error: "Group not found." });

  const map = await studentsMap();
  await dropFutureGroupLessons(group.id);
  await deleteGroupSkips(group.id);
  const posts = await db.collection("groupPosts").where("group", "==", group.id).get();
  const waitlist = await db.collection("groupWaitlist").where("groupId", "==", group.id).get();
  const ops = posts.docs.concat(waitlist.docs).map((d) => (batch) => batch.delete(d.ref));
  ops.push((batch) => batch.delete(db.collection("groups").doc(group.id)));
  await commitChunks(ops);
  await restampMany(Array.isArray(group.members) ? group.members : []);

  for (const id of (Array.isArray(group.members) ? group.members : [])) {
    const student = map[id];
    if (student && student.user) {
      await notifyUser(student.user, {
        type: "group",
        title: "The group " + group.name + " has ended",
        body: "Your lessons are kept. Your tutor will tell you what is next."
      });
    }
  }
  res.json({ ok: true });
}));

// Shared by adding a member directly and from the waiting list: returns { status, body }.
async function addGroupMember(group, student) {
  const members = Array.isArray(group.members) ? group.members : [];
  if (members.indexOf(student.id) !== -1) return { status: 409, body: { error: student.name + " is already in this group." } };
  if (group.maxSize && members.length >= group.maxSize) {
    return { status: 409, body: { error: "This group is full (" + group.maxSize + " students at most)." } };
  }

  await db.collection("groups").doc(group.id).update({ members: members.concat([student.id]), updatedAt: TS.now() });
  const updated = await getGroup(group.id);
  const map = await studentsMap();
  await refreshGroupSnapshots(updated, map);
  await generateForGroup(updated, map, await appTimezone(), student.id);
  await restampStudent(student.id);
  if (student.user) {
    await notifyUser(student.user, { type: "group", title: "You joined " + updated.name, body: "Your group lessons are now on your schedule." });
  }
  // Someone added straight to the group no longer waits for it.
  const waiting = await db.collection("groupWaitlist").where("groupId", "==", group.id).get();
  for (const d of waiting.docs) if (d.data().studentId === student.id) await d.ref.delete();
  return { status: 200, body: { group: serializeGroup(await db.collection("groups").doc(updated.id).get()) } };
}

app.post("/groups/:id/members", wrap(async (req, res) => {
  if (!(await requireTutor(req, res))) return;
  const group = await getGroup(req.params.id);
  if (!group) return res.status(404).json({ error: "Group not found." });
  const student = await getStudent(cleanText(req.body.studentId, 60));
  if (!student) return res.status(400).json({ error: "Choose a student." });
  const r = await addGroupMember(group, student);
  res.status(r.status).json(r.body);
}));

// Leaving a group removes future group lessons only; the lessons the student has left stay.
app.delete("/groups/:id/members/:studentId", wrap(async (req, res) => {
  if (!(await requireTutor(req, res))) return;
  const group = await getGroup(req.params.id);
  if (!group) return res.status(404).json({ error: "Group not found." });
  const student = await getStudent(req.params.studentId);
  const members = Array.isArray(group.members) ? group.members : [];
  if (!student || members.indexOf(student.id) === -1) return res.status(404).json({ error: "That student is not in this group." });

  await db.collection("groups").doc(group.id).update({ members: members.filter((id) => id !== student.id), updatedAt: TS.now() });
  const updated = await getGroup(group.id);
  const removed = await dropFutureGroupLessons(group.id, student.id);
  await deleteGroupSkips(group.id, student.id);
  const map = await studentsMap();
  await refreshGroupSnapshots(updated, map);
  await restampStudent(student.id);
  if (student.user) {
    await notifyUser(student.user, {
      type: "group",
      title: "You are no longer in " + updated.name,
      body: "Your lessons are kept. Your tutor will tell you what is next."
    });
  }
  await noteWaitlistOpening(updated);
  res.json({ group: serializeGroup(await db.collection("groups").doc(updated.id).get()), removed: removed });
}));

// Waiting list for a group (owner only; groupWaitlist has no client rules). An entry is an
// existing student, or an enquiry (a name and how to reach them) who is not a student yet.
// When a place opens the owner is told who is first; nobody is added automatically.
async function waitlistOf(groupId) {
  const snap = await db.collection("groupWaitlist").where("groupId", "==", groupId).get();
  return snap.docs.map((d) => Object.assign({ id: d.id }, d.data())).sort((a, b) => toDate(a.createdAt) - toDate(b.createdAt));
}

async function ownerGroup(req, res) {
  const me = await requireTutor(req, res);
  if (!me) return null;
  const group = await getGroup(req.params.id);
  if (!group || (me.orgId && group.orgId && group.orgId !== me.orgId)) {
    res.status(404).json({ error: "Group not found." });
    return null;
  }
  return { me: me, group: group };
}

function hasPlace(group) {
  const n = Array.isArray(group.members) ? group.members.length : 0;
  return !group.maxSize || n < group.maxSize;
}

async function noteWaitlistOpening(group) {
  if (!group || !hasPlace(group) || group.archived) return;
  const list = await waitlistOf(group.id);
  if (!list.length) return;
  const first = list[0];
  let name = first.name || "";
  if (first.studentId) {
    const st = await getStudent(first.studentId);
    name = st ? st.name : name || "a student";
  }
  const members = Array.isArray(group.members) ? group.members.length : 0;
  await notifyOwners({ type: "group", title: "A place is free in " + group.name,
    body: "First on the waiting list: " + name + (list.length > 1 ? " (" + list.length + " waiting)" : "") + ". Open the group to add them.",
    dedupeKey: "waitlist-open:" + group.id + ":" + members + ":" + first.id }, group.orgId);
}

app.get("/groups/:id/waitlist", wrap(async (req, res) => {
  const ctx = await ownerGroup(req, res);
  if (!ctx) return;
  const list = await waitlistOf(ctx.group.id);
  const out = [];
  for (const w of list) {
    const st = w.studentId ? await getStudent(w.studentId) : null;
    out.push({ id: w.id, studentId: w.studentId || "", name: st ? st.name : w.name || "", enquiry: !w.studentId,
      contact: w.contact || "", note: w.note || "", since: toDate(w.createdAt).toISOString() });
  }
  res.json({ waitlist: out, hasPlace: hasPlace(ctx.group) });
}));

app.post("/groups/:id/waitlist", wrap(async (req, res) => {
  const ctx = await ownerGroup(req, res);
  if (!ctx) return;
  const { me, group } = ctx;
  const list = await waitlistOf(group.id);
  if (list.length >= 50) return res.status(400).json({ error: "The waiting list is long enough (50)." });
  const entry = { groupId: group.id, orgId: group.orgId || me.orgId || "", note: cleanText(req.body.note, 200), createdAt: TS.now(), createdBy: me.uid };
  if (req.body.studentId) {
    const st = await getStudent(cleanText(req.body.studentId, 60));
    if (!st || (me.orgId && st.orgId && st.orgId !== me.orgId)) return res.status(400).json({ error: "Choose a student." });
    if ((group.members || []).indexOf(st.id) !== -1) return res.status(409).json({ error: st.name + " is already in this group." });
    if (list.some((w) => w.studentId === st.id)) return res.status(409).json({ error: st.name + " is already waiting." });
    entry.studentId = st.id;
  } else {
    entry.name = cleanText(req.body.name, 80);
    if (!entry.name) return res.status(400).json({ error: "Enter a name." });
    entry.contact = cleanText(req.body.contact, 120);
  }
  const ref = await db.collection("groupWaitlist").add(entry);
  res.status(201).json({ ok: true, id: ref.id });
}));

app.post("/groups/:id/waitlist/:entryId/remove", wrap(async (req, res) => {
  const ctx = await ownerGroup(req, res);
  if (!ctx) return;
  const ref = db.collection("groupWaitlist").doc(cleanText(req.params.entryId, 60) || "-");
  const snap = await ref.get();
  if (!snap.exists || snap.data().groupId !== ctx.group.id) return res.status(404).json({ error: "Not on the waiting list." });
  await ref.delete();
  res.json({ ok: true });
}));

// Adds the person to the group. An enquiry must first be made a student (the owner's New student
// form, which sets the package); its new id comes as studentId.
app.post("/groups/:id/waitlist/:entryId/add", wrap(async (req, res) => {
  const ctx = await ownerGroup(req, res);
  if (!ctx) return;
  const ref = db.collection("groupWaitlist").doc(cleanText(req.params.entryId, 60) || "-");
  const snap = await ref.get();
  if (!snap.exists || snap.data().groupId !== ctx.group.id) return res.status(404).json({ error: "Not on the waiting list." });
  const w = snap.data();
  const student = await getStudent(w.studentId || cleanText(req.body.studentId, 60) || "-");
  if (!student || (ctx.me.orgId && student.orgId && student.orgId !== ctx.me.orgId)) {
    return res.status(400).json({ error: w.studentId ? "That student no longer exists." : "Add them as a student first." });
  }
  const r = await addGroupMember(ctx.group, student);
  if (r.status === 200) await ref.delete().catch(() => null);
  res.status(r.status).json(r.body);
}));

// The same package for everyone in the group, each with their own payment row.
app.post("/groups/:id/package", wrap(async (req, res) => {
  if (!(await requireTutor(req, res))) return;
  const group = await getGroup(req.params.id);
  if (!group) return res.status(404).json({ error: "Group not found." });
  const size = int(req.body.size, 1, 1000);
  if (size === null) return res.status(400).json({ error: "Package size must be at least 1." });
  const price = parseMoney(req.body.amount);
  if (!price.ok) return res.status(400).json({ error: "Price must be a number, for example 600." });
  const paid = !!req.body.paid;
  const note = cleanText(req.body.note, 200) || "Group package — " + group.name;

  const map = await studentsMap();
  let students = 0;
  for (const id of (Array.isArray(group.members) ? group.members : [])) {
    if (!map[id]) continue;
    let student;
    try {
      student = await changeCount(id, size, "package", note, (s, remaining) => ({ bought: remaining, packageSize: size }));
    } catch (e) {
      if (e instanceof Refused) continue; // removed meanwhile
      throw e;
    }
    map[id] = student;
    const remaining = student.remaining;
    await addPayment(student, size, price.value, paid, note);
    await refreshUnpaid(id);
    if (student.user) {
      await notifyUser(student.user, { type: "package", title: "New package added", body: "+" + size + " lessons. You now have " + lessonsLeft(remaining) + "." });
    }
    await maybeGrantReferralBonus(student, size);
    students += 1;
  }
  await generateForGroup(group, map, await appTimezone());
  res.json({ ok: true, students: students });
}));

/* group lessons: one record per member at the same time, acted on together */

function wantedStudents(body) {
  if (!Array.isArray(body.studentIds)) return null;
  return new Set(body.studentIds.map((v) => cleanText(v, 60)).filter(Boolean));
}

app.post("/group-lessons/done", wrap(async (req, res) => {
  const me = await requireStaff(req, res);
  if (!me) return;
  const group = await getGroup(cleanText(req.body.groupId, 60));
  if (!group || !teachesGroup(me, group)) return res.status(404).json({ error: "Group not found." });
  const rows = await groupLessonsAt(group.id, req.body.start);
  if (!rows.length) return res.status(404).json({ error: "There is no group lesson at that time." });
  const wanted = wantedStudents(req.body);
  const targets = rows.filter((l) => l.status === "scheduled" && (!wanted || wanted.has(l.student)));
  if (!targets.length) return res.status(400).json({ error: "Those lessons are already marked done." });
  const chosen = await chosenTeacher(me, req.body.taughtBy);
  if (chosen === null) return res.status(400).json({ error: "Choose a teacher of this school." });
  const taughtBy = chosen !== undefined ? chosen : defaultTeacher(me, group);

  const map = await studentsMap();
  const timeZone = await appTimezone();
  let done = 0;
  const skipped = [];
  for (const lesson of targets) {
    const student = map[lesson.student];
    if (!student) continue;
    // markLessonDone checks, inside its transaction, that the lesson is still open
    // and a lesson is left. It also leaves a lesson that was already counted in the
    // package at the same count, as a single lesson does.
    try {
      // A member who said they cannot attend missed it: recorded as a no-show (it still counts).
      await markLessonDone(lesson, student, timeZone, undefined, taughtBy, !!lesson.absentNotice);
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      if (e.code === "no-lessons") skipped.push(student.name);
      continue;
    }
    done += 1;
  }
  res.json({ ok: true, done: done, skipped: skipped });
}));

app.post("/group-lessons/undo", wrap(async (req, res) => {
  const me = await requireStaff(req, res);
  if (!me) return;
  const group = await getGroup(cleanText(req.body.groupId, 60));
  if (!group || !teachesGroup(me, group)) return res.status(404).json({ error: "Group not found." });
  const rows = await groupLessonsAt(group.id, req.body.start);
  if (!rows.length) return res.status(404).json({ error: "There is no group lesson at that time." });
  const wanted = wantedStudents(req.body);
  const targets = rows.filter((l) => l.status === "done" && (!wanted || wanted.has(l.student)));
  if (!targets.length) return res.status(400).json({ error: "Those lessons are not marked done." });

  const map = await studentsMap();
  const timeZone = await appTimezone();
  let restored = 0;
  for (const lesson of targets) {
    const student = map[lesson.student];
    if (!student) continue;
    try {
      await undoLessonDone(lesson, student, timeZone);
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      continue; // already put back by another request
    }
    restored += 1;
  }
  res.json({ ok: true, restored: restored });
}));

// Move, cancel or put back a group lesson. Only the tutor does this.
app.patch("/group-lessons", wrap(async (req, res) => {
  const me = await requireStaff(req, res);
  if (!me) return;
  const group = await getGroup(cleanText(req.body.groupId, 60));
  if (!group || !teachesGroup(me, group)) return res.status(404).json({ error: "Group not found." });
  const rows = await groupLessonsAt(group.id, req.body.start);
  if (!rows.length) return res.status(404).json({ error: "There is no group lesson at that time." });

  const oldStart = toDate(rows[0].start);
  const patch = { updatedAt: TS.now() };
  let newStart = null;
  if (req.body.newStart !== undefined) {
    newStart = toDate(req.body.newStart);
    if (!newStart) return res.status(400).json({ error: "Choose a valid date and time." });
    patch.start = TS.fromDate(newStart);
  }
  if (req.body.duration !== undefined) patch.duration = int(req.body.duration, 10, 240) || 60;
  if (req.body.note !== undefined) patch.note = cleanText(req.body.note, 300);
  if (req.body.status !== undefined) {
    if (["scheduled", "cancelled"].indexOf(req.body.status) === -1) {
      return res.status(400).json({ error: "A group lesson can be moved, cancelled or put back." });
    }
    patch.status = req.body.status;
  }

  // A note can be added to any lesson, including one already marked done.
  // Moving or cancelling only touches the members whose lesson is still open.
  const wanted = wantedStudents(req.body);
  const all = rows.filter((l) => !wanted || wanted.has(l.student));
  const movable = all.filter((l) => l.status !== "done");
  const changesTime = patch.start !== undefined || patch.status !== undefined;
  if (changesTime && !movable.length) {
    return res.status(400).json({ error: "That lesson is already marked done. Undo it first to move or cancel it." });
  }
  const targets = changesTime ? movable : all;
  if (!targets.length) return res.status(400).json({ error: "There is nothing to change at that time." });
  await commitChunks(targets.map((l) => (batch) => batch.update(db.collection("lessons").doc(l.id), patch)));

  // Remember the time that was given up, so the scheduler does not fill it in again.
  if (oldStart && oldStart.getTime() > Date.now()) {
    const moved = !!newStart && newStart.getTime() !== oldStart.getTime();
    const ids = wanted ? targets.map((l) => l.student) : (Array.isArray(group.members) ? group.members : []);
    for (const id of Array.from(new Set(ids))) {
      if (moved) await addSkip(id, oldStart, "Group lesson moved", group.id);
      if (patch.status === "cancelled") {
        await addSkip(id, oldStart, "Group lesson cancelled", group.id);
        if (moved) await addSkip(id, newStart, "Group lesson cancelled", group.id);
      }
      if (patch.status === "scheduled") await removeSkip(id, newStart || oldStart);
    }
  }

  const map = await studentsMap();
  const timeZone = await appTimezone();
  const label = newStart || oldStart;
  const changed = patch.start !== undefined || patch.status !== undefined;
  for (const lesson of targets) {
    const student = map[lesson.student];
    const target = lesson.user || (student && student.user);
    if (!target) continue;
    await notifyUser(target, {
      type: "schedule",
      title: changed ? "A group lesson was updated" : "Group lesson note updated",
      body: whenText(label, timeZone) + (patch.status === "cancelled" ? " — cancelled" : "")
    });
  }
  res.json({ ok: true, updated: targets.length });
}));

app.delete("/group-lessons", wrap(async (req, res) => {
  if (!(await requireTutor(req, res))) return;
  const group = await getGroup(cleanText(req.body.groupId, 60));
  if (!group) return res.status(404).json({ error: "Group not found." });
  const rows = await groupLessonsAt(group.id, req.body.start);
  if (!rows.length) return res.status(404).json({ error: "There is no group lesson at that time." });

  const wanted = wantedStudents(req.body);
  const targets = rows.filter((l) => !wanted || wanted.has(l.student));
  const oldStart = toDate(rows[0].start);
  await commitChunks(targets.map((l) => (batch) => batch.delete(db.collection("lessons").doc(l.id))));

  if (oldStart && oldStart.getTime() > Date.now()) {
    const ids = wanted ? targets.map((l) => l.student) : (Array.isArray(group.members) ? group.members : []);
    for (const id of Array.from(new Set(ids))) await addSkip(id, oldStart, "Group lesson deleted", group.id);
  }

  const map = await studentsMap();
  const timeZone = await appTimezone();
  for (const lesson of targets) {
    const student = map[lesson.student];
    const target = lesson.user || (student && student.user);
    if (target) await notifyUser(target, { type: "schedule", title: "A group lesson was removed", body: whenText(oldStart, timeZone) });
  }
  res.json({ ok: true, removed: targets.length });
}));

// A student tells the tutor they cannot make a group lesson. Nothing moves.
app.post("/lessons/:id/absent", wrap(async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;
  const lesson = await getLesson(req.params.id);
  if (!lesson) return res.status(404).json({ error: "Lesson not found." });
  const student = await getStudent(lesson.student);
  const owns = lesson.user === user.uid || (student && student.user === user.uid);
  if (!owns && user.role !== "tutor") return res.status(403).json({ error: "That lesson is not yours." });
  if (!lesson.group) return res.status(400).json({ error: "This option is only for group lessons." });
  if (lesson.status !== "scheduled") return res.status(400).json({ error: "Only upcoming lessons can be marked." });
  if (toDate(lesson.start) <= new Date()) return res.status(400).json({ error: "That lesson has already started." });

  const note = cleanText(req.body.note, 300);
  await db.collection("lessons").doc(lesson.id).update({ absentNotice: { note: note, at: TS.now() }, updatedAt: TS.now() });
  await notifyStaff(student, {
    type: "request",
    title: (student ? student.name : "A student") + " can't attend a group lesson",
    body: whenText(lesson.start, await appTimezone()) + (note ? " — " + note : ""),
    dedupeKey: "absent:" + lesson.id + ":" + note
  });
  res.json({ lesson: serialize(await db.collection("lessons").doc(lesson.id).get()) });
}));

/* links and materials */

// Attendance for one group over the last 30 or 90 days, or since it started (days=0). For the
// owner and the group's teachers (with running cover). Each member's record of a session counts:
// done = there, done + noShow = missed (told = they said in advance, or cancelled late), cancelled
// = the session did not happen for them. Sessions still "scheduled" after they started are unmarked.
app.get("/groups/:id/attendance", wrap(async (req, res) => {
  const me = await requireStaff(req, res);
  if (!me) return;
  const group = await getGroup(req.params.id);
  if (!group || !teachesGroup(me, group)) return res.status(404).json({ error: "Group not found." });
  const days = [30, 90, 0].indexOf(Number(req.query.days)) !== -1 ? Number(req.query.days) : 90;
  const now = Date.now();
  const from = days ? now - days * 86400000 : 0;
  const snap = await db.collection("lessons").where("group", "==", group.id).get();
  const records = snap.docs.map((d) => Object.assign({ id: d.id }, d.data()))
    .filter((l) => { const t = toDate(l.start); return t && t.getTime() < now && t.getTime() >= from; });
  const map = await studentsMap();
  const memberIds = Array.isArray(group.members) ? group.members : [];
  const people = {};
  const person = (id) => (people[id] = people[id] || { id: id, name: (map[id] && map[id].name) || "Former student", current: memberIds.indexOf(id) !== -1,
    attended: 0, missed: 0, told: 0, unmarked: 0 });
  memberIds.forEach(person);
  const sessions = {};
  for (const l of records) {
    const t = toDate(l.start).getTime();
    const s = (sessions[t] = sessions[t] || { start: t, present: [], absent: [], cancelled: 0, unmarked: 0, records: 0 });
    s.records += 1;
    const p = person(l.student);
    if (l.status === "done" && !l.noShow) { p.attended += 1; s.present.push(p.name); }
    else if (l.status === "done") { p.missed += 1; if (l.absentNotice || l.lateCancel) p.told += 1; s.absent.push(p.name); }
    else if (l.status === "scheduled") { p.unmarked += 1; s.unmarked += 1; }
    else s.cancelled += 1;
  }
  const list = Object.keys(sessions).map((k) => sessions[k]).sort((a, b) => b.start - a.start);
  const held = list.filter((x) => x.present.length + x.absent.length > 0);
  const round1 = (n) => Math.round(n * 10) / 10;
  const members = Object.keys(people).map((k) => people[k])
    .filter((p) => p.current || p.attended + p.missed + p.unmarked > 0)
    .map((p) => Object.assign(p, { rate: p.attended + p.missed ? Math.round((p.attended / (p.attended + p.missed)) * 100) : null }))
    .sort((a, b) => (a.current === b.current ? a.name.localeCompare(b.name) : a.current ? -1 : 1));
  res.json({
    days: days,
    sessions: { held: held.length, cancelled: list.filter((x) => x.cancelled === x.records).length, unmarked: list.filter((x) => x.unmarked > 0).length },
    averagePresent: held.length ? round1(held.reduce((n, x) => n + x.present.length, 0) / held.length) : null,
    members: members,
    recent: held.slice(0, 8).map((x) => ({ start: new Date(x.start).toISOString(), present: x.present.length, absent: x.absent.sort() }))
  });
}));

app.get("/groups/:id/posts", wrap(async (req, res) => {
  const me = await requireStaff(req, res);
  if (!me) return;
  const group = await getGroup(req.params.id);
  if (!group || !teachesGroup(me, group)) return res.status(404).json({ error: "Group not found." });
  res.json({ posts: await groupPosts(group.id) });
}));

app.post("/groups/:id/posts", wrap(async (req, res) => {
  const me = await requireStaff(req, res);
  if (!me) return;
  const group = await getGroup(req.params.id);
  if (!group || !teachesGroup(me, group)) return res.status(404).json({ error: "Group not found." });
  const title = cleanText(req.body.title, 120);
  if (!title) return res.status(400).json({ error: "Give the material a title." });
  const url = cleanUrl(req.body.url);
  if (!url) return res.status(400).json({ error: "The link must start with http:// or https://." });

  const ref = await db.collection("groupPosts").add(Object.assign({
    group: group.id,
    title: title,
    url: url,
    note: cleanText(req.body.note, 300),
    createdAt: TS.now()
  }, orgField(group)));
  const map = await studentsMap();
  for (const id of (Array.isArray(group.members) ? group.members : [])) {
    const student = map[id];
    if (student && student.user) {
      await notifyUser(student.user, {
        type: "group",
        title: "New material in " + group.name,
        body: title,
        dedupeKey: "post:" + ref.id + ":" + id
      });
    }
  }
  res.status(201).json({ post: serializePost(await ref.get()) });
}));

app.delete("/groups/:id/posts/:postId", wrap(async (req, res) => {
  const me = await requireStaff(req, res);
  if (!me) return;
  if (!teachesGroup(me, await getGroup(req.params.id))) return res.status(404).json({ error: "Group not found." });
  const ref = db.collection("groupPosts").doc(req.params.postId);
  const snap = await ref.get();
  if (!snap.exists || snap.data().group !== req.params.id) return res.status(404).json({ error: "Material not found." });
  await ref.delete();
  res.json({ ok: true });
}));

// What a student sees: their groups, the call link, their classmates and the materials.
// The server checks membership, so no student ever receives another group's links.
app.get("/my/groups", wrap(async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;
  const snap = await db.collection("students").where("user", "==", user.uid).limit(1).get();
  if (snap.empty) return res.json({ groups: [] });
  const student = Object.assign({ id: snap.docs[0].id }, snap.docs[0].data());

  const groupsSnap = await db.collection("groups").where("members", "array-contains", student.id).get();
  const map = await studentsMap();
  const groups = [];
  for (const doc of groupsSnap.docs) {
    const g = Object.assign({ id: doc.id }, doc.data());
    groups.push({
      id: g.id,
      name: g.name || "",
      note: g.note || "",
      callUrl: g.callUrl || "",
      slots: Array.isArray(g.slots) ? g.slots : [],
      members: memberSnapshot(g, map),
      posts: await groupPosts(g.id)
    });
  }
  groups.sort((a, b) => a.name.localeCompare(b.name));
  res.json({ groups: groups });
}));

// A student writes to their tutor. It arrives as a message in the tutor's app.
app.post("/me/message", wrap(async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;
  const title = cleanText(req.body.title, 120);
  const text = cleanText(req.body.body, 300);
  if (!title && !text) return res.status(400).json({ error: "Write a short message first." });
  const snap = await db.collection("students").where("user", "==", user.uid).limit(1).get();
  const student = snap.empty ? null : Object.assign({ id: snap.docs[0].id }, snap.docs[0].data());
  const who = student ? student.name : (user.email || "A student");
  await notifyStaff(student, {
    type: "message",
    title: who + ": " + (title || "Message"),
    body: text,
    dedupeKey: "msg:" + user.uid + ":" + randomToken(),
    meta: student ? { studentId: student.id, studentName: student.name } : null
  });
  res.json({ ok: true });
}));

/* ---------- undo, holidays, money, export, co-tutors ---------- */

// Put a lesson that was marked done by mistake back on the schedule.
app.post("/lessons/:id/undo-done", wrap(async (req, res) => {
  const me = await requireStaff(req, res);
  if (!me) return;
  const lesson = await staffLesson(me, req.params.id, res);
  if (!lesson) return;
  if (lesson.status !== "done") return res.status(400).json({ error: "That lesson is not marked as done." });
  const student = await getStudent(lesson.student);
  if (!student) return res.status(404).json({ error: "Student not found." });

  const timeZone = await appTimezone();
  const remaining = await undoLessonDone(lesson, student, timeZone);
  res.json({ ok: true, remaining: remaining });
}));

function dayWindow(day, timeZone) {
  const from = zonedDate(day.y, day.m, day.d, 0, 0, timeZone);
  const to = new Date(zonedDate(day.y, day.m, day.d, 23, 59, timeZone).getTime() + 59999);
  return { from: from, to: to };
}

// No lessons for anyone on this date: a holiday, an illness, a trip.
app.post("/schedule/skip-date", wrap(async (req, res) => {
  if (!(await requireTutor(req, res))) return;
  const day = parseDay(req.body.date);
  if (!day) return res.status(400).json({ error: "Choose a date." });
  const timeZone = await appTimezone();
  const win = dayWindow(day, timeZone);
  const weekday = new Date(Date.UTC(day.y, day.m - 1, day.d)).getUTCDay();
  const dateKey = day.y + "-" + String(day.m).padStart(2, "0") + "-" + String(day.d).padStart(2, "0");

  const studentsSnap = await db.collection("students").get();
  const students = studentsSnap.docs.map((d) => Object.assign({ id: d.id }, d.data()));
  const lessonsSnap = await db.collection("lessons")
    .where("start", ">=", TS.fromDate(win.from))
    .where("start", "<=", TS.fromDate(win.to))
    .get();

  const batch = db.batch();
  let cancelled = 0;
  const touched = new Set();
  for (const doc of lessonsSnap.docs) {
    const data = doc.data();
    if (data.status !== "scheduled") continue;
    if (data.requestStatus === "pending") continue; // an open request is left for the tutor to answer
    batch.update(doc.ref, { status: "cancelled", skippedDate: dateKey, updatedAt: TS.now() });
    cancelled += 1;
    touched.add(data.student);
    if (fromRecurringTime(data)) {
      const start = toDate(data.start);
      const skip = { student: data.student, start: data.start, reason: "Skipped date", createdAt: TS.now() };
      if (data.source === "group") skip.group = data.group;
      batch.set(db.collection("skips").doc(data.student + "_" + start.getTime()), skip);
    }
  }
  // Weekly times on that weekday must not be filled in later either.
  for (const s of students) {
    if (s.paused) continue;
    for (const slot of (Array.isArray(s.slots) ? s.slots : [])) {
      if (Number(slot.day) !== weekday) continue;
      const parts = String(slot.time).split(":");
      const when = zonedDate(day.y, day.m, day.d, Number(parts[0]), Number(parts[1]), timeZone);
      batch.set(db.collection("skips").doc(s.id + "_" + when.getTime()), {
        student: s.id, start: TS.fromDate(when), reason: "Skipped date", createdAt: TS.now()
      });
    }
  }
  // A group's weekly time on that day must not be filled in later either.
  const groupsSnap = await db.collection("groups").get();
  for (const doc of groupsSnap.docs) {
    const group = doc.data();
    if (group.paused) continue;
    for (const slot of (Array.isArray(group.slots) ? group.slots : [])) {
      if (Number(slot.day) !== weekday) continue;
      const parts = String(slot.time).split(":");
      const when = zonedDate(day.y, day.m, day.d, Number(parts[0]), Number(parts[1]), timeZone);
      for (const id of (Array.isArray(group.members) ? group.members : [])) {
        batch.set(db.collection("skips").doc(id + "_" + when.getTime()), {
          student: id, start: TS.fromDate(when), reason: "Skipped date", group: doc.id, createdAt: TS.now()
        });
      }
    }
  }
  await batch.commit();

  for (const id of touched) {
    const student = students.find((s) => s.id === id);
    if (student && student.user) {
      await notifyUser(student.user, {
        type: "schedule",
        title: "No lesson on " + dayText(day),
        body: "That lesson is cancelled. Your lesson credit is kept."
      });
    }
  }
  res.json({ ok: true, cancelled: cancelled });
}));

// Put back everything that was skipped on a date.
app.post("/schedule/restore-date", wrap(async (req, res) => {
  if (!(await requireTutor(req, res))) return;
  const day = parseDay(req.body.date);
  if (!day) return res.status(400).json({ error: "Choose a date." });
  const timeZone = await appTimezone();
  const win = dayWindow(day, timeZone);
  const dateKey = day.y + "-" + String(day.m).padStart(2, "0") + "-" + String(day.d).padStart(2, "0");

  const lessonsSnap = await db.collection("lessons")
    .where("start", ">=", TS.fromDate(win.from))
    .where("start", "<=", TS.fromDate(win.to))
    .get();
  const skipsSnap = await db.collection("skips")
    .where("start", ">=", TS.fromDate(win.from))
    .where("start", "<=", TS.fromDate(win.to))
    .get();

  const batch = db.batch();
  let restored = 0;
  const touched = new Set();
  for (const doc of lessonsSnap.docs) {
    const data = doc.data();
    if (data.status !== "cancelled" || data.skippedDate !== dateKey) continue;
    batch.update(doc.ref, { status: "scheduled", skippedDate: "", updatedAt: TS.now() });
    restored += 1;
    touched.add(data.student);
  }
  skipsSnap.docs.forEach((d) => {
    if (d.data().reason === "Skipped date") batch.delete(d.ref);
  });
  await batch.commit();

  for (const id of touched) {
    const student = await getStudent(id);
    if (student && student.user) {
      await notifyUser(student.user, {
        type: "schedule",
        title: "Lesson on " + dayText(day) + " is back",
        body: "Your tutor put the lesson back on the schedule."
      });
    }
  }
  res.json({ ok: true, restored: restored });
}));

// One student with the email address of the account they registered with.
app.get("/students/:id", wrap(async (req, res) => {
  const me = await requireStaff(req, res);
  if (!me) return;
  const student = await staffStudent(me, req.params.id, res);
  if (!student) return;
  let account = null;
  if (student.user) {
    const snap = await db.collection("users").doc(student.user).get();
    if (snap.exists) account = { email: snap.data().email || "", name: snap.data().name || "" };
  }
  const out = await studentResponse(student.id, me);
  // A teacher the owner lets see phone numbers gets this student's, if they teach them
  // one-to-one or cover them right now. The owner's notes stay private.
  let phoneShared = isOwner(me);
  if (!isOwner(me) && teachesStudent(me, student)) {
    const meSnap = await db.collection("users").doc(me.uid).get();
    if (meSnap.exists && meSnap.data().seePhones === true) {
      phoneShared = true;
      out.phone = (await withPrivate(student)).phone || "";
    }
  }
  res.json({ student: out, account: account, phoneShared: phoneShared });
}));

app.get("/payments", wrap(async (req, res) => {
  if (!(await requireTutor(req, res))) return;
  const snap = await db.collection("payments").orderBy("createdAt", "desc").limit(500).get();
  res.json({ payments: snap.docs.map(serializePayment) });
}));

app.post("/payments/:id/paid", wrap(async (req, res) => {
  if (!(await requireTutor(req, res))) return;
  const ref = db.collection("payments").doc(req.params.id);
  const snap = await ref.get();
  if (!snap.exists) return res.status(404).json({ error: "Payment not found." });
  const paid = !!req.body.paid;
  const before = snap.data();
  await ref.update({ paid: paid, paidAt: paid ? TS.now() : null });
  await refreshUnpaid(before.student);
  if (paid && before.user) {
    await notifyUser(before.user, {
      type: "package",
      title: "Your package is marked as paid",
      body: before.size + (Number(before.size) === 1 ? " lesson" : " lessons") + ". Thank you."
    });
  }
  res.json({ payment: serializePayment(await ref.get()) });
}));

app.patch("/payments/:id", wrap(async (req, res) => {
  if (!(await requireTutor(req, res))) return;
  const ref = db.collection("payments").doc(req.params.id);
  const snap = await ref.get();
  if (!snap.exists) return res.status(404).json({ error: "Payment not found." });
  const patch = {};
  if (req.body.amount !== undefined) {
    const price = parseMoney(req.body.amount);
    if (!price.ok || price.value === null) return res.status(400).json({ error: "Price must be a number, for example 600." });
    patch.amount = price.value;
  }
  if (req.body.note !== undefined) patch.note = cleanText(req.body.note, 200);
  if (!Object.keys(patch).length) return res.json({ payment: serializePayment(snap) });
  await ref.update(patch);
  res.json({ payment: serializePayment(await ref.get()) });
}));

// Any signed-in user may read the app settings: the students need the time zone
// so that the "runs out" date reads the same as on the tutor's side.
app.get("/settings", wrap(async (req, res) => {
  if (!(await requireUser(req, res))) return;
  res.json(await appSettings());
}));

app.post("/settings/late-cancel", wrap(async (req, res) => {
  if (!(await requireTutor(req, res))) return;
  const hours = Number(req.body.hours);
  if (!Number.isInteger(hours) || hours < 0 || hours > 168) {
    return res.status(400).json({ error: "Enter a whole number of hours from 0 to 168 (0 turns the rule off)." });
  }
  await db.collection("config").doc("app").set({ lateCancelHours: hours, updatedAt: TS.now() }, { merge: true });
  res.json({ ok: true, lateCancelHours: hours });
}));

app.post("/settings/currency", wrap(async (req, res) => {
  if (!(await requireTutor(req, res))) return;
  const currency = cleanText(req.body.currency, 8);
  if (!currency) return res.status(400).json({ error: "Enter a currency, for example AED or USD." });
  await db.collection("config").doc("app").set({ currency: currency, updatedAt: TS.now() }, { merge: true });
  res.json({ ok: true, currency: currency });
}));

app.get("/tutors", wrap(async (req, res) => {
  const me = await requireTutor(req, res);
  if (!me) return;
  const snap = await db.collection("users").where("role", "in", ["tutor", "teacher"]).get();
  const list = snap.docs
    .filter((d) => !me.orgId || !d.data().orgId || d.data().orgId === me.orgId)
    .map((d) => ({
      uid: d.id,
      name: d.data().name || "",
      email: d.data().email || "",
      role: d.data().role,
      createdAt: iso(d.data().createdAt),
      payRate: typeof d.data().payRate === "number" ? d.data().payRate : null,
      groupPayRate: typeof d.data().groupPayRate === "number" ? d.data().groupPayRate : null,
      seePhones: d.data().seePhones === true,
      self: d.id === me.uid
    }));
  list.sort((a, b) => (a.self === b.self ? a.name.localeCompare(b.name) : a.self ? -1 : 1));
  res.json({ tutors: list });
}));

app.post("/tutors", wrap(async (req, res) => {
  const me = await requireTutor(req, res);
  if (!me) return;
  const name = cleanText(req.body.name, 80);
  const email = cleanText(req.body.email, 120).toLowerCase();
  const password = String(req.body.password || "");
  if (!name || !email || !email.includes("@")) return res.status(400).json({ error: "Enter a name and a valid email." });
  if (password.length < 8) return res.status(400).json({ error: "Use a password of at least 8 characters." });
  let user;
  try {
    user = await auth.createUser({ email: email, password: password, displayName: name, emailVerified: false });
  } catch (e) {
    return res.status(400).json({ error: "Could not create the account. Is that email already used?" });
  }
  // New staff are teachers: they see only the students assigned to them (PLAN 8.4).
  await db.collection("users").doc(user.uid).set(Object.assign({ name: name, email: email, role: "teacher", createdAt: TS.now() }, orgField(me)));
  res.status(201).json({ ok: true, uid: user.uid });
}));

// The owner can set a new password for a staff member who cannot sign in.
app.post("/tutors/:uid/reset-password", wrap(async (req, res) => {
  const me = await requireTutor(req, res);
  if (!me) return;
  const uid = req.params.uid;
  if (uid === me.uid) return res.status(400).json({ error: "Change your own password with “Forgot your password?” on the sign-in screen." });
  if (!(await validStaffIds([uid], me.orgId)).length) return res.status(404).json({ error: "Staff member not found." });
  const password = String(req.body.password || "");
  if (password.length < 8) return res.status(400).json({ error: "Use a password of at least 8 characters." });
  try {
    await auth.updateUser(uid, { password: password });
  } catch (e) {
    return res.status(400).json({ error: "Could not change the password. Try again." });
  }
  res.json({ ok: true });
}));

/* ---------- teacher pay ---------- */

// Lessons a teacher is paid for. A student no-show is a done lesson with noShow: true.
const PAID_STATUSES = ["done"];
const MAX_RATE = 100000;

// A rate from the form: null when left empty, NaN when it is not a usable amount.
function rateValue(value) {
  if (value === undefined || value === null || String(value).trim() === "") return null;
  const n = Number(String(value).replace(",", "."));
  if (!isFinite(n) || n < 0 || n > MAX_RATE) return NaN;
  return Math.round(n * 100) / 100;
}

// The owner sets a staff member's hourly rates: one for individual lessons, one for group
// lessons. Each change is kept with its date, so earlier lessons keep the rate they had;
// lessons from before the first rate use that first rate.
// Whether a teacher sees the phone numbers of the students they teach (off unless the owner
// turns it on, per teacher).
app.post("/tutors/:uid/see-phones", wrap(async (req, res) => {
  const me = await requireTutor(req, res);
  if (!me) return;
  const uid = cleanText(req.params.uid, 128);
  if (!(await validStaffIds([uid], me.orgId)).length) return res.status(404).json({ error: "Not found." });
  const ref = db.collection("users").doc(uid);
  if ((await ref.get()).data().role !== "teacher") return res.status(400).json({ error: "Owners always see phone numbers." });
  await ref.update({ seePhones: req.body.allow === true, updatedAt: TS.now() });
  res.json({ ok: true, seePhones: req.body.allow === true });
}));

app.post("/tutors/:uid/pay", wrap(async (req, res) => {
  const me = await requireTutor(req, res);
  if (!me) return;
  const uid = req.params.uid;
  if (!(await validStaffIds([uid], me.orgId)).length) return res.status(404).json({ error: "Staff member not found." });
  const rate = rateValue(req.body.rate);
  const groupRate = rateValue(req.body.groupRate);
  if (Number.isNaN(rate) || Number.isNaN(groupRate)) {
    return res.status(400).json({ error: "Enter each rate as an amount per hour, for example 50 or 62.5." });
  }
  const ref = db.collection("users").doc(uid);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const history = Array.isArray(snap.data().payRates) ? snap.data().payRates : [];
    tx.update(ref, {
      payRate: rate,
      groupPayRate: groupRate,
      payRates: history.concat([{ from: TS.now(), rate: rate, groupRate: groupRate }]).slice(-50)
    });
  });
  res.json({ ok: true, payRate: rate, groupPayRate: groupRate });
}));

// The rate that applied at a moment: the latest change made before it, or the first one
// for anything earlier. null when no rate was ever set.
function rateAt(user, when, group) {
  const list = (Array.isArray(user && user.payRates) ? user.payRates : [])
    .map((r) => ({ at: toDate(r.from), rate: group ? r.groupRate : r.rate }))
    .filter((r) => r.at)
    .sort((a, b) => a.at - b.at);
  if (!list.length) return null;
  let pick = list[0];
  for (const r of list) if (r.at.getTime() <= when.getTime()) pick = r;
  return typeof pick.rate === "number" ? pick.rate : null;
}

// For lessons marked before "who taught" was recorded: the only teacher, or the owner when
// nobody is assigned; "" when it cannot be told.
function legacyTeacher(x, ownerUid) {
  const list = Array.isArray(x && x.teachers) ? x.teachers.filter(Boolean) : [];
  if (!list.length) return ownerUid;
  return list.length === 1 ? list[0] : "";
}

// Pay for one month (?month=YYYY-MM, in the school's time zone). The owner gets every staff
// member and the lessons nobody is set for; a teacher gets only their own.
app.get("/pay", wrap(async (req, res) => {
  const me = await requireStaff(req, res);
  if (!me) return;
  const settings = await appSettings();
  const tz = settings.timezone;
  const m = /^(\d{4})-(\d{2})$/.exec(String(req.query.month || ""));
  const nowParts = zonedParts(new Date(), tz);
  const year = m ? Number(m[1]) : Number(nowParts.year);
  const month = m ? Number(m[2]) : Number(nowParts.month);
  if (month < 1 || month > 12) return res.status(400).json({ error: "Choose a month." });
  const from = zonedDate(year, month, 1, 0, 0, tz);
  const to = zonedDate(month === 12 ? year + 1 : year, month === 12 ? 1 : month + 1, 1, 0, 0, tz);

  const owner = isOwner(me);
  const staffSnap = await db.collection("users").where("role", "in", ["tutor", "teacher"]).get();
  const staff = {};
  staffSnap.docs.forEach((d) => {
    const u = d.data();
    if (me.orgId && u.orgId && u.orgId !== me.orgId) return;
    if (!owner && d.id !== me.uid) return;
    staff[d.id] = Object.assign({ uid: d.id }, u);
  });

  const snap = await db.collection("lessons").where("start", ">=", TS.fromDate(from)).where("start", "<", TS.fromDate(to)).get();
  const lessons = snap.docs.map((d) => Object.assign({ id: d.id }, d.data()))
    .filter((l) => PAID_STATUSES.indexOf(l.status) !== -1 && (!me.orgId || !l.orgId || l.orgId === me.orgId));

  // The owner also gets what the month's lessons earned (each lesson record at its student's
  // price per lesson) and the cash that came in; teachers never get prices.
  const prices = owner ? await lessonPriceIndex(me.orgId) : null;
  const earnedFor = (l) => {
    if (!prices) return null;
    const list = prices[l.student];
    if (!list || !list.length) return null;
    const at = toDate(l.start).getTime();
    let pick = list[0];
    for (const p of list) if (p.at <= at) pick = p;
    return pick.perLesson;
  };
  let unpricedRecords = 0;

  // One group session is one paid lesson, however many members it has.
  const map = await studentsMap();
  const groupCache = {};
  const items = [];
  const sessions = {};
  for (const l of lessons) {
    const start = toDate(l.start);
    if (!start) continue;
    let who = typeof l.taughtBy === "string" ? l.taughtBy : null;
    if (l.group) {
      const key = l.group + "|" + start.getTime();
      if (!sessions[key]) {
        if (groupCache[l.group] === undefined) groupCache[l.group] = await getGroup(l.group);
        const g = groupCache[l.group];
        sessions[key] = { group: true, start: start, minutes: Number(l.duration) || 60, name: (g && g.name) || l.groupName || "Group",
          who: who, fallback: legacyTeacher(g, ownerUidOf(staffSnap, me)), lessonIds: [], earned: 0 };
        items.push(sessions[key]);
      }
      if (!sessions[key].who && who) sessions[key].who = who;
      sessions[key].lessonIds.push(l.id);
      const e = earnedFor(l);
      if (e === null) unpricedRecords += 1; else sessions[key].earned += e;
    } else {
      const st = map[l.student];
      const e = earnedFor(l);
      if (e === null) unpricedRecords += 1;
      items.push({ group: false, noShow: !!l.noShow, lateCancel: !!l.lateCancel, start: start, minutes: Number(l.duration) || 60, name: st ? st.name : "Student",
        who: who, fallback: legacyTeacher(st, ownerUidOf(staffSnap, me)), lessonIds: [l.id], studentId: l.student, earned: e || 0 });
    }
  }

  const rows = {};
  const unassigned = [];
  let unassignedEarned = 0;
  items.sort((a, b) => a.start - b.start);
  for (const it of items) {
    const uid = it.who === null ? it.fallback : it.who;
    if (!uid) {
      if (owner) unassigned.push({ date: iso(it.start), name: it.name, group: it.group, minutes: it.minutes, lessonIds: it.lessonIds });
      unassignedEarned += it.earned || 0;
      continue;
    }
    const u = staff[uid];
    if (!u) continue; // another teacher's (hidden from a teacher), or an account removed since
    if (!rows[uid]) {
      rows[uid] = { uid: uid, name: u.name || u.email || "", role: u.role, self: uid === me.uid,
        payRate: typeof u.payRate === "number" ? u.payRate : null, groupPayRate: typeof u.groupPayRate === "number" ? u.groupPayRate : null,
        lessons: 0, groupLessons: 0, minutes: 0, amount: 0, unpriced: 0, earned: 0, lines: [] };
    }
    const r = rows[uid];
    r.earned += it.earned || 0;
    const rate = rateAt(u, it.start, it.group);
    const amount = rate === null ? null : Math.round(rate * it.minutes / 60 * 100) / 100;
    if (it.group) r.groupLessons += 1; else r.lessons += 1;
    r.minutes += it.minutes;
    if (amount === null) r.unpriced += 1; else r.amount = Math.round((r.amount + amount) * 100) / 100;
    r.lines.push({ date: iso(it.start), name: it.name, group: it.group, noShow: !!it.noShow, lateCancel: !!it.lateCancel, minutes: it.minutes, rate: rate, amount: amount, lessonIds: it.lessonIds });
  }
  const emptyRow = (uid) => {
    const u = staff[uid];
    return { uid: uid, name: u.name || u.email || "", role: u.role, self: uid === me.uid,
      payRate: typeof u.payRate === "number" ? u.payRate : null, groupPayRate: typeof u.groupPayRate === "number" ? u.groupPayRate : null,
      lessons: 0, groupLessons: 0, minutes: 0, amount: 0, unpriced: 0, earned: 0, lines: [] };
  };
  // A teacher with nothing this month still sees their own line.
  if (!owner && !rows[me.uid] && staff[me.uid]) rows[me.uid] = emptyRow(me.uid);
  // What was recorded as paid for this month (a teacher sees only their own).
  const ym = year + "-" + String(month).padStart(2, "0");
  const payoutSnap = await db.collection("payouts").where("month", "==", ym).get();
  payoutSnap.docs.forEach((d) => {
    const po = d.data();
    if (!staff[po.uid] || (me.orgId && po.orgId && po.orgId !== me.orgId)) return;
    if (!rows[po.uid]) rows[po.uid] = emptyRow(po.uid);
    const at = toDate(po.paidAt);
    rows[po.uid].payout = { amount: Number(po.amount) || 0, note: po.note || "", paidAt: at ? at.toISOString() : null };
  });
  Object.keys(rows).forEach((k) => { if (!rows[k].payout) rows[k].payout = null; });
  const list = Object.keys(rows).map((k) => rows[k]).sort((a, b) => (a.self === b.self ? a.name.localeCompare(b.name) : a.self ? 1 : -1));
  const round = (n) => Math.round(n * 100) / 100;
  let profit = null;
  if (owner) {
    const paySnap = await db.collection("payments").where("paidAt", ">=", TS.fromDate(from)).where("paidAt", "<", TS.fromDate(to)).get();
    const cashIn = paySnap.docs.map((d) => d.data())
      .filter((p) => p.paid && (!me.orgId || !p.orgId || p.orgId === me.orgId))
      .reduce((n, p) => n + (Number(p.amount) || 0), 0);
    const byTeacher = list.map((t) => ({ uid: t.uid, name: t.name, self: t.self, earned: round(t.earned), pay: t.amount, profit: round(t.earned - t.amount) }));
    const earned = round(list.reduce((n, t) => n + t.earned, 0) + unassignedEarned);
    const pay = round(list.reduce((n, t) => n + t.amount, 0));
    profit = { cashIn: round(cashIn), earned: earned, pay: pay, profit: round(earned - pay), unassignedEarned: round(unassignedEarned),
      unpricedLessons: unpricedRecords, byTeacher: byTeacher };
  }
  list.forEach((t) => { delete t.earned; });
  res.json({ month: ym, currency: settings.currency, teachers: list, unassigned: owner ? unassigned : [], profit: profit });
}));

// The owner says who taught lessons that are already paid (done): one lesson, or every
// member's record of one group session. Body: { lessonIds: [...], taughtBy }.
app.post("/pay/taught-by", wrap(async (req, res) => {
  const me = await requireTutor(req, res);
  if (!me) return;
  const ids = Array.isArray(req.body.lessonIds) ? req.body.lessonIds.map((v) => cleanText(v, 60)).filter(Boolean).slice(0, 60) : [];
  if (!ids.length) return res.status(400).json({ error: "Choose a lesson." });
  const chosen = await chosenTeacher(me, req.body.taughtBy === undefined ? "" : req.body.taughtBy);
  if (chosen === null) return res.status(400).json({ error: "Choose a teacher of this school." });
  let changed = 0;
  let first = null;
  const before = new Set();
  for (const id of ids) {
    const l = await getLesson(id);
    if (!l || PAID_STATUSES.indexOf(l.status) === -1) continue;
    if (me.orgId && l.orgId && l.orgId !== me.orgId) continue;
    if (typeof l.taughtBy === "string" && l.taughtBy !== chosen) before.add(l.taughtBy);
    if (!first) first = l;
    await db.collection("lessons").doc(id).update({ taughtBy: chosen, updatedAt: TS.now() });
    changed += 1;
  }
  if (!changed) return res.status(400).json({ error: "Only lessons marked done can be given a teacher." });
  // The teachers whose pay this moves are told: whoever had the lesson, and whoever gets it.
  const lost = Array.from(before).filter((u) => u && u !== me.uid);
  const gained = before.size && chosen && chosen !== me.uid ? [chosen] : [];
  if (lost.length || gained.length) {
    const timeZone = await appTimezone();
    const when = new Intl.DateTimeFormat("en-GB", { timeZone: timeZone, day: "numeric", month: "short", year: "numeric" }).format(toDate(first.start));
    let what = first.groupName || "";
    if (!what) {
      const st = await db.collection("students").doc(first.student || "-").get();
      what = st.exists ? st.data().name || "a student" : "a student";
    }
    const nameOf = async (uid) => {
      if (!uid) return "nobody yet";
      const u = await db.collection("users").doc(uid).get();
      return u.exists ? u.data().name || u.data().email || "another teacher" : "another teacher";
    };
    const toName = await nameOf(chosen);
    for (const uid of lost) {
      await notifyUser(uid, { type: "pay", title: "Lesson moved off your pay", body: when + " · " + what + ": now counted as taught by " + toName + "." });
    }
    for (const uid of gained) {
      await notifyUser(uid, { type: "pay", title: "Lesson added to your pay", body: when + " · " + what + ": now counted as taught by you." });
    }
  }
  res.json({ ok: true, changed: changed });
}));

// Recording that a teacher was paid for a month: one record per teacher and month, which the
// owner can record again (a new amount) or undo. It does not lock the month: if a lesson is
// marked afterwards, the pay screen shows the difference.
const PAY_MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;
function payoutId(uid, month) { return uid + "_" + month; }
function payMonthLabel(month) {
  const m = PAY_MONTH.exec(month);
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 15)).toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}

app.post("/pay/paid", wrap(async (req, res) => {
  const me = await requireTutor(req, res);
  if (!me) return;
  const month = String(req.body.month || "");
  if (!PAY_MONTH.test(month)) return res.status(400).json({ error: "Choose a month." });
  const uid = cleanText(req.body.uid, 60);
  if (!(await validStaffIds([uid], me.orgId)).length) return res.status(404).json({ error: "Choose a teacher of this school." });
  const amount = Number(req.body.amount);
  if (req.body.amount === "" || req.body.amount === null || !isFinite(amount) || amount < 0 || amount > 1000000) {
    return res.status(400).json({ error: "Enter the amount paid." });
  }
  const paid = Math.round(amount * 100) / 100;
  const note = cleanText(req.body.note, 200);
  await db.collection("payouts").doc(payoutId(uid, month)).set({
    uid: uid, month: month, orgId: me.orgId || "", amount: paid, note: note, paidAt: TS.now(), paidBy: me.uid
  });
  if (uid !== me.uid) {
    const settings = await appSettings();
    await notifyUser(uid, {
      type: "pay",
      title: "Pay recorded for " + payMonthLabel(month),
      body: settings.currency + " " + paid + (note ? " · " + note : ""),
      dedupeKey: "payout:" + uid + ":" + month + ":" + paid + ":" + Date.now(),
      link: "/"
    });
  }
  res.json({ ok: true });
}));

app.post("/pay/unpaid", wrap(async (req, res) => {
  const me = await requireTutor(req, res);
  if (!me) return;
  const month = String(req.body.month || "");
  if (!PAY_MONTH.test(month)) return res.status(400).json({ error: "Choose a month." });
  const uid = cleanText(req.body.uid, 60);
  if (!uid || uid.indexOf("/") !== -1) return res.status(404).json({ error: "Not found." });
  const ref = db.collection("payouts").doc(payoutId(uid, month));
  const snap = await ref.get();
  if (!snap.exists || (me.orgId && snap.data().orgId && snap.data().orgId !== me.orgId)) return res.status(404).json({ error: "Not found." });
  await ref.delete();
  res.json({ ok: true });
}));

// Per student, the price per lesson of each package that cost something (free packages, such as
// referral rewards, are left out), oldest first. A lesson is valued at the latest one bought before
// it, or the first one for anything earlier. An estimate: lessons are not tied to a package.
async function lessonPriceIndex(orgId) {
  const snap = await db.collection("payments").get();
  const out = {};
  snap.docs.forEach((d) => {
    const p = d.data();
    if (orgId && p.orgId && p.orgId !== orgId) return;
    const amount = Number(p.amount) || 0;
    const size = Number(p.size) || 0;
    const at = toDate(p.createdAt);
    if (amount <= 0 || size <= 0 || !at || !p.student) return;
    (out[p.student] = out[p.student] || []).push({ at: at.getTime(), perLesson: amount / size });
  });
  Object.keys(out).forEach((k) => out[k].sort((a, b) => a.at - b.at));
  return out;
}

// The owner's uid, for lessons from before "who taught" was recorded with nobody assigned.
function ownerUidOf(staffSnap, me) {
  if (isOwner(me)) return me.uid;
  const o = staffSnap.docs.find((d) => d.data().role === "tutor" && (!me.orgId || !d.data().orgId || d.data().orgId === me.orgId));
  return o ? o.id : "";
}

app.delete("/tutors/:uid", wrap(async (req, res) => {
  const me = await requireTutor(req, res);
  if (!me) return;
  if (req.params.uid === me.uid) return res.status(400).json({ error: "You cannot remove your own account here." });
  const snap = await db.collection("users").doc(req.params.uid).get();
  if (!snap.exists || (snap.data().role !== "tutor" && snap.data().role !== "teacher")) {
    return res.status(404).json({ error: "Staff member not found." });
  }
  // Take them off every student and group first, so nobody keeps access through a list.
  const uid = req.params.uid;
  const touched = [];
  const assigned = await db.collection("students").where("teacherIds", "array-contains", uid).get();
  for (const d of assigned.docs) {
    const x = d.data();
    await d.ref.update({
      teachers: (Array.isArray(x.teachers) ? x.teachers : []).filter((t) => t !== uid),
      cover: (Array.isArray(x.cover) ? x.cover : []).filter((c) => c && c.uid !== uid),
      updatedAt: TS.now()
    });
    touched.push(d.id);
  }
  // Groups they teach or cover. Cover holds { uid, until }, which array-contains cannot
  // match on a uid, so every group is looked at.
  const allGroups = await db.collection("groups").get();
  for (const d of allGroups.docs) {
    const g = d.data();
    const teachers = Array.isArray(g.teachers) ? g.teachers : [];
    const cover = Array.isArray(g.cover) ? g.cover : [];
    if (teachers.indexOf(uid) === -1 && !cover.some((c) => c && c.uid === uid)) continue;
    await d.ref.update({
      teachers: teachers.filter((t) => t !== uid),
      cover: cover.filter((c) => c && c.uid !== uid),
      updatedAt: TS.now()
    });
    (Array.isArray(g.members) ? g.members : []).forEach((m) => touched.push(m));
  }
  await restampMany(touched);

  const batch = db.batch();
  const notes = await db.collection("notifications").where("user", "==", req.params.uid).get();
  notes.docs.forEach((d) => batch.delete(d.ref));
  const devices = await db.collection("pushSubscriptions").doc(req.params.uid).collection("devices").get();
  devices.docs.forEach((d) => batch.delete(d.ref));
  batch.delete(db.collection("users").doc(req.params.uid));
  await batch.commit();
  try {
    await auth.deleteUser(req.params.uid);
  } catch (e) {
    // account already gone
  }
  // If that was the last tutor, the claim on the first account is handed back, so the
  // setup page can be used again.
  const left = await db.collection("users").where("role", "==", "tutor").get();
  if (left.empty) await db.collection("config").doc("tutor").delete().catch(() => {});
  res.json({ ok: true });
}));

// Everything in one call, so the tutor can download a spreadsheet of the records.
app.get("/export", wrap(async (req, res) => {
  if (!(await requireTutor(req, res))) return;
  const [studentsSnap, lessonsSnap, historySnap, paymentsSnap, groupsSnap, privateSnap] = await Promise.all([
    db.collection("students").get(),
    db.collection("lessons").orderBy("start").get(),
    db.collection("history").orderBy("createdAt").get(),
    db.collection("payments").orderBy("createdAt").get(),
    db.collection("groups").get(),
    db.collection("studentPrivate").get()
  ]);
  const privateMap = {};
  privateSnap.docs.forEach((d) => { privateMap[d.id] = d.data(); });
  res.json({
    students: studentsSnap.docs.map((d) => {
      const o = serialize(d);
      const p = privateMap[d.id] || {};
      PRIVATE_FIELDS.forEach((k) => { o[k] = p[k] !== undefined ? p[k] : (o[k] || ""); });
      return o;
    }),
    lessons: lessonsSnap.docs.map(serialize),
    history: historySnap.docs.map(serialize),
    payments: paymentsSnap.docs.map(serializePayment),
    groups: groupsSnap.docs.map(serializeGroup)
  });
}));

app.use((req, res) => res.status(404).json({ error: "Unknown endpoint." }));

// Firebase Hosting forwards the full path, so the app is reachable at /api/... (and at / for direct calls).
const root = express();
root.use("/api", app);
root.use("/", app);

exports.api = onRequest(root);

// Every five minutes. The reminders need no more: the "coming up" one goes out as soon
// as a lesson enters the next day, and the half hour one has half an hour of room.
exports.scheduler = onSchedule({ schedule: "every 5 minutes", timeZone: "UTC" }, async () => {
  await runScheduler();
});
