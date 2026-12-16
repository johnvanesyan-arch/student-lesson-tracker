// Putting the app on the home screen of a phone.
//
// Chrome and Edge can install a web app themselves, but they only show their own
// button in a small menu that is easy to miss. The browser says so with the
// beforeinstallprompt event, and we put a button of our own in the header, so
// installing the app is one tap. Apple has no such button: on iPhone and iPad
// the app is added from the Share menu, so our button explains those steps.
import { isIos, isAndroid, openModal, toast } from "./util.js";

let pending = null;      // the install event the browser handed us
let installed = false;   // the app was installed while this page was open

export const install = {
  standalone: false,     // the app is already running as an installed app
  canPrompt: false,      // the browser will install the app with one tap
  ios: false,
  android: false
};

function isStandalone() {
  if (typeof navigator !== "undefined" && navigator.standalone === true) return true;
  try {
    if (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) return true;
    if (window.matchMedia && window.matchMedia("(display-mode: fullscreen)").matches) return true;
  } catch (e) {
    // This browser does not know that display mode.
  }
  return false;
}

function refresh() {
  install.ios = isIos();
  install.android = isAndroid();
  install.standalone = isStandalone();
}

// The button is only of use where the app can really be put on the home screen.
export function shouldOffer() {
  if (install.standalone || installed) return false;
  return install.canPrompt || install.ios || install.android;
}

export function installButtonHtml() {
  refresh();
  return '<button class="btn ghost small install-btn" data-act="install"' + (shouldOffer() ? "" : " hidden") + ">" +
    '<span class="install-long">Install app</span><span class="install-short">Install</span></button>';
}

// The browser can change its mind after the page was drawn, so the button is
// looked at again whenever something happens.
export function syncInstallButton() {
  refresh();
  const buttons = document.querySelectorAll('[data-act="install"]');
  buttons.forEach((btn) => { btn.hidden = !shouldOffer(); });
}

window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  pending = event;
  install.canPrompt = true;
  syncInstallButton();
});

window.addEventListener("appinstalled", () => {
  pending = null;
  installed = true;
  install.canPrompt = false;
  install.standalone = true;
  syncInstallButton();
});

// Installing the app, or saying how to do it by hand where the browser has no
// install button of its own.
export async function handleInstallAction() {
  refresh();
  if (install.standalone || installed) return;
  if (pending) {
    const event = pending;
    pending = null;
    install.canPrompt = false;
    try {
      await event.prompt();
      const choice = event.userChoice ? await event.userChoice : null;
      if (choice && choice.outcome === "accepted") {
        toast("Lesson App is on your home screen");
      } else {
        toast("You can add the app later from the browser menu");
      }
    } catch (e) {
      openInstallHelp();
    }
    syncInstallButton();
    return;
  }
  openInstallHelp();
}

// How to put the app on the home screen by hand.
export function openInstallHelp() {
  const body = install.ios
    ? "<p>On iPhone and iPad the app is added from the Share menu:</p><ul><li>Tap the <b>Share</b> button</li>" +
      "<li>Choose <b>Add to Home Screen</b></li><li>Open <b>Lesson App</b> from your home screen</li>" +
      "<li>Turn on notifications there, so you get the reminders</li></ul>"
    : "<p>Put the app on your home screen:</p><ul><li>Open the menu of your browser</li>" +
      "<li>Choose <b>Install app</b> or <b>Add to Home screen</b></li><li>Open <b>Lesson App</b> from there</li>" +
      "<li>Turn on notifications, so you get the reminders</li></ul>";
  openModal({ title: "Add the app to your home screen", body: body, cancelLabel: "Close" });
}
