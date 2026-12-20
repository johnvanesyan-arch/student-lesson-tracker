import { api, logout } from "./api.js";
import { watchStudents, watchLessons, watchNotifications, historyForStudent, fetchLessonsRange, watchLessonsByStatus, fetchScheduledForStudent, watchPackageStarts, setViewer, markNotificationRead } from "./data.js";
import { esc, toDate, startOfDay, sameDay, dayLabel, monthLabel, fmtTime, fmtDate, fmtDateTime, fmtRelative, openModal as baseOpenModal, showFormError, toast, confirmAction, plural, toLocalInput, isOffline, runOutDate, daysUntil, fmtDateInZone } from "./util.js";
import { headerHtml, handlePushAction, openNotifications, offlineBarHtml, updateOfflineBar, clearOfflineData } from "./views_common.js";
import { handleInstallAction } from "./install.js";
import { saveCache, readCache } from "./offline-cache.js";

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const LABEL = { empty: "No lessons left", due: "New package due", soon: "Ending soon", ok: "On track" };
const RANK = { empty: 0, due: 1, soon: 2, ok: 3 };
const LOG_LABEL = { start: "Package started", lesson: "Lesson done", package: "New package", adjust: "Adjustment", undo: "Lesson undone", referral: "Free lesson for a friend" };
// One tutor view at a time. If a second one starts before the first is cleaned up, the first
// is disposed, so a click is never handled twice and two dialogs never open.
let activeTutorCleanup = null;
let activeDocClick = null;

// The Cards/List choice is remembered on this device.
function readStudentView() {
  try {
    return localStorage.getItem("studentView") === "list" ? "list" : "cards";
  } catch (e) {
    return "cards";
  }
}

// What only the owner (role "tutor") can do: money, packages, accounts, the school's timetable
// and staff (PLAN section 8.2). For a teacher these controls are taken out of every screen
// and dialog, and their clicks are ignored. The server refuses them in any case.
const OWNER_ACTS = ["add-student", "edit-student", "package", "adjust", "archive-student", "restore-student",
  "delete-lesson", "skip-date", "restore-date", "toggle-paid", "pay-all", "record-payment", "edit-payment", "export",
  "add-group", "group-edit", "group-package", "group-delete", "archive-group", "restore-group", "settings", "pay-assign", "pay-mark", "pay-unmark", "pay-change", "timeoff-approve", "timeoff-decline", "timeoff-cancel", "timeoff-cover"];
const OWNER_ONLY = OWNER_ACTS.map((a) => '[data-act="' + a + '"]')
  .concat(["[data-owner-only]", "[data-delete]", "[data-reset-password]", "[data-invite]", "[data-pay-box]",
    "[data-add-member]", "[data-remove-member]", "[data-delete-group]", "[data-save-call]"]).join(",");

export async function renderTutor(root, user, boot) {
  if (activeTutorCleanup) {
    try { activeTutorCleanup(); } catch (e) { /* already gone */ }
    activeTutorCleanup = null;
  }
  // The owner is role "tutor"; a teacher sees only their own students and lessons.
  const owner = user.role !== "teacher";
  setViewer({ role: user.role, uid: user.uid, orgId: user.orgId });

  function stripOwnerOnly(el) {
    if (owner || !el) return;
    el.querySelectorAll(OWNER_ONLY).forEach((n) => n.remove());
  }

  function openModal(options) {
    const modal = baseOpenModal(options);
    stripOwnerOnly(modal.dialog);
    return modal;
  }

  // Whether this user may act on a lesson (PLAN section 4.4): a group lesson belongs to the
  // group's teachers, an individual lesson to the student's own teachers and active cover.
  // Nested dates are not converted by data.js, so cover.until is a Firestore Timestamp when it
  // comes from the database, and an ISO string when it comes back from the API.
  function coverUntil(c) {
    if (!c || !c.until) return null;
    return typeof c.until.toDate === "function" ? c.until.toDate() : toDate(c.until);
  }

  function coverFrom(c) {
    if (!c || !c.from) return null;
    return typeof c.from.toDate === "function" ? c.from.toDate() : toDate(c.from);
  }

  // Cover that has not ended yet, whether it has started or not: the list that is shown and saved.
  function liveCoverOf(s) {
    const now = Date.now();
    return (Array.isArray(s && s.cover) ? s.cover : []).filter((c) => {
      const until = coverUntil(c);
      return c && c.uid && until && until.getTime() > now;
    });
  }

  function coverStarted(c) {
    const from = coverFrom(c);
    return !from || from.getTime() <= Date.now();
  }

  // Cover that is running now: it gives access.
  function activeCoverOf(s) {
    return liveCoverOf(s).filter(coverStarted);
  }

  // "until 5 Jan" or "from 2 Jan until 5 Jan" (the start only while it is ahead).
  function coverSpan(c) {
    return (coverStarted(c) ? "" : "from " + fmtDate(coverFrom(c)) + " ") + "until " + fmtDate(coverUntil(c));
  }

  function coverActive(s) {
    return activeCoverOf(s).some((c) => c.uid === user.uid);
  }

  function teachesStudent(s) {
    if (owner) return true;
    return !!s && ((Array.isArray(s.teachers) && s.teachers.indexOf(user.uid) !== -1) || coverActive(s));
  }

  function teachesGroup(groupId) {
    if (owner) return true;
    const g = state.groups.find((x) => x.id === groupId);
    return !!(g && g.teaching);
  }

  function mayAct(lesson) {
    if (owner) return true;
    if (!lesson) return false;
    if (lesson.group) return teachesGroup(lesson.group);
    return teachesStudent(studentOf(lesson));
  }

  /* ---------- owner: "My teaching" or "School" ---------- */

  // "School" shows everything. "My teaching" shows only what the owner teaches: students and
  // groups with nobody chosen (they are the owner's), the owner chosen, or the owner covering.
  function loadScope() {
    try {
      return localStorage.getItem("ownerScope") === "mine" ? "mine" : "school";
    } catch (e) {
      return "school";
    }
  }

  function mineOnly() {
    return owner && state.scope === "mine";
  }

  function ownerTeaches(x) {
    const list = Array.isArray(x && x.teachers) ? x.teachers : [];
    return !list.length || list.indexOf(user.uid) !== -1 || activeCoverOf(x).some((c) => c.uid === user.uid);
  }

  const SCOPED = ["students", "lessons", "doneLessons", "scheduledLessons", "calLessons", "weekLessons", "unmarked", "groups", "notifications"];

  // Runs fn with the lists narrowed to the owner's own teaching, then puts the full lists back,
  // so clicks and dialogs keep working on everything.
  function inScope(fn) {
    if (!mineOnly()) return fn();
    const groups = state.groups.filter(ownerTeaches);
    const groupIds = new Set(groups.map((g) => g.id));
    const own = new Set(state.students.filter(ownerTeaches).map((x) => x.id));
    // Members of the owner's groups are listed too, as they are for a group's teacher.
    const visible = new Set(own);
    groups.forEach((g) => (Array.isArray(g.members) ? g.members : []).forEach((id) => visible.add(id)));
    const lessonMine = (l) => !!l && (l.group ? groupIds.has(l.group) : own.has(l.student));
    const keep = {
      students: (x) => visible.has(x.id),
      groups: (g) => groupIds.has(g.id),
      notifications: (n) => !(n && n.meta && n.meta.studentId) || visible.has(n.meta.studentId)
    };
    const saved = {};
    SCOPED.forEach((k) => {
      saved[k] = state[k];
      if (Array.isArray(state[k])) state[k] = state[k].filter(keep[k] || lessonMine);
    });
    try {
      return fn();
    } finally {
      SCOPED.forEach((k) => { state[k] = saved[k]; });
    }
  }

  function scopeSwitchHtml() {
    if (!owner) return "";
    const b = (id, label) => '<button type="button" class="f' + (state.scope === id ? " on" : "") + '" data-act="scope" data-scope="' + id +
      '" aria-pressed="' + (state.scope === id) + '">' + label + "</button>";
    return '<div class="filters scope-switch" role="group" aria-label="View">' + b("mine", "My teaching") + b("school", "School") + "</div>";
  }
  const state = {
    tab: "students", students: [], lessons: [], doneLessons: [], scheduledLessons: [], notifications: [], search: "",
    calMonth: monthStart(new Date()), calDay: "", calView: "calendar", calLessons: [],
    weekStart: mondayOf(new Date()), weekLessons: [],
    reportMonth: monthStart(new Date()), reportLessons: [], pay: null,
    payments: [], moneyLoaded: false, staff: [], staffLoaded: false, currency: "AED", lateCancelHours: 12, timezone: "", packageStarts: {}, referrals: [], unmarked: [], unmarkedLoaded: false, cacheUsed: false, archivedView: { students: false, groups: false },
    groups: [], groupsLoaded: false, scope: loadScope(), timeOff: [],
    attn: "", studentFilter: "all", studentView: readStudentView()
  };
  const unsubs = [];
  let timer = null;
  let disposed = false;

  /* ---------- data ---------- */

  // Most changes arrive through the live listeners. Lessons outside that window are reloaded for the open month.
  function load() {
    if (owner) loadReferrals();
    loadUnmarked();
    if (state.tab === "schedule") {
      if (state.calView === "week") loadWeek();
      else loadMonth();
    } else if (state.tab === "reports") {
      loadReport();
    } else if (state.tab === "groups") {
      loadGroups();
    }
  }

  // The time zone is school-wide. It is set from the owner's device only when none is set
  // yet; after that it changes only on purpose, so a device in another zone cannot move
  // every reminder.
  function sendTimezone() {
    if (!owner || state.timezone) return;
    try {
      const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (timezone) api("POST", "/api/settings/timezone", { timezone: timezone }).catch(() => {});
    } catch (e) {
      // keep the server default
    }
  }

  function scheduleRefresh() {
    clearTimeout(timer);
    timer = setTimeout(() => { if (!disposed) load(); }, 200);
  }

  let started = false;

  function subscribe() {
    unsubs.push(watchStudents(true, user.uid, (list) => {
      // Without a connection the saved copy stays in place.
      if (list.length || !isOffline()) {
        state.students = list;
        persistCache();
      }
      render();
    }));
    unsubs.push(watchLessons(true, user.uid, (list) => {
      // Without a connection the saved copy stays in place.
      if (list.length || !isOffline()) {
        state.lessons = list;
        persistCache();
      }
      // Reload whichever schedule view is open (month or week); both are one-off reads.
      if (state.tab === "schedule") {
        if (state.calView === "week") loadWeek();
        else loadMonth();
      } else render();
    }));
    // Done lessons are only counted from the start of each student's current package
    // (see lessonCounts), so only those since the oldest current package are loaded.
    // The listener starts once the package starts are known and moves when they do.
    let doneStop = null;
    let doneSince = -1;
    // Restarted only when older lessons are needed. A later start date is covered by
    // the list already loaded (lessonCounts filters by date), and every restart makes
    // the database library cancel and reopen a connection request.
    const watchDone = (since) => {
      if (doneStop && since >= doneSince) return;
      if (doneStop) doneStop();
      doneSince = since;
      doneStop = watchLessonsByStatus("done", (list) => {
        state.doneLessons = list;
        render();
      }, since ? new Date(since) : null);
    };
    unsubs.push(() => { if (doneStop) doneStop(); });
    unsubs.push(watchLessonsByStatus("scheduled", (list) => {
      state.scheduledLessons = list;
      render();
    }));
    unsubs.push(watchPackageStarts((list) => {
      const map = {};
      list.forEach((h) => {
        const t = toDate(h.createdAt || h.created);
        if (!t || !h.student) return;
        const ms = t.getTime();
        if (!map[h.student] || ms > map[h.student]) map[h.student] = ms;
      });
      state.packageStarts = map;
      // The oldest current package among students who are not archived. A student with
      // no package record yet is counted from that date too.
      const active = state.students.length ? state.students.filter((st) => !st.archived) : null;
      const starts = (active ? active.map((st) => map[st.id]) : Object.keys(map).map((k) => map[k])).filter(Boolean);
      watchDone(starts.length ? Math.min.apply(null, starts) : 0);
      render();
    }));
    unsubs.push(watchNotifications(user.uid, (list) => {
      const known = new Set(state.notifications.map((n) => n.id));
      const fresh = list.filter((n) => !known.has(n.id) && !n.read);
      state.notifications = list;
      if (started && fresh.length) toast(fresh[0].title);
      render();
    }));
    started = true;
    loadSettings();
    if (owner) {
      loadMoney();
      loadStaff();
    }
    loadGroups();
    loadTimeOff();
    // Lessons that were never marked are looked up right away, so the warning in the Today panel
    // is there when the page opens and not only after the first action.
    loadUnmarked();
    if (owner) loadReferrals();
  }

  async function loadSettings() {
    try {
      const res = await api("GET", "/api/settings");
      state.currency = res.currency || "AED";
      state.timezone = res.timezone || "";
      if (typeof res.lateCancelHours === "number") state.lateCancelHours = res.lateCancelHours;
      sendTimezone();
      render();
    } catch (e) {
      // keep the default
    }
  }

  async function loadMoney() {
    try {
      const res = await api("GET", "/api/payments");
      state.payments = res.payments || [];
      state.moneyLoaded = true;
    } catch (e) {
      state.payments = [];
      state.moneyLoaded = true;
    }
    render();
  }

  // Staff accounts, for the teacher pickers in the student and group forms.
  async function loadStaff() {
    try {
      state.staff = (await api("GET", "/api/tutors")).tutors || [];
      state.staffLoaded = true;
    } catch (e) {
      state.staff = [];
    }
  }

  // Checkboxes to choose teachers. Shown only to the owner, and only once the staff list has
  // loaded, so a failed load can never clear the teachers that are set.
  function teacherPickerHtml(label, selected, help) {
    if (!owner || !state.staffLoaded) return "";
    const chosen = Array.isArray(selected) ? selected : [];
    // Co-tutors are listed too, so their students can be assigned before they become
    // teachers (PLAN section 12, step 12b).
    const teachers = state.staff.filter((t) => !t.self || chosen.indexOf(t.uid) !== -1);
    if (!teachers.length) return "";
    return '<div class="field" data-teacher-picker><label>' + esc(label) + '</label><div class="member-pick">' +
      teachers.map((t) => '<label class="check"><input type="checkbox" data-teacher value="' + esc(t.uid) + '"' +
        (chosen.indexOf(t.uid) !== -1 ? " checked" : "") + "> <span>" + esc(t.name || t.email) + (t.role === "tutor" ? " (owner account)" : "") + "</span></label>").join("") +
      '</div><div class="help">' + esc(help) + "</div></div>";
  }

  function readTeacherPicker(form) {
    if (!form.querySelector("[data-teacher-picker]")) return undefined;
    return Array.from(form.querySelectorAll("[data-teacher]:checked")).map((el) => el.value);
  }

  // Groups are read through the server, like payments and settings.
  async function loadGroups() {
    try {
      const res = await api("GET", "/api/groups");
      state.groups = res.groups || [];
    } catch (e) {
      state.groups = [];
    }
    state.groupsLoaded = true;
    render();
  }

  function mondayOf(date) {
    const d = startOfDay(date);
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    return d;
  }

  function money(amount) {
    const n = Number(amount) || 0;
    return state.currency + " " + n.toLocaleString(undefined, { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 });
  }

  // Keep a copy on the device, so the app can open without a connection.
  function persistCache() {
    if (!state.students.length) return;
    saveCache("tutor", { students: state.students, lessons: state.lessons });
  }

  function onMessage(e) {
    if (e.data && e.data.type === "push" && e.data.payload) {
      const p = e.data.payload;
      toast(p.title + (p.body ? " — " + p.body : ""));
      scheduleRefresh();
    }
  }
  if (navigator.serviceWorker) navigator.serviceWorker.addEventListener("message", onMessage);

  // A phone keeps the installed app suspended in the background instead of closing it.
  // The live listeners catch up by themselves when it comes back, but the month, week,
  // groups and unmarked lists are one-off reads, so they are read again here. Without
  // this a change made on another device stays invisible until the app is fully closed.
  function onResume() {
    if (document.visibilityState === "visible") scheduleRefresh();
  }
  document.addEventListener("visibilitychange", onResume);
  window.addEventListener("pageshow", onResume);
  window.addEventListener("online", onResume);

  function cleanup() {
    disposed = true;
    document.removeEventListener("visibilitychange", onResume);
    window.removeEventListener("pageshow", onResume);
    window.removeEventListener("online", onResume);
    clearTimeout(timer);
    unsubs.forEach((u) => { try { u(); } catch (e) { /* already gone */ } });
    if (navigator.serviceWorker) navigator.serviceWorker.removeEventListener("message", onMessage);
    document.removeEventListener("click", onAct);
    if (activeDocClick === onAct) activeDocClick = null;
    if (activeTutorCleanup === cleanup) activeTutorCleanup = null;
    root.oninput = null;
  }

  /* ---------- helpers ---------- */

  function byId(id) {
    return state.students.find((s) => s.id === id) || null;
  }

  function studentOf(lesson) {
    return (lesson.expand && lesson.expand.student) || byId(lesson.student) || null;
  }

  // The upcoming lessons of every student, taken from the live window and from
  // the full list of scheduled lessons, so nothing is missed. The list is built
  // once and reused until the lessons change, so the card does not walk every
  // lesson again for every student.
  let lessonIndex = null;
  function upcomingByStudent() {
    const day = new Date().toDateString();
    if (lessonIndex && lessonIndex.lessons === state.lessons &&
        lessonIndex.scheduled === state.scheduledLessons && lessonIndex.day === day) {
      return lessonIndex.map;
    }
    const now = Date.now();
    const seen = {};
    const map = {};
    state.lessons.concat(state.scheduledLessons || []).forEach((l) => {
      if (!l || !l.student || l.status !== "scheduled") return;
      const d = toDate(l.start);
      if (!d || d.getTime() <= now) return;
      const key = l.id || l.start + "|" + l.student;
      if (seen[key]) return;
      seen[key] = true;
      if (!map[l.student]) map[l.student] = [];
      map[l.student].push(l);
    });
    Object.keys(map).forEach((id) => {
      map[id].sort((a, b) => toDate(a.start) - toDate(b.start));
    });
    lessonIndex = { lessons: state.lessons, scheduled: state.scheduledLessons, day: day, map: map };
    return map;
  }

  function compute(s) {
    const remaining = Math.max(0, Math.floor(Number(s.remaining) || 0));
    const perWeek = Math.max(0, Number(s.perWeek) || 0);
    const threshold = Math.max(0, Math.floor(Number(s.threshold) || 0));
    let finish = null;
    let weeksLeft = null;
    let daysLeft = null;
    if (perWeek > 0 && remaining > 0) {
      weeksLeft = remaining / perWeek;
      // The run-out date is the day of the last lesson, built from the lessons on
      // the calendar and the weekly times. It used to be counted from today, which
      // moved it one day further every day.
      finish = runOutDate(s, upcomingByStudent()[s.id] || [], { now: new Date(), packageStart: packageStartMs(s.id), timeZone: state.timezone });
      daysLeft = daysUntil(finish, new Date(), state.timezone);
    }
    let status = "ok";
    if (remaining <= 0) status = "empty";
    else if (remaining <= threshold) status = "due";
    else if (daysLeft !== null && daysLeft <= 14) status = "soon";
    const pct = s.bought > 0 ? Math.max(0, Math.min(100, Math.round(remaining / s.bought * 100))) : 0;
    let hint;
    if (s.paused) hint = "Paused — alerts are off for this student.";
    else if (remaining <= 0) hint = "No lessons left. Add a new package before the next lesson.";
    else if (status === "due") hint = "Ask for a new package now — " + remaining + " " + plural(remaining, "lesson", "lessons") + " left.";
    else if (perWeek > 0) hint = "About " + (Math.round(weeksLeft * 10) / 10) + " " + plural(Math.round(weeksLeft * 10) / 10, "week", "weeks") + " of lessons left at " + perWeek + " per week.";
    else hint = "No fixed weekly schedule — count is tracked manually.";
    return { remaining: remaining, perWeek: perWeek, threshold: threshold, finish: finish, weeksLeft: weeksLeft, daysLeft: daysLeft, status: status, pct: pct, hint: hint };
  }

  function needsPackage(s) {
    const c = compute(s);
    return !s.paused && (c.status === "empty" || c.status === "due");
  }

  // When the student's current package was added, so "done" can count that package only.
  function packageStartMs(studentId) {
    return state.packageStarts[studentId] || 0;
  }

  // Lessons are counted from the calendar itself, so a mistake in the "lessons left"
  // counter stays visible instead of being hidden.
  // If the tutor is about to be in two places at once, the server asks first and the
  // tutor decides. Sending again with allowClash goes ahead.
  async function sendWithClash(send) {
    try {
      return await send(false);
    } catch (err) {
      if (!(err && err.data && err.data.clash)) throw err;
      if (!confirmAction(err.message)) return null;
      return await send(true);
    }
  }

  function lessonCounts(studentId) {
    const now = Date.now();
    const from = packageStartMs(studentId);
    const doneAll = state.doneLessons.filter((l) => l.student === studentId);
    // A lesson counts once it was marked done, which is when the server last touched it —
    // a lesson can be marked done before its date, so the date itself would mislead.
    const doneWhen = (l) => { const d = toDate(l.updatedAt) || toDate(l.start); return d ? d.getTime() : 0; };
    const done = from ? doneAll.filter((l) => doneWhen(l) >= from).length : doneAll.length;
    const booked = state.scheduledLessons.filter((l) => l.student === studentId);
    let upcoming = 0;
    let unmarked = 0;
    booked.forEach((l) => {
      const d = toDate(l.start);
      if (d && d.getTime() > now) upcoming++; else unmarked++;
    });
    return { done: done, upcoming: upcoming, unmarked: unmarked, booked: booked.length };
  }

  function unmarkedLine(count) {
    const one = count === 1;
    return '<p class="unmarked">' + count + " " + plural(count, "lesson", "lessons") + " already happened but " + (one ? "was" : "were") +
      " never marked — mark " + (one ? "it" : "them") + " done or cancel " + (one ? "it" : "them") + ".</p>";
  }

  function packageLine(s, c) {
    const n = lessonCounts(s.id);
    const toBook = Math.max(0, c.remaining - n.booked);
    let html = '<p class="pkg-line"><span><b>' + n.done + "</b> done in this package</span><span><b>" + n.upcoming +
      "</b> upcoming</span><span><b>" + toBook + "</b> still to book</span></p>";
    if (n.unmarked) html += unmarkedLine(n.unmarked);
    return html;
  }

  function upcoming(studentId) {
    const now = Date.now();
    return state.lessons.filter((l) => {
      if (studentId && l.student !== studentId) return false;
      const d = toDate(l.start);
      return l.status === "scheduled" && d && d.getTime() > now;
    });
  }

  function sortedStudents() {
    return state.students.slice().sort((a, b) => {
      if (a.paused !== b.paused) return a.paused ? 1 : -1;
      const ca = compute(a);
      const cb = compute(b);
      if (RANK[ca.status] !== RANK[cb.status]) return RANK[ca.status] - RANK[cb.status];
      const da = ca.daysLeft === null ? 99999 : ca.daysLeft;
      const db = cb.daysLeft === null ? 99999 : cb.daysLeft;
      if (da !== db) return da - db;
      return a.name.localeCompare(b.name);
    });
  }

  function metric(num, lbl) {
    return '<div class="metric"><span class="num">' + esc(num) + '</span><span class="lbl">' + esc(lbl) + "</span></div>";
  }

  /* ---------- groups ---------- */

  function groupsOf(studentId) {
    return state.groups.filter((g) => (Array.isArray(g.members) ? g.members : []).indexOf(studentId) !== -1);
  }

  function slotText(slots) {
    const list = Array.isArray(slots) ? slots : [];
    if (!list.length) return "No weekly time";
    return list.map((s) => DAY_NAMES[Number(s.day)] + " " + s.time).join(", ");
  }

  // A group lesson is one record per member at the same time; the screen shows it once.
  function displayItems(list) {
    const items = [];
    const byKey = {};
    list.forEach((lesson) => {
      if (!lesson.group) {
        items.push({ kind: "single", lesson: lesson, start: lesson.start, members: [lesson] });
        return;
      }
      const key = lesson.group + "@" + lesson.start;
      if (byKey[key]) {
        byKey[key].members.push(lesson);
        return;
      }
      const item = {
        kind: "group", group: lesson.group, groupName: lesson.groupName || "Group",
        start: lesson.start, duration: lesson.duration, note: lesson.note, members: [lesson]
      };
      byKey[key] = item;
      items.push(item);
    });
    items.sort((a, b) => toDate(a.start) - toDate(b.start));
    return items;
  }

  function findGroupItem(groupId, start) {
    const all = state.lessons.concat(state.calLessons || [], state.weekLessons || []);
    const seen = {};
    const members = all.filter((l) => {
      if (l.group !== groupId || l.start !== start) return false;
      if (seen[l.id]) return false;
      seen[l.id] = true;
      return true;
    });
    if (!members.length) return null;
    return {
      kind: "group", group: groupId, groupName: members[0].groupName || "Group",
      start: start, duration: members[0].duration, note: members[0].note, members: members
    };
  }

  function nextGroupLesson(groupId) {
    const now = Date.now();
    const list = state.lessons.filter((l) => {
      if (l.group !== groupId || l.status !== "scheduled") return false;
      const d = toDate(l.start);
      return d && d.getTime() > now;
    });
    if (!list.length) return null;
    list.sort((a, b) => toDate(a.start) - toDate(b.start));
    return list[0];
  }

  /* ---------- rendering ---------- */

  // The page is redrawn from scratch whenever data changes. These two helpers keep what the tutor is
  // in the middle of: which menu is open and which button has the keyboard focus.
  const FOCUS_ATTRS = ["data-act", "data-id", "data-tab", "data-key", "data-filter", "data-view", "data-notif", "data-group", "data-start", "data-kind"];

  function focusSelector(el) {
    if (el.hasAttribute("data-act")) {
      return FOCUS_ATTRS.filter((a) => el.hasAttribute(a)).map((a) => "[" + a + '="' + String(el.getAttribute(a)).replace(/["\\]/g, "\\$&") + '"]').join("");
    }
    if (el.tagName === "SUMMARY") {
      if (el.parentElement && el.parentElement.classList.contains("hmenu")) return ".hmenu > summary";
      const label = el.getAttribute("aria-label");
      return label ? 'summary[aria-label="' + label.replace(/["\\]/g, "\\$&") + '"]' : "summary";
    }
    return "";
  }

  function menuKey(menu) {
    if (menu.classList.contains("hmenu")) return "hmenu";
    const first = menu.querySelector("[data-id]");
    return first ? "card:" + first.getAttribute("data-id") : "";
  }

  function captureUi() {
    const a = document.activeElement;
    const ui = { menus: [], focus: null };
    root.querySelectorAll(".hmenu[open], .cardmenu[open]").forEach((m) => { const k = menuKey(m); if (k) ui.menus.push(k); });
    if (a && a !== document.body && root.contains(a) && a.id !== "search") {
      const sel = focusSelector(a);
      if (sel) ui.focus = { sel: sel, inMenu: !!a.closest(".hmenu-list") };
    }
    return ui;
  }

  function restoreUi(ui) {
    ui.menus.forEach((k) => {
      const menu = Array.from(root.querySelectorAll(".hmenu, .cardmenu")).find((m) => menuKey(m) === k);
      if (menu) menu.setAttribute("open", "");
    });
    if (!ui.focus) return;
    const matches = Array.from(root.querySelectorAll(ui.focus.sel));
    const target = matches.find((m) => !!m.closest(".hmenu-list") === ui.focus.inMenu) || matches[0];
    if (target && target.offsetParent !== null) target.focus({ preventScroll: true });
  }

  function render() {
    const active = document.activeElement;
    const wasSearch = active && active.id === "search";
    const caret = wasSearch ? active.selectionStart : null;
    const ui = captureUi();

    if (mineOnly() && state.tab === "reports") state.tab = "students";
    const html = inScope(() => pageHtml());

    root.innerHTML = html;
    stripOwnerOnly(root);
    updateOfflineBar();
    restoreUi(ui);

    if (wasSearch) {
      const el = root.querySelector("#search");
      if (el) {
        el.focus();
        if (caret !== null) el.setSelectionRange(caret, caret);
      }
    }
  }

  function pageHtml() {
    const pending = state.lessons.filter((l) => l.requestStatus === "pending");
    const unread = state.notifications.filter((n) => !n.read).length;
    // The Inbox counts what is waiting for an answer: open lesson requests and unread messages.
    const inboxCount = pending.length + unreadMessages().length + timeOffWaiting().length;
    let html = headerHtml(user, unread, '<button class="btn ghost small" data-act="settings">Settings</button>') + offlineBarHtml();
    html += '<div class="wrap">';
    html += scopeSwitchHtml();
    // The day's lessons come first on the home tab: marking them done is the most frequent job.
    if (state.tab === "students") html += todayPanelHtml();
    html += attentionHtml(pending);
    html += '<nav class="tabs">' +
      tabHtml("students", "Students", state.students.filter((s) => !s.archived).length, false) +
      tabHtml("groups", "Groups", state.groups.filter((g) => !g.archived).length, false) +
      tabHtml("schedule", "Schedule", displayItems(upcoming()).length, false) +
      tabHtml("requests", "Inbox", inboxCount, inboxCount > 0) +
      (mineOnly() ? "" : tabHtml("reports", owner ? "Money" : "Report", state.payments.filter((p) => !p.paid).length, state.payments.some((p) => !p.paid))) +
      "</nav>";
    if (state.tab === "students") html += studentsTab();
    else if (state.tab === "groups") html += groupsTab();
    else if (state.tab === "schedule") html += scheduleTab(pending);
    else if (state.tab === "reports") html += reportsTab();
    else html += requestsTab(pending);
    html += "</div>";
    return html;
  }

  function stat(num, lbl, cls) {
    return '<div class="stat ' + cls + '"><span class="num">' + num + '</span><span class="lbl">' + esc(lbl) + "</span></div>";
  }

  function tabHtml(id, label, count, hot) {
    return '<button class="tab' + (state.tab === id ? " active" : "") + '" data-act="tab" data-tab="' + id + '">' +
      esc(label) + '<span class="pill' + (hot ? " hot" : "") + '">' + count + "</span></button>";
  }

  function unreadMessages() {
    return state.notifications.filter((n) => n.type === "message" && !n.read);
  }

  // One row of counts that need the tutor's attention. "Need a package" and "ending soon" open a
  // list of names right here; the others jump to the tab where the work is done.
  function attentionHtml(pending) {
    if (!state.students.length) return "";
    const live = sortedStudents().filter((s) => !s.paused && !s.archived);
    const due = live.filter(needsPackage);
    const soon = live.filter((s) => compute(s).status === "soon");
    const unpaid = state.moneyLoaded ? state.payments.filter((p) => !p.paid) : [];
    const unpaidTotal = unpaid.reduce((n, p) => n + (Number(p.amount) || 0), 0);
    const messages = unreadMessages().length;

    const chip = (cls, act, attrs, num, label, expanded) =>
      '<button type="button" class="chipbtn ' + cls + '" data-act="' + act + '" ' + attrs +
      (expanded === undefined ? "" : ' aria-expanded="' + expanded + '"') + "><b>" + num + "</b> " + esc(label) + "</button>";

    let chips = "";
    const admin = owner && !mineOnly();
    if (admin && due.length) chips += chip("hot", "attn", 'data-key="due"', due.length, "need a package", state.attn === "due");
    if (pending.length) chips += chip("hot", "tab", 'data-tab="requests"', pending.length, plural(pending.length, "request", "requests"));
    if (admin && unpaid.length) chips += chip("warn", "tab", 'data-tab="reports"', unpaidTotal > 0 ? money(unpaidTotal) : unpaid.length, "unpaid");
    if (messages) chips += chip("", "tab", 'data-tab="requests"', messages, plural(messages, "new message", "new messages"));
    const away = timeOffWaiting().length;
    if (away) chips += chip("hot", "tab", 'data-tab="requests"', away, owner ? "time off to answer or cover" : "time off waiting");
    if (soon.length) chips += chip("", "attn", 'data-key="soon"', soon.length, "ending soon", state.attn === "soon");

    if (!chips) return '<p class="attn-ok">Nothing needs your attention right now.</p>';

    let html = '<div class="attn">' + chips + "</div>";
    const open = state.attn === "due" ? due : state.attn === "soon" ? soon : [];
    if (open.length) {
      html += '<div class="panel attn-list">' + open.map((s) => {
        const c = compute(s);
        const left = c.remaining <= 0 ? "no lessons left" : c.remaining + " " + plural(c.remaining, "lesson", "lessons") + " left";
        return '<div class="row"><div class="row-main"><div class="row-title"><button type="button" class="namelink" data-act="details" data-id="' + esc(s.id) + '">' + esc(s.name) + "</button></div>" +
          '<div class="row-sub">' + left + (c.finish ? " \u00b7 runs out " + esc(fmtDateInZone(c.finish, state.timezone)) : "") + "</div></div>" +
          '<div class="row-actions"><button type="button" class="btn small primary" data-act="package" data-id="' + esc(s.id) + '">New package</button></div></div>';
      }).join("") + "</div>";
    }
    return html;
  }

  function hasUnpaid(s) {
    if (mineOnly()) return false;
    return state.payments.some((p) => p.student === s.id && !p.paid);
  }

  // The quick filters above the student list. "Need a package" and "ending soon" follow the same
  // rules as the chips at the top of the page.
  const STUDENT_FILTERS = [
    { id: "due", label: "Need a package", test: (s) => needsPackage(s), admin: true },
    { id: "soon", label: "Ending soon", test: (s) => !s.paused && compute(s).status === "soon" },
    { id: "unpaid", label: "Unpaid", test: (s) => hasUnpaid(s), admin: true },
    { id: "paused", label: "Paused", test: (s) => !!s.paused }
  ];

  function studentFiltersHtml(current) {
    const counts = {};
    STUDENT_FILTERS.forEach((f) => { counts[f.id] = current.filter(f.test).length; });
    const chip = (id, label, n) => '<button type="button" class="f' + (state.studentFilter === id ? " on" : "") + '" data-act="students-filter" data-filter="' + id +
      '" aria-pressed="' + (state.studentFilter === id) + '">' + esc(label) + " " + n + "</button>";
    let html = '<div class="filters">' + chip("all", "All", current.length);
    STUDENT_FILTERS.forEach((f) => {
      if (f.admin && mineOnly()) return;
      // A filter with nobody in it is left out, unless it is the one in use.
      if (f.id === "unpaid" && !state.moneyLoaded) return;
      // Packages are the owner's job, so a teacher is not shown that filter.
      if (f.id === "due" && !owner) return;
      if (counts[f.id] > 0 || state.studentFilter === f.id) html += chip(f.id, f.label, counts[f.id]);
    });
    return html + "</div>";
  }

  // A compact row for each student, for when there are too many cards to scan.
  function studentRowHtml(s) {
    const c = compute(s);
    const next = upcoming(s.id)[0] || null;
    const badge = s.paused ? '<span class="badge paused">Paused</span>' : '<span class="badge ' + c.status + '">' + LABEL[c.status] + "</span>";
    const unpaid = hasUnpaid(s) ? '<span class="badge soon">Not paid</span>' : "";
    const sub = [
      c.remaining + " / " + s.bought + " left",
      c.finish ? "runs out " + fmtDateInZone(c.finish, state.timezone) : (c.perWeek > 0 ? "" : "no weekly times"),
      next ? "next " + fmtDateTime(next.start) : "no lesson scheduled"
    ].filter(Boolean).join(" \u00b7 ");
    return '<div class="row student-row s-' + (s.paused ? "paused" : c.status) + '"><div class="row-main"><div class="row-title">' +
      '<button type="button" class="namelink" data-act="details" data-id="' + esc(s.id) + '">' + esc(s.name) + "</button></div>" +
      '<div class="row-sub">' + esc(sub) + "</div></div>" +
      '<div class="row-badges">' + badge + unpaid + (s.archived ? '<span class="badge muted">Archived</span>' : "") + "</div>" +
      '<div class="card-actions">' + cardActionsHtml(s) + "</div></div>";
  }

  function studentsTab() {
    const q = state.search.trim().toLowerCase();
    const archivedCount = state.students.filter((s) => s.archived).length;
    const current = sortedStudents().filter((s) => (state.archivedView.students ? !!s.archived : !s.archived));
    // Filters are for the current students; the archive is shown whole.
    const filter = state.archivedView.students ? null : STUDENT_FILTERS.find((f) => f.id === state.studentFilter && !(f.admin && mineOnly()));
    const list = current
      .filter((s) => !filter || filter.test(s))
      .filter((s) => !q || s.name.toLowerCase().indexOf(q) !== -1 || (s.note || "").toLowerCase().indexOf(q) !== -1);
    const viewBtn = (id, label) => '<button type="button" class="' + (state.studentView === id ? "on" : "") + '" data-act="students-view" data-view="' + id +
      '" aria-pressed="' + (state.studentView === id) + '">' + label + "</button>";
    let html = '<div class="section-head"><h2>' + (state.archivedView.students ? "Archived students" : "Students") + '</h2><div class="btn-row">' +
      '<input class="search" id="search" type="search" placeholder="Search students" aria-label="Search students" value="' + esc(state.search) + '">' +
      '<span class="seg" role="group" aria-label="Show students as">' + viewBtn("cards", "Cards") + viewBtn("list", "List") + "</span>" +
      (archivedCount || state.archivedView.students ? '<button class="btn ghost small" data-act="toggle-archived" data-kind="students">' + (state.archivedView.students ? "Show current students" : "Archived (" + archivedCount + ")") + "</button>" : "") +
      '<button class="btn primary" data-act="add-student">+ Add student</button></div></div>';
    // Without a connection the copy saved on this device is used.
    if (!state.students.length && !state.cacheUsed && !mineOnly()) {
      const cached = readCache("tutor");
      if (cached && cached.students && cached.students.length) {
        state.students = cached.students;
        state.lessons = cached.lessons || [];
        state.cacheUsed = true;
      }
    }

    if (!state.students.length && !owner) {
      return html + '<div class="empty"><h2>No students are assigned to you yet</h2><p>When the owner adds you as a student\'s teacher, the student appears here.</p></div>';
    }
    if (!state.students.length && mineOnly()) {
      return html + '<div class="empty"><h2>You don\'t teach any students yourself</h2><p>Every student has another teacher. Switch to School to see everyone.</p>' +
        '<button class="btn" data-act="scope" data-scope="school">Show School</button></div>';
    }
    if (!state.students.length) {
      return html + '<div class="empty"><h2>No students yet</h2><p>Add your first student with their package and weekly lesson times.</p>' +
        '<button class="btn primary" data-act="add-student">+ Add student</button></div>';
    }
    if (current.length && !state.archivedView.students) html += studentFiltersHtml(current);
    if (!list.length) {
      if (state.archivedView.students && !current.length) {
        return html + '<div class="empty"><h2>Nothing is archived</h2><p>Students you archive are kept here, out of the way, and can always be brought back.</p></div>';
      }
      const why = filter && q ? "this filter and search" : filter ? "this filter" : "that search";
      return html + '<div class="empty"><h2>Nothing to show</h2><p>No students match ' + why + '.</p>' +
        (filter || q ? '<button class="btn" data-act="students-clear">' + (filter && q ? "Clear filter and search" : filter ? "Show all students" : "Clear search") + "</button>" : "") + "</div>";
    }
    if (state.studentView === "list") return html + '<div class="panel list-panel">' + list.map(studentRowHtml).join("") + "</div>";
    return html + '<div class="grid">' + list.map(cardHtml).join("") + "</div>";
  }

  function todayLessons() {
    const now = new Date();
    return state.lessons.filter((l) => {
      const d = toDate(l.start);
      return d && sameDay(d, now) && l.status !== "cancelled";
    }).sort((a, b) => toDate(a.start) - toDate(b.start));
  }

  // Lessons from days before today that were never marked. They quietly leave the package
  // count too high, so they are shown even on days without lessons.
  function unmarkedEarlier() {
    if (!state.unmarkedLoaded) return [];
    const today = startOfDay(new Date()).getTime();
    return state.unmarked.filter((l) => {
      const d = toDate(l.start);
      return d && d.getTime() < today;
    });
  }

  function unmarkedWarningHtml() {
    const n = unmarkedEarlier().length;
    if (!n) return "";
    return '<div class="warnrow"><span><b>' + n + " " + plural(n, "lesson", "lessons") + " from earlier days " + (n === 1 ? "was" : "were") +
      " never marked.</b> Package counts may be off.</span>" +
      '<button class="btn small" data-act="review-unmarked">Review</button></div>';
  }

  // The lessons of the day in one place, so the tutor does not have to hunt through the calendar.
  function todayPanelHtml() {
    const items = displayItems(todayLessons());
    const done = items.filter((it) => it.members.every((l) => l.status === "done")).length;
    let html = '<div class="panel" style="margin-bottom:16px"><div class="day-head">Today \u00b7 ' + esc(fmtDate(new Date())) +
      (items.length ? " \u00b7 " + done + " of " + items.length + " done" : "") + "</div>";
    html += unmarkedWarningHtml();
    if (!items.length) {
      html += '<div class="row"><div class="row-main"><div class="row-sub">No lessons scheduled today.</div></div></div>';
      return html + "</div>";
    }
    html += dayDoneHtml(todayLessons(), dayKey(new Date()));
    html += items.map((item) => {
      if (item.kind === "group") return groupBlockHtml(item);
      const l = item.lesson;
      const s = studentOf(l);
      const isDone = l.status === "done";
      const name = s
        ? '<button type="button" class="namelink" data-act="details" data-id="' + esc(s.id) + '">' + esc(s.name) + "</button>"
        : "Unknown student";
      return '<div class="row' + (isDone ? " done" : "") + '"><div class="time">' + esc(fmtTime(toDate(l.start))) + "</div>" +
        '<div class="row-main"><div class="row-title">' + name + "</div>" +
        '<div class="row-sub">' + l.duration + " min" + (l.note ? " \u00b7 " + esc(l.note) : "") + "</div></div>" +
        statusBadge(l) +
        '<div class="row-actions">' + (!mayAct(l) ? "" :
          (isDone
            ? '<button class="btn small ghost" data-act="undo-done" data-id="' + l.id + '">Undo</button>'
            : '<button class="btn small primary" data-act="lesson-done-id" data-id="' + l.id + '">Done</button>' + '<button class="btn small ghost" data-act="lesson-noshow-id" data-id="' + l.id + '">No-show</button>') +
          '<button class="btn small ghost" data-act="note-lesson" data-id="' + l.id + '">Note</button>') +
        "</div></div>";
    }).join("");
    return html + "</div>";
  }

  // The next lesson is the first thing the tutor looks for, so it gets its own block.
  function nextLessonHtml(s) {
    const next = upcoming(s.id)[0] || null;
    if (!next) {
      return '<div class="next none"><div class="next-top"><span class="lbl">Next lesson</span></div>' +
        '<div class="val">No lesson scheduled</div></div>';
    }
    const start = toDate(next.start);
    const days = Math.round((startOfDay(start) - startOfDay(new Date())) / 86400000);
    const rel = days === 0 ? "Today" : days === 1 ? "Tomorrow" : days > 1 ? "in " + days + " days" : days === -1 ? "Yesterday" : "missed";
    const weekday = start.toLocaleDateString(undefined, { weekday: "long" });
    return '<div class="next' + (days === 0 ? " today" : "") + '">' +
      '<div class="next-top"><span class="lbl">Next lesson</span><span class="chip">' + esc(rel) + "</span></div>" +
      '<div class="val">' + esc(fmtTime(start)) + "</div>" +
      '<div class="sub">' + esc(weekday + ", " + fmtDate(start)) + " · " + next.duration + " min</div>" +
      "</div>";
  }

  function cardHtml(s) {
    const c = compute(s);
    const cls = s.paused ? "paused" : "s-" + c.status;
    const badge = s.paused ? '<span class="badge paused">Paused</span>' : '<span class="badge ' + c.status + '">' + LABEL[c.status] + "</span>";
    const archivedBadge = s.archived ? '<span class="badge muted">Archived</span>' : "";
    const booked = upcoming(s.id).length;
    const groupBadges = groupsOf(s.id).map((g) => '<span class="badge group">' + esc(g.name) + "</span>").join("");
    const referrer = s.referredBy ? byId(s.referredBy) : null;
    const referredBadge = referrer ? '<span class="badge accent">Referred by ' + esc(referrer.name) + "</span>" : "";
    const account = (s.user ? '<span class="badge accent">Has account</span>' : '<span class="badge muted">No account yet</span>') + groupBadges + referredBadge + coverBadges(s);
    const unpaid = hasUnpaid(s) ? '<span class="badge soon">Not paid</span>' : "";
    const noSchedule = c.perWeek <= 0 && !(Array.isArray(s.slots) && s.slots.length);
    const groupOnly = noSchedule && groupsOf(s.id).length > 0;
    const over = !s.paused && booked > c.remaining
      ? '<p class="overbooked">' + booked + " lessons scheduled but only " + c.remaining + " left in the package.</p>"
      : "";
    const metricsHtml = noSchedule
      ? '<div class="metrics two">' +
          metric(c.remaining + " / " + s.bought, "lessons left") +
          '<div class="metric"><span class="num">' + (groupOnly ? "Group" : "No weekly times") + '</span><span class="lbl">' + (groupOnly ? "lessons come from the group" : "lessons are added one by one") + "</span></div>" +
        "</div>"
      : '<div class="metrics">' +
          metric(c.remaining + " / " + s.bought, "lessons left") +
          metric(String(c.perWeek), "per week") +
          '<div class="metric date"><span class="num">' + esc(c.finish ? fmtDateInZone(c.finish, state.timezone) : "—") + '</span><span class="lbl">' + (c.perWeek > 0 ? "runs out" : "no schedule") + "</span></div>" +
        "</div>";
    // The hint line only appears when there is something to act on.
    const hint = s.paused || c.remaining <= 0 || c.status === "due" ? '<p class="hint">' + esc(c.hint) + "</p>" : "";
    return '<article class="card ' + cls + '">' +
      '<div class="card-head"><div><h3>' + esc(s.name) + "</h3>" + (s.note ? '<p class="note">' + esc(s.note) + "</p>" : "") +
        '<div class="card-tags">' + account + "</div></div>" +
        '<div class="card-badges">' + badge + unpaid + archivedBadge + "</div></div>" +
      nextLessonHtml(s) +
      '<div class="progress" role="progressbar" aria-valuenow="' + c.pct + '" aria-valuemin="0" aria-valuemax="100"><div class="bar" style="width:' + c.pct + '%"></div></div>' +
      packageLine(s, c) +
      metricsHtml +
      hint +
      over +
      '<div class="card-actions">' + cardActionsHtml(s) + "</div></article>";
  }

  // A card shows three things: the action this student most likely needs, Details, and a menu
  // with everything else. The owner sees "New package" up front for a student who needs one.
  // A teacher sees "Lesson done" for their own students; the owner-only buttons are removed
  // from the page anyway, so the menu is left out when it would be empty.
  function cardActionsHtml(s) {
    const btn = (act, label, cls) => '<button type="button" class="btn small ' + cls + '" data-act="' + act + '" data-id="' + esc(s.id) + '">' + label + "</button>";
    const canTeach = teachesStudent(s) || groupsOf(s.id).some((g) => teachesGroup(g.id));
    const lessonDone = canTeach ? [btn("lesson-done", "Lesson done", "ghost")] : [];
    const newPackage = btn("package", "New package", "ghost");
    const adjust = btn("adjust", "Adjust", "ghost");
    const edit = btn("edit-student", "Edit", "ghost");
    const archive = btn("archive-student", "Archive", "ghost");
    let main = "";
    let rest;
    if (s.archived) {
      main = btn("restore-student", "Restore", "primary");
      rest = lessonDone.concat([newPackage, adjust, edit]);
    } else if (owner && needsPackage(s)) {
      main = btn("package", "New package", "primary");
      rest = lessonDone.concat([adjust, edit, archive]);
    } else if (canTeach) {
      main = btn("lesson-done", "Lesson done", "primary");
      rest = [newPackage, adjust, edit, archive];
    } else {
      rest = [newPackage, adjust, edit, archive];
    }
    if (!owner) rest = [];
    return main + btn("details", "Details", "") + (rest.length
      ? '<details class="cardmenu"><summary class="btn small ghost" aria-label="More actions for ' + esc(s.name) + '">\u22ef</summary>' +
        '<div class="cardmenu-list">' + rest.join("") + "</div></details>" : "");
  }

  function statusBadge(lesson) {
    if (lesson.status === "done" && lesson.lateCancel) return '<span class="badge soon">Late cancel</span>';
    if (lesson.status === "done" && lesson.noShow) return '<span class="badge soon">No-show</span>';
    if (lesson.status === "done") return '<span class="badge ok">Done</span>';
    if (lesson.status === "cancelled") return '<span class="badge muted">Cancelled</span>';
    return '<span class="badge accent">Scheduled</span>';
  }

  // A lesson that was already taken off the package before the student was set up.
  function countedBadge(lesson) {
    if (!lesson.alreadyCounted) return "";
    return '<span class="badge muted">Already counted</span>';
  }

  function requestBadge(lesson) {
    if (lesson.requestStatus === "pending") {
      const what = lesson.requestType === "cancel" ? (lesson.requestLate ? "cancel (late)" : "cancel") : "move to " + fmtDateTime(lesson.requestStart);
      return '<span class="badge pending">Request: ' + esc(what) + "</span>";
    }
    if (lesson.requestStatus === "declined") return '<span class="badge muted">Request declined</span>';
    return "";
  }

  function lessonRow(lesson) {
    const start = toDate(lesson.start);
    const s = studentOf(lesson);
    const past = start && start.getTime() < Date.now();
    const canAct = lesson.status === "scheduled";
    const mine = mayAct(lesson);
    return '<div class="row' + (past ? " past" : "") + (lesson.status === "done" ? " done" : "") + '">' +
      '<div class="time">' + esc(fmtTime(start)) + "</div>" +
      '<div class="row-main"><div class="row-title">' + esc(s ? s.name : "Unknown student") + "</div>" +
        '<div class="row-sub">' + lesson.duration + " min" + (lesson.note ? " · " + esc(lesson.note) : "") + "</div></div>" +
      statusBadge(lesson) + requestBadge(lesson) + countedBadge(lesson) +
      '<div class="row-actions">' + (!mine ? "" :
        (canAct ? '<button class="btn small primary" data-act="lesson-done-id" data-id="' + lesson.id + '">Done</button>' + '<button class="btn small ghost" data-act="lesson-noshow-id" data-id="' + lesson.id + '">No-show</button>' : "") +
        (lesson.status === "done" ? '<button class="btn small ghost" data-act="undo-done" data-id="' + lesson.id + '">Undo</button>' : "") +
        (lesson.status === "cancelled" ? '<button class="btn small ghost" data-act="restore-lesson" data-id="' + lesson.id + '">Restore</button>' : "") +
        '<button class="btn small ghost" data-act="edit-lesson" data-id="' + lesson.id + '">Edit</button>' +
        (canAct ? '<button class="btn small ghost" data-act="cancel-lesson" data-id="' + lesson.id + '">Cancel</button>' : "") +
        '<button class="btn small ghost" data-act="delete-lesson" data-id="' + lesson.id + '">Delete</button>') +
      "</div></div>";
  }

  function memberLineHtml(lesson) {
    const s = studentOf(lesson);
    const isDone = lesson.status === "done";
    const isCancelled = lesson.status === "cancelled";
    const notice = lesson.absentNotice && lesson.absentNotice.note
      ? '<span class="badge soon">Can\'t attend: ' + esc(lesson.absentNotice.note) + "</span>"
      : "";
    const badge = isDone ? statusBadge(lesson) : isCancelled ? '<span class="badge muted">Cancelled</span>' : "";
    let actions = "";
    if (!mayAct(lesson)) return '<div class="member-line' + (isDone ? " done" : "") + '"><span class="member-name">' + esc(s ? s.name : "Unknown student") + "</span>" + badge + notice + "</div>";
    if (lesson.status === "scheduled") {
      actions += '<button class="btn small primary" data-act="lesson-done-id" data-id="' + lesson.id + '">Done</button>';
      actions += '<button class="btn small ghost" data-act="lesson-noshow-id" data-id="' + lesson.id + '">No-show</button>';
      actions += '<button class="btn small ghost" data-act="cancel-lesson" data-id="' + lesson.id + '">Cancel</button>';
    }
    if (isDone) actions += '<button class="btn small ghost" data-act="undo-done" data-id="' + lesson.id + '">Undo</button>';
    if (isCancelled) actions += '<button class="btn small ghost" data-act="restore-lesson" data-id="' + lesson.id + '">Restore</button>';
    return '<div class="member-line' + (isDone ? " done" : "") + '"><span class="member-name">' + esc(s ? s.name : "Unknown student") + "</span>" +
      badge + notice + '<span class="member-actions">' + actions + "</span></div>";
  }

  // One block for the whole group lesson, with a line for each member.
  function groupBlockHtml(item) {
    const start = toDate(item.start);
    const nameOf = (l) => { const s = studentOf(l); return s ? s.name : ""; };
    const members = item.members.slice().sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
    const doneCount = members.filter((l) => l.status === "done").length;
    const cancelledCount = members.filter((l) => l.status === "cancelled").length;
    const scheduled = members.filter((l) => l.status === "scheduled").length;
    const movable = members.filter((l) => l.status !== "done").length;
    const past = start && start.getTime() < Date.now();
    const attr = ' data-group="' + esc(item.group) + '" data-start="' + esc(item.start) + '"';
    let actions = "";
    if (scheduled) actions += '<button class="btn small primary" data-act="group-done"' + attr + ">Done for all</button>";
    if (doneCount) actions += '<button class="btn small ghost" data-act="group-undo"' + attr + ">Undo all</button>";
    if (cancelledCount && !scheduled) actions += '<button class="btn small ghost" data-act="group-restore"' + attr + ">Restore lesson</button>";
    if (movable) actions += '<button class="btn small ghost" data-act="group-move"' + attr + ">Move</button>";
    actions += '<button class="btn small ghost" data-act="group-note"' + attr + ">Note</button>";
    if (scheduled) actions += '<button class="btn small ghost" data-act="group-cancel"' + attr + ">Cancel lesson</button>";
    actions += '<button class="btn small ghost" data-act="group-delete"' + attr + ">Delete</button>";
    if (!teachesGroup(item.group)) actions = "";
    return '<div class="row group-row' + (past ? " past" : "") + '">' +
      '<div class="time">' + esc(fmtTime(start)) + "</div>" +
      '<div class="row-main"><div class="row-title">' + esc(item.groupName) +
        ' <span class="badge accent">' + members.length + " " + plural(members.length, "student", "students") + "</span></div>" +
        '<div class="row-sub">' + item.duration + " min" + (item.note ? " · " + esc(item.note) : "") +
        (doneCount ? " · " + doneCount + " done" : "") + (cancelledCount ? " · " + cancelledCount + " cancelled" : "") + "</div>" +
        '<div class="group-members">' + members.map(memberLineHtml).join("") + "</div></div>" +
      '<div class="row-actions">' + actions + "</div></div>";
  }

  function lessonItemsHtml(list) {
    return displayItems(list).map((item) => (item.kind === "group" ? groupBlockHtml(item) : lessonRow(item.lesson))).join("");
  }

  function groupsTab() {
    const archivedCount = state.groups.filter((g) => g.archived).length;
    const list = state.groups.filter((g) => (state.archivedView.groups ? !!g.archived : !g.archived));
    let html = '<div class="section-head"><h2>' + (state.archivedView.groups ? "Archived groups" : "Groups") + '</h2><div class="btn-row">' +
      (archivedCount || state.archivedView.groups ? '<button class="btn ghost small" data-act="toggle-archived" data-kind="groups">' + (state.archivedView.groups ? "Show current groups" : "Archived (" + archivedCount + ")") + "</button>" : "") +
      '<button class="btn primary" data-act="add-group">+ New group</button></div></div>';
    if (!state.groupsLoaded) return html + '<div class="empty"><p>Loading groups…</p></div>';
    if (!list.length) {
      return html + '<div class="empty"><h2>No groups yet</h2>' +
        "<p>A group gives several students the same weekly lesson time. Each student keeps their own package and payment record.</p>" +
        '<button class="btn primary" data-act="add-group">+ New group</button></div>';
    }
    return html + '<div class="grid">' + list.map(groupCardHtml).join("") + "</div>";
  }

  function groupCardHtml(g) {
    const members = g.memberDetails || [];
    const next = nextGroupLesson(g.id);
    const counts = members.map((m) => Number(m.remaining || 0));
    const differ = counts.length > 1 && Math.max.apply(null, counts) !== Math.min.apply(null, counts);
    const nextHtml = next
      ? '<div class="next"><div class="next-top"><span class="lbl">Next group lesson</span></div>' +
        '<div class="val">' + esc(fmtTime(toDate(next.start))) + "</div>" +
        '<div class="sub">' + esc(dayLabel(toDate(next.start))) + " · " + next.duration + " min</div></div>"
      : '<div class="next none"><div class="next-top"><span class="lbl">Next group lesson</span></div><div class="val">No lesson scheduled</div></div>';
    const memberHtml = members.length
      ? '<div class="panel group-panel">' + members.map((m) =>
          '<div class="row"><div class="row-main"><div class="row-title">' + esc(m.name) + "</div>" +
          '<div class="row-sub">' + m.remaining + " " + plural(Number(m.remaining), "lesson", "lessons") + " left" + (m.paused ? " · paused" : "") + "</div></div>" +
          (m.unpaid && !mineOnly() ? '<span class="badge soon">Not paid</span>' : "") + "</div>").join("") + "</div>"
      : '<p class="hint">No students yet. Open Details to add someone.</p>';
    return '<article class="card group-card' + (g.paused ? " paused" : "") + '">' +
      '<div class="card-head"><div><h3>' + esc(g.name) + "</h3>" + (g.note ? '<p class="note">' + esc(g.note) + "</p>" : "") +
        '<div class="card-tags"><span class="badge accent">' + members.length + (g.maxSize ? " / " + g.maxSize : "") + " " + plural(members.length, "student", "students") + "</span>" +
        (g.paused ? '<span class="badge paused">Paused</span>' : "") +
        (g.archived ? '<span class="badge muted">Archived</span>' : "") +
        (owner && g.waiting ? '<span class="badge pending">' + g.waiting + " waiting</span>" : "") + "</div></div>" +
        '<div class="card-badges">' + (g.callUrl ? '<span class="badge ok">Call link set</span>' : '<span class="badge muted">No call link</span>') + coverBadges(g) + "</div></div>" +
      nextHtml +
      '<p class="pkg-line"><span><b>' + esc(slotText(g.slots)) + "</b></span></p>" +
      memberHtml +
      (differ ? '<p class="hint">Students have different numbers of lessons left — that is normal after absences.</p>' : "") +
      '<div class="card-actions">' +
        '<button class="btn small primary" data-act="group-details" data-id="' + g.id + '">Details</button>' +
        '<button class="btn small" data-act="group-package" data-id="' + g.id + '">New package</button>' +
        (teachesGroup(g.id) ? '<button class="btn small" data-act="group-links" data-id="' + g.id + '">Link and materials</button>' : "") +
        '<button class="btn small ghost" data-act="group-edit" data-id="' + g.id + '">Edit</button>' +
        (g.archived
          ? '<button class="btn small ghost" data-act="restore-group" data-id="' + g.id + '">Restore</button>'
          : '<button class="btn small ghost" data-act="archive-group" data-id="' + g.id + '">Archive</button>') +
      "</div></article>";
  }

  /* ---------- month calendar ---------- */

  function monthStart(date) {
    return new Date(date.getFullYear(), date.getMonth(), 1);
  }

  function dayKey(date) {
    return date.getFullYear() + "-" + (date.getMonth() + 1) + "-" + date.getDate();
  }

  function monthRange(month) {
    return {
      from: new Date(month.getFullYear(), month.getMonth(), 1 - 7),
      to: new Date(month.getFullYear(), month.getMonth() + 1, 7, 23, 59, 59, 999)
    };
  }

  let calRequest = 0;
  async function loadMonth() {
    const token = ++calRequest;
    const range = monthRange(state.calMonth);
    try {
      const list = await fetchLessonsRange(range.from, range.to);
      if (token !== calRequest || disposed) return;
      state.calLessons = list;
    } catch (e) {
      if (token !== calRequest || disposed) return;
      state.calLessons = [];
      toast("Could not load this month", "error");
    }
    render();
  }

  function findLesson(id) {
    return state.lessons.find((l) => l.id === id) || state.calLessons.find((l) => l.id === id) || null;
  }

  function lessonsOnDay(date) {
    return state.calLessons.filter((l) => {
      const d = toDate(l.start);
      return d && sameDay(d, date);
    }).sort((a, b) => toDate(a.start) - toDate(b.start));
  }

  function lessonsInMonth(month) {
    return state.calLessons.filter((l) => {
      const d = toDate(l.start);
      return d && d.getFullYear() === month.getFullYear() && d.getMonth() === month.getMonth();
    }).sort((a, b) => toDate(a.start) - toDate(b.start));
  }

  const DOW = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

  function calendarHtml() {
    const month = state.calMonth;
    const offset = (month.getDay() + 6) % 7; // weeks start on Monday
    const daysInMonth = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
    const total = Math.ceil((offset + daysInMonth) / 7) * 7;
    let html = '<div class="cal-grid">' + DOW.map((d) => '<div class="cal-dow">' + d + "</div>").join("");
    for (let i = 0; i < total; i++) {
      const date = new Date(month.getFullYear(), month.getMonth(), 1 - offset + i);
      const items = lessonsOnDay(date);
      const cls = (date.getMonth() !== month.getMonth() ? " other" : "") +
        (sameDay(date, new Date()) ? " today" : "") +
        (state.calDay === dayKey(date) ? " selected" : "");
      const dayItems = displayItems(items);
      const chips = dayItems.slice(0, 3).map((item) => {
        if (item.kind === "group") {
          const allDone = item.members.every((l) => l.status === "done");
          const allCancelled = item.members.every((l) => l.status === "cancelled");
          const st = allDone ? " done" : allCancelled ? " cancelled" : "";
          return '<span class="cal-chip group' + st + '">' + esc(fmtTime(toDate(item.start))) + ' <span class="nm">' +
            esc(item.groupName) + " (" + item.members.length + ")</span></span>";
        }
        const l = item.lesson;
        const s = studentOf(l);
        const st = l.status === "done" ? " done" : l.status === "cancelled" ? " cancelled" : "";
        return '<span class="cal-chip' + st + '">' + esc(fmtTime(toDate(l.start))) + ' <span class="nm">' + esc(s ? s.name : "—") + "</span></span>";
      }).join("");
      const more = dayItems.length > 3 ? '<span class="cal-more">+' + (dayItems.length - 3) + " more</span>" : "";
      const count = dayItems.length ? '<span class="cal-count">' + dayItems.length + "</span>" : "";
      html += '<button type="button" class="cal-cell' + cls + '" data-act="cal-day" data-date="' + dayKey(date) + '">' +
        '<span class="cal-day">' + date.getDate() + count + "</span>" + chips + more + "</button>";
    }
    return html + "</div>";
  }

  // Lessons that have already happened and are still not marked.
  function finishedLessons(items) {
    const now = Date.now();
    const list = displayItems(items);
    return list.filter((it) => (it.members || []).some((l) => l.status === "scheduled" && toDate(l.start) && toDate(l.start).getTime() <= now));
  }

  function dayDoneHtml(items, dateKey) {
    const finished = finishedLessons(items);
    const bulk = (items || []).some((l) => l.status === "done" && l.markedByDay === "day:" + dateKey);
    let html = "";
    if (finished.length) {
      html += '<div class="btn-row" style="margin-bottom:10px"><button class="btn small primary" data-act="day-done" data-date="' + esc(dateKey) + '">' +
        "Mark the " + finished.length + " finished " + plural(finished.length, "lesson", "lessons") + " as done</button></div>";
    }
    if (bulk) {
      html += '<div class="btn-row" style="margin-bottom:10px"><button class="btn small ghost" data-act="day-undo" data-date="' + esc(dateKey) + '">Put the day back</button></div>';
    }
    return html;
  }

  function dayActionsHtml(key, items) {
    const skipped = items.some((l) => l.skippedDate);
    return dayDoneHtml(items, key) + '<div class="row"><div class="btn-row">' +
      '<button class="btn small" data-act="add-lesson-day" data-date="' + key + '">+ Add lesson on this day</button>' +
      '<button class="btn small ghost" data-act="skip-date" data-date="' + key + '">No lessons for anyone on this day</button>' +
      (skipped ? '<button class="btn small ghost" data-act="restore-date" data-date="' + key + '">Put back what was skipped</button>' : "") +
      "</div></div>";
  }

  function dayPanelHtml() {
    if (!state.calDay) return "";
    const parts = state.calDay.split("-").map(Number);
    const date = new Date(parts[0], parts[1] - 1, parts[2]);
    const items = lessonsOnDay(date);
    return '<div class="panel" style="margin-top:14px"><div class="day-head">' + esc(dayLabel(date)) + "</div>" +
      (items.length
        ? lessonItemsHtml(items)
        : '<div class="row"><div class="row-main"><div class="row-sub">No lessons on this day.</div></div></div>') +
      dayActionsHtml(state.calDay, items) + "</div>";
  }

  function viewBtn(view, label) {
    return '<button class="btn' + (state.calView === view ? " primary" : "") + '" data-act="cal-view" data-view="' + view + '">' + label + "</button>";
  }

  function weekRange(start) {
    return {
      from: new Date(start.getFullYear(), start.getMonth(), start.getDate() - 1),
      to: new Date(start.getFullYear(), start.getMonth(), start.getDate() + 8, 23, 59, 59, 999)
    };
  }

  async function loadWeek() {
    const range = weekRange(state.weekStart);
    try {
      state.weekLessons = await fetchLessonsRange(range.from, range.to);
    } catch (e) {
      state.weekLessons = [];
    }
    render();
  }

  function weekHtml() {
    const days = [];
    for (let i = 0; i < 7; i++) {
      days.push(new Date(state.weekStart.getFullYear(), state.weekStart.getMonth(), state.weekStart.getDate() + i));
    }
    let html = '<div class="cal-head"><div class="cal-nav">' +
      '<button class="btn small" data-act="week-prev" aria-label="Previous week">&larr;</button>' +
      '<button class="btn small" data-act="week-next" aria-label="Next week">&rarr;</button>' +
      '<button class="btn small ghost" data-act="week-today">This week</button></div>' +
      '<div class="cal-title">' + esc(fmtDate(days[0])) + " – " + esc(fmtDate(days[6])) + "</div></div>";
    html += days.map((date) => {
      const items = state.weekLessons.filter((l) => {
        const d = toDate(l.start);
        return d && sameDay(d, date);
      }).sort((a, b) => toDate(a.start) - toDate(b.start));
      return '<div class="panel" style="margin-bottom:12px"><div class="day-head">' + esc(dayLabel(date)) + "</div>" +
        (items.length
          ? lessonItemsHtml(items)
          : '<div class="row"><div class="row-main"><div class="row-sub">No lessons.</div></div></div>') +
        dayActionsHtml(dayKey(date), items) + "</div>";
    }).join("");
    return html;
  }

  // Lessons that already happened and were never marked, so the tutor can tidy up.
  async function loadUnmarked() {
    try {
      const from = new Date(Date.now() - 60 * 86400000);
      const list = await fetchLessonsRange(from, new Date());
      state.unmarked = list.filter((l) => l.status === "scheduled")
        .sort((a, b) => toDate(b.start) - toDate(a.start));
    } catch (e) {
      state.unmarked = [];
    }
    state.unmarkedLoaded = true;
    render();
  }

  function unmarkedHtml() {
    if (!state.unmarkedLoaded || !state.unmarked.length) return "";
    let html = '<div class="section-head"><h2>Still to mark</h2></div><div class="panel unmarked-list">';
    html += state.unmarked.map((l) => {
      const s = studentOf(l);
      const when = toDate(l.start);
      const members = l.groupMembers ? l.groupMembers.length : 0;
      const title = l.group ? esc(l.groupName || "Group") : esc(s ? s.name : "Student");
      const sub = l.group
        ? esc(dayLabel(when)) + " · " + members + " " + plural(members, "student", "students")
        : esc(dayLabel(when)) + (l.note ? " · " + esc(l.note) : "");
      const actions = !mayAct(l) ? "" : l.group
        ? '<button class="btn small primary" data-act="group-done" data-group="' + esc(l.group) + '" data-start="' + esc(l.start) + '">Done for all</button>'
        : '<button class="btn small primary" data-act="lesson-done-id" data-id="' + esc(l.id) + '">Done</button>' +
          '<button class="btn small ghost" data-act="lesson-noshow-id" data-id="' + esc(l.id) + '">No-show</button>' +
          '<button class="btn small ghost" data-act="cancel-lesson" data-id="' + esc(l.id) + '">Cancel</button>';
      return '<div class="row"><div class="time">' + esc(fmtTime(when)) + "</div>" +
        '<div class="row-main"><div class="row-title">' + title + "</div>" +
        '<div class="row-sub">' + sub + "</div></div>" +
        countedBadge(l) +
        '<div class="row-actions">' + actions + "</div></div>";
    }).join("");
    html += "</div>";
    return html;
  }

  function scheduleTab() {
    const month = state.calMonth;
    let html = '<div class="section-head"><h2>Schedule</h2><div class="btn-row">' +
      viewBtn("calendar", "Calendar") + viewBtn("week", "Week") + viewBtn("list", "List") +
      '<button class="btn" data-act="add-lessons">+ Add several</button>' +
      '<button class="btn primary" data-act="add-lesson">+ Add lesson</button></div></div>';
    html += unmarkedHtml();
    if (state.calView === "week") return html + weekHtml();
    html += '<div class="cal-head"><div class="cal-nav">' +
      '<button class="btn small" data-act="cal-prev" aria-label="Previous month">&larr;</button>' +
      '<button class="btn small" data-act="cal-next" aria-label="Next month">&rarr;</button>' +
      '<button class="btn small ghost" data-act="cal-today">Today</button></div>' +
      '<div class="cal-title">' + esc(monthLabel(month)) + "</div></div>";
    if (state.calView === "calendar") return html + calendarHtml() + dayPanelHtml();

    const list = lessonsInMonth(month);
    if (!list.length) {
      return html + '<div class="empty"><h2>No lessons in ' + esc(monthLabel(month)) + "</h2><p>Add a lesson, or give a student repeating weekly times.</p>" +
        '<button class="btn primary" data-act="add-lesson">+ Add lesson</button></div>';
    }
    const groups = [];
    let current = null;
    list.forEach((lesson) => {
      const d = toDate(lesson.start);
      const key = d.toDateString();
      if (!current || current.key !== key) {
        current = { key: key, date: d, items: [] };
        groups.push(current);
      }
      current.items.push(lesson);
    });
    return html + groups.map((g) =>
      '<div class="panel" style="margin-bottom:14px"><div class="day-head">' + esc(dayLabel(g.date)) + "</div>" + lessonItemsHtml(g.items) + "</div>"
    ).join("");
  }

  /* ---------- reports, money, export ---------- */

  async function loadReport() {
    const range = monthRange(state.reportMonth);
    const m = state.reportMonth;
    const ym = m.getFullYear() + "-" + String(m.getMonth() + 1).padStart(2, "0");
    const [lessons, pay] = await Promise.all([
      fetchLessonsRange(range.from, range.to).catch(() => []),
      api("GET", "/api/pay?month=" + ym).catch(() => null)
    ]);
    state.reportLessons = lessons;
    state.pay = pay && pay.month === ym ? pay : null;
    render();
  }

  /* ---------- teacher pay ---------- */

  function payMoney(n) {
    const cur = (state.pay && state.pay.currency) || state.currency;
    const v = Number(n) || 0;
    return cur + " " + v.toLocaleString(undefined, { minimumFractionDigits: v % 1 ? 2 : 0, maximumFractionDigits: 2 });
  }

  function hoursText(minutes) {
    const h = Math.round(minutes / 6) / 10;
    return h + " " + plural(h, "hour", "hours");
  }

  function rateText(t) {
    const parts = [];
    if (t.payRate !== null && t.payRate !== undefined) parts.push(payMoney(t.payRate) + "/h");
    if (t.groupPayRate !== null && t.groupPayRate !== undefined) parts.push("groups " + payMoney(t.groupPayRate) + "/h");
    return parts.length ? parts.join(" · ") : "no rate set";
  }

  function payLinesHtml(t) {
    if (!t.lines.length) return '<p class="hint">No paid lessons this month.</p>';
    // The owner can say someone else taught a lesson (a substitute, or a mistake when marking).
    return '<table class="log"><thead><tr><th>Date</th><th>Lesson</th><th class="num">Time</th><th class="num">Pay</th>' + (owner ? "<th></th>" : "") + "</tr></thead><tbody>" +
      t.lines.map((l) => "<tr><td>" + esc(fmtDate(new Date(l.date))) + "</td><td>" + esc(l.name) + (l.group ? " (group)" : "") + (l.lateCancel ? " (late cancel)" : l.noShow ? " (no-show)" : "") +
        '</td><td class="num">' + l.minutes + " min</td><td class=\"num\">" + (l.amount === null ? "no rate" : esc(payMoney(l.amount))) + "</td>" +
        (owner ? '<td class="num"><button type="button" class="linkish" data-act="pay-change" data-uid="' + esc(t.uid) + '" data-ids="' + esc(l.lessonIds.join(",")) +
          '" data-label="' + esc(fmtDate(new Date(l.date)) + " · " + l.name + (l.group ? " (group)" : "")) + '">Change</button></td>' : "") + "</tr>").join("") +
      "</tbody></table>";
  }

  // What was recorded as paid for the month, against what the lessons now come to.
  function payoutState(t) {
    const po = t.payout;
    if (!po) return { paid: false, diff: t.amount };
    return { paid: true, diff: Math.round((t.amount - po.amount) * 100) / 100, when: po.paidAt ? fmtDate(new Date(po.paidAt)) : "" };
  }

  function payoutBadge(t) {
    const st = payoutState(t);
    if (!st.paid) return t.amount ? ' <span class="badge soon">Not paid</span>' : "";
    if (st.diff > 0) return ' <span class="badge due">Paid ' + esc(payMoney(t.payout.amount)) + " · " + esc(payMoney(st.diff)) + " more due</span>";
    if (st.diff < 0) return ' <span class="badge due">Paid ' + esc(payMoney(t.payout.amount)) + " · lessons now " + esc(payMoney(t.amount)) + "</span>";
    return ' <span class="badge ok">Paid</span>';
  }

  function payoutLine(t) {
    const st = payoutState(t);
    if (!st.paid) return "";
    return '<p class="hint" style="margin:0 12px 12px">Paid ' + esc(payMoney(t.payout.amount)) + (st.when ? " on " + esc(st.when) : "") +
      (t.payout.note ? " · " + esc(t.payout.note) : "") +
      (st.diff > 0 ? ". " + esc(payMoney(st.diff)) + " still due." : st.diff < 0 ? ". The lessons now come to " + esc(payMoney(t.amount)) + "." : ".") + "</p>";
  }

  function payMonthKey() {
    const m = state.reportMonth;
    return m.getFullYear() + "-" + String(m.getMonth() + 1).padStart(2, "0");
  }

  // One row per paid lesson, then each teacher's total and what was recorded as paid.
  function downloadPay() {
    const p = state.pay;
    if (!p) return;
    const ym = p.month;
    const kind = (l) => (l.group ? "group" : l.lateCancel ? "late-cancel" : l.noShow ? "no-show" : "lesson");
    const rows = [["Month", "Teacher", "Date", "Lesson", "Type", "Minutes", "Rate per hour", "Pay (" + p.currency + ")"]];
    p.teachers.filter((t) => t.lines.length || t.payout).forEach((t) => {
      t.lines.forEach((l) => rows.push([ym, t.name, l.date ? isoDay(new Date(l.date)) : "", l.name, kind(l), l.minutes, l.rate === null ? "" : l.rate, l.amount === null ? "no rate" : l.amount]));
      rows.push([ym, t.name, "", "Total", "total", t.minutes, "", t.amount]);
      if (t.payout) rows.push([ym, t.name, t.payout.paidAt ? isoDay(new Date(t.payout.paidAt)) : "", t.payout.note || "Recorded as paid", "paid", "", "", t.payout.amount]);
    });
    downloadCsv("pay-" + ym + ".csv", rows);
    toast("Download started");
  }

  function openMarkPaid(t) {
    const st = payoutState(t);
    const modal = openModal({
      title: (t.payout ? "Update payment to " : "Record payment to ") + t.name,
      body: '<p class="hint" style="margin-bottom:12px">' + esc(monthLabel(state.reportMonth)) + ": the lessons come to " + esc(payMoney(t.amount)) +
          (t.unpriced ? ", plus " + t.unpriced + " " + plural(t.unpriced, "lesson", "lessons") + " without a rate" : "") +
          (t.payout ? ". Already recorded: " + esc(payMoney(t.payout.amount)) + (st.when ? " on " + esc(st.when) : "") : "") +
          ". " + esc(t.name) + " gets a notification.</p>" +
        field("poAmount", "Amount paid (" + (state.pay.currency || state.currency) + ")", "number", t.amount, 'min="0" step="0.01" required') +
        field("poNote", "Note (optional, e.g. bank transfer)", "text", t.payout ? t.payout.note : "", 'maxlength="200"'),
      submitLabel: "Save",
      onSubmit: async (form) => {
        await api("POST", "/api/pay/paid", { uid: t.uid, month: payMonthKey(), amount: form.querySelector("#poAmount").value, note: form.querySelector("#poNote").value });
        toast("Payment recorded");
        modal.close();
        loadReport();
      }
    });
  }

  // Owner: every staff member's pay for the month, and lessons nobody is set for.
  // Teacher: their own pay.
  function payHtml() {
    const p = state.pay;
    if (!p) return '<div class="empty"><p>Loading pay…</p></div>';
    let html = "";
    if (!owner) {
      const t = p.teachers[0];
      if (!t) return "";
      html += '<div class="section-head" style="margin-top:8px"><h2>Your pay</h2>' +
        (t.lines.length ? '<button class="btn" data-act="pay-download">Download my pay</button>' : "") + "</div>";
      html += '<div class="stats">' +
        stat(t.lessons + t.groupLessons, plural(t.lessons + t.groupLessons, "Paid lesson", "Paid lessons"), "") +
        stat(esc(hoursText(t.minutes)), "Taught", "") +
        stat(esc(payMoney(t.amount)), "Pay for " + esc(monthLabel(state.reportMonth)), "") + "</div>";
      html += '<p class="hint">' + (t.payRate === null && t.groupPayRate === null
        ? "Your rate has not been set yet. Ask the owner."
        : "Your rate: " + esc(rateText(t)) + ".") + (t.unpriced ? " " + t.unpriced + " " + plural(t.unpriced, "lesson has", "lessons have") + " no rate yet." : "") + "</p>";
      const st = payoutState(t);
      html += st.paid
        ? '<p class="hint">Paid ' + esc(payMoney(t.payout.amount)) + (st.when ? " on " + esc(st.when) : "") + (t.payout.note ? " · " + esc(t.payout.note) : "") +
          (st.diff > 0 ? ". " + esc(payMoney(st.diff)) + " still due." : ".") + "</p>"
        : (t.amount ? '<p class="hint">Not recorded as paid yet.</p>' : "");
      return html + '<div class="panel">' + payLinesHtml(t) + "</div>";
    }
    html += profitHtml(p);
    const staffRows = p.teachers.filter((t) => t.role === "teacher" || t.lines.length || t.payout);
    html += '<div class="section-head" style="margin-top:24px"><h2>Teacher pay</h2>' +
      (staffRows.some((t) => t.lines.length || t.payout) ? '<button class="btn" data-act="pay-download">Download pay</button>' : "") + "</div>";
    html += staffRows.length
      ? '<div class="panel">' + staffRows.map((t) =>
          '<details class="payrow"><summary><div class="row"><div class="row-main"><div class="row-title">' + esc(t.name) + (t.self ? " (you)" : "") + "</div>" +
          '<div class="row-sub">' + (t.lessons + t.groupLessons) + " " + plural(t.lessons + t.groupLessons, "lesson", "lessons") +
            (t.groupLessons ? " (" + t.groupLessons + " group)" : "") + " · " + esc(hoursText(t.minutes)) + " · " + esc(rateText(t)) + "</div></div>" +
          '<div class="row-actions"><b>' + (t.self && t.payRate === null && t.groupPayRate === null ? "—" : esc(payMoney(t.amount))) + "</b>" +
            (t.unpriced && !t.self ? ' <span class="badge soon">' + t.unpriced + " without rate</span>" : "") + (t.self ? "" : payoutBadge(t)) + "</div></div></summary>" +
          payLinesHtml(t) + (t.self ? "" : payoutLine(t) +
            '<div class="row-actions" style="margin:0 12px 12px">' +
            '<button type="button" class="btn small primary" data-act="pay-mark" data-uid="' + esc(t.uid) + '">' + (t.payout ? "Update payment" : "Record payment") + "</button>" +
            (t.payout ? ' <button type="button" class="btn small" data-act="pay-unmark" data-uid="' + esc(t.uid) + '">Undo payment</button>' : "") + "</div>") +
          "</details>").join("") + "</div>"
      : '<div class="empty"><p>No teachers yet. Add one in Settings, then set their rates there.</p></div>';
    if (p.unassigned.length) {
      const options = state.staff.map((t) => '<option value="' + esc(t.uid) + '">' + esc((t.name || t.email) + (t.self ? " (you)" : "")) + "</option>").join("");
      html += '<div class="section-head" style="margin-top:16px"><h2>Who taught these?</h2></div>' +
        '<p class="hint">These lessons were marked done by you for a student with more than one teacher, so nobody is paid for them yet.</p>' +
        '<div class="panel">' + p.unassigned.map((u) =>
          '<div class="row"><div class="row-main"><div class="row-title">' + esc(u.name) + (u.group ? " (group)" : "") + "</div>" +
          '<div class="row-sub">' + esc(fmtDate(new Date(u.date))) + " · " + u.minutes + " min</div></div>" +
          '<div class="row-actions"><select aria-label="Who taught">' + options + "</select>" +
          '<button type="button" class="btn small primary" data-act="pay-assign" data-ids="' + esc(u.lessonIds.join(",")) + '">Save</button></div></div>').join("") +
        "</div>";
    }
    return html;
  }

  // Owner: what the month's lessons earned, what the teachers cost, and the difference,
  // overall and per teacher. Cash in (packages paid this month) is shown alongside.
  function profitHtml(p) {
    const f = p.profit;
    if (!f) return "";
    let html = '<div class="section-head" style="margin-top:24px"><h2>Profit</h2></div>';
    html += '<div class="stats">' +
      stat(esc(payMoney(f.earned)), "Earned from lessons used", "") +
      stat(esc(payMoney(f.pay)), "Teacher pay", "") +
      stat(esc(payMoney(f.profit)), "Profit", f.profit < 0 ? "warn" : "") +
      stat(esc(payMoney(f.cashIn)), "Cash in (packages paid)", "") + "</div>";
    const rows = f.byTeacher.filter((t) => t.earned || t.pay);
    if (rows.length) {
      html += '<div class="panel"><table class="log"><thead><tr><th>Teacher</th><th class="num">Earned</th><th class="num">Pay</th><th class="num">Profit</th></tr></thead><tbody>' +
        rows.map((t) => "<tr><td>" + esc(t.name) + (t.self ? " (you)" : "") + '</td><td class="num">' + esc(payMoney(t.earned)) + '</td><td class="num">' +
          esc(payMoney(t.pay)) + '</td><td class="num">' + esc(payMoney(t.profit)) + "</td></tr>").join("") +
        (f.unassignedEarned ? '<tr><td>Not decided yet (see below)</td><td class="num">' + esc(payMoney(f.unassignedEarned)) + '</td><td class="num">—</td><td class="num">—</td></tr>' : "") +
        "</tbody></table></div>";
    }
    html += '<p class="hint">Earned is an estimate: each lesson used (done, no-show or late cancel) is valued at the student\'s price per lesson from their latest package before it, paid yet or not. ' +
      "Free packages are left out. Cash in is what was paid this month, which can be for lessons in other months." +
      (f.unpricedLessons ? " " + f.unpricedLessons + " " + plural(f.unpricedLessons, "lesson has", "lessons have") + " no package price, so " + (f.unpricedLessons === 1 ? "it counts" : "they count") + " as 0." : "") + "</p>";
    return html;
  }

  function openPayRates(t) {
    const val = (v) => (v === null || v === undefined ? "" : v);
    const modal = openModal({
      title: "Pay rates for " + (t.name || t.email),
      body: '<p class="hint" style="margin-bottom:12px">Per hour, in ' + esc(state.currency) + ". A 45-minute lesson pays three quarters of the rate. " +
          "A group lesson is paid once at the group rate, however many students it has. A new rate applies from now; lessons already taught keep the old one.</p>" +
        '<div class="row2">' + field("prRate", "Individual lessons, per hour", "number", val(t.payRate), 'min="0" step="0.01"') +
        field("prGroup", "Group lessons, per hour", "number", val(t.groupPayRate), 'min="0" step="0.01"') + "</div>",
      submitLabel: "Save rates",
      onSubmit: async (form) => {
        await api("POST", "/api/tutors/" + t.uid + "/pay", {
          rate: form.querySelector("#prRate").value,
          groupRate: form.querySelector("#prGroup").value
        });
        toast("Rates saved");
        modal.close();
        openSettings();
        if (state.tab === "reports") loadReport();
      }
    });
  }

  function paymentsHtml(onlyStudentId) {
    if (!state.moneyLoaded) return '<div class="empty"><p>Loading payments…</p></div>';
    const list = state.payments.filter((p) => !onlyStudentId || p.student === onlyStudentId);
    if (!list.length) {
      return '<div class="empty"><p>No packages recorded yet. A payment row appears whenever you add a package.</p></div>';
    }
    const sorted = list.slice().sort((a, b) => {
      if (a.paid !== b.paid) return a.paid ? 1 : -1;
      return toDate(b.created) - toDate(a.created);
    });
    return '<div class="panel">' + sorted.map((p) => {
      const s = byId(p.student);
      const added = toDate(p.created);
      const paidAt = toDate(p.paidAt);
      return '<div class="row"><div class="row-main"><div class="row-title">' + esc(s ? s.name : "Removed student") + " — " +
        (Number(p.size) > 0 ? p.size + " " + plural(Number(p.size), "lesson", "lessons") : "Payment") + "</div>" +
        '<div class="row-sub">' + esc(money(p.amount)) + (p.note ? " · " + esc(p.note) : "") + " · added " + esc(added ? fmtDate(added) : "") +
        (p.paid && paidAt ? " · paid " + esc(fmtDate(paidAt)) : "") + "</div></div>" +
        (p.paid ? '<span class="badge ok">Paid</span>' : '<span class="badge due">Not paid</span>') +
        '<div class="row-actions">' +
          '<button type="button" class="btn small ' + (p.paid ? "ghost" : "primary") + '" data-act="toggle-paid" data-id="' + p.id + '" data-paid="' + (p.paid ? "0" : "1") + '">' + (p.paid ? "Mark unpaid" : "Mark paid") + "</button>" +
          '<button type="button" class="btn small ghost" data-act="edit-payment" data-id="' + p.id + '">Edit</button>' +
        "</div></div>";
    }).join("") + "</div>";
  }

  // A dialog is not redrawn with the page, so its payment rows are refreshed by hand.
  function refreshPaymentsInDialogs() {
    document.querySelectorAll("dialog[open] [data-pay-box]").forEach((box) => {
      box.innerHTML = paymentsHtml(box.getAttribute("data-pay-box"));
    });
  }

  // The students who still owe money, with the amount each of them owes.
  function moneyToCollectHtml() {
    if (!state.moneyLoaded) return "";
    const unpaid = state.payments.filter((p) => !p.paid);
    if (!unpaid.length) return '<div class="empty"><p>Every package has been paid.</p></div>';
    const rows = new Map();
    unpaid.forEach((p) => {
      const key = p.student || "none";
      const row = rows.get(key) || { total: 0, packages: 0, payments: 0, first: p.id };
      row.total += Number(p.amount) || 0;
      if (Number(p.size) > 0) row.packages += 1; else row.payments += 1;
      rows.set(key, row);
    });
    let html = '<div class="panel">';
    Array.from(rows.entries()).forEach(([studentId, row]) => {
      const s = byId(studentId);
      html += '<div class="row"><div class="row-main"><div class="row-title">' + esc(s ? s.name : "Removed student") + "</div>" +
        '<div class="row-sub">' + (row.packages ? row.packages + " " + plural(row.packages, "package", "packages") : "") +
        (row.packages && row.payments ? " · " : "") +
        (row.payments ? row.payments + " " + plural(row.payments, "payment", "payments") : "") +
        " · " + esc(money(row.total)) + "</div></div>" +
        '<div class="row-actions"><button class="btn small primary" data-act="pay-all" data-id="' + esc(studentId) + '">Mark paid</button>' +
        '<button class="btn small ghost" data-act="edit-payment" data-id="' + esc(row.first) + '">Edit</button></div></div>';
    });
    html += "</div>";
    return html;
  }

  function reportsTab() {
    const month = state.reportMonth;
    const inMonth = state.reportLessons.filter((l) => {
      const d = toDate(l.start);
      return d && d.getFullYear() === month.getFullYear() && d.getMonth() === month.getMonth();
    });
    const rows = state.students.map((s) => {
      const mine = inMonth.filter((l) => l.student === s.id);
      return {
        name: s.name,
        groups: groupsOf(s.id).map((g) => g.name).join(", "),
        done: mine.filter((l) => l.status === "done" && !l.noShow).length,
        noShow: mine.filter((l) => l.status === "done" && l.noShow && !l.lateCancel).length,
        late: mine.filter((l) => l.status === "done" && l.lateCancel).length,
        cancelled: mine.filter((l) => l.status === "cancelled").length,
        scheduled: mine.filter((l) => l.status === "scheduled").length,
        missed: mine.filter((l) => l.status === "scheduled" && toDate(l.start) && toDate(l.start).getTime() < Date.now()).length
      };
    }).filter((r) => r.done || r.noShow || r.late || r.cancelled || r.scheduled || r.missed).sort((a, b) => a.name.localeCompare(b.name));
    const totalDone = rows.reduce((n, r) => n + r.done, 0);
    const totalCancelled = rows.reduce((n, r) => n + r.cancelled, 0);

    const nextMonth = new Date(month.getFullYear(), month.getMonth() + 1, 1);
    const income = state.payments
      .filter((p) => p.paid && p.paidAt && toDate(p.paidAt) >= month && toDate(p.paidAt) < nextMonth)
      .reduce((n, p) => n + (Number(p.amount) || 0), 0);
    const unpaid = state.payments.filter((p) => !p.paid);
    const unpaidTotal = unpaid.reduce((n, p) => n + (Number(p.amount) || 0), 0);
    const anyPrice = state.payments.some((p) => Number(p.amount) > 0);

    // The tab is called Money, so it opens with what is owed, then the month's report, then every payment.
    let html = "";
    if (owner) {
      html += '<div class="section-head"><h2>Money to collect</h2><div class="btn-row">' +
        '<button class="btn" data-act="export" data-kind="payments">Download payments</button></div></div>';
      html += moneyToCollectHtml();
    }

    html += '<div class="section-head" style="margin-top:24px"><h2>Monthly report</h2><div class="btn-row">' +
      '<button class="btn" data-act="export" data-kind="lessons">Download lessons</button>' +
      '<button class="btn" data-act="export" data-kind="history">Download package history</button></div></div>';
    html += '<div class="cal-head"><div class="cal-nav">' +
      '<button class="btn small" data-act="report-prev" aria-label="Previous month">&larr;</button>' +
      '<button class="btn small" data-act="report-next" aria-label="Next month">&rarr;</button>' +
      '<button class="btn small ghost" data-act="report-today">This month</button></div>' +
      '<div class="cal-title">' + esc(monthLabel(month)) + "</div></div>";
    html += '<div class="stats">' +
      stat(totalDone, plural(totalDone, "Lesson taught", "Lessons taught"), "") +
      stat(totalCancelled, plural(totalCancelled, "Lesson cancelled", "Lessons cancelled"), "") +
      (!owner ? "" : stat(state.moneyLoaded ? (anyPrice ? money(income) : "No prices yet") : "…", "Paid in " + esc(monthLabel(month)), "") +
      stat(state.moneyLoaded ? (anyPrice ? money(unpaidTotal) : (unpaid.length ? "No prices yet" : "All paid")) : "…", plural(unpaid.length, "Package not paid", "Packages not paid"), unpaid.length ? "warn" : "")) +
      "</div>";

    html += payHtml();

    html += '<div class="section-head" style="margin-top:8px"><h2>Lessons in ' + esc(monthLabel(month)) + "</h2></div>";
    html += rows.length
      ? '<div class="panel"><table class="log"><thead><tr><th>Student</th><th>Group</th><th class="num">Taught</th><th class="num">No-show</th><th class="num">Late cancel</th><th class="num">Cancelled</th><th class="num">Not marked</th><th class="num">Still scheduled</th></tr></thead><tbody>' +
        rows.map((r) => "<tr><td>" + esc(r.name) + "</td><td>" + esc(r.groups) + '</td><td class="num">' + r.done + '</td><td class="num">' + r.noShow + '</td><td class="num">' + r.late + '</td><td class="num">' + r.cancelled + '</td><td class="num">' + r.missed + '</td><td class="num">' + r.scheduled + "</td></tr>").join("") +
        "</tbody></table></div>"
      : '<div class="empty"><p>No lessons in this month.</p></div>';

    if (owner) html += '<div class="section-head" style="margin-top:20px"><h2>Payments</h2></div>' + paymentsHtml("");
    return html;
  }

  function isoDay(d) {
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  }

  function isoTime(d) {
    return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
  }

  function csvCell(value) {
    const s = String(value == null ? "" : value);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  function downloadCsv(name, rows) {
    const csv = rows.map((r) => r.map(csvCell).join(",")).join("\r\n");
    const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }

  async function exportCsv(kind) {
    const data = await api("GET", "/api/export");
    const nameOf = (id) => {
      const s = data.students.find((x) => x.id === id);
      return s ? s.name : "";
    };
    if (kind === "history") {
      const rows = [["Date", "Student", "Change", "Lessons changed", "Lessons left after", "Note"]];
      data.history.forEach((h) => {
        const d = toDate(h.created);
        rows.push([d ? isoDay(d) : "", nameOf(h.student), LOG_LABEL[h.type] || h.type, h.delta, h.after, h.note || ""]);
      });
      downloadCsv("package-history.csv", rows);
    } else if (kind === "payments") {
      const rows = [["Date added", "Student", "Lessons", "Amount", "Currency", "Paid", "Paid on", "Note"]];
      data.payments.forEach((p) => {
        const added = toDate(p.created);
        const paidAt = toDate(p.paidAt);
        rows.push([added ? isoDay(added) : "", nameOf(p.student), p.size, p.amount, state.currency, p.paid ? "yes" : "no", paidAt ? isoDay(paidAt) : "", p.note || ""]);
      });
      downloadCsv("payments.csv", rows);
    } else {
      const rows = [["Date", "Time", "Student", "Group", "Minutes", "Status", "Added from", "Note"]];
      data.lessons.forEach((l) => {
        const d = toDate(l.start);
        const from = l.source === "group" ? "group" : l.source === "weekly" ? "weekly times" : "single date";
        rows.push([d ? isoDay(d) : "", d ? isoTime(d) : "", nameOf(l.student), l.groupName || "", l.duration, l.status === "done" && l.lateCancel ? "late-cancel" : l.status === "done" && l.noShow ? "no-show" : l.status, from, l.note || ""]);
      });
      downloadCsv("lessons.csv", rows);
    }
    toast("Download started");
  }

  async function loadReferrals() {
    try {
      const res = await api("GET", "/api/referrals");
      state.referrals = res.referrals || [];
    } catch (e) {
      state.referrals = [];
    }
    render();
  }


  /* ---------- time off ---------- */

  async function loadTimeOff() {
    try {
      const res = await api("GET", "/api/time-off");
      state.timeOff = res.items || [];
    } catch (e) {
      state.timeOff = [];
    }
    render();
  }

  // Owner: requests to answer, and approved time off with lessons nobody covers yet.
  // Teacher: their own requests still waiting.
  function timeOffWaiting() {
    return state.timeOff.filter((t) => t.status === "pending" || (owner && t.status === "approved" && t.uncovered > 0));
  }

  function dayText(day) {
    return fmtDate(new Date(day + "T12:00:00"));
  }

  function timeOffDaysText(t) {
    return t.firstDay === t.lastDay ? dayText(t.firstDay) : dayText(t.firstDay) + " – " + dayText(t.lastDay);
  }

  function timeOffRowHtml(t) {
    const ended = new Date(t.until).getTime() <= Date.now();
    const badge = t.status === "pending" ? '<span class="badge pending">Waiting for approval</span>'
      : t.status === "approved" ? '<span class="badge ok">Approved</span>'
      : t.status === "declined" ? '<span class="badge muted">Declined</span>'
      : '<span class="badge muted">Cancelled</span>';
    let lessons = "";
    if (typeof t.lessons === "number") {
      if (!t.lessons) lessons = "No lessons in these days";
      else if (!t.uncovered) lessons = "All " + t.lessons + " " + plural(t.lessons, "lesson", "lessons") + " covered";
      else lessons = t.uncovered + " of " + t.lessons + " " + plural(t.lessons, "lesson", "lessons") + " not covered";
    }
    let html = '<div class="row timeoff"><div class="row-main"><div class="row-title">' + (owner ? esc(t.name) + " · " : "") + esc(timeOffDaysText(t)) + " " + badge + "</div>" +
      '<div class="row-sub">' + [t.note ? "\u201c" + esc(t.note) + "\u201d" : "", lessons ? (t.uncovered ? '<b class="warn-text">' + esc(lessons) + "</b>" : esc(lessons)) : "",
        t.coverName ? "Cover: " + esc(t.coverName) : ""].filter(Boolean).join(" \u00b7 ") + "</div>";
    if (owner && t.status === "approved" && !ended && t.uncovered && t.uncoveredLessons && t.uncoveredLessons.length) {
      html += '<details class="timeoff-lessons"><summary>Show the lessons</summary><ul>' + t.uncoveredLessons.map((l) =>
        "<li>" + esc(fmtDateTime(l.start)) + " · " + esc(l.name) + (l.group ? " (group)" : "") + "</li>").join("") +
        (t.uncovered > t.uncoveredLessons.length ? "<li>…</li>" : "") + "</ul></details>";
    }
    if (owner && (t.status === "approved" || t.status === "pending") && !ended && t.uncovered && t.suggestions && t.suggestions.length) {
      const label = (x) => x.name + (x.role === "tutor" ? " (owner)" : "") + " — " +
        (x.away ? "also away" : x.clashes ? x.clashes + " " + plural(x.clashes, "clash", "clashes") : "free at those times") + " · " + x.load + " own " + plural(x.load, "lesson", "lessons");
      html += '<div class="timeoff-cover"><label class="hint">Suggested cover, best first' + (t.status === "pending" ? " (approve first to set it)" : "") + "</label>" +
        '<div class="row-actions"><select aria-label="Who covers" data-timeoff-by="' + esc(t.id) + '">' +
        t.suggestions.map((x) => '<option value="' + esc(x.uid) + '">' + esc(label(x)) + "</option>").join("") + "</select>" +
        (t.status === "approved" ? '<button type="button" class="btn small primary" data-act="timeoff-cover" data-id="' + esc(t.id) + '">' + (t.coverBy ? "Add this cover" : "Set as cover") + "</button>" : "") +
        "</div></div>";
    }
    html += "</div><div class=\"row-actions\">";
    if (t.status === "pending" && owner) {
      html += '<button class="btn small primary" data-act="timeoff-approve" data-id="' + esc(t.id) + '">Approve</button>' +
        '<button class="btn small ghost" data-act="timeoff-decline" data-id="' + esc(t.id) + '">Decline</button>';
    } else if (t.status === "pending") {
      html += '<button class="btn small ghost" data-act="timeoff-withdraw" data-id="' + esc(t.id) + '">Withdraw</button>';
    } else if (owner && t.status === "approved" && !ended) {
      html += '<button class="btn small ghost" data-act="timeoff-cancel" data-id="' + esc(t.id) + '">Cancel time off</button>';
    }
    return html + "</div></div>";
  }

  function timeOffHtml() {
    let html = '<div class="section-head"><h2>Time off</h2><button class="btn" data-act="timeoff-add">' + (owner ? "Add time off" : "Ask for time off") + "</button></div>";
    if (!state.timeOff.length) {
      return html + '<div class="empty"><p>' + (owner
        ? "When a teacher asks for days off, it appears here with the lessons it affects and who could cover. You can also add time off yourself."
        : "Ask here for days you cannot teach. The owner approves it and arranges cover for your lessons.") + "</p></div>";
    }
    return html + '<div class="panel">' + state.timeOff.map(timeOffRowHtml).join("") + "</div>" +
      (owner ? '<p class="hint">Cover is set for all the teacher\'s students and groups for exactly those days. Nothing is cancelled or moved for you: lessons nobody covers stay on the schedule.</p>' : "");
  }

  function openTimeOff() {
    const today = new Date();
    const iso = (d) => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
    const who = owner ? '<div class="field"><label for="toWho">Who</label><select id="toWho" required><option value="">Choose who is away</option>' +
      state.staff.map((t) => '<option value="' + esc(t.uid) + '">' + esc((t.name || t.email) + (t.self ? " (you)" : "")) + "</option>").join("") + "</select></div>" : "";
    const modal = openModal({
      title: owner ? "Add time off" : "Ask for time off",
      body: '<p class="hint" style="margin-bottom:12px">' + (owner ? "Approved straight away. Then choose who covers in the Inbox." : "The owner is notified and approves it. Your lessons stay on the schedule until cover is arranged.") + "</p>" +
        who + '<div class="row2">' + field("toFirst", "First day off", "date", iso(today), 'required min="' + iso(today) + '"') +
        field("toLast", "Last day off", "date", iso(today), 'required min="' + iso(today) + '"') + "</div>" +
        field("toNote", "Reason (optional)", "text", "", 'maxlength="200"'),
      submitLabel: owner ? "Add" : "Send request",
      onSubmit: async (form) => {
        const body = { firstDay: form.querySelector("#toFirst").value, lastDay: form.querySelector("#toLast").value, note: form.querySelector("#toNote").value };
        if (owner) body.uid = form.querySelector("#toWho").value;
        await api("POST", "/api/time-off", body);
        toast(owner ? "Time off added" : "Request sent");
        modal.close();
        loadTimeOff();
      }
    });
    const first = modal.dialog.querySelector("#toFirst");
    const last = modal.dialog.querySelector("#toLast");
    if (first && last) first.addEventListener("change", () => { if (last.value < first.value) last.value = first.value; last.min = first.value; });
  }

  // The Inbox: what is waiting for an answer. Lesson requests first, because they need a decision.
  function requestsTab(pending) {
    const messages = state.notifications.filter((n) => n.type === "message");
    let html = timeOffHtml();
    html += '<div class="section-head" style="margin-top:20px"><h2>Lesson requests</h2></div>';
    if (!pending.length) {
      html += '<div class="empty"><h2>No open requests</h2><p>When a student asks to move or cancel a lesson, it appears here for you to approve.</p></div>';
    } else {
      html += '<div class="panel">' + pending.map((lesson) => {
        const s = studentOf(lesson);
        const late = lesson.requestType === "cancel" && lesson.requestLate;
        const what = lesson.requestType === "cancel"
          ? (late ? "Cancel this lesson — asked less than " + state.lateCancelHours + " h before, so it counts as used" : "Cancel this lesson")
          : "Move to " + fmtDateTime(lesson.requestStart);
        return '<div class="row"><div class="row-main"><div class="row-title">' + esc(s ? s.name : "Student") + "</div>" +
          '<div class="row-sub">Currently ' + esc(fmtDateTime(lesson.start)) + " \u00b7 " + esc(what) +
          (lesson.requestNote ? " \u00b7 \u201c" + esc(lesson.requestNote) + "\u201d" : "") + "</div></div>" +
          '<div class="row-actions">' + (!mayAct(lesson) ? '<span class="badge muted">For their teacher</span>' :
            '<button class="btn small primary" data-act="approve" data-id="' + lesson.id + '">' + (late ? "Approve (counts)" : "Approve") + "</button>" +
            (late ? '<button class="btn small ghost" data-act="approve-waive" data-id="' + lesson.id + '">Waive: keep credit</button>' : "") +
            '<button class="btn small ghost" data-act="decline" data-id="' + lesson.id + '">Decline</button>') +
          "</div></div>";
      }).join("") + "</div>";
    }

    html += '<div class="section-head" style="margin-top:20px"><h2>Messages from students</h2></div>';
    if (!messages.length) {
      return html + '<div class="empty"><p>No messages yet. A student can write to you from their own page.</p></div>';
    }
    return html + '<div class="panel">' + messages.slice(0, 20).map((n) => {
      const meta = n.meta || {};
      const fresh = !n.read;
      const mayReply = meta.studentId && teachesStudent(byId(meta.studentId));
      return '<div class="row' + (fresh ? " unread" : "") + '"><div class="row-main"><div class="row-title">' + esc(n.title) +
          (fresh ? ' <span class="badge accent">New</span>' : "") + "</div>" +
        (n.body ? '<div class="row-sub">' + esc(n.body) + "</div>" : "") +
        '<div class="row-sub">' + esc(fmtRelative(n.created)) + "</div></div>" +
        '<div class="row-actions">' +
          (mayReply ? '<button class="btn small primary" data-act="reply-message" data-id="' + esc(meta.studentId) + '" data-notif="' + esc(n.id) + '">Reply</button>' : "") +
          (fresh ? '<button class="btn small ghost" data-act="mark-read" data-notif="' + esc(n.id) + '">Mark read</button>' : "") +
        "</div></div>";
    }).join("") + "</div>";
  }

  /* ---------- dialogs ---------- */

  function slotRowHtml(slot) {
    const day = slot ? Number(slot.day) : 1;
    const time = slot ? slot.time : "17:00";
    const duration = slot ? Number(slot.duration) || 60 : 60;
    return '<div class="slot-row">' +
      '<select data-slot-day aria-label="Day">' + DAY_NAMES.map((n, i) => '<option value="' + i + '"' + (i === day ? " selected" : "") + ">" + n + "</option>").join("") + "</select>" +
      '<input type="time" data-slot-time value="' + esc(time) + '" aria-label="Time">' +
      '<input type="number" data-slot-duration min="10" max="240" step="5" value="' + duration + '" aria-label="Minutes">' +
      '<button type="button" class="btn small ghost" data-remove-slot aria-label="Remove slot">&times;</button>' +
    "</div>";
  }

  function readSlots(form) {
    return Array.from(form.querySelectorAll(".slot-row")).map((row) => ({
      day: Number(row.querySelector("[data-slot-day]").value),
      time: row.querySelector("[data-slot-time]").value,
      duration: Number(row.querySelector("[data-slot-duration]").value) || 60
    })).filter((s) => s.time);
  }

  function field(id, label, type, value, extra, help) {
    return '<div class="field"><label for="' + id + '">' + esc(label) + "</label>" +
      '<input id="' + id + '" type="' + type + '" value="' + esc(value == null ? "" : value) + '" ' + (extra || "") + ">" +
      (help ? '<div class="help">' + esc(help) + "</div>" : "") + "</div>";
  }

  // opts.prefill fills a new student's form (e.g. from a waiting-list enquiry); opts.onCreated
  // gets the new student once saved.
  function openStudentForm(student, opts) {
    opts = opts || {};
    const s = student || Object.assign({ name: "", note: "", bought: 10, remaining: 10, perWeek: 1, threshold: 2, paused: false, slots: [], inviteEmail: "" }, opts.prefill || {});
    const body =
      field("fName", "Student name", "text", s.name, 'maxlength="120" required') +
      '<div class="row2">' +
        field("fBought", "Lessons bought", "number", s.bought, 'min="1" step="1"') +
        field("fRemaining", "Lessons left", "number", s.remaining, 'min="0" step="1"') +
      "</div>" +
      '<div class="row2">' +
        field("fPerWeek", "Lessons per week", "number", s.perWeek, 'min="0" step="0.5"') +
        field("fThreshold", "Alert at lessons left", "number", s.threshold, 'min="0" step="1"', "Flag when this many or fewer remain") +
      "</div>" +
      '<div class="field"><label>Repeating every week</label><div id="slots">' +
        (Array.isArray(s.slots) ? s.slots : []).map(slotRowHtml).join("") +
      '</div><button type="button" class="btn small ghost" data-add-slot>+ Add weekly time</button>' +
      '<div class="help">Each row means every week: “Thursday 20:00” creates a lesson every Thursday at 20:00, for as long as there are lessons left. If this student\'s days change from week to week, leave this empty and add each lesson on its own date in the Schedule tab.</div></div>' +
      '<div class="row2">' +
        field("fPhone", "Phone (optional)", "tel", s.phone || "", 'maxlength="40"') +
        field("fEmail", "Student email (optional)", "email", s.inviteEmail || "", "", "Pre-filled when they use their invite link") +
      "</div>" +
      (student ? "" :
        '<div class="row2">' +
          field("fPrice", "Package price (optional)", "number", "", 'min="0" step="0.01" placeholder="e.g. 600"') +
          '<div class="field"><label for="fPaid">Payment</label><select id="fPaid"><option value="0">Not paid yet</option><option value="1">Already paid</option></select></div>' +
        "</div>") +
      '<div class="field"><label for="fNote">Notes</label><textarea id="fNote" maxlength="300">' + esc(s.note || "") + "</textarea></div>" +
      '<label class="check"><input type="checkbox" id="fPaused"' + (s.paused ? " checked" : "") + "> <span>Paused — no new lessons are booked, and the student is told their lessons are on hold</span></label>" +
      teacherPickerHtml("Teachers", s.teachers, "A teacher sees only the students they are chosen for. With nobody chosen, only you teach this student.");

    const modal = openModal({
      title: student ? "Edit " + student.name : "Add student",
      body: body,
      submitLabel: student ? "Save changes" : "Add student",
      wide: true,
      onSubmit: async (form) => {
        const slots = readSlots(form);
        const seen = {};
        for (const sl of slots) {
          const key = sl.day + "|" + sl.time;
          if (seen[key]) {
            throw new Error("You have " + DAY_NAMES[sl.day] + " at " + sl.time + " twice. Remove one row — for a lesson on a particular date, add it in the Schedule tab instead.");
          }
          seen[key] = true;
        }
        const payload = {
          name: form.querySelector("#fName").value.trim(),
          bought: Number(form.querySelector("#fBought").value),
          remaining: Number(form.querySelector("#fRemaining").value),
          perWeek: Number(form.querySelector("#fPerWeek").value),
          threshold: Number(form.querySelector("#fThreshold").value),
          note: form.querySelector("#fNote").value.trim(),
          phone: form.querySelector("#fPhone").value.trim(),
          inviteEmail: form.querySelector("#fEmail").value.trim(),
          paused: form.querySelector("#fPaused").checked,
          slots: slots
        };
        const teachers = readTeacherPicker(form);
        if (teachers !== undefined) payload.teachers = teachers;
        if (student) {
          // The counts as they were when the form opened. If the tutor did not change
          // them, the server keeps the stored counts, so a lesson marked done while
          // the form was open is not undone by saving.
          payload.remainingBefore = Number(s.remaining);
          payload.boughtBefore = Number(s.bought);
          // Only what the tutor changed is sent. The server keeps every field that is
          // left out, so two tutors editing different fields of the same student at
          // the same time do not undo each other's change.
          const text = (v) => String(v == null ? "" : v).trim();
          ["name", "note", "phone"].forEach((k) => { if (text(payload[k]) === text(s[k])) delete payload[k]; });
          // The server stores the email in lower case.
          if (text(payload.inviteEmail).toLowerCase() === text(s.inviteEmail).toLowerCase()) delete payload.inviteEmail;
          ["perWeek", "threshold"].forEach((k) => { if (Number(payload[k]) === Number(s[k] || 0)) delete payload[k]; });
          if (!!payload.paused === !!s.paused) delete payload.paused;
          const slotKey = (list) => JSON.stringify((list || []).map((x) => ({ day: Number(x.day), time: x.time, duration: Number(x.duration) || 60 })));
          if (slotKey(payload.slots) === slotKey(s.slots)) delete payload.slots;
        }
        if (!student) {
          payload.amount = form.querySelector("#fPrice").value;
          payload.paid = form.querySelector("#fPaid").value === "1";
        }
        if (student) {
          const before = JSON.stringify((student.slots || []).map((x) => ({ day: Number(x.day), time: x.time, duration: Number(x.duration) || 60 })));
          const after = JSON.stringify(slots.map((x) => ({ day: x.day, time: x.time, duration: x.duration })));
          if (before !== after) {
            const submit = form.querySelector('button[type="submit"]');
            if (!confirmAction("Changing the weekly times replaces the lessons created from them. Lessons you added on specific dates are kept. Continue?")) {
              if (submit) submit.disabled = false;
              return;
            }
          }
          const res = await sendWithClash((allowClash) => api("PATCH", "/api/students/" + student.id, Object.assign({ allowClash: allowClash }, payload)));
          if (!res) return;
        } else {
          const res = await sendWithClash((allowClash) => api("POST", "/api/students", Object.assign({ allowClash: allowClash }, payload)));
          if (!res) return;
          loadMoney();
          if (opts.onCreated) {
            modal.close();
            await opts.onCreated(res.student);
            load();
            return;
          }
        }
        toast(student ? "Saved" : "Student added");
        modal.close();
        load();
      }
    });

    modal.dialog.addEventListener("click", (e) => {
      if (e.target.closest("[data-add-slot]")) {
        modal.form.querySelector("#slots").insertAdjacentHTML("beforeend", slotRowHtml(null));
      } else if (e.target.closest("[data-remove-slot]")) {
        e.target.closest(".slot-row").remove();
      }
    });
  }

  function openResetPassword(s) {
    const modal = openModal({
      title: "New password for " + s.name,
      body: '<p class="hint" style="margin-bottom:12px">This replaces the password ' + esc(s.name) + " uses to sign in. Tell them the new one — they can change it themselves later with “Forgot your password?”.</p>" +
        field("rPassword", "New password (8+ characters)", "password", "", 'autocomplete="new-password"'),
      submitLabel: "Save new password",
      onSubmit: async (form) => {
        const password = form.querySelector("#rPassword").value;
        if (password.length < 8) throw new Error("Use a password of at least 8 characters.");
        await api("POST", "/api/students/" + s.id + "/reset-password", { password: password });
        toast("Password changed");
        modal.close();
      }
    });
  }

  function openPackage(id) {
    const s = byId(id);
    if (!s) return;
    const last = state.payments.filter((p) => p.student === s.id)[0];
    const modal = openModal({
      title: "New package for " + s.name,
      body: '<p class="hint" style="margin-bottom:14px">' + s.name + " has " + s.remaining + " " + plural(Number(s.remaining), "lesson", "lessons") + " left. Leftover lessons are carried over.</p>" +
        field("pSize", "Lessons in the new package", "number", s.packageSize || s.bought, 'min="1" step="1"') +
        '<div class="row2">' +
          field("pPrice", "Price (optional)", "number", last && Number(last.amount) ? last.amount : "", 'min="0" step="0.01" placeholder="e.g. 600"') +
          '<div class="field"><label for="pPaid">Payment</label><select id="pPaid"><option value="0">Not paid yet</option><option value="1">Already paid</option></select></div>' +
        "</div>" +
        field("pNote", "Note (optional)", "text", "", 'maxlength="120" placeholder="e.g. bank transfer"'),
      submitLabel: "Add package",
      onSubmit: async (form) => {
        await api("POST", "/api/students/" + s.id + "/package", {
          size: Number(form.querySelector("#pSize").value),
          amount: form.querySelector("#pPrice").value,
          paid: form.querySelector("#pPaid").value === "1",
          note: form.querySelector("#pNote").value.trim()
        });
        toast("Package added");
        modal.close();
        load();
        loadMoney();
      }
    });
  }

  function openAdjust(id) {
    const s = byId(id);
    if (!s) return;
    const modal = openModal({
      title: "Adjust " + s.name,
      body: '<p class="hint" style="margin-bottom:14px">Currently ' + s.remaining + " " + plural(Number(s.remaining), "lesson", "lessons") + " left.</p>" +
        field("aRemaining", "Lessons left now", "number", s.remaining, 'min="0" step="1"') +
        field("aNote", "Reason (optional)", "text", "", 'maxlength="120" placeholder="e.g. lesson cancelled, credit given"'),
      submitLabel: "Save count",
      onSubmit: async (form) => {
        await api("POST", "/api/students/" + s.id + "/adjust", {
          remaining: Number(form.querySelector("#aRemaining").value),
          note: form.querySelector("#aNote").value.trim()
        });
        toast("Count updated");
        modal.close();
        load();
      }
    });
  }

  function openMessage(id) {
    const s = byId(id);
    if (!s) return;
    const modal = openModal({
      title: "Message " + s.name,
      body: '<p class="hint" style="margin-bottom:14px">This appears in the app and as a notification on their phone.</p>' +
        field("mTitle", "Message", "text", "", 'maxlength="120" placeholder="e.g. Bring your book on Tuesday"') +
        '<div class="field"><label for="mBody">Details (optional)</label><textarea id="mBody" maxlength="300"></textarea></div>',
      submitLabel: "Send",
      onSubmit: async (form) => {
        const res = await api("POST", "/api/students/" + s.id + "/notify", {
          title: form.querySelector("#mTitle").value.trim(),
          body: form.querySelector("#mBody").value.trim()
        });
        toast(res.pushed ? "Message sent" : "Message saved in their app");
        modal.close();
        load();
      }
    });
  }

  // Who this student referred and who referred them, with what became of each referral.
  function referralsHtml(studentId) {
    const refs = state.referrals || [];
    const by = refs.find((r) => r.newStudentId === studentId) || null;
    const brought = refs.filter((r) => r.referrerId === studentId);
    if (!by && !brought.length) return '<p class="hint">No referrals yet.</p>';
    const status = (r) => r.bonus ? '<span class="badge ok">Free lesson given</span>'
      : r.skipped ? '<span class="badge muted">No bonus left</span>'
      : '<span class="badge pending">Waiting for a package of 10 lessons or more</span>';
    const line = (text, r) => '<div class="row"><div class="row-main"><div class="row-title">' + text + "</div>" +
      '<div class="row-sub">' + esc(r.createdAt ? fmtRelative(r.createdAt) : "") + (r.note ? " \u00b7 " + esc(r.note) : "") + "</div></div>" +
      '<div class="row-actions">' + status(r) + "</div></div>";
    let html = '<div class="panel">';
    if (by) html += line("Referred by " + esc(by.referrer), by);
    html += brought.map((r) => line("Referred " + esc(r.newStudent), r)).join("");
    return html + "</div>";
  }

  async function openDetails(id) {
    const s = byId(id);
    if (!s) return;
    const c = compute(s);
    const n = lessonCounts(s.id);
    let history = [];
    try {
      history = await historyForStudent(s.id);
    } catch (e) {
      history = [];
    }
    let accountEmail = "";
    let phone = owner ? s.phone || "" : "";
    let phoneShared = owner;
    try {
      const info = await api("GET", "/api/students/" + s.id);
      accountEmail = (info.account && info.account.email) || "";
      if (!owner && info.phoneShared) {
        phoneShared = true;
        phone = (info.student && info.student.phone) || "";
      }
    } catch (e) {
      accountEmail = "";
    }
    const accountHtml = s.user
      ? '<p class="hint">This student has an account and can see their lessons.</p>' +
        '<div class="btn-row">' + (teachesStudent(s) ? '<button type="button" class="btn small" data-message>Send a message</button>' : "") +
        '<button type="button" class="btn small ghost" data-reset-password>Reset password</button></div>'
      : '<p class="hint">No account yet.' + (owner ? " Create an invite link and send it to the student." : "") + "</p>" +
        '<button type="button" class="btn small" data-invite>Create invite link</button>' +
        '<div id="inviteBox" hidden data-owner-only><div class="share"><input id="inviteUrl" readonly><button type="button" class="btn small" data-copy>Copy</button></div></div>';

    const body =
      '<div style="margin-bottom:12px">' + (s.paused ? '<span class="badge paused">Paused</span>' : '<span class="badge ' + c.status + '">' + LABEL[c.status] + "</span>") +
        (s.note ? '<p class="note" style="margin-top:8px">' + esc(s.note) + "</p>" : "") + "</div>" +
      '<div class="kv">' +
        metric(c.remaining + " / " + s.bought, "lessons left") +
        metric(String(c.perWeek), "per week") +
        metric(c.finish ? fmtDateInZone(c.finish, state.timezone) : "—", c.perWeek > 0 ? "runs out" : "no schedule") +
        metric(String(c.threshold), "alert at") +
        metric(c.weeksLeft !== null ? String(Math.round(c.weeksLeft * 10) / 10) : "—", "weeks left") +
        metric((Array.isArray(s.slots) ? s.slots.length : 0) + " weekly", "recurring times") +
        metric(String(n.done), "done in this package") +
        metric(String(n.upcoming), "upcoming") +
        metric(String(Math.max(0, c.remaining - n.booked)), "still to book") +
      "</div>" +
      (n.unmarked ? unmarkedLine(n.unmarked) : "") +
      '<div class="section-title">Groups</div>' +
      (groupsOf(s.id).length
        ? '<div class="panel" style="margin-bottom:12px">' + groupsOf(s.id).map((g) =>
            '<div class="row"><div class="row-main"><div class="row-title">' + esc(g.name) + "</div>" +
            '<div class="row-sub">' + esc(slotText(g.slots)) + '</div></div>' +
            '<div class="row-actions"><button type="button" class="btn small ghost" data-open-group="' + g.id + '">Open group</button></div></div>').join("") + "</div>"
        : '<p class="hint">Not in a group.</p>') +
      '<div class="section-title">Contact</div>' +
      '<div class="kv">' +
        metric(accountEmail || "—", "account email") +
        metric(phoneShared ? phone || "—" : "Not shared", "phone") +
        metric(s.inviteEmail || "—", "invite email") +
      "</div>" +
      '<div class="section-title">Student account</div>' + accountHtml +
      (owner ? '<div class="section-title">Referrals</div>' + referralsHtml(s.id) : "") +
      (owner ? '<div class="section-title">Cover</div>' + coverHtml(s) : "") +
      '<div class="section-title">Package history</div>' +
      (history.length
        ? '<div class="log-wrap"><table class="log"><thead><tr><th>Date</th><th>Change</th><th>Note</th><th class="num">Left</th></tr></thead><tbody>' +
          history.map((h) => {
            const d = toDate(h.created);
            const delta = h.delta > 0 ? "+" + h.delta : (h.delta < 0 ? String(h.delta) : "—");
            return "<tr><td>" + esc(d ? fmtDate(d) : "") + "</td><td>" + esc(LOG_LABEL[h.type] || h.type) + (h.delta ? " (" + delta + ")" : "") +
              "</td><td>" + esc(h.note || "") + '</td><td class="num">' + h.after + "</td></tr>";
          }).join("") + "</tbody></table></div>"
        : '<p class="hint">No history yet.</p>') +
      '<div class="section-title">Links and materials</div>' + personalLinksHtml(s) +
      (!owner ? "" :
        '<div class="section-title" style="margin-top:20px">Payments</div><div data-pay-box="' + s.id + '">' + paymentsHtml(s.id) + "</div>" +
        '<div class="btn-row" style="margin-top:10px"><button type="button" class="btn small" data-act="record-payment" data-id="' + s.id + '">Record a payment</button></div>');

    const modal = openModal({
      title: s.name,
      body: body,
      extra: '<button type="button" class="btn danger small" data-delete>Delete student</button>',
      cancelLabel: "Close",
      wide: true
    });

    modal.dialog.addEventListener("click", async (e) => {
      const openGroup = e.target.closest("[data-open-group]");
      if (openGroup) {
        const gid = openGroup.getAttribute("data-open-group");
        modal.close();
        openGroupDetails(gid);
        return;
      }
      if (e.target.closest("[data-delete]")) {
        if (!confirmAction("Delete " + s.name + ", their lessons and their account? This cannot be undone.")) return;
        try {
          await api("DELETE", "/api/students/" + s.id);
          toast("Student deleted");
          modal.close();
          load();
        } catch (err) {
          toast(err.message, "error");
        }
      } else if (e.target.closest("[data-cover-add]")) {
        const who = modal.form.querySelector("#coverWho").value;
        const day = modal.form.querySelector("#coverUntil").value;
        const p = day.split("-").map(Number);
        const until = new Date(p[0], p[1] - 1, p[2], 23, 59, 0, 0);
        if (!day || isNaN(until.getTime())) return toast("Choose the last day of the cover.", "error");
        const from = startDay(modal.form.querySelector("#coverFrom").value);
        if (from && from > until) return toast("The cover must start before it ends.", "error");
        try {
          await saveCover(s, liveCoverOf(s).concat([{ uid: who, until: until.toISOString(), from: from ? from.toISOString() : "" }]));
          toast(staffName(who) + (from ? " will cover " + s.name + " from " + fmtDate(from) : " now covers " + s.name));
          modal.close();
          openDetails(s.id);
        } catch (err) {
          toast(err.message, "error");
        }
      } else if (e.target.closest("[data-cover-remove]")) {
        const uid = e.target.closest("[data-cover-remove]").getAttribute("data-cover-remove");
        if (!confirmAction("End " + staffName(uid) + "'s cover of " + s.name + " now? They stop seeing " + s.name + " straight away.")) return;
        try {
          await saveCover(s, liveCoverOf(s).filter((c) => c.uid !== uid));
          toast("Cover ended");
          modal.close();
          openDetails(s.id);
        } catch (err) {
          toast(err.message, "error");
        }
      } else if (e.target.closest("[data-message]")) {
        modal.close();
        openMessage(s.id);
      } else if (e.target.closest("[data-reset-password]")) {
        modal.close();
        openResetPassword(s);
      } else if (e.target.closest("[data-save-link]")) {
        const sid = e.target.closest("[data-save-link]").getAttribute("data-save-link");
        try {
          await api("POST", "/api/students/" + sid + "/link", { callUrl: modal.form.querySelector("#sCall").value.trim() });
          toast("Call link saved");
          load();
        } catch (err) {
          toast(err.message, "error");
        }
      } else if (e.target.closest("[data-add-material]")) {
        const sid = e.target.closest("[data-add-material]").getAttribute("data-add-material");
        try {
          await api("POST", "/api/students/" + sid + "/materials", {
            title: modal.form.querySelector("#mTitle2").value.trim(),
            url: modal.form.querySelector("#mUrl2").value.trim(),
            note: modal.form.querySelector("#mNote2").value.trim()
          });
          toast("Material added");
          modal.close();
          load();
          openDetails(sid);
        } catch (err) {
          toast(err.message, "error");
        }
      } else if (e.target.closest("[data-remove-material]")) {
        const btn = e.target.closest("[data-remove-material]");
        const sid = btn.getAttribute("data-student");
        try {
          await api("DELETE", "/api/students/" + sid + "/materials/" + btn.getAttribute("data-remove-material"));
          toast("Material removed");
          modal.close();
          load();
          openDetails(sid);
        } catch (err) {
          toast(err.message, "error");
        }
      } else if (e.target.closest("[data-invite]")) {
        try {
          const res = await api("POST", "/api/students/" + s.id + "/invite", {});
          const box = modal.dialog.querySelector("#inviteBox");
          modal.dialog.querySelector("#inviteUrl").value = res.url;
          box.hidden = false;
          toast("Invite link created");
        } catch (err) {
          toast(err.message, "error");
        }
      } else if (e.target.closest("[data-copy]")) {
        const input = modal.dialog.querySelector("#inviteUrl");
        input.select();
        try {
          await navigator.clipboard.writeText(input.value);
          toast("Link copied");
        } catch (err) {
          document.execCommand("copy");
          toast("Link copied");
        }
      }
    });
  }

  // The card button used to subtract a lesson silently. It now says what will happen first.
  async function openLessonDone(id) {
    const s = byId(id);
    if (!s) return;
    const c = compute(s);
    if (c.remaining <= 0) return toast("No lessons left. Add a new package first.", "error");
    let sched = [];
    try {
      sched = await fetchScheduledForStudent(id);
    } catch (e) {
      sched = state.scheduledLessons.filter((l) => l.student === id);
    }
    sched.sort((a, b) => toDate(a.start) - toDate(b.start));
    const next = sched[0] || null;
    const after = c.remaining - 1;
    const body = next
      ? "<p>This marks the next scheduled lesson as done:</p>" +
        '<div class="panel" style="margin:10px 0"><div class="row"><div class="row-main">' +
          '<div class="row-title">' + esc(fmtDateTime(next.start)) + "</div>" +
          '<div class="row-sub">' + next.duration + " min" + (next.note ? " · " + esc(next.note) : "") + "</div>" +
        "</div></div></div>" +
        '<p class="hint">' + esc(s.name) + " will have " + after + " " + plural(after, "lesson", "lessons") + " left.</p>"
      : "<p>" + esc(s.name) + " has no scheduled lesson.</p>" +
        '<p class="hint">Continuing only lowers the count to ' + after + ", without marking any lesson as done. If a lesson really was taught, add it to the calendar first so the dates stay correct.</p>";
    const modal = openModal({
      title: "Lesson done — " + s.name,
      body: body,
      submitLabel: next ? "Mark this lesson done" : "Lower the count anyway",
      onSubmit: async () => {
        await api("POST", "/api/students/" + id + "/lesson-done", next ? { lessonId: next.id } : {});
        toast("Lesson recorded");
        modal.close();
        load();
      }
    });
  }

  function openBulkLessonForm() {
    const mine = state.students.filter((s) => teachesStudent(s));
    if (!mine.length) return toast(owner ? "Add a student first" : "You have no students of your own to add lessons for", "error");
    const options = mine.map((s) => '<option value="' + s.id + '">' + esc(s.name) + "</option>").join("");
    const today = toLocalInput(new Date()).slice(0, 10);
    const rowHtml = () =>
      '<div class="bulk-row">' +
        '<input type="date" data-bulk-date value="' + today + '" aria-label="Date">' +
        '<input type="time" data-bulk-time value="17:00" aria-label="Time">' +
        '<input type="number" data-bulk-duration min="10" max="240" step="5" value="60" aria-label="Minutes">' +
        '<button type="button" class="btn small ghost" data-remove-bulk aria-label="Remove row">&times;</button>' +
      "</div>";
    const body =
      '<p class="hint" style="margin-bottom:12px">One row per lesson, each on its own date — for example Thursday 10 December at 10:00 and Monday 14 December at 11:00.</p>' +
      '<div class="field"><label for="bStudent">Student</label><select id="bStudent">' + options + "</select></div>" +
      '<div class="field"><label>Lessons</label><div id="bulkRows">' + rowHtml() + rowHtml() + "</div>" +
      '<button type="button" class="btn small ghost" data-add-bulk>+ Add another row</button></div>' +
      '<div class="field"><label for="bNote">Note (optional)</label><input id="bNote" type="text" maxlength="300"></div>';
    const modal = openModal({
      title: "Add several lessons",
      body: body,
      submitLabel: "Add lessons",
      wide: true,
      onSubmit: async (form) => {
        const studentId = form.querySelector("#bStudent").value;
        const note = form.querySelector("#bNote").value.trim();
        const rows = Array.from(form.querySelectorAll(".bulk-row")).map((r) => ({
          date: r.querySelector("[data-bulk-date]").value,
          time: r.querySelector("[data-bulk-time]").value,
          duration: Number(r.querySelector("[data-bulk-duration]").value) || 60
        })).filter((r) => r.date && r.time);
        if (!rows.length) throw new Error("Add at least one date and time.");
        const seen = {};
        for (const r of rows) {
          const key = r.date + "T" + r.time;
          if (seen[key]) throw new Error("You have " + r.date + " at " + r.time + " twice.");
          seen[key] = true;
        }
        let added = 0;
        try {
          for (const r of rows) {
            const start = new Date(r.date + "T" + r.time);
            if (isNaN(start.getTime())) throw new Error("One of the dates is not valid.");
            await sendWithClash((allowClash) => api("POST", "/api/lessons", { studentId: studentId, start: start.toISOString(), duration: r.duration, note: note, allowClash: allowClash }));
            added += 1;
          }
        } catch (err) {
          throw new Error(added ? "Added " + added + " of " + rows.length + " lessons. " + err.message : err.message);
        }
        toast(rows.length + " " + plural(rows.length, "lesson", "lessons") + " added");
        modal.close();
        load();
      }
    });
    modal.dialog.addEventListener("click", (e) => {
      if (e.target.closest("[data-add-bulk]")) {
        modal.form.querySelector("#bulkRows").insertAdjacentHTML("beforeend", rowHtml());
      } else if (e.target.closest("[data-remove-bulk]")) {
        if (modal.form.querySelectorAll(".bulk-row").length > 1) e.target.closest(".bulk-row").remove();
      }
    });
  }

  function openLessonForm(lesson, presetDate) {
    const editing = !!lesson;
    let start = editing ? toDate(lesson.start) : new Date(Math.ceil((Date.now() + 3600000) / 1800000) * 1800000);
    if (!editing && presetDate) {
      const p = presetDate.split("-").map(Number);
      start = new Date(p[0], p[1] - 1, p[2], 17, 0, 0, 0);
    }
    const current = editing ? studentOf(lesson) : null;
    const options = state.students.filter((s) => (current && current.id === s.id) || teachesStudent(s)).map((s) =>
      '<option value="' + s.id + '"' + (current && current.id === s.id ? " selected" : "") + ">" + esc(s.name) + "</option>"
    ).join("");
    const body =
      '<div class="field"><label for="lStudent">Student</label><select id="lStudent"' + (editing ? " disabled" : "") + ">" + options + "</select></div>" +
      field("lStart", "Date and time", "datetime-local", toLocalInput(start), "required") +
      '<div class="row2">' +
        field("lDuration", "Minutes", "number", editing ? lesson.duration : 60, 'min="10" max="240" step="5"') +
        (editing
          ? '<div class="field"><label for="lStatus">Status</label><select id="lStatus">' +
            [["scheduled", "scheduled"], ["done", "done"], ["noshow", "no-show (student did not come)"], ["cancelled", "cancelled"]].map((o) => {
              const current = lesson.status === "done" && lesson.noShow ? "noshow" : lesson.status;
              return '<option value="' + o[0] + '"' + (current === o[0] ? " selected" : "") + ">" + o[1] + "</option>";
            }).join("") + "</select></div>"
          : "<div></div>") +
      "</div>" +
      '<div class="field"><label for="lNote">Note</label><textarea id="lNote" maxlength="300">' + esc(editing ? lesson.note || "" : "") + "</textarea></div>" +
      (editing
        ? '<label class="check" data-owner-only><input type="checkbox" id="lCounted"' + (lesson.alreadyCounted ? " checked" : "") + "> <span>Already counted in the package</span></label>"
        : '<label class="check" data-owner-only><input type="checkbox" id="lCounted"> <span>Already counted in the package</span></label>' +
          '<p class="hint" data-owner-only>Tick it when the lesson was taken off the package before you set the student up. Marking it done then keeps the lesson count as it is.</p>');

    const modal = openModal({
      title: editing ? "Edit lesson" : "Add lesson",
      body: body,
      submitLabel: editing ? "Save lesson" : "Add lesson",
      onSubmit: async (form) => {
        const value = form.querySelector("#lStart").value;
        const startDate = new Date(value);
        if (!value || isNaN(startDate.getTime())) throw new Error("Choose a date and time.");
        const payload = {
          start: startDate.toISOString(),
          duration: Number(form.querySelector("#lDuration").value) || 60,
          note: form.querySelector("#lNote").value.trim()
        };
        if (editing) {
          const chosenStatus = form.querySelector("#lStatus").value;
          payload.status = chosenStatus === "noshow" ? "done" : chosenStatus;
          if (payload.status === "done") payload.noShow = chosenStatus === "noshow";
          if (form.querySelector("#lCounted")) payload.alreadyCounted = form.querySelector("#lCounted").checked;
          await api("PATCH", "/api/lessons/" + lesson.id, payload);
          toast("Lesson updated");
        } else {
          payload.studentId = form.querySelector("#lStudent").value;
          if (form.querySelector("#lCounted")) payload.alreadyCounted = form.querySelector("#lCounted").checked;
          const res = await sendWithClash((allowClash) => api("POST", "/api/lessons", Object.assign({ allowClash: allowClash }, payload)));
          if (!res) return;
          toast("Lesson added");
        }
        modal.close();
        load();
      }
    });
  }

  function openNote(lesson) {
    const s = studentOf(lesson);
    const modal = openModal({
      title: "Note" + (s ? " — " + s.name : ""),
      body: '<p class="hint" style="margin-bottom:12px">' + esc(fmtDateTime(lesson.start)) + ". The student sees this note in their app.</p>" +
        '<div class="field"><label for="nText">What was covered, and any homework</label><textarea id="nText" maxlength="300">' + esc(lesson.note || "") + "</textarea></div>",
      submitLabel: "Save note",
      onSubmit: async (form) => {
        await api("PATCH", "/api/lessons/" + lesson.id, { note: form.querySelector("#nText").value.trim() });
        toast("Note saved");
        modal.close();
        load();
      }
    });
  }

  // Links and materials for a student who is not in a group.
  /* ---------- cover (PLAN section 11) ---------- */

  function staffName(uid) {
    const t = state.staff.find((x) => x.uid === uid);
    return t ? (t.name || t.email) : "a teacher";
  }

  // "Starting on" and "Until" date fields for a cover form; ids are prefix + "From" / "Until".
  // Starting on defaults to today, which means straight away.
  function coverDatesHtml(prefix) {
    const day = (d) => toLocalInput(d).slice(0, 10);
    const today = day(new Date());
    return '<div class="row2"><div class="field"><label for="' + prefix + 'From">Starting on</label><input id="' + prefix + 'From" type="date" min="' + today +
        '" max="' + day(new Date(Date.now() + 89 * 86400000)) + '" value="' + today + '"></div>' +
      '<div class="field"><label for="' + prefix + 'Until">Until (end of that day)</label><input id="' + prefix + 'Until" type="date" min="' + today +
        '" max="' + day(new Date(Date.now() + 179 * 86400000)) + '" value="' + day(new Date(Date.now() + 6 * 86400000)) + '"></div></div>' +
      '<p class="hint" style="margin-top:-4px">Starting today means straight away. A later start begins at midnight that day (access can take up to an hour to appear).</p>';
  }

  // The start of a chosen day, or null when it is empty or today (cover then starts straight away).
  function startDay(value) {
    if (!value) return null;
    const p = value.split("-").map(Number);
    const d = new Date(p[0], p[1] - 1, p[2], 0, 0, 0, 0);
    return isNaN(d.getTime()) || d.getTime() <= Date.now() ? null : d;
  }

  function coverBadges(s) {
    return liveCoverOf(s).map((c) => {
      const label = c.uid === user.uid ? "You cover" : "Cover: " + staffName(c.uid);
      return '<span class="badge soon">' + esc(label + " " + coverSpan(c)) + "</span>";
    }).join("");
  }

  // The Cover section of a student's or a group's Details (owner only). `intro` is shown when
  // nobody is covering.
  function coverHtml(s, intro) {
    const active = liveCoverOf(s);
    const own = Array.isArray(s.teachers) ? s.teachers : [];
    const candidates = state.staff.filter((t) => !t.self && own.indexOf(t.uid) === -1 && !active.some((c) => c.uid === t.uid));
    let html = '<div class="panel" style="padding:14px">';
    html += active.length
      ? active.map((c) => '<div class="row"><div class="row-main"><div class="row-title">' + esc(staffName(c.uid)) + "</div>" +
          '<div class="row-sub">' + esc(coverSpan(c)) + "</div></div>" +
          '<div class="row-actions"><button type="button" class="btn small ghost" data-cover-remove="' + esc(c.uid) + '">' + (coverStarted(c) ? "End now" : "Cancel") + '</button></div></div>').join("")
      : '<p class="hint">' + esc(intro || "Nobody is covering. A cover teacher sees this student and runs their individual lessons until the date you choose; group lessons stay with the group's teachers and cover.") + "</p>";
    if (!state.staffLoaded) return html + '<p class="hint">Staff list not loaded. Close and open this again.</p></div>';
    if (!candidates.length) return html + '<p class="hint">No other staff account to choose. Add a teacher in Settings first.</p></div>';
    html += '<div style="margin-top:10px"><div class="field"><label for="coverWho">Who covers</label><select id="coverWho">' +
        candidates.map((t) => '<option value="' + esc(t.uid) + '">' + esc(t.name || t.email) + (t.role === "tutor" ? " (owner account)" : "") + "</option>").join("") + "</select></div>" +
      '</div>' + coverDatesHtml("cover") +
      '<button type="button" class="btn small primary" data-cover-add>Add cover</button>';
    return html + "</div>";
  }

  // Cover for all of one teacher's own students at once, for example while they are away.
  function openCoverAll(absentUid) {
    const absent = state.staff.find((t) => t.uid === absentUid);
    if (!absent) return toast("That account no longer exists", "error");
    const theirs = state.students.filter((s) => !s.archived && Array.isArray(s.teachers) && s.teachers.indexOf(absentUid) !== -1);
    const theirGroups = state.groups.filter((g) => !g.archived && Array.isArray(g.teachers) && g.teachers.indexOf(absentUid) !== -1);
    const others = state.staff.filter((t) => !t.self && t.uid !== absentUid);
    // Who is covering some of these students now, and until when (latest end).
    const current = {};
    // Also cover made for this absence on students and groups they no longer teach, or that
    // were archived since, so it can still be ended here.
    const leftOver = state.students.concat(state.groups).filter((x) => theirs.indexOf(x) === -1 && theirGroups.indexOf(x) === -1 &&
      liveCoverOf(x).some((c) => c.for === absentUid));
    // Per cover teacher: how many, the latest end, and the earliest start still ahead (if any).
    const tally = (c) => {
      const d = coverUntil(c);
      const f = coverStarted(c) ? null : coverFrom(c);
      if (!current[c.uid]) current[c.uid] = { until: d, count: 0, from: f, started: false };
      if (current[c.uid].until < d) current[c.uid].until = d;
      if (!f) current[c.uid].started = true;
      else if (!current[c.uid].from || f < current[c.uid].from) current[c.uid].from = f;
      current[c.uid].count += 1;
    };
    theirs.concat(theirGroups).forEach((x) => liveCoverOf(x).forEach(tally));
    leftOver.forEach((x) => liveCoverOf(x).filter((c) => c.for === absentUid).forEach(tally));
    const what = (n, g) => {
      const parts = [];
      if (n) parts.push(n + " " + plural(n, "student", "students"));
      if (g) parts.push(g + " " + plural(g, "group", "groups"));
      return parts.join(" and ");
    };
    const who = absent.name || absent.email;
    let body = '<p class="hint">' + esc(who) + " teaches " + theirs.length + " " + plural(theirs.length, "student", "students") + " of their own" +
      (theirs.length ? ": " + esc(theirs.map((s) => s.name).join(", ")) : "") + ".</p>";
    if (theirGroups.length) {
      body += '<p class="hint">' + esc(who) + " teaches " + theirGroups.length + " " + plural(theirGroups.length, "group", "groups") + ": " +
        esc(theirGroups.map((g) => g.name).join(", ")) + ". The cover teacher runs these groups' lessons too.</p>";
    }
    if (leftOver.length) {
      body += '<p class="hint">Cover still running from ' + esc(who) + "'s absence on students and groups not listed above: " +
        esc(leftOver.map((x) => (x.name || "") + (x.archived ? " (archived)" : "")).join(", ")) + ".</p>";
    }
    const coverIds = Object.keys(current);
    if (coverIds.length) {
      body += '<div class="section-title">Cover</div><div class="panel" style="margin-bottom:12px">' + coverIds.map((uid) =>
        '<div class="row"><div class="row-main"><div class="row-title">' + esc(staffName(uid)) + "</div>" +
        '<div class="row-sub">' + current[uid].count + " covered · " + (current[uid].started || !current[uid].from ? "" : "from " + esc(fmtDate(current[uid].from)) + " ") +
          "until " + esc(fmtDate(current[uid].until)) + "</div></div>" +
        '<div class="row-actions"><button type="button" class="btn small ghost" data-cover-end="' + esc(uid) + '">' + (current[uid].started ? "End now" : "Cancel") + '</button></div></div>').join("") + "</div>";
    }
    const total = theirs.length + theirGroups.length;
    if (total && others.length) {
      body += '<div><div class="field"><label for="caWho">Who covers</label><select id="caWho">' +
          others.map((t) => '<option value="' + esc(t.uid) + '">' + esc(t.name || t.email) + (t.role === "tutor" ? " (owner account)" : "") + "</option>").join("") + "</select></div>" +
        '</div>' + coverDatesHtml("ca") +
        '<button type="button" class="btn small primary" data-cover-all>' + (total === 1 ? "Cover " + what(theirs.length, theirGroups.length) : "Cover all " + what(theirs.length, theirGroups.length)) + "</button>";
    } else if (!others.length) {
      body += '<p class="hint">There is no other staff account to cover. Add a teacher first.</p>';
    }

    const modal = openModal({ title: "Cover for " + who, body: body, cancelLabel: "Close", wide: true });
    modal.dialog.addEventListener("click", async (e) => {
      const all = e.target.closest("[data-cover-all]");
      const stop = e.target.closest("[data-cover-end]");
      if (!all && !stop) return;
      try {
        let payload;
        if (all) {
          const v = modal.form.querySelector("#caUntil").value;
          const p = v.split("-").map(Number);
          const until = new Date(p[0], p[1] - 1, p[2], 23, 59, 0, 0);
          if (!v || isNaN(until.getTime())) return toast("Choose the last day of the cover.", "error");
          const from = startDay(modal.form.querySelector("#caFrom").value);
          if (from && from > until) return toast("The cover must start before it ends.", "error");
          payload = { by: modal.form.querySelector("#caWho").value, until: until.toISOString() };
          if (from) payload.from = from.toISOString();
        } else {
          const uid = stop.getAttribute("data-cover-end");
          if (!confirmAction("End " + staffName(uid) + "'s cover of " + who + "'s students and groups now?")) return;
          payload = { by: uid, end: true };
        }
        (all || stop).disabled = true;
        const res = await api("POST", "/api/tutors/" + absentUid + "/cover", payload);
        const done = what((res.changed || []).length, (res.groups || []).length) || "nothing new";
        const skipped = (res.skipped || []).map((x) => x.name + " (" + x.reason + ")");
        toast(all
          ? staffName(payload.by) + (payload.from ? " will cover " + done + " from " + fmtDate(new Date(payload.from)) : " now covers " + done) + (skipped.length ? ". Skipped: " + skipped.join(", ") : "")
          : "Cover ended for " + done);
        modal.close();
        loadGroups();
      } catch (err) {
        toast(err.message, "error");
        if (all) all.disabled = false;
        if (stop) stop.disabled = false;
      }
    });
  }

  // Sends the whole list; the server replaces the old one and updates who can see the student.
  async function saveCover(s, list, kind) {
    const res = await api("POST", "/api/" + (kind || "students") + "/" + s.id + "/cover", {
      cover: list.map((c) => {
        const from = c.from && typeof c.from === "string" ? new Date(c.from) : coverFrom(c);
        return { uid: c.uid, until: coverUntil(c).toISOString(), from: from && !isNaN(from.getTime()) ? from.toISOString() : "" };
      })
    });
    s.cover = res.cover || [];
  }

  function personalLinksHtml(s) {
    const list = Array.isArray(s.materials) ? s.materials : [];
    // A teacher who sees this student only through a group reads these, but may not change them.
    if (!teachesStudent(s)) {
      return '<div class="panel" style="padding:14px">' +
        '<p class="row-sub">Video call link: ' + (s.callUrl ? '<a href="' + esc(s.callUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(s.callUrl) + "</a>" : "none") + "</p>" +
        '<div class="section-title" style="margin-top:10px">Materials</div>' +
        (list.length
          ? list.map((m) => '<div class="row"><div class="row-main"><div class="row-title">' + esc(m.title || m.url) + "</div>" +
              '<div class="row-sub"><a href="' + esc(m.url) + '" target="_blank" rel="noopener noreferrer">' + esc(m.url) + "</a></div></div></div>").join("")
          : '<p class="hint">No materials yet.</p>') +
        '<p class="hint">Only this student\'s own teachers change these.</p></div>';
    }
    let html = '<div class="panel" style="padding:14px">' +
      '<div class="field" style="margin-bottom:6px"><label for="sCall">Video call link (optional)</label>' +
      '<div class="row2"><input id="sCall" type="url" placeholder="https://meet.google.com/..." value="' + esc(s.callUrl || "") + '" style="min-width:0">' +
      '<div class="field"><label>&nbsp;</label><button type="button" class="btn small" data-save-link="' + esc(s.id) + '">Save link</button></div></div></div>' +
      '<div class="section-title" style="margin-top:10px">Materials</div>';
    if (!list.length) {
      html += '<p class="hint">No materials yet.</p>';
    } else {
      html += list.map((m) => '<div class="row"><div class="row-main"><div class="row-title">' + esc(m.title || m.url) + "</div>" +
        (m.note ? '<div class="row-sub">' + esc(m.note) + "</div>" : "") +
        '<div class="row-sub"><a href="' + esc(m.url) + '" target="_blank" rel="noopener noreferrer">' + esc(m.url) + "</a></div></div>" +
        '<div class="row-actions"><button type="button" class="btn small ghost" data-remove-material="' + esc(m.id) + '" data-student="' + esc(s.id) + '">Remove</button></div></div>').join("");
    }
    html += '<div class="row2" style="margin-top:10px"><div class="field"><label for="mTitle2">Material title</label><input id="mTitle2" maxlength="120" placeholder="e.g. Worksheet 3"></div>' +
      '<div class="field"><label for="mUrl2">Link</label><input id="mUrl2" type="url" placeholder="https://drive.google.com/..."></div></div>' +
      '<div class="field"><label for="mNote2">Note (optional)</label><input id="mNote2" maxlength="300"></div>' +
      '<button type="button" class="btn small primary" data-add-material="' + esc(s.id) + '">Add material</button>';
    html += "</div>";
    return html;
  }

  // Money on its own, without adding any lessons.
  function openRecordPayment(id) {
    const s = byId(id);
    if (!s) return;
    const modal = openModal({
      title: "Record a payment — " + s.name,
      body: '<p class="hint" style="margin-bottom:14px">Money only. The number of lessons does not change; use Adjust for that.</p>' +
        field("rpAmount", "Amount received", "number", "", 'min="0" step="0.01" placeholder="e.g. 600"') +
        '<div class="field"><label for="rpPaid">Payment</label><select id="rpPaid"><option value="1">Already paid</option><option value="0">Not paid yet</option></select></div>' +
        field("rpNote", "Note (optional)", "text", "", 'maxlength="120" placeholder="e.g. one extra lesson"'),
      submitLabel: "Save payment",
      onSubmit: async (form) => {
        await api("POST", "/api/students/" + s.id + "/payment", {
          amount: form.querySelector("#rpAmount").value,
          paid: form.querySelector("#rpPaid").value === "1",
          note: form.querySelector("#rpNote").value.trim()
        });
        toast("Payment recorded");
        modal.close();
        loadMoney().then(refreshPaymentsInDialogs);
        load();
      }
    });
  }

  function openEditPayment(id) {
    const p = state.payments.find((x) => x.id === id);
    if (!p) return;
    const s = byId(p.student);
    const modal = openModal({
      title: "Payment" + (s ? " — " + s.name : ""),
      body: field("payAmount", "Price", "number", p.amount, 'min="0" step="0.01"') +
        field("payNote", "Note", "text", p.note || "", 'maxlength="200"'),
      submitLabel: "Save payment",
      onSubmit: async (form) => {
        await api("PATCH", "/api/payments/" + p.id, {
          amount: form.querySelector("#payAmount").value,
          note: form.querySelector("#payNote").value.trim()
        });
        toast("Payment updated");
        modal.close();
        loadMoney().then(refreshPaymentsInDialogs);
      }
    });
  }

  function openResetStaffPassword(t) {
    const modal = openModal({
      title: "New password for " + t.name,
      body: '<p class="hint" style="margin-bottom:12px">This replaces the password ' + esc(t.name) + " uses to sign in. Tell them the new one — they can change it themselves later with “Forgot your password?”.</p>" +
        field("stPassword", "New password (8+ characters)", "password", "", 'autocomplete="new-password"'),
      submitLabel: "Save new password",
      onSubmit: async (form) => {
        const password = form.querySelector("#stPassword").value;
        if (password.length < 8) throw new Error("Use a password of at least 8 characters.");
        await api("POST", "/api/tutors/" + t.uid + "/reset-password", { password: password });
        toast("Password changed");
        modal.close();
        openSettings();
      }
    });
  }

  async function openSettings() {
    let tutors = [];
    try {
      tutors = (await api("GET", "/api/tutors")).tutors || [];
    } catch (e) {
      tutors = [];
    }
    const body =
      '<div class="section-title">Money</div>' +
      field("setCurrency", "Currency shown next to prices", "text", state.currency, 'maxlength="8"') +
      '<div class="btn-row" style="margin-bottom:4px"><button type="button" class="btn small" data-save-currency>Save currency</button></div>' +
      '<div class="section-title">Late cancellation</div>' +
      field("setLate", "Hours before a lesson (0 turns it off)", "number", state.lateCancelHours, 'min="0" max="168" step="1"') +
      '<p class="hint" style="margin-top:-4px">A student who asks to cancel an individual lesson later than this uses the lesson up when you approve, unless you waive it. Group lessons cannot be cancelled by a student.</p>' +
      '<div class="btn-row" style="margin-bottom:4px"><button type="button" class="btn small" data-save-late>Save</button></div>' +
      '<div class="section-title">Staff accounts</div>' +
      '<p class="hint" style="margin-bottom:10px">Each teacher sees only their own students. Choose a student\'s teachers in the student form, and a group\'s teacher in the group form.</p>' +
      '<div class="panel" style="margin-bottom:12px">' +
        tutors.map((t) => '<div class="row"><div class="row-main"><div class="row-title">' + esc(t.name) + (t.self ? " (you)" : "") + "</div>" +
          '<div class="row-sub">' + esc(t.email) + (t.role === "teacher" ? " · teacher" : " · owner") +
            (t.self ? "" : " · " + esc(rateText(t))) + (t.role === "teacher" && t.seePhones ? " · sees phone numbers" : "") + "</div></div>" +
          (t.self ? "" : '<div class="row-actions"><button type="button" class="btn small" data-cover-teacher="' + esc(t.uid) + '">Cover…</button>' +
            '<button type="button" class="btn small ghost" data-pay-staff="' + esc(t.uid) + '">Pay rates</button>' +
            (t.role === "teacher" ? '<button type="button" class="btn small ghost" data-phones-staff="' + esc(t.uid) + '" aria-pressed="' + !!t.seePhones + '">' +
              (t.seePhones ? "Phones: shown" : "Phones: hidden") + "</button>" : "") +
            '<button type="button" class="btn small ghost" data-reset-staff="' + esc(t.uid) + '">Reset password</button>' +
            '<button type="button" class="btn small danger" data-remove-tutor="' + esc(t.uid) + '">Remove</button></div>') + "</div>").join("") +
      "</div>" +
      '<div class="row2">' + field("tName", "Name", "text", "") + field("tEmail", "Email", "email", "") + "</div>" +
      field("tPassword", "Password (8+ characters)", "password", "") +
      '<div class="btn-row"><button type="button" class="btn small primary" data-add-tutor>Add teacher</button></div>';

    const modal = openModal({ title: "Settings", body: body, cancelLabel: "Close", wide: true });
    modal.dialog.addEventListener("click", async (e) => {
      const save = e.target.closest("[data-save-currency]");
      const saveLate = e.target.closest("[data-save-late]");
      if (saveLate) {
        saveLate.disabled = true;
        try {
          const res = await api("POST", "/api/settings/late-cancel", { hours: Number(modal.form.querySelector("#setLate").value) });
          state.lateCancelHours = res.lateCancelHours;
          toast(res.lateCancelHours ? "Late cancellation: " + res.lateCancelHours + " hours" : "Late cancellation rule turned off");
        } catch (err) {
          toast(err.message, "error");
        }
        saveLate.disabled = false;
        return;
      }
      const add = e.target.closest("[data-add-tutor]");
      const remove = e.target.closest("[data-remove-tutor]");
      const coverBtn = e.target.closest("[data-cover-teacher]");
      const resetBtn = e.target.closest("[data-reset-staff]");
      const phonesBtn = e.target.closest("[data-phones-staff]");
      if (phonesBtn) {
        const t = tutors.find((x) => x.uid === phonesBtn.getAttribute("data-phones-staff"));
        if (!t) return;
        const allow = !t.seePhones;
        if (!confirmAction(allow
          ? "Let " + (t.name || t.email) + " see the phone numbers of the students they teach (and those they cover, while the cover runs)? Your notes stay private."
          : "Hide phone numbers from " + (t.name || t.email) + " again?")) return;
        phonesBtn.disabled = true;
        try {
          await api("POST", "/api/tutors/" + t.uid + "/see-phones", { allow: allow });
          toast(allow ? "Phone numbers shown to " + (t.name || t.email) : "Phone numbers hidden");
          modal.close();
          openSettings();
        } catch (err) {
          toast(err.message, "error");
          phonesBtn.disabled = false;
        }
        return;
      }
      const payBtn = e.target.closest("[data-pay-staff]");
      if (payBtn) {
        const t = tutors.find((x) => x.uid === payBtn.getAttribute("data-pay-staff"));
        if (!t) return;
        modal.close();
        openPayRates(t);
        return;
      }
      if (resetBtn) {
        const t = tutors.find((x) => x.uid === resetBtn.getAttribute("data-reset-staff"));
        if (!t) return;
        modal.close();
        openResetStaffPassword(t);
        return;
      }
      if (coverBtn) {
        modal.close();
        openCoverAll(coverBtn.getAttribute("data-cover-teacher"));
        return;
      }
      if (save) {
        save.disabled = true;
        try {
          const res = await api("POST", "/api/settings/currency", { currency: modal.form.querySelector("#setCurrency").value.trim() });
          state.currency = res.currency;
          toast("Currency saved");
          render();
        } catch (err) {
          toast(err.message, "error");
          save.disabled = false;
        }
      } else if (add) {
        add.disabled = true;
        try {
          await api("POST", "/api/tutors", {
            name: modal.form.querySelector("#tName").value.trim(),
            email: modal.form.querySelector("#tEmail").value.trim(),
            password: modal.form.querySelector("#tPassword").value
          });
          toast("Teacher added");
          loadStaff();
          modal.close();
          openSettings();
        } catch (err) {
          toast(err.message, "error");
          add.disabled = false;
        }
      } else if (remove) {
        const uid = remove.getAttribute("data-remove-tutor");
        if (!confirmAction("Remove this account? They will no longer be able to sign in, and they are taken off every student and group they teach.")) return;
        remove.disabled = true;
        try {
          await api("DELETE", "/api/tutors/" + uid);
          toast("Account removed");
          loadStaff();
          modal.close();
          openSettings();
        } catch (err) {
          toast(err.message, "error");
          remove.disabled = false;
        }
      }
    });
  }

  /* ---------- group dialogs ---------- */

  function groupById(id) {
    return state.groups.find((g) => g.id === id) || null;
  }

  function openGroupForm(group) {
    const g = group || { name: "", note: "", slots: [{ day: 1, time: "18:00", duration: 60 }], maxSize: 0, paused: false, members: [] };
    const memberIds = Array.isArray(g.members) ? g.members : [];
    const body =
      field("gName", "Group name", "text", g.name, 'maxlength="120" required') +
      '<div class="field"><label>Repeating every week</label><div id="slots">' +
        (Array.isArray(g.slots) ? g.slots : []).map(slotRowHtml).join("") +
      '</div><button type="button" class="btn small ghost" data-add-slot>+ Add weekly time</button>' +
      '<div class="help">Every student in the group gets a lesson at this time each week, for as long as they have lessons left.</div></div>' +
      field("gMax", "Maximum students (optional)", "number", g.maxSize ? g.maxSize : "", 'min="1" step="1" placeholder="no limit"') +
      (group
        ? '<p class="hint" style="margin-bottom:14px">Students are added and removed in Details.</p>'
        : '<div class="field"><label>Students in this group</label><div class="member-pick">' +
          (state.students.length
            ? state.students.map((s) => '<label class="check"><input type="checkbox" data-member value="' + s.id + '"' + (memberIds.indexOf(s.id) !== -1 ? " checked" : "") + "> <span>" + esc(s.name) + "</span></label>").join("")
            : '<p class="hint">Add a student first.</p>') +
          '</div><div class="help">You can add or remove students later.</div></div>') +
      '<div class="field"><label for="gNote">Notes</label><textarea id="gNote" maxlength="300">' + esc(g.note || "") + "</textarea></div>" +
      (group ? '<label class="check"><input type="checkbox" id="gPaused"' + (g.paused ? " checked" : "") + "> <span>Paused — no new group lessons are created</span></label>" : "") +
      teacherPickerHtml("Teacher", g.teachers, "The group's teachers run its lessons and see its students. With nobody chosen, only you teach this group.");

    const modal = openModal({
      title: group ? "Edit " + group.name : "New group",
      body: body,
      submitLabel: group ? "Save changes" : "Create group",
      wide: true,
      onSubmit: async (form) => {
        const slots = readSlots(form);
        if (!slots.length) throw new Error("Add the weekly day and time.");
        const seen = {};
        for (const sl of slots) {
          const key = sl.day + "|" + sl.time;
          if (seen[key]) throw new Error("You have " + DAY_NAMES[sl.day] + " at " + sl.time + " twice. Remove one row.");
          seen[key] = true;
        }
        const payload = {
          name: form.querySelector("#gName").value.trim(),
          note: form.querySelector("#gNote").value.trim(),
          slots: slots,
          maxSize: form.querySelector("#gMax").value
        };
        const groupTeachers = readTeacherPicker(form);
        if (groupTeachers !== undefined) payload.teachers = groupTeachers;
        if (group) {
          payload.paused = form.querySelector("#gPaused").checked;
          const before = JSON.stringify((group.slots || []).map((x) => ({ day: Number(x.day), time: x.time, duration: Number(x.duration) || 60 })));
          const after = JSON.stringify(slots.map((x) => ({ day: x.day, time: x.time, duration: x.duration })));
          if (before !== after) {
            const submit = form.querySelector('button[type="submit"]');
            if (!confirmAction("Changing the weekly time replaces the group's upcoming lessons. Continue?")) {
              if (submit) submit.disabled = false;
              return;
            }
          }
          const res = await sendWithClash((allowClash) => api("PATCH", "/api/groups/" + group.id, Object.assign({ allowClash: allowClash }, payload)));
          if (!res) return;
        } else {
          payload.members = Array.from(form.querySelectorAll("[data-member]:checked")).map((el) => el.value);
          const res = await sendWithClash((allowClash) => api("POST", "/api/groups", Object.assign({ allowClash: allowClash }, payload)));
          if (!res) return;
        }
        toast(group ? "Group saved" : "Group created");
        modal.close();
        loadGroups();
        load();
      }
    });

    modal.dialog.addEventListener("click", (e) => {
      if (e.target.closest("[data-add-slot]")) {
        modal.form.querySelector("#slots").insertAdjacentHTML("beforeend", slotRowHtml(null));
      } else if (e.target.closest("[data-remove-slot]")) {
        e.target.closest(".slot-row").remove();
      }
    });
  }


  function waitlistHtml(list, place, students) {
    let html = "";
    if (list.length) {
      html += '<div class="panel" style="margin-bottom:10px">' + list.map((w, i) =>
        '<div class="row"><div class="row-main"><div class="row-title">' + (i + 1) + ". " + esc(w.name) +
          (w.enquiry ? ' <span class="badge muted">Enquiry</span>' : "") + "</div>" +
        '<div class="row-sub">' + ["Waiting since " + esc(fmtDate(new Date(w.since))), w.contact ? esc(w.contact) : "", w.note ? "\u201c" + esc(w.note) + "\u201d" : ""].filter(Boolean).join(" · ") + "</div></div>" +
        '<div class="row-actions">' +
          '<button type="button" class="btn small' + (place ? " primary" : "") + '" data-wl="join" data-wl-id="' + esc(w.id) + '"' + (place ? "" : ' disabled title="The group is full"') + ">" +
            (w.enquiry ? "Make student and add" : "Add to group") + "</button>" +
          '<button type="button" class="btn small ghost" data-wl="remove" data-wl-id="' + esc(w.id) + '">Remove</button></div></div>').join("") + "</div>" +
        (place ? "" : '<p class="hint">The group is full. When a place frees up you get a notification naming who is first.</p>');
    } else {
      html += '<p class="hint">Nobody is waiting. Add a student, or someone who has asked about the group but is not a student yet.</p>';
    }
    html += '<div class="row2">' +
      (students.length ? '<div class="field"><label for="wlStudent">A student</label><select id="wlStudent">' +
        students.map((st) => '<option value="' + esc(st.id) + '">' + esc(st.name) + "</option>").join("") + "</select></div>" +
        '<div class="field"><label>&nbsp;</label><button type="button" class="btn small" data-wl="add-student">Add to waiting list</button></div>' : "") +
      "</div>" +
      '<div class="row2">' + field("wlName", "Or a new enquiry: name", "text", "", 'maxlength="80"') + field("wlContact", "Phone or email", "text", "", 'maxlength="120"') + "</div>" +
      field("wlNote", "Note (optional)", "text", "", 'maxlength="200"') +
      '<div class="btn-row"><button type="button" class="btn small" data-wl="add-enquiry">Add enquiry to waiting list</button></div>';
    return html;
  }

  // Who came to a group's lessons: per student, and the latest sessions.
  function attendanceHtml(a) {
    if (!a.sessions.held && !a.sessions.unmarked) return '<p class="hint">No lessons held in this period yet.</p>';
    let html = '<div class="kv">' +
      metric(String(a.sessions.held), plural(a.sessions.held, "lesson held", "lessons held")) +
      metric(a.averagePresent === null ? "—" : String(a.averagePresent), "students per lesson") +
      metric(String(a.sessions.cancelled), "cancelled") +
      metric(String(a.sessions.unmarked), "not marked") + "</div>";
    if (a.members.length) {
      html += '<div class="log-wrap"><table class="log"><thead><tr><th>Student</th><th class="num">There</th><th class="num">Missed</th><th class="num">Told us</th><th class="num">Rate</th></tr></thead><tbody>' +
        a.members.map((m) => "<tr><td>" + esc(m.name) + (m.current ? "" : ' <span class="badge muted">left</span>') + '</td><td class="num">' + m.attended +
          '</td><td class="num">' + m.missed + '</td><td class="num">' + m.told + '</td><td class="num">' +
          (m.rate === null ? "—" : (m.rate < 75 ? '<b class="warn-text">' + m.rate + "%</b>" : m.rate + "%")) + "</td></tr>").join("") +
        "</tbody></table></div>";
    }
    if (a.recent.length) {
      html += '<div class="panel" style="margin-top:10px">' + a.recent.map((r) =>
        '<div class="row"><div class="row-main"><div class="row-title">' + esc(fmtDateTime(r.start)) + "</div>" +
        '<div class="row-sub">' + r.present + " there" + (r.absent.length ? " · missed: " + esc(r.absent.join(", ")) : " · everyone came") + "</div></div></div>").join("") + "</div>";
    }
    return html + '<p class="hint">Missed counts lessons marked as a no-show (they still use a lesson). "Told us" means the student said in advance they could not come. Rates under 75% are highlighted.</p>';
  }

  function openGroupDetails(groupId) {
    const g = groupById(groupId);
    if (!g) return toast("That group no longer exists", "error");
    const members = g.memberDetails || [];
    const memberIds = Array.isArray(g.members) ? g.members : [];
    const full = !!g.maxSize && members.length >= g.maxSize;
    const candidates = state.students.filter((s) => memberIds.indexOf(s.id) === -1);
    const next = nextGroupLesson(g.id);
    const counts = members.map((m) => Number(m.remaining || 0));
    const differ = counts.length > 1 && Math.max.apply(null, counts) !== Math.min.apply(null, counts);

    const body =
      '<div class="kv">' +
        metric(members.length + (g.maxSize ? " / " + g.maxSize : ""), "students") +
        metric(slotText(g.slots), "weekly time") +
        metric(next ? fmtDate(toDate(next.start)) : "—", "next lesson") +
      "</div>" +
      '<div class="section-title">Students</div>' +
      (members.length
        ? '<div class="panel" style="margin-bottom:12px">' + members.map((m) =>
            '<div class="row"><div class="row-main"><div class="row-title">' + esc(m.name) + "</div>" +
            '<div class="row-sub">' + m.remaining + " " + plural(Number(m.remaining), "lesson", "lessons") + " left" + (m.paused ? " · paused" : "") + "</div></div>" +
            (m.unpaid ? '<span class="badge soon">Not paid</span>' : "") +
            '<div class="row-actions"><button type="button" class="btn small ghost" data-remove-member="' + m.id + '">Remove</button></div></div>').join("") + "</div>"
        : '<p class="hint">No students in this group yet.</p>') +
      (candidates.length
        ? '<div class="row2" data-owner-only><div class="field"><label for="addMember">Add a student</label><select id="addMember">' +
          candidates.map((s) => '<option value="' + s.id + '">' + esc(s.name) + "</option>").join("") + "</select></div>" +
          '<div class="field"><label>&nbsp;</label><button type="button" class="btn small primary" data-add-member' + (full ? " disabled" : "") + ">Add to group</button></div></div>"
        : '<p class="hint" data-owner-only>Every student is already in this group.</p>') +
      (full ? '<p class="hint">This group is full (' + g.maxSize + " students at most)." + (owner ? " Put new students on the waiting list below." : "") + "</p>" : "") +
      (differ ? '<p class="hint">Students have different numbers of lessons left — that is normal after absences.</p>' : "") +
      '<p class="hint" style="margin-top:12px">Removing a student takes away their future group lessons only. The lessons they have left stay with them.</p>' +
      (owner ? '<div class="section-title">Waiting list</div><div data-waitlist><p class="hint">Loading…</p></div>' : "") +
      '<div class="section-title">Attendance</div>' +
      '<div class="field" style="max-width:220px"><label for="attDays">Period</label><select id="attDays" data-att-days>' +
        '<option value="30">Last 30 days</option><option value="90" selected>Last 3 months</option><option value="0">Since the group started</option></select></div>' +
      '<div data-attendance><p class="hint">Loading…</p></div>' +
      (owner ? '<div class="section-title">Cover</div>' + coverHtml(g, "Nobody is covering. A cover teacher sees this group's students and runs its lessons until the date you choose.") : "");

    const modal = openModal({
      title: g.name,
      body: body,
      extra: '<button type="button" class="btn danger small" data-delete-group>Delete group</button>',
      cancelLabel: "Close",
      wide: true
    });

    const showAttendance = async (days) => {
      const box = modal.dialog.querySelector("[data-attendance]");
      if (!box) return;
      try {
        box.innerHTML = attendanceHtml(await api("GET", "/api/groups/" + g.id + "/attendance?days=" + days));
      } catch (err) {
        box.innerHTML = '<p class="hint">' + esc(err.message) + "</p>";
      }
    };
    showAttendance(90);

    // Waiting list (owner): who waits, in order, and adding someone to it.
    let waitlist = [];
    const showWaitlist = async () => {
      const box = modal.dialog.querySelector("[data-waitlist]");
      if (!box) return;
      try {
        const r = await api("GET", "/api/groups/" + g.id + "/waitlist");
        waitlist = r.waitlist || [];
        box.innerHTML = waitlistHtml(waitlist, r.hasPlace, candidates.filter((c) => !waitlist.some((w) => w.studentId === c.id)));
      } catch (err) {
        box.innerHTML = '<p class="hint">' + esc(err.message) + "</p>";
      }
    };
    if (owner) showWaitlist();
    const reopen = async () => { await loadGroups(); modal.close(); openGroupDetails(g.id); };
    modal.dialog.addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-wl]");
      if (!btn) return;
      const act = btn.getAttribute("data-wl");
      const id = btn.getAttribute("data-wl-id");
      const entry = waitlist.find((w) => w.id === id);
      try {
        if (act === "add-student" || act === "add-enquiry") {
          const body = act === "add-student"
            ? { studentId: modal.form.querySelector("#wlStudent").value, note: modal.form.querySelector("#wlNote").value }
            : { name: modal.form.querySelector("#wlName").value, contact: modal.form.querySelector("#wlContact").value, note: modal.form.querySelector("#wlNote").value };
          btn.disabled = true;
          await api("POST", "/api/groups/" + g.id + "/waitlist", body);
          toast("Added to the waiting list");
          await reopen();
        } else if (act === "remove" && entry) {
          if (!confirmAction("Take " + entry.name + " off the waiting list?")) return;
          btn.disabled = true;
          await api("POST", "/api/groups/" + g.id + "/waitlist/" + id + "/remove", {});
          toast("Removed from the waiting list");
          await reopen();
        } else if (act === "join" && entry) {
          if (entry.enquiry) {
            // An enquiry becomes a student first (package and price), then joins.
            modal.close();
            openStudentForm(null, {
              prefill: { name: entry.name, phone: /^[+\d][\d\s()-]{5,}$/.test(entry.contact) ? entry.contact : "", note: entry.note || "" },
              onCreated: async (student) => {
                try {
                  await api("POST", "/api/groups/" + g.id + "/waitlist/" + id + "/add", { studentId: student.id });
                  toast(student.name + " added and joined " + g.name);
                } catch (err) {
                  toast(student.name + " was added as a student, but not to the group: " + err.message, "error");
                }
                await loadGroups();
                openGroupDetails(g.id);
              }
            });
            return;
          }
          btn.disabled = true;
          await api("POST", "/api/groups/" + g.id + "/waitlist/" + id + "/add", {});
          toast(entry.name + " joined " + g.name);
          await reopen();
        }
      } catch (err) {
        toast(err.message, "error");
        btn.disabled = false;
      }
    });
    modal.dialog.querySelector("[data-att-days]").addEventListener("change", (e) => showAttendance(e.target.value));

    modal.dialog.addEventListener("click", async (e) => {
      const add = e.target.closest("[data-add-member]");
      const remove = e.target.closest("[data-remove-member]");
      const del = e.target.closest("[data-delete-group]");
      const coverAdd = e.target.closest("[data-cover-add]");
      const coverEnd = e.target.closest("[data-cover-remove]");
      try {
        if (coverAdd) {
          const who = modal.form.querySelector("#coverWho").value;
          const day = modal.form.querySelector("#coverUntil").value;
          const p = day.split("-").map(Number);
          const until = new Date(p[0], p[1] - 1, p[2], 23, 59, 0, 0);
          if (!day || isNaN(until.getTime())) return toast("Choose the last day of the cover.", "error");
          const from = startDay(modal.form.querySelector("#coverFrom").value);
          if (from && from > until) return toast("The cover must start before it ends.", "error");
          coverAdd.disabled = true;
          await saveCover(g, liveCoverOf(g).concat([{ uid: who, until: until.toISOString(), from: from ? from.toISOString() : "" }]), "groups");
          toast(staffName(who) + (from ? " will cover " + g.name + " from " + fmtDate(from) : " now covers " + g.name));
          await loadGroups();
          modal.close();
          openGroupDetails(g.id);
        } else if (coverEnd) {
          const uid = coverEnd.getAttribute("data-cover-remove");
          if (!confirmAction("End " + staffName(uid) + "'s cover of " + g.name + " now? They stop running its lessons straight away.")) return;
          coverEnd.disabled = true;
          await saveCover(g, liveCoverOf(g).filter((c) => c.uid !== uid), "groups");
          toast("Cover ended");
          await loadGroups();
          modal.close();
          openGroupDetails(g.id);
        } else if (add) {
          add.disabled = true;
          await api("POST", "/api/groups/" + g.id + "/members", { studentId: modal.form.querySelector("#addMember").value });
          toast("Student added");
          await loadGroups();
          modal.close();
          openGroupDetails(g.id);
        } else if (remove) {
          const sid = remove.getAttribute("data-remove-member");
          const student = byId(sid);
          if (!confirmAction("Remove " + (student ? student.name : "this student") + " from the group? Their future group lessons are removed and the lessons they have left are kept.")) return;
          remove.disabled = true;
          await api("DELETE", "/api/groups/" + g.id + "/members/" + sid);
          toast("Student removed");
          await loadGroups();
          modal.close();
          openGroupDetails(g.id);
        } else if (del) {
          if (!confirmAction("Delete " + g.name + "? Future group lessons are removed for everyone. Their lessons left and history are kept.")) return;
          del.disabled = true;
          await api("DELETE", "/api/groups/" + g.id);
          toast("Group deleted");
          modal.close();
          await loadGroups();
          load();
        }
      } catch (err) {
        toast(err.message, "error");
        if (add) add.disabled = false;
        if (remove) remove.disabled = false;
        if (del) del.disabled = false;
        if (coverAdd) coverAdd.disabled = false;
        if (coverEnd) coverEnd.disabled = false;
      }
    });
  }

  async function openGroupLinks(groupId) {
    const g = groupById(groupId);
    if (!g) return toast("That group no longer exists", "error");
    let posts = [];
    try {
      posts = (await api("GET", "/api/groups/" + g.id + "/posts")).posts || [];
    } catch (e) {
      posts = [];
    }
    const body =
      '<div class="section-title">Video call link</div>' +
      field("gCall", "Link", "text", g.callUrl || "", 'placeholder="https://zoom.us/j/..."' + (owner ? "" : " readonly")) +
      '<div class="btn-row" style="margin-bottom:6px"><button type="button" class="btn small" data-save-call>Save link</button>' +
        (g.callUrl ? '<a class="btn small ghost" href="' + esc(g.callUrl) + '" target="_blank" rel="noopener noreferrer">Open the call</a>' : "") + "</div>" +
      '<div class="help" style="margin-bottom:6px">Students see a Join button in their app. Everyone in the group is told when the link changes.</div>' +
      '<div class="section-title">Materials</div>' +
      (posts.length
        ? '<div class="panel" style="margin-bottom:12px">' + posts.map((p) =>
            '<div class="row"><div class="row-main"><div class="row-title">' + esc(p.title) + "</div>" +
            '<div class="row-sub"><a href="' + esc(p.url) + '" target="_blank" rel="noopener noreferrer">' + esc(p.url) + "</a>" +
            (p.note ? " · " + esc(p.note) : "") + "</div></div>" +
            '<div class="row-actions"><button type="button" class="btn small ghost" data-remove-post="' + p.id + '">Remove</button></div></div>').join("") + "</div>"
        : '<p class="hint">No materials yet.</p>') +
      '<div class="row2">' +
        field("pTitle", "Title", "text", "", 'maxlength="120" placeholder="e.g. Worksheet 1"') +
        field("pUrl", "Link", "text", "", 'placeholder="https://drive.google.com/..."') +
      "</div>" +
      field("pNote", "Note (optional)", "text", "", 'maxlength="300"') +
      '<div class="btn-row"><button type="button" class="btn small primary" data-add-post>Add material</button></div>' +
      '<div class="help">Links only — the file itself stays where you put it (Google Drive, Dropbox, YouTube…). Everyone in the group is told when you add something.</div>';

    const modal = openModal({ title: "Link and materials — " + g.name, body: body, cancelLabel: "Close", wide: true });

    modal.dialog.addEventListener("click", async (e) => {
      const save = e.target.closest("[data-save-call]");
      const add = e.target.closest("[data-add-post]");
      const remove = e.target.closest("[data-remove-post]");
      try {
        if (save) {
          save.disabled = true;
          await api("PATCH", "/api/groups/" + g.id, { callUrl: modal.form.querySelector("#gCall").value.trim() });
          toast("Call link saved");
          await loadGroups();
          modal.close();
          openGroupLinks(g.id);
        } else if (add) {
          add.disabled = true;
          await api("POST", "/api/groups/" + g.id + "/posts", {
            title: modal.form.querySelector("#pTitle").value.trim(),
            url: modal.form.querySelector("#pUrl").value.trim(),
            note: modal.form.querySelector("#pNote").value.trim()
          });
          toast("Material added");
          modal.close();
          openGroupLinks(g.id);
        } else if (remove) {
          remove.disabled = true;
          await api("DELETE", "/api/groups/" + g.id + "/posts/" + remove.getAttribute("data-remove-post"));
          toast("Material removed");
          modal.close();
          openGroupLinks(g.id);
        }
      } catch (err) {
        toast(err.message, "error");
        if (save) save.disabled = false;
        if (add) add.disabled = false;
        if (remove) remove.disabled = false;
      }
    });
  }

  function openGroupPackage(groupId) {
    const g = groupById(groupId);
    if (!g) return toast("That group no longer exists", "error");
    const modal = openModal({
      title: "New package for " + g.name,
      body: '<p class="hint" style="margin-bottom:14px">Every student in this group gets the same number of lessons, each with their own payment row. Leftover lessons are carried over.</p>' +
        field("pSize", "Lessons in the new package", "number", 10, 'min="1" step="1"') +
        '<div class="row2">' +
          field("pPrice", "Price per student (optional)", "number", "", 'min="0" step="0.01" placeholder="e.g. 300"') +
          '<div class="field"><label for="pPaid">Payment</label><select id="pPaid"><option value="0">Not paid yet</option><option value="1">Already paid</option></select></div>' +
        "</div>" +
        field("pNote", "Note (optional)", "text", "", 'maxlength="120" placeholder="e.g. bank transfer"'),
      submitLabel: "Add package",
      onSubmit: async (form) => {
        const res = await api("POST", "/api/groups/" + g.id + "/package", {
          size: Number(form.querySelector("#pSize").value),
          amount: form.querySelector("#pPrice").value,
          paid: form.querySelector("#pPaid").value === "1",
          note: form.querySelector("#pNote").value.trim()
        });
        toast("Package added for " + res.students + " " + plural(res.students, "student", "students"));
        modal.close();
        loadGroups();
        loadMoney();
        load();
      }
    });
  }

  function openGroupMove(item) {
    const start = toDate(item.start);
    const modal = openModal({
      title: "Group lesson — " + item.groupName,
      body: '<p class="hint" style="margin-bottom:12px">This changes the lesson for every student in the group. Students cannot move group lessons themselves.</p>' +
        field("gmStart", "Date and time", "datetime-local", toLocalInput(start), "required") +
        field("gmDuration", "Minutes", "number", item.duration, 'min="10" max="240" step="5"') +
        '<div class="field"><label for="gmNote">Note</label><textarea id="gmNote" maxlength="300">' + esc(item.note || "") + "</textarea></div>",
      submitLabel: "Save lesson",
      onSubmit: async (form) => {
        const value = form.querySelector("#gmStart").value;
        const when = new Date(value);
        if (!value || isNaN(when.getTime())) throw new Error("Choose a date and time.");
        await api("PATCH", "/api/group-lessons", {
          groupId: item.group,
          start: item.start,
          newStart: when.toISOString(),
          duration: Number(form.querySelector("#gmDuration").value) || 60,
          note: form.querySelector("#gmNote").value.trim()
        });
        toast("Group lesson updated");
        modal.close();
        load();
      }
    });
  }

  function openGroupNote(item) {
    const modal = openModal({
      title: "Note — " + item.groupName,
      body: '<p class="hint" style="margin-bottom:12px">' + esc(fmtDateTime(item.start)) + ". Every student in the group sees this note.</p>" +
        '<div class="field"><label for="gnText">What was covered, and any homework</label><textarea id="gnText" maxlength="300">' + esc(item.note || "") + "</textarea></div>",
      submitLabel: "Save note",
      onSubmit: async (form) => {
        await api("PATCH", "/api/group-lessons", { groupId: item.group, start: item.start, note: form.querySelector("#gnText").value.trim() });
        toast("Note saved");
        modal.close();
        load();
      }
    });
  }

  /* ---------- events ---------- */

  async function onAct(e) {
    const btn = e.target.closest("[data-act]");
    if (!btn) return;
    const act = btn.getAttribute("data-act");
    const id = btn.getAttribute("data-id");
    if (!owner && OWNER_ACTS.indexOf(act) !== -1) return;

    if (act === "scope") {
      state.scope = btn.getAttribute("data-scope") === "mine" ? "mine" : "school";
      state.attn = "";
      if (state.scope === "mine" && (state.studentFilter === "due" || state.studentFilter === "unpaid")) state.studentFilter = "all";
      try { localStorage.setItem("ownerScope", state.scope); } catch (err) { /* private mode */ }
      render();
    } else if (act === "tab") {
      state.tab = btn.getAttribute("data-tab");
      if (state.tab === "schedule") load();
      else if (state.tab === "reports") loadReport();
      else if (state.tab === "groups") loadGroups();
      else if (state.tab === "requests") loadTimeOff();
      render();
    } else if (act === "attn") {
      const key = btn.getAttribute("data-key");
      state.attn = state.attn === key ? "" : key;
      render();
    } else if (act === "students-filter") {
      // Pressing the filter that is already on turns it off.
      const f = btn.getAttribute("data-filter");
      state.studentFilter = state.studentFilter === f ? "all" : f;
      render();
    } else if (act === "students-clear") {
      state.studentFilter = "all";
      state.search = "";
      render();
    } else if (act === "students-view") {
      state.studentView = btn.getAttribute("data-view") === "list" ? "list" : "cards";
      try { localStorage.setItem("studentView", state.studentView); } catch (err) { /* not remembered */ }
      render();
    } else if (act === "toggle-archived") {
      const kind = btn.getAttribute("data-kind") || "students";
      state.archivedView[kind] = !state.archivedView[kind];
      render();
    } else if (act === "archive-student" || act === "restore-student") {
      const archived = act === "archive-student";
      const s = byId(id);
      const upcoming = state.scheduledLessons.filter((l) => {
        const d = toDate(l.start);
        return l.student === id && d && d.getTime() > Date.now();
      }).length;
      const lessonsText = upcoming
        ? " Their " + upcoming + " upcoming " + plural(upcoming, "lesson is", "lessons are") + " cancelled and come back if you restore them."
        : "";
      if (archived && !confirmAction("Archive " + (s ? s.name : "this student") + "? They are taken off this page, no new lessons are booked, and they stop getting reminders." + lessonsText + " Nothing is deleted and you can bring them back.")) return;
      btn.disabled = true;
      try {
        const res = await api("PATCH", "/api/students/" + id, { archived: archived });
        const n = archived ? res.lessonsCancelled : res.lessonsRestored;
        toast((archived ? "Student archived" : "Student restored") +
          (n ? " · " + n + " " + plural(n, "lesson", "lessons") + (archived ? " cancelled" : " put back") : ""));
        load();
      } catch (err) {
        toast(err.message, "error");
        btn.disabled = false;
      }
    } else if (act === "archive-group" || act === "restore-group") {
      const archived = act === "archive-group";
      const g = groupById(id);
      if (archived && !confirmAction("Archive " + (g ? g.name : "this group") + "? It is taken off this page and no new group lessons are created. The lessons its students already have stay, and you can bring the group back.")) return;
      btn.disabled = true;
      try {
        await api("PATCH", "/api/groups/" + id, { archived: archived });
        toast(archived ? "Group archived" : "Group restored");
        loadGroups();
        load();
      } catch (err) {
        toast(err.message, "error");
        btn.disabled = false;
      }
    } else if (act === "add-student") {
      openStudentForm(null);
    } else if (act === "edit-student") {
      openStudentForm(byId(id));
    } else if (act === "details") {
      openDetails(id);
    } else if (act === "package") {
      openPackage(id);
    } else if (act === "adjust") {
      openAdjust(id);
    } else if (act === "lesson-done") {
      openLessonDone(id);
    } else if (act === "lesson-done-id" || act === "lesson-noshow-id") {
      const lesson = findLesson(id);
      if (!lesson) return;
      const noShow = act === "lesson-noshow-id";
      if (noShow && !confirmAction("Record a no-show? The student did not come; the lesson is taken from their package and the teacher is paid.")) return;
      btn.disabled = true;
      try {
        await api("POST", "/api/students/" + lesson.student + "/lesson-done", { lessonId: lesson.id, noShow: noShow });
        toast(noShow ? "No-show recorded" : "Lesson recorded");
        load();
      } catch (err) {
        toast(err.message, "error");
        btn.disabled = false;
      }
    } else if (act === "add-lessons") {
      openBulkLessonForm();
    } else if (act === "add-lesson") {
      if (!state.students.length) return toast("Add a student first", "error");
      openLessonForm(null);
    } else if (act === "edit-lesson") {
      const lesson = findLesson(id);
      if (lesson) openLessonForm(lesson);
    } else if (act === "cancel-lesson") {
      if (!confirmAction("Cancel this lesson? The student keeps their lesson credit.")) return;
      try {
        await api("PATCH", "/api/lessons/" + id, { status: "cancelled" });
        toast("Lesson cancelled");
        load();
      } catch (err) {
        toast(err.message, "error");
      }
    } else if (act === "delete-lesson") {
      if (!confirmAction("Delete this lesson from the schedule?")) return;
      try {
        await api("DELETE", "/api/lessons/" + id);
        toast("Lesson deleted");
        load();
      } catch (err) {
        toast(err.message, "error");
      }
    } else if (act === "approve" || act === "decline" || act === "approve-waive") {
      btn.disabled = true;
      try {
        const decided = await sendWithClash((allowClash) => api("POST", "/api/lessons/" + id + "/decision",
          { approve: act !== "decline", waive: act === "approve-waive", allowClash: allowClash }));
        if (!decided) {
          btn.disabled = false;
          return;
        }
        toast(act === "decline" ? "Request declined" : decided.late ? "Late cancellation recorded: the lesson counts" : act === "approve-waive" ? "Cancelled; the student keeps the credit" : "Request approved");
        load();
      } catch (err) {
        toast(err.message, "error");
        btn.disabled = false;
      }
    } else if (act === "cal-prev") {
      state.calMonth = new Date(state.calMonth.getFullYear(), state.calMonth.getMonth() - 1, 1);
      state.calDay = "";
      render();
      loadMonth();
    } else if (act === "cal-next") {
      state.calMonth = new Date(state.calMonth.getFullYear(), state.calMonth.getMonth() + 1, 1);
      state.calDay = "";
      render();
      loadMonth();
    } else if (act === "cal-today") {
      const now = new Date();
      state.calMonth = monthStart(now);
      state.calDay = dayKey(now);
      render();
      loadMonth();
    } else if (act === "cal-view") {
      const view = btn.getAttribute("data-view");
      state.calView = view === "list" || view === "week" ? view : "calendar";
      if (state.calView === "week") loadWeek();
      render();
    } else if (act === "cal-day") {
      state.calDay = btn.getAttribute("data-date") || "";
      render();
    } else if (act === "add-lesson-day") {
      if (!state.students.length) return toast("Add a student first", "error");
      openLessonForm(null, btn.getAttribute("data-date"));
    } else if (act === "undo-done") {
      if (!confirmAction("Put this lesson back on the schedule and add 1 lesson back to the count?")) return;
      btn.disabled = true;
      try {
        await api("POST", "/api/lessons/" + id + "/undo-done", {});
        toast("Lesson put back");
        load();
      } catch (err) {
        toast(err.message, "error");
        btn.disabled = false;
      }
    } else if (act === "restore-lesson") {
      btn.disabled = true;
      try {
        await api("PATCH", "/api/lessons/" + id, { status: "scheduled" });
        toast("Lesson restored");
        load();
      } catch (err) {
        toast(err.message, "error");
        btn.disabled = false;
      }
    } else if (act === "note-lesson") {
      const lesson = findLesson(id);
      if (lesson) openNote(lesson);
    } else if (act === "skip-date") {
      const date = btn.getAttribute("data-date");
      if (!confirmAction("Cancel every lesson on this day for all students? They keep their lesson credit, and the day stays free afterwards.")) return;
      btn.disabled = true;
      try {
        const res = await api("POST", "/api/schedule/skip-date", { date: date });
        toast(res.cancelled ? res.cancelled + " " + plural(res.cancelled, "lesson", "lessons") + " cancelled" : "No lessons on that day");
        load();
      } catch (err) {
        toast(err.message, "error");
        btn.disabled = false;
      }
    } else if (act === "restore-date") {
      const date = btn.getAttribute("data-date");
      btn.disabled = true;
      try {
        const res = await api("POST", "/api/schedule/restore-date", { date: date });
        toast(res.restored + " " + plural(res.restored, "lesson", "lessons") + " put back");
        load();
      } catch (err) {
        toast(err.message, "error");
        btn.disabled = false;
      }
    } else if (act === "toggle-paid") {
      const paid = btn.getAttribute("data-paid") === "1";
      btn.disabled = true;
      try {
        await api("POST", "/api/payments/" + id + "/paid", { paid: paid });
        toast(paid ? "Marked as paid" : "Marked as not paid");
        loadMoney().then(refreshPaymentsInDialogs);
      } catch (err) {
        toast(err.message, "error");
        btn.disabled = false;
      }
    } else if (act === "day-done") {
      const date = btn.getAttribute("data-date");
      if (!confirmAction("Mark every lesson on this day that has already happened as done? Each student loses one lesson from their package.")) return;
      btn.disabled = true;
      try {
        const res = await api("POST", "/api/day/done", { date: date });
        toast(res.done ? res.done + " " + plural(res.done, "lesson", "lessons") + " marked done" : "Nothing to mark");
        load();
      } catch (err) {
        toast(err.message, "error");
        btn.disabled = false;
      }
    } else if (act === "day-undo") {
      const date = btn.getAttribute("data-date");
      if (!confirmAction("Put the lessons of this day back on the schedule? Each student gets their lesson back.")) return;
      btn.disabled = true;
      try {
        const res = await api("POST", "/api/day/undo", { date: date });
        toast(res.putBack ? res.putBack + " " + plural(res.putBack, "lesson", "lessons") + " put back" : "Nothing to put back");
        load();
      } catch (err) {
        toast(err.message, "error");
        btn.disabled = false;
      }
    } else if (act === "pay-all") {
      const unpaid = state.payments.filter((p) => p.student === id && !p.paid);
      if (!unpaid.length) return;
      btn.disabled = true;
      try {
        for (const p of unpaid) {
          await api("POST", "/api/payments/" + p.id + "/paid", { paid: true });
        }
        toast("Marked as paid");
        loadMoney();
      } catch (err) {
        toast(err.message, "error");
        btn.disabled = false;
      }
    } else if (act === "reply-message") {
      // Answering a message also takes it off the unread count.
      const notif = btn.getAttribute("data-notif");
      if (notif) markNotificationRead(notif).catch(() => {});
      openMessage(id);
    } else if (act === "mark-read") {
      btn.disabled = true;
      try {
        await markNotificationRead(btn.getAttribute("data-notif"));
      } catch (err) {
        toast("Could not update", "error");
        btn.disabled = false;
      }
    } else if (act === "record-payment") {
      openRecordPayment(id);
    } else if (act === "edit-payment") {
      openEditPayment(id);
    } else if (act === "export") {
      btn.disabled = true;
      try {
        await exportCsv(btn.getAttribute("data-kind"));
      } catch (err) {
        toast(err.message || "Could not prepare the download", "error");
      }
      btn.disabled = false;
    } else if (act === "add-group") {
      openGroupForm(null);
    } else if (act === "group-edit") {
      openGroupForm(groupById(id));
    } else if (act === "group-details") {
      openGroupDetails(id);
    } else if (act === "group-links") {
      openGroupLinks(id);
    } else if (act === "group-package") {
      openGroupPackage(id);
    } else if (act === "group-done") {
      btn.disabled = true;
      try {
        const res = await api("POST", "/api/group-lessons/done", { groupId: btn.getAttribute("data-group"), start: btn.getAttribute("data-start") });
        toast(res.skipped && res.skipped.length
          ? "Recorded for " + res.done + ". No lessons left for " + res.skipped.join(", ")
          : "Lesson recorded for " + res.done + " " + plural(res.done, "student", "students"));
        load();
        loadGroups();
      } catch (err) {
        toast(err.message, "error");
        btn.disabled = false;
      }
    } else if (act === "group-undo") {
      btn.disabled = true;
      try {
        const res = await api("POST", "/api/group-lessons/undo", { groupId: btn.getAttribute("data-group"), start: btn.getAttribute("data-start") });
        toast(res.restored + " " + plural(res.restored, "lesson", "lessons") + " put back");
        load();
        loadGroups();
      } catch (err) {
        toast(err.message, "error");
        btn.disabled = false;
      }
    } else if (act === "group-cancel") {
      if (!confirmAction("Cancel this group lesson for every student? They keep their lesson credit.")) return;
      btn.disabled = true;
      try {
        await api("PATCH", "/api/group-lessons", { groupId: btn.getAttribute("data-group"), start: btn.getAttribute("data-start"), status: "cancelled" });
        toast("Group lesson cancelled");
        load();
      } catch (err) {
        toast(err.message, "error");
        btn.disabled = false;
      }
    } else if (act === "group-restore") {
      btn.disabled = true;
      try {
        await api("PATCH", "/api/group-lessons", { groupId: btn.getAttribute("data-group"), start: btn.getAttribute("data-start"), status: "scheduled" });
        toast("Group lesson put back");
        load();
      } catch (err) {
        toast(err.message, "error");
        btn.disabled = false;
      }
    } else if (act === "group-delete") {
      if (!confirmAction("Delete this group lesson for every student?")) return;
      btn.disabled = true;
      try {
        await api("DELETE", "/api/group-lessons", { groupId: btn.getAttribute("data-group"), start: btn.getAttribute("data-start") });
        toast("Group lesson deleted");
        load();
      } catch (err) {
        toast(err.message, "error");
        btn.disabled = false;
      }
    } else if (act === "group-move") {
      const item = findGroupItem(btn.getAttribute("data-group"), btn.getAttribute("data-start"));
      if (item) openGroupMove(item);
    } else if (act === "group-note") {
      const item = findGroupItem(btn.getAttribute("data-group"), btn.getAttribute("data-start"));
      if (item) openGroupNote(item);
    } else if (act === "settings") {
      openSettings();
    } else if (act === "review-unmarked") {
      state.tab = "schedule";
      load();
      render();
      const list = root.querySelector(".unmarked-list");
      if (list) list.scrollIntoView({ behavior: "smooth", block: "start" });
    } else if (act === "week-prev" || act === "week-next" || act === "week-today") {
      if (act === "week-today") state.weekStart = mondayOf(new Date());
      else {
        const shift = act === "week-prev" ? -7 : 7;
        state.weekStart = new Date(state.weekStart.getFullYear(), state.weekStart.getMonth(), state.weekStart.getDate() + shift);
      }
      render();
      loadWeek();
    } else if (act === "timeoff-add") {
      if (owner && !state.staffLoaded) await loadStaff();
      openTimeOff();
    } else if (act === "timeoff-approve" || act === "timeoff-decline" || act === "timeoff-withdraw" || act === "timeoff-cancel" || act === "timeoff-cover") {
      const id = btn.getAttribute("data-id");
      const t = state.timeOff.find((x) => x.id === id);
      if (!t) return;
      let path = "/api/time-off/" + encodeURIComponent(id);
      let body = {};
      let done = "Saved";
      if (act === "timeoff-approve" || act === "timeoff-decline") { path += "/decide"; body = { approve: act === "timeoff-approve" }; done = act === "timeoff-approve" ? "Approved" : "Declined"; }
      else if (act === "timeoff-withdraw") {
        if (!confirmAction("Withdraw your time off request for " + timeOffDaysText(t) + "?")) return;
        path += "/cancel"; done = "Withdrawn";
      } else if (act === "timeoff-cancel") {
        if (!confirmAction("Cancel " + t.name + "'s time off for " + timeOffDaysText(t) + "?" + (t.coverBy ? " Cover already set stays until you end it in Settings → Staff." : ""))) return;
        path += "/cancel"; done = "Time off cancelled";
      } else {
        const sel = root.querySelector('[data-timeoff-by="' + id + '"]');
        if (!sel) return;
        path += "/cover"; body = { by: sel.value };
      }
      btn.disabled = true;
      try {
        const r = await api("POST", path, body);
        if (act === "timeoff-cover") {
          const n = (r.changed || []).length + (r.groups || []).length;
          const skipped = (r.skipped || []).map((x) => x.name + " (" + x.reason + ")");
          toast(n ? "Cover set for " + n + " " + plural(n, "student or group", "students and groups") + (skipped.length ? ". Skipped: " + skipped.join(", ") : "")
            : skipped.length ? "Nothing changed. Skipped: " + skipped.join(", ") : "Already covered", skipped.length && !n ? "error" : undefined);
        } else toast(done);
        loadTimeOff();
      } catch (err) {
        toast(err.message, "error");
        btn.disabled = false;
      }
    } else if (act === "pay-change") {
      if (!state.staffLoaded) await loadStaff();
      const current = btn.getAttribute("data-uid");
      const ids = btn.getAttribute("data-ids").split(",");
      const modal = openModal({
        title: "Who taught this lesson?",
        body: '<p class="hint" style="margin-bottom:12px">' + esc(btn.getAttribute("data-label")) + ". The pay moves to the teacher you choose; both teachers get a notice." +
          (ids.length > 1 ? " This changes it for every member of the group session." : "") + "</p>" +
          '<div class="field"><label for="tbWho">Taught by</label><select id="tbWho">' +
          state.staff.map((x) => '<option value="' + esc(x.uid) + '"' + (x.uid === current ? " selected" : "") + ">" + esc((x.name || x.email) + (x.self ? " (you)" : "")) + "</option>").join("") +
          "</select></div>",
        submitLabel: "Save",
        onSubmit: async (form) => {
          const who = form.querySelector("#tbWho").value;
          if (who !== current) await api("POST", "/api/pay/taught-by", { lessonIds: ids, taughtBy: who });
          toast(who === current ? "No change" : "Saved");
          modal.close();
          loadReport();
        }
      });
    } else if (act === "pay-download") {
      downloadPay();
    } else if (act === "pay-mark" || act === "pay-unmark") {
      const t = state.pay && state.pay.teachers.find((x) => x.uid === btn.getAttribute("data-uid"));
      if (!t) return;
      if (act === "pay-mark") return openMarkPaid(t);
      if (!confirmAction("Undo the payment recorded for " + t.name + " for " + monthLabel(state.reportMonth) + "?")) return;
      btn.disabled = true;
      try {
        await api("POST", "/api/pay/unpaid", { uid: t.uid, month: payMonthKey() });
        toast("Payment removed");
        loadReport();
      } catch (err) {
        toast(err.message, "error");
        btn.disabled = false;
      }
    } else if (act === "pay-assign") {
      const sel = btn.closest(".row").querySelector("select");
      btn.disabled = true;
      try {
        await api("POST", "/api/pay/taught-by", { lessonIds: btn.getAttribute("data-ids").split(","), taughtBy: sel.value });
        toast("Saved");
        loadReport();
      } catch (err) {
        toast(err.message, "error");
        btn.disabled = false;
      }
    } else if (act === "report-prev" || act === "report-next" || act === "report-today") {
      if (act === "report-today") state.reportMonth = monthStart(new Date());
      else {
        const shift = act === "report-prev" ? -1 : 1;
        state.reportMonth = new Date(state.reportMonth.getFullYear(), state.reportMonth.getMonth() + shift, 1);
      }
      render();
      loadReport();
    } else if (act === "bell") {
      openNotifications(state.notifications, load);
    } else if (act === "signout") {
      clearOfflineData();
      cleanup();
      await logout();
      boot();
    } else if (act === "push-on" || act === "push-off" || act === "push-menu" || act === "push-help") {
      await handlePushAction(act, render);
    } else if (act === "install") {
      await handleInstallAction();
    }
  }

  // Buttons with data-act also appear inside dialogs, and a dialog sits outside the page
  // root, so listen on the whole document. Removing first keeps one listener only.
  if (activeDocClick) document.removeEventListener("click", activeDocClick);
  activeDocClick = onAct;
  document.addEventListener("click", onAct);
  activeTutorCleanup = cleanup;

  root.oninput = (e) => {
    if (e.target && e.target.id === "search") {
      state.search = e.target.value;
      render();
    }
  };

  subscribe();
}
