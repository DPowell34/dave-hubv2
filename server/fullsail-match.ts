/**
 * Pure matching rules for the Full Sail calendar cleanup. No I/O, so they can be
 * tested without Notion or Google. Deploys to src/routes/fullsail-match.ts.
 *
 * The rule: an event is deletable only when one plan, for the same course, has a
 * CHECKED box that carries the same specific item (e.g. "lab 1.2"). A generic
 * word ("quiz", "reading", "discussion") is never enough, and anything unclear
 * is kept. A leftover calendar event is noise; a wrongly deleted one is a missed
 * deadline.
 */

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAY = 864e5;
const COURSE = /\b([a-z]{3})\s?-?(\d{4,5}|\d{3})(?:-o)?\b/gi;
/** Full Sail prefixes. Stops "Jul 2026" or "Day 100" from reading as a course. */
const PREFIXES = new Set(["cti", "ite", "hum", "sta", "enc", "crr"]);

export interface Plan { title: string; start: string; end: string; courses: string[] }
export interface Todo { text: string; checked: boolean; courses: string[] }

/** "CTI3561 — Lab", "CTI3561-O" -> ["CTI3561"] */
export function courseCodes(s: string): string[] {
  const out = new Set<string>();
  for (const m of (s || "").matchAll(COURSE)) {
    if (PREFIXES.has(m[1].toLowerCase())) out.add((m[1] + m[2]).toUpperCase());
  }
  return [...out];
}

const normalize = (s: string) =>
  (s || "").toLowerCase().replace(/[\[\]*\\]/g, "").replace(/quizzes/g, "quiz");

/**
 * Specific items named in a label: "lab1.2", "quiz1.1", "activity3.6", "lab6".
 * A bare "3.4 Discussion" yields "discussion3.4". Words without a number yield
 * nothing on purpose.
 */
export function itemKeys(s: string): string[] {
  const t = normalize(s);
  const kinds = "lab|activity|lesson|quiz|discussion|assignment|integrative|reading";
  const out = new Set<string>();
  // kind then number: "lab 1.2", "activity 3.6", "discussion 3.4"
  for (const m of t.matchAll(new RegExp(`\\b(${kinds})s?\\s*#?(\\d+(?:\\.\\d+)?)\\b(?!\\s*[:/]\\s*\\d)`, "g"))) out.add(m[1] + m[2]);
  // dotted number then kind, allowing a "reading |" lead-in: "1.2 Lab", "1.1 Reading | Quiz"
  for (const m of t.matchAll(new RegExp(`\\b(\\d+\\.\\d+)\\s+(?:reading\\s*\\|?\\s*(?=quiz))?(${kinds})s?\\b`, "g"))) out.add(m[2] + m[1]);
  return [...out];
}

/** Title dates like "(Sep 28–Oct 5)" or "(Jul 14–20)", resolved to ISO days. */
export function planFromTitle(title: string, createdISO: string, pageCourses: string[] = []): Plan | null {
  if (!/(week plan of action|study plan)/i.test(title || "")) return null;
  const m = /\(([A-Za-z]{3})[a-z]*\s+(\d{1,2})\s*[–—-]\s*(?:([A-Za-z]{3})[a-z]*\s+)?(\d{1,2})\)/.exec(title);
  if (!m) return null; // no dates, so no way to know it is current
  const sm = MONTHS.indexOf(m[1].toLowerCase());
  const em = m[3] ? MONTHS.indexOf(m[3].toLowerCase()) : sm;
  if (sm < 0 || em < 0) return null;
  const created = new Date(createdISO);
  if (isNaN(created.getTime())) return null;
  // The year is not in the title. Take the one that puts the start nearest to creation.
  let best = created.getUTCFullYear();
  for (const y of [best - 1, best + 1]) {
    if (Math.abs(Date.UTC(y, sm, +m[2]) - created.getTime()) < Math.abs(Date.UTC(best, sm, +m[2]) - created.getTime())) best = y;
  }
  const iso = (y: number, mo: number, d: number) => new Date(Date.UTC(y, mo, d)).toISOString().slice(0, 10);
  const titled = courseCodes(title);
  return {
    title,
    start: iso(best, sm, +m[2]),
    end: iso(em < sm ? best + 1 : best, em, +m[4]),
    courses: titled.length ? titled : [...new Set(pageCourses)],
  };
}

/** Current from the day it starts until `grace` days after it ends. */
export function isCurrent(plan: Plan, today: string, grace = 2): boolean {
  const last = new Date(Date.parse(plan.end + "T00:00:00Z") + grace * DAY).toISOString().slice(0, 10);
  return plan.start <= today && today <= last;
}

/**
 * "COURSE|item" keys that are finished in this plan. If the same item also has an
 * unchecked box ("Draft Lab 1.1" done, "Submit Lab 1.1" not), it is not finished.
 */
export function finishedKeys(plan: Plan, todos: Todo[]): Set<string> {
  const done = new Set<string>(), open = new Set<string>();
  for (const t of todos) {
    const courses = t.courses.length ? t.courses : plan.courses;
    const keys = itemKeys(t.text);
    // Two courses and no label: can't tell whose item it is. Block it in both, finish it in neither.
    const ambiguous = courses.length !== 1;
    // "Draft Lab 1.1" checked is progress, not completion.
    const partial = /\b(draft|start|begin|watch|download|prep|outline)\b/i.test(t.text) && !/\b(submit|submitted|finish|upload)\b/i.test(t.text);
    for (const c of courses) for (const k of keys) {
      if (!t.checked) open.add(`${c}|${k}`);
      else if (!ambiguous && !partial) done.add(`${c}|${k}`);
    }
  }
  for (const k of open) done.delete(k);
  return done;
}

/**
 * Does the title name work that itemKeys could not pin down? "1.1 & 1.2 Quizzes"
 * or "Labs 0.1-0.3" mention more than the keys cover, so the event must be kept.
 */
export function hasUnpinnedWork(title: string): boolean {
  const t = normalize(title);
  const keys = itemKeys(title);
  const kinds = new Set(keys.map((k) => k.replace(/[\d.]+$/, "")));
  const nums = new Set(keys.map((k) => k.replace(/^[a-z]+/, "")));
  const isQuiz = kinds.has("quiz"); // "1.1 Reading Quiz" is one item, not a reading too
  for (const m of t.matchAll(/\b(lab|activity|activities|lesson|quiz|discussion|assignment|integrative|reading)s?\b/g)) {
    const kind = m[1] === "activities" ? "activity" : m[1];
    if (kind === "reading" && isQuiz) continue;
    if (!kinds.has(kind)) return true;
  }
  for (const m of t.matchAll(/\b\d+\.\d+\b/g)) if (!nums.has(m[0])) return true;
  return false;
}

/** True only if the event names one course and EVERY item it names is finished. */
export function eventIsFinished(title: string, plan: Plan, done: Set<string>): boolean {
  const courses = courseCodes(title);
  if (courses.length !== 1 || !plan.courses.includes(courses[0])) return false;
  const keys = itemKeys(title);
  return keys.length > 0 && !hasUnpinnedWork(title) && keys.every((k) => done.has(`${courses[0]}|${k}`));
}

/** The event's own day must fall inside the plan, so a later module is never touched. */
export function eventInPlan(dayISO: string, plan: Plan): boolean {
  return dayISO >= plan.start && dayISO <= plan.end;
}
