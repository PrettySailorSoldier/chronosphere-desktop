import { useEffect, useRef, useCallback, useMemo, useState } from 'react';
import { load } from '@tauri-apps/plugin-store';
import { listen } from '@tauri-apps/api/event';
import { useShallow } from 'zustand/react/shallow';
import {
  useTimerStore, ResolvedStep, Sequence, CustomStep, PhaseType, StepKey, Settings,
  isCustomStep, sequenceStepLabel, sequenceStepSeconds,
} from '../store/timerStore';
import { parseSequenceImport, phasesToText, formatDurationText, ImportedPhase } from '../utils/sequenceImport';
import styles from './SequencerPanel.module.css';

// ── Types ────────────────────────────────────────────────────────────────────

interface Phase {
  id: string;
  label: string;
  durationSeconds: number;
  type: PhaseType;
}

/** Shape of sequencer-state.json. `loop` and `name` were added later, so both are optional. */
interface PersistedState {
  phases: Phase[];
  loop?: boolean;
  /** Name the editor was last saved as / loaded from — prefills the save box. */
  name?: string;
}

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

function parseDuration(raw: string): number | null {
  const t = raw.trim();
  if (/^\d+$/.test(t)) return Math.min(7200, Math.max(30, parseInt(t) * 60));
  const m = t.match(/^(\d+):(\d{1,2})$/);
  if (m) {
    const mins = parseInt(m[1]);
    const secs = parseInt(m[2]);
    if (secs >= 60) return null;
    return Math.min(7200, Math.max(30, mins * 60 + secs));
  }
  return null;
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
  }));
}

/**
 * Add a saved sequence, or replace the one already saved under the same name
 * (case-insensitive) so re-saving doesn't pile up near-duplicates.
 */
function upsertByName(list: Sequence[], name: string, phases: ImportedPhase[], loop: boolean): { list: Sequence[]; updated: boolean } {
  const existing = list.find(s => s.name.trim().toLowerCase() === name.toLowerCase());
  const saved: Sequence = {
    id:    existing?.id ?? `${Date.now().toString()}-${genId()}`,
    name,
    steps: toSavedSteps(phases),
    loop,
  };
  return {
    list: existing ? list.map(s => s.id === existing.id ? saved : s) : [...list, saved],
    updated: !!existing,
  };
}

const IMPORT_PLACEHOLDER = `One phase per line, e.g.

# Morning Routine
Warm up 5m
Focus 25m x4
Break 5
Lunch 1h [break]
loop

Or open a .txt / .csv / .json file.`;

/** A saved sequence → editable phases. Preset steps take today's preset lengths. */
function fromSavedSequence(seq: Sequence, settings: Settings): Phase[] {
  return seq.steps.flatMap((step) => {
    if (!isCustomStep(step) && !(step in PRESET_TYPES)) return [];
    return [{
      id: genId(),
      label: sequenceStepLabel(step),
      durationSeconds: sequenceStepSeconds(step, settings),
      type: isCustomStep(step) ? step.type ?? 'work' : PRESET_TYPES[step],
    }];
  });
}

// ── Component ─────────────────────────────────────────────────────────────────

export function SequencerPanel() {
  // ── Persisted phases ────────────────────────────────────────────────────────
  const [phases, setPhases] = useState<Phase[]>(DEFAULT_PHASES);
  const [loop, setLoop] = useState(false);
  const [savedName, setSavedName] = useState('');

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
  const [editingDurVal, setEditingDurVal] = useState('');
  const [dragOverIdx,   setDragOverIdx]   = useState<number | null>(null);
  const [newPhaseId,    setNewPhaseId]    = useState<string | null>(null);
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

  phasesRef.current    = phases;
  loopRef.current      = loop;
  savedNameRef.current = savedName;
  activeIdxRef.current = activeIdx;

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
      } catch (e) {
        console.warn('SequencerPanel: store load failed', e);
      }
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
      };
      await storeRef.current.set('state', state);
      await storeRef.current.save();
    } catch (e) {
      console.warn('SequencerPanel: save failed', e);
    }
  }, []);

  // ── Control handlers — all delegate to the shared engine ─────────────────────
  const handleStart = useCallback(async () => {
    const store = useTimerStore.getState();

    // Resume rather than restart if this sequence is merely paused.
    if (store.timers[SEQUENCER_ID]?.phase === 'Paused') {
      await store.resume(SEQUENCER_ID);
      return;
    }

    const steps = toResolvedSteps(phasesRef.current);
    if (steps.length === 0) return;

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
  }, []);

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

  const handleAdjust = useCallback((id: string, delta: number) => {
    // If this is the phase in flight, push the change through to the engine so
    // the live countdown and the editor stay in agreement.
    const idx = phasesRef.current.findIndex(p => p.id === id);
    if (idx !== -1 && idx === activeIdxRef.current) {
      void useTimerStore.getState().extendTimer(SEQUENCER_ID, delta);
    }
    setPhases(prev => {
      const next = prev.map(p => {
        if (p.id !== id) return p;
        return { ...p, durationSeconds: Math.min(7200, Math.max(30, p.durationSeconds + delta)) };
      });
      saveToStore(next);
      return next;
    });
  }, [saveToStore]);

  const handleRemove = useCallback((id: string) => {
    const idx = phasesRef.current.findIndex(p => p.id === id);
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
    setNewPhaseId(id);
    setPhases(prev => {
      const next = [...prev, { id, label: '', durationSeconds: 300, type: 'work' as const }];
      saveToStore(next);
      return next;
    });
  }, [saveToStore]);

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
    setNewPhaseId(id);
    setPhases(prev => {
      const next = [...prev];
      next.splice(insertIdx, 0, { id, label: '', durationSeconds: 300, type: 'work' as const });
      saveToStore(next);
      return next;
    });
  }, [saveToStore]);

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

    const { list, updated } = upsertByName(store.sequences, name, phasesRef.current, loopRef.current);
    store.setSequences(list);

    savedNameRef.current = name;
    setSavedName(name);
    saveToStore(phasesRef.current);
    setSaveDraft(null);
    store.showToast(updated ? `Updated "${name}" ✓` : `Saved "${name}" ✓`);
  }, [saveDraft, saveToStore]);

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

  /** Load the single imported sequence into the editor, replacing or appending. */
  const handleImportApply = useCallback((mode: 'replace' | 'append') => {
    const seq = importResult?.sequences[0];
    if (!seq) return;
    const store = useTimerStore.getState();
    const incoming: Phase[] = seq.phases.map(p => ({ ...p, id: genId() }));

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
    } else {
      // Appending after the last phase leaves the running step indices intact.
      setPhases(prev => {
        const next = [...prev, ...incoming];
        saveToStore(next);
        return next;
      });
    }
    setImportText(null);
    store.showToast(`Imported ${incoming.length} phase${incoming.length === 1 ? '' : 's'} ✓`);
  }, [importResult, saveToStore]);

  /** Several `# Name` sections at once — save each straight to Saved sequences. */
  const handleImportSaveAll = useCallback(() => {
    const seqs = importResult?.sequences ?? [];
    if (seqs.length === 0) return;
    const store = useTimerStore.getState();
    let list = store.sequences;
    let updatedCount = 0;
    seqs.forEach((seq, i) => {
      const r = upsertByName(list, seq.name || `Imported ${i + 1}`, seq.phases, seq.loop);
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
      await navigator.clipboard.writeText(phasesToText(savedNameRef.current, phasesRef.current, loopRef.current));
      store.showToast('Copied phases as text ✓');
    } catch (e) {
      console.warn('Sequencer copy failed', e);
      store.showToast('Could not copy to clipboard');
    }
  }, []);

  const handleLoadSaved = useCallback((seq: Sequence) => {
    const store = useTimerStore.getState();
    const loaded = fromSavedSequence(seq, store.settings);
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
  }, [saveToStore]);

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
  const handleDurClick = useCallback((id: string, current: number) => {
    setEditingDurId(id);
    setEditingDurVal(fmtDuration(current));
  }, []);

  const handleDurCommit = useCallback((id: string) => {
    const parsed = parseDuration(editingDurVal);
    if (parsed !== null) {
      setPhases(prev => {
        const next = prev.map(p => p.id === id ? { ...p, durationSeconds: parsed } : p);
        saveToStore(next);
        return next;
      });
    }
    setEditingDurId(null);
    setEditingDurVal('');
  }, [editingDurVal, saveToStore]);

  // ── Derived values for render ─────────────────────────────────────────────────
  const activePhase   = activeIdx !== null ? phases[activeIdx] ?? null : null;
  const totalDuration = phases.reduce((acc, p) => acc + p.durationSeconds, 0) || 1;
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
        {phases.map((phase, i) => {
          const flexVal = Math.max(1, (phase.durationSeconds / totalDuration) * phases.length * 2);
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
              <span className={styles.capsuleDuration}>{fmtDuration(phase.durationSeconds)}</span>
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
            {importResult.sequences.length === 1 && (
              <div className={styles.importPreview}>
                <div className={styles.importSummary}>
                  {importResult.sequences[0].name && <strong>{importResult.sequences[0].name} · </strong>}
                  {importResult.sequences[0].phases.length} phase{importResult.sequences[0].phases.length === 1 ? '' : 's'}
                  {' · '}
                  {formatDurationText(importResult.sequences[0].phases.reduce((a, p) => a + p.durationSeconds, 0))}
                  {importResult.sequences[0].loop ? ' · 🔁 loops' : ''}
                </div>
                <div className={styles.importChips}>
                  {importResult.sequences[0].phases.slice(0, 40).map((p, i) => (
                    <span key={i} className={styles.importChip} style={{ borderColor: `${TYPE_COLORS[p.type]}99`, background: `${TYPE_COLORS[p.type]}1a` }}>
                      {p.label} <span className={styles.importChipDur}>{fmtDuration(p.durationSeconds)}</span>
                    </span>
                  ))}
                  {importResult.sequences[0].phases.length > 40 && (
                    <span className={styles.importChipDur}>+{importResult.sequences[0].phases.length - 40} more</span>
                  )}
                </div>
              </div>
            )}
            {importResult.sequences.length > 1 && (
              <div className={styles.importPreview}>
                <div className={styles.importSummary}>{importResult.sequences.length} sequences found:</div>
                {importResult.sequences.map((s, i) => (
                  <div key={i} className={styles.importSeqLine}>
                    {s.loop ? '🔁 ' : ''}<strong>{s.name || `Imported ${i + 1}`}</strong>
                    {' — '}{s.phases.length} phases · {formatDurationText(s.phases.reduce((a, p) => a + p.durationSeconds, 0))}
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

        <div className={styles.sectionLabel}>Phases</div>

        {/* The engine freezes step durations when a run starts, so say so rather
            than letting edits look like they apply to the run in progress. */}
        {started && (
          <div className={styles.sectionLabel} style={{ opacity: 0.7, textTransform: 'none' }}>
            Duration edits apply to the next run — except ±5 on the playing phase.
            You can insert phases at any position; inserting before the current phase will stop the run.
          </div>
        )}

        {/* Phase rows */}
        <div className={styles.phaseList}>

          {/* Insert-at-top button */}
          <button
            className={styles.insertBetweenBtn}
            onClick={() => handleInsertAt(0)}
            title="Insert phase at the beginning"
          >
            <span className={styles.insertBetweenLine} />
            <span className={styles.insertBetweenPlus}>+ insert</span>
            <span className={styles.insertBetweenLine} />
          </button>

          {phases.map((phase, i) => {
            const isExpanded = expandedEditId === phase.id;
            return (
            <div key={phase.id}>
              <div
                className={[
                  styles.phaseRow,
                  i === activeIdx ? styles.activePhaseRow : '',
                  dragOverIdx === i ? styles.dragOver : '',
                  isExpanded ? styles.phaseRowExpanded : '',
                ].filter(Boolean).join(' ')}
                draggable={!started}
                onDragStart={() => handleDragStart(i)}
                onDragOver={e => handleDragOver(e, i)}
                onDrop={() => handleDrop(i)}
                onDragLeave={() => setDragOverIdx(null)}
                onDragEnd={() => { setDragOverIdx(null); dragIdxRef.current = null; }}
              >
                {/* Drag handle */}
                <span
                  className={[styles.dragHandle, started ? styles.disabledHandle : ''].filter(Boolean).join(' ')}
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

                {/* Label — summary read-only display when collapsed */}
                <span className={styles.phaseRowLabel}>
                  {phase.label || <span style={{ opacity: 0.35 }}>unnamed</span>}
                </span>

                {/* Duration badge */}
                <span className={styles.phaseRowDuration}>
                  {fmtDuration(phase.durationSeconds)}
                </span>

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
                      ref={phase.id === newPhaseId
                        ? (el) => { if (el) { el.focus(); setNewPhaseId(null); } }
                        : undefined}
                      className={styles.editorInput}
                      value={phase.label}
                      placeholder="Phase name…"
                      onChange={e => handleLabelChange(phase.id, e.target.value)}
                      autoFocus={phase.id !== newPhaseId}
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

                      {editingDurId === phase.id ? (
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
                          placeholder="e.g. 25 or 1:30"
                        />
                      ) : (
                        <span
                          className={styles.editorDurationBadge}
                          onClick={() => handleDurClick(phase.id, phase.durationSeconds)}
                          title="Click to type a duration"
                        >
                          {fmtDuration(phase.durationSeconds)}
                        </span>
                      )}

                      <button
                        className={styles.adjBtn}
                        onClick={() => handleAdjust(phase.id, 300)}
                        title="+5 min"
                      >+5m</button>
                    </div>
                  </div>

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
                </div>
              )}

              {/* Insert-between button — appears after every row */}
              <button
                className={styles.insertBetweenBtn}
                onClick={() => handleInsertAt(i + 1)}
                title={`Insert phase after "${phase.label || `Phase ${i + 1}`}"`}
              >
                <span className={styles.insertBetweenLine} />
                <span className={styles.insertBetweenPlus}>+ insert</span>
                <span className={styles.insertBetweenLine} />
              </button>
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
