import { markNotificationRead } from "./data.js";
import { api } from "./api.js";
import { esc, bellIcon, fmtRelative, toast, openModal, confirmAction, isOffline, onOfflineChange } from "./util.js";
import { clearCache } from "./offline-cache.js";
import { push, enablePush, disablePush, pushHelp } from "./push.js";
import { installButtonHtml } from "./install.js";

export function headerHtml(user, unread, extraHtml) {
  const install = installButtonHtml();
  const pushBtn = pushButtonHtml();
  const extra = extraHtml || "";
  const signOut = '<button class="btn ghost small" data-act="signout">Sign out</button>';
  // On a wide screen the actions sit in the bar. On a phone only the bell stays there and the
  // rest moves into a menu, so the bar keeps to one row. The same buttons are in both places;
  // clicks are handled by data-act, so nothing else needs to know.
  return '<header class="topbar"><div class="topbar-inner">' +
    '<div class="brand"><h1>Lesson App</h1><span class="role">' + esc(user.role === "tutor" ? "Tutor" : user.role === "teacher" ? "Teacher" : "Student") + "</span></div>" +
    '<div class="top-actions">' +
      '<span class="hide-sm">' + install + pushBtn + extra + "</span>" +
      '<button class="bell" data-act="bell" aria-label="Notifications">' + bellIcon() +
        '<span class="count"' + (unread ? "" : " hidden") + ">" + unread + "</span></button>" +
      '<span class="hide-sm">' + signOut + "</span>" +
      '<details class="hmenu"><summary class="btn ghost small">Menu</summary>' +
        '<div class="hmenu-list">' + install + pushBtn + extra + signOut + "</div></details>" +
    "</div></div></header>";
}

// The header menu and the card menus close after a choice, when something outside it is tapped, and on Escape.
document.addEventListener("click", (e) => {
  document.querySelectorAll(".hmenu[open], .cardmenu[open]").forEach((menu) => {
    if (!menu.contains(e.target) || (e.target.closest && e.target.closest(".hmenu-list [data-act], .cardmenu-list [data-act]"))) menu.removeAttribute("open");
  });
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  document.querySelectorAll(".hmenu[open], .cardmenu[open]").forEach((menu) => {
    menu.removeAttribute("open");
    const summary = menu.querySelector("summary");
    if (summary) summary.focus();
  });
});

// A small bar that shows when the device has no connection.
export function offlineBarHtml() {
  return '<div class="offline-bar" id="offlineBar" hidden>You are offline. Your saved schedule is shown; anything you change needs a connection.</div>';
}

export function updateOfflineBar() {
  const bar = document.getElementById("offlineBar");
  if (bar) bar.hidden = !isOffline();
}

let offlineWatched = false;
export function watchOffline() {
  if (offlineWatched) return;
  offlineWatched = true;
  onOfflineChange(() => updateOfflineBar());
}

// When someone signs out, their saved data is removed from this device.
export function clearOfflineData() {
  if (!window.caches) return;
  // The saved groups are removed from every cache, so this keeps working when the
  // name of the cache changes.
  const url = new URL("/api/my/groups", window.location.origin).href;
  caches.keys()
    .then((keys) => Promise.all(keys.map((key) => caches.open(key).then((cache) => cache.delete(url)))))
    .catch(() => {});
  clearCache("student");
  clearCache("tutor");
}

export function pushButtonHtml() {
  if (!push.supported) return "";
  if (push.subscribed) {
    return '<button class="btn ghost small" data-act="push-menu">Notifications on</button>';
  }
  if (push.blocked) {
    return '<button class="btn ghost small" data-act="push-help">Notifications blocked</button>';
  }
  return '<button class="btn ghost small" data-act="push-on">Turn on notifications</button>';
}

// When notifications are on, the button opens a small menu with a test notification.
function openPushMenu() {
  const modal = openModal({
    title: "Notifications",
    body: '<p class="hint">Notifications are on for this device. Your tutor sends a reminder before each lesson.</p>',
    extra: '<button type="button" class="btn small" data-push-test>Send a test notification</button>' +
      '<button type="button" class="btn small ghost" data-push-off>Turn off notifications</button>',
    cancelLabel: "Close"
  });
  modal.dialog.addEventListener("click", async (e) => {
    if (e.target.closest("[data-push-test]")) {
      try {
        const res = await api("POST", "/api/push/test", {});
        toast(res.pushed ? "Test notification sent" : "The test notification did not go out. Turn notifications off and on again.", res.pushed ? "" : "error");
      } catch (err) {
        toast(err.message || "Could not send the test notification", "error");
      }
    } else if (e.target.closest("[data-push-off]")) {
      if (!confirmAction("Turn off notifications on this device?")) return;
      try {
        await disablePush();
        toast("Notifications are off");
        modal.close();
      } catch (err) {
        toast("Could not turn off notifications", "error");
      }
    }
  });
}

// The browser will not ask again once notifications were turned down, so show the steps.
function openPushHelp() {
  const help = pushHelp();
  const modal = openModal({
    title: help.title,
    body: help.body,
    extra: '<button type="button" class="btn small primary" data-push-retry>Try again</button>',
    cancelLabel: "Close"
  });
  modal.dialog.addEventListener("click", async (e) => {
    if (e.target.closest("[data-push-retry]")) {
      try {
        await enablePush();
        toast("Notifications are on for this device");
        modal.close();
      } catch (err) {
        toast(err.message || "Could not turn on notifications", "error");
      }
    }
  });
}

export async function handlePushAction(act, rerender) {
  if (act === "push-on") {
    try {
      await enablePush();
      toast("Notifications are on for this device");
    } catch (e) {
      toast(e.message || "Could not turn on notifications", "error");
    }
    rerender();
  } else if (act === "push-menu") {
    openPushMenu();
  } else if (act === "push-help") {
    openPushHelp();
  } else if (act === "push-off") {
    if (!confirmAction("Turn off notifications on this device?")) return;
    try {
      await disablePush();
      toast("Notifications are off");
    } catch (e) {
      toast("Could not turn off notifications", "error");
    }
    rerender();
  }
}

function notifHtml(n) {
  return '<div class="notif' + (n.read ? " read" : "") + '" data-id="' + esc(n.id) + '"><span class="dot"></span><div>' +
    '<div class="notif-title">' + esc(n.title) + "</div>" +
    (n.body ? '<div class="notif-body">' + esc(n.body) + "</div>" : "") +
    '<div class="notif-time">' + fmtRelative(n.created) + "</div></div></div>";
}

export function openNotifications(items, onChanged) {
  const unread = items.filter((n) => !n.read).length;
  const body = items.length
    ? '<div class="panel" id="notifList">' + items.map(notifHtml).join("") + "</div>"
    : '<div class="empty"><p>No notifications yet.</p></div>';
  const extra = unread
    ? '<button type="button" class="btn small" data-mark-all>Mark all read</button>'
    : "";
  const modal = openModal({
    title: "Notifications",
    body: body,
    extra: extra,
    cancelLabel: "Close"
  });
  const list = modal.dialog.querySelector("#notifList");
  if (list) {
    list.addEventListener("click", async (e) => {
      const row = e.target.closest(".notif");
      if (!row || row.classList.contains("read")) return;
      const id = row.getAttribute("data-id");
      if (!id) return;
      row.classList.add("read");
      try {
        await markNotificationRead(id);
        onChanged();
      } catch (err) {
        toast("Could not update", "error");
      }
    });
  }
  const markAll = modal.dialog.querySelector("[data-mark-all]");
  if (markAll) {
    markAll.addEventListener("click", async () => {
      markAll.disabled = true;
      try {
        for (const n of items.filter((x) => !x.read)) {
          await markNotificationRead(n.id);
        }
        onChanged();
        modal.close();
      } catch (err) {
        toast("Could not update", "error");
        markAll.disabled = false;
      }
    });
  }
}

export function renderNotifRow(n) {
  return notifHtml(n);
}
