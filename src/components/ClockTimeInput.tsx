import { useState } from 'react';
import { clockOnDay, dayOffsetOf } from '../utils/planner';
import styles from './SequencerPanel.module.css';

interface Props {
  /** The chosen moment, or null when nothing is set yet. */
  valueMs: number | null;
  /** Reference "now" — the day options are counted from its date. */
  now: number;
  onChange: (ms: number | null) => void;
  /** Called once the user has finished picking (blur / day change) — the place to sanity-check the time. */
  onCommit?: (ms: number) => void;
  disabled?: boolean;
  title?: string;
}

const pad = (n: number) => String(n).padStart(2, '0');

function dayLabel(offset: number, now: number): string {
  if (offset === 0) return 'Today';
  if (offset === 1) return 'Tomorrow';
  if (offset === -1) return 'Yesterday';
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + offset)
    .toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}

/** A clock time plus which day it's on — "11:59 PM · Today". */
export function ClockTimeInput({ valueMs, now, onChange, onCommit, disabled, title }: Props) {
  const value = valueMs !== null ? new Date(valueMs) : null;
  const offset = valueMs !== null ? dayOffsetOf(valueMs, now) : 0;
  const timeValue = value ? `${pad(value.getHours())}:${pad(value.getMinutes())}` : '';
  // What's in the box while it's being typed in. Retyping a segment empties the
  // value for a moment; that mustn't clear the time (and lose its day) — clearing
  // is the caller's explicit "clear" button.
  const [draft, setDraft] = useState<string | null>(null);

  const offsets = [0, 1, 2, 3, 4, 5, 6];
  if (!offsets.includes(offset)) offsets.unshift(offset); // a stale date stays visible until changed

  const handleTime = (raw: string) => {
    setDraft(raw);
    if (!raw) return;
    const [h, m] = raw.split(':').map(Number);
    if (Number.isNaN(h) || Number.isNaN(m)) return;
    onChange(clockOnDay(h * 60 + m, now, offset));
  };

  const handleDay = (raw: string) => {
    if (!value) return;
    const ms = clockOnDay(value.getHours() * 60 + value.getMinutes(), now, Number(raw));
    onChange(ms);
    onCommit?.(ms);
  };

  return (
    <span className={styles.clockInput} title={title}>
      <input
        type="time"
        className={styles.clockInputTime}
        value={draft ?? timeValue}
        disabled={disabled}
        onChange={e => handleTime(e.target.value)}
        onBlur={() => { setDraft(null); if (valueMs !== null) onCommit?.(valueMs); }}
        onKeyDown={e => { if (e.key === 'Enter' && valueMs !== null) onCommit?.(valueMs); }}
      />
      <select
        className={styles.clockInputDay}
        value={offset}
        disabled={disabled || !value}
        onChange={e => handleDay(e.target.value)}
      >
        {offsets.map(o => <option key={o} value={o}>{dayLabel(o, now)}</option>)}
      </select>
    </span>
  );
}
