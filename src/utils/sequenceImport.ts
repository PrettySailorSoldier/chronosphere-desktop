import type { PhaseType } from '../store/timerStore';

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
 *   // a comment
 *
 * When no type is given it is guessed from the label ("break", "rest",
 * "lunch" → break; "warm up", "cool down", "prep" → transition; else work).
 */

export interface ImportedPhase {
  label: string;
  durationSeconds: number;
  type: PhaseType;
}

export interface ImportedSequence {
  /** Empty when the text had no `# Name` header. */
  name: string;
  phases: ImportedPhase[];
  loop: boolean;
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
  | { ok: true; phase: ImportedPhase; repeat: number; note?: string }
  | { ok: false; error: string };

/** Parse a single phase line such as "Focus 25m x4 [work]". */
export function parsePhaseLine(raw: string): LineResult {
  let line = raw.trim();

  // Explicit type in brackets anywhere: [break] / (break).
  let type: PhaseType | null = null;
  for (const m of line.matchAll(/[[(]\s*([a-z]+)\s*[\])]/gi)) {
    const t = typeFromWord(m[1]);
    if (t) { type = t; line = line.replace(m[0], ' '); break; }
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
  if (fields.length > 1) {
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
  }

  if (seconds === null || seconds <= 0) {
    return { ok: false, error: `no duration found in "${raw.trim()}"` };
  }

  // "Focus for 25m" / "25m of reading" read naturally — drop the glue word.
  label = label.replace(/\s+for$/i, '').replace(/^(?:of|for)\s+/i, '').replace(/[:\-–—]+$/, '').trim();

  const finalType: PhaseType = type ?? guessType(label);
  let note: string | undefined;
  const clamped = Math.min(MAX_PHASE_SECONDS, Math.max(MIN_PHASE_SECONDS, seconds));
  if (clamped !== seconds) {
    note = `"${raw.trim()}" adjusted to ${formatDurationText(clamped)} (phases must be 30s–2h)`;
  }
  if (repeat < 1 || repeat > MAX_REPEAT) {
    return { ok: false, error: `repeat count in "${raw.trim()}" must be 1–${MAX_REPEAT}` };
  }

  return {
    ok: true,
    phase: { label: label || DEFAULT_LABEL[finalType], durationSeconds: clamped, type: finalType },
    repeat,
    note,
  };
}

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
    if (/^loop\s*[:=]?\s*(?:off|no|false)$/i.test(line)) { current.loop = false; return; }

    const r = parsePhaseLine(line);
    if (!r.ok) {
      // A spreadsheet's column-header row ("Label, Minutes, Type") isn't a mistake.
      const isHeaderRow = !/\d/.test(line) && /\b(duration|minutes?|mins?|time|length|seconds?)\b/i.test(line);
      if (!isHeaderRow) problems.push(`Line ${lineNo}: ${r.error}`);
      return;
    }
    if (r.note) problems.push(`Line ${lineNo}: ${r.note}`);
    if (total + r.repeat > MAX_PHASES) {
      problems.push(`Line ${lineNo}: stopped at ${MAX_PHASES} phases`);
      return;
    }
    for (let n = 0; n < r.repeat; n++) current.phases.push({ ...r.phase });
    total += r.repeat;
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
    return Array.from({ length: r.repeat }, () => ({ ...r.phase }));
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

  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) {
    problems.push(`${where}: no usable duration`);
    return [];
  }
  const rawType = typeof o.type === 'string' ? typeFromWord(o.type) : null;
  const type = rawType ?? guessType(label);
  const clamped = Math.min(MAX_PHASE_SECONDS, Math.max(MIN_PHASE_SECONDS, Math.round(seconds)));
  if (clamped !== Math.round(seconds)) {
    problems.push(`${where}: adjusted to ${formatDurationText(clamped)} (phases must be 30s–2h)`);
  }
  return [{ label: label.trim() || DEFAULT_LABEL[type], durationSeconds: clamped, type }];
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
    if (phases.length) sequences.push({ name, phases, loop: s.loop === true });
    else problems.push(`${name || `Sequence ${si + 1}`} has no usable phases — skipped`);
  });
  return { sequences, problems };
}

// ── Public API ───────────────────────────────────────────────────────────────

export function parseSequenceImport(text: string): ImportResult {
  const t = text.trim();
  if (!t) return { sequences: [], problems: [] };
  return t.startsWith('{') || t.startsWith('[') ? parseJson(t) : parseText(t);
}

/** The editor's phases as import-ready text, so a sequence round-trips through any text editor. */
export function phasesToText(name: string, phases: ImportedPhase[], loop: boolean): string {
  const lines: string[] = [];
  if (name.trim()) lines.push(`# ${name.trim()}`);
  if (loop) lines.push('loop');
  for (const p of phases) {
    const label = p.label.trim() || DEFAULT_LABEL[p.type];
    // Only spell the type out when the label alone would guess wrong.
    const tag = guessType(label) === p.type ? '' : ` [${p.type}]`;
    lines.push(`${label} ${formatDurationText(p.durationSeconds)}${tag}`);
  }
  return lines.join('\n') + '\n';
}
