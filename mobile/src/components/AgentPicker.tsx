import { useId, useRef, useState } from 'react';
import { TapButton } from './TapButton';
import { hapticSupport, pulse } from '../utils/haptics';
import { isCodex, modelLabel, type ModelOption } from '../utils/formatError';

interface Props {
  model: string;
  models: ModelOption[];
  onChange: (model: string) => void;
  connected: boolean;
  compact?: boolean;
}

// WebKit provides its own tap feedback on switches. Use the same tappable
// controls as the rest of Milo for both the trigger and the options.
function TouchPicker({ model, models, onChange, compact, connected }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const id = useId();
  const label = models.find(m => m.id === model)?.label ?? modelLabel(model);
  const close = () => dialog.current?.close();
  return <>
    <TapButton className={compact ? 'select-pill-wrap agent-picker' : 'select-field model-trigger'}
      aria-label={compact ? 'Model' : 'Agent Model'} aria-describedby={id + '-value'}
      aria-haspopup="dialog" aria-expanded={open} aria-controls={id}
      onClick={() => {
        dialog.current?.showModal();
        setOpen(true);
        dialog.current?.querySelector<HTMLElement>('[aria-pressed="true"]:not(:disabled)')?.focus();
      }}>
      {compact && <i className={isCodex(model) ? 'ri-openai-fill' : 'ri-gemini-fill'} aria-hidden="true" />}
      <span id={id + '-value'}>{label}</span>
      <i className="ri-arrow-down-s-line" aria-hidden="true" />
    </TapButton>
    <dialog ref={dialog} id={id} className="model-dialog" aria-label="Choose model"
      onClose={() => setOpen(false)} onClick={event => {
        if (event.target === event.currentTarget) close();
      }}>
      <div className="model-dialog-body">
        <div className="sheet-header">
          <h2 className="sheet-title">Choose model</h2>
          <TapButton className="icon-btn" aria-label="Close model picker" onClick={close}>
            <i className="ri-close-line" aria-hidden="true" />
          </TapButton>
        </div>
        {[true, false].map(codex => {
          const provider = codex ? 'Codex' : 'Antigravity';
          const choices = models.filter(m => isCodex(m.id) === codex);
          const disabled = codex && !connected;
          if (!choices.length && !disabled) return null;
          return <div key={provider} role="group" aria-label={provider}>
            <div className="model-provider">{provider}{disabled && ' · Not connected'}</div>
            {choices.map(m => (
              <TapButton key={m.id} className="model-choice" disabled={disabled}
                quiet={model === m.id} aria-pressed={model === m.id} onClick={() => {
                  close();
                  if (model !== m.id) onChange(m.id);
                }}>
                <span>{m.label}</span>
                {model === m.id && <i className="ri-check-line" aria-hidden="true" />}
              </TapButton>
            ))}
          </div>;
        })}
      </div>
    </dialog>
  </>;
}

export function AgentPicker(props: Props) {
  const { model, models, onChange, compact, connected } = props;
  if (hapticSupport() === 'switch') return <TouchPicker {...props} />;
  const selected = models.find(m => m.id === model);
  const label = selected?.label ?? modelLabel(model);
  return (
    <div className={compact ? 'select-pill-wrap agent-picker' : 'select-field-wrap'}>
      {compact && <>
        <i className={isCodex(model) ? 'ri-openai-fill' : 'ri-gemini-fill'} aria-hidden="true" />
        <span>{label}</span>
      </>}
      <select
        aria-label={compact ? 'Model' : 'Agent Model'}
        id={compact ? undefined : 'settings-model-select'}
        className={compact ? 'select-pill' : 'select-field'}
        value={model}
        onPointerDown={e => { if (e.isPrimary && e.button === 0) pulse('step'); }}
        onKeyDown={e => {
          if (!e.repeat && (e.key === ' ' || e.key === 'F4' || (e.altKey && e.key === 'ArrowDown'))) pulse('step');
        }}
        onChange={e => {
          if (e.target.value === model) return;
          pulse('step');
          onChange(e.target.value);
        }}
      >
        {!selected && <option value={model} disabled>{label} · Unavailable</option>}
        {[true, false].map(codex => (
          <optgroup key={String(codex)} label={codex ? 'Codex' : 'Antigravity'}>
            {codex && !connected && <option disabled value="">Not connected</option>}
            {models.filter(m => isCodex(m.id) === codex).map(m => (
              <option key={m.id} value={m.id} disabled={codex && !connected}>{m.label}</option>
            ))}
          </optgroup>
        ))}
      </select>
      <i className={compact ? 'ri-arrow-down-s-line' : 'ri-arrow-down-s-line select-chevron'} aria-hidden="true" />
    </div>
  );
}
