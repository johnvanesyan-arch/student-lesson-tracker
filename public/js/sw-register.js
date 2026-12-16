// The service worker is registered as soon as the app starts, and not only after
// someone signs in. That way the app is on the device straight away, and it opens
// even when there is no connection.
let pending = null;

export function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return Promise.resolve(null);
  if (!pending) {
    pending = navigator.serviceWorker.register("/sw.js").catch(() => {
      pending = null;   // a later attempt can try again
      return null;
    });
  }
  return pending;
}
