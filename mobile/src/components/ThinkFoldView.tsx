import { TapButton } from './TapButton';
import { isCodex } from '../utils/formatError';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { TaskEventRecord, TaskRecord } from '../api/client';
import type { ActivityStep } from '../utils/taskStream';
import { formatDuration } from '../utils/fileLinks';
import { LiveRunIndicator } from './LiveRunIndicator';

interface ThinkFoldViewProps {
  task: TaskRecord;
  events: TaskEventRecord[];
  steps: ActivityStep[];
  onOpenFile: (path: string) => void;
  onToast?: (msg: string) => void;
}

function stepIcon(step: ActivityStep): string {
  if (step.kind === 'steering') return 'ri-compass-3-line';
  if (step.kind !== 'tool') return 'ri-lightbulb-line';
  const name = step.toolName ?? step.text;
  if (/^(Google )?Search$/i.test(name)) return 'ri-global-line';
  if (name === 'start_background_job' || name === 'check_background_job' || name === 'list_background_jobs') return 'ri-cpu-line';
  if (name === 'stop_background_job') return 'ri-stop-circle-line';
  if (name === 'wait_seconds') return 'ri-timer-line';
  if (name === 'read_file' || name === 'write_file' || name === 'edit_file' || name === 'list_files' || name === 'search_files') {
    return 'ri-file-code-line';
  }
  if (name === 'git_pull' || name === 'git_create_pr') return 'ri-git-branch-line';
  return 'ri-terminal-box-line';
}

function Step({ step, codex, running, onOpenFile, onToast }: {
  step: ActivityStep;
  codex: boolean;
  running: boolean;
  onOpenFile: ThinkFoldViewProps['onOpenFile'];
  onToast?: (msg: string) => void;
}) {
  const [detailOpen, setDetailOpen] = useState(false);
  const title = step.kind === 'tool' ? step.text
    : step.kind === 'steering' ? 'Your instruction'
    : codex ? 'Progress update' : 'Thought summary';
  const icon = stepIcon(step);
  const state = step.state === 'failed'
    ? (step.timedOut ? 'Timeout' : typeof step.exitCode === 'number' ? `Exit ${step.exitCode}` : 'Failed')
    : step.state === 'done'
      ? (step.kind === 'steering' ? 'Applied' : step.durationMs !== undefined ? formatDuration(step.durationMs / 1000) : 'Done')
      : running ? (step.kind === 'steering' ? 'Waiting' : 'Running') : 'Unconfirmed';

  const hasDetail = Boolean(step.command || step.output);
  const copyCommand = async () => {
    if (!step.command) return;
    try {
      await navigator.clipboard.writeText(step.command);
      onToast?.('Command copied');
    } catch {
      onToast?.('Clipboard unavailable');
    }
  };

  return (
    <li className="activity-step">
      <i className={icon} aria-hidden="true" />
      <div className="activity-step-content">
        {hasDetail ? (
          <button
            type="button"
            className="activity-step-toggle"
            aria-expanded={detailOpen}
            onClick={() => setDetailOpen((prev) => !prev)}
          >
            <div className="activity-title">
              <strong>{title}</strong>
              <span className={`activity-state ${step.state ?? ''}`}>
                <span className="mono">{state}</span>
                <i className={`ri-arrow-down-s-line think-chevron ${detailOpen ? 'open' : ''}`} aria-hidden="true" />
              </span>
            </div>
            {step.summary && (
              <span className="activity-cmd-preview mono">{step.summary}</span>
            )}
          </button>
        ) : (
          <>
            <div className="activity-title">
              <strong>{title}</strong>
              {step.state && <span className={step.state}>{state}</span>}
            </div>
            {step.kind !== 'tool' && <p>{step.text.trim()}</p>}
            {step.kind === 'tool' && step.summary && !step.path && (
              <p className="activity-cmd-preview mono">{step.summary}</p>
            )}
          </>
        )}

        {step.path && (
          <button className="activity-path mono" type="button" onClick={() => onOpenFile(step.path!)}>
            {step.path} <i className="ri-arrow-right-up-line" aria-hidden="true" />
          </button>
        )}

        {detailOpen && hasDetail && (
          <div className="activity-detail" data-testid={`activity-detail-${step.id}`}>
            {step.command && (
              <div className="activity-cmd-box">
                <div className="activity-cmd-bar">
                  <span className="mono">{step.cwd ? step.cwd : 'workspace'}</span>
                  <button type="button" className="activity-copy-btn" aria-label="Copy command" onClick={() => void copyCommand()}>
                    <i className="ri-file-copy-line" aria-hidden="true" />
                  </button>
                </div>
                <pre className="mono">$ {step.command}</pre>
              </div>
            )}
            {step.output && (
              <pre className="activity-output mono">{step.output}</pre>
            )}
          </div>
        )}
      </div>
    </li>
  );
}

export function ThinkFoldView({ task, events, steps, onOpenFile, onToast }: ThinkFoldViewProps) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const logRef = useRef<HTMLOListElement>(null);
  const foldRef = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const running = task.status === 'running';
  const codex = isCodex(task.model);
  const hasSteps = steps.length > 0;

  useLayoutEffect(() => {
    if (open) foldRef.current?.scrollIntoView({ block: 'nearest' });
  }, [open]);

  useLayoutEffect(() => {
    const log = logRef.current;
    if (log && follow.current && running) log.scrollTop = log.scrollHeight;
  }, [steps, open, running]);

  const live = <LiveRunIndicator status={task.status} startedAt={task.startedAt} events={events} codex={codex} />;
  if (!hasSteps) return live;
  const seconds = task.startedAt && task.completedAt
    ? (Date.parse(task.completedAt) - Date.parse(task.startedAt)) / 1000 : null;
  const failed = steps.filter((step) => step.state === 'failed').length;
  return (
    <div className="think-fold" ref={foldRef} data-testid="think-fold">
      <TapButton
        type="button"
        className="think-toggle"
        aria-expanded={open}
        aria-controls={open ? bodyId : undefined}
        onClick={() => {
          follow.current = running;
          setOpen((prev) => !prev);
        }}
      >
        {running || task.status === 'queued' ? live : (
          <span className="activity-label">
            <i className="ri-route-line" aria-hidden="true" />
            {steps.length === 1 && steps[0].kind === 'thought' && !codex ? 'Thought summary' : 'Activity'}
          </span>
        )}
        <span className="activity-count">
          {steps.length} {steps.length === 1 ? 'step' : 'steps'}
          {failed > 0 && <span className="failed"> · {failed} failed</span>}
          {!running && seconds !== null && <span className="mono"> · {formatDuration(seconds)}</span>}
        </span>
        <i className={`ri-arrow-down-s-line think-chevron ${open ? 'open' : ''}`} aria-hidden="true" />
      </TapButton>
      {open && (
        <ol className="think-body" id={bodyId} data-testid="think-body" ref={logRef}
          tabIndex={0} aria-label="Activity history"
          onScroll={({ currentTarget: el }) => {
            follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 20;
          }}>
          {steps.map((step) => (
            <Step key={step.id} step={step} codex={codex} running={running} onOpenFile={onOpenFile} onToast={onToast} />
          ))}
        </ol>
      )}
    </div>
  );
}
