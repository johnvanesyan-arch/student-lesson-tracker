// The browser flag alone is not reliable, so the app also notes when a request fails.
let offlineFlag = false;
const offlineListeners = [];

export function setOffline(flag) {
  if (offlineFlag === !!flag) return;
  offlineFlag = !!flag;
  offlineListeners.forEach((fn) => { try { fn(offlineFlag); } catch (e) { /* ignore */ } });
}

export function isOffline() {
  if (offlineFlag) return true;
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

export function onOfflineChange(fn) {
  offlineListeners.push(fn);
}

// The kind of device the app is running on. iPadOS reports itself as a Mac, so
// the number of touch points tells the two apart.
export function isIos() {
  const ua = navigator.userAgent || "";
  return /iP(hone|ad|od)/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

export function isAndroid() {
  return /Android/i.test(navigator.userAgent || "");
}

export function esc(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

export function toDate(value) {
  if (!value) return null;
  const d = new Date(String(value).replace(" ", "T"));
  return isNaN(d.getTime()) ? null : d;
}

export function startOfDay(date) {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
}

export function sameDay(a, b) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

export function dayLabel(date) {
  const today = startOfDay(new Date());
  const target = startOfDay(date);
  const diff = Math.round((target - today) / 86400000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Tomorrow";
  if (diff === -1) return "Yesterday";
  return date.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "short", year: "numeric" });
}

export function fmtTime(date) {
  return date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

export function fmtDate(date) {
  return date.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}
// ---------- the app's own time zone ----------
// Lessons are booked in one time zone (the tutor's). The week times of a student
// are wall-clock times in that same zone, so they have to be read there and not in
// the time zone of whoever happens to open the app.

const WEEKDAY_INDEX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

// The calendar parts of a moment in a given time zone.
export function zonedParts(date, timeZone) {
  const d = date instanceof Date ? date : new Date(date);
  if (!timeZone) {
    return { y: d.getFullYear(), m: d.getMonth() + 1, d: d.getDate(), hh: d.getHours(), mm: d.getMinutes(), ss: d.getSeconds(), weekday: d.getDay() };
  }
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timeZone, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", weekday: "short"
  }).formatToParts(d);
  const map = {};
  parts.forEach((p) => { map[p.type] = p.value; });
  const hh = Number(map.hour) === 24 ? 0 : Number(map.hour);
  return {
    y: Number(map.year), m: Number(map.month), d: Number(map.day),
    hh: hh, mm: Number(map.minute), ss: Number(map.second),
    weekday: WEEKDAY_INDEX[map.weekday] == null ? d.getDay() : WEEKDAY_INDEX[map.weekday]
  };
}

// The moment when a wall-clock time happens in a given time zone.
export function zonedTime(y, m, d, hh, mm, timeZone) {
  if (!timeZone) return new Date(y, m - 1, d, hh, mm, 0, 0);
  const guess = Date.UTC(y, m - 1, d, hh, mm, 0);
  let ts = guess;
  for (let i = 0; i < 3; i++) {
    const p = zonedParts(new Date(ts), timeZone);
    const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss);
    const offset = asUtc - guess;
    if (!offset) break;
    ts = guess - offset;
  }
  return new Date(ts);
}

// The date written the way it falls in the app's time zone.
export function fmtDateInZone(date, timeZone) {
  const d = date instanceof Date ? date : toDate(date);
  if (!d) return "";
  if (!timeZone) return fmtDate(d);
  return new Intl.DateTimeFormat(undefined, { timeZone: timeZone, day: "numeric", month: "short", year: "numeric" }).format(d);
}


// Add days to a calendar day, in the app's time zone.
function addDaysInZone(date, days, timeZone) {
  if (!timeZone) {
    const d = startOfDay(date);
    d.setDate(d.getDate() + days);
    return d;
  }
  const p = zonedParts(date, timeZone);
  const cal = new Date(Date.UTC(p.y, p.m - 1, p.d + days));
  return zonedTime(cal.getUTCFullYear(), cal.getUTCMonth() + 1, cal.getUTCDate(), 0, 0, timeZone);
}
// The start of a calendar day in the app's time zone.
function dayStartInZone(date, timeZone) {
  if (!timeZone) return startOfDay(date);
  const p = zonedParts(date, timeZone);
  return zonedTime(p.y, p.m, p.d, 0, 0, timeZone);
}

export function monthLabel(date) {
  return date.toLocaleDateString(undefined, { month: "long", year: "numeric" });
}

export function fmtDateTime(value) {
  const d = toDate(value);
  if (!d) return "";
  return dayLabel(d) + ", " + fmtTime(d);
}

export function fmtRelative(value) {
  const d = toDate(value);
  if (!d) return "";
  const diff = Date.now() - d.getTime();
  const mins = Math.round(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return mins + " min ago";
  const hours = Math.round(mins / 60);
  if (hours < 24) return hours + " h ago";
  const days = Math.round(hours / 24);
  if (days < 7) return days + " d ago";
  return fmtDate(d);
}

export function toLocalInput(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate()) + "T" + pad(date.getHours()) + ":" + pad(date.getMinutes());
}

export function plural(n, one, many) {
  return n === 1 ? one : many;
}

let toastTimer = null;
// Technical words from the database or the server mean nothing to a student, so
// they are turned into something they can act on.
export function friendlyError(e) {
  const raw = (e && e.message) || (typeof e === "string" ? e : "") || "Something went wrong.";
  if (/abort|timed? ?out|did not answer|network|failed to fetch|load failed|ERR_|unavailable|signal is|internal-error/i.test(raw)) {
    return "The server did not answer. Check your connection and try again.";
  }
  return raw;
}

export function toast(message, kind) {
  const el = document.getElementById("toast");
  if (!el) return;
  // Only messages that report a problem are cleaned up. The rest are written by the
  // app itself and are left exactly as they are.
  el.textContent = kind === "error" ? friendlyError(message) : message;
  el.className = "toast show" + (kind ? " " + kind : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = "toast"; }, 3200);
}

export function openModal(options) {
  const dialog = document.createElement("dialog");
  dialog.className = "modal" + (options.wide ? " wide" : "");
  dialog.innerHTML =
    '<form method="dialog" class="modal-form">' +
      '<div class="modal-head"><h2>' + esc(options.title) + '</h2><button type="button" class="close" data-close aria-label="Close">&times;</button></div>' +
      '<div class="modal-body">' + options.body + "</div>" +
      '<div class="modal-foot">' +
        (options.extra || "") +
        '<span class="spacer"></span>' +
        '<button type="button" class="btn ghost" data-close>' + esc(options.cancelLabel || "Cancel") + "</button>" +
        (options.submitLabel ? '<button type="submit" class="btn primary">' + esc(options.submitLabel) + "</button>" : "") +
      "</div>" +
    "</form>";
  document.body.appendChild(dialog);
  const close = () => { if (dialog.open) dialog.close(); dialog.remove(); };
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog || e.target.closest("[data-close]")) { e.preventDefault(); close(); }
  });
  dialog.addEventListener("close", () => dialog.remove());
  const form = dialog.querySelector("form");
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    // A plain <button> inside a form counts as a submit button, so an action button such as
    // Edit or Mark paid must not close the dialog it sits in.
    if (e.submitter && e.submitter.hasAttribute && e.submitter.hasAttribute("data-act")) return;
    if (!options.onSubmit) return close();
    const submit = form.querySelector('button[type="submit"]');
    if (submit) submit.disabled = true;
    try {
      await options.onSubmit(form, close);
    } catch (err) {
      showFormError(form, err.message || "Something went wrong.");
      if (submit) submit.disabled = false;
    }
  });
  if (typeof dialog.showModal === "function") dialog.showModal();
  else dialog.setAttribute("open", "open");
  const first = dialog.querySelector("input, select, textarea, button.primary");
  if (first) setTimeout(() => first.focus(), 30);
  return { dialog: dialog, form: form, close: close };
}

export function showFormError(form, message) {
  let box = form.querySelector(".err");
  if (!box) {
    box = document.createElement("div");
    box.className = "err";
    form.querySelector(".modal-body").prepend(box);
  }
  box.textContent = message;
  box.hidden = false;
}

export function confirmAction(message) {
  return window.confirm(message);
}

export function bellIcon() {
  return '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"></path><path d="M13.73 21a2 2 0 0 1-3.46 0"></path></svg>';
}

// ---------- package run-out date ----------
// The day a student's package runs out: the date of their last lesson.
// It is built from the lessons that are already booked plus the weekly times,
// so the date stays where it is instead of sliding forward with the calendar.
// It used to be counted from "today", which pushed it one day further every day.

// The weekly times of a student or group, grouped by weekday.
function slotTimes(slots) {
  const byDay = new Map();
  (Array.isArray(slots) ? slots : []).forEach((slot) => {
    if (!slot) return;
    const day = Number(slot.day);
    if (!Number.isInteger(day) || day < 0 || day > 6) return;
    const parts = String(slot.time == null ? "00:00" : slot.time).split(":");
    const hh = Number(parts[0]);
    const mm = Number(parts[1]);
    if (!Number.isInteger(hh) || hh < 0 || hh > 23) return;
    if (!Number.isInteger(mm) || mm < 0 || mm > 59) return;
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push({ hh: hh, mm: mm });
  });
  return byDay;
}

// The next lesson times after a moment, earliest first.
// timeZone: the app's time zone, in which the weekly times are wall-clock times.
export function slotOccurrences(slots, after, count, timeZone) {
  const out = [];
  const byDay = slotTimes(slots);
  if (!byDay.size || count <= 0) return out;
  const from = after.getTime();
  const lookAhead = Math.max(60, Math.ceil((count / byDay.size) * 7) + 21);
  if (timeZone) {
    // Walk the calendar of the app's time zone, so 19:00 means 19:00 there.
    const p = zonedParts(after, timeZone);
    for (let i = 0; i <= lookAhead && out.length < count; i++) {
      const cal = new Date(Date.UTC(p.y, p.m - 1, p.d + i));
      const list = byDay.get(cal.getUTCDay());
      if (!list) continue;
      list.forEach((t) => {
        const dt = zonedTime(cal.getUTCFullYear(), cal.getUTCMonth() + 1, cal.getUTCDate(), t.hh, t.mm, timeZone);
        if (dt.getTime() > from) out.push(dt);
      });
    }
  } else {
    const day0 = startOfDay(after);
    for (let i = 0; i <= lookAhead && out.length < count; i++) {
      const day = new Date(day0);
      day.setDate(day.getDate() + i);
      const list = byDay.get(day.getDay());
      if (!list) continue;
      list.forEach((t) => {
        const dt = new Date(day);
        dt.setHours(t.hh, t.mm, 0, 0);
        if (dt.getTime() > from) out.push(dt);
      });
    }
  }
  out.sort((a, b) => a - b);
  return out.slice(0, count);
}

// The date the package runs out, or null when there is no weekly pace to go by.
// lessons: the lessons already on the calendar (any status).
// options.now: the moment to count from (for tests).
// options.packageStart: when the current package was bought, for students without weekly times.
// options.timeZone: the app's time zone, so tutor and student read the same date.
export function runOutDate(student, lessons, options) {
  const opts = options || {};
  const s = student || {};
  const remaining = Math.max(0, Math.floor(Number(s.remaining) || 0));
  const perWeek = Math.max(0, Number(s.perWeek) || 0);
  if (!remaining || !perWeek) return null;
  const now = opts.now instanceof Date ? opts.now : new Date();
  const from = now.getTime();
  const tz = opts.timeZone || "";

  // The lessons already booked for this student, soonest first.
  const booked = (lessons || [])
    .filter((l) => l && l.student === s.id && l.status === "scheduled")
    .map((l) => toDate(l.start))
    .filter((d) => d && d.getTime() > from)
    .sort((a, b) => a - b);
  if (booked.length >= remaining) return dayStartInZone(booked[remaining - 1], tz);

  const dates = booked.slice();
  let need = remaining - dates.length;
  const slots = Array.isArray(s.slots) ? s.slots : [];
  if (need > 0 && slots.length) {
    // The weekly times fill in the lessons that are not booked yet.
    let anchor = dates.length ? dates[dates.length - 1] : null;
    if (!anchor) {
      const first = slotOccurrences(slots, now, 1, tz)[0];
      if (first) {
        dates.push(first);
        anchor = first;
        need -= 1;
      }
    }
    if (anchor && need > 0) {
      slotOccurrences(slots, anchor, need, tz).forEach((d) => dates.push(d));
    }
  }
  if (dates.length >= remaining) return dayStartInZone(dates[remaining - 1], tz);

  // No weekly times to go by: count the rest at the weekly pace.
  const bought = Math.max(remaining, Math.floor(Number(s.bought) || 0));
  let base;
  let count;
  if (dates.length) {
    base = dates[dates.length - 1];
    count = remaining - dates.length;
  } else if (opts.packageStart) {
    // Count from the day the package was bought, so the date does not move with today.
    base = dayStartInZone(new Date(opts.packageStart), tz);
    count = bought;
  } else {
    base = now;
    count = remaining;
  }
  return addDaysInZone(base, Math.ceil((count * 7) / perWeek), tz);
}

// How many days are left until a date. Negative when the date has already passed.
// The days are counted in the app's time zone, so both sides see the same number.
export function daysUntil(date, now, timeZone) {
  if (!date) return null;
  const ref = now instanceof Date ? now : new Date();
  if (!timeZone) return Math.round((startOfDay(date) - startOfDay(ref)) / 86400000);
  const a = zonedParts(date, timeZone);
  const b = zonedParts(ref, timeZone);
  return Math.round((Date.UTC(a.y, a.m - 1, a.d) - Date.UTC(b.y, b.m - 1, b.d)) / 86400000);
}
