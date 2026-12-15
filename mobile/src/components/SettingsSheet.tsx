import { TapButton } from './TapButton';
import { useState } from 'react';
import { hapticSupport, pulse, setHaptics, setSwitch, useHaptics } from '../utils/haptics';
import { isMiloNative, nativeOpenProfileImporter } from '../utils/nativeBridge';
import { PushSettings } from './PushSettings';
import type { DaemonApiClient, DaemonStatusResponse } from '../api/client';
import type { useModels } from '../useModels';
import { AgentPicker } from './AgentPicker';
import { EffortSlider } from './EffortSlider';

export type ThemePreference = 'system' | 'light' | 'dark';

interface SettingsSheetProps {
  open: boolean;
  onClose: () => void;
  status: DaemonStatusResponse | null;
  unlockKey: string;
  api: DaemonApiClient;
  liveSearch: boolean;
  onLiveSearch: (enabled: boolean) => void;
  selection: ReturnType<typeof useModels>;
  themePref: ThemePreference;
  onSaveUnlockKey: (key: string) => Promise<void>;
  onLockVault: () => Promise<void>;
  onChangeModel: (model: string) => void;
  onChangeTheme: (pref: ThemePreference) => void;
}

export function SettingsSheet({
  open,
  onClose,
  status,
  unlockKey,
  selection,
  api,
  liveSearch,
  onLiveSearch,
  themePref,
  onSaveUnlockKey,
  onLockVault,
  onChangeModel,
  onChangeTheme
}: SettingsSheetProps) {
  const haptics = useHaptics();
  const [draftKey, setDraftKey] = useState(unlockKey);

  if (!open) return null;
  const feedback = hapticSupport();
  const { model, models, efforts, effort, loading, stale, changeEffort, refresh } = selection;

  return (
    <div className="sheet-backdrop" role="dialog" aria-modal="true" aria-label="Agent and security settings" onClick={onClose}>
      <div className="sheet-panel" onClick={(e) => e.stopPropagation()} data-testid="settings-sheet">
        <div className="sheet-header">
          <h2 className="sheet-title">Settings</h2>
          <TapButton type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
            <i className="ri-close-line" aria-hidden="true" />
          </TapButton>
        </div>

        <div className="field-group">
          <div className="model-settings-head">
            <label className="field-label" htmlFor="settings-model-select">Agent Model</label>
            <button type="button" onClick={() => void refresh(true)} disabled={loading} aria-label="Refresh models">
              <i className={'ri-refresh-line' + (loading ? ' spin' : '')} aria-hidden="true" />
              {loading ? 'Updating…' : 'Refresh'}
            </button>
          </div>
          <AgentPicker models={models} model={model} onChange={onChangeModel} connected={!!status?.vault.codexConfigured} />
          <span className="agent-note" role="status">{stale.length
            ? 'Could not refresh ' + stale.map(s => s === 'codex' ? 'Codex' : 'Antigravity').join(' and ') + '. Retry when idle.'
            : 'Milo remembers thinking effort for each model.'}</span>
        </div>

        <div className="field-group">
          <EffortSlider value={effort} onChange={changeEffort} efforts={efforts} />
        </div>

        <div className="field-group">
          <label className="model-settings-head">
            <span className="field-label">Live web search</span>
            <input type="checkbox" ref={feedback === 'switch' && haptics ? setSwitch : undefined}
              key={feedback === 'switch' && haptics ? 'switch' : 'checkbox'}
              checked={liveSearch} onChange={e => {
                pulse('step');
                onLiveSearch(e.target.checked);
              }} />
          </label>
          <span className="agent-note">Allow Codex and Gemini to search public sources when needed. Search queries go to the provider.</span>
        </div>
        <PushSettings api={api} />
        <div className="field-group">
          <span className="field-label">Client Certificate</span>
          <div className="queue-item">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ fontWeight: 600 }}>{status?.client.cn ?? 'Not connected'}</span>
              <span className={`status-tag ${status?.vault.unlocked ? 'completed' : ''}`}>
                {status?.vault.unlocked ? 'Unlocked' : 'Locked'}
              </span>
            </div>
            {status?.client.fingerprint && (
              <span className="mono" style={{ fontSize: 'var(--text-xs)', color: 'var(--text-tertiary)' }}>
                {status.client.fingerprint.slice(0, 24)}...
              </span>
            )}
            {isMiloNative() && (
              <button
                type="button"
                className="secondary-btn"
                style={{ marginTop: 'var(--space-2)' }}
                onClick={() => nativeOpenProfileImporter()}
              >
                <i className="ri-shield-keyhole-line" aria-hidden="true" />
                <span>Update .mobileconfig Profile</span>
              </button>
            )}
          </div>
        </div>

        <div className="field-group">
          <label className="field-label" htmlFor="unlock-key-input">
            Certificate Unlock Key
          </label>
          <input
            id="unlock-key-input"
            type="password"
            className="field-input mono"
            value={draftKey}
            onChange={(e) => setDraftKey(e.target.value)}
            placeholder="Paste device unlock key"
          />
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 'var(--space-2)' }}>
            <button
              type="button"
              className="primary-btn"
              onClick={() => void onSaveUnlockKey(draftKey)}
            >
              <i className="ri-key-2-line" aria-hidden="true" />
              <span>Unlock</span>
            </button>
            <button
              type="button"
              className="secondary-btn"
              onClick={() => void onLockVault()}
            >
              <i className="ri-lock-line" aria-hidden="true" />
              <span>Lock</span>
            </button>
          </div>
        </div>

        <div className="field-group">
          <label className="model-settings-head">
            <span className="field-label">{feedback === 'switch' ? 'Tap haptics' : 'Haptics'}</span>
            <input type="checkbox" ref={feedback === 'switch' ? setSwitch : undefined} disabled={feedback === 'none'} checked={feedback !== 'none' && haptics} onChange={e => {
              setHaptics(e.target.checked);
              if (e.target.checked) pulse('step');
            }} />
          </label>
          <span className="agent-note">{feedback === 'switch'
            ? 'Feel taps on tabs, menus and effort levels. Hold the slider briefly before dragging for step feedback. Quick swipes may be silent.'
            : feedback === 'none' ? 'This browser does not support haptics.' : 'Feel taps, effort changes and response updates.'}</span>
          <span className="field-label">Theme</span>
          <div className="segmented">
            {(['system', 'light', 'dark'] as ThemePreference[]).map((pref) => (
              <TapButton
                key={pref}
                type="button"
                className={`segmented-btn ${themePref === pref ? 'active' : ''}`}
                quiet={themePref === pref}
                aria-pressed={themePref === pref}
                onClick={() => onChangeTheme(pref)}
              >
                {pref[0].toUpperCase() + pref.slice(1)}
              </TapButton>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
