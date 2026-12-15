import { TapButton } from './TapButton';
import { useEffect, useState } from 'react';
import type { DaemonApiClient, ProjectRecord } from '../api/client';
import { DirectoryPickerModal } from './DirectoryPickerModal';

interface NewSessionSheetProps {
  open: boolean;
  api: DaemonApiClient;
  projects: ProjectRecord[];
  initialProjectId?: string | null;
  onCreateProject: (name: string, directory: string) => Promise<ProjectRecord>;
  onCreateSession: (projectId: string, title?: string) => Promise<void>;
  onClose: () => void;
}

export function NewSessionSheet({
  open,
  api,
  projects,
  initialProjectId,
  onCreateProject,
  onCreateSession,
  onClose
}: NewSessionSheetProps) {
  const [selectedProjectId, setSelectedProjectId] = useState<string>('');
  const [sessionTitle, setSessionTitle] = useState('');
  const [creatingProject, setCreatingProject] = useState(false);
  const [projectName, setProjectName] = useState('');
  const [projectDir, setProjectDir] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setSessionTitle('');
    setProjectName('');
    setProjectDir(null);
    if (initialProjectId && projects.some((p) => p.id === initialProjectId)) {
      setSelectedProjectId(initialProjectId);
      setCreatingProject(false);
    } else if (projects.length > 0) {
      setSelectedProjectId(projects[0].id);
      setCreatingProject(false);
    } else {
      setSelectedProjectId('');
      setCreatingProject(true);
    }
    // Initialize selection only when sheet opens (not when projects updates after inline creation)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialProjectId]);

  if (!open) return null;

  const handleSaveProject = async () => {
    if (!projectName.trim() || projectDir === null) return;
    setSubmitting(true);
    try {
      const created = await onCreateProject(projectName.trim(), projectDir);
      setSelectedProjectId(created.id);
      setCreatingProject(false);
      setProjectName('');
      setProjectDir(null);
    } finally {
      setSubmitting(false);
    }
  };

  const handleStartSession = async () => {
    if (!selectedProjectId) return;
    setSubmitting(true);
    try {
      await onCreateSession(selectedProjectId, sessionTitle.trim() || undefined);
      onClose();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <div
        className="sheet-backdrop"
        role="dialog"
        aria-modal="true"
        aria-label="New session"
        onClick={onClose}
      >
        <div className="sheet-panel" onClick={(e) => e.stopPropagation()} data-testid="new-session-sheet">
          <div className="sheet-header">
            <h2 className="sheet-title">{creatingProject ? 'New Project' : 'New Session'}</h2>
            <TapButton type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
              <i className="ri-close-line" aria-hidden="true" />
            </TapButton>
          </div>

          {creatingProject ? (
            <>
              <div className="field-group">
                <label className="field-label" htmlFor="project-name-input">
                  Project Name
                </label>
                <input
                  id="project-name-input"
                  className="field-input"
                  value={projectName}
                  onChange={(e) => setProjectName(e.target.value)}
                  placeholder="e.g. Backend API"
                />
              </div>

              <div className="field-group">
                <span className="field-label">Project Directory</span>
                <TapButton
                  type="button"
                  className="dir-select-trigger"
                  data-testid="open-dir-picker-btn"
                  onClick={() => setPickerOpen(true)}
                >
                  <i className="ri-folder-3-line" aria-hidden="true" />
                  <span className="mono" style={{ flex: 1, textAlign: 'left', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {projectDir === null ? 'Choose from explorer...' : `/${projectDir}`}
                  </span>
                  <i className="ri-arrow-right-s-line" aria-hidden="true" />
                </TapButton>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: projects.length > 0 ? '1fr 1fr' : '1fr', gap: 'var(--space-2)' }}>
                {projects.length > 0 && (
                  <button
                    type="button"
                    className="secondary-btn"
                    onClick={() => setCreatingProject(false)}
                  >
                    Back
                  </button>
                )}
                <button
                  type="button"
                  className="primary-btn"
                  data-testid="create-project-btn"
                  disabled={!projectName.trim() || projectDir === null || submitting}
                  onClick={() => void handleSaveProject()}
                >
                  Create Project
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="field-group">
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <span className="field-label">Project</span>
                  <TapButton
                    type="button"
                    className="inline-text-btn"
                    data-testid="add-project-inline-btn"
                    onClick={() => setCreatingProject(true)}
                  >
                    <i className="ri-add-line" aria-hidden="true" />
                    <span>New Project</span>
                  </TapButton>
                </div>

                <div className="project-option-list">
                  {projects.map((proj) => (
                    <TapButton
                      key={proj.id}
                      type="button"
                      className={`project-option ${selectedProjectId === proj.id ? 'selected' : ''}`}
                      data-testid={`select-project-${proj.id}`}
                      quiet={selectedProjectId === proj.id}
                      aria-pressed={selectedProjectId === proj.id}
                      onClick={() => setSelectedProjectId(proj.id)}
                    >
                      <i className="ri-folder-3-line" aria-hidden="true" />
                      <div className="project-option-text">
                        <span className="project-option-name">{proj.name}</span>
                        <span className="mono project-option-dir">/{proj.directory}</span>
                      </div>
                      {selectedProjectId === proj.id && (
                        <i className="ri-check-line" aria-hidden="true" />
                      )}
                    </TapButton>
                  ))}
                </div>
              </div>

              <div className="field-group">
                <label className="field-label" htmlFor="session-title-input">
                  Session Title (Optional)
                </label>
                <input
                  id="session-title-input"
                  className="field-input"
                  value={sessionTitle}
                  onChange={(e) => setSessionTitle(e.target.value)}
                  placeholder="Auto-named from first prompt"
                />
              </div>

              <TapButton
                type="button"
                className="primary-btn"
                data-testid="start-session-btn"
                disabled={!selectedProjectId || submitting}
                onClick={() => void handleStartSession()}
              >
                Start Session
              </TapButton>
            </>
          )}
        </div>
      </div>

      <DirectoryPickerModal
        open={pickerOpen}
        api={api}
        initialPath={projectDir ?? ''}
        onSelect={(dir) => {
          setProjectDir(dir);
          if (!projectName.trim() && dir) {
            const leaf = dir.split('/').pop() ?? '';
            if (leaf) setProjectName(leaf);
          }
          setPickerOpen(false);
        }}
        onClose={() => setPickerOpen(false)}
      />
    </>
  );
}
