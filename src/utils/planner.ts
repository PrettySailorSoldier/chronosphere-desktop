import type { PhaseType } from '../store/timerStore';

/**
 * Real-clock planning for the sequencer — the "arrive by" layer.
 *
 * Nothing here touches the timer engine. A sequence is still just phases with
 * durations; this module lays those phases onto the wall clock, works out the
 * latest start that still meets every deadline, and re-projects the remaining
 * phases from the live countdown while a run is in progress.
 */

export type PlanMode = 'now' | 'start' | 'finish';

const MIN_MS  = 60_000;
const HOUR_MS = 60 * MIN_MS;
const DAY_MIN = 1440;

// ── Clock times ──────────────────────────────────────────────────────────────

/** Regex source for a clock time inside a longer line ("11:59pm", "7 pm", "23:59", "noon"). */
export const CLOCK_TIME_SRC = String.raw`(?:noon|midnight|\d{1,2}(?::\d{2})?\s*(?:[ap]\.?m\.?|[ap](?![a-z]))?)`;

/**
 * "11:59pm" / "11:59 PM" / "7pm" / "23:59" / "7" / "noon" / "midnight" → minutes
 * after midnight. Midnight is 1440 — the end of the day, which is what
 * "due by midnight" means. Null if it isn't a clock time.
 */
export function parseClockTime(raw: string): number | null {
  const t = raw.trim().toLowerCase().replace(/\./g, '');
  if (t === 'noon') return 720;
  if (t === 'midnight') return DAY_MIN;
  const m = t.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm|a|p)?$/);
  if (!m) return null;
  let h = parseInt(m[1], 10);
  const min = m[2] ? parseInt(m[2], 10) : 0;
  if (min > 59) return null;
  if (m[3]) {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (m[3].startsWith('p') ? 12 : 0);
  } else {
    if (h === 24 && min === 0) return DAY_MIN;
    if (h > 23) return null;
  }
  return h * 60 + min;
}

/** Minutes after midnight for a timestamp; exactly midnight reads as 1440 (end of the previous day). */
export function minutesOfDay(ms: number): number {
  const d = new Date(ms);
  const m = d.getHours() * 60 + d.getMinutes();
  return m === 0 ? DAY_MIN : m;
}

/** 1439 → "23:59", 1440 → "24:00". Storage form for saved sequences. */
export function clockToStorage(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

/** 1439 → "11:59pm", 1440 → "midnight", 720 → "noon". Text form for export. */
export function clockToText(minutes: number): string {
  if (minutes === DAY_MIN || minutes === 0) return 'midnight';
  if (minutes === 720) return 'noon';
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}${m ? `:${String(m).padStart(2, '0')}` : ''}${h < 12 ? 'am' : 'pm'}`;
}

/** A clock time on the day `dayOffset` days from `now` (0 = today). */
export function clockOnDay(minutes: number, now: number, dayOffset = 0): number {
  const d = new Date(now);
  // Date() normalises minute overflow, so 1440 lands on the next midnight
  // and DST days still come out at the right wall-clock time.
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + dayOffset, 0, minutes).getTime();
}

/** Days between the calendar date of `now` and of `ms` (0 = same day, 1 = tomorrow). */
export function dayOffsetOf(ms: number, now: number): number {
  const a = new Date(now); const b = new Date(ms);
  const da = new Date(a.getFullYear(), a.getMonth(), a.getDate()).getTime();
  const db = new Date(b.getFullYear(), b.getMonth(), b.getDate()).getTime();
  return Math.round((db - da) / (24 * HOUR_MS));
}

/** A time is "already gone" once it's more than a minute in the past. */
export function isPast(ms: number, now: number): boolean {
  return ms < now - MIN_MS;
}

/**
 * For a time that has already passed, the readings the user most likely meant:
 * the same clock time 12 hours on (typed 11:59 meaning 11:59 pm) and the same
 * clock time on the next day it hasn't happened yet. Soonest first.
 */
export function futureAlternatives(ms: number, now: number): number[] {
  const d = new Date(ms);
  const minutes = d.getHours() * 60 + d.getMinutes();
  const candidates = [clockOnDay(minutes, now, 0), clockOnDay(minutes, now, 1)];
  if (d.getHours() < 12) candidates.push(clockOnDay(minutes + 720, now, 0));
  return [...new Set(candidates)].filter(c => c > now).sort((a, b) => a - b).slice(0, 2);
}

// ── Formatting ───────────────────────────────────────────────────────────────

const CLOCK_FMT = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

export function formatClock(ms: number): string {
  return CLOCK_FMT.format(ms);
}

/** "7:30–8:15 PM", or "11:30 AM–12:15 PM" when the halves of the day differ. */
export function formatClockRange(a: number, b: number): string {
  const pa = CLOCK_FMT.formatToParts(a);
  const pb = CLOCK_FMT.formatToParts(b);
  const period = (p: Intl.DateTimeFormatPart[]) => p.find(x => x.type === 'dayPeriod')?.value;
  const sameHalf = period(pa) && period(pa) === period(pb);
  const left = sameHalf
    ? pa.filter(x => x.type !== 'dayPeriod').map(x => x.value).join('').trim()
    : formatClock(a);
  return `${left}–${formatClock(b)}`;
}

/** "11:59 PM tonight", "9:00 AM tomorrow", "6:00 PM Fri". */
export function formatDayClock(ms: number, now: number): string {
  const off = dayOffsetOf(ms, now);
  const hour = new Date(ms).getHours();
  const day = off === 0 ? (hour >= 18 ? 'tonight' : 'today')
    : off === 1 ? 'tomorrow'
    : off === -1 ? 'yesterday'
    : new Date(ms).toLocaleDateString(undefined, { weekday: 'short', month: off < -6 || off > 6 ? 'short' : undefined, day: off < -6 || off > 6 ? 'numeric' : undefined });
  return `${formatClock(ms)} ${day}`;
}

/** 2_040_000 → "34 min", 3_900_000 → "1h 5m". */
export function formatSpan(ms: number): string {
  const mins = Math.round(Math.abs(ms) / MIN_MS);
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

/** "in 29 min" / "12 min ago" / "now". */
export function formatRelative(ms: number, now: number): string {
  const diff = ms - now;
  if (Math.abs(diff) < MIN_MS) return 'now';
  return diff > 0 ? `in ${formatSpan(diff)}` : `${formatSpan(diff)} ago`;
}

// ── Sorting ──────────────────────────────────────────────────────────────────

export interface PlanPhase {
  id: string;
  label: string;
  durationSeconds: number;
  type: PhaseType;
  deadlineMs?: number;
}

/**
 * Earliest deadline first — but only among work phases. Breaks and
 * transitions keep their positions, so "work, break, work" stays shaped that
 * way and the tasks are reshuffled into the work slots. Work without a
 * deadline goes after work with one, in the order it was written.
 */
export function sortByDeadline<T extends PlanPhase>(phases: T[]): T[] {
  const slots = phases.flatMap((p, i) => (p.type === 'work' ? [i] : []));
  const sorted = slots
    .map((slot, k) => ({ p: phases[slot], k }))
    .sort((a, b) => (a.p.deadlineMs ?? Infinity) - (b.p.deadlineMs ?? Infinity) || a.k - b.k)
    .map(x => x.p);
  const out = [...phases];
  slots.forEach((slot, j) => { out[slot] = sorted[j]; });
  return out;
}

// ── Fill phases ──────────────────────────────────────────────────────────────

/** Length a fill phase gets when nothing tells it where to end. */
export const FILL_DEFAULT_SECONDS = 25 * 60;
const FILL_MIN_SECONDS = 60;
const FILL_MAX_SECONDS = 7200;

/** Why a fill phase didn't get exactly "the time left". */
export type FillNote = 'open' | 'short' | 'capped';

/**
 * Give every fill phase (a task entered without a length) its share of the
 * time left. A fill phase with its own deadline runs up to that deadline; the
 * rest share whatever is left before the next such deadline, or before the
 * finish-by time at the end. With no end to fill towards, a fill phase gets
 * FILL_DEFAULT_SECONDS and is noted as 'open'.
 *
 * Shares are whole minutes, so a filled plan ends up to a minute early rather
 * than a few seconds late, and the numbers don't change on every clock tick.
 */
export function resolveFill<T extends PlanPhase & { fill?: boolean }>(
  phases: T[],
  mode: PlanMode,
  anchorMs: number | null,
  now: number,
): { phases: T[]; notes: Map<string, FillNote> } {
  const notes = new Map<string, FillNote>();
  if (!phases.some(p => p.fill)) return { phases, notes };

  const out = phases.map(p => (p.fill ? { ...p } : p));
  const finishMs = mode === 'finish' ? anchorMs : null;
  let segStart = mode === 'start' && anchorMs !== null ? anchorMs : now;

  const fillSegment = (endMs: number | null, idxs: number[]) => {
    const fills = idxs.filter(i => out[i].fill);
    if (fills.length > 0) {
      if (endMs === null) {
        for (const i of fills) { out[i].durationSeconds = FILL_DEFAULT_SECONDS; notes.set(out[i].id, 'open'); }
      } else {
        const fixed = idxs.filter(i => !out[i].fill).reduce((a, i) => a + out[i].durationSeconds, 0);
        const share = ((endMs - segStart) / 1000 - fixed) / fills.length;
        const minutes = Math.floor(share / 60) * 60;
        const secs = Math.min(FILL_MAX_SECONDS, Math.max(FILL_MIN_SECONDS, minutes));
        for (const i of fills) {
          out[i].durationSeconds = secs;
          if (share < FILL_MIN_SECONDS) notes.set(out[i].id, 'short');
          else if (minutes > FILL_MAX_SECONDS) notes.set(out[i].id, 'capped');
        }
      }
    }
    segStart += idxs.reduce((a, i) => a + out[i].durationSeconds, 0) * 1000;
  };

  let seg: number[] = [];
  out.forEach((p, i) => {
    seg.push(i);
    if (p.fill && p.deadlineMs !== undefined) { fillSegment(p.deadlineMs, seg); seg = []; }
  });
  fillSegment(finishMs, seg);

  return { phases: out, notes };
}

// ── Plan ─────────────────────────────────────────────────────────────────────

export interface PhaseTiming {
  startMs: number;
  endMs: number;
  /** Already finished in the current run — no projected time. */
  done: boolean;
  active: boolean;
  /** How far past its own deadline this phase is projected to end (0 = on time / no deadline). */
  lateMs: number;
}

export interface Plan {
  timings: PhaseTiming[];
  startMs: number;
  endMs: number;
  /** Latest the run can begin and still meet the finish time and every deadline. Null when nothing constrains it, or mid-run. */
  latestStartMs: number | null;
  /** Spare time against the tightest constraint; negative = behind. Null when there's nothing to measure against. */
  slackMs: number | null;
  /** Index of the phase whose deadline is tightest, 'finish' for the finish-by time, null if none. */
  tightest: number | 'finish' | null;
  running: boolean;
}

export interface LiveRun {
  activeIdx: number;
  remainingSeconds: number;
}

export function computePlan(
  phases: PlanPhase[],
  mode: PlanMode,
  anchorMs: number | null,
  live: LiveRun | null,
  now: number,
): Plan {
  const dur = phases.map(p => p.durationSeconds * 1000);
  const finishMs = mode === 'finish' ? anchorMs : null;

  // Constraints as (time, offset from run start at which it must be met).
  const cumEnd: number[] = [];
  dur.reduce((acc, d, i) => (cumEnd[i] = acc + d), 0);
  const total = cumEnd[cumEnd.length - 1] ?? 0;

  const timings: PhaseTiming[] = [];
  let tightest: number | 'finish' | null = null;
  let slackMs: number | null = null;
  const consider = (key: number | 'finish', slack: number) => {
    if (slackMs === null || slack < slackMs) { slackMs = slack; tightest = key; }
  };

  if (live && live.activeIdx >= 0 && live.activeIdx < phases.length) {
    // Mid-run: everything from the active phase on is projected from the live countdown.
    let t = now + live.remainingSeconds * 1000;
    phases.forEach((p, i) => {
      if (i < live.activeIdx) {
        timings.push({ startMs: now, endMs: now, done: true, active: false, lateMs: 0 });
        return;
      }
      const endMs = i === live.activeIdx ? t : (t += dur[i]);
      const startMs = endMs - (i === live.activeIdx ? live.remainingSeconds * 1000 : dur[i]);
      const lateMs = p.deadlineMs !== undefined ? Math.max(0, endMs - p.deadlineMs) : 0;
      if (p.deadlineMs !== undefined) consider(i, p.deadlineMs - endMs);
      timings.push({ startMs, endMs, done: false, active: i === live.activeIdx, lateMs });
    });
    const endMs = t;
    if (finishMs !== null) consider('finish', finishMs - endMs);
    return { timings, startMs: now, endMs, latestStartMs: null, slackMs, tightest, running: true };
  }

  // Not running: the latest start is the tightest of "finish by" and each deadline.
  let latestStartMs: number | null = null;
  const tighten = (key: number | 'finish', latest: number) => {
    if (latestStartMs === null || latest < latestStartMs) { latestStartMs = latest; tightest = key; }
  };
  if (finishMs !== null) tighten('finish', finishMs - total);
  phases.forEach((p, i) => { if (p.deadlineMs !== undefined) tighten(i, p.deadlineMs - cumEnd[i]); });

  const startMs = mode === 'start' && anchorMs !== null
    ? anchorMs
    : mode === 'finish' && latestStartMs !== null
      ? Math.max(latestStartMs, now)   // lay it out to finish on time — unless that start is already gone
      : now;

  phases.forEach((p, i) => {
    const endMs = startMs + cumEnd[i];
    const lateMs = p.deadlineMs !== undefined ? Math.max(0, endMs - p.deadlineMs) : 0;
    timings.push({ startMs: endMs - dur[i], endMs, done: false, active: false, lateMs });
  });
  if (latestStartMs !== null) slackMs = (latestStartMs as number) - startMs;

  return { timings, startMs, endMs: startMs + total, latestStartMs, slackMs, tightest, running: false };
}

// ── Rounds ───────────────────────────────────────────────────────────────────

export interface RoundPhase {
  label: string;
  durationSeconds: number;
  type: PhaseType;
}

/**
 * Split one long task into work rounds with breaks between them:
 * "Homework 2h" at 25/5 → Homework 1/5 25m, Break 5m, … Homework 5/5 20m.
 * A leftover shorter than 5 minutes is folded into the last round instead of
 * becoming a token round of its own.
 */
export function splitIntoRounds(label: string, totalSeconds: number, workMin = 25, breakMin = 5): RoundPhase[] {
  const work = Math.max(1, workMin) * 60;
  if (totalSeconds <= work) return [{ label, durationSeconds: totalSeconds, type: 'work' }];

  const chunks: number[] = [];
  let left = totalSeconds;
  while (left > 0) { chunks.push(Math.min(work, left)); left -= work; }
  if (chunks.length > 1 && chunks[chunks.length - 1] < 300) {
    chunks[chunks.length - 2] += chunks.pop()!;
  }

  const out: RoundPhase[] = [];
  chunks.forEach((secs, i) => {
    out.push({ label: `${label} ${i + 1}/${chunks.length}`, durationSeconds: secs, type: 'work' });
    if (i < chunks.length - 1 && breakMin > 0) {
      out.push({ label: 'Break', durationSeconds: breakMin * 60, type: 'break' });
    }
  });
  return out;
}
