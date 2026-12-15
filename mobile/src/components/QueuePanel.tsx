import { useState } from 'react';
import type { TaskRecord } from '../api/client';
import { modelLabel } from '../utils/formatError';

interface QueuePanelProps {
  tasks: TaskRecord[];
  onReorder: (orderedIds: string[]) => Promise<void>;
  onSteer: (taskId: string, message: string) => Promise<void>;
  onDeleteOrCancel: (taskId: string) => Promise<void>;
  onInspectTask: (taskId: string) => void;
}

export function QueuePanel({
  tasks,
  onReorder,
  onSteer,
  onDeleteOrCancel,
  onInspectTask
}: QueuePanelProps) {
  const [steerOpenId, setSteerOpenId] = useState<string | null>(null);
  const [steerDraft, setSteerDraft] = useState('');

  const running = tasks.find((t) => t.status === 'running') ?? null;
  const queued = tasks
    .filter((t) => t.status === 'queued')
    .sort((a, b) => a.position - b.position);
  const finished = tasks.filter(
    (t) => t.status === 'completed' || t.status === 'failed' || t.status === 'cancelled'
  );

  const moveQueued = async (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= queued.length) return;
    const ids = queued.map((t) => t.id);
    const [moved] = ids.splice(index, 1);
    ids.splice(target, 0, moved);
    await onReorder(ids);
  };

  const submitSteer = async (taskId: string) => {
    const msg = steerDraft.trim();
    if (!msg) return;
    await onSteer(taskId, msg);
    setSteerDraft('');
    setSteerOpenId(null);
  };

  return (
    <div className="section-stack" data-testid="queue-panel">
      <div>
        <div className="section-header">
          <h2 className="section-title">Running</h2>
          <span className="status-tag">{running ? '1 active' : 'Idle'}</span>
        </div>
        {running ? (
          <div className="queue-item running" data-testid={`queue-item-${running.id}`}>
            <div className="queue-item-top">
              <button
                type="button"
                className="queue-item-title"
                style={{ textAlign: 'left' }}
                onClick={() => onInspectTask(running.id)}
              >
                {running.prompt}
              </button>
              <span className="status-tag running">{modelLabel(running.model)}</span>
            </div>
            <div className="queue-actions">
              <button
                type="button"
                className="action-pill accent"
                onClick={() => setSteerOpenId(steerOpenId === running.id ? null : running.id)}
              >
                <i className="ri-compass-3-line" aria-hidden="true" />
                <span>Steer</span>
              </button>
              <button
                type="button"
                className="action-pill danger"
                onClick={() => void onDeleteOrCancel(running.id)}
              >
                <i className="ri-stop-circle-line" aria-hidden="true" />
                <span>Cancel</span>
              </button>
            </div>
            {steerOpenId === running.id && (
              <form
                className="steer-inline-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void submitSteer(running.id);
                }}
              >
                <input
                  className="steer-inline-input"
                  value={steerDraft}
                  onChange={(e) => setSteerDraft(e.target.value)}
                  placeholder="Steer active task..."
                  aria-label="Steer active task"
                />
                <button type="submit" className="action-pill accent">
                  Send
                </button>
              </form>
            )}
          </div>
        ) : (
          <div className="queue-item">
            <span style={{ color: 'var(--text-tertiary)', fontSize: 'var(--text-sm)' }}>
              No task running
            </span>
          </div>
        )}
      </div>

      <div>
        <div className="section-header">
          <h2 className="section-title">Queued</h2>
          <span className="mono" style={{ fontSize: 'var(--text-xs)', color: 'var(--text-tertiary)' }}>
            {queued.length} pending
          </span>
        </div>
        {queued.length === 0 ? (
          <div className="queue-item">
            <span style={{ color: 'var(--text-tertiary)', fontSize: 'var(--text-sm)' }}>
              Queue empty
            </span>
          </div>
        ) : (
          <div className="queue-list">
            {queued.map((task, idx) => (
              <div key={task.id} className="queue-item" data-testid={`queue-item-${task.id}`}>
                <div className="queue-item-top">
                  <div className="queue-item-title">
                    <span className="queue-index">#{idx + 1}</span>
                    {task.prompt}
                  </div>
                </div>
                <div className="queue-actions">
                  <button
                    type="button"
                    className="action-pill"
                    aria-label="Move up"
                    disabled={idx === 0}
                    onClick={() => void moveQueued(idx, -1)}
                  >
                    <i className="ri-arrow-up-s-line" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="action-pill"
                    aria-label="Move down"
                    disabled={idx === queued.length - 1}
                    onClick={() => void moveQueued(idx, 1)}
                  >
                    <i className="ri-arrow-down-s-line" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="action-pill accent"
                    onClick={() => setSteerOpenId(steerOpenId === task.id ? null : task.id)}
                  >
                    <i className="ri-compass-3-line" aria-hidden="true" />
                    <span>Steer</span>
                  </button>
                  <button
                    type="button"
                    className="action-pill danger"
                    aria-label="Delete task"
                    onClick={() => void onDeleteOrCancel(task.id)}
                  >
                    <i className="ri-delete-bin-6-line" aria-hidden="true" />
                  </button>
                </div>
                {steerOpenId === task.id && (
                  <form
                    className="steer-inline-form"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void submitSteer(task.id);
                    }}
                  >
                    <input
                      className="steer-inline-input"
                      value={steerDraft}
                      onChange={(e) => setSteerDraft(e.target.value)}
                      placeholder="Attach steering note..."
                      aria-label="Attach steering note"
                    />
                    <button type="submit" className="action-pill accent">
                      Apply
                    </button>
                  </form>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {finished.length > 0 && (
        <div>
          <div className="section-header">
            <h2 className="section-title">Completed</h2>
            <span className="mono" style={{ fontSize: 'var(--text-xs)', color: 'var(--text-tertiary)' }}>
              {finished.length}
            </span>
          </div>
          <div className="queue-list">
            {finished.slice(0, 20).map((task) => (
              <div key={task.id} className="queue-item" data-testid={`queue-item-${task.id}`}>
                <div className="queue-item-top">
                  <button
                    type="button"
                    className="queue-item-title"
                    style={{ textAlign: 'left' }}
                    onClick={() => onInspectTask(task.id)}
                  >
                    {task.prompt}
                  </button>
                  <span className={`status-tag ${task.status}`}>{task.status}</span>
                </div>
                <div className="queue-actions">
                  <button
                    type="button"
                    className="action-pill"
                    onClick={() => onInspectTask(task.id)}
                  >
                    <i className="ri-eye-line" aria-hidden="true" />
                    <span>Open</span>
                  </button>
                  <button
                    type="button"
                    className="action-pill danger"
                    aria-label="Remove from history"
                    onClick={() => void onDeleteOrCancel(task.id)}
                  >
                    <i className="ri-delete-bin-6-line" aria-hidden="true" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
