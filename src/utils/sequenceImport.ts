import type { PhaseType } from '../store/timerStore';
import { CLOCK_TIME_SRC, FILL_DEFAULT_SECONDS, PlanMode, clockToText, parseClockTime, splitIntoRounds } from './planner';

/**
 * Turns a pasted list (or a .txt / .csv / .json file) into sequencer phases,
 * so a routine can be written once in any text editor instead of being built
 * phase by phase.
 *
 * Text format — one phase per line, forgiving about order and punctuation:
 *
 *   # Morning Routine        ← starts a named sequence (several per file is fine)
 *   loop                     ← that sequence repeats
 *   Warm up 5m               ← label + duration, either order
 *   25 Deep work             ← bare numbers are minutes
 *   Break, 5:00, break       ← CSV / tab / "|" columns work too
 *   - Focus 25m x4           ← bullets are ignored; "x4" repeats the line
 *   Lunch 1h [break]         ← [work] / [break] / [transition] sets the type
 *   Homework 2h by 11:59pm   ← "by" / "due" / "@" sets a deadline for that phase
 *   Fortnite                 ← no length: it fills whatever time is left (see resolveFill)
 *   Fortnite by 3am          ← …running up to its own deadline
 *   Essay 2h pomodoro 50/10  ← split into work rounds with breaks (25/5 if no numbers)
 *   finish by 11:59pm        ← plan the whole sequence backwards from a time
 *   start at 7pm             ← …or forwards from one ("start now" is the default)
 *   sort                     ← order work phases by deadline
 *   // a comment
 *
 * When no type is given it is guessed from the label ("break", "rest",
 * "lunch" → break; "warm up", "cool down", "prep" → transition; else work).
 */

export interface ImportedPhase {
  label: string;
  durationSeconds: number;
  type: PhaseType;
  /** Deadline as minutes after midnight (1440 = midnight tonight). Which day is decided on load. */
  by?: number;
  /** Entered without a length — takes the time left. `durationSeconds` is only a placeholder. */
  fill?: boolean;
}

export interface ImportedPlan {
  mode: PlanMode;
  /** Minutes after midnight for 'start' / 'finish'. */
  at?: number;
}

export interface ImportedSequence {
  /** Empty when the text had no `# Name` header. */
  name: string;
  phases: ImportedPhase[];
  loop: boolean;
  plan?: ImportedPlan;
  sortByDeadline?: boolean;
}

export interface ImportResult {
  sequences: ImportedSequence[];
  /** Human-readable notes about skipped or adjusted lines. */
  problems: string[];
}

/** Same bounds the sequencer editor enforces. */
export const MIN_PHASE_SECONDS = 30;
export const MAX_PHASE_SECONDS = 7200;
const MAX_REPEAT = 50;
const MAX_PHASES = 300;

// ── Durations ────────────────────────────────────────────────────────────────

const UNIT_SECONDS: Record<string, number> = { h: 3600, m: 60, s: 1 };

// One "<number><unit>" chunk; longer unit spellings first so "min" isn't read as "m" + "in".
const UNIT_CHUNK = String.raw`\d+(?:\.\d+)?\s*(?:hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])`;
const CLOCK = String.raw`\d+:\d{2}(?::\d{2})?`;
const BARE = String.raw`\d+(?:\.\d+)?`;
const DURATION = `(?:${CLOCK}|(?:${UNIT_CHUNK}\\s*)+|${BARE})`;

const DURATION_ONLY = new RegExp(`^${DURATION}$`, 'i');
const DURATION_AT_END = new RegExp(`^(.*?)\\s+(${DURATION})$`, 'i');
const DURATION_AT_START = new RegExp(`^(${DURATION})\\s+(.*)$`, 'i');

/** "25" → 1500, "1h30m" → 5400, "1:30" → 90, "1:00:00" → 3600. Null if not a duration. */
export function parseDurationText(raw: string): number | null {
  const t = raw.trim().toLowerCase();
  if (!DURATION_ONLY.test(t)) return null;

  const clock = t.match(/^(\d+):(\d{2})(?::(\d{2}))?$/);
  if (clock) {
    const [a, b, c] = [clock[1], clock[2], clock[3]].map(v => (v === undefined ? undefined : parseInt(v, 10)));
    if (c !== undefined) return b! < 60 && c < 60 ? a! * 3600 + b! * 60 + c : null; // h:mm:ss
    return b! < 60 ? a! * 60 + b! : null;                                            // m:ss
  }

  if (/^\d+(?:\.\d+)?$/.test(t)) return Math.round(parseFloat(t) * 60);

  let total = 0;
  for (const m of t.matchAll(/(\d+(?:\.\d+)?)\s*([hms])[a-z]*/g)) {
    total += parseFloat(m[1]) * UNIT_SECONDS[m[2]];
  }
  return Math.round(total);
}

/** 1500 → "25m", 90 → "1m30s", 5400 → "1h30m". */
export function formatDurationText(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return [h && `${h}h`, m && `${m}m`, s && `${s}s`].filter(Boolean).join('') || '0m';
}

// ── Types ────────────────────────────────────────────────────────────────────

const TYPE_ALIASES: Record<string, PhaseType> = {
  work: 'work', focus: 'work', deep: 'work', study: 'work',
  break: 'break', rest: 'break', pause: 'break',
  transition: 'transition', trans: 'transition', buffer: 'transition', prep: 'transition',
};

function typeFromWord(word: string): PhaseType | null {
  return TYPE_ALIASES[word.trim().toLowerCase()] ?? null;
}

export function guessType(label: string): PhaseType {
  const l = label.toLowerCase();
  if (/\b(break|rest|lunch|nap|relax|recover)/.test(l)) return 'break';
  if (/\b(warm[\s-]?up|cool[\s-]?down|wind[\s-]?down|transition|buffer|prep)/.test(l)) return 'transition';
  return 'work';
}

const DEFAULT_LABEL: Record<PhaseType, string> = {
  work: 'Focus', break: 'Break', transition: 'Transition',
};

// ── Lines ────────────────────────────────────────────────────────────────────

type LineResult =
  | { ok: true; phase: ImportedPhase; repeat: number; note?: string; rounds?: { work: number; brk: number } }
  | { ok: false; error: string };

const DEADLINE_RE = new RegExp(`(?:^|\\s)(?:by|due(?:\\s+by)?|before|@)\\s*(${CLOCK_TIME_SRC})(?=\\s|$)`, 'i');

/** One parsed line → the phases it stands for (a "pomodoro" line becomes several). */
function expandLine(r: Extract<LineResult, { ok: true }>): ImportedPhase[] {
  if (!r.rounds) return [r.phase];
  return splitIntoRounds(r.phase.label, r.phase.durationSeconds, r.rounds.work, r.rounds.brk).map(p => ({
    ...p,
    durationSeconds: Math.min(MAX_PHASE_SECONDS, Math.max(MIN_PHASE_SECONDS, p.durationSeconds)),
    // Every round carries the task's deadline, so sorting keeps the rounds together.
    ...(r.phase.by !== undefined && p.type === 'work' ? { by: r.phase.by } : {}),
  }));
}

/** Parse a single phase line such as "Focus 25m x4 [work]". */
export function parsePhaseLine(raw: string): LineResult {
  let line = raw.trim();

  // Explicit type in brackets anywhere: [break] / (break).
  let type: PhaseType | null = null;
  for (const m of line.matchAll(/[[(]\s*([a-z]+)\s*[\])]/gi)) {
    const t = typeFromWord(m[1]);
    if (t) { type = t; line = line.replace(m[0], ' '); break; }
  }
  // "[fill]" — take the time left even though the label ends in a number ("Chapter 3 [fill]").
  let fillTag = false;
  const ft = line.match(/[[(]\s*fill\s*[\])]/i);
  if (ft) { fillTag = true; line = line.replace(ft[0], ' '); }

  // Deadline: "by 11:59pm", "due 5pm", "due by noon", "@ 23:59".
  let by: number | undefined;
  const dl = line.match(DEADLINE_RE);
  if (dl) {
    const parsed = parseClockTime(dl[1]);
    if (parsed === null) return { ok: false, error: `couldn't read the time in "${raw.trim()}"` };
    by = parsed;
    line = line.slice(0, dl.index) + ' ' + line.slice(dl.index! + dl[0].length);
  }

  // Rounds: "pomodoro" (25/5) or "pomodoro 50/10".
  let rounds: { work: number; brk: number } | undefined;
  const rd = line.match(/\s(?:pomodoro|pomo|rounds)(?:\s+(\d+)\s*\/\s*(\d+))?(?=\s|$)/i);
  if (rd) {
    rounds = { work: rd[1] ? parseInt(rd[1], 10) : 25, brk: rd[2] ? parseInt(rd[2], 10) : 5 };
    if (rounds.work < 1 || rounds.work > 120 || rounds.brk > 60) {
      return { ok: false, error: `rounds in "${raw.trim()}" must be 1–120 min work / 0–60 min break` };
    }
    line = line.slice(0, rd.index) + ' ' + line.slice(rd.index! + rd[0].length);
  }

  // Collapse runs of spaces only — tabs are column separators (spreadsheet pastes).
  line = line.replace(/ {2,}/g, ' ').trim();

  // Repeat: "x4" / "×4" at the end, or "4x" at the start.
  let repeat = 1;
  const repEnd = line.match(/\s+[x×*]\s*(\d+)$/i);
  const repStart = line.match(/^(\d+)\s*[x×]\s+/i);
  if (repEnd) { repeat = parseInt(repEnd[1], 10); line = line.slice(0, repEnd.index).trim(); }
  else if (repStart) { repeat = parseInt(repStart[1], 10); line = line.slice(repStart[0].length).trim(); }

  let label = '';
  let seconds: number | null = null;

  const fields = line.split(/\s*(?:[,\t|;]|\s[-–—]\s)\s*/).filter(f => f.length > 0);
  if (fillTag) {
    label = fields.join(' ');
  } else if (fields.length > 1) {
    // Column form: whichever field is a duration is the duration, a lone type
    // word is the type, and whatever is left is the label.
    const rest: string[] = [];
    let typeField = '';
    for (const f of fields) {
      if (seconds === null && DURATION_ONLY.test(f)) { seconds = parseDurationText(f); continue; }
      const t = typeFromWord(f);
      if (t && !type) { type = t; typeField = f; continue; }
      rest.push(f);
    }
    // "Rest, 10" — the only word was both the type and the name, so keep it as the name.
    label = rest.join(' ') || typeField;
  } else if (DURATION_ONLY.test(line)) {
    seconds = parseDurationText(line);
  } else {
    const end = line.match(DURATION_AT_END);
    const start = line.match(DURATION_AT_START);
    if (end) { label = end[1]; seconds = parseDurationText(end[2]); }
    else if (start) { seconds = parseDurationText(start[1]); label = start[2]; }
    else label = line;
  }

  // No length at all: a fill phase that takes whatever time is left.
  const fill = fillTag || seconds === null;
  if (fill) {
    if (!label && !type && by === undefined) return { ok: false, error: `no duration found in "${raw.trim()}"` };
    if (rounds) return { ok: false, error: `"${raw.trim()}" needs a length to split into rounds` };
  } else if (seconds! <= 0) {
    return { ok: false, error: `no duration found in "${raw.trim()}"` };
  }

  // "Focus for 25m" / "25m of reading" read naturally — drop the glue word.
  label = label.replace(/\s+for$/i, '').replace(/^(?:of|for)\s+/i, '').replace(/[:\-–—]+$/, '').trim();

  const finalType: PhaseType = type ?? guessType(label);
  let note: string | undefined;
  // A task being split into rounds may be longer than one phase is allowed to be.
  const clamped = fill ? FILL_DEFAULT_SECONDS
    : rounds ? Math.max(MIN_PHASE_SECONDS, seconds!) : Math.min(MAX_PHASE_SECONDS, Math.max(MIN_PHASE_SECONDS, seconds!));
  if (!fill && clamped !== seconds) {
    note = `"${raw.trim()}" adjusted to ${formatDurationText(clamped)} (phases must be 30s–2h)`;
  }
  if (repeat < 1 || repeat > MAX_REPEAT) {
    return { ok: false, error: `repeat count in "${raw.trim()}" must be 1–${MAX_REPEAT}` };
  }

  return {
    ok: true,
    phase: {
      label: label || DEFAULT_LABEL[finalType],
      durationSeconds: clamped,
      type: finalType,
      ...(by !== undefined ? { by } : {}),
      ...(fill ? { fill: true } : {}),
    },
    repeat,
    note,
    rounds,
  };
}

const PLAN_RE = new RegExp(`^(finish(?:\\s+by)?|end(?:\\s+by)?|done\\s+by|start(?:\\s+at)?|begin(?:\\s+at)?)\\s+(${CLOCK_TIME_SRC})$`, 'i');

function parseText(text: string): ImportResult {
  const sequences: ImportedSequence[] = [];
  const problems: string[] = [];
  let current: ImportedSequence = { name: '', phases: [], loop: false };
  let total = 0;

  const flush = () => {
    if (current.phases.length > 0) sequences.push(current);
    else if (current.name) problems.push(`"${current.name}" has no phases — skipped`);
  };

  text.split(/\r?\n/).forEach((rawLine, i) => {
    const lineNo = i + 1;
    // Strip list bullets / numbering: "- ", "* ", "• ", "1. ", "2) ".
    const line = rawLine.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim();
    if (!line || line.startsWith('//')) return;

    const header = line.match(/^#+\s*(.*)$/);
    if (header) {
      flush();
      current = { name: header[1].trim(), phases: [], loop: false };
      return;
    }

    if (/^(?:loop|repeat|loop\s*[:=]?\s*(?:on|yes|true))$/i.test(line)) { current.loop = true; return; }
    if (/^sort(?:\s+by\s+deadlines?)?$/i.test(line)) { current.sortByDeadline = true; return; }
    if (/^start\s+now$/i.test(line)) { current.plan = { mode: 'now' }; return; }
    const planLine = line.match(PLAN_RE);
    if (planLine) {
      const at = parseClockTime(planLine[2]);
      if (at === null) { problems.push(`Line ${lineNo}: couldn't read the time in "${line}"`); return; }
      current.plan = { mode: /^(?:start|begin)/i.test(planLine[1]) ? 'start' : 'finish', at };
      return;
    }
    if (/^loop\s*[:=]?\s*(?:off|no|false)$/i.test(line)) { current.loop = false; return; }

    // A spreadsheet's column-header row ("Label, Minutes, Type") isn't a task to fill.
    const columns = line.split(/\s*[,\t|;]\s*/);
    if (columns.length > 1 && !/\d/.test(line)
      && columns.some(c => /^(?:duration|minutes?|mins?|time|length|seconds?|secs?)$/i.test(c))) return;

    const r = parsePhaseLine(line);
    if (!r.ok) {
      problems.push(`Line ${lineNo}: ${r.error}`);
      return;
    }
    if (r.note) problems.push(`Line ${lineNo}: ${r.note}`);
    const expanded = expandLine(r);
    if (total + r.repeat * expanded.length > MAX_PHASES) {
      problems.push(`Line ${lineNo}: stopped at ${MAX_PHASES} phases`);
      return;
    }
    for (let n = 0; n < r.repeat; n++) current.phases.push(...expanded.map(p => ({ ...p })));
    total += r.repeat * expanded.length;
  });
  flush();

  return { sequences, problems };
}

// ── JSON ─────────────────────────────────────────────────────────────────────

function phaseFromJson(step: unknown, where: string, problems: string[]): ImportedPhase[] {
  if (typeof step === 'string') {
    const r = parsePhaseLine(step);
    if (!r.ok) { problems.push(`${where}: ${r.error}`); return []; }
    if (r.note) problems.push(`${where}: ${r.note}`);
    const expanded = expandLine(r);
    return Array.from({ length: r.repeat }, () => expanded.map(p => ({ ...p }))).flat();
  }
  if (typeof step !== 'object' || step === null) {
    problems.push(`${where}: not a phase`);
    return [];
  }
  const o = step as Record<string, unknown>;
  const label = typeof o.label === 'string' ? o.label : typeof o.name === 'string' ? o.name : '';

  let seconds: number | null = null;
  if (typeof o.durationSeconds === 'number') seconds = o.durationSeconds;
  else if (typeof o.seconds === 'number') seconds = o.seconds;
  else if (typeof o.minutes === 'number') seconds = o.minutes * 60;
  else if (typeof o.duration === 'number') seconds = o.duration * 60;
  else if (typeof o.duration === 'string') seconds = parseDurationText(o.duration);

  const rawType = typeof o.type === 'string' ? typeFromWord(o.type) : null;
  const type = rawType ?? guessType(label);
  const rawBy = typeof o.by === 'string' ? o.by : typeof o.deadline === 'string' ? o.deadline : undefined;
  const by = rawBy !== undefined ? parseClockTime(rawBy) : null;
  if (rawBy !== undefined && by === null) problems.push(`${where}: couldn't read the deadline "${rawBy}"`);

  // No length (or "fill": true / "duration": "fill") — takes the time left.
  if (o.fill === true || o.duration === 'fill' || (seconds === null && label.trim())) {
    return [{ label: label.trim() || DEFAULT_LABEL[type], durationSeconds: FILL_DEFAULT_SECONDS, type, fill: true, ...(by !== null ? { by } : {}) }];
  }
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) {
    problems.push(`${where}: no usable duration`);
    return [];
  }
  const clamped = Math.min(MAX_PHASE_SECONDS, Math.max(MIN_PHASE_SECONDS, Math.round(seconds)));
  if (clamped !== Math.round(seconds)) {
    problems.push(`${where}: adjusted to ${formatDurationText(clamped)} (phases must be 30s–2h)`);
  }
  return [{ label: label.trim() || DEFAULT_LABEL[type], durationSeconds: clamped, type, ...(by !== null ? { by } : {}) }];
}

function parseJson(text: string): ImportResult {
  const problems: string[] = [];
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (e) {
    return { sequences: [], problems: [`Not valid JSON: ${(e as Error).message}`] };
  }

  // Accepted shapes: a list of phases, one sequence object, or a list of sequences.
  const isSeqObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v)
    && (Array.isArray((v as Record<string, unknown>).steps) || Array.isArray((v as Record<string, unknown>).phases));

  let rawSeqs: Record<string, unknown>[];
  if (Array.isArray(data) && data.length > 0 && data.every(isSeqObject)) rawSeqs = data;
  else if (Array.isArray(data)) rawSeqs = [{ phases: data }];
  else if (isSeqObject(data)) rawSeqs = [data];
  else return { sequences: [], problems: ['JSON needs a list of phases or a sequence with "steps"/"phases"'] };

  const sequences: ImportedSequence[] = [];
  let total = 0;
  rawSeqs.forEach((s, si) => {
    const name = typeof s.name === 'string' ? s.name.trim() : '';
    const steps = (Array.isArray(s.steps) ? s.steps : s.phases) as unknown[];
    const phases: ImportedPhase[] = [];
    steps.forEach((step, pi) => {
      const where = `${name || `Sequence ${si + 1}`}, phase ${pi + 1}`;
      for (const p of phaseFromJson(step, where, problems)) {
        if (total >= MAX_PHASES) return;
        phases.push(p);
        total++;
      }
    });
    if (!phases.length) {
      problems.push(`${name || `Sequence ${si + 1}`} has no usable phases — skipped`);
      return;
    }
    const seq: ImportedSequence = { name, phases, loop: s.loop === true };
    if (s.sortByDeadline === true) seq.sortByDeadline = true;
    const finish = typeof s.finishBy === 'string' ? parseClockTime(s.finishBy) : null;
    const start = typeof s.startAt === 'string' ? parseClockTime(s.startAt) : null;
    const plan = s.plan as { mode?: unknown; time?: unknown } | undefined;
    if (finish !== null) seq.plan = { mode: 'finish', at: finish };
    else if (start !== null) seq.plan = { mode: 'start', at: start };
    else if (plan && (plan.mode === 'start' || plan.mode === 'finish') && typeof plan.time === 'string' && parseClockTime(plan.time) !== null) {
      seq.plan = { mode: plan.mode, at: parseClockTime(plan.time)! };
    }
    sequences.push(seq);
  });
  return { sequences, problems };
}

// ── Public API ───────────────────────────────────────────────────────────────

export function parseSequenceImport(text: string): ImportResult {
  const t = text.trim();
  if (!t) return { sequences: [], problems: [] };
  return t.startsWith('{') || t.startsWith('[') ? parseJson(t) : parseText(t);
}

/** A sequence as import-ready text, so it round-trips through any text editor. */
export function sequenceToText(seq: ImportedSequence): string {
  const lines: string[] = [];
  if (seq.name.trim()) lines.push(`# ${seq.name.trim()}`);
  if (seq.loop) lines.push('loop');
  if (seq.plan?.mode === 'finish' && seq.plan.at !== undefined) lines.push(`finish by ${clockToText(seq.plan.at)}`);
  if (seq.plan?.mode === 'start' && seq.plan.at !== undefined) lines.push(`start at ${clockToText(seq.plan.at)}`);
  if (seq.sortByDeadline) lines.push('sort by deadline');
  for (const p of seq.phases) {
    const label = p.label.trim() || DEFAULT_LABEL[p.type];
    // Only spell the type out when the label alone would guess wrong.
    const tag = guessType(label) === p.type ? '' : ` [${p.type}]`;
    const by = p.by !== undefined ? ` by ${clockToText(p.by)}` : '';
    if (p.fill) {
      // A bare label reads back as a fill phase — unless it ends in something that looks like a length.
      const plain = parsePhaseLine(label);
      const fillTag = plain.ok && plain.phase.fill ? '' : ' [fill]';
      lines.push(`${label}${by}${tag}${fillTag}`);
    } else {
      lines.push(`${label} ${formatDurationText(p.durationSeconds)}${by}${tag}`);
    }
  }
  return lines.join('\n') + '\n';
}
