import { useEffect, useId, useRef } from 'react';
import { TapButton } from './TapButton';
import { beginSelection, endSelection, hapticSupport, pulse, setSwitch, useHaptics } from '../utils/haptics';
import { effortLabel } from '../utils/formatError';

const descriptions: Record<string, string> = {
  auto: 'The model manages its own thinking level',
  minimal: 'Fastest response with minimal reasoning',
  xhigh: 'Extra depth for multi-step tasks',
  ultra: 'Extended reasoning for demanding tasks',
  persistent: 'Sustained work on long, complex tasks',
  off: 'No extra thinking budget',
  low: 'Quick answers and small edits',
  medium: 'Balanced for everyday tasks',
  high: 'Deeper analysis for complex tasks',
  max: 'Very deep reasoning, may take longer'
};

interface EffortSliderProps {
  value: string;
  onChange: (next: string) => void;
  compact?: boolean;
  efforts: string[];
  onClose?: () => void;
}

// The range remains the accessible keyboard control. On touch WebKit the
// finger must land on the switch itself for native hold-and-drag tracking.
// A label forwards taps only. Keep the captured input mounted until release.
function TouchTicks({ efforts, index, onChange }: {
  efforts: string[]; index: number; onChange: (value: string) => void;
}) {
  const drag = useRef<{
    id: number; start: number; left: number; step: number; moved: boolean;
    current: number; checked: boolean;
  } | null>(null);
  const last = efforts.length - 1;
  return <div className="effort-touch-ticks" aria-hidden="true">
    {efforts.map((id, i) => (
      <input key={id} ref={setSwitch} type="checkbox" tabIndex={-1}
        className="effort-touch-tick"
        style={{ left: i * 100 / last + '%', width: 100 / last + '%' }}
        onPointerDown={event => {
          if (!event.isPrimary || event.button !== 0) return;
          const input = event.currentTarget;
          const rect = input.parentElement!.getBoundingClientRect();
          drag.current = { id: event.pointerId, start: event.clientX, left: rect.left,
            step: rect.width / last, moved: false, current: index, checked: input.checked };
          input.setPointerCapture(event.pointerId);
        }}
        onPointerMove={event => {
          const touch = drag.current;
          if (!touch || touch.id !== event.pointerId || !event.buttons || !touch.step) return;
          if (!touch.moved && Math.abs(touch.start - event.clientX) < 5) return;
          touch.moved = true;
          const next = Math.min(last, Math.max(0, Math.round((event.clientX - touch.left) / touch.step)));
          if (next === touch.current) return;
          touch.current = next;
          // Each adjacent pair is a two-position switch. Alternate which end
          // represents the new stop while WebKit tracks the same real touch.
          touch.checked = !touch.checked;
          const center = next + (touch.checked ? -0.5 : 0.5);
          event.currentTarget.style.translate = (center - i) * touch.step + 'px';
          onChange(efforts[next]);
        }}
        onLostPointerCapture={event => { event.currentTarget.style.translate = ''; }}
        onPointerCancel={() => { drag.current = null; }}
        onChange={() => {
          // WebKit can report a final toggle on release after the last drag step.
          if (drag.current && !drag.current.moved && i !== index) onChange(id);
        }} />
    ))}
  </div>;
}

export function EffortSlider({ value, onChange, compact, efforts, onClose }: EffortSliderProps) {
  const description = useId();
  const selecting = useRef(false);
  function finishDrag() {
    if (selecting.current) endSelection();
    selecting.current = false;
  }
  useEffect(() => finishDrag, []);
  const haptics = useHaptics();
  const useTicks = haptics && hapticSupport() === 'switch';
  const options = efforts.map(id => ({ id, label: effortLabel(id) }));
  const index = Math.max(0, options.findIndex((option) => option.id === value));
  const current = options[index];
  if (!current) return null;
  const pct = (index / Math.max(1, options.length - 1)) * 100;

  return (
    <div className={`effort-slider${compact ? ' compact' : ''}`} data-testid="effort-slider"
      onKeyDown={(e) => { if (e.key === 'Escape') onClose?.(); }}>
      <div className="effort-slider-head">
        <div>
          <div className="effort-slider-label">Thinking effort</div>
          <div className="effort-description" id={description}>
            <span key={current.id}>{current.label} · {descriptions[current.id] ?? 'Model-specific reasoning level'}</span>
          </div>
        </div>
        {onClose && <TapButton type="button" className="effort-done" onClick={onClose}>Done</TapButton>}
      </div>
      {options.length > 1 && <>
      <div className="effort-track-wrap">
        <div className="effort-track-bg" aria-hidden="true">
          <div className="effort-track-fill" style={{ width: pct + '%' }} />
        </div>
        {options.map((option, i) => (
          <span key={option.id} aria-hidden="true"
            style={{ left: (i / (options.length - 1)) * 100 + '%' }}
            className={`effort-tick${i <= index ? ' active' : ''}`} />
        ))}
        <span className="effort-cursor" aria-hidden="true" style={{ left: pct + '%' }}><span key={current.id} /></span>
        <input
          type="range"
          className="effort-range-input"
          aria-label="Thinking effort level"
          aria-describedby={description}
          aria-valuetext={current.label}
          min={0}
          max={options.length - 1}
          step={1}
          value={index}
          onPointerDown={event => {
            if (!event.isPrimary || event.button !== 0) return;
            selecting.current = true;
            beginSelection();
          }}
          onPointerUp={finishDrag}
          onPointerCancel={finishDrag}
          onLostPointerCapture={finishDrag}
          onBlur={finishDrag}
          onChange={(e) => {
            const next = options[e.target.valueAsNumber].id;
            if (next !== value) {
              pulse('step');
              onChange(next);
            }
          }}
        />
        {useTicks && <TouchTicks efforts={efforts} index={index} onChange={onChange} />}
      </div>
      </>}
    </div>
  );
}

export function EffortLevelBars({ value, efforts }: { value: string; efforts: string[] }) {
  const index = value === 'off' || value === 'auto' ? 0 :
    Math.ceil(4 * (efforts.indexOf(value) + 1) / efforts.length);
  return (
    <span className="effort-mini-bars" aria-hidden="true">
      {[1, 2, 3, 4].map((lvl) => (
        <span
          key={lvl}
          className={`effort-mini-bar ${index >= lvl ? 'filled' : ''}`}
          style={{ height: `${5 + lvl * 2}px` }}
        />
      ))}
    </span>
  );
}
