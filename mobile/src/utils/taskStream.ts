import type { TaskEventRecord } from '../api/client';

export type ActivityStep = {
  id: number;
  kind: 'thought' | 'tool' | 'steering';
  text: string;
  toolName?: string;
  summary?: string;
  command?: string;
  cwd?: string;
  path?: string;
  output?: string;
  exitCode?: number | null;
  durationMs?: number;
  timedOut?: boolean;
  state?: 'pending' | 'done' | 'failed';
};

export function mergeEvents(existing: TaskEventRecord[] = [], incoming: TaskEventRecord[]) {
  if (!incoming.length) return existing;
  // Most batches are strictly newer. HTTP backfills and SSE reconnects can overlap.
  const last = existing.at(-1);
  if ((!last || last.seq < incoming[0].seq) && incoming.every((e, i) => !i || incoming[i - 1].seq < e.seq)) {
    return existing.concat(incoming);
  }
  const unique = new Map(existing.map((e) => [e.id, e]));
  for (const event of incoming) unique.set(event.id, event);
  if (unique.size === existing.length) return existing;
  return [...unique.values()].sort((a, b) => a.seq - b.seq || a.id - b.id);
}

export function extractThoughtHeadline(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  const boldMatches = Array.from(trimmed.matchAll(/\*\*([^*\n]{3,90})\*\*/g), (m) => m[1].trim());
  if (boldMatches.length > 0) {
    return boldMatches[boldMatches.length - 1];
  }
  const lines = trimmed
    .split(/\r?\n+/)
    .map((l) => l.replace(/^[-*#>\s]+/, '').trim())
    .filter((l) => l.length >= 4);
  const candidate = lines[lines.length - 1] ?? trimmed;
  return candidate.length > 72 ? candidate.slice(0, 71).trimEnd() + '…' : candidate;
}

function summarizeToolArgs(name: string, args?: Record<string, unknown>): {
  summary?: string;
  command?: string;
  cwd?: string;
  path?: string;
} {
  if (!args) return {};
  const command = typeof args.command === 'string' && args.command.trim() ? args.command.trim() : undefined;
  const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : undefined;
  const pathVal =
    typeof args.path === 'string' && args.path.trim()
      ? args.path.trim()
      : typeof args.repoPath === 'string' && args.repoPath.trim()
        ? args.repoPath.trim()
        : undefined;

  if (command) {
    const oneLine = command.replace(/\s+/g, ' ');
    return {
      command,
      cwd,
      summary: oneLine.length > 72 ? oneLine.slice(0, 71) + '…' : oneLine
    };
  }
  if (name === 'wait_seconds') {
    const secs = typeof args.seconds === 'number' ? `${args.seconds}s` : '';
    const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : '';
    return { summary: [secs, reason].filter(Boolean).join(' · ') || undefined };
  }
  if (typeof args.jobId === 'string' && args.jobId.trim()) {
    return { summary: args.jobId.trim() };
  }
  if (typeof args.query === 'string' && args.query.trim()) {
    return { summary: args.query.trim() };
  }
  if (pathVal) {
    return { path: pathVal, summary: pathVal };
  }
  return {};
}

function extractToolOutput(result?: Record<string, unknown>): {
  output?: string;
  exitCode?: number | null;
  durationMs?: number;
  timedOut?: boolean;
} {
  if (!result) return {};
  const exitCode = typeof result.exitCode === 'number' ? result.exitCode : undefined;
  const durationMs = typeof result.durationMs === 'number' ? result.durationMs : undefined;
  const timedOut = result.timedOut === true ? true : undefined;

  const job = result.job && typeof result.job === 'object' ? (result.job as Record<string, unknown>) : undefined;
  const sections: string[] = [];
  if (job) {
    const meta = [
      typeof job.id === 'string' ? job.id : '',
      typeof job.status === 'string' ? job.status : '',
      typeof job.elapsedSec === 'number' ? `${job.elapsedSec}s` : '',
      typeof job.exitCode === 'number' ? `exit ${job.exitCode}` : ''
    ].filter(Boolean).join(' · ');
    if (meta) sections.push(meta);
    if (typeof job.tail === 'string' && job.tail.trim()) sections.push(job.tail.trim());
  }
  if (typeof result.stdout === 'string' && result.stdout.trim()) {
    sections.push(result.stdout.trim());
  }
  if (typeof result.stderr === 'string' && result.stderr.trim()) {
    sections.push(result.stderr.trim());
  }
  if (typeof result.prUrl === 'string' && result.prUrl.trim()) {
    sections.push(result.prUrl.trim());
  }
  if (typeof result.error === 'string' && result.error.trim() && !sections.some((s) => s.includes(result.error as string))) {
    sections.push(result.error.trim());
  }
  const combined = sections.join('\n').trim();
  const output = combined ? (combined.length > 2400 ? '…\n' + combined.slice(-2400) : combined) : undefined;
  return { output, exitCode, durationMs, timedOut };
}

export function summarizeEvents(events: TaskEventRecord[]) {
  const steps: ActivityStep[] = [];
  const tools = new Map<string, ActivityStep[]>();
  let content = '';
  const sources = new Map<string, string>();
  let thought: ActivityStep | undefined;

  for (const { id, type, payload } of events) {
    if (type === 'thought_delta' && typeof payload.text === 'string') {
      if (!thought) {
        thought = { id, kind: 'thought', text: '' };
        steps.push(thought);
      }
      thought.text += payload.text;
      continue;
    }
    if (type === 'file_ref') continue;
    thought = undefined;
    if (type === 'content_delta' && typeof payload.text === 'string') {
      content += payload.text;
    } else if (type === 'tool_call' && typeof payload.name === 'string') {
      const args = payload.args as Record<string, unknown> | undefined;
      const meta = summarizeToolArgs(payload.name, args);
      const step: ActivityStep = {
        id,
        kind: 'tool',
        toolName: payload.name,
        text: payload.name.replaceAll('_', ' '),
        state: 'pending',
        ...meta
      };
      steps.push(step);
      const calls = tools.get(payload.name) ?? [];
      calls.push(step);
      tools.set(payload.name, calls);
    } else if (type === 'tool_result' && typeof payload.name === 'string') {
      const call = tools.get(payload.name)?.shift();
      const result = payload.result as Record<string, unknown> | undefined;
      if (payload.name === 'Google Search' && Array.isArray(result?.sources)) {
        for (const src of result.sources) {
          if (typeof src?.url === 'string' && /^https:\/\//i.test(src.url) && typeof src.title === 'string')
            sources.set(src.url, src.title);
        }
      }
      if (call) {
        call.state = result?.ok === false || result?.status === 'failed' || result?.error ? 'failed' : 'done';
        const out = extractToolOutput(result);
        if (out.output) call.output = out.output;
        if (out.exitCode !== undefined) call.exitCode = out.exitCode;
        if (out.durationMs !== undefined) call.durationMs = out.durationMs;
        if (out.timedOut) call.timedOut = true;
      }
    } else if (type === 'steering') {
      if (typeof payload.content === 'string') {
        steps.push({ id, kind: 'steering', text: payload.content, state: 'pending' });
      } else if (payload.status === 'applied' && Array.isArray(payload.items)) {
        for (const message of payload.items) {
          const note = steps.find((s) => s.kind === 'steering' && s.state === 'pending' && s.text === message);
          if (note) note.state = 'done';
        }
      }
    }
  }
  return { content, sources: Array.from(sources), steps: steps.filter((step) => step.text.trim()) };
}
