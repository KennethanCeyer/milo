import type { AriaAttributes, CSSProperties, ReactNode } from 'react';
import { hapticSupport, pulse, setSwitch, useHaptics } from '../utils/haptics';

type Props = AriaAttributes & {
  type?: 'button';
  children: ReactNode;
  className?: string;
  style?: CSSProperties;
  disabled?: boolean;
  quiet?: boolean;
  onClick: () => void;
};

// Use the real switch activation on touch WebKit. The old screen can unmount
// on activation, so run the action after the switch receives the tap.
export function TapButton({ onClick, quiet, disabled, type = 'button', children, ...props }: Props) {
  const enabled = useHaptics();
  const feedback = enabled && !disabled && !quiet;
  if (feedback && hapticSupport() === 'switch') {
    return (
      <span {...props} role="button" tabIndex={0} data-tap-control=""
        onKeyDown={event => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          if (!event.repeat) onClick();
        }}
        onClick={event => {
          // Keyboard/assistive activation can target the button itself.
          if (!(event.target as Element).closest('label')) onClick();
        }}>
        {children}
        <label aria-hidden="true" className="tap-target">
          <input type="checkbox" tabIndex={-1} ref={setSwitch} onChange={() => onClick()} />
        </label>
      </span>
    );
  }
  return (
    <button {...props} type={type} disabled={disabled}
      onClick={() => {
        if (feedback) pulse('step');
        onClick();
      }}>
      {children}
    </button>
  );
}
