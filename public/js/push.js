import { api } from "./api.js";
import { savePushSubscription, removePushSubscription } from "./data.js";
import { isIos } from "./util.js";
import { registerServiceWorker } from "./sw-register.js";

export const push = {
  supported: "serviceWorker" in navigator && "PushManager" in window && "Notification" in window,
  permission: typeof Notification !== "undefined" ? Notification.permission : "unsupported",
  subscribed: false,
  blocked: typeof Notification !== "undefined" && Notification.permission === "denied"
};

// The browser refuses to ask again once notifications were turned down, so the page has to
// say exactly what to change and where.
export function pushHelp() {
  if (isIos()) {
    return {
      title: "Notifications are blocked for this site",
      body: "<p>On iPhone and iPad the app has to be opened from your home screen first:</p>" +
        "<ul><li>Tap the <b>Share</b> button</li><li>Choose <b>Add to Home Screen</b></li>" +
        "<li>Open Lesson App from your home screen</li><li>Press <b>Turn on notifications</b> there</li></ul>"
    };
  }
  return {
    title: "Notifications are blocked for this site",
    body: "<p>Your browser is not letting this site send notifications:</p>" +
      "<ul><li>Click the icon at the left of the address bar</li><li>Choose <b>Site settings</b></li>" +
      "<li>Set <b>Notifications</b> to <b>Allow</b></li>" +
      "<li>Come back here and press <b>Turn on notifications</b></li></ul>"
  };
}

function urlBase64ToUint8Array(base64) {
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + padding).replace(/-/g, "+").replace(/_/g, "/"));
  const output = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) output[i] = raw.charCodeAt(i);
  return output;
}

async function registration() {
  return registerServiceWorker();
}

async function saveSubscription(sub) {
  await savePushSubscription(sub);
}

export async function initPush() {
  if (!push.supported) return push;
  try {
    const reg = await registration();
    // If the app could not be put on the device yet, notifications stay on offer:
    // the button is there again the next time the app is opened.
    if (!reg) return push;
    const sub = await reg.pushManager.getSubscription();
    push.subscribed = !!sub;
    push.permission = Notification.permission;
    push.blocked = Notification.permission === "denied";
  } catch (e) {
    // Nothing is switched off here. If the browser had a moment of trouble, the
    // student should still be able to turn notifications on.
  }
  return push;
}

export async function enablePush() {
  if (!push.supported) throw new Error("This browser cannot show notifications.");
  push.permission = Notification.permission;
  if (push.permission === "denied") {
    push.blocked = true;
    throw new Error("Notifications are blocked for this site. " +
      (isIos() ? "Open the app from your home screen and try again." : "Allow notifications in your browser site settings, then try again."));
  }
  const permission = await Notification.requestPermission();
  push.permission = permission;
  push.blocked = permission === "denied";
  if (permission !== "granted") {
    throw new Error("Notifications were not allowed. " +
      (isIos() ? "Open the app from your home screen and try again." : "Allow notifications for this site in your browser settings, then try again."));
  }
  const reg = await registration();
  if (!reg) {
    throw new Error("This browser could not set up notifications. Close the app, open it again and try once more.");
  }
  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    let key = "";
    try {
      key = (await api("GET", "/api/push/public-key")).publicKey;
    } catch (e) {
      throw new Error("Could not reach the server. Check your connection and try again.");
    }
    try {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(key)
      });
    } catch (e) {
      throw new Error("Notifications are allowed, but this device could not be set up. Close the app, open it again and try once more.");
    }
  }
  await saveSubscription(sub);
  push.subscribed = true;
  push.blocked = false;
  return true;
}

export async function disablePush() {
  if (!push.supported) return;
  const reg = await navigator.serviceWorker.getRegistration("/sw.js");
  const sub = reg ? await reg.pushManager.getSubscription() : null;
  if (sub) {
    await removePushSubscription(sub.endpoint);
    await sub.unsubscribe();
  }
  push.subscribed = false;
}
