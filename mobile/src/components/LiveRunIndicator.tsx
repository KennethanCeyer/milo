import { useEffect, useState } from 'react';
import type { TaskEventRecord, TaskStatus } from '../api/client';
import { formatDuration } from '../utils/fileLinks';
import { extractThoughtHeadline } from '../utils/taskStream';

interface LiveRunIndicatorProps {
  status: TaskStatus;
  startedAt: string | null;
  events: TaskEventRecord[];
  codex?: boolean;
}

function resolvePhase(events: TaskEventRecord[], codex: boolean): string {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev.type === 'tool_call' && typeof ev.payload.name === 'string') {
      const name = ev.payload.name;
      const args = ev.payload.args as Record<string, unknown> | undefined;
      if (typeof args?.command === 'string' && args.command.trim()) {
        const cmd = args.command.replace(/\s+/g, ' ').trim();
        return `Running ${name} · ${cmd.length > 36 ? cmd.slice(0, 35) + '…' : cmd}`;
      }
      if (name === 'wait_seconds' && typeof args?.seconds === 'number') {
        return `Waiting ${args.seconds}s`;
      }
      if (typeof args?.path === 'string' && args.path.trim()) {
        const short = args.path.split('/').pop() ?? args.path;
        return `Running ${name} · ${short}`;
      }
      return `Running ${name}`;
    }
    if (ev.type === 'tool_result') {
      return 'Processing result';
    }
    if (ev.type === 'content_delta') {
      return 'Writing response';
    }
    if (ev.type === 'thought_delta') {
      let thought = '';
      for (let j = i; j >= 0 && events[j].type === 'thought_delta'; j--) {
        const chunk = events[j].payload.text;
        if (typeof chunk === 'string') thought = chunk + thought;
      }
      const headline = extractThoughtHeadline(thought);
      if (headline) return headline;
      return codex ? 'Working' : 'Thinking';
    }
  }
  return 'Starting';
}

export function LiveRunIndicator({ status, startedAt, events, codex = false }: LiveRunIndicatorProps) {
  const [elapsedSec, setElapsedSec] = useState(0);

  useEffect(() => {
    if (status !== 'running') {
      setElapsedSec(0);
      return;
    }
    const startMs = startedAt ? Date.parse(startedAt) : Date.now();
    const update = () => {
      const diff = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
      setElapsedSec(diff);
    };
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [status, startedAt]);

  if (status === 'queued') {
    return (
      <span className="live-indicator queued" data-testid="live-indicator-queued">
        <i className="ri-time-line" aria-hidden="true" />
        <span>Queued</span>
      </span>
    );
  }

  if (status !== 'running') return null;

  const phase = resolvePhase(events, codex);

  return (
    <span className="live-indicator running" data-testid="live-indicator-running">
      <span className="live-dots" aria-hidden="true">
        <span />
        <span />
        <span />
      </span>
      <span className="live-phase-text" role="status">{phase}</span>
      <span className="mono live-elapsed">{formatDuration(elapsedSec)}</span>
    </span>
  );
}
