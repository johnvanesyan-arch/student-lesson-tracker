import { api, logout } from "./api.js";
import { watchStudents, watchLessons, watchNotifications, watchHistory, fetchOwnLessonsRange, watchOwnHistory } from "./data.js";
import { esc, toDate, sameDay, dayLabel, monthLabel, fmtTime, fmtDate, fmtDateTime, fmtRelative, openModal, toast, plural, toLocalInput, isOffline, runOutDate, fmtDateInZone } from "./util.js";
import { headerHtml, handlePushAction, openNotifications, offlineBarHtml, updateOfflineBar, clearOfflineData } from "./views_common.js";
import { handleInstallAction } from "./install.js";
import { push, pushHelp } from "./push.js";
import { saveCache, readCache } from "./offline-cache.js";

const LOG_LABEL = { start: "Package started", lesson: "Lesson done", package: "New package", adjust: "Adjustment", undo: "Lesson undone", referral: "Free lesson for a friend" };
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export async function renderStudent(root, user, boot) {
  const state = { student: null, lessons: [], notifications: [], history: [], calMonth: monthStart(new Date()), calDay: "", calView: "list", calLessons: [], showAllPast: false, groups: [], groupsLoaded: false, packageStart: 0, timezone: "", lateCancelHours: 12, referral: { code: "", link: "" }, cacheUsed: false, sections: { groups: true, upcoming: true, past: true, package: true, history: false } };
  const unsubs = [];
  let timer = null;
  let disposed = false;

  // Firestore listeners push every change to the screen; the calendar loads the open month separately.
  function load() {
    if (state.calView === "calendar") loadMonth();
    loadGroups();
    loadReferral();
  }

  // The app's own time zone, so the "runs out" date reads the same as on the tutor's side.
  async function loadSettings() {
    try {
      const res = await api("GET", "/api/settings");
      state.timezone = res.timezone || "";
      if (typeof res.lateCancelHours === "number") state.lateCancelHours = res.lateCancelHours;
      render();
    } catch (e) {
      // keep the browser's own time zone
    }
  }

  // The student's own link, so they can bring a friend.
  async function loadReferral() {
    try {
      const res = await api("GET", "/api/my/referral");
      state.referral = res && res.link ? res : { code: "", link: "" };
    } catch (e) {
      state.referral = { code: "", link: "" };
    }
    render();
  }

  // The groups, the video call link and the materials come from the server, which checks
  // that this student really is a member before it sends anything.
  let groupsRequest = 0;
  async function loadGroups() {
    const token = ++groupsRequest;
    try {
      const data = await api("GET", "/api/my/groups");
      if (token !== groupsRequest || disposed) return;
      state.groups = Array.isArray(data.groups) ? data.groups : [];
    } catch (e) {
      if (token !== groupsRequest || disposed) return;
      state.groups = [];
    }
    state.groupsLoaded = true;
    render();
  }

  /* ---------- month calendar ---------- */

  const DOW = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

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
      const list = await fetchOwnLessonsRange(user.uid, range.from, range.to);
      if (token !== calRequest || disposed) return;
      state.calLessons = list;
    } catch (e) {
      if (token !== calRequest || disposed) return;
      state.calLessons = [];
    }
    render();
  }

  function lessonsOnDay(date) {
    return state.calLessons.filter((l) => {
      const d = toDate(l.start);
      return d && sameDay(d, date);
    }).sort((a, b) => toDate(a.start) - toDate(b.start));
  }

  function isGroup(lesson) {
    return !!(lesson && lesson.group);
  }

  function ownId() {
    return state.student ? state.student.id : "";
  }

  // Everyone in the group except this student, so they see who they are with.
  function mateNames(members) {
    return (Array.isArray(members) ? members : [])
      .filter((m) => m && m.id !== ownId() && m.name)
      .map((m) => m.name);
  }

  function slotTimeText(time) {
    const parts = String(time || "").split(":");
    if (parts.length < 2) return String(time || "");
    const d = new Date(2000, 0, 1, Number(parts[0]), Number(parts[1]));
    return isNaN(d.getTime()) ? String(time) : fmtTime(d);
  }

  function groupTitle(lesson) {
    return esc(lesson.groupName || "Group lesson") + ' <span class="badge group">Group</span>';
  }

  function lessonRowHtml(lesson) {
    const start = toDate(lesson.start);
    if (isGroup(lesson)) {
      const mates = mateNames(lesson.groupMembers);
      const notice = lesson.absentNotice ? (lesson.absentNotice.note || "") : "";
      return '<div class="row"><div class="time">' + esc(fmtTime(start)) + "</div>" +
        '<div class="row-main"><div class="row-title">' + groupTitle(lesson) + "</div>" +
          '<div class="row-sub">' + esc(dayLabel(start)) + " · " + lesson.duration + " minutes" + (lesson.note ? " · " + esc(lesson.note) : "") + "</div>" +
          (mates.length ? '<div class="row-sub">With ' + esc(mates.join(", ")) + "</div>" : "") +
          (lesson.absentNotice ? '<div class="row-sub">You told your tutor you cannot attend' + (notice ? ": " + esc(notice) : "") + "</div>" : "") +
        "</div>" +
        '<div class="row-actions">' +
          (lesson.absentNotice ? '<span class="badge soon">Not attending</span>' : "") +
          '<button class="btn small ghost" data-act="absent" data-id="' + lesson.id + '">' + (lesson.absentNotice ? "Change note" : "I can&#39;t attend") + "</button>" +
        "</div></div>";
    }
    const pending = lesson.requestStatus === "pending";
    const declined = lesson.requestStatus === "declined";
    return '<div class="row"><div class="time">' + esc(fmtTime(start)) + "</div>" +
      '<div class="row-main"><div class="row-title">' + esc(dayLabel(start)) + "</div>" +
        '<div class="row-sub">' + lesson.duration + " minutes" + (lesson.note ? " · " + esc(lesson.note) : "") + "</div>" +
        (pending ? '<div class="row-sub">Request sent: ' + (lesson.requestType === "cancel" ? "cancel" : "move to " + esc(fmtDateTime(lesson.requestStart))) + " — waiting for your tutor</div>" : "") +
        (declined ? '<div class="row-sub">Your last request was declined. You can ask again.</div>' : "") +
      "</div>" +
      (pending
        ? '<div class="row-actions"><span class="badge pending">Pending</span><button class="btn small ghost" data-act="withdraw" data-id="' + lesson.id + '">Withdraw</button></div>'
        : '<button class="btn small" data-act="request" data-id="' + lesson.id + '">Ask to change</button>') +
      "</div>";
  }

  function pastRowHtml(lesson) {
    const start = toDate(lesson.start);
    const badge = lesson.status === "done" && lesson.lateCancel ? '<span class="badge soon">Late cancellation (counted)</span>' : lesson.status === "done" && lesson.noShow ? '<span class="badge soon">Missed (counted)</span>' : lesson.status === "done" ? '<span class="badge ok">Done</span>' : (lesson.status === "cancelled" ? '<span class="badge muted">Cancelled</span>' : '<span class="badge muted">Missed</span>');
    if (isGroup(lesson)) {
      const mates = mateNames(lesson.groupMembers);
      return '<div class="row past"><div class="time">' + esc(fmtTime(start)) + "</div>" +
        '<div class="row-main"><div class="row-title">' + groupTitle(lesson) + "</div>" +
        '<div class="row-sub">' + esc(dayLabel(start)) + " · " + lesson.duration + " minutes" + (lesson.note ? " · " + esc(lesson.note) : "") + "</div>" +
        (mates.length ? '<div class="row-sub">With ' + esc(mates.join(", ")) + "</div>" : "") +
        "</div>" + badge + "</div>";
    }
    return '<div class="row past"><div class="time">' + esc(fmtTime(start)) + "</div>" +
      '<div class="row-main"><div class="row-title">' + esc(dayLabel(start)) + "</div>" +
      '<div class="row-sub">' + lesson.duration + " minutes" + (lesson.note ? " · " + esc(lesson.note) : "") + "</div></div>" + badge + "</div>";
  }

  function calendarBlock() {
    const month = state.calMonth;
    let html = '<div class="cal-head"><div class="cal-nav">' +
      '<button class="btn small" data-act="cal-prev" aria-label="Previous month">&larr;</button>' +
      '<button class="btn small" data-act="cal-next" aria-label="Next month">&rarr;</button>' +
      '<button class="btn small ghost" data-act="cal-today">Today</button></div>' +
      '<div class="cal-title">' + esc(monthLabel(month)) + "</div></div>";
    const offset = (month.getDay() + 6) % 7;
    const daysInMonth = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
    const total = Math.ceil((offset + daysInMonth) / 7) * 7;
    html += '<div class="cal-grid">' + DOW.map((d) => '<div class="cal-dow">' + d + "</div>").join("");
    for (let i = 0; i < total; i++) {
      const date = new Date(month.getFullYear(), month.getMonth(), 1 - offset + i);
      const items = lessonsOnDay(date);
      const cls = (date.getMonth() !== month.getMonth() ? " other" : "") +
        (sameDay(date, new Date()) ? " today" : "") +
        (state.calDay === dayKey(date) ? " selected" : "");
      const chips = items.slice(0, 3).map((l) => {
        const st = (l.status === "done" ? " done" : l.status === "cancelled" ? " cancelled" : "") + (isGroup(l) ? " group" : "");
        return '<span class="cal-chip' + st + '">' + esc(fmtTime(toDate(l.start))) + (isGroup(l) ? " " + esc(l.groupName || "Group") : "") + "</span>";
      }).join("");
      const more = items.length > 3 ? '<span class="cal-more">+' + (items.length - 3) + " more</span>" : "";
      const count = items.length ? '<span class="cal-count">' + items.length + "</span>" : "";
      html += '<button type="button" class="cal-cell' + cls + '" data-act="cal-day" data-date="' + dayKey(date) + '">' +
        '<span class="cal-day">' + date.getDate() + count + "</span>" + chips + more + "</button>";
    }
    html += "</div>";
    if (state.calDay) {
      const parts = state.calDay.split("-").map(Number);
      const date = new Date(parts[0], parts[1] - 1, parts[2]);
      const items = lessonsOnDay(date);
      const now = Date.now();
      html += '<div class="panel" style="margin-top:14px"><div class="day-head">' + esc(dayLabel(date)) + "</div>" +
        (items.length
          ? items.map((l) => (l.status === "scheduled" && toDate(l.start).getTime() > now ? lessonRowHtml(l) : pastRowHtml(l))).join("")
          : '<div class="row"><div class="row-main"><div class="row-sub">No lessons on this day.</div></div></div>') +
        "</div>";
    }
    return html;
  }

  function scheduleRefresh() {
    clearTimeout(timer);
    timer = setTimeout(() => { if (!disposed) load(); }, 200);
  }

  let started = false;

  function subscribe() {
    unsubs.push(watchStudents(false, user.uid, (list) => {
      const live = list[0] || null;
      if (live) {
        state.student = live;
        state.cacheUsed = true;
        persistCache();
      } else if (!isOffline()) {
        // With a connection and no record, there is really no student here any more.
        state.student = null;
        state.cacheUsed = true;
      }
      render();
    }));
    unsubs.push(watchLessons(false, user.uid, (list) => {
      // Without a connection the saved copy stays in place.
      if (list.length || !isOffline()) {
        state.lessons = list;
        persistCache();
      }
      // The month calendar is a one-off read; a lesson change means it is read again.
      if (started && state.calView === "calendar") loadMonth();
      else render();
    }));
    unsubs.push(watchNotifications(user.uid, (list) => {
      const known = new Set(state.notifications.map((n) => n.id));
      const fresh = list.filter((n) => !known.has(n.id) && !n.read);
      state.notifications = list;
      if (started && fresh.length) toast(fresh[0].title);
      render();
    }));
    unsubs.push(watchHistory(user.uid, (list) => {
      state.history = list;
      render();
    }));
    unsubs.push(watchOwnHistory(user.uid, (list) => {
      let ms = 0;
      list.forEach((h) => {
        if (h.type !== "package" && h.type !== "start") return;
        const t = toDate(h.createdAt || h.created);
        if (t && t.getTime() > ms) ms = t.getTime();
      });
      state.packageStart = ms;
      render();
    }));
    started = true;
    loadSettings();
    loadGroups();
    loadReferral();
  }

  // Keep a copy on the device, so the app can open without a connection.
  function persistCache() {
    if (!state.student) return;
    saveCache("student", { student: state.student, lessons: state.lessons, history: state.history });
  }

  function onMessage(e) {
    if (e.data && e.data.type === "push" && e.data.payload) {
      const p = e.data.payload;
      toast(p.title + (p.body ? " — " + p.body : ""));
      scheduleRefresh();
    }
  }
  if (navigator.serviceWorker) navigator.serviceWorker.addEventListener("message", onMessage);

  // A phone keeps the installed app suspended in the background. The live lists catch up
  // by themselves, but the month calendar and groups are one-off reads, so they are read
  // again when the app comes back to the screen.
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
    root.onclick = null;
  }

  function metricHtml(num, lbl) {
    return '<div class="metric"><span class="num">' + esc(num) + '</span><span class="lbl">' + esc(lbl) + "</span></div>";
  }

  function compute(s) {
    const remaining = Math.max(0, Math.floor(Number(s.remaining) || 0));
    const perWeek = Math.max(0, Number(s.perWeek) || 0);
    const threshold = Math.max(0, Math.floor(Number(s.threshold) || 0));
    let finish = null;
    if (perWeek > 0 && remaining > 0) {
      // The day the package runs out: the date of the last lesson, built from the
      // lessons on the calendar and the weekly times, so it stays put from day to day.
      finish = runOutDate(s, state.lessons, { now: new Date(), packageStart: state.packageStart, timeZone: state.timezone });
    }
    const pct = s.bought > 0 ? Math.max(0, Math.min(100, Math.round(remaining / s.bought * 100))) : 0;
    return { remaining: remaining, perWeek: perWeek, threshold: threshold, finish: finish, pct: pct };
  }

  // The student side of a group: weekly time, classmates, the video call link and materials.
  function groupsPanelHtml() {
    if (!state.groupsLoaded || !state.groups.length) return "";
    let html = sectionTitle("groups", "Your groups", state.groups.length + " " + plural(state.groups.length, "group", "groups"));
    if (!sectionOpen("groups")) return html;
    state.groups.forEach((g) => {
      const mates = mateNames(g.members);
      const times = (Array.isArray(g.slots) ? g.slots : [])
        .map((s) => DAY_NAMES[Number(s.day)] + " " + slotTimeText(s.time))
        .join(", ");
      const posts = Array.isArray(g.posts) ? g.posts : [];
      html += '<div class="panel group-panel" style="margin-bottom:16px">' +
        '<div class="row"><div class="row-main">' +
          '<div class="row-title">' + esc(g.name || "Group") + ' <span class="badge group">Group</span></div>' +
          '<div class="row-sub">' + (times ? "Every " + esc(times) : "No weekly time yet") + (mates.length ? " · with " + esc(mates.join(", ")) : "") + "</div>" +
          (g.note ? '<div class="row-sub">' + esc(g.note) + "</div>" : "") +
          (g.callUrl ? "" : '<div class="row-sub">Your tutor has not added a video call link yet.</div>') +
        "</div>" +
        '<div class="row-actions">' +
          (g.callUrl ? '<a class="btn small primary" href="' + esc(g.callUrl) + '" target="_blank" rel="noopener noreferrer">Join the video call</a>' : "") +
        "</div></div>" +
        '<div class="mat-head">Materials</div>' +
        (posts.length
          ? posts.map((p) => '<div class="mat-item"><a href="' + esc(p.url || "") + '" target="_blank" rel="noopener noreferrer">' + esc(p.title || p.url || "Link") + "</a>" +
              (p.note ? '<div class="row-sub">' + esc(p.note) + "</div>" : "") +
              (p.createdAt ? '<div class="row-sub">Added ' + esc(fmtRelative(p.createdAt)) + "</div>" : "") + "</div>").join("")
          : '<div class="mat-item"><span class="row-sub">No materials yet.</span></div>') +
        "</div>";
    });
    return html;
  }

  // The same three numbers the tutor sees, worked out from this student's own lessons, so
  // they follow every change the tutor makes without the student doing anything.
  function lessonCounts(remaining) {
    const now = Date.now();
    const from = state.packageStart;
    const doneAll = state.lessons.filter((l) => l.status === "done");
    const doneWhen = (l) => { const d = toDate(l.updatedAt) || toDate(l.start); return d ? d.getTime() : 0; };
    const done = from ? doneAll.filter((l) => doneWhen(l) >= from).length : doneAll.length;
    const booked = state.lessons.filter((l) => l.status === "scheduled");
    let upcoming = 0;
    booked.forEach((l) => { const d = toDate(l.start); if (d && d.getTime() > now) upcoming++; });
    return { done: done, upcoming: upcoming, toBook: Math.max(0, remaining - booked.length) };
  }

  // Sections can be folded away so a long list of packages or history does not crowd the page.
  function sectionOpen(id) {
    return state.sections[id] !== false;
  }

  function sectionTitle(id, title, summary, extraStyle) {
    const open = sectionOpen(id);
    return '<div class="section-head"' + (extraStyle ? ' style="' + extraStyle + '"' : "") + '><h2>' +
      '<button type="button" class="section-toggle' + (open ? "" : " closed") + '" data-act="toggle-section" data-id="' + id + '" aria-expanded="' + (open ? "true" : "false") + '">' +
      esc(title) + (summary ? ' <span class="section-sum">' + esc(summary) + "</span>" : "") +
      ' <span class="chev">\u25be</span></button></h2></div>';
  }

  // A student writes to their tutor, and it lands in the tutor's messages.
  function openMessageTutor() {
    const modal = openModal({
      title: "Message my tutor",
      body: '<div class="field"><label for="msgTitle">Subject</label><input id="msgTitle" maxlength="120" placeholder="e.g. Can I move the lesson on Tuesday?"></div>' +
        '<div class="field"><label for="msgBody">Message (optional)</label><textarea id="msgBody" maxlength="300"></textarea></div>',
      submitLabel: "Send",
      onSubmit: async (form) => {
        await api("POST", "/api/me/message", {
          title: form.querySelector("#msgTitle").value.trim(),
          body: form.querySelector("#msgBody").value.trim()
        });
        toast("Sent to your tutor");
        modal.close();
      }
    });
  }

  function render() {
    const unread = state.notifications.filter((n) => !n.read).length;
    let html = headerHtml(user, unread) + offlineBarHtml();

    // Without a connection the copy saved on this device is used.
    if (!state.student && !state.cacheUsed) {
      const cached = readCache("student");
      if (cached && cached.student) {
        state.student = cached.student;
        state.lessons = cached.lessons || [];
        state.history = cached.history || [];
        state.cacheUsed = true;
      }
    }

    if (!state.student) {
      html += '<div class="wrap"><div class="empty"><h2>No lessons linked yet</h2>' +
        "<p>Your account is not connected to a student record. Ask your tutor for a fresh invite link.</p></div></div>";
      root.innerHTML = html;
      updateOfflineBar();
      return;
    }

    const s = state.student;
    const c = compute(s);
    const now = Date.now();
    const upcoming = state.lessons.filter((l) => l.status === "scheduled" && toDate(l.start) && toDate(l.start).getTime() > now);
    const past = state.lessons.filter((l) => !(l.status === "scheduled" && toDate(l.start) && toDate(l.start).getTime() > now)).reverse();
    const next = upcoming[0] || null;

    html += '<div class="wrap">';
    if (push.supported && !push.subscribed) {
      if (push.blocked) {
        html += '<div class="alert warn"><h2>Notifications are blocked for this site</h2>' + pushHelp().body +
          '<button class="btn small primary" data-act="push-on" style="margin-top:10px">Try again</button></div>';
      } else {
        html += '<div class="alert warn"><h2>Get reminders on this device</h2><p class="hint" style="margin-bottom:10px">Turn on notifications to hear about upcoming lessons and when your package is ending.</p>' +
          '<button class="btn small primary" data-act="push-on">Turn on notifications</button></div>';
      }
    }

    if (s.archived) {
      html += '<div class="alert warn"><h2>Your lessons are archived</h2><p class="hint">Your tutor has finished lessons with you for now, so no new lessons will be booked. Your old lessons, your package history and your payments are all still here.</p></div>';
    } else if (s.paused) {
      html += '<div class="alert warn"><h2>Your lessons are on hold</h2><p class="hint">Your tutor has paused your lessons for now. The lessons already on your calendar are still shown below, so please talk to your tutor to confirm.</p></div>';
    }

    html += '<div class="hero"><div class="lbl">Next lesson</div>' +
      (next
        ? '<div class="big">' + esc(dayLabel(toDate(next.start))) + ", " + esc(fmtTime(toDate(next.start))) + "</div>" +
          '<div class="sub">' + next.duration + " minutes" + (isGroup(next) ? " · " + esc(next.groupName || "Group lesson") : "") + (next.note ? " · " + esc(next.note) : "") + "</div>" +
          (isGroup(next) && mateNames(next.groupMembers).length ? '<div class="sub">With ' + esc(mateNames(next.groupMembers).join(", ")) + "</div>" : "")
        : '<div class="big">Nothing scheduled</div><div class="sub">Your tutor will add your next lesson.</div>') +
      '<div class="lbl" style="margin-top:16px">Your package</div>' +
      '<div class="sub">' + c.remaining + " of " + s.bought + " " + plural(Number(s.bought), "lesson", "lessons") + " left" +
        (c.finish ? " · about " + esc(fmtDateInZone(c.finish, state.timezone)) + " at this pace" : "") + "</div>" +
      '<div class="progress"><div class="bar" style="width:' + c.pct + '%"></div></div>' +
      "</div>";

    // The Lessons head sits above both columns, so "Upcoming lessons" and "Package" start
    // on the same line and the page does not look lopsided.
    html += '<div class="section-head"><h2>Lessons</h2><div class="btn-row">' +
      '<button class="btn small' + (state.calView === "list" ? " primary" : "") + '" data-act="cal-view" data-view="list">List</button>' +
      '<button class="btn small' + (state.calView === "calendar" ? " primary" : "") + '" data-act="cal-view" data-view="calendar">Calendar</button>' +
      "</div></div>";
    html += groupsPanelHtml();
    html += '<div class="two-col"><div>';
    if (state.calView === "calendar") {
      html += calendarBlock();
    } else {
      html += sectionTitle("upcoming", "Upcoming lessons", upcoming.length ? upcoming.length + " scheduled" : "");
      if (!upcoming.length) {
        html += '<div class="empty"><p>No upcoming lessons yet.</p></div>';
      } else if (sectionOpen("upcoming")) {
        html += '<div class="panel">' + upcoming.map(lessonRowHtml).join("") + "</div>";
      }
      if (past.length) {
        html += sectionTitle("past", "Past lessons", past.length + " " + plural(past.length, "lesson", "lessons"), "margin-top:20px");
        if (sectionOpen("past")) {
          const shown = state.showAllPast ? past : past.slice(0, 12);
          html += '<div class="panel">' + shown.map(pastRowHtml).join("") + "</div>";
          if (past.length > 12) {
            html += '<div class="btn-row" style="margin-top:10px"><button class="btn small ghost" data-act="toggle-past">' +
              (state.showAllPast ? "Show fewer" : "Show all " + past.length + " past lessons") + "</button></div>";
          }
        }
      }
    }
    html += "</div><div>";

    const noTimes = c.perWeek <= 0 && !(Array.isArray(s.slots) && s.slots.length);
    const groupOnly = noTimes && state.groups.length > 0;
    const counts = lessonCounts(c.remaining);
    const countsHtml = '<p class="count-line"><span><b>' + counts.done + "</b> done in this package</span><span><b>" + counts.upcoming +
      "</b> upcoming</span><span><b>" + counts.toBook + "</b> not booked yet</span></p>";
    const paymentHtml = s.unpaid === true
      ? '<div class="pay-row"><span class="lbl">Payment</span><span class="badge soon">Not paid yet</span></div>'
      : s.unpaid === false
        ? '<div class="pay-row"><span class="lbl">Payment</span><span class="badge ok">Paid</span></div>'
        : "";
    html += sectionTitle("package", "Package", c.remaining + " of " + s.bought + " left");
    if (sectionOpen("package")) {
    html += '<div class="panel" style="padding:16px">' +
      '<div class="metrics' + (noTimes ? " two" : "") + '" style="margin-bottom:12px">' +
        metricHtml(c.remaining + " / " + s.bought, "lessons left") +
        (noTimes
          ? '<div class="metric"><span class="num">' + (groupOnly ? "Group" : "No weekly times") + '</span><span class="lbl">' + (groupOnly ? "your group sets the time" : "lessons are added one by one") + "</span></div>"
          : metricHtml(String(c.perWeek), "per week") +
            metricHtml(c.finish ? fmtDateInZone(c.finish, state.timezone) : "—", c.perWeek > 0 ? "runs out" : "no schedule")) +
      "</div>" +
      countsHtml +
      paymentHtml +
      '<p class="hint">' + (s.paused
        ? "Your lessons are on hold until your tutor switches them back on."
        : c.remaining <= c.threshold
          ? "Your package is running low. Talk to your tutor about a new one."
          : "Your tutor will let you know when it is time for a new package.") + "</p>" +
      "</div>";
    }

    html += sectionTitle("history", "Package history", state.history.length ? state.history.length + " " + plural(state.history.length, "entry", "entries") : "empty", "margin-top:20px");
    if (sectionOpen("history")) {
    if (!state.history.length) {
      html += '<div class="empty"><p>Nothing yet.</p></div>';
    } else {
      html += '<div class="panel">' + state.history.slice(0, 10).map((h) => {
        const d = toDate(h.created);
        const delta = h.delta > 0 ? "+" + h.delta : (h.delta < 0 ? String(h.delta) : "");
        return '<div class="row"><div class="row-main"><div class="row-title">' + esc(LOG_LABEL[h.type] || h.type) + (delta ? " (" + delta + ")" : "") + "</div>" +
          '<div class="row-sub">' + esc(h.note || "") + "</div></div>" +
          '<div class="row-sub">' + esc(d ? fmtRelative(h.created) : "") + " · " + h.after + " left</div></div>";
      }).join("") + "</div>";
    }
    }
    const myMaterials = Array.isArray(s.materials) ? s.materials : [];
    let tutorHtml = '<div class="section-head" style="margin-top:20px"><h2>Your tutor</h2></div><div class="panel" style="padding:16px">' +
      '<p class="hint" style="margin-bottom:10px">Need something else? Send a message and it arrives in the app of your tutor.</p>' +
      '<div class="btn-row"><button class="btn small" data-act="message-tutor">Message my tutor</button>' +
      '<button class="btn small ghost" data-act="install">Add to Home Screen</button></div>';
    if (s.callUrl) {
      tutorHtml += '<div class="row" style="padding:12px 0 0"><div class="row-main"><div class="row-title">Video call link</div>' +
        '<div class="row-sub"><a href="' + esc(s.callUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(s.callUrl) + "</a></div></div>" +
        '<div class="row-actions"><a class="btn small primary" href="' + esc(s.callUrl) + '" target="_blank" rel="noopener noreferrer">Join the call</a></div></div>';
    }
    if (myMaterials.length) {
      tutorHtml += '<div class="section-title" style="margin-top:14px">Materials</div>' + myMaterials.map((m) =>
        '<div class="row"><div class="row-main"><div class="row-title">' + esc(m.title || m.url) + "</div>" +
        (m.note ? '<div class="row-sub">' + esc(m.note) + "</div>" : "") +
        '<div class="row-sub"><a href="' + esc(m.url) + '" target="_blank" rel="noopener noreferrer">' + esc(m.url) + "</a></div></div></div>").join("");
    }
    tutorHtml += "</div>";
    html += tutorHtml;

    if (state.referral && state.referral.link) {
      const full = window.location.origin + state.referral.link;
      html += '<div class="section-head" style="margin-top:20px"><h2>Bring a friend</h2></div><div class="panel" style="padding:16px">' +
        '<p class="hint" style="margin-bottom:10px">You and a friend each get a free lesson when your friend buys a package of 10 lessons or more. Share your link and send it to them.</p>' +
        '<div class="share"><input id="refLink" readonly value="' + esc(full) + '"><button type="button" class="btn small" data-act="copy-referral">Copy</button></div></div>';
    }

    html += "</div></div></div>";

    root.innerHTML = html;
    updateOfflineBar();
  }

  function openRequest(lesson) {
    const start = toDate(lesson.start);
    const suggested = new Date(start.getTime() + 86400000);
    const modal = openModal({
      title: "Change this lesson",
      body: '<p class="hint" style="margin-bottom:14px">' + esc(dayLabel(start)) + " at " + esc(fmtTime(start)) + ". Your tutor has to approve the change.</p>" +
        '<div class="field"><label for="rType">What would you like?</label><select id="rType">' +
          '<option value="reschedule">Move to another time</option><option value="cancel">Cancel the lesson</option></select></div>' +
        '<div class="field" id="rWhenField"><label for="rStart">New date and time</label><input id="rStart" type="datetime-local" value="' + toLocalInput(suggested) + '"></div>' +
        '<p class="hint" id="rLate" hidden style="margin-bottom:12px"></p>' +
        '<div class="field"><label for="rNote">Note for your tutor</label><textarea id="rNote" maxlength="300" placeholder="e.g. I have an exam that day"></textarea></div>',
      submitLabel: "Send request",
      onSubmit: async (form) => {
        const type = form.querySelector("#rType").value;
        const payload = { type: type, note: form.querySelector("#rNote").value.trim() };
        if (type === "reschedule") {
          const value = form.querySelector("#rStart").value;
          const when = new Date(value);
          if (!value || isNaN(when.getTime())) throw new Error("Choose the new date and time.");
          payload.start = when.toISOString();
        }
        await api("POST", "/api/lessons/" + lesson.id + "/request", payload);
        toast("Request sent to your tutor");
        modal.close();
        load();
      }
    });
    // Cancelling inside the cut-off uses the lesson up; say so before the student sends it.
    const hours = state.lateCancelHours;
    const late = hours > 0 && start.getTime() - Date.now() < hours * 3600000;
    const lateNote = modal.form.querySelector("#rLate");
    lateNote.textContent = "This lesson starts in less than " + hours + " hours. If your tutor approves the cancellation, it counts as a used lesson.";
    modal.form.querySelector("#rType").addEventListener("change", (e) => {
      modal.form.querySelector("#rWhenField").hidden = e.target.value === "cancel";
      lateNote.hidden = !(late && e.target.value === "cancel");
    });
  }

  // A group lesson cannot be moved by the student, so they can only tell the tutor.
  function openAbsent(lesson) {
    const start = toDate(lesson.start);
    const modal = openModal({
      title: "I can&#39;t attend",
      body: '<p class="hint" style="margin-bottom:14px">' + esc(lesson.groupName || "Group lesson") + " — " + esc(dayLabel(start)) + " at " + esc(fmtTime(start)) + ". Group lessons cannot be cancelled: if you miss it, the lesson still counts. Your tutor is told. If the whole group agrees to move the lesson, your tutor moves it and everyone keeps the lesson.</p>" +
        '<div class="field"><label for="aNote">Note for your tutor (optional)</label><textarea id="aNote" maxlength="300" placeholder="e.g. I am unwell">' + esc(lesson.absentNotice ? lesson.absentNotice.note || "" : "") + "</textarea></div>",
      submitLabel: "Send",
      onSubmit: async (form) => {
        await api("POST", "/api/lessons/" + lesson.id + "/absent", { note: form.querySelector("#aNote").value.trim() });
        toast("Your tutor has been told");
        modal.close();
        load();
      }
    });
  }

  root.onclick = async (e) => {
    const btn = e.target.closest("[data-act]");
    if (!btn) return;
    const act = btn.getAttribute("data-act");
    const id = btn.getAttribute("data-id");
    if (act === "request" || act === "absent") {
      const lesson = state.lessons.find((l) => l.id === id) || state.calLessons.find((l) => l.id === id);
      if (!lesson) return;
      if (act === "absent") openAbsent(lesson); else openRequest(lesson);
    } else if (act === "withdraw") {
      btn.disabled = true;
      try {
        await api("POST", "/api/lessons/" + id + "/withdraw", {});
        toast("Request withdrawn");
        load();
      } catch (err) {
        toast(err.message, "error");
        btn.disabled = false;
      }
    } else if (act === "copy-referral") {
      const input = document.getElementById("refLink");
      if (!input) return;
      input.select();
      try {
        await navigator.clipboard.writeText(input.value);
        toast("Link copied");
      } catch (e) {
        document.execCommand("copy");
        toast("Link copied");
      }
    } else if (act === "install") {
      await handleInstallAction();
    } else if (act === "message-tutor") {
      openMessageTutor();
    } else if (act === "toggle-section") {
      const id = btn.getAttribute("data-id");
      state.sections[id] = !sectionOpen(id);
      render();
    } else if (act === "toggle-past") {
      state.showAllPast = !state.showAllPast;
      render();
    } else if (act === "cal-view") {
      state.calView = btn.getAttribute("data-view") === "calendar" ? "calendar" : "list";
      if (state.calView === "calendar") loadMonth();
      render();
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
    } else if (act === "cal-day") {
      state.calDay = btn.getAttribute("data-date") || "";
      render();
    } else if (act === "bell") {
      openNotifications(state.notifications, load);
    } else if (act === "signout") {
      clearOfflineData();
      cleanup();
      await logout();
      boot();
    } else if (act === "push-on" || act === "push-off" || act === "push-menu" || act === "push-help") {
      await handlePushAction(act, render);
    }
  };

  subscribe();
}
