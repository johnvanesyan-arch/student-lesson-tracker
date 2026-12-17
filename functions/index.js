const { onRequest } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, Timestamp } = require("firebase-admin/firestore");
const { getAuth } = require("firebase-admin/auth");
const express = require("express");
const webpush = require("web-push");
const { accessFields, orgField, newStudentFields, computeTeacherIds, activeCover, sameList } = require("./lib/access");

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

async function appSettings() {
  const snap = await db.collection("config").doc("app").get();
  const data = snap.exists ? snap.data() : {};
  return { timezone: await appTimezone(), currency: cleanText(data.currency, 8) || DEFAULT_CURRENCY };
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

async function getLesson(id) {
  const snap = await db.collection("lessons").doc(id).get();
  return snap.exists ? Object.assign({ id: snap.id }, snap.data()) : null;
}

async function addHistory(student, type, delta, after, note) {
  await db.collection("history").add(Object.assign({
    student: student.id,
    user: student.user || "",
    type: type,
    delta: delta,
    after: after,
    note: note || "",
    createdAt: TS.now()
  }, accessFields(student)));
}

/* ---------- skipped weekly times ---------- */
// The scheduler fills in every weekly time that is still free. A weekly lesson that was
// cancelled, moved or deleted must not come back, so the time it used to occupy is remembered here.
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
    o.cover = o.cover.filter((c) => c && c.uid).map((c) => Object.assign({ uid: c.uid, until: iso(c.until) }, c.for ? { for: c.for } : {}));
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

async function sendReminders(timeZone, map) {
  const now = new Date();
  const soon = new Date(now.getTime() + 25 * 3600000);
  const snap = await db.collection("lessons")
    .where("status", "==", "scheduled")
    .where("start", ">=", TS.fromDate(now))
    .where("start", "<=", TS.fromDate(soon))
    .orderBy("start")
    .limit(300)
    .get();

  for (const doc of snap.docs) {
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

async function runScheduler() {
  const timeZone = await appTimezone();
  const snap = await db.collection("students").get();
  const students = snap.docs.map((d) => Object.assign({ id: d.id }, d.data()));
  const map = {};
  students.forEach((s) => {
    map[s.id] = s;
  });

  // Cover that has ended is taken off, and who may see the student is worked out again
  // (PLAN section 11). Done first, so the lessons made below carry the right list.
  for (const s of students) {
    const cover = Array.isArray(s.cover) ? s.cover : [];
    if (!cover.length) continue;
    const active = cover.filter((c) => activeCover({ cover: [c] }).length > 0);
    if (active.length === cover.length) continue;
    // Restamp first (computeTeacherIds already leaves ended entries out), then remove the entries.
    // If the restamp fails, the ended entries stay and the next run tries again.
    s.teacherIds = await restampStudent(s.id);
    await db.collection("students").doc(s.id).update({ cover: active });
    s.cover = active;
  }

  // Groups first, so a group time wins over an individual weekly time at the same moment.
  // Ended group cover comes off first too, and the members are worked out again.
  const groupsSnap = await db.collection("groups").get();
  for (const doc of groupsSnap.docs) {
    const g = Object.assign({ id: doc.id }, doc.data());
    const cover = Array.isArray(g.cover) ? g.cover : [];
    if (cover.length) {
      const active = cover.filter((c) => activeCover({ cover: [c] }).length > 0);
      if (active.length !== cover.length) {
        // Members first, then the group, for the same reason as above.
        for (const id of new Set(Array.isArray(g.members) ? g.members : [])) {
          const ids = await restampStudent(id);
          if (ids && map[id]) map[id].teacherIds = ids;
        }
        await doc.ref.update({ cover: active });
        g.cover = active;
      }
    }
    await generateForGroup(g, map, timeZone);
  }
  for (const s of students) {
    await generateForStudent(s, timeZone);
  }
  await sendReminders(timeZone, map);
  await packageAlerts(students);
  await tutorSummary(timeZone, map);
}

/* ---------- http api ---------- */

const app = express();
app.use(express.json({ limit: "1mb" }));

const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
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
    user = await auth.createUser({ email: email, password: password, displayName: name, emailVerified: true });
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
  await runScheduler();
  res.json({ ok: true });
}));

/* invites */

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
    let newUser;
    try {
      newUser = await auth.createUser({ email: newEmail, password: newPassword, displayName: newName, emailVerified: true });
    } catch (e) {
      return res.status(400).json({ error: "Could not create the account. That email may already be registered." });
    }
    const ref = await db.collection("students").add(Object.assign({
      user: newUser.uid, inviteToken: "", inviteEmail: newEmail, name: newName, note: "",
      bought: 0, packageSize: 0, remaining: 0, perWeek: 0, threshold: 2, paused: false,
      slots: [], phone: "", referralCode: randomToken(), referredBy: referrer.id,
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

  let user;
  try {
    user = await auth.createUser({ email: email, password: password, displayName: name, emailVerified: true });
  } catch (e) {
    return res.status(400).json({ error: "Could not create the account. That email may already be registered." });
  }

  const batch = db.batch();
  batch.set(db.collection("users").doc(user.uid), Object.assign({ name: name, email: email, role: "student", createdAt: TS.now() }, orgField(student)));
  batch.update(db.collection("students").doc(student.id), { user: user.uid, inviteToken: "", updatedAt: TS.now() });
  for (const coll of ["lessons", "history"]) {
    const rows = await db.collection(coll).where("student", "==", student.id).get();
    rows.docs.forEach((d) => {
      if (!d.data().user) batch.update(d.ref, { user: user.uid });
    });
  }
  await batch.commit();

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
  const ref = await db.collection("students").add(Object.assign({ user: "", inviteToken: "", createdAt: TS.now(), updatedAt: TS.now() }, parsed.value, access));
  const student = Object.assign({ id: ref.id }, parsed.value, access, { user: "" });
  await addHistory(student, "start", student.remaining, student.remaining, "Package of " + student.bought + " lessons");
  await addPayment(student, student.bought, price.value, !!req.body.paid, "First package");
  await refreshUnpaid(student.id);
  await generateForStudent(student, await appTimezone());
  res.status(201).json({ student: serialize(await ref.get()) });
}));

app.patch("/students/:id", wrap(async (req, res) => {
  const me = await requireTutor(req, res);
  if (!me) return;
  const current = await getStudent(req.params.id);
  if (!current) return res.status(404).json({ error: "Student not found." });

  const merged = readStudentBody(Object.assign({}, current, req.body));
  if (merged.error) return res.status(400).json({ error: merged.error });
  const next = merged.value;
  const slotsChanged = JSON.stringify(current.slots || []) !== JSON.stringify(next.slots);
  const remainingChanged = Number(current.remaining) !== next.remaining;
  const nameChanged = current.name !== next.name;
  const pausedChanged = !!current.paused !== !!next.paused;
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
  await db.collection("students").doc(current.id).update(Object.assign({ updatedAt: TS.now() }, next));
  if (teachersChanged) await restampStudent(current.id);
  const student = await getStudent(current.id);
  const timeZone = await appTimezone();

  if (remainingChanged) {
    await addHistory(student, "adjust", next.remaining - Number(current.remaining), next.remaining, cleanText(req.body.adjustNote, 200) || "Edited by tutor");
  }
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
  res.json({ student: serialize(await db.collection("students").doc(current.id).get()) });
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
  await batch.commit();

  for (const doc of groupsSnap.docs) {
    const g = doc.data();
    await doc.ref.update({
      members: (Array.isArray(g.members) ? g.members : []).filter((id) => id !== student.id),
      updatedAt: TS.now()
    });
    await refreshGroupSnapshots(Object.assign({ id: doc.id }, g));
  }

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
async function undoLessonDone(lesson, student, timeZone) {
  await db.collection("lessons").doc(lesson.id).update({ status: "scheduled", markedByDay: null, updatedAt: TS.now() });
  const counted = !!lesson.alreadyCounted;
  const remaining = counted ? Number(student.remaining) : Number(student.remaining) + 1;
  if (!counted) {
    await db.collection("students").doc(student.id).update({ remaining: remaining, updatedAt: TS.now() });
  }
  await addHistory(student, "undo", counted ? 0 : 1, remaining, "Lesson on " + whenText(lesson.start, timeZone) + (counted ? " (already counted in the package)" : "") + " put back");
  if (student.user) {
    await notifyUser(student.user, {
      type: "schedule",
      title: "Your lesson is back on the schedule",
      body: whenText(lesson.start, timeZone) + (counted ? "" : " — you have " + lessonsLeft(remaining) + " left.")
    });
  }
  return remaining;
}

// Marks one lesson done and takes one lesson from the student's package.
// A lesson that was already counted when the package was set up keeps the count
// as it is, so the package is not charged for it twice.
async function markLessonDone(lesson, student, timeZone, marker) {
  if (lesson) {
    const change = { status: "done", requestStatus: "", updatedAt: TS.now() };
    if (marker) change.markedByDay = marker;
    await db.collection("lessons").doc(lesson.id).update(change);
  }
  const counted = !!(lesson && lesson.alreadyCounted);
  const remaining = counted ? Number(student.remaining) : Number(student.remaining) - 1;
  if (!counted) {
    await db.collection("students").doc(student.id).update({ remaining: remaining, updatedAt: TS.now() });
  }
  const note = lesson
    ? (lesson.groupName ? "Group lesson on " : "Lesson on ") + whenText(lesson.start, timeZone) + (counted ? " (already counted in the package)" : "")
    : "Lesson taken";
  await addHistory(student, "lesson", counted ? 0 : -1, remaining, note);
  if (student.user) {
    await notifyUser(student.user, {
      type: "schedule",
      title: "Lesson marked done",
      body: counted ? "Your tutor recorded an earlier lesson." : "You have " + lessonsLeft(remaining) + " left."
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
  // A lesson that was already counted in the package does not use a lesson up.
  if (!lesson || !lesson.alreadyCounted) {
    if (Number(student.remaining) <= 0) return res.status(400).json({ error: "No lessons left. Add a new package first." });
  }
  const timeZone = await appTimezone();
  const remaining = await markLessonDone(lesson, student, timeZone);
  res.json({ student: serialize(await db.collection("students").doc(student.id).get()), lesson: lesson });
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
  const remaining = Number(student.remaining) + size;
  // "bought" is everything the student can still take, so leftover lessons stay counted.
  await db.collection("students").doc(student.id).update({ remaining: remaining, bought: remaining, packageSize: size, updatedAt: TS.now() });
  const updated = await getStudent(student.id);
  await addHistory(updated, "package", size, remaining, cleanText(req.body.note, 200));
  await addPayment(updated, size, price.value, !!req.body.paid, cleanText(req.body.note, 200));
  await refreshUnpaid(updated.id);
  if (updated.user) {
    await notifyUser(updated.user, { type: "package", title: "New package added", body: "+" + size + " lessons. You now have " + lessonsLeft(remaining) + "." });
  }
  await maybeGrantReferralBonus(updated, size);
  const fresh = await getStudent(student.id);
  await generateForStudent(fresh, await appTimezone());
  await generateForStudentGroups(fresh, await appTimezone());
  res.json({ student: serialize(await db.collection("students").doc(student.id).get()) });
}));

app.post("/students/:id/adjust", wrap(async (req, res) => {
  if (!(await requireTutor(req, res))) return;
  const remaining = int(req.body.remaining, 0, 1000);
  if (remaining === null) return res.status(400).json({ error: "Lessons left cannot be negative." });
  const student = await getStudent(req.params.id);
  if (!student) return res.status(404).json({ error: "Student not found." });
  const delta = remaining - Number(student.remaining);
  if (delta === 0) return res.json({ student: serialize(await db.collection("students").doc(student.id).get()) });
  await db.collection("students").doc(student.id).update({ remaining: remaining, updatedAt: TS.now() });
  const updated = await getStudent(student.id);
  await addHistory(updated, "adjust", delta, remaining, cleanText(req.body.note, 200));
  if (updated.user) {
    await notifyUser(updated.user, { type: "package", title: "Your lesson count was updated", body: "You now have " + lessonsLeft(remaining) + " left." });
  }
  await generateForStudent(updated, await appTimezone());
  await generateForStudentGroups(updated, await appTimezone());
  res.json({ student: serialize(await db.collection("students").doc(student.id).get()) });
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
function coverEntryError(student, uid, until, now) {
  if (!uid) return "Choose who covers.";
  if (!until || until.getTime() <= now) return "The cover must end in the future.";
  if (until.getTime() > now + COVER_MAX_DAYS * 86400000) {
    return "Cover can last " + COVER_MAX_DAYS + " days at most. For longer, make them a regular teacher instead.";
  }
  if (listHas(student.teachers, uid)) return "That person already teaches " + student.name + ".";
  return "";
}

// A cover entry to store. Cover made by "Cover all" carries `for` (the absent teacher), so ending
// it later finds the entry even if that teacher has since left the student or group; an entry
// that stays in an edited list keeps it.
function coverEntry(uid, until, previous) {
  const old = (Array.isArray(previous) ? previous : []).find((c) => c && c.uid === uid);
  const entry = { uid: uid, until: TS.fromDate(until) };
  if (old && old.for) entry.for = old.for;
  return entry;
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
    if (uid && listHas(student.teachers, uid) && kept.indexOf(uid) !== -1) continue; // now a permanent teacher
    const problem = coverEntryError(student, uid, until, now);
    if (problem) return res.status(400).json({ error: problem });
    if (!byUid[uid] || byUid[uid].getTime() < until.getTime()) byUid[uid] = until;
  }
  const valid = await validStaffIds(Object.keys(byUid), student.orgId || me.orgId);
  if (valid.length !== Object.keys(byUid).length) return res.status(400).json({ error: "Cover must be a staff account of this school." });

  const before = activeCover(student);
  const cover = valid.map((uid) => coverEntry(uid, byUid[uid], student.cover));
  await db.collection("students").doc(student.id).update({ cover: cover, updatedAt: TS.now() });
  await restampStudent(student.id);

  // Tell each new cover teacher which student they now have.
  const timeZone = await appTimezone();
  for (const c of cover) {
    if (before.indexOf(c.uid) !== -1) continue;
    await notifyUser(c.uid, {
      type: "schedule",
      title: "You are covering " + student.name,
      body: "Until " + whenText(c.until.toDate(), timeZone) + ". They are in your students list now."
    });
  }
  res.json({ cover: cover.map((c) => ({ uid: c.uid, until: iso(c.until) })) });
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
    if (uid && listHas(label.teachers, uid) && kept.indexOf(uid) !== -1) continue; // now a permanent teacher
    const problem = coverEntryError(label, uid, until, now);
    if (problem) return res.status(400).json({ error: problem });
    if (!byUid[uid] || byUid[uid].getTime() < until.getTime()) byUid[uid] = until;
  }
  const valid = await validStaffIds(Object.keys(byUid), group.orgId || me.orgId);
  if (valid.length !== Object.keys(byUid).length) return res.status(400).json({ error: "Cover must be a staff account of this school." });

  const before = activeCover(group);
  const cover = valid.map((uid) => coverEntry(uid, byUid[uid], group.cover));
  await db.collection("groups").doc(group.id).update({ cover: cover, updatedAt: TS.now() });
  await restampMany(Array.isArray(group.members) ? group.members : []);

  const timeZone = await appTimezone();
  for (const c of cover) {
    if (before.indexOf(c.uid) !== -1) continue;
    await notifyUser(c.uid, {
      type: "schedule",
      title: "You are covering " + (group.name || "a group"),
      body: "Until " + whenText(c.until.toDate(), timeZone) + ". The group's lessons are yours to run until then."
    });
  }
  res.json({ cover: cover.map((c) => ({ uid: c.uid, until: iso(c.until) })) });
}));

// Cover for all of one teacher's own students at once (a teacher away for a while), or end it.
// Body: { by, until } or { by, end: true }. Covers the students whose own teachers include :uid
// and the groups whose teachers include :uid.
app.post("/tutors/:uid/cover", wrap(async (req, res) => {
  const me = await requireTutor(req, res);
  if (!me) return;
  const absent = req.params.uid;
  const by = cleanText(req.body.by, 128);
  const end = req.body.end === true;
  if (!by) return res.status(400).json({ error: "Choose who covers." });
  if (by === absent) return res.status(400).json({ error: "Choose someone else to cover." });
  const until = end ? null : toDate(req.body.until);
  const now = Date.now();
  if (!end) {
    const problem = coverEntryError({ teachers: [], name: "" }, by, until, now);
    if (problem) return res.status(400).json({ error: problem });
  }
  if (!(await validStaffIds([by], me.orgId)).length) return res.status(400).json({ error: "Cover must be a staff account of this school." });

  // Adding: the absent teacher's own non-archived students and groups. Ending: those, archived
  // ones too, and anything still carrying cover made for this absence (`for`), even where the
  // absent teacher is no longer a teacher.
  const madeFor = (x) => (Array.isArray(x.cover) ? x.cover : []).some((c) => c && c.uid === by && c.for === absent);
  const inScope = (x) => (!me.orgId || !x.orgId || x.orgId === me.orgId) &&
    (end ? (listHas(x.teachers, absent) || madeFor(x)) : (listHas(x.teachers, absent) && !x.archived));
  const snap = end ? await db.collection("students").get()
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
      const mine = current.find((c) => c.uid === by);
      if (mine && toDate(mine.until).getTime() >= until.getTime()) continue; // already covered at least that long
      next = current.filter((c) => c.uid !== by);
      if (next.length >= COVER_MAX_ENTRIES) { skipped.push({ id: st.id, name: st.name, reason: "already has " + COVER_MAX_ENTRIES + " cover teachers" }); continue; }
      next.push({ uid: by, until: TS.fromDate(until), for: absent });
    }
    await db.collection("students").doc(st.id).update({ cover: next, updatedAt: TS.now() });
    await restampStudent(st.id);
    changed.push({ id: st.id, name: st.name });
  }

  const groupsSnap = end ? await db.collection("groups").get()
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
      const mine = current.find((c) => c.uid === by);
      if (mine && toDate(mine.until).getTime() >= until.getTime()) continue;
      next = current.filter((c) => c.uid !== by);
      if (next.length >= COVER_MAX_ENTRIES) { skipped.push({ id: g.id, name: g.name, group: true, reason: "already has " + COVER_MAX_ENTRIES + " cover teachers" }); continue; }
      next.push({ uid: by, until: TS.fromDate(until), for: absent });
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
          body: "Until " + whenText(until, timeZone) + ": " + names + "." });
  }
  res.json({ changed: changed, groups: changedGroups, skipped: skipped });
}));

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
  const lesson = await staffLesson(me, req.params.id, res);
  if (!lesson) return;
  // A teacher's form may echo the flag back unchanged; only a change is refused.
  if (!isOwner(me) && req.body.alreadyCounted !== undefined && !!req.body.alreadyCounted !== !!lesson.alreadyCounted) {
    return res.status(403).json({ error: "Only the owner can change how a lesson counts in the package." });
  }
  const patch = { updatedAt: TS.now() };
  const oldStart = toDate(lesson.start);
  let newStart = null;
  if (req.body.start !== undefined) {
    const start = toDate(req.body.start);
    if (!start) return res.status(400).json({ error: "Choose a valid date and time." });
    patch.start = TS.fromDate(start);
    newStart = start;
  }
  if (req.body.duration !== undefined) patch.duration = int(req.body.duration, 10, 240) || 60;
  if (req.body.note !== undefined) patch.note = cleanText(req.body.note, 300);
  if (req.body.status !== undefined) {
    if (["scheduled", "done", "cancelled"].indexOf(req.body.status) === -1) return res.status(400).json({ error: "Unknown status." });
    patch.status = req.body.status;
  }
  const flagged = req.body.alreadyCounted === undefined ? !!lesson.alreadyCounted : !!req.body.alreadyCounted;
  if (flagged !== !!lesson.alreadyCounted) patch.alreadyCounted = flagged;
  await db.collection("lessons").doc(lesson.id).update(patch);

  // The package pays for a lesson that is done and was not already counted, so the
  // count follows the lesson when its status or its flag changes. A cancelled
  // lesson never changes the count: the student keeps the credit.
  const newStatus = patch.status || lesson.status;
  const statusSwap = (lesson.status === "done" && newStatus === "scheduled") ||
    (lesson.status === "scheduled" && newStatus === "done");
  const flagSwap = flagged !== !!lesson.alreadyCounted;
  const wasCharged = lesson.status === "done" && !lesson.alreadyCounted;
  const isCharged = newStatus === "done" && !flagged;
  if ((statusSwap || (flagSwap && lesson.status === "done")) && wasCharged !== isCharged) {
    const owner = await getStudent(lesson.student);
    if (owner) {
      const left = Math.max(0, Number(owner.remaining) + (isCharged ? -1 : 1));
      await db.collection("students").doc(owner.id).update({ remaining: left, updatedAt: TS.now() });
      await addHistory(owner, isCharged ? "lesson" : "undo", isCharged ? -1 : 1, left,
        (lesson.groupName ? "Group lesson on " : "Lesson on ") + whenText(lesson.start, await appTimezone()) +
        (flagged ? " (already counted in the package)" : "") + (isCharged ? "" : " put back"));
    }
  }

  // A weekly or group time that is given up must not be filled in again by the scheduler.
  const recurring = lesson.source === "weekly" || lesson.source === "group";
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
  if (lesson.source === "weekly" || lesson.source === "group") {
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
  if (type === "reschedule") {
    const start = toDate(req.body.start);
    if (!start) return res.status(400).json({ error: "Choose the new date and time." });
    if (start <= new Date()) return res.status(400).json({ error: "Choose a time in the future." });
    patch.requestStart = TS.fromDate(start);
  }
  await db.collection("lessons").doc(lesson.id).update(patch);

  const timeZone = await appTimezone();
  const who = student ? student.name : "A student";
  await notifyStaff(student, {
    type: "request",
    title: who + (type === "cancel" ? " asked to cancel a lesson" : " asked to move a lesson"),
    body: whenText(lesson.start, timeZone) +
      (type === "reschedule" && patch.requestStart ? " → " + whenText(patch.requestStart, timeZone) : "") +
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
    requestType: "", requestStart: null, requestNote: "", requestStatus: "", updatedAt: TS.now()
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
  const student = await getStudent(lesson.student);
  const target = lesson.user || (student && student.user);
  const patch = { requestStatus: approve ? "approved" : "declined", updatedAt: TS.now() };
  if (approve && lesson.requestType === "reschedule" && lesson.requestStart) patch.start = lesson.requestStart;
  if (approve && lesson.requestType === "cancel") patch.status = "cancelled";
  await db.collection("lessons").doc(lesson.id).update(patch);
  const updated = await getLesson(lesson.id);

  // The weekly time that was given up must not come back a minute later.
  if (approve && lesson.source === "weekly") {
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
    // A lesson that was already counted in the package does not use a lesson up.
    if (!student || (!lesson.alreadyCounted && Number(student.remaining) <= 0)) { skipped++; continue; }
    await markLessonDone(lesson, student, timeZone, "day:" + dayKey(day));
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
    await undoLessonDone(lesson, student, timeZone);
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
    for (const s of [student, referrer]) {
      const remaining = Number(s.remaining) + 1;
      await db.collection("students").doc(s.id).update({ remaining: remaining, bought: Number(s.bought || 0) + 1, updatedAt: TS.now() });
      await addHistory(s, "referral", 1, remaining, "Free lesson for a friend who bought a package of " + size + " lessons");
      if (s.user) {
        await notifyUser(s.user, { type: "referral", title: "You have been given a free lesson", body: "Your friend bought a package of " + size + " lessons, so a free lesson was added to your package." });
      }
    }
    await doc.ref.update({ bonus: true, bonusAt: TS.now() });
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
  const ops = posts.docs.map((d) => (batch) => batch.delete(d.ref));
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

app.post("/groups/:id/members", wrap(async (req, res) => {
  if (!(await requireTutor(req, res))) return;
  const group = await getGroup(req.params.id);
  if (!group) return res.status(404).json({ error: "Group not found." });
  const student = await getStudent(cleanText(req.body.studentId, 60));
  if (!student) return res.status(400).json({ error: "Choose a student." });

  const members = Array.isArray(group.members) ? group.members : [];
  if (members.indexOf(student.id) !== -1) return res.status(409).json({ error: student.name + " is already in this group." });
  if (group.maxSize && members.length >= group.maxSize) {
    return res.status(409).json({ error: "This group is full (" + group.maxSize + " students at most)." });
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
  res.json({ group: serializeGroup(await db.collection("groups").doc(updated.id).get()) });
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
  res.json({ group: serializeGroup(await db.collection("groups").doc(updated.id).get()), removed: removed });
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
    const student = map[id];
    if (!student) continue;
    const remaining = Number(student.remaining || 0) + size;
    await db.collection("students").doc(id).update({ remaining: remaining, bought: remaining, packageSize: size, updatedAt: TS.now() });
    student.remaining = remaining;
    student.bought = remaining;
    student.packageSize = size;
    await addHistory(student, "package", size, remaining, note);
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

  const map = await studentsMap();
  const timeZone = await appTimezone();
  let done = 0;
  const skipped = [];
  for (const lesson of targets) {
    const student = map[lesson.student];
    if (!student) continue;
    if (Number(student.remaining) <= 0) {
      skipped.push(student.name);
      continue;
    }
    const remaining = Number(student.remaining) - 1;
    await db.collection("lessons").doc(lesson.id).update({ status: "done", requestStatus: "", updatedAt: TS.now() });
    await db.collection("students").doc(student.id).update({ remaining: remaining, updatedAt: TS.now() });
    student.remaining = remaining;
    await addHistory(student, "lesson", -1, remaining, "Group lesson on " + whenText(lesson.start, timeZone));
    if (student.user) {
      await notifyUser(student.user, { type: "schedule", title: "Lesson marked done", body: "You have " + lessonsLeft(remaining) + " left." });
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
    const remaining = Number(student.remaining) + 1;
    await db.collection("lessons").doc(lesson.id).update({ status: "scheduled", updatedAt: TS.now() });
    await db.collection("students").doc(student.id).update({ remaining: remaining, updatedAt: TS.now() });
    student.remaining = remaining;
    await addHistory(student, "undo", 1, remaining, "Undid group lesson on " + whenText(lesson.start, timeZone));
    if (student.user) {
      await notifyUser(student.user, {
        type: "schedule",
        title: "A lesson was put back on the schedule",
        body: whenText(lesson.start, timeZone) + " — you have " + lessonsLeft(remaining) + " left."
      });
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
    if (data.source === "weekly" || data.source === "group") {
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
  res.json({ student: serialize(await db.collection("students").doc(student.id).get()), account: account });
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
    user = await auth.createUser({ email: email, password: password, displayName: name, emailVerified: true });
  } catch (e) {
    return res.status(400).json({ error: "Could not create the account. Is that email already used?" });
  }
  // New staff are teachers: they see only the students assigned to them (PLAN 8.4).
  await db.collection("users").doc(user.uid).set(Object.assign({ name: name, email: email, role: "teacher", createdAt: TS.now() }, orgField(me)));
  res.status(201).json({ ok: true, uid: user.uid });
}));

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
  const [studentsSnap, lessonsSnap, historySnap, paymentsSnap, groupsSnap] = await Promise.all([
    db.collection("students").get(),
    db.collection("lessons").orderBy("start").get(),
    db.collection("history").orderBy("createdAt").get(),
    db.collection("payments").orderBy("createdAt").get(),
    db.collection("groups").get()
  ]);
  res.json({
    students: studentsSnap.docs.map(serialize),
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
