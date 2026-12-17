import { useEffect, useRef, useCallback, useMemo, useState } from 'react';
import { load } from '@tauri-apps/plugin-store';
import { listen } from '@tauri-apps/api/event';
import { useShallow } from 'zustand/react/shallow';
import {
  useTimerStore, ResolvedStep, Sequence, CustomStep, PhaseType, StepKey, Settings,
  isCustomStep, sequenceStepLabel, sequenceStepSeconds, notify,
} from '../store/timerStore';
import {
  parseSequenceImport, sequenceToText, formatDurationText, parseDurationText, ImportedPhase, ImportedPlan,
} from '../utils/sequenceImport';
import {
  PlanMode, FillNote, computePlan, resolveFill, sortByDeadline, splitIntoRounds, clockOnDay, minutesOfDay,
  clockToStorage, parseClockTime, isPast, futureAlternatives, formatClock, formatClockRange,
  formatDayClock, formatSpan, formatRelative, dayOffsetOf,
} from '../utils/planner';
import { ClockTimeInput } from './ClockTimeInput';
import { EndTimes } from './EndTimes';
import styles from './SequencerPanel.module.css';

// ── Types ────────────────────────────────────────────────────────────────────

interface Phase {
  id: string;
  label: string;
  durationSeconds: number;
  type: PhaseType;
  /** Absolute deadline (epoch ms) — this phase should be finished by then. */
  deadlineMs?: number;
  /**
   * Takes whatever time is left (before its deadline, or the finish-by time)
   * instead of a fixed length. `durationSeconds` is recomputed from the plan
   * until a run starts, which freezes it.
   */
  fill?: boolean;
}

/** Shape of sequencer-state.json. Everything after `phases` was added later, so it's all optional. */
interface PersistedState {
  phases: Phase[];
  loop?: boolean;
  /** Name the editor was last saved as / loaded from — prefills the save box. */
  name?: string;
  planMode?: PlanMode;
  planTimeMs?: number | null;
  sortByDeadline?: boolean;
  /** Minutes before the start-by time to send a heads-up; 0 = only at the time; -1 = no reminders. */
  reminderLead?: number;
  showTimes?: boolean;
  /** Phase ids in the order the current run is playing them (only while sorted). */
  runOrder?: string[] | null;
}

/** What undo / redo step through: the phases and the plan, not display preferences. */
interface Snapshot {
  phases: Phase[];
  loop: boolean;
  planMode: PlanMode;
  planTimeMs: number | null;
  sortOn: boolean;
  savedName: string;
}

const HISTORY_LIMIT = 100;
/** Edits closer together than this (typing a name, nudging a time) undo as one step. */
const HISTORY_SETTLE_MS = 600;

function sameSnapshotRefs(a: Snapshot, b: Snapshot): boolean {
  return a.phases === b.phases && a.loop === b.loop && a.planMode === b.planMode
    && a.planTimeMs === b.planTimeMs && a.sortOn === b.sortOn && a.savedName === b.savedName;
}

function sameSnapshot(a: Snapshot, b: Snapshot): boolean {
  return sameSnapshotRefs(a, b) || (
    a.loop === b.loop && a.planMode === b.planMode && a.planTimeMs === b.planTimeMs
    && a.sortOn === b.sortOn && a.savedName === b.savedName
    && JSON.stringify(a.phases) === JSON.stringify(b.phases)
  );
}

/** A time the user set that had already passed — the "did you mean…?" prompt. */
interface TimeCheck {
  /** 'plan' for the start-at / finish-by time, otherwise a phase id. */
  key: string;
  /** 'entered' = it was already gone when set; 'stale' = left over from an earlier session. */
  reason: 'entered' | 'stale';
}

const REMINDER_OPTIONS: { value: number; label: string }[] = [
  { value: -1, label: 'Off' },
  { value: 0,  label: 'At start time' },
  { value: 5,  label: '5 min before' },
  { value: 10, label: '10 min before' },
  { value: 15, label: '15 min before' },
  { value: 30, label: '30 min before' },
];

// ── Constants ─────────────────────────────────────────────────────────────────

const TYPE_COLORS: Record<Phase['type'], string> = {
  work:       '#9333ea',
  break:      '#2563eb',
  transition: '#d97706',
};

const TIMER_COLORS: Record<Phase['type'], string> = {
  work:       'rgba(192,132,252,1)',
  break:      'rgba(96,165,250,1)',
  transition: 'rgba(251,191,36,1)',
};

const TYPE_CYCLE: Phase['type'][] = ['work', 'break', 'transition'];

const RING_R    = 62;
const RING_CIRC = 2 * Math.PI * RING_R; // ≈ 389.6

/** Stable id so the panel can recognise its own run in the shared engine. */
const SEQUENCER_ID = 'sequencer';

/** Completion tone per phase type — the panel used to transition in silence. */
const TYPE_SOUNDS: Record<Phase['type'], string> = {
  work:       'workComplete',
  break:      'breakComplete',
  transition: 'chime',
};

const TEMPLATES: Record<string, Omit<Phase, 'id'>[]> = {
  '🍅 Pomodoro': [
    { label: 'Focus',      durationSeconds: 1500, type: 'work' },
    { label: 'Break',      durationSeconds:  300, type: 'break' },
    { label: 'Focus',      durationSeconds: 1500, type: 'work' },
    { label: 'Break',      durationSeconds:  300, type: 'break' },
    { label: 'Focus',      durationSeconds: 1500, type: 'work' },
    { label: 'Long Break', durationSeconds:  900, type: 'break' },
  ],
  '🌊 Flow': [
    { label: 'Warm Up',   durationSeconds:  300, type: 'transition' },
    { label: 'Deep Work', durationSeconds: 2700, type: 'work' },
    { label: 'Rest',      durationSeconds:  600, type: 'break' },
  ],
  '⚡ Sprint': [
    { label: 'Sprint', durationSeconds: 900, type: 'work' },
    { label: 'Sprint', durationSeconds: 900, type: 'work' },
    { label: 'Sprint', durationSeconds: 900, type: 'work' },
    { label: 'Rest',   durationSeconds: 300, type: 'break' },
  ],
  '🌱 Starter': [
    { label: 'Just start.', durationSeconds: 300, type: 'work' },
  ],
};

// ── Helpers ───────────────────────────────────────────────────────────────────

function genId(): string {
  return Math.random().toString(36).slice(2, 9) + Date.now().toString(36);
}

function makePhases(templates: Omit<Phase, 'id'>[]): Phase[] {
  return templates.map(t => ({ ...t, id: genId() }));
}

const DEFAULT_PHASES: Phase[] = makePhases([
  { label: 'Focus',      durationSeconds: 1500, type: 'work' },
  { label: 'Break',      durationSeconds:  300, type: 'break' },
  { label: 'Focus',      durationSeconds: 1500, type: 'work' },
  { label: 'Break',      durationSeconds:  300, type: 'break' },
  { label: 'Focus',      durationSeconds: 1500, type: 'work' },
  { label: 'Long Break', durationSeconds:  900, type: 'break' },
]);

function fmtTime(s: number): string {
  const m  = Math.floor(s / 60);
  const ss = s % 60;
  return `${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}

function fmtDuration(s: number): string {
  if (s % 60 === 0) return `${s / 60}m`;
  const m  = Math.floor(s / 60);
  const ss = s % 60;
  return `${m}:${String(ss).padStart(2, '0')}`;
}

/** What was typed in a duration box: "25", "1:30", "1h30m", or "fill" for "the time left". */
function parseDurationInput(raw: string): number | 'fill' | null {
  const t = raw.trim().toLowerCase();
  if (t === 'fill' || t === '↔') return 'fill';
  const s = parseDurationText(t);
  return s === null || s <= 0 ? null : Math.min(7200, Math.max(30, s));
}

function withoutFill(p: Phase): Phase {
  const { fill: _fill, ...rest } = p;
  return rest;
}

/** Epoch ms → the "HH:MM" an <input type="time"> holds. */
function toTimeValue(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

const FILL_TITLES: Record<FillNote | 'ok', string> = {
  ok:     'Fills the time left',
  open:   'Fills the time left — but nothing sets an end yet. Use 🏁 Finish by, or give it a due time.',
  short:  'Fills the time left — and there’s none left before its end, so it gets a minute',
  capped: 'Fills the time left — capped at 2h; the rest is spare time',
};

/**
 * An end time typed into a box. Holds its own draft while focused, so the clock
 * ticking (and the plan shifting by a few seconds) doesn't fight the typing.
 * Commits on blur or Enter; Escape backs out.
 */
function EndTimeInput({ endMs, onCommit, onDone, autoFocus }: {
  endMs: number;
  onCommit: (hhmm: string) => void;
  onDone?: () => void;
  autoFocus?: boolean;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const cancelRef = useRef(false);
  return (
    <input
      type="time"
      className={styles.endTimeInput}
      value={draft ?? toTimeValue(endMs)}
      autoFocus={autoFocus}
      onChange={e => setDraft(e.target.value)}
      onKeyDown={e => {
        if (e.key === 'Enter') e.currentTarget.blur();
        if (e.key === 'Escape') { cancelRef.current = true; e.currentTarget.blur(); }
      }}
      onBlur={() => {
        const value = draft;
        setDraft(null);
        if (!cancelRef.current && value && value !== toTimeValue(endMs)) onCommit(value);
        cancelRef.current = false;
        onDone?.();
      }}
      title="When this phase should end — its length changes to fit"
    />
  );
}

function toResolvedSteps(phases: Phase[]): ResolvedStep[] {
  return phases.map((p, i) => {
    const label = p.label.trim() || `Phase ${i + 1}`;
    return {
      label,
      seconds: p.durationSeconds,
      sound: TYPE_SOUNDS[p.type],
      notification: `${label} complete!`,
      kind: p.type === 'work' ? 'focus' : 'break',
    };
  });
}

/** Preset steps (from sequences built in Settings) mapped onto a sequencer colour. */
const PRESET_TYPES: Record<StepKey, PhaseType> = {
  pomodoro:   'work',
  deepWork:   'work',
  shortBreak: 'break',
  longBreak:  'break',
};

/**
 * Phases → a saved sequence's steps. Saved as custom steps so durations are
 * fixed, with the tone and phase type baked in — the sequence then plays the
 * same from Flow Sequences as it does here, and reloads looking the same.
 */
function toSavedSteps(phases: ImportedPhase[]): CustomStep[] {
  return phases.map((p, i) => ({
    label: p.label.trim() || `Phase ${i + 1}`,
    seconds: p.durationSeconds,
    sound: TYPE_SOUNDS[p.type],
    type: p.type,
    ...(p.by !== undefined ? { by: clockToStorage(p.by) } : {}),
    ...(p.fill ? { fill: true } : {}),
  }));
}

/** Editor phase → day-independent form (deadline kept as a time of day) for saving and exporting. */
function toPlain(p: Phase): ImportedPhase {
  return {
    label: p.label,
    durationSeconds: p.durationSeconds,
    type: p.type,
    ...(p.deadlineMs !== undefined ? { by: minutesOfDay(p.deadlineMs) } : {}),
    ...(p.fill ? { fill: true } : {}),
  };
}

/** Day-independent phase → editor phase, with its deadline placed on today. */
function fromPlain(p: ImportedPhase, now: number): Phase {
  const { by, ...rest } = p;
  return { ...rest, id: genId(), ...(by !== undefined ? { deadlineMs: clockOnDay(by, now) } : {}) };
}

/** Plan in the editor → day-independent form. */
function toPlainPlan(mode: PlanMode, timeMs: number | null): ImportedPlan {
  return mode !== 'now' && timeMs !== null ? { mode, at: minutesOfDay(timeMs) } : { mode: 'now' };
}

interface SavedExtras {
  plan?: ImportedPlan;
  sortByDeadline?: boolean;
}

/**
 * Add a saved sequence, or replace the one already saved under the same name
 * (case-insensitive) so re-saving doesn't pile up near-duplicates.
 */
function upsertByName(list: Sequence[], name: string, phases: ImportedPhase[], loop: boolean, extras: SavedExtras = {}): { list: Sequence[]; updated: boolean } {
  const existing = list.find(s => s.name.trim().toLowerCase() === name.toLowerCase());
  const saved: Sequence = {
    id:    existing?.id ?? `${Date.now().toString()}-${genId()}`,
    name,
    steps: toSavedSteps(phases),
    loop,
    ...(extras.plan && extras.plan.mode !== 'now'
      ? { plan: { mode: extras.plan.mode, time: extras.plan.at !== undefined ? clockToStorage(extras.plan.at) : undefined } }
      : {}),
    ...(extras.sortByDeadline ? { sortByDeadline: true } : {}),
  };
  return {
    list: existing ? list.map(s => s.id === existing.id ? saved : s) : [...list, saved],
    updated: !!existing,
  };
}

/** Keys of every time in the editor that is already in the past. */
function pastTimeKeys(phases: Phase[], mode: PlanMode, planTimeMs: number | null, now: number): string[] {
  const keys = phases.filter(p => p.deadlineMs !== undefined && isPast(p.deadlineMs, now)).map(p => p.id);
  if (mode !== 'now' && planTimeMs !== null && isPast(planTimeMs, now)) keys.unshift('plan');
  return keys;
}

/** A sensible first value when switching to "start at" / "finish by". */
function defaultPlanTime(mode: PlanMode, totalSeconds: number, now: number): number {
  const quarter = 15 * 60_000;
  const base = mode === 'finish' ? now + totalSeconds * 1000 : now;
  return Math.ceil((base + 60_000) / quarter) * quarter;
}

const IMPORT_PLACEHOLDER = `One phase per line, e.g.

# Tonight
finish by 11:59pm
Clean master bedroom 45m
Garage shelves 1h
Break 10m
Homework 2h pomodoro by 11:59pm
Fortnite          ← no length: fills the time left

Or open a .txt / .csv / .json file.`;

/** A saved sequence → editable phases. Preset steps take today's preset lengths; deadlines land on today. */
function fromSavedSequence(seq: Sequence, settings: Settings, now: number): Phase[] {
  return seq.steps.flatMap((step) => {
    if (!isCustomStep(step) && !(step in PRESET_TYPES)) return [];
    const by = isCustomStep(step) && step.by ? parseClockTime(step.by) : null;
    return [{
      id: genId(),
      label: sequenceStepLabel(step),
      durationSeconds: sequenceStepSeconds(step, settings),
      type: isCustomStep(step) ? step.type ?? 'work' : PRESET_TYPES[step],
      ...(by !== null ? { deadlineMs: clockOnDay(by, now) } : {}),
      ...(isCustomStep(step) && step.fill ? { fill: true } : {}),
    }];
  });
}

// ── Component ─────────────────────────────────────────────────────────────────

export function SequencerPanel() {
  // ── Persisted phases ────────────────────────────────────────────────────────
  const [phases, setPhases] = useState<Phase[]>(DEFAULT_PHASES);
  const [loop, setLoop] = useState(false);
  const [savedName, setSavedName] = useState('');

  // ── Real-clock plan ─────────────────────────────────────────────────────────
  const [planMode,     setPlanMode]     = useState<PlanMode>('now');
  const [planTimeMs,   setPlanTimeMs]   = useState<number | null>(null);
  const [sortOn,       setSortOn]       = useState(false);
  const [reminderLead, setReminderLead] = useState(10);
  const [showTimes,    setShowTimes]    = useState(true);
  const [runOrder,     setRunOrder]     = useState<string[] | null>(null);
  const [planOptionsOpen, setPlanOptionsOpen] = useState(false);
  const [timeChecks,   setTimeChecks]   = useState<TimeCheck[]>([]);
  const [now,          setNow]          = useState(() => Date.now());

  // Saved sequences live in the shared store alongside the ones built in
  // Settings, so they also show up under Flow Sequences.
  const sequences = useTimerStore((s) => s.sequences);

  // ── Timer state — owned by the Rust engine, not this component ──────────────
  //
  // This panel used to run its own setInterval countdown entirely separate from
  // the app's timer engine. That meant it drifted (interval callbacks are not a
  // clock), advanced phases in total silence, lost everything when the window
  // closed, and could run at the same time as a "real" timer with the two
  // fighting over the UI. It now drives the same engine as every other timer,
  // so it inherits wall-clock accuracy, tones, notifications and rehydration.
  const mine = useTimerStore(useShallow((s) => s.timers[SEQUENCER_ID] ?? null));

  const isOurs      = mine !== null;
  const activeIdx   = isOurs ? mine?.sequence_step ?? null : null;
  const secondsLeft = isOurs ? mine?.remaining_seconds ?? 0 : 0;
  const running     = isOurs && mine?.phase === 'Running';
  const paused      = isOurs && mine?.phase === 'Paused';
  const started     = activeIdx !== null;

  const [isComplete, setIsComplete] = useState(false);

  // ── Editor UI state ─────────────────────────────────────────────────────────
  const [editingDurId,  setEditingDurId]  = useState<string | null>(null);
  /** Whether the duration box being typed in is the one on the row or in the expanded editor. */
  const [editingDurWhere, setEditingDurWhere] = useState<'row' | 'editor'>('row');
  const [editingDurVal, setEditingDurVal] = useState('');
  /** Phase whose name is being typed straight into its row. */
  const [editingLabelId, setEditingLabelId] = useState<string | null>(null);
  const [labelDraft,    setLabelDraft]    = useState('');
  const labelCancelRef = useRef(false);
  /** Phase whose end time is being typed into its row. */
  const [editingEndId,  setEditingEndId]  = useState<string | null>(null);
  const [dragOverIdx,   setDragOverIdx]   = useState<number | null>(null);
  const [expandedEditId, setExpandedEditId] = useState<string | null>(null);
  /** Name typed into the save box; null while the box is closed. */
  const [saveDraft,     setSaveDraft]     = useState<string | null>(null);
  /** Text in the import box; null while the box is closed. */
  const [importText,    setImportText]    = useState<string | null>(null);
  const importFileRef = useRef<HTMLInputElement | null>(null);

  // ── Refs ────────────────────────────────────────────────────────────────────
  const storeRef     = useRef<Awaited<ReturnType<typeof load>> | null>(null);
  const mountedRef   = useRef(true);
  const phasesRef    = useRef<Phase[]>(phases);
  const loopRef      = useRef(loop);
  const savedNameRef = useRef(savedName);
  const activeIdxRef = useRef<number | null>(null);
  const dragIdxRef   = useRef<number | null>(null);
  const planModeRef     = useRef(planMode);
  const planTimeRef     = useRef(planTimeMs);
  const sortOnRef       = useRef(sortOn);
  const reminderLeadRef = useRef(reminderLead);
  const showTimesRef    = useRef(showTimes);
  const runOrderRef     = useRef(runOrder);
  /** Reminder / "running behind" notifications already sent, so each goes out once. */
  const firedRef        = useRef<Set<string>>(new Set());

  phasesRef.current    = phases;
  loopRef.current      = loop;
  savedNameRef.current = savedName;
  activeIdxRef.current = activeIdx;
  planModeRef.current     = planMode;
  planTimeRef.current     = planTimeMs;
  sortOnRef.current       = sortOn;
  reminderLeadRef.current = reminderLead;
  showTimesRef.current    = showTimes;
  runOrderRef.current     = runOrder;

  // ── Play order ──────────────────────────────────────────────────────────────
  // `phases` is always the order the user arranged. With sorting on, the order
  // shown and played is by deadline instead; once a run starts that order is
  // frozen, because the engine holds the steps it started with.
  // While a phase's editor is open the sorted order is held too, so typing a
  // deadline doesn't yank the row (and the input) out from under the cursor.
  // It re-sorts when the editor closes.
  const sortHoldRef = useRef<string[] | null>(null);
  const orderedPhases = useMemo(() => {
    const hold = isOurs && runOrder ? runOrder
      : sortOn && expandedEditId ? sortHoldRef.current
      : null;
    if (hold) {
      const rank = new Map(hold.map((id, i) => [id, i]));
      return [...phases].sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity));
    }
    return sortOn ? sortByDeadline(phases) : phases;
  }, [phases, sortOn, runOrder, isOurs, expandedEditId]);
  if (!expandedEditId) sortHoldRef.current = orderedPhases.map(p => p.id);
  const orderedRef = useRef(orderedPhases);
  orderedRef.current = orderedPhases;

  // The frozen order lives as long as the run does. Cleared on the run ending,
  // not merely on "no run" — on launch the engine rehydrates a moment after mount.
  const wasOursRef = useRef(isOurs);
  useEffect(() => {
    if (wasOursRef.current && !isOurs) setRunOrder(null);
    wasOursRef.current = isOurs;
  }, [isOurs]);

  // Clock tick for the plan: every second mid-run, every few seconds otherwise.
  useEffect(() => {
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), running ? 1000 : 5000);
    return () => clearInterval(id);
  }, [running]);

  // Fill phases take their share of the time left. Mid-run the lengths are the
  // ones frozen in when the run started, because that's what the engine plays.
  const { phases: resolvedPhases, notes: fillNotes } = useMemo(
    () => (isOurs ? { phases: orderedPhases, notes: new Map<string, FillNote>() } : resolveFill(orderedPhases, planMode, planTimeMs, now)),
    [orderedPhases, planMode, planTimeMs, now, isOurs],
  );
  const resolvedRef = useRef(resolvedPhases);
  resolvedRef.current = resolvedPhases;
  const hasFill = resolvedPhases.some(p => p.fill);

  const liveRun = isOurs && activeIdx !== null ? { activeIdx, remainingSeconds: secondsLeft } : null;
  const plan = useMemo(
    () => computePlan(resolvedPhases, planMode, planTimeMs, liveRun, now),
    // liveRun is rebuilt every render; its parts are the real dependencies.
    [resolvedPhases, planMode, planTimeMs, isOurs, activeIdx, secondsLeft, now],
  );
  const planRef = useRef(plan);
  planRef.current = plan;

  // Flash the "complete" state, but only when our run actually reached the end —
  // being stopped or reset is not a completion. `sequence:complete` carries the
  // slot id, so this listens for its own id rather than reading a global flag
  // (multiple sequences can finish around the same time now).
  useEffect(() => {
    if (isOurs) setIsComplete(false);
  }, [isOurs]);

  useEffect(() => {
    let flashTimeout: ReturnType<typeof setTimeout> | null = null;
    const unlistenPromise = listen<string>('sequence:complete', (e) => {
      if (e.payload !== SEQUENCER_ID) return;
      setIsComplete(true);
      flashTimeout = setTimeout(() => { if (mountedRef.current) setIsComplete(false); }, 4000);
    });
    return () => {
      if (flashTimeout) clearTimeout(flashTimeout);
      void unlistenPromise.then((fn) => fn());
    };
  }, []);

  // ── Load from store ONCE on mount ────────────────────────────────────────────
  useEffect(() => {
    mountedRef.current = true;
    (async () => {
      try {
        const s = await load('sequencer-state.json', { autoSave: false, defaults: {} });
        storeRef.current = s;
        const saved = await s.get<PersistedState>('state');
        if (saved?.phases?.length) {
          setPhases(saved.phases);
        }
        if (typeof saved?.loop === 'boolean') setLoop(saved.loop);
        if (saved?.name) setSavedName(saved.name);
        if (saved?.planMode) setPlanMode(saved.planMode);
        if (typeof saved?.planTimeMs === 'number') setPlanTimeMs(saved.planTimeMs);
        if (typeof saved?.sortByDeadline === 'boolean') setSortOn(saved.sortByDeadline);
        if (typeof saved?.reminderLead === 'number') setReminderLead(saved.reminderLead);
        if (typeof saved?.showTimes === 'boolean') setShowTimes(saved.showTimes);
        if (saved?.runOrder) setRunOrder(saved.runOrder);

        // Times left over from an earlier session that have since gone by —
        // e.g. yesterday's "due 11:59 pm". Ask instead of silently showing them as late.
        const stale = pastTimeKeys(saved?.phases ?? [], saved?.planMode ?? 'now', saved?.planTimeMs ?? null, Date.now());
        const midRun = useTimerStore.getState().timers[SEQUENCER_ID] !== undefined;
        if (stale.length && !midRun) setTimeChecks(stale.map(key => ({ key, reason: 'stale' })));
      } catch (e) {
        console.warn('SequencerPanel: store load failed', e);
      }
      // Undo history starts from what was loaded, not from the built-in defaults.
      if (mountedRef.current) setHistoryReady(true);
    })();
    return () => {
      mountedRef.current = false;
    };
  }, []); // intentionally empty — load once only

  // ── Persist to store (call after any phases mutation) ────────────────────────
  // Loop and name are read from their refs, so handlers that change those must
  // update the ref before calling this.
  const saveToStore = useCallback(async (updatedPhases: Phase[]) => {
    if (!storeRef.current) return;
    try {
      const state: PersistedState = {
        phases: updatedPhases,
        loop:   loopRef.current,
        name:   savedNameRef.current,
        planMode:       planModeRef.current,
        planTimeMs:     planTimeRef.current,
        sortByDeadline: sortOnRef.current,
        reminderLead:   reminderLeadRef.current,
        showTimes:      showTimesRef.current,
        runOrder:       runOrderRef.current,
      };
      await storeRef.current.set('state', state);
      await storeRef.current.save();
    } catch (e) {
      console.warn('SequencerPanel: save failed', e);
    }
  }, []);

  // Plan settings aren't phase edits, so they persist on change rather than
  // through the phase handlers. (No-op until the store has loaded.)
  useEffect(() => {
    void saveToStore(phasesRef.current);
  }, [planMode, planTimeMs, sortOn, reminderLead, showTimes, runOrder, saveToStore]);

  // ── Undo / redo ───────────────────────────────────────────────────────────────
  // Rather than threading history through every handler, watch the editable
  // state: once it has settled after a change, the state before the change
  // becomes an undo step. A burst of edits (typing a name) settles into one.
  const [historyReady, setHistoryReady] = useState(false);
  const [historyCounts, setHistoryCounts] = useState({ undo: 0, redo: 0 });
  const historyRef = useRef<{ past: Snapshot[]; future: Snapshot[]; committed: Snapshot | null; timer: ReturnType<typeof setTimeout> | null }>(
    { past: [], future: [], committed: null, timer: null },
  );
  const snapshot = useMemo<Snapshot>(
    () => ({ phases, loop, planMode, planTimeMs, sortOn, savedName }),
    [phases, loop, planMode, planTimeMs, sortOn, savedName],
  );
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;

  const updateHistoryCounts = useCallback(() => {
    const h = historyRef.current;
    setHistoryCounts({ undo: h.past.length, redo: h.future.length });
  }, []);

  /** Record a pending change now instead of waiting for it to settle. */
  const flushHistory = useCallback(() => {
    const h = historyRef.current;
    if (h.timer) { clearTimeout(h.timer); h.timer = null; }
    const current = snapshotRef.current;
    if (h.committed && !sameSnapshot(h.committed, current)) {
      h.past.push(h.committed);
      if (h.past.length > HISTORY_LIMIT) h.past.shift();
      h.future = [];
    }
    h.committed = current;
    updateHistoryCounts();
  }, [updateHistoryCounts]);

  /** A change the app made itself (not an edit) — fold it in without an undo step. */
  const adoptWithoutHistory = useCallback((patch: Partial<Snapshot>) => {
    flushHistory();
    const h = historyRef.current;
    if (h.committed) h.committed = { ...h.committed, ...patch };
  }, [flushHistory]);

  useEffect(() => {
    if (!historyReady) return;
    const h = historyRef.current;
    if (h.committed === null) { h.committed = snapshot; return; }
    if (sameSnapshotRefs(h.committed, snapshot)) return;
    if (h.timer) clearTimeout(h.timer);
    h.timer = setTimeout(flushHistory, HISTORY_SETTLE_MS);
  }, [snapshot, historyReady, flushHistory]);

  useEffect(() => () => {
    if (historyRef.current.timer) clearTimeout(historyRef.current.timer);
  }, []);

  /** Put the editor back to a recorded state. False if the user backed out. */
  const applySnapshot = useCallback((target: Snapshot): boolean => {
    // The engine plays a fixed list of steps; adding, removing or reordering
    // phases under it can't be squared with the run in progress.
    if (activeIdxRef.current !== null) {
      const ids = (list: Phase[]) => list.map(p => p.id).join(',');
      if (ids(target.phases) !== ids(phasesRef.current)) {
        if (!window.confirm('This changes which phases there are, so it will stop the running sequence. Continue?')) return false;
        void useTimerStore.getState().stop(SEQUENCER_ID);
      } else if (target.loop !== loopRef.current) {
        void useTimerStore.getState().setSequenceLoop(SEQUENCER_ID, target.loop);
      }
    }
    phasesRef.current    = target.phases;
    loopRef.current      = target.loop;
    savedNameRef.current = target.savedName;
    planModeRef.current  = target.planMode;
    planTimeRef.current  = target.planTimeMs;
    sortOnRef.current    = target.sortOn;
    setPhases(target.phases);
    setLoop(target.loop);
    setSavedName(target.savedName);
    setPlanMode(target.planMode);
    setPlanTimeMs(target.planTimeMs);
    setSortOn(target.sortOn);
    setEditingLabelId(null);
    setEditingDurId(null);
    setEditingEndId(null);
    void saveToStore(target.phases);
    return true;
  }, [saveToStore]);

  const handleUndo = useCallback(() => {
    flushHistory();
    const h = historyRef.current;
    const target = h.past[h.past.length - 1];
    if (!target || !h.committed) return;
    if (!applySnapshot(target)) return;
    h.past.pop();
    h.future.push(h.committed);
    h.committed = target;
    updateHistoryCounts();
  }, [flushHistory, applySnapshot, updateHistoryCounts]);

  const handleRedo = useCallback(() => {
    flushHistory();
    const h = historyRef.current;
    const target = h.future[h.future.length - 1];
    if (!target || !h.committed) return;
    if (!applySnapshot(target)) return;
    h.future.pop();
    h.past.push(h.committed);
    h.committed = target;
    updateHistoryCounts();
  }, [flushHistory, applySnapshot, updateHistoryCounts]);

  // Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z — but inside a text box they stay the box's own undo.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)) return;
      const key = e.key.toLowerCase();
      if (key === 'z' && !e.shiftKey) { e.preventDefault(); handleUndo(); }
      else if (key === 'y' || (key === 'z' && e.shiftKey)) { e.preventDefault(); handleRedo(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [handleUndo, handleRedo]);

  // ── Control handlers — all delegate to the shared engine ─────────────────────
  const handleStart = useCallback(async () => {
    const store = useTimerStore.getState();

    // Resume rather than restart if this sequence is merely paused.
    if (store.timers[SEQUENCER_ID]?.phase === 'Paused') {
      await store.resume(SEQUENCER_ID);
      return;
    }

    // Freeze the deadline order for this run — editing a deadline mid-run must
    // not reshuffle phases the engine is already playing in a fixed order.
    const sorted = sortOnRef.current ? sortByDeadline(phasesRef.current) : phasesRef.current;
    // Fill phases get their share of the time left as of now, and keep it for the run.
    const order = resolveFill(sorted, planModeRef.current, planTimeRef.current, Date.now()).phases;
    const steps = toResolvedSteps(order);
    if (steps.length === 0) return;
    setRunOrder(sortOnRef.current ? order.map(p => p.id) : null);
    if (order.some(p => p.fill)) {
      const lengths = new Map(order.map(p => [p.id, p.durationSeconds]));
      const frozen = phasesRef.current.map(p => (p.fill ? { ...p, durationSeconds: lengths.get(p.id) ?? p.durationSeconds } : p));
      phasesRef.current = frozen;
      setPhases(frozen);
      void saveToStore(frozen);
      adoptWithoutHistory({ phases: frozen });
    }
    for (const key of [...firedRef.current]) if (key.startsWith('behind:')) firedRef.current.delete(key);

    setIsComplete(false);
    try {
      await store.startResolvedSequence({
        id: SEQUENCER_ID,
        name: 'Sequencer',
        steps,
        loopEnabled: loopRef.current,
      });
    } catch (e) {
      console.warn('Sequencer start failed:', e);
      store.showToast('Could not start the sequence');
    }
  }, [saveToStore, adoptWithoutHistory]);

  const handlePause = useCallback(() => { void useTimerStore.getState().pause(SEQUENCER_ID); }, []);

  const handleSkip = useCallback(() => { void useTimerStore.getState().skip(SEQUENCER_ID); }, []);

  const handleReset = useCallback(() => {
    setIsComplete(false);
    if (isOurs) void useTimerStore.getState().stop(SEQUENCER_ID);
  }, [isOurs]);

  // ── Phase list mutations (all save immediately) ───────────────────────────────
  const handleLabelChange = useCallback((id: string, value: string) => {
    setPhases(prev => {
      const next = prev.map(p => p.id === id ? { ...p, label: value } : p);
      saveToStore(next);
      return next;
    });
  }, [saveToStore]);

  const handleTypeClick = useCallback((id: string) => {
    setPhases(prev => {
      const next = prev.map(p => {
        if (p.id !== id) return p;
        const nextType = TYPE_CYCLE[(TYPE_CYCLE.indexOf(p.type) + 1) % TYPE_CYCLE.length];
        return { ...p, type: nextType };
      });
      saveToStore(next);
      return next;
    });
  }, [saveToStore]);

  const handleTypeSet = useCallback((id: string, type: Phase['type']) => {
    setPhases(prev => {
      const next = prev.map(p => p.id === id ? { ...p, type } : p);
      saveToStore(next);
      return next;
    });
  }, [saveToStore]);

  const handleToggleExpand = useCallback((id: string) => {
    setExpandedEditId(prev => prev === id ? null : id);
  }, []);

  const startLabelEdit = useCallback((id: string, current: string) => {
    labelCancelRef.current = false;
    setEditingLabelId(id);
    setLabelDraft(current);
  }, []);

  /** The row's name box lost focus: keep what was typed, unless Escape backed out. */
  const finishLabelEdit = useCallback((id: string) => {
    if (!labelCancelRef.current) handleLabelChange(id, labelDraft.trim());
    labelCancelRef.current = false;
    setEditingLabelId(null);
  }, [labelDraft, handleLabelChange]);

  /** Give a phase a fixed length (which also ends "fill"). */
  const setDuration = useCallback((id: string, seconds: number) => {
    const secs = Math.min(7200, Math.max(30, Math.round(seconds)));
    // If this is the phase in flight, push the change through to the engine so
    // the live countdown and the editor stay in agreement.
    const idx = orderedRef.current.findIndex(p => p.id === id);
    const current = resolvedRef.current.find(p => p.id === id)?.durationSeconds;
    if (idx !== -1 && idx === activeIdxRef.current && current !== undefined && secs !== current) {
      void useTimerStore.getState().extendTimer(SEQUENCER_ID, secs - current);
    }
    setPhases(prev => {
      const next = prev.map(p => (p.id === id ? { ...withoutFill(p), durationSeconds: secs } : p));
      saveToStore(next);
      return next;
    });
  }, [saveToStore]);

  const handleAdjust = useCallback((id: string, delta: number) => {
    const current = resolvedRef.current.find(p => p.id === id)?.durationSeconds;
    if (current !== undefined) setDuration(id, current + delta);
  }, [setDuration]);

  /** Switch a phase between a fixed length and "fill the time left". */
  const handleToggleFill = useCallback((id: string) => {
    const p = phasesRef.current.find(x => x.id === id);
    if (!p) return;
    if (p.fill) {
      setDuration(id, resolvedRef.current.find(x => x.id === id)?.durationSeconds ?? p.durationSeconds);
      return;
    }
    setPhases(prev => {
      const next = prev.map(x => (x.id === id ? { ...x, fill: true } : x));
      saveToStore(next);
      return next;
    });
  }, [setDuration, saveToStore]);

  /**
   * "This phase should end at HH:MM" → the length that makes it so. The time is
   * read as the first such moment after the phase starts. With "finish by" the
   * last phases are pinned to the finish time, so changing their length can't
   * move their end — say so rather than appear to ignore the edit.
   */
  const handleEndCommit = useCallback((id: string, hhmm: string) => {
    const [h, m] = hhmm.split(':').map(Number);
    if (Number.isNaN(h) || Number.isNaN(m)) return;
    const idx = resolvedRef.current.findIndex(p => p.id === id);
    const timing = planRef.current.timings[idx];
    if (idx === -1 || !timing || timing.done) return;

    let target = clockOnDay(h * 60 + m, timing.startMs);
    if (target <= timing.startMs) target = clockOnDay(h * 60 + m, timing.startMs, 1);
    const current = resolvedRef.current[idx].durationSeconds;
    const wanted = Math.round((current * 1000 + (target - timing.endMs)) / 60_000) * 60;
    if (wanted < 30 || wanted > 7200) {
      useTimerStore.getState().showToast(wanted < 30 ? 'That’s before this phase starts' : 'A phase can be at most 2h long');
      return;
    }

    if (idx !== activeIdxRef.current) {
      // Try it first: does the end actually land there?
      const trial = orderedRef.current.map(p => (p.id === id ? { ...withoutFill(p), durationSeconds: wanted } : p));
      const resolved = isOurs ? trial : resolveFill(trial, planModeRef.current, planTimeRef.current, Date.now()).phases;
      const live = activeIdxRef.current !== null ? { activeIdx: activeIdxRef.current, remainingSeconds: secondsLeft } : null;
      const after = computePlan(resolved, planModeRef.current, planTimeRef.current, live, Date.now()).timings[idx];
      if (!after || Math.abs(after.endMs - target) > 90_000) {
        useTimerStore.getState().showToast('With 🏁 Finish by, this phase’s end is pinned to the finish time — change the Finish-by time, or a later phase, instead');
        return;
      }
    }
    setDuration(id, wanted);
  }, [setDuration, isOurs, secondsLeft]);

  const handleRemove = useCallback((id: string) => {
    const idx = orderedRef.current.findIndex(p => p.id === id);
    if (idx === -1) return;

    // The engine holds an immutable copy of the steps it started with, so
    // deleting the phase that is currently running has to end the run — there is
    // no coherent way to keep counting down a phase the user just removed.
    if (idx === activeIdxRef.current) {
      void useTimerStore.getState().stop(SEQUENCER_ID);
    }

    setPhases(prev => {
      const next = prev.filter(p => p.id !== id);
      saveToStore(next);
      return next;
    });
  }, [saveToStore]);

  const handleAddPhase = useCallback(() => {
    const id = genId();
    startLabelEdit(id, '');
    setPhases(prev => {
      const next = [...prev, { id, label: '', durationSeconds: 300, type: 'work' as const }];
      saveToStore(next);
      return next;
    });
  }, [saveToStore, startLabelEdit]);

  // Insert a new blank phase at the given index.
  // If the sequence is running and the user inserts before/at the active step,
  // the engine's immutable step list is now out of sync — we have to stop it.
  const handleInsertAt = useCallback((insertIdx: number) => {
    const activeI = activeIdxRef.current;
    if (activeI !== null && insertIdx <= activeI) {
      if (!window.confirm('Inserting before the current phase will stop the running sequence. Continue?')) return;
      void useTimerStore.getState().stop(SEQUENCER_ID);
    }
    const id = genId();
    startLabelEdit(id, '');
    setPhases(prev => {
      const next = [...prev];
      next.splice(insertIdx, 0, { id, label: '', durationSeconds: 300, type: 'work' as const });
      saveToStore(next);
      return next;
    });
  }, [saveToStore, startLabelEdit]);

  const handleTemplate = useCallback((key: string) => {
    const template = TEMPLATES[key];
    if (!template) return;
    const newPhases = makePhases(template);
    // Loading a template replaces the phase list wholesale, so any run based on
    // the old list has to end with it.
    if (activeIdxRef.current !== null) void useTimerStore.getState().stop(SEQUENCER_ID);
    // A template is a fresh start, not an edit of whatever was saved last.
    savedNameRef.current = '';
    setSavedName('');
    setIsComplete(false);
    setPhases(newPhases);
    saveToStore(newPhases);
  }, [saveToStore]);

  // ── Loop + saved sequences ────────────────────────────────────────────────────
  const handleToggleLoop = useCallback(() => {
    const next = !loopRef.current;
    loopRef.current = next;
    setLoop(next);
    saveToStore(phasesRef.current);
    // Takes effect on the run in progress too, not just the next one.
    if (activeIdxRef.current !== null) {
      void useTimerStore.getState().setSequenceLoop(SEQUENCER_ID, next);
    }
  }, [saveToStore]);

  const handleSaveCommit = useCallback(() => {
    const name = (saveDraft ?? '').trim();
    if (!name) return;
    const store = useTimerStore.getState();
    if (phasesRef.current.length === 0) { store.showToast('Add at least one phase first'); return; }

    // Fill phases are saved with the length they'd get right now, for players that can't fill.
    const lengths = new Map(resolvedRef.current.map(p => [p.id, p.durationSeconds]));
    const plain = phasesRef.current.map(p => toPlain({ ...p, durationSeconds: lengths.get(p.id) ?? p.durationSeconds }));
    const { list, updated } = upsertByName(store.sequences, name, plain, loopRef.current, {
      plan: toPlainPlan(planModeRef.current, planTimeRef.current),
      sortByDeadline: sortOnRef.current,
    });
    store.setSequences(list);

    savedNameRef.current = name;
    setSavedName(name);
    adoptWithoutHistory({ savedName: name });
    saveToStore(phasesRef.current);
    setSaveDraft(null);
    store.showToast(updated ? `Updated "${name}" ✓` : `Saved "${name}" ✓`);
  }, [saveDraft, saveToStore, adoptWithoutHistory]);

  // ── Import / export ───────────────────────────────────────────────────────────
  const importResult = useMemo(
    () => (importText === null ? null : parseSequenceImport(importText)),
    [importText],
  );

  const handleImportFile = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ''; // let the same file be picked again after editing it
    if (!file) return;
    try {
      setImportText(await file.text());
    } catch (err) {
      console.warn('Sequencer import: could not read file', err);
      useTimerStore.getState().showToast(`Could not read ${file.name}`);
    }
  }, []);

  /** Queue "did you mean…?" prompts for any of these times that are already gone. */
  const flagPastTimes = useCallback((keys: string[], reason: TimeCheck['reason']) => {
    if (keys.length === 0) return;
    setTimeChecks(prev => [...prev.filter(c => !keys.includes(c.key)), ...keys.map(key => ({ key, reason }))]);
    useTimerStore.getState().showToast(keys.length === 1
      ? '⏰ A time you set has already passed — check the Sequencer'
      : `⏰ ${keys.length} times you set have already passed — check the Sequencer`);
  }, []);

  /** Apply a plan (from an import or a saved sequence) to the editor. */
  const applyPlan = useCallback((p: ImportedPlan | undefined, n: number): number | null => {
    const mode = p?.mode ?? 'now';
    const timeMs = mode !== 'now' && p?.at !== undefined ? clockOnDay(p.at, n) : null;
    setPlanMode(timeMs === null ? 'now' : mode);
    setPlanTimeMs(timeMs);
    return timeMs;
  }, []);

  /** Load the single imported sequence into the editor, replacing or appending. */
  const handleImportApply = useCallback((mode: 'replace' | 'append') => {
    const seq = importResult?.sequences[0];
    if (!seq) return;
    const store = useTimerStore.getState();
    const n = Date.now();
    const incoming: Phase[] = seq.phases.map(p => fromPlain(p, n));

    if (mode === 'replace') {
      // Like a template: replacing the list ends any run built on the old one.
      if (activeIdxRef.current !== null) {
        if (!window.confirm('Replacing the phases will stop the running sequence. Continue?')) return;
        void store.stop(SEQUENCER_ID);
      }
      loopRef.current      = seq.loop;
      savedNameRef.current = seq.name;
      setLoop(seq.loop);
      setSavedName(seq.name);
      setIsComplete(false);
      setPhases(incoming);
      saveToStore(incoming);
      // A plan / sort line in the text applies; leaving it out keeps the current settings.
      const planTime = seq.plan ? applyPlan(seq.plan, n) : null;
      if (seq.sortByDeadline !== undefined) setSortOn(seq.sortByDeadline);
      flagPastTimes(pastTimeKeys(incoming, seq.plan?.mode ?? 'now', planTime, n), 'entered');
    } else {
      // Appending after the last phase leaves the running step indices intact.
      setPhases(prev => {
        const next = [...prev, ...incoming];
        saveToStore(next);
        return next;
      });
      flagPastTimes(pastTimeKeys(incoming, 'now', null, n), 'entered');
    }
    setImportText(null);
    store.showToast(`Imported ${incoming.length} phase${incoming.length === 1 ? '' : 's'} ✓`);
  }, [importResult, saveToStore, applyPlan, flagPastTimes]);

  /** Several `# Name` sections at once — save each straight to Saved sequences. */
  const handleImportSaveAll = useCallback(() => {
    const seqs = importResult?.sequences ?? [];
    if (seqs.length === 0) return;
    const store = useTimerStore.getState();
    let list = store.sequences;
    let updatedCount = 0;
    seqs.forEach((seq, i) => {
      const r = upsertByName(list, seq.name || `Imported ${i + 1}`, seq.phases, seq.loop, {
        plan: seq.plan,
        sortByDeadline: seq.sortByDeadline,
      });
      list = r.list;
      if (r.updated) updatedCount++;
    });
    store.setSequences(list);
    setImportText(null);
    store.showToast(`Saved ${seqs.length} sequences${updatedCount ? ` (${updatedCount} updated)` : ''} ✓`);
  }, [importResult]);

  const handleCopyText = useCallback(async () => {
    const store = useTimerStore.getState();
    try {
      await navigator.clipboard.writeText(sequenceToText({
        name:   savedNameRef.current,
        phases: phasesRef.current.map(toPlain),
        loop:   loopRef.current,
        plan:   toPlainPlan(planModeRef.current, planTimeRef.current),
        sortByDeadline: sortOnRef.current,
      }));
      store.showToast('Copied phases as text ✓');
    } catch (e) {
      console.warn('Sequencer copy failed', e);
      store.showToast('Could not copy to clipboard');
    }
  }, []);

  const handleLoadSaved = useCallback((seq: Sequence) => {
    const store = useTimerStore.getState();
    const n = Date.now();
    const loaded = fromSavedSequence(seq, store.settings, n);
    if (loaded.length === 0) { store.showToast('That sequence has no valid steps'); return; }
    // Same as a template: replacing the phase list ends any run built on the old one.
    if (activeIdxRef.current !== null) void store.stop(SEQUENCER_ID);
    loopRef.current      = seq.loop;
    savedNameRef.current = seq.name;
    setLoop(seq.loop);
    setSavedName(seq.name);
    setIsComplete(false);
    setPhases(loaded);
    saveToStore(loaded);

    const at = seq.plan?.time ? parseClockTime(seq.plan.time) : null;
    const planTime = applyPlan(seq.plan && at !== null ? { mode: seq.plan.mode, at } : undefined, n);
    setSortOn(seq.sortByDeadline ?? false);
    flagPastTimes(pastTimeKeys(loaded, seq.plan?.mode ?? 'now', planTime, n), 'entered');
  }, [saveToStore, applyPlan, flagPastTimes]);

  // ── Deadlines, plan, time checks ──────────────────────────────────────────────
  const handleDeadlineChange = useCallback((id: string, ms: number | null) => {
    setPhases(prev => {
      const next = prev.map(p => {
        if (p.id !== id) return p;
        const { deadlineMs: _old, ...rest } = p;
        return ms === null ? rest : { ...rest, deadlineMs: ms };
      });
      saveToStore(next);
      return next;
    });
    if (ms === null) setTimeChecks(prev => prev.filter(c => c.key !== id));
  }, [saveToStore]);

  /** After the user finishes picking a time: if it's already gone, ask about it. */
  const handleTimeCommitted = useCallback((key: string, ms: number) => {
    if (isPast(ms, Date.now())) flagPastTimes([key], 'entered');
    else setTimeChecks(prev => prev.filter(c => c.key !== key));
  }, [flagPastTimes]);

  const handlePlanMode = useCallback((mode: PlanMode) => {
    setPlanMode(mode);
    if (mode === 'now') {
      setTimeChecks(prev => prev.filter(c => c.key !== 'plan'));
      return;
    }
    // Keep a time that's still ahead; otherwise offer a sensible starting point.
    const n = Date.now();
    const t = planTimeRef.current;
    if (t === null || isPast(t, n)) {
      const total = phasesRef.current.reduce((a, p) => a + p.durationSeconds, 0);
      setPlanTimeMs(defaultPlanTime(mode, total, n));
    }
  }, []);

  /** Resolve a "did you mean…?" prompt: a new time, or null to clear it. */
  const resolveTimeCheck = useCallback((key: string, ms: number | null | 'keep') => {
    setTimeChecks(prev => prev.filter(c => c.key !== key));
    if (ms === 'keep') return;
    if (key === 'plan') {
      if (ms === null) setPlanMode('now');
      else setPlanTimeMs(ms);
    } else {
      handleDeadlineChange(key, ms);
    }
  }, [handleDeadlineChange]);

  const handleToggleSort = useCallback(() => {
    const next = !sortOnRef.current;
    setSortOn(next);
    if (next && !phasesRef.current.some(p => p.deadlineMs !== undefined)) {
      useTimerStore.getState().showToast('Sorting by deadline — give tasks a "Due by" time (✎) to reorder them');
    }
  }, []);

  /** Break one long work phase into rounds with breaks between them. */
  const handleSplit = useCallback((id: string, workMin: number, breakMin: number) => {
    setPhases(prev => {
      const idx = prev.findIndex(p => p.id === id);
      if (idx === -1) return prev;
      const src = prev[idx];
      const rounds = splitIntoRounds(src.label.trim() || 'Focus', src.durationSeconds, workMin, breakMin).map(r => ({
        ...r,
        id: genId(),
        ...(src.deadlineMs !== undefined && r.type === 'work' ? { deadlineMs: src.deadlineMs } : {}),
      }));
      const next = [...prev.slice(0, idx), ...rounds, ...prev.slice(idx + 1)];
      saveToStore(next);
      return next;
    });
    setExpandedEditId(null);
  }, [saveToStore]);

  // ── Reminders ─────────────────────────────────────────────────────────────────
  // Before a run: a heads-up ahead of the start-by time, then one at it.
  // During a run: one alert when the projection first slips past a deadline.
  // Checked on each clock tick, so a tick that arrives late still fires.
  useEffect(() => {
    if (reminderLead < 0 || orderedPhases.length === 0) return;
    const title = savedName ? `Sequencer · ${savedName}` : 'Sequencer';
    const fire = (key: string, body: string) => {
      if (firedRef.current.has(key)) return;
      firedRef.current.add(key);
      void notify(title, body);
      useTimerStore.getState().showToast(body);
    };
    const constraint = (): string => {
      if (plan.tightest === 'finish' && planTimeMs !== null) return `to finish by ${formatClock(planTimeMs)}`;
      if (typeof plan.tightest === 'number') {
        const p = orderedPhases[plan.tightest];
        if (p?.deadlineMs !== undefined) return `to make the ${formatClock(p.deadlineMs)} deadline for ${p.label || 'that phase'}`;
      }
      return '';
    };

    if (!started) {
      // Fill phases stretch to meet the deadlines, so "start by" is always "now" — nothing to remind about.
      if (hasFill && planMode !== 'start') return;
      const target = planMode === 'start' && planTimeMs !== null ? planTimeMs : plan.latestStartMs;
      if (target === null) return;
      const why = planMode === 'start' ? `(planned for ${formatClock(target)})` : constraint();
      const minute = Math.round(target / 60_000);
      if (reminderLead > 0 && now >= target - reminderLead * 60_000 && now < target) {
        fire(`pre:${minute}:${reminderLead}`, `Start in ${formatSpan(target - now)} — by ${formatClock(target)} ${why}`.trim());
      }
      // Only fire "now" within a few minutes of the moment, not for plans loaded long after.
      if (now >= target && now < target + 5 * 60_000) {
        fire(`at:${minute}`, why ? `Time to start — ${why}` : 'Time to start');
      }
    } else if (plan.slackMs !== null && plan.slackMs < 0 && plan.tightest !== null) {
      if (plan.tightest === 'finish' && planTimeMs !== null) {
        fire(`behind:finish:${planTimeMs}`,
          `Running behind — now finishing ${formatClock(plan.endMs)}, ${formatSpan(plan.slackMs)} past ${formatClock(planTimeMs)}`);
      } else if (typeof plan.tightest === 'number') {
        const p = orderedPhases[plan.tightest];
        const t = plan.timings[plan.tightest];
        if (p?.deadlineMs !== undefined && t) {
          fire(`behind:${p.id}:${p.deadlineMs}`,
            `Running behind — ${p.label || 'a phase'} now ends ${formatClock(t.endMs)}, ${formatSpan(plan.slackMs)} after its ${formatClock(p.deadlineMs)} deadline`);
        }
      }
    }
  }, [now, plan, planMode, planTimeMs, reminderLead, started, orderedPhases, savedName, hasFill]);

  const handleDeleteSaved = useCallback((seq: Sequence) => {
    if (!window.confirm(`Delete saved sequence "${seq.name}"?`)) return;
    const store = useTimerStore.getState();
    store.setSequences(store.sequences.filter(s => s.id !== seq.id));
  }, []);

  // ── Drag and drop ─────────────────────────────────────────────────────────────
  const handleDragStart = useCallback((idx: number) => {
    dragIdxRef.current = idx;
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent, idx: number) => {
    e.preventDefault();
    setDragOverIdx(idx);
  }, []);

  const handleDrop = useCallback((dropIdx: number) => {
    const dragIdx = dragIdxRef.current;
    setDragOverIdx(null);
    dragIdxRef.current = null;
    if (dragIdx === null || dragIdx === dropIdx) return;

    // Reordering invalidates the step indices the engine is running against.
    if (activeIdxRef.current !== null) void useTimerStore.getState().stop(SEQUENCER_ID);

    setPhases(prev => {
      const next = [...prev];
      const [dragged] = next.splice(dragIdx, 1);
      next.splice(dropIdx, 0, dragged);
      saveToStore(next);
      return next;
    });
  }, [saveToStore]);

  // ── Inline duration editing ───────────────────────────────────────────────────
  const handleDurClick = useCallback((id: string, current: number, fill: boolean, where: 'row' | 'editor') => {
    setEditingDurId(id);
    setEditingDurWhere(where);
    setEditingDurVal(fill ? 'fill' : fmtDuration(current));
  }, []);

  const handleDurCommit = useCallback((id: string) => {
    const parsed = parseDurationInput(editingDurVal);
    const isFill = phasesRef.current.find(p => p.id === id)?.fill ?? false;
    if (parsed === 'fill') {
      if (!isFill) handleToggleFill(id);
    } else if (parsed !== null) {
      setDuration(id, parsed);
    }
    setEditingDurId(null);
    setEditingDurVal('');
  }, [editingDurVal, setDuration, handleToggleFill]);

  // ── Derived values for render ─────────────────────────────────────────────────
  const activePhase   = activeIdx !== null ? orderedPhases[activeIdx] ?? null : null;
  const totalDuration = resolvedPhases.reduce((acc, p) => acc + p.durationSeconds, 0) || 1;

  /** Pending "did you mean…?" prompts whose time is still in the past. */
  const visibleChecks = timeChecks.flatMap(c => {
    if (c.key === 'plan') {
      if (planMode === 'now' || planTimeMs === null || !isPast(planTimeMs, now)) return [];
      return [{ ...c, ms: planTimeMs, what: planMode === 'start' ? 'Start time' : 'Finish-by time' }];
    }
    const p = phases.find(x => x.id === c.key);
    if (!p || p.deadlineMs === undefined || !isPast(p.deadlineMs, now)) return [];
    return [{ ...c, ms: p.deadlineMs, what: `${p.label || 'Unnamed phase'} — due` }];
  });
  const sortedButFrozen = runOrder !== null && sortOn;
  const reorderable = !started && !sortOn;

  // One-line summary of the plan, Maps-style.
  const planSummary = (() => {
    if (orderedPhases.length === 0) return null;
    const loopNote = loop ? ' · first pass' : '';
    const slack = plan.slackMs;
    const slackText = slack === null ? ''
      : slack >= 0 ? ` · ${formatSpan(slack)} to spare` : ` · ${formatSpan(slack)} behind`;
    const tone: 'ok' | 'late' | 'plain' = slack === null ? 'plain' : slack >= 0 ? 'ok' : 'late';

    if (plan.running) {
      return { text: `Ends ${formatClock(plan.endMs)}${slackText}${loopNote}`, tone };
    }
    if (hasFill && planMode !== 'start' && (planMode === 'finish' || [...fillNotes.values()].some(n => n !== 'open'))) {
      // The fill phases soak up the slack, so there's no "start by" — just start.
      const fillSecs = resolvedPhases.filter(p => p.fill).reduce((a, p) => a + p.durationSeconds, 0);
      const short = [...fillNotes.values()].includes('short');
      return {
        text: short
          ? `No time left for the ↔ fill phases — starting now ends ${formatClock(plan.endMs)}${slackText}`
          : `Start now → done ${formatClock(plan.endMs)} · ↔ fill phases get ${formatSpan(fillSecs * 1000)}${loopNote}`,
        tone: short || (slack !== null && slack < 0) ? 'late' as const : 'ok' as const,
      };
    }
    if (planMode === 'finish' && plan.latestStartMs !== null) {
      if (plan.latestStartMs >= now - 60_000) {
        return {
          text: `Start by ${formatClock(plan.latestStartMs)} (${formatRelative(plan.latestStartMs, now)}) → done ${formatClock(plan.endMs)}${loopNote}`,
          tone: 'ok' as const,
        };
      }
      return {
        text: `Needed to start at ${formatClock(plan.latestStartMs)} — starting now ends ${formatClock(plan.endMs)}, ${formatSpan(now - plan.latestStartMs)} late${loopNote}`,
        tone: 'late' as const,
      };
    }
    if (planMode === 'start') {
      return { text: `Starts ${formatClock(plan.startMs)} (${formatRelative(plan.startMs, now)}) → ends ${formatClock(plan.endMs)}${slackText}${loopNote}`, tone };
    }
    const startBy = plan.latestStartMs !== null && slack !== null && slack >= 0
      ? ` · start by ${formatClock(plan.latestStartMs)}` : '';
    return { text: `Starting now → ends ${formatClock(plan.endMs)}${slackText}${startBy}${loopNote}`, tone };
  })();
  // An edit that hasn't settled into an undo step yet can still be undone.
  const committedSnapshot = historyRef.current.committed;
  const hasPendingEdit = committedSnapshot !== null && !sameSnapshotRefs(committedSnapshot, snapshot);
  const willOverwrite = saveDraft !== null && sequences.some(
    s => s.name.trim().toLowerCase() === saveDraft.trim().toLowerCase(),
  );

  // Measure progress against the engine's own total for this step, so a live
  // ±5m adjustment doesn't make the ring disagree with the digits.
  const phaseTotal = isOurs ? mine?.total_seconds ?? 0 : 0;
  const progress   = phaseTotal > 0 ? Math.min(1, secondsLeft / phaseTotal) : 0;
  const ringOffset = RING_CIRC * (1 - progress);
  const ringColor  = activePhase ? TYPE_COLORS[activePhase.type] : 'rgba(100,60,140,0.4)';
  const timerColor = activePhase ? TIMER_COLORS[activePhase.type] : 'rgba(207,245,255,0.25)';

  const digitsDisplay = isComplete
    ? '00:00'
    : started
      ? fmtTime(secondsLeft)
      : '--:--';

  const labelDisplay = isComplete
    ? '✦ sequence complete'
    : paused
      ? `${activePhase?.label || 'phase'} · paused`
      : activePhase
        ? (activePhase.label || 'running')
        : 'ready';

  // ── Render ────────────────────────────────────────────────────────────────────
  return (
    <div className={styles.panel}>

      {/* ── SECTION 1: Sequence Strip ── */}
      <div className={styles.strip}>
        {resolvedPhases.map((phase, i) => {
          const flexVal = Math.max(1, (phase.durationSeconds / totalDuration) * resolvedPhases.length * 2);
          return (
            <div
              key={phase.id}
              className={[
                styles.stripCapsule,
                i === activeIdx ? styles.active : '',
                // Steps run strictly in order, so everything before the active
                // one is done. (Previously tracked in a parallel Set that could
                // drift out of step with the timer.)
                activeIdx !== null && i < activeIdx ? styles.completed : '',
              ].filter(Boolean).join(' ')}
              style={{
                flex:        flexVal,
                background:  `${TYPE_COLORS[phase.type]}1a`,
                borderColor: i === activeIdx
                  ? TYPE_COLORS[phase.type]
                  : 'rgba(255,255,255,0.09)',
              }}
            >
              <span className={styles.capsuleLabel}>{phase.label || '…'}</span>
              <span className={styles.capsuleDuration}>{phase.fill ? '↔ ' : ''}{fmtDuration(phase.durationSeconds)}</span>
            </div>
          );
        })}
      </div>

      {/* Ring + controls — sits beside the editor when the window is wide */}
      <div className={styles.player}>

      {/* ── SECTION 2: Timer Display ── */}
      <div className={styles.timerDisplay}>
        <svg
          className={styles.progressRing}
          width="160"
          height="160"
          viewBox="0 0 160 160"
        >
          <circle
            className={styles.progressRingBg}
            cx="80" cy="80" r={RING_R}
          />
          <circle
            className={styles.progressRingFill}
            cx="80" cy="80" r={RING_R}
            stroke={ringColor}
            strokeDasharray={RING_CIRC}
            strokeDashoffset={ringOffset}
            style={{ transition: running ? 'stroke-dashoffset 0.95s linear' : 'none' }}
          />
        </svg>

        <div className={styles.timerInner}>
          <span className={styles.timerDigits} style={{ color: timerColor }}>
            {digitsDisplay}
          </span>
          <span
            className={[styles.timerLabel, isComplete ? styles.completeText : ''].filter(Boolean).join(' ')}
            style={{ color: activePhase ? TIMER_COLORS[activePhase.type] : 'rgba(207,245,255,0.35)' }}
          >
            {labelDisplay}
          </span>
        </div>
      </div>

      {started && mine && !isComplete && (
        <EndTimes
          remainingSeconds={secondsLeft}
          afterSeconds={mine.sequence_after_seconds ?? 0}
          loops={mine.sequence_loops ?? loop}
          paused={paused}
        />
      )}

      {/* ── SECTION 3: Controls ── */}
      <div className={styles.controls}>
        {/* Live ±5 min adjust buttons — only shown while a phase is active */}
        {(running || paused) && activePhase && (
          <button
            className={styles.liveAdjBtn}
            onClick={() => handleAdjust(activePhase.id, -300)}
            title="−5 min from current phase"
          >
            −5m
          </button>
        )}

        <button
          className={styles.primaryBtn}
          onClick={running ? handlePause : handleStart}
          disabled={phases.length === 0}
        >
          {running ? '⏸ Pause' : paused ? '▶ Resume' : '▶ Start'}
        </button>
        <button
          className={styles.secondaryBtn}
          onClick={handleSkip}
          disabled={!started}
          title="Skip to next phase (S)"
        >
          ⏭ Skip
        </button>
        <button
          className={styles.secondaryBtn}
          onClick={handleReset}
          disabled={!started && !isComplete}
          title="Stop and reset"
        >
          ↺ Reset
        </button>

        {/* Live +5 min */}
        {(running || paused) && activePhase && (
          <button
            className={styles.liveAdjBtn}
            onClick={() => handleAdjust(activePhase.id, 300)}
            title="+5 min to current phase"
          >
            +5m
          </button>
        )}
      </div>
      </div>

      {/* ── SECTION 4 + 5: Phase Editor ── */}
      <div className={styles.editorSection}>

        {/* Quick-load templates (hidden mid-run — loading one would end it) */}
        {!started && (
          <div className={styles.templates}>
            {Object.keys(TEMPLATES).map(key => (
              <button
                key={key}
                className={styles.templatePill}
                onClick={() => handleTemplate(key)}
              >
                {key}
              </button>
            ))}
          </div>
        )}

        {/* Saved sequences — hidden mid-run for the same reason as templates */}
        {!started && sequences.length > 0 && (
          <>
            <div className={styles.sectionLabel}>Saved</div>
            <div className={styles.templates}>
              {sequences.map(seq => (
                <span
                  key={seq.id}
                  className={[styles.savedPill, seq.name === savedName ? styles.savedPillActive : ''].filter(Boolean).join(' ')}
                >
                  <button
                    className={styles.savedPillLoad}
                    onClick={() => handleLoadSaved(seq)}
                    title={`Load "${seq.name}" — ${seq.steps.length} phases${seq.loop ? ', loops' : ''}`}
                  >
                    {seq.loop ? '🔁 ' : ''}{seq.name}
                  </button>
                  <button
                    className={styles.savedPillDelete}
                    onClick={() => handleDeleteSaved(seq)}
                    title="Delete saved sequence"
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          </>
        )}

        {/* Loop toggle + save */}
        <div className={styles.sequenceBar}>
          <button
            className={[styles.loopToggle, loop ? styles.loopToggleOn : ''].filter(Boolean).join(' ')}
            onClick={handleToggleLoop}
            aria-pressed={loop}
            title={loop ? 'Loops back to the first phase after the last — click to play once' : 'Plays once — click to loop'}
          >
            🔁 {loop ? 'Looping' : 'Loop off'}
          </button>

          {saveDraft === null ? (
            <div className={styles.barActions}>
              <button
                className={styles.saveBtn}
                onClick={handleUndo}
                disabled={historyCounts.undo === 0 && !hasPendingEdit}
                title="Undo (Ctrl+Z)"
                aria-label="Undo"
              >
                ↶
              </button>
              <button
                className={styles.saveBtn}
                onClick={handleRedo}
                disabled={historyCounts.redo === 0}
                title="Redo (Ctrl+Y)"
                aria-label="Redo"
              >
                ↷
              </button>
              <button
                className={[styles.saveBtn, importText !== null ? styles.saveBtnActive : ''].filter(Boolean).join(' ')}
                onClick={() => setImportText(prev => prev === null ? '' : null)}
                aria-expanded={importText !== null}
                title="Paste a list of phases or open a file"
              >
                📥 Import
              </button>
              <button
                className={styles.saveBtn}
                onClick={handleCopyText}
                disabled={phases.length === 0}
                title="Copy these phases as text — edit anywhere, then import them back"
              >
                📋 Copy
              </button>
              <button
                className={styles.saveBtn}
                onClick={() => setSaveDraft(savedName)}
                disabled={phases.length === 0}
                title="Save these phases as a named sequence"
              >
                💾 Save
              </button>
            </div>
          ) : (
            <div className={styles.saveForm}>
              <input
                className={styles.editorInput}
                value={saveDraft}
                onChange={e => setSaveDraft(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') handleSaveCommit();
                  if (e.key === 'Escape') setSaveDraft(null);
                }}
                placeholder="Sequence name…"
                autoFocus
              />
              <button
                className={styles.saveBtn}
                onClick={handleSaveCommit}
                disabled={!saveDraft.trim()}
                title={willOverwrite ? 'Replace the saved sequence with this name' : undefined}
              >
                {willOverwrite ? 'Update' : 'Save'}
              </button>
              <button className={styles.saveCancelBtn} onClick={() => setSaveDraft(null)} title="Cancel">
                ✕
              </button>
            </div>
          )}
        </div>

        {/* ── Import box ── */}
        {importText !== null && importResult && (
          <div className={styles.importBox}>
            <textarea
              className={styles.importTextarea}
              value={importText}
              onChange={e => setImportText(e.target.value)}
              onKeyDown={e => { if (e.key === 'Escape') setImportText(null); }}
              placeholder={IMPORT_PLACEHOLDER}
              spellCheck={false}
              rows={7}
              autoFocus
            />

            {/* Preview of what will be imported */}
            {importResult.sequences.length === 1 && (() => {
              const seq = importResult.sequences[0];
              const fillCount = seq.phases.filter(p => p.fill).length;
              return (
              <div className={styles.importPreview}>
                <div className={styles.importSummary}>
                  {seq.name && <strong>{seq.name} · </strong>}
                  {seq.phases.length} phase{seq.phases.length === 1 ? '' : 's'}
                  {' · '}
                  {formatDurationText(seq.phases.reduce((a, p) => a + (p.fill ? 0 : p.durationSeconds), 0))}
                  {fillCount > 0 ? ` + ${fillCount} filling the time left` : ''}
                  {seq.loop ? ' · 🔁 loops' : ''}
                </div>
                <div className={styles.importChips}>
                  {seq.phases.slice(0, 40).map((p, i) => (
                    <span key={i} className={styles.importChip} style={{ borderColor: `${TYPE_COLORS[p.type]}99`, background: `${TYPE_COLORS[p.type]}1a` }}>
                      {p.label} <span className={styles.importChipDur}>{p.fill ? '↔ fill' : fmtDuration(p.durationSeconds)}</span>
                    </span>
                  ))}
                  {seq.phases.length > 40 && (
                    <span className={styles.importChipDur}>+{seq.phases.length - 40} more</span>
                  )}
                </div>
                {fillCount > 0 && (
                  <div className={styles.planHint}>
                    ↔ Phases without a length share the time left before 🏁 Finish by (or their own “by” time).
                  </div>
                )}
              </div>
              );
            })()}
            {importResult.sequences.length > 1 && (
              <div className={styles.importPreview}>
                <div className={styles.importSummary}>{importResult.sequences.length} sequences found:</div>
                {importResult.sequences.map((s, i) => (
                  <div key={i} className={styles.importSeqLine}>
                    {s.loop ? '🔁 ' : ''}<strong>{s.name || `Imported ${i + 1}`}</strong>
                    {' — '}{s.phases.length} phases · {formatDurationText(s.phases.reduce((a, p) => a + (p.fill ? 0 : p.durationSeconds), 0))}
                    {s.phases.some(p => p.fill) ? ' + fill' : ''}
                    {sequences.some(x => x.name.trim().toLowerCase() === (s.name || `Imported ${i + 1}`).toLowerCase()) && (
                      <span className={styles.importChipDur}> (replaces saved)</span>
                    )}
                  </div>
                ))}
              </div>
            )}

            {importResult.problems.length > 0 && (
              <ul className={styles.importProblems}>
                {importResult.problems.slice(0, 6).map((p, i) => <li key={i}>{p}</li>)}
                {importResult.problems.length > 6 && <li>…and {importResult.problems.length - 6} more</li>}
              </ul>
            )}

            <div className={styles.importActions}>
              <input
                ref={importFileRef}
                type="file"
                accept=".txt,.csv,.tsv,.md,.json,text/plain,application/json"
                onChange={handleImportFile}
                hidden
              />
              <button className={styles.saveBtn} onClick={() => importFileRef.current?.click()}>
                📂 Open file…
              </button>
              <span className={styles.importSpacer} />
              {importResult.sequences.length > 1 ? (
                <button className={styles.saveBtn} onClick={handleImportSaveAll}>
                  💾 Save all {importResult.sequences.length}
                </button>
              ) : (
                <>
                  <button
                    className={styles.saveBtn}
                    onClick={() => handleImportApply('append')}
                    disabled={importResult.sequences.length === 0}
                    title="Add these after the current phases"
                  >
                    Append
                  </button>
                  <button
                    className={styles.saveBtn}
                    onClick={() => handleImportApply('replace')}
                    disabled={importResult.sequences.length === 0}
                    title="Replace the current phases with these"
                  >
                    Replace phases
                  </button>
                </>
              )}
              <button className={styles.saveCancelBtn} onClick={() => setImportText(null)} title="Close (Esc)">
                ✕
              </button>
            </div>
          </div>
        )}

        {/* ── "Did you mean…?" — times that were already gone when set ── */}
        {visibleChecks.length > 0 && (
          <div className={styles.timeCheck} role="alert">
            <div className={styles.timeCheckHead}>
              <span>⏰ {visibleChecks.length === 1 ? 'This time has' : 'These times have'} already passed — just checking</span>
              {visibleChecks.length > 1 && visibleChecks.every(c => futureAlternatives(c.ms, now).length > 0) && (
                <button
                  className={styles.saveBtn}
                  onClick={() => visibleChecks.forEach(c => resolveTimeCheck(c.key, futureAlternatives(c.ms, now)[0]))}
                  title="Use the first suggestion for each"
                >
                  Fix all
                </button>
              )}
            </div>
            {visibleChecks.map(c => (
              <div key={c.key} className={styles.timeCheckItem}>
                <div className={styles.timeCheckText}>
                  <strong>{c.what}</strong> {formatDayClock(c.ms, now)}
                  {c.reason === 'stale' ? ' (set earlier) has gone by.' : ` is ${formatSpan(now - c.ms)} ago.`}
                  {' '}Did you mean…
                </div>
                <div className={styles.timeCheckActions}>
                  {futureAlternatives(c.ms, now).map(alt => (
                    <button key={alt} className={styles.saveBtn} onClick={() => resolveTimeCheck(c.key, alt)}>
                      {formatDayClock(alt, now)}
                    </button>
                  ))}
                  {c.key === 'plan' && planMode === 'start' && (
                    <button className={styles.saveBtn} onClick={() => resolveTimeCheck('plan', null)}>Start now</button>
                  )}
                  <button className={styles.saveCancelBtn} onClick={() => resolveTimeCheck(c.key, 'keep')} title="Leave it as it is">
                    keep it
                  </button>
                  {c.key !== 'plan' && (
                    <button className={styles.saveCancelBtn} onClick={() => resolveTimeCheck(c.key, null)} title="Remove the deadline">
                      remove
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        {/* ── Real-clock plan ── */}
        {phases.length > 0 && (
          <div className={styles.planBar}>
            <div className={styles.planRow}>
              <div className={styles.planModes} role="radiogroup" aria-label="Plan">
                {([
                  ['now',    '▶ Start now',  'Lay the phases out from right now'],
                  ['start',  '🕒 Start at',   'Lay the phases out from a set start time'],
                  ['finish', '🏁 Finish by',  'Work backwards from when everything has to be done'],
                ] as const).map(([mode, label, title]) => (
                  <button
                    key={mode}
                    role="radio"
                    aria-checked={planMode === mode}
                    className={[styles.planModeBtn, planMode === mode ? styles.planModeBtnOn : ''].filter(Boolean).join(' ')}
                    onClick={() => handlePlanMode(mode)}
                    title={title}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {planMode !== 'now' && (
                <ClockTimeInput
                  valueMs={planTimeMs}
                  now={now}
                  onChange={ms => setPlanTimeMs(ms)}
                  onCommit={ms => handleTimeCommitted('plan', ms)}
                  title={planMode === 'start' ? 'Start time' : 'Everything done by'}
                />
              )}
            </div>

            {planSummary && (
              <div className={[
                styles.planSummary,
                planSummary.tone === 'late' ? styles.planSummaryLate : planSummary.tone === 'ok' ? styles.planSummaryOk : '',
              ].filter(Boolean).join(' ')}>
                {planSummary.text}
              </div>
            )}

            <div className={styles.planRow}>
              <button
                className={[styles.loopToggle, sortOn ? styles.loopToggleOn : ''].filter(Boolean).join(' ')}
                onClick={handleToggleSort}
                disabled={started}
                aria-pressed={sortOn}
                title={started
                  ? 'Can’t change the order mid-run'
                  : sortOn
                    ? 'Work phases run earliest-deadline first (breaks stay put) — click for your own order'
                    : 'Click to run work phases earliest-deadline first'}
              >
                ⇅ {sortOn ? 'Sorted by deadline' : 'Your order'}
              </button>
              <button
                className={[styles.saveCancelBtn, styles.planOptionsToggle].join(' ')}
                onClick={() => setPlanOptionsOpen(o => !o)}
                aria-expanded={planOptionsOpen}
              >
                ⚙ options {planOptionsOpen ? '▴' : '▾'}
              </button>
            </div>

            {planOptionsOpen && (
              <div className={styles.planOptions}>
                <label className={styles.planOption}>
                  <span>🔔 Remind me to start</span>
                  <select
                    className={styles.clockInputDay}
                    value={reminderLead}
                    onChange={e => setReminderLead(Number(e.target.value))}
                  >
                    {REMINDER_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                </label>
                <label className={styles.planOption}>
                  <span>🕘 Show clock times on phases</span>
                  <input type="checkbox" checked={showTimes} onChange={e => setShowTimes(e.target.checked)} />
                </label>
                <div className={styles.planHint}>
                  Reminders and "running behind" alerts arrive as desktop notifications while the app is open
                  (it can be hidden in the tray). Give a phase a deadline with ✎ → Due by. Click a phase’s name, length or
                  end time to change it; type “fill” as the length to have it take the time left.
                </div>
              </div>
            )}
          </div>
        )}

        <div className={styles.sectionLabel}>Phases</div>

        {/* The engine freezes step durations when a run starts, so say so rather
            than letting edits look like they apply to the run in progress. */}
        {started && (
          <div className={styles.sectionLabel} style={{ opacity: 0.7, textTransform: 'none' }}>
            Length edits apply to the next run — except on the playing phase, which changes right away.
            {sortedButFrozen
              ? ' The deadline order is locked in for this run.'
              : ' You can insert phases at any position; inserting before the current phase will stop the run.'}
          </div>
        )}

        {/* Phase rows */}
        <div className={styles.phaseList}>

          {/* Insert-at-top button — positions only mean something in your own order */}
          {!sortOn && (
            <button
              className={styles.insertBetweenBtn}
              onClick={() => handleInsertAt(0)}
              title="Insert phase at the beginning"
            >
              <span className={styles.insertBetweenLine} />
              <span className={styles.insertBetweenPlus}>+ insert</span>
              <span className={styles.insertBetweenLine} />
            </button>
          )}

          {resolvedPhases.map((phase, i) => {
            const isExpanded = expandedEditId === phase.id;
            const timing = plan.timings[i];
            const fillTitle = phase.fill ? FILL_TITLES[fillNotes.get(phase.id) ?? 'ok'] : '';
            const editingRowDur = editingDurId === phase.id && editingDurWhere === 'row';
            const rowEditing = editingLabelId === phase.id || editingRowDur || editingEndId === phase.id;
            const deadlinePassed = phase.deadlineMs !== undefined && isPast(phase.deadlineMs, now);
            const late = timing && !timing.done && timing.lateMs > 0;
            const showMeta = (showTimes && timing && !timing.done) || phase.deadlineMs !== undefined;
            return (
            <div key={phase.id}>
              <div
                className={[
                  styles.phaseRow,
                  i === activeIdx ? styles.activePhaseRow : '',
                  dragOverIdx === i ? styles.dragOver : '',
                  isExpanded ? styles.phaseRowExpanded : '',
                ].filter(Boolean).join(' ')}
                draggable={reorderable && !rowEditing}
                onDragStart={() => handleDragStart(i)}
                onDragOver={e => handleDragOver(e, i)}
                onDrop={() => handleDrop(i)}
                onDragLeave={() => setDragOverIdx(null)}
                onDragEnd={() => { setDragOverIdx(null); dragIdxRef.current = null; }}
              >
                {/* Drag handle */}
                <span
                  className={[styles.dragHandle, !reorderable ? styles.disabledHandle : ''].filter(Boolean).join(' ')}
                  aria-hidden="true"
                >
                  <svg width="10" height="14" viewBox="0 0 10 14" fill="currentColor">
                    <circle cx="3" cy="2.5"  r="1.2" />
                    <circle cx="7" cy="2.5"  r="1.2" />
                    <circle cx="3" cy="7"    r="1.2" />
                    <circle cx="7" cy="7"    r="1.2" />
                    <circle cx="3" cy="11.5" r="1.2" />
                    <circle cx="7" cy="11.5" r="1.2" />
                  </svg>
                </span>

                {/* Type dot — click cycles work → break → transition */}
                <button
                  className={styles.typeDot}
                  style={{ background: TYPE_COLORS[phase.type] }}
                  onClick={() => handleTypeClick(phase.id)}
                  title={`Type: ${phase.type} (click to cycle)`}
                />

                {/* Label, with its clock times and deadline underneath */}
                <span className={styles.phaseRowMain}>
                  {editingLabelId === phase.id ? (
                    <input
                      className={styles.rowLabelInput}
                      value={labelDraft}
                      placeholder="Phase name…"
                      onChange={e => setLabelDraft(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === 'Enter') e.currentTarget.blur();
                        if (e.key === 'Escape') { labelCancelRef.current = true; e.currentTarget.blur(); }
                      }}
                      onBlur={() => finishLabelEdit(phase.id)}
                      autoFocus
                    />
                  ) : (
                    <span
                      className={[styles.phaseRowLabel, styles.rowEditable].join(' ')}
                      role="button"
                      tabIndex={0}
                      onClick={() => startLabelEdit(phase.id, phase.label)}
                      onKeyDown={e => { if (e.key === 'Enter') startLabelEdit(phase.id, phase.label); }}
                      title="Click to rename"
                    >
                      {phase.label || <span style={{ opacity: 0.35 }}>unnamed</span>}
                    </span>
                  )}
                  {showMeta && (
                    <span className={styles.phaseRowMeta}>
                      {showTimes && timing && !timing.done && (
                        editingEndId === phase.id ? (
                          <span className={styles.phaseRowTime}>
                            {formatClock(timing.startMs)}–
                            <EndTimeInput
                              endMs={timing.endMs}
                              onCommit={v => handleEndCommit(phase.id, v)}
                              onDone={() => setEditingEndId(null)}
                              autoFocus
                            />
                          </span>
                        ) : (
                          <button
                            className={[styles.phaseRowTime, styles.rowEditable, styles.rowTimeBtn].join(' ')}
                            onClick={() => setEditingEndId(phase.id)}
                            title="Click to change when this phase ends"
                          >
                            {formatClockRange(timing.startMs, timing.endMs)}
                          </button>
                        )
                      )}
                      {phase.deadlineMs !== undefined && (
                        <button
                          className={[
                            styles.deadlineChip,
                            styles.rowEditable,
                            late || (deadlinePassed && !timing?.done) ? styles.deadlineLate : styles.deadlineOk,
                          ].join(' ')}
                          onClick={() => setExpandedEditId(phase.id)}
                          title={`Due ${formatDayClock(phase.deadlineMs, now)} — click to change`}
                        >
                          ⏰ {dayOffsetOf(phase.deadlineMs, now) === 0 ? formatClock(phase.deadlineMs) : formatDayClock(phase.deadlineMs, now)}
                          {timing?.done ? ' · done'
                            : late ? ` · ${formatSpan(timing.lateMs)} late`
                            : deadlinePassed ? ' · passed'
                            : ' ✓'}
                        </button>
                      )}
                    </span>
                  )}
                </span>

                {/* Duration badge — click to type a new length */}
                {editingRowDur ? (
                  <input
                    className={styles.rowDurationInput}
                    value={editingDurVal}
                    onChange={e => setEditingDurVal(e.target.value)}
                    onBlur={() => handleDurCommit(phase.id)}
                    onKeyDown={e => {
                      if (e.key === 'Enter') e.currentTarget.blur();
                      if (e.key === 'Escape') { setEditingDurId(null); setEditingDurVal(''); }
                    }}
                    autoFocus
                    placeholder="25, 1h30, fill"
                    title="Minutes, 1h30m, 1:30 (m:ss) — or “fill” for the time left"
                  />
                ) : (
                  <button
                    className={[
                      styles.phaseRowDuration,
                      styles.rowEditable,
                      styles.rowDurationBtn,
                      phase.fill ? styles.fillBadge : '',
                      fillNotes.get(phase.id) === 'short' ? styles.fillBadgeShort : '',
                    ].filter(Boolean).join(' ')}
                    onClick={() => handleDurClick(phase.id, phase.durationSeconds, !!phase.fill, 'row')}
                    title={phase.fill ? `${fillTitle} — click to set a fixed length` : 'Click to change the length'}
                  >
                    {phase.fill ? '↔ ' : ''}{fmtDuration(phase.durationSeconds)}
                  </button>
                )}

                {/* Edit toggle */}
                <button
                  className={[styles.editToggleBtn, isExpanded ? styles.editToggleBtnActive : ''].filter(Boolean).join(' ')}
                  onClick={() => handleToggleExpand(phase.id)}
                  title={isExpanded ? 'Close editor' : 'Edit phase'}
                >
                  {isExpanded ? '✕' : '✎'}
                </button>

                {/* Remove */}
                <button
                  className={styles.removeBtn}
                  onClick={() => handleRemove(phase.id)}
                  title="Remove phase"
                >
                  ×
                </button>
              </div>

              {/* ── Expanded inline editor ── */}
              {isExpanded && (
                <div className={styles.phaseEditor}>
                  {/* Name */}
                  <div className={styles.editorField}>
                    <label className={styles.editorFieldLabel}>Name</label>
                    <input
                      className={styles.editorInput}
                      value={phase.label}
                      placeholder="Phase name…"
                      onChange={e => handleLabelChange(phase.id, e.target.value)}
                      autoFocus
                    />
                  </div>

                  {/* Duration */}
                  <div className={styles.editorField}>
                    <label className={styles.editorFieldLabel}>Duration</label>
                    <div className={styles.editorDurationRow}>
                      <button
                        className={styles.adjBtn}
                        onClick={() => handleAdjust(phase.id, -300)}
                        title="−5 min"
                      >−5m</button>

                      {editingDurId === phase.id && editingDurWhere === 'editor' ? (
                        <input
                          className={styles.editorDurationInput}
                          value={editingDurVal}
                          onChange={e => setEditingDurVal(e.target.value)}
                          onBlur={() => handleDurCommit(phase.id)}
                          onKeyDown={e => {
                            if (e.key === 'Enter') handleDurCommit(phase.id);
                            if (e.key === 'Escape') { setEditingDurId(null); setEditingDurVal(''); }
                          }}
                          autoFocus
                          placeholder="25, 1h30 or fill"
                        />
                      ) : (
                        <span
                          className={styles.editorDurationBadge}
                          onClick={() => handleDurClick(phase.id, phase.durationSeconds, !!phase.fill, 'editor')}
                          title={phase.fill ? fillTitle : 'Click to type a duration'}
                        >
                          {phase.fill ? `↔ fills ${fmtDuration(phase.durationSeconds)}` : fmtDuration(phase.durationSeconds)}
                        </span>
                      )}

                      <button
                        className={styles.adjBtn}
                        onClick={() => handleAdjust(phase.id, 300)}
                        title="+5 min"
                      >+5m</button>
                    </div>
                    <div className={styles.deadlineRow}>
                      <button
                        className={[styles.saveBtn, phase.fill ? styles.saveBtnActive : ''].filter(Boolean).join(' ')}
                        onClick={() => handleToggleFill(phase.id)}
                        aria-pressed={!!phase.fill}
                        title={phase.fill
                          ? 'Fills the time left — click to keep this length instead'
                          : 'Take whatever time is left before Finish by (or this phase’s due time)'}
                      >
                        ↔ Fill time left
                      </button>
                      {phase.fill && fillNotes.get(phase.id) && (
                        <span className={styles.fillNote}>{FILL_TITLES[fillNotes.get(phase.id)!].replace(/^Fills the time left — /, '')}</span>
                      )}
                    </div>
                  </div>

                  {/* End time */}
                  {timing && !timing.done && (
                    <div className={styles.editorField}>
                      <label className={styles.editorFieldLabel}>Ends at</label>
                      <div className={styles.deadlineRow}>
                        <span className={styles.phaseRowTime}>starts {formatClock(timing.startMs)} →</span>
                        <EndTimeInput endMs={timing.endMs} onCommit={v => handleEndCommit(phase.id, v)} />
                      </div>
                    </div>
                  )}

                  {/* Type */}
                  <div className={styles.editorField}>
                    <label className={styles.editorFieldLabel}>Type</label>
                    <div className={styles.typeGroup}>
                      {TYPE_CYCLE.map(t => (
                        <button
                          key={t}
                          className={[
                            styles.typeGroupBtn,
                            phase.type === t ? styles.typeGroupBtnActive : '',
                          ].filter(Boolean).join(' ')}
                          style={phase.type === t ? { borderColor: TYPE_COLORS[t], color: TYPE_COLORS[t], background: `${TYPE_COLORS[t]}22` } : {}}
                          onClick={() => handleTypeSet(phase.id, t)}
                        >
                          <span
                            className={styles.typeGroupDot}
                            style={{ background: TYPE_COLORS[t] }}
                          />
                          {t}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Deadline */}
                  <div className={styles.editorField}>
                    <label className={styles.editorFieldLabel}>Due by</label>
                    <div className={styles.deadlineRow}>
                      <ClockTimeInput
                        valueMs={phase.deadlineMs ?? null}
                        now={now}
                        onChange={ms => handleDeadlineChange(phase.id, ms)}
                        onCommit={ms => handleTimeCommitted(phase.id, ms)}
                        title="This phase should be finished by this time"
                      />
                      {phase.deadlineMs !== undefined && (
                        <button className={styles.saveCancelBtn} onClick={() => handleDeadlineChange(phase.id, null)} title="Remove deadline">
                          ✕ clear
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Split a long work phase into rounds */}
                  {phase.type === 'work' && phase.durationSeconds > 25 * 60 && !started && (
                    <div className={styles.editorField}>
                      <label className={styles.editorFieldLabel}>Split into rounds</label>
                      <div className={styles.deadlineRow}>
                        <button className={styles.saveBtn} onClick={() => handleSplit(phase.id, 25, 5)} title="25 min work, 5 min break">✂ 25 / 5</button>
                        {phase.durationSeconds > 50 * 60 && (
                          <button className={styles.saveBtn} onClick={() => handleSplit(phase.id, 50, 10)} title="50 min work, 10 min break">✂ 50 / 10</button>
                        )}
                        {phase.durationSeconds > 45 * 60 && (
                          <button className={styles.saveBtn} onClick={() => handleSplit(phase.id, 45, 15)} title="45 min work, 15 min break">✂ 45 / 15</button>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Insert-between button — appears after every row (manual order only) */}
              {!sortOn && <button
                className={styles.insertBetweenBtn}
                onClick={() => handleInsertAt(i + 1)}
                title={`Insert phase after "${phase.label || `Phase ${i + 1}`}"`}
              >
                <span className={styles.insertBetweenLine} />
                <span className={styles.insertBetweenPlus}>+ insert</span>
                <span className={styles.insertBetweenLine} />
              </button>}
            </div>
            );
          })}
        </div>

        {/* Append phase at end */}
        <button className={styles.addPhaseBtn} onClick={handleAddPhase}>
          + append phase
        </button>
      </div>
    </div>
  );
}
