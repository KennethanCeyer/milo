import { TapButton } from './TapButton';
import type { TaskRecord } from '../api/client';
import { QueuePanel } from './QueuePanel';

interface InlineQueueSheetProps {
  open: boolean;
  tasks: TaskRecord[];
  onReorder: (orderedIds: string[]) => Promise<void>;
  onSteer: (taskId: string, message: string) => Promise<void>;
  onDeleteOrCancel: (taskId: string) => Promise<void>;
  onClose: () => void;
}

export function InlineQueueSheet({
  open,
  tasks,
  onReorder,
  onSteer,
  onDeleteOrCancel,
  onClose
}: InlineQueueSheetProps) {
  if (!open) return null;

  return (
    <div
      className="sheet-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Session queue"
      onClick={onClose}
    >
      <div className="sheet-panel" onClick={(e) => e.stopPropagation()} data-testid="inline-queue-sheet">
        <div className="sheet-header">
          <h2 className="sheet-title">Queue</h2>
          <TapButton type="button" className="icon-btn" aria-label="Close queue" onClick={onClose}>
            <i className="ri-close-line" aria-hidden="true" />
          </TapButton>
        </div>

        <QueuePanel
          tasks={tasks}
          onReorder={onReorder}
          onSteer={onSteer}
          onDeleteOrCancel={onDeleteOrCancel}
          onInspectTask={() => onClose()}
        />
      </div>
    </div>
  );
}
