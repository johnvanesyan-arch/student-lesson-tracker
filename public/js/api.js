import { auth, db, doc, getDoc, signInWithEmailAndPassword, signOut, onAuthStateChanged } from "./firebase.js";
import { setOffline } from "./util.js";

let profile = null;
let ready = null;

// Calls the Cloud Function behind /api with the signed-in user's ID token.
export async function api(method, path, body) {
  const headers = { "Content-Type": "application/json" };
  if (auth.currentUser) {
    // Getting the token can also fail for a moment. That is a normal, temporary
    // problem, so it is reported as such instead of stopping the app.
    let token = "";
    try {
      token = await auth.currentUser.getIdToken();
    } catch (e) {
      throw new Error("The server did not answer. Check your connection and try again.");
    }
    headers.Authorization = "Bearer " + token;
  }
  let res;
  try {
    res = await fetch(path, {
      method: method,
      headers: headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    });
  } catch (e) {
    setOffline(true);
    throw new Error("You are offline. Check your connection and try again.");
  }
  setOffline(res.headers.get("X-From-Cache") === "1");
  let data = {};
  try {
    data = await res.json();
  } catch (e) {
    data = {};
  }
  if (!res.ok) {
    const err = new Error(data.error || "Something went wrong. Please try again.");
    err.data = data;
    err.status = res.status;
    throw err;
  }
  return data;
}

// The sign-in state is usually known straight away. If it does not arrive, the app
// must not wait for ever, so a time limit is set as well.
const AUTH_TIMEOUT_MS = 8000;

export function authReady() {
  if (!ready) {
    ready = new Promise((resolve, reject) => {
      let timer = null;
      const stop = onAuthStateChanged(auth, (user) => {
        if (timer) clearTimeout(timer);
        stop();
        resolve(user);
      }, (e) => {
        if (timer) clearTimeout(timer);
        stop();
        // A hiccup while reading the sign-in state is not the same as being signed
        // out. If the account is still known, the app carries on with it.
        if (auth.currentUser) {
          resolve(auth.currentUser);
          return;
        }
        reject(e);
      });
      timer = setTimeout(() => {
        stop();
        reject(new Error("The server did not answer in time."));
      }, AUTH_TIMEOUT_MS);
    });
    // A failure is not remembered, or the app could never start again.
    ready.catch(() => { ready = null; });
  }
  return ready;
}

// The name and role of the account are kept on the device. If the database cannot be
// read for a moment, the last known role is used, so a tutor is never shown the
// student's screen because of a short hiccup.
const PROFILE_CACHE = "lesson-app-profile-";

function cachedProfile(uid) {
  try {
    const raw = localStorage.getItem(PROFILE_CACHE + uid);
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    return null;
  }
}

// A read can be cut off for a moment. The usual reason is the phone moving from
// Wi-Fi to mobile data: the app's connection to the database is then restarted and
// the request that was on its way is cancelled. The database counts that as a final
// answer and does not try again, so the app tries again itself.
const RETRYABLE_CODES = ["aborted", "unavailable", "internal", "deadline-exceeded", "unknown", "network-request-failed"];

function isTransient(e) {
  if (!e) return false;
  const code = String(e.code || "");
  if (code && RETRYABLE_CODES.indexOf(code) >= 0) return true;
  const message = String(e.message || "");
  return /abort|timed? ?out|did not answer|network|failed to fetch|load failed|ERR_|unavailable/i.test(message);
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Nothing waits for ever. If the answer does not arrive, the attempt is given up
// on and another one is made.
function withTimeout(promise, ms, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (e) => { clearTimeout(timer); reject(e); }
    );
  });
}

const PROFILE_READ_TIMEOUT_MS = 5000;

async function readUserDoc(uid) {
  const snap = await withTimeout(
    getDoc(doc(db, "users", uid)),
    PROFILE_READ_TIMEOUT_MS,
    "The database did not answer in time."
  );
  return snap.exists() ? snap.data() : {};
}

export async function loadProfile() {
  const user = auth.currentUser;
  if (!user) {
    profile = null;
    return null;
  }
  let data = null;

  // 1. The device's own connection to the database.
  for (let attempt = 1; attempt <= 3 && !data; attempt++) {
    try {
      data = await readUserDoc(user.uid);
    } catch (e) {
      if (!isTransient(e)) break;
      if (attempt < 3) await wait(attempt * 500);
    }
  }

  // 2. The server's copy of the account. It does not use the device's connection to
  // the database, so it still answers while that connection is being restarted.
  if (!data) {
    try {
      const res = await api("GET", "/api/me");
      if (res && res.uid) data = res;
    } catch (e) {
      // The server could not be reached either. The last known role is used below.
    }
  }

  // 3. The role that was seen last time, kept on the device. This is not the same as
  // having no account, so the role from last time is used instead of guessing one.
  if (!data) {
    const cached = cachedProfile(user.uid);
    if (!cached) {
      throw new Error("Could not reach the server to load your account. Check your connection and try again.");
    }
    data = cached;
  }
  const next = {
    uid: user.uid,
    email: user.email || "",
    name: data.name || user.displayName || "",
    role: data.role || "student",
    orgId: data.orgId || ""
  };
  try {
    localStorage.setItem(PROFILE_CACHE + user.uid, JSON.stringify({ name: next.name, role: next.role, orgId: next.orgId }));
  } catch (e) {
    // No room on the device, or storage is blocked. The app still works.
  }
  profile = next;
  return profile;
}

export function currentUser() {
  return profile;
}

export async function login(email, password) {
  await signInWithEmailAndPassword(auth, email, password);
  return loadProfile();
}

export async function logout() {
  await signOut(auth);
  profile = null;
}

export function toIso(value) {
  if (!value) return null;
  if (typeof value === "string") return value;
  if (typeof value.toDate === "function") return value.toDate().toISOString();
  if (typeof value.seconds === "number") return new Date(value.seconds * 1000).toISOString();
  return null;
}
