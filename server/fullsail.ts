import { Router } from "express";
import * as fs from "fs";
import * as path from "path";
import { getNotionClient } from "../notion/client";
import { getCalendarApi } from "../google/client";
import { writeKeyOk } from "./daily";
import { courseCodes, eventInPlan, eventIsFinished, finishedKeys, isCurrent, planFromTitle, type Plan, type Todo } from "./fullsail-match";

/**
 * GET /api/fullsail-clean — remove completed Full Sail coursework from Google
 * Calendar based on the checkboxes of the current plan page(s): any page titled
 * "... Study Plan ..." or "... Week Plan of Action ..." whose title carries a
 * course code and a date range that covers today, e.g.
 * "Module 1 Study Plan — CTI3561-O (Sep 28–Oct 5)". Expired plans are ignored.
 *
 *   ?apply=0 (default)  dry run
 *   ?apply=1            delete the matching calendar events (write key)
 *
 * Deploys to src/routes/fullsail.ts. Runs itself every Saturday ~05:30 ET.
 *
 * Why only the checkboxes, not the Full Sail portal: the portal
 * (online.fullsail.edu) is behind Dave's login and can only be read with the
 * Chrome extension driving his live browser — a server cron has neither. So the
 * unattended job trusts the week-plan checkboxes; the portal is synced into
 * those checkboxes interactively (Claude drives Chrome) when Dave is around.
 *
 * Per Dave's choice: completed items are marked done in Notion (the checkbox IS
 * that marker) and the matching calendar event is DELETED. Deletes go to Google
 * trash (30-day recoverable). An event is deleted only when its title names the
 * plan's course and every numbered item in it ("Lab 1.2") is checked off, and its
 * date falls inside the plan. See fullsail-match.ts; anything unclear is kept.
 */

export const fullsailRouter = Router();

const ALLOWED_ORIGIN = "https://romeobravos.net";
const TZ = "America/New_York";
const MARKER = path.join(__dirname, "..", "..", "data", "last-fullsail.txt");

const plain = (rt: any[] | undefined): string => (rt || []).map((t: any) => t.plain_text).join("");

/**
 * To-dos in page order, each tagged with the course it belongs to: its own label,
 * else the nearest parent to-do that names one ("6:00–8:00 — CTI3622 Database
 * Systems"), else none (the matcher then falls back to the plan's single course).
 */
async function collectTodos(notion: any, id: string, inherited: string[], acc: Todo[]) {
  let cursor: string | undefined;
  do {
    const r: any = await notion.blocks.children.list({ block_id: id, start_cursor: cursor, page_size: 100 });
    for (const b of r.results) {
      let courses = inherited;
      if (b.type === "to_do") {
        const text = plain(b.to_do.rich_text);
        const own = courseCodes(text);
        if (own.length) courses = own;
        acc.push({ text, checked: !!b.to_do.checked, courses });
      }
      if (b.has_children && b.type !== "child_page" && b.type !== "child_database") await collectTodos(notion, b.id, courses, acc);
    }
    cursor = r.has_more ? r.next_cursor : undefined;
  } while (cursor);
}

/** Every plan page whose title dates cover today. Expired plans are never used. */
async function findCurrentPlans(notion: any, today: string): Promise<{ id: string; plan: Plan }[]> {
  const found = new Map<string, Plan>();
  for (const query of ["Study Plan", "Week Plan of Action"]) {
    let cursor: string | undefined;
    for (let page = 0; page < 3; page++) {
      const res: any = await notion.search({ query, page_size: 50, start_cursor: cursor, filter: { property: "object", value: "page" }, sort: { direction: "descending", timestamp: "last_edited_time" } });
      for (const r of res.results || []) {
        if (r.archived || r.in_trash) continue;
        const prop: any = Object.values(r.properties || {}).find((p: any) => p?.type === "title");
        const plan = planFromTitle(plain(prop?.title), r.created_time);
        if (plan && isCurrent(plan, today)) found.set(r.id, plan);
      }
      if (!res.has_more) break;
      cursor = res.next_cursor;
    }
  }
  return [...found].map(([id, plan]) => ({ id, plan }));
}

async function runClean(apply: boolean) {
  const notion = getNotionClient();
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date());
  const plans = await findCurrentPlans(notion, today);
  const report: any = { apply, today, planFound: plans.length > 0, plans: [], deleted: [], kept: [] };
  if (!plans.length) { report.note = "no current plan page — nothing to clean"; return report; }

  const ready: { plan: Plan; done: Set<string> }[] = [];
  for (const { id, plan } of plans) {
    const todos: Todo[] = [];
    await collectTodos(notion, id, [], todos);
    const done = plan.courses.length ? finishedKeys(plan, todos) : new Set<string>();
    report.plans.push({ title: plan.title, start: plan.start, end: plan.end, courses: plan.courses, finished: [...done],
      ...(plan.courses.length ? {} : { note: "no course code in the title — skipped" }) });
    if (done.size) ready.push({ plan, done });
  }
  if (!ready.length) { report.note = "nothing checked off in the current plan(s)"; return report; }

  // Events from today to +16 days. eventInPlan() below narrows this to each plan's own dates.
  const cal = getCalendarApi();
  const now = new Date();
  const timeMin = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
  const timeMax = new Date(now.getTime() + 16 * 864e5).toISOString();
  const ev: any = await cal.events.list({ calendarId: "primary", timeMin, timeMax, singleEvents: true, orderBy: "startTime", maxResults: 250 });

  for (const e of ev.data.items || []) {
    const title = e.summary || "";
    if (!courseCodes(title).length) continue;                // only events that name a Full Sail course
    const when = e.start?.dateTime || e.start?.date || "";
    const day = e.start?.date || (when ? new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date(when)) : "");
    const match = !!day && ready.some(({ plan, done }) => eventInPlan(day, plan) && eventIsFinished(title, plan, done));
    if (!match) { report.kept.push(`${when} ${title}`); continue; }
    if (apply) {
      try { await cal.events.delete({ calendarId: "primary", eventId: e.id }); report.deleted.push(`${when} ${title}`); }
      catch (err: any) { report.deleted.push(`FAILED ${title}: ${String(err?.message || err).slice(0, 80)}`); }
    } else {
      report.deleted.push(`WOULD DELETE ${when} ${title}`);
    }
  }
  return report;
}

fullsailRouter.get("/api/fullsail-clean", async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", ALLOWED_ORIGIN);
  res.setHeader("Cache-Control", "no-store");
  const apply = req.query.apply === "1";
  if (apply && !writeKeyOk(req)) { res.status(401).json({ error: "unauthorized" }); return; }
  try {
    const report = await runClean(apply);
    if (!apply) report.note = report.note || "dry run — nothing deleted. ?apply=1 (write key) to execute.";
    res.json(report);
  } catch (e: any) {
    res.status(502).json({ error: "fullsail_clean_failed", detail: String(e?.message || e).slice(0, 300) });
  }
});

// ── Saturday ~05:30 ET, once a week ──
function marker(): string | null { try { return fs.readFileSync(MARKER, "utf8").trim(); } catch { return null; } }
function setMarker(d: string) { try { fs.mkdirSync(path.dirname(MARKER), { recursive: true }); fs.writeFileSync(MARKER, d, "utf8"); } catch {} }

async function tick() {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(new Date());
  const wd = parts.find((p) => p.type === "weekday")?.value;
  const hh = +(parts.find((p) => p.type === "hour")?.value || "0");
  const mm = +(parts.find((p) => p.type === "minute")?.value || "0");
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date());
  if (wd !== "Sat") return;
  if (hh * 60 + mm < 5 * 60 + 30) return;   // before 05:30
  if (marker() === today) return;            // already ran this Saturday
  try {
    const r = await runClean(true);
    setMarker(today);
    if (r.deleted?.length) console.log(`fullsail-clean: removed ${r.deleted.length} completed event(s)`);
  } catch (e: any) { console.log("fullsail-clean auto run failed:", String(e?.message || e)); }
}
setTimeout(() => { tick(); setInterval(tick, 30 * 60_000); }, 150_000); // check every 30 min
