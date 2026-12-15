import { useEffect, useState } from 'react';
import type { DaemonApiClient, WorkspaceEntry } from '../api/client';

interface DirectoryPickerModalProps {
  open: boolean;
  api: DaemonApiClient;
  initialPath?: string;
  onSelect: (dirPath: string) => void;
  onClose: () => void;
}

export function DirectoryPickerModal({
  open,
  api,
  initialPath = '',
  onSelect,
  onClose
}: DirectoryPickerModalProps) {
  const [cwd, setCwd] = useState(initialPath);
  const [entries, setEntries] = useState<WorkspaceEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [folderName, setFolderName] = useState('');

  const load = async (dirPath: string) => {
    setLoading(true);
    try {
      const res = await api.listFiles(dirPath);
      setEntries(res.entries);
    } catch {
      setEntries([]);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    setCwd(initialPath);
    void load(initialPath);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialPath]);

  useEffect(() => {
    if (!open) return;
    void load(cwd);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cwd]);

  if (!open) return null;

  const segments = cwd ? cwd.split('/') : [];

  const handleCreateFolder = async () => {
    const clean = folderName.trim().replace(/^\/+|\/+$/g, '');
    if (!clean) return;
    const nextPath = cwd ? `${cwd}/${clean}` : clean;
    await api.makeDirectory(nextPath);
    setFolderName('');
    setNewFolderOpen(false);
    setCwd(nextPath);
  };

  return (
    <div
      className="sheet-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Select project directory"
      onClick={onClose}
      style={{ zIndex: 60 }}
    >
      <div className="sheet-panel picker-panel" onClick={(e) => e.stopPropagation()} data-testid="directory-picker">
        <div className="sheet-header">
          <h2 className="sheet-title">Select Directory</h2>
          <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
            <button
              type="button"
              className="icon-btn"
              aria-label="New folder"
              onClick={() => setNewFolderOpen((v) => !v)}
            >
              <i className="ri-folder-add-line" aria-hidden="true" />
            </button>
            <button type="button" className="icon-btn" aria-label="Close picker" onClick={onClose}>
              <i className="ri-close-line" aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="breadcrumb-bar" aria-label="Directory path">
          <button
            type="button"
            className={`crumb-btn ${cwd === '' ? 'current' : ''}`}
            onClick={() => setCwd('')}
          >
            Workspace
          </button>
          {segments.map((seg, idx) => {
            const target = segments.slice(0, idx + 1).join('/');
            return (
              <span key={target} style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                <i className="ri-arrow-right-s-line" style={{ color: 'var(--text-tertiary)' }} aria-hidden="true" />
                <button
                  type="button"
                  className={`crumb-btn ${idx === segments.length - 1 ? 'current' : ''}`}
                  onClick={() => setCwd(target)}
                >
                  {seg}
                </button>
              </span>
            );
          })}
        </div>

        {newFolderOpen && (
          <form
            className="steer-inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              void handleCreateFolder();
            }}
          >
            <input
              className="steer-inline-input"
              value={folderName}
              onChange={(e) => setFolderName(e.target.value)}
              placeholder="Folder name..."
              aria-label="New folder name"
            />
            <button type="submit" className="action-pill accent">
              Create
            </button>
          </form>
        )}

        <div className="picker-list">
          {loading ? (
            <div className="muted-empty">Loading...</div>
          ) : entries.length === 0 ? (
            <div className="muted-empty">Empty folder</div>
          ) : (
            entries.map((entry) => (
              <button
                key={entry.path}
                type="button"
                className={`file-row ${entry.kind !== 'directory' ? 'file-row-muted' : ''}`}
                disabled={entry.kind !== 'directory'}
                data-testid={`picker-row-${entry.name}`}
                onClick={() => entry.kind === 'directory' && setCwd(entry.path)}
              >
                <i
                  className={`${entry.kind === 'directory' ? 'ri-folder-3-line' : 'ri-file-line'} file-row-icon`}
                  aria-hidden="true"
                />
                <span className="file-row-name">{entry.name}</span>
                {entry.kind === 'directory' && (
                  <i className="ri-arrow-right-s-line" style={{ color: 'var(--text-tertiary)' }} aria-hidden="true" />
                )}
              </button>
            ))
          )}
        </div>

        <div className="picker-footer">
          <span className="mono picker-selected-path">/{cwd || ''}</span>
          <button
            type="button"
            className="primary-btn"
            data-testid="confirm-directory-btn"
            onClick={() => onSelect(cwd)}
          >
            <i className="ri-check-line" aria-hidden="true" />
            <span>Select</span>
          </button>
        </div>
      </div>
    </div>
  );
}
