import React, { useEffect, useState } from 'react';
import { useTimerStore, RustTimerState } from '../store/timerStore';
import { formatElapsed } from './StopwatchPanel';

interface Props {
  /** Soonest-to-finish timer, or null when no timer is running. */
  soonestTimer: RustTimerState | null;
  timerCount: number;
  /** Hide the timer row while the user is already looking at the timers. */
  showTimers: boolean;
  /** Hide the stopwatch row while the user is already on the stopwatch tab. */
  showStopwatch: boolean;
  formatClock: (seconds: number) => string;
  onOpenTimers: () => void;
  onOpenStopwatch: () => void;
}

/**
 * "Something is running elsewhere" strips, shown under the tabs. The stopwatch
 * used to be invisible outside its own tab, so it was easy to forget it was on.
 */
export const RunningStrip: React.FC<Props> = ({
  soonestTimer, timerCount, showTimers, showStopwatch, formatClock, onOpenTimers, onOpenStopwatch,
}) => {
  const stopwatches = useTimerStore((s) => s.stopwatches);
  const activeStopwatches = stopwatches.filter((sw) => sw.running || sw.paused);
  const stopwatchActive = showStopwatch && activeStopwatches.length > 0;
  const anyRunning = activeStopwatches.some((sw) => sw.running);
  const featured = activeStopwatches.find((sw) => sw.running) ?? activeStopwatches[0] ?? null;

  // The stopwatch only ticks while its panel is mounted, so derive the elapsed
  // time here from its start time instead of relying on the store's copy.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!stopwatchActive || !anyRunning) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [stopwatchActive, anyRunning]);

  const elapsedMs = featured
    ? featured.running && featured.startedAt
      ? featured.accumulatedMs + (now - new Date(featured.startedAt).getTime())
      : featured.accumulatedMs
    : 0;

  return (
    <>
      {showTimers && soonestTimer && (
        <button className="running-strip" onClick={onOpenTimers}>
          <span className="running-strip-dot" />
          <span className="running-strip-name">
            {timerCount > 1 ? `${timerCount} timers running` : soonestTimer.name}
          </span>
          <span className="running-strip-time">
            {formatClock(soonestTimer.remaining_seconds)}
          </span>
          <span className="running-strip-hint">view ›</span>
        </button>
      )}
      {stopwatchActive && featured && (
        <button className="running-strip running-strip--stopwatch" onClick={onOpenStopwatch}>
          <span className={`running-strip-dot${!anyRunning ? ' running-strip-dot--paused' : ''}`} />
          <span className="running-strip-name">
            {activeStopwatches.length > 1
              ? `⏱ ${activeStopwatches.length} stopwatches${anyRunning ? '' : ' · paused'}`
              : `⏱ ${featured.label || 'Stopwatch'}${featured.paused ? ' · paused' : ''}`}
          </span>
          <span className="running-strip-time">{formatElapsed(Math.max(0, elapsedMs))}</span>
          <span className="running-strip-hint">view ›</span>
        </button>
      )}
    </>
  );
};
