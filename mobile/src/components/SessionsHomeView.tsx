import { TapButton } from './TapButton';
import type { ProjectRecord, SessionRecord } from '../api/client';

interface SessionsHomeViewProps {
  projects: ProjectRecord[];
  sessions: SessionRecord[];
  onOpenSession: (sessionId: string) => void;
  onNewSession: (projectId?: string) => void;
  onDeleteSession: (sessionId: string) => Promise<void>;
  onDeleteProject: (projectId: string) => Promise<void>;
}

export function SessionsHomeView({
  projects,
  sessions,
  onOpenSession,
  onNewSession,
  onDeleteSession,
  onDeleteProject
}: SessionsHomeViewProps) {
  if (projects.length === 0) {
    return (
      <div className="empty-state" data-testid="sessions-empty">
        <i className="ri-folder-add-line empty-state-icon" aria-hidden="true" />
        <h1 className="empty-state-title">Milo</h1>
        <p className="empty-state-sub">Select a workspace directory to create your first project.</p>
        <TapButton
          type="button"
          className="primary-btn"
          style={{ marginTop: 'var(--space-3)' }}
          data-testid="empty-new-session-btn"
          onClick={() => onNewSession()}
        >
          <i className="ri-add-line" aria-hidden="true" />
          <span>New Project & Session</span>
        </TapButton>
      </div>
    );
  }

  return (
    <div className="section-stack" data-testid="sessions-home">
      {projects.map((project) => {
        const groupSessions = sessions.filter((s) => s.projectId === project.id);
        return (
          <section key={project.id} className="project-group" data-testid={`project-group-${project.id}`}>
            <div className="project-group-header">
              <div className="project-group-title-wrap">
                <i className="ri-folder-3-line project-group-icon" aria-hidden="true" />
                <div className="project-group-meta">
                  <h2 className="project-group-name">{project.name}</h2>
                  <span className="mono project-group-dir">/{project.directory}</span>
                </div>
              </div>
              <div className="project-group-actions">
                <TapButton
                  type="button"
                  className="icon-btn"
                  aria-label={`New session in ${project.name}`}
                  onClick={() => onNewSession(project.id)}
                >
                  <i className="ri-add-line" aria-hidden="true" />
                </TapButton>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`Delete project ${project.name}`}
                  onClick={() => void onDeleteProject(project.id)}
                >
                  <i className="ri-delete-bin-6-line" aria-hidden="true" />
                </button>
              </div>
            </div>

            {groupSessions.length === 0 ? (
              <TapButton
                type="button"
                className="session-empty-row"
                onClick={() => onNewSession(project.id)}
              >
                <i className="ri-add-line" aria-hidden="true" />
                <span>Start a session</span>
              </TapButton>
            ) : (
              <div className="session-list">
                {groupSessions.map((ses) => {
                  const activeCount = ses.runningCount + ses.queuedCount;
                  return (
                    <div key={ses.id} className="session-row" data-testid={`session-row-${ses.id}`}>
                      <TapButton
                        type="button"
                        className="session-row-main"
                        onClick={() => onOpenSession(ses.id)}
                      >
                        <div className="session-row-top">
                          <span className="session-row-title">{ses.title}</span>
                          {ses.runningCount > 0 ? (
                            <span className="status-tag running">Running</span>
                          ) : ses.queuedCount > 0 ? (
                            <span className="status-tag mono">{ses.queuedCount} queued</span>
                          ) : null}
                        </div>
                        <span className="mono session-row-sub">
                          {ses.taskCount} {ses.taskCount === 1 ? 'turn' : 'turns'}
                          {activeCount > 0 ? ` · ${activeCount} active` : ''}
                        </span>
                      </TapButton>
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={`Delete session ${ses.title}`}
                        onClick={() => void onDeleteSession(ses.id)}
                      >
                        <i className="ri-delete-bin-6-line" aria-hidden="true" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}
