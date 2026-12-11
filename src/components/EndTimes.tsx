import { useEffect, useState } from 'react';
import { dayOffsetOf, formatClock, formatDayClock } from '../utils/planner';

interface Props {
  remainingSeconds: number;
  /** Seconds in the sequence's steps after this one; undefined for a standalone timer. */
  afterSeconds?: number;
  /** The sequence starts over after its last step, so "ends" means "this pass ends". */
  loops?: boolean;
  paused: boolean;
}

/** "11:52 PM", or "2:00 AM tomorrow" when it isn't today. */
function clockLabel(ms: number, now: number): string {
  return dayOffsetOf(ms, now) === 0 ? formatClock(ms) : formatDayClock(ms, now);
}

/**
 * The wall-clock times a running timer (and, for a sequence step, the whole
 * sequence) will end. While paused the times keep sliding, so they're shown as
 * "if resumed now".
 */
export function EndTimes({ remainingSeconds, afterSeconds, loops = false, paused }: Props) {
  // A running timer re-renders every second anyway; a paused one needs a nudge
  // so its projected end keeps up with the clock.
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!paused) return;
    const id = setInterval(() => setTick(t => t + 1), 5000);
    return () => clearInterval(id);
  }, [paused]);

  const now = Date.now();
  const stepEnd = now + remainingSeconds * 1000;
  const isSequence = afterSeconds !== undefined;
  const seqEnd = stepEnd + (afterSeconds ?? 0) * 1000;
  const lastStep = isSequence && afterSeconds === 0 && !loops;

  return (
    <div className={`end-times${paused ? ' end-times--paused' : ''}`}>
      <span title={isSequence ? 'When this step ends' : 'When this timer ends'}>
        ⏱ {isSequence ? 'step ends' : 'ends'} {clockLabel(stepEnd, now)}
      </span>
      {isSequence && (
        <span title={loops ? 'When this pass through the sequence ends — it then starts over' : 'When the whole sequence ends'}>
          🏁 {lastStep ? 'last step' : `${loops ? 'pass' : 'all'} done ${clockLabel(seqEnd, now)}${loops ? ' 🔁' : ''}`}
        </span>
      )}
      {paused && <span className="end-times-note">if resumed now</span>}
    </div>
  );
}
