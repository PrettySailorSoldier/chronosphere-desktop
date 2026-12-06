import React, { useEffect, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { StopwatchState, useTimerStore } from '../store/timerStore';

// ─── Helpers ──────────────────────────────────────────────────────────────────

export function formatElapsed(ms: number): string {
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1_000);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

// ─── Card ─────────────────────────────────────────────────────────────────────

interface StopwatchCardProps {
  sw: StopwatchState;
  index: number;
  compact: boolean;
  onRename: (id: string, label: string) => void;
  onPause: (id: string) => void;
  onResume: (id: string) => void;
  onStop: (id: string) => void;
  onDiscard: (id: string) => void;
}

const StopwatchCard: React.FC<StopwatchCardProps> = ({
  sw, index, compact, onRename, onPause, onResume, onStop, onDiscard,
}) => {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(sw.label);

  useEffect(() => {
    if (!editing) setDraft(sw.label);
  }, [sw.label, editing]);

  const displayName = sw.label.trim() || `Stopwatch ${index + 1}`;

  function commitRename() {
    onRename(sw.id, draft);
    setEditing(false);
  }

  return (
    <div className="swp-root swp-card">
      <div className="swp-card-header">
        {editing ? (
          <input
            className="swp-label-edit"
            value={draft}
            placeholder={`Stopwatch ${index + 1}`}
            autoFocus
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commitRename}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitRename();
              if (e.key === 'Escape') {
                setDraft(sw.label);
                setEditing(false);
              }
            }}
          />
        ) : (
          <button
            type="button"
            className="swp-card-title"
            onClick={() => setEditing(true)}
            title="Click to rename"
          >
            {displayName}
            <span className="swp-edit-hint">✎</span>
          </button>
        )}

        <span className={`swp-status${sw.paused ? ' swp-status--paused' : ''}`}>
          {sw.running ? '▶ Running' : '⏸ Paused'}
        </span>
      </div>

      <div
        className={[
          'swp-clock',
          compact ? 'swp-clock--compact' : '',
          sw.running ? 'swp-clock--running' : '',
          sw.paused ? 'swp-clock--paused' : '',
        ].filter(Boolean).join(' ')}
        aria-label={`${displayName} elapsed time`}
      >
        {formatElapsed(sw.elapsedMs)}
      </div>

      <div className="swp-controls">
        {sw.running ? (
          <button
            className="swp-btn swp-btn--pause"
            onClick={() => onPause(sw.id)}
            aria-label={`Pause ${displayName}`}
          >
            <span className="swp-btn-icon">⏸</span>
            Pause
          </button>
        ) : (
          <button
            className="swp-btn swp-btn--resume"
            onClick={() => onResume(sw.id)}
            aria-label={`Resume ${displayName}`}
          >
            <span className="swp-btn-icon">▶</span>
            Resume
          </button>
        )}

        <button
          className="swp-btn swp-btn--stop"
          onClick={() => onStop(sw.id)}
          aria-label={`Stop and save ${displayName}`}
        >
          <span className="swp-btn-icon">⏹</span>
          Stop
        </button>

        <button
          className="swp-btn swp-btn--discard"
          onClick={() => onDiscard(sw.id)}
          aria-label={`Discard ${displayName} without saving`}
        >
          <span className="swp-btn-icon">✕</span>
          Discard
        </button>
      </div>
    </div>
  );
};

// ─── Panel ────────────────────────────────────────────────────────────────────

interface StopwatchPanelProps {
  /** Called with the new session's id after Stop, so SessionLog can prompt for a name. */
  onPendingLabelChange: (id: string | null) => void;
}

const StopwatchPanel: React.FC<StopwatchPanelProps> = ({ onPendingLabelChange }) => {
  const {
    stopwatches,
    startStopwatch,
    renameStopwatch,
    pauseStopwatch,
    resumeStopwatch,
    tickStopwatches,
    stopStopwatch,
    discardStopwatch,
  } = useTimerStore(
    useShallow((s) => ({
      stopwatches: s.stopwatches,
      startStopwatch: s.startStopwatch,
      renameStopwatch: s.renameStopwatch,
      pauseStopwatch: s.pauseStopwatch,
      resumeStopwatch: s.resumeStopwatch,
      tickStopwatches: s.tickStopwatches,
      stopStopwatch: s.stopStopwatch,
      discardStopwatch: s.discardStopwatch,
    })),
  );

  const [newLabel, setNewLabel] = useState('');
  const hasRunning = stopwatches.some((sw) => sw.running);

  // ── Tick interval ──────────────────────────────────────────────────────────
  useEffect(() => {
    if (!hasRunning) return;
    // Each tick recomputes elapsed from startedAt, so a missed or late interval
    // callback costs nothing — the displayed value can't drift.
    tickStopwatches();
    const id = setInterval(tickStopwatches, 250);
    return () => clearInterval(id);
  }, [hasRunning, tickStopwatches]);

  // ── Handlers ───────────────────────────────────────────────────────────────

  function handleStart(e?: React.FormEvent) {
    e?.preventDefault();
    onPendingLabelChange(null);
    startStopwatch(newLabel);
    setNewLabel('');
  }

  function handleStop(id: string) {
    const sw = useTimerStore.getState().stopwatches.find((item) => item.id === id);
    const hadCustomLabel = Boolean(sw?.label.trim());
    stopStopwatch(id);
    if (!hadCustomLabel) {
      const sessions = useTimerStore.getState().stopwatchSessions;
      const newest = sessions[sessions.length - 1];
      if (newest) onPendingLabelChange(newest.id);
    } else {
      onPendingLabelChange(null);
    }
  }

  function handleDiscard(id: string) {
    const sw = useTimerStore.getState().stopwatches.find((item) => item.id === id);
    if (!sw) return;
    // Only nag if there's something worth losing.
    if (sw.elapsedMs > 10_000 && !window.confirm('Discard this session without saving?')) return;
    discardStopwatch(id);
    onPendingLabelChange(null);
  }

  // ── Render ─────────────────────────────────────────────────────────────────

  if (stopwatches.length === 0) {
    return (
      <form className="swp-root" onSubmit={handleStart}>
        <div className="swp-clock" aria-label="Elapsed time">
          {formatElapsed(0)}
        </div>
        <div className="swp-new-bar">
          <input
            className="swp-new-input"
            type="text"
            placeholder="Label (optional)"
            value={newLabel}
            onChange={(e) => setNewLabel(e.target.value)}
            aria-label="New stopwatch label"
          />
          <button
            id="swp-start-btn"
            type="submit"
            className="swp-btn swp-btn--start"
            aria-label="Start stopwatch"
          >
            <span className="swp-btn-icon">▶</span>
            Start
          </button>
        </div>
      </form>
    );
  }

  return (
    <div className="swp-stack">
      <form className="swp-root swp-new-card" onSubmit={handleStart}>
        <div className="swp-new-bar">
          <input
            className="swp-new-input"
            type="text"
            placeholder="New count-up timer label (optional)"
            value={newLabel}
            onChange={(e) => setNewLabel(e.target.value)}
            aria-label="New stopwatch label"
          />
          <button
            id="swp-start-btn"
            type="submit"
            className="swp-btn swp-btn--start"
            aria-label="Start another stopwatch"
          >
            <span className="swp-btn-icon">+</span>
            Start New
          </button>
        </div>
      </form>

      <div className="swp-list">
        {stopwatches.map((sw, idx) => (
          <StopwatchCard
            key={sw.id}
            sw={sw}
            index={idx}
            compact={stopwatches.length > 1}
            onRename={renameStopwatch}
            onPause={pauseStopwatch}
            onResume={resumeStopwatch}
            onStop={handleStop}
            onDiscard={handleDiscard}
          />
        ))}
      </div>
    </div>
  );
};

export default StopwatchPanel;
