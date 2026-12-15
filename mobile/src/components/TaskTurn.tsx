import { WorkspaceImage } from './Attachments';
import { memo, useMemo } from 'react';
import type { TaskRecord, TaskEventRecord } from '../api/client';
import { effortLabel, isCodex, modelLabel } from '../utils/formatError';
import { formatDuration } from '../utils/fileLinks';
import { summarizeEvents } from '../utils/taskStream';
import { ErrorCard } from './ErrorCard';
import { RichMessage } from './RichMessage';
import { ThinkFoldView } from './ThinkFoldView';

interface TurnProps {
  task: TaskRecord;
  events?: TaskEventRecord[];
  onOpenFile: (path: string) => void;
  onReuse: (task: TaskRecord) => void;
  onRetry?: (task: TaskRecord) => void;
  onToast: (text: string) => void;
  sending: boolean;
}

const empty: TaskEventRecord[] = [];

export const TaskTurn = memo(function TaskTurn({ task, events, onOpenFile, onReuse, onRetry, onToast, sending }: TurnProps) {
  const { content, steps, sources } = useMemo(() => summarizeEvents(events ?? empty), [events]);
  const running = task.status === 'running';
  const finished = !running && task.status !== 'queued';
  const codex = isCodex(task.model);
  const emptyCompleted = task.status === 'completed' && !content.trim() && events !== undefined;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(content);
      onToast('Response copied');
    } catch { onToast('Clipboard unavailable'); }
  };

  return (
    <article className="task-turn" data-testid={`task-turn-${task.id}`}>
      <div className="prompt-row">
        <div className="prompt-bubble">
          {task.attachments?.map(file => file.mime.startsWith('image/')
            ? <WorkspaceImage key={file.path} path={file.path} label={file.name} open={onOpenFile} />
            : <button className="file-link-chip" type="button" key={file.path} onClick={() => onOpenFile(file.path)}>
                <i className="ri-attachment-line" />{file.name}
              </button>)}
          {task.prompt}
        </div>
      </div>
      <div className="response-meta">
        <i className={codex ? 'ri-openai-fill' : 'ri-gemini-fill'} aria-hidden="true" />
        <strong>{codex ? 'Codex' : 'Antigravity'}</strong>
        {task.model !== 'codex' && <span>{modelLabel(task.model)}</span>}
        {task.effort && <span>{effortLabel(task.effort)}</span>}
        {task.status === 'completed' && !steps.length && task.startedAt && task.completedAt && (
          <span className="mono">{formatDuration((Date.parse(task.completedAt) - Date.parse(task.startedAt)) / 1000)}</span>
        )}
        {task.status === 'completed' && <span className="status-tag completed">Done</span>}
        {task.status === 'cancelled' && <span>Stopped</span>}
        {task.status === 'failed' && <span className="status-tag failed">Failed</span>}
      </div>
      <ThinkFoldView task={task} events={events ?? empty} steps={steps} onOpenFile={onOpenFile} onToast={onToast} />
      {content && (
        <div className={running ? 'streaming-answer' : undefined} aria-busy={running}>
          <RichMessage content={content} onOpenFile={onOpenFile} />
        </div>
      )}
      {emptyCompleted && (
        <div className="empty-answer-notice" data-testid="empty-answer-notice">
          <i className="ri-information-line" aria-hidden="true" />
          <span>No response text was returned.</span>
        </div>
      )}
      {!!sources.length && <div className="search-sources">
        {sources.map(([url, title]) => <a key={url} href={url} target="_blank" rel="noopener noreferrer">
          <i className="ri-global-line" aria-hidden="true" /> {title}
        </a>)}
      </div>}
      {task.error && task.status !== 'cancelled' && (
        <ErrorCard
          error={task.error}
          onRetry={onRetry ? () => onRetry(task) : undefined}
          retrying={sending}
        />
      )}
      {finished && (
        <div className="answer-actions">
          {content && (
            <button type="button" aria-label="Copy response" onClick={copy}>
              <i className="ri-file-copy-line" aria-hidden="true" />Copy
            </button>
          )}
          {(task.status === 'failed' || emptyCompleted) && onRetry && (
            <button type="button" onClick={() => onRetry(task)} disabled={sending}>
              <i className="ri-refresh-line" aria-hidden="true" />
              Retry now
            </button>
          )}
          <button type="button" onClick={() => onReuse(task)} disabled={sending}>
            <i className="ri-edit-line" aria-hidden="true" />
            {task.status === 'completed' ? 'Reuse prompt' : 'Edit & retry'}
          </button>
        </div>
      )}
    </article>
  );
});
