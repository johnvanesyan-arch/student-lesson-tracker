import { authReady, loadProfile } from "./api.js";
import { registerServiceWorker } from "./sw-register.js";
import { initPush } from "./push.js";
import { renderAuth, renderInvite } from "./views_auth.js";
import { updateOfflineBar, watchOffline } from "./views_common.js";
import { renderTutor } from "./views_tutor.js";
import { renderStudent } from "./views_student.js";
import { esc, toast, friendlyError } from "./util.js";

const root = document.getElementById("app");

// The fallback in index.html only steps in when the app never started at all.
window.__lessonAppBooted = true;

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// While the app is starting, the screen shows a loading sign. If something goes wrong
// there, that sign would stay forever with no way out, so it is replaced with an
// explanation and a button to try again.
function showFailure(message) {
  if (!root) return;
  if (!root.querySelector(".boot")) {
    // The app is already running, so this is only a hiccup in the background.
    toast(message, "error");
    return;
  }
  root.innerHTML = '<div class="wrap"><div class="empty"><h2>The app could not start</h2>' +
    "<p>" + esc(message) + "</p>" +
    '<button class="btn primary" data-act="restart">Try again</button></div></div>';
}

function bootFailed(e) {
  clearWatchdog();
  // The screen shows plain words; the console keeps the real error for diagnosis.
  console.error("App error:", (e && (e.error || e.reason)) || e);
  // Every failure, whatever its shape, is turned into words a student can act on.
  showFailure(friendlyError(e));
}

// If the app is still showing the loading sign after a while, something has got
// stuck. The student is then told what happened and offered a way out, instead of
// being left looking at a loading sign for ever.
const BOOT_WATCHDOG_MS = 30000;
let watchdog = null;
let hint = null;

function armWatchdog() {
  clearWatchdog();
  // After a while the loading sign says that the app is still trying, so the
  // student can tell it has not frozen.
  hint = setTimeout(() => {
    const sign = root && root.querySelector(".boot");
    if (sign) sign.textContent = "Still trying…";
  }, 8000);
  watchdog = setTimeout(() => {
    if (root && root.querySelector(".boot")) {
      showFailure("The app took too long to start. Check your connection and try again.");
    }
  }, BOOT_WATCHDOG_MS);
}

function clearWatchdog() {
  if (watchdog) {
    clearTimeout(watchdog);
    watchdog = null;
  }
  if (hint) {
    clearTimeout(hint);
    hint = null;
  }
}

export async function boot() {
  root.innerHTML = '<div class="boot">Loading…</div>';
  armWatchdog();
  // The app is put on the device straight away, so it opens without a connection
  // even before anyone has signed in.
  registerServiceWorker();

  const path = window.location.pathname;
  if (path.indexOf("/invite/") === 0) {
    clearWatchdog();
    try {
      await renderInvite(root, path.split("/")[2], boot);
    } catch (e) {
      bootFailed(e);
    }
    return;
  }

  // A short hiccup while starting (the server waking up, a dropped connection, a
  // request that was cut off) must not make the student press anything, so the start
  // is tried again a few times before anything is said about it.
  const startedAt = Date.now();
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      await authReady();
      const user = await loadProfile();
      if (!user) {
        await renderAuth(root, boot);
        clearWatchdog();
        return;
      }
      // Notifications are only a extra. If they cannot be set up straight away, the
      // app carries on without them instead of holding up the screen.
      await Promise.race([initPush().catch(() => null), wait(2500)]);
      // The owner ("tutor") and teachers share the staff screen; it adapts to the role.
      if (user.role === "tutor" || user.role === "teacher") await renderTutor(root, user, boot);
      else await renderStudent(root, user, boot);
      clearWatchdog();
      return;
    } catch (e) {
      // Only try again while nothing has been drawn yet. Once there is a screen, it
      // is better to leave it alone and say what went wrong.
      if (attempt >= 4 || Date.now() - startedAt > 20000 || !root.querySelector(".boot")) {
        bootFailed(e);
        return;
      }
      await wait(attempt * 1200);
    }
  }
}

// A file that fails to load, or a promise that nobody caught, must not leave the app
// on the loading sign.
window.addEventListener("error", (e) => {
  const tag = e && e.target && e.target.tagName;
  if (tag === "SCRIPT" || tag === "LINK") {
    bootFailed(new Error("A file could not be loaded. Check your connection and try again."));
    return;
  }
  bootFailed(e);
});
// A request that was cancelled on purpose is not a failure. The database library
// cancels its own connection requests (when a live list stops, the network changes
// or the tab sleeps) and some of those cancellations escape as uncaught
// "AbortError: signal is aborted without reason". The library reconnects by itself,
// so showing "The server did not answer" for them only alarms the user.
function isCancellation(reason) {
  return !!reason && (reason.name === "AbortError" || /signal is aborted/i.test(String(reason.message || reason)));
}

window.addEventListener("unhandledrejection", (e) => {
  if (isCancellation(e.reason)) {
    console.warn("Ignored a cancelled request:", e.reason);
    return;
  }
  bootFailed(e.reason);
});

document.addEventListener("click", (e) => {
  if (e.target && e.target.closest && e.target.closest('[data-act="restart"]')) {
    window.location.reload();
  }
});

watchOffline();
window.addEventListener("online", updateOfflineBar);
window.addEventListener("offline", updateOfflineBar);

boot();
