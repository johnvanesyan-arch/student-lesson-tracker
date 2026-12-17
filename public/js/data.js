import {
  db, auth, collection, query, where, orderBy, limit, onSnapshot, getDocs, doc, setDoc, updateDoc, deleteDoc
} from "./firebase.js";
import { toIso } from "./api.js";

const DATE_FIELDS = ["start", "requestStart", "createdAt", "updatedAt"];

function normalize(snap) {
  const o = Object.assign({ id: snap.id }, snap.data());
  DATE_FIELDS.forEach((k) => {
    if (o[k] !== undefined) o[k] = toIso(o[k]);
  });
  o.created = o.createdAt || null;
  return o;
}

// Who is looking. The owner (role "tutor") reads everything; a teacher reads only
// documents stamped with their org and their uid. The rules refuse any teacher query
// without both filters, so every staff query goes through scope().
let who = { role: "tutor", uid: "", orgId: "" };

export function setViewer(next) {
  who = { role: next.role || "tutor", uid: next.uid || "", orgId: next.orgId || "" };
}

function scope() {
  if (who.role !== "teacher") return [];
  return [where("orgId", "==", who.orgId), where("teacherIds", "array-contains", who.uid)];
}

function listen(q, cb) {
  return onSnapshot(q, (snap) => cb(snap.docs.map(normalize)), (err) => {
    console.error("live update failed:", err.message);
  });
}

// Private fields live in studentPrivate (tutors only) and are added to each student
// here, so the tutor screens read them as before.
const PRIVATE_FIELDS = ["note", "phone"];

export function watchStudents(isTutor, uid, cb) {
  if (!isTutor) return listen(query(collection(db, "students"), where("user", "==", uid)), cb);
  let students = null;
  let privateById = {};
  // Only the owner reads studentPrivate (tutor notes and phone numbers); a teacher's
  // students come without them.
  const owner = who.role !== "teacher";
  const emit = () => {
    if (!students) return;
    cb(students.map((s) => {
      const p = privateById[s.id] || {};
      const out = Object.assign({}, s);
      // A student not moved over yet still has the fields on its own record.
      PRIVATE_FIELDS.forEach((k) => { out[k] = owner ? (p[k] !== undefined ? p[k] : (s[k] || "")) : ""; });
      return out;
    }));
  };
  const stopStudents = listen(query(collection(db, "students"), ...scope(), orderBy("name")), (list) => {
    students = list;
    emit();
  });
  if (!owner) return stopStudents;
  const stopPrivate = onSnapshot(collection(db, "studentPrivate"), (snap) => {
    const next = {};
    snap.docs.forEach((d) => { next[d.id] = d.data(); });
    privateById = next;
    emit();
  }, (err) => {
    console.error("live update failed:", err.message);
  });
  return () => {
    stopStudents();
    stopPrivate();
  };
}

export function watchLessons(isTutor, uid, cb) {
  // Students see a full year of past lessons; the tutor view keeps a short live window
  // because the calendar loads each month on demand.
  const from = new Date(Date.now() - (isTutor ? 14 : 365) * 86400000);
  const to = new Date(Date.now() + 35 * 86400000);
  const q = isTutor
    ? query(collection(db, "lessons"), ...scope(), where("start", ">=", from), where("start", "<=", to), orderBy("start"))
    : query(collection(db, "lessons"), where("user", "==", uid), where("start", ">=", from), orderBy("start"));
  return listen(q, cb);
}

// With `since`, only lessons last changed on or after that date. The tutor screen uses
// this for done lessons, which otherwise grow by every lesson ever taught.
export function watchLessonsByStatus(status, cb, since) {
  const q = since
    ? query(collection(db, "lessons"), ...scope(), where("status", "==", status), where("updatedAt", ">=", since))
    : query(collection(db, "lessons"), ...scope(), where("status", "==", status));
  return listen(q, cb);
}

export async function fetchScheduledForStudent(studentId) {
  const q = query(collection(db, "lessons"), ...scope(), where("student", "==", studentId), where("status", "==", "scheduled"), orderBy("start"), limit(20));
  const snap = await getDocs(q);
  return snap.docs.map(normalize);
}

export async function fetchOwnLessonsRange(uid, from, to) {
  const q = query(collection(db, "lessons"), where("user", "==", uid), where("start", ">=", from), where("start", "<=", to), orderBy("start"));
  const snap = await getDocs(q);
  return snap.docs.map(normalize);
}

export async function fetchLessonsRange(from, to) {
  const q = query(collection(db, "lessons"), ...scope(), where("start", ">=", from), where("start", "<=", to), orderBy("start"));
  const snap = await getDocs(q);
  return snap.docs.map(normalize);
}

export function watchNotifications(uid, cb) {
  const q = query(collection(db, "notifications"), where("user", "==", uid), orderBy("createdAt", "desc"), limit(60));
  return listen(q, cb);
}

export function watchHistory(uid, cb) {
  const q = query(collection(db, "history"), where("user", "==", uid), orderBy("createdAt", "desc"), limit(50));
  return listen(q, cb);
}

// Every package ever added, so the tutor view can tell where a student's current package began.
export function watchPackageStarts(cb) {
  const q = query(collection(db, "history"), ...scope(), where("type", "in", ["package", "start"]));
  return listen(q, cb);
}

// Every history entry of this student, so the page can tell where the current package began.
export function watchOwnHistory(uid, cb) {
  const q = query(collection(db, "history"), where("user", "==", uid));
  return listen(q, cb);
}

export async function historyForStudent(studentId) {
  const q = query(collection(db, "history"), ...scope(), where("student", "==", studentId), orderBy("createdAt", "desc"), limit(100));
  const snap = await getDocs(q);
  return snap.docs.map(normalize);
}

export async function markNotificationRead(id) {
  await updateDoc(doc(db, "notifications", id), { read: true });
}

async function deviceId(endpoint) {
  const bytes = new TextEncoder().encode(endpoint);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 40);
}

export async function savePushSubscription(sub) {
  const json = sub.toJSON();
  const user = auth.currentUser;
  if (!user) throw new Error("Sign in first.");
  const id = await deviceId(json.endpoint);
  await setDoc(doc(db, "pushSubscriptions", user.uid, "devices", id), {
    endpoint: json.endpoint,
    keys: json.keys,
    userAgent: (navigator.userAgent || "").slice(0, 200),
    updatedAt: new Date()
  });
}

export async function removePushSubscription(endpoint) {
  const user = auth.currentUser;
  if (!user) return;
  const id = await deviceId(endpoint);
  await deleteDoc(doc(db, "pushSubscriptions", user.uid, "devices", id));
}
