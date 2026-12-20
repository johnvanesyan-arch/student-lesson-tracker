// Who may see a student, and the fields copied onto that student's records.
// Multi-teacher plan: docs/multi-teacher/PLAN.md, sections 4.1, 4.2 and 8.3.
//
// Shared by the API (index.js) and the one-off backfill (scripts/backfill-org.js),
// so both work out access the same way.

function toMillis(value) {
  if (!value) return NaN;
  if (value instanceof Date) return value.getTime();
  if (typeof value.toMillis === "function") return value.toMillis();
  if (typeof value.toDate === "function") return value.toDate().getTime();
  return new Date(value).getTime();
}

function uids(list) {
  return Array.isArray(list) ? list.filter((u) => typeof u === "string" && u) : [];
}

// Cover entries that have started and not yet ended. An entry without `from` started when it
// was saved; one with `from` starts then (the scheduler restamps within the hour).
function activeCover(student, now) {
  const at = (now || new Date()).getTime();
  return (Array.isArray(student && student.cover) ? student.cover : [])
    .filter((c) => c && typeof c.uid === "string" && c.uid && toMillis(c.until) > at && !(toMillis(c.from) > at))
    .map((c) => c.uid);
}

// Cover entries that have not ended yet, started or not. These are kept on the record.
function liveCover(x, now) {
  const at = (now || new Date()).getTime();
  return (Array.isArray(x && x.cover) ? x.cover : []).filter((c) => c && typeof c.uid === "string" && c.uid && toMillis(c.until) > at);
}

// teacherIds = the student's own teachers, plus their active cover, plus the teachers and
// active cover of every group the student is a member of. Sorted, so an unchanged list
// compares equal. (`cover` works the same on a student and on a group: [{ uid, until }].)
function computeTeacherIds(student, groups, now) {
  const set = new Set(uids(student && student.teachers));
  activeCover(student, now).forEach((u) => set.add(u));
  (groups || []).forEach((g) => {
    if (g && Array.isArray(g.members) && g.members.indexOf(student.id) !== -1) {
      uids(g.teachers).forEach((u) => set.add(u));
      activeCover(g, now).forEach((u) => set.add(u));
    }
  });
  return Array.from(set).sort();
}

// The fields copied onto a lesson or history entry of this student. Empty until the
// student has an orgId (that is, before the backfill), so nothing half-stamped is written.
function accessFields(student) {
  if (!student || !student.orgId) return {};
  return { orgId: student.orgId, teacherIds: uids(student.teacherIds) };
}

// orgId alone, for records that the rules never read (payments, referrals, group posts).
function orgField(source) {
  return source && source.orgId ? { orgId: source.orgId } : {};
}

// The access fields a new student starts with. No teacher yet: the owner sees every
// student by role, and teachers are assigned later in the student form.
function newStudentFields(orgId) {
  return Object.assign({ teachers: [], cover: [], teacherIds: [] }, orgId ? { orgId: orgId } : {});
}

function sameList(a, b) {
  const x = uids(a).slice().sort();
  const y = uids(b).slice().sort();
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

module.exports = { activeCover, liveCover, computeTeacherIds, accessFields, orgField, newStudentFields, sameList, toMillis };
