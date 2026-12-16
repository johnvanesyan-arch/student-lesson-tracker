// A copy of what was last seen, saved on the device, so the app can open without a connection.
const PREFIX = "lesson-app-cache-";

export function saveCache(name, data) {
  try {
    localStorage.setItem(PREFIX + name, JSON.stringify({ at: Date.now(), data: data }));
  } catch (e) {
    // No room on the device, or storage is blocked. The app still works online.
  }
}

export function readCache(name) {
  try {
    const raw = localStorage.getItem(PREFIX + name);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && parsed.data ? parsed.data : null;
  } catch (e) {
    return null;
  }
}

export function clearCache(name) {
  try {
    localStorage.removeItem(PREFIX + name);
  } catch (e) {
    // ignore
  }
}
