import { TapButton } from './components/TapButton';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  bootstrapPairFromHash,
  DaemonApiClient,
  type DaemonStatusResponse,
  type ProjectRecord,
  type SessionRecord,
  type TaskRecord,
  type TaskStatus
} from './api/client';
import { DraftFiles, encodeFiles, maxBytes } from './components/Attachments';
import { TaskTurn } from './components/TaskTurn';
import { useTaskEvents } from './useTaskEvents';
import { AgentPicker } from './components/AgentPicker';
import { EffortLevelBars, EffortSlider } from './components/EffortSlider';
import { ExplorerView } from './components/ExplorerView';
import { InlineQueueSheet } from './components/InlineQueueSheet';
import { NewSessionSheet } from './components/NewSessionSheet';
import { SessionsHomeView } from './components/SessionsHomeView';
import { SettingsSheet, type ThemePreference } from './components/SettingsSheet';
import { effortLabel, isCodex, modelLabel, formatErrorMessage } from './utils/formatError';
import { nativeNotifyCompletion, nativeSetTheme, nativeSyncTasks } from './utils/nativeBridge';
import { useModels } from './useModels';

const STATUS_RANK: Record<TaskStatus, number> = {
  queued: 0,
  running: 1,
  completed: 2,
  failed: 2,
  cancelled: 2
};

type TabKey = 'sessions' | 'files';

interface AppProps {
  apiClient?: DaemonApiClient;
}

const THEME_STORAGE_KEY = 'milo_theme_pref_v1';

function resolveTheme(pref: ThemePreference): 'light' | 'dark' {
  if (pref !== 'system') return pref;
  if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: light)').matches) {
    return 'light';
  }
  return 'dark';
}

export function App({ apiClient }: AppProps) {
  const api = useMemo(() => {
    if (apiClient) return apiClient;
    bootstrapPairFromHash();
    return new DaemonApiClient();
  }, [apiClient]);

  const [tab, setTab] = useState<TabKey>('sessions');
  const [themePref, setThemePref] = useState<ThemePreference>(() => {
    const saved = localStorage.getItem(THEME_STORAGE_KEY) as ThemePreference | null;
    return saved === 'light' || saved === 'dark' || saved === 'system' ? saved : 'system';
  });
  const effectiveTheme = resolveTheme(themePref);

  const [liveSearch, setLiveSearch] = useState(() => localStorage.getItem('milo_live_search') === 'on');
  const selection = useModels(api);
  const { model, models, current, effort, efforts, changeEffort, reuse } = selection;
  const [status, setStatus] = useState<DaemonStatusResponse | null>(null);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(() =>
    /^#session=(ses_[a-z0-9_-]+)$/i.exec(window.location.hash)?.[1] ?? null);

  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [connected, setConnected] = useState<boolean | null>(null);
  const lastStreamAt = useRef(0);
  const queueRevision = useRef(0);
  const sessionTasks = useMemo(() => activeSessionId
    ? tasks.filter((t) => t.sessionId === activeSessionId) : [], [tasks, activeSessionId]);
  const { events, receive, reconcile } = useTaskEvents(api, sessionTasks);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const composerText = activeSessionId ? drafts[activeSessionId] ?? '' : '';
  const setComposerText = (text: string) => {
    if (activeSessionId) setDrafts((prev) => ({ ...prev, [activeSessionId]: text }));
  };
  const picker = useRef<HTMLInputElement>(null);
  const [fileDrafts, setFileDrafts] = useState<Record<string, File[]>>({});
  const files = activeSessionId ? fileDrafts[activeSessionId] ?? [] : [];
  const updateFiles = (next: File[]) => {
    if (!activeSessionId) return;
    if (next.length > 6 || next.some(f => !f.size) || next.reduce((n,f) => n + f.size, 0) > maxBytes) {
      setSendError({ session: activeSessionId, message: 'Choose up to 6 non-empty files, 10 MB total.' });
      return;
    }
    setSendError(null);
    setFileDrafts(prev => ({ ...prev, [activeSessionId]: next }));
  };
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<{ session: string; message: string } | null>(null);
  const [stopping, setStopping] = useState(false);
  const [steerTarget, setSteerTarget] = useState<string | null>(null);
  const [effortTrayOpen, setEffortTrayOpen] = useState(false);
  const [showJump, setShowJump] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [queueSheetOpen, setQueueSheetOpen] = useState(false);
  const [newSessionOpen, setNewSessionOpen] = useState(false);
  const [newSessionProjectId, setNewSessionProjectId] = useState<string | null>(null);
  const [requestedFilePath, setRequestedFilePath] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const viewportRef = useRef<HTMLElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const followLatest = useRef(true);
  const sendingRef = useRef(false);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => {
      setToast((curr) => (curr === msg ? null : curr));
    }, 1800);
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', effectiveTheme);
    nativeSetTheme(effectiveTheme);
  }, [effectiveTheme]);

  const changeTheme = (pref: ThemePreference) => {
    setThemePref(pref);
    localStorage.setItem(THEME_STORAGE_KEY, pref);
  };

  const changeModel = (next: string) => {
    selection.select(next);
    setEffortTrayOpen(false);
    setSendError(null);
  };

  const toggleQuickTheme = () => {
    changeTheme(effectiveTheme === 'dark' ? 'light' : 'dark');
  };

  const refreshAll = async () => {
    const revision = queueRevision.current;
    try {
      const [st, sesRes, q] = await Promise.all([api.getStatus(), api.listSessions(), api.listQueue()]);
      setStatus(st);
      setProjects(sesRes.projects);
      setSessions(sesRes.sessions);
      if (queueRevision.current === revision) setTasks(q.tasks);
      reconcile();
    } catch {
      // Transient connectivity error handled on next poll/visibility change
    }
  };

  useEffect(() => {
    void refreshAll();
    const unsub = api.subscribeEvents({
      onConnectionChange: setConnected,
      onSnapshot: (snap) => {
        lastStreamAt.current = Date.now();
        queueRevision.current++;
        if (snap.projects) setProjects(snap.projects);
        if (snap.sessions) setSessions(snap.sessions);
        setTasks(snap.tasks);
        setStatus((prev) => (prev ? { ...prev, vault: snap.vault, activeTaskId: snap.activeTaskId, activeTaskIds: snap.activeTaskIds } : prev));
        reconcile();
      },
      onSessionsUpdated: ({ projects: nextProjects, sessions: nextSessions }) => {
        setProjects(nextProjects);
        setSessions(nextSessions);
      },
      onQueueUpdated: ({ tasks: nextTasks }) => {
        queueRevision.current++;
        lastStreamAt.current = Date.now();
        setTasks(nextTasks);
      },
      onVaultStatus: (vault) => {
        setStatus((prev) => (prev ? { ...prev, vault } : prev));
      },
      onTaskEvent: (packet) => {
        lastStreamAt.current = Date.now();
        receive(packet);
        const { taskId, event } = packet;
        if (event.type !== 'status' || typeof event.payload.status !== 'string') return;
        const status = event.payload.status as TaskStatus;
        queueRevision.current++;
        setTasks((prev) => prev.map((task) => {
          if (task.id !== taskId || STATUS_RANK[task.status] >= STATUS_RANK[status]) return task;
          return {
            ...task, status,
            startedAt: status === 'running' ? task.startedAt ?? event.createdAt : task.startedAt,
            completedAt: STATUS_RANK[status] === 2 ? event.createdAt : null,
            error: typeof event.payload.error === 'string' ? event.payload.error : task.error
          };
        }));
      }
    });

    if (location.hash.startsWith('#session=')) history.replaceState(null, '', location.pathname + location.search);
    const openSessionById = (sessionId: unknown) => {
      if (typeof sessionId !== 'string' || !/^ses_[a-z0-9_-]+$/i.test(sessionId)) return;
      setSettingsOpen(false);
      setQueueSheetOpen(false);
      setNewSessionOpen(false);
      setActiveSessionId(sessionId);
      setTab('sessions');
      followLatest.current = true;
      void refreshAll();
    };
    const openNotification = (event: MessageEvent) => {
      if (event.data?.type !== 'milo-open') return;
      openSessionById(event.data.sessionId);
    };
    const openNativeNotification = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId?: string }>).detail;
      openSessionById(detail?.sessionId);
    };
    navigator.serviceWorker?.addEventListener('message', openNotification);
    window.addEventListener('milo-open', openNativeNotification);
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void refreshAll();
      }
    };
    const handleFocus = () => {
      void refreshAll();
    };
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('focus', handleFocus);

    return () => {
      navigator.serviceWorker?.removeEventListener('message', openNotification);
      window.removeEventListener('milo-open', openNativeNotification);
      unsub();
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('focus', handleFocus);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId]
  );

  const activeTask = sessionTasks.find((t) => t.status === 'running') ?? null;
  const queued = sessionTasks.filter((t) => t.status === 'queued').sort((a, b) => a.position - b.position);
  const queuedCount = queued.length;
  const pendingTotal = (activeTask ? 1 : 0) + queuedCount;
  const globalPendingCount = tasks.filter((t) => t.status === 'running' || t.status === 'queued').length;

  const prevTaskStatuses = useRef<Map<string, TaskStatus>>(new Map());
  useEffect(() => {
    const prev = prevTaskStatuses.current;
    const terminalIds: string[] = [];
    for (const task of tasks) {
      const prior = prev.get(task.id);
      if ((task.status === 'completed' || task.status === 'failed') && (prior === 'queued' || prior === 'running')) {
        nativeNotifyCompletion({
          taskId: task.id,
          sessionId: task.sessionId,
          status: task.status
        });
      }
      if (task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled') {
        terminalIds.push(task.id);
      }
      prev.set(task.id, task.status);
    }
    nativeSyncTasks({
      pendingCount: globalPendingCount,
      terminalIds,
      activeSessionId
    });
  }, [tasks, globalPendingCount, activeSessionId]);

  const steerMode = activeTask?.id === steerTarget;
  useEffect(() => {
    if (steerTarget && !steerMode) {
      setSteerTarget(null);
      if (composerText) showToast('Task ended. Your draft is now a new request.');
    }
  }, [steerMode, steerTarget, composerText]);

  // EventSource reconnects automatically. Only backfill during a gap or on
  // devices where a suspended connection never delivers an error event.
  useEffect(() => {
    if (!globalPendingCount) return;
    let stopped = false;
    let busy = false;
    const poll = async () => {
      if (busy || document.hidden || (connected && Date.now() - lastStreamAt.current < 12000)) return;
      busy = true;
      const revision = queueRevision.current;
      try {
        const q = await api.listQueue();
        if (stopped || queueRevision.current !== revision) return;
        setTasks(q.tasks);
        reconcile();
        lastStreamAt.current = Date.now();
      } catch {
        // Try again on the next interval or when the page regains focus.
      } finally { busy = false; }
    };
    const interval = window.setInterval(poll, 3000);
    return () => { stopped = true; window.clearInterval(interval); };
  }, [api, globalPendingCount, connected, reconcile]);

  const orderedTurns = useMemo(() => {
    // Queue previews live in the dock so they never push an active reply offscreen.
    const history = sessionTasks
      .filter((task) => task.status !== 'running' && (!activeTask || task.status !== 'queued'))
      .sort((a, b) => (a.startedAt ?? a.createdAt).localeCompare(b.startedAt ?? b.createdAt));
    return activeTask ? [...history, activeTask] : history;
  }, [sessionTasks, activeTask]);

  const handleOpenFile = useCallback((filePath: string) => {
    setRequestedFilePath(filePath);
    setTab('files');
  }, []);

  const openNewSessionSheet = (projectId?: string) => {
    setNewSessionProjectId(projectId ?? null);
    setNewSessionOpen(true);
  };

  const handleSubmitComposer = async () => {
    const text = composerText.trim() || (!steerMode && files.length ? '첨부 파일을 확인해 주세요.' : '');
    if (!text || !activeSession || sendingRef.current || modelUnavailable) return;
    sendingRef.current = true;
    setSending(true);
    setSendError(null);
    try {
      if (steerMode && activeTask) {
        await api.steerTask(activeTask.id, text);
        showToast('Steering sent');
        setSteerTarget(null);
      } else {
        const res = await api.enqueueTask(text, model, undefined, activeSession.id, effort,
          files.length ? await encodeFiles(files) : undefined, liveSearch);
        if (files.length) updateFiles([]);
        queueRevision.current++;
        // Never downgrade a task whose SSE update already moved it to 'running'/'completed'
        setTasks((prev) => {
          const existing = prev.find((t) => t.id === res.task.id);
          if (existing && STATUS_RANK[existing.status] > STATUS_RANK[res.task.status]) {
            return prev;
          }
          return [res.task, ...prev.filter((t) => t.id !== res.task.id)];
        });
        setEffortTrayOpen(false);
      }
      setComposerText('');
      if (!activeTask || steerMode) jumpToLatest();
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'Request failed';
      setSendError({ session: activeSession.id, message: formatErrorMessage(reason).summary });
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  const inSessionView = tab === 'sessions' && activeSession !== null;
  const modelUnavailable = !steerMode && (!current || (isCodex(model) && !status?.vault.codexConfigured));
  const jumpToLatest = () => {
    followLatest.current = true;
    setShowJump(false);
    const el = viewportRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  };

  useLayoutEffect(() => {
    if (inSessionView) jumpToLatest();
    setEffortTrayOpen(false);
    setSteerTarget(null);
  }, [activeSessionId, inSessionView]);

  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = input.scrollHeight + 'px';
  }, [composerText, inSessionView]);

  useLayoutEffect(() => {
    if (inSessionView && followLatest.current) jumpToLatest();
  }, [orderedTurns, events, inSessionView, effortTrayOpen, composerText, files.length, sendError]);

  const handleViewportScroll = () => {
    const el = viewportRef.current;
    if (!inSessionView || !el) return;
    followLatest.current = el.scrollHeight - el.clientHeight - el.scrollTop < 56;
    setShowJump(!followLatest.current);
  };

  const stopTask = async (id: string) => {
    setStopping(true);
    try {
      await api.deleteOrCancelTask(id, true);
      void refreshAll();
    } catch {
      showToast('Could not stop the task. Check the queue.');
    } finally {
      setStopping(false);
    }
  };

  const retryTask = useCallback(async (task: TaskRecord) => {
    if (!activeSession || sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    setSendError(null);
    try {
      const res = await api.enqueueTask(
        task.prompt,
        task.model,
        task.thinkingBudget,
        task.sessionId ?? activeSession.id,
        task.effort,
        undefined,
        task.liveSearch
      );
      queueRevision.current++;
      setTasks((prev) => {
        const existing = prev.find((t) => t.id === res.task.id);
        if (existing && STATUS_RANK[existing.status] > STATUS_RANK[res.task.status]) {
          return prev;
        }
        return [res.task, ...prev.filter((t) => t.id !== res.task.id)];
      });
      showToast('Retrying request');
      jumpToLatest();
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'Retry failed';
      setSendError({ session: activeSession.id, message: formatErrorMessage(reason).summary });
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }, [activeSession, api, showToast]);

  const reusePrompt = useCallback((task: TaskRecord) => {
    if (task.attachments?.length) showToast('Only the prompt is copied. Reattach any files.');
    if (composerText && composerText !== task.prompt) {
      showToast('Clear your draft before reusing a request');
      return;
    }
    setSteerTarget(null);
    reuse(task);
    setSendError(null);
    setEffortTrayOpen(false);
    setComposerText(task.prompt);
    inputRef.current?.focus();
  }, [activeSessionId, composerText, showToast, reuse]);

  return (
    <div className="app-shell">
      <header className="top-bar">
        <div className="top-bar-brand">
          {inSessionView ? (
            <>
              <TapButton
                type="button"
                className="icon-btn"
                aria-label="Back to sessions"
                style={{ marginLeft: '-8px' }}
                onClick={() => {
                  setActiveSessionId(null);
                }}
              >
                <i className="ri-arrow-left-s-line" aria-hidden="true" />
              </TapButton>
              <div className="top-session-info">
                <span className="brand-title">{activeSession.title}</span>
                <span className="mono top-session-sub">
                  {activeSession.projectName} · /{activeSession.projectDirectory}
                </span>
              </div>
            </>
          ) : (
            <span className="brand-title">Milo</span>
          )}
        </div>

        <div className="top-bar-actions">
          {tab === 'sessions' && !inSessionView && (
            <TapButton
              type="button"
              className="icon-btn"
              aria-label="New session"
              data-testid="top-new-session-btn"
              onClick={() => openNewSessionSheet()}
            >
              <i className="ri-add-line" aria-hidden="true" />
            </TapButton>
          )}
          {inSessionView && (
            <>
              <TapButton
                type="button"
                className="icon-btn"
                aria-label="Open files"
                onClick={() => {
                  setTab('files');
                }}
              >
                <i className="ri-folder-3-line" aria-hidden="true" />
              </TapButton>
              <TapButton
                type="button"
                className={`action-pill ${pendingTotal > 0 ? 'accent' : ''}`}
                aria-label="Open queue"
                data-testid="inline-queue-btn"
                onClick={() => setQueueSheetOpen(true)}
              >
                <i className="ri-stack-line" aria-hidden="true" />
                <span className="mono">{pendingTotal}</span>
              </TapButton>
            </>
          )}
          <TapButton
            type="button"
            className="icon-btn"
            aria-label="Toggle theme"
            onClick={toggleQuickTheme}
          >
            <i className={effectiveTheme === 'dark' ? 'ri-sun-line' : 'ri-moon-line'} aria-hidden="true" />
          </TapButton>
          <TapButton
            type="button"
            className="icon-btn"
            aria-label="Agent and security settings"
            onClick={() => setSettingsOpen(true)}
          >
            <i className="ri-equalizer-2-line" aria-hidden="true" />
          </TapButton>
        </div>
      </header>

      <main
        ref={viewportRef}
        className="main-viewport"
        onScroll={handleViewportScroll}
      >
        {tab === 'sessions' && !activeSession && (
          <SessionsHomeView
            projects={projects}
            sessions={sessions}
            onOpenSession={(id) => {
              setActiveSessionId(id);
            }}
            onNewSession={openNewSessionSheet}
            onDeleteSession={async (id) => {
              await api.deleteSession(id);
              setSessions((prev) => prev.filter((s) => s.id !== id));
              if (activeSessionId === id) setActiveSessionId(null);
              showToast('Session deleted');
            }}
            onDeleteProject={async (id) => {
              await api.deleteProject(id);
              setProjects((prev) => prev.filter((p) => p.id !== id));
              setSessions((prev) => prev.filter((s) => s.projectId !== id));
              showToast('Project deleted');
            }}
          />
        )}

        {inSessionView && (
          <div className="agent-stream" data-testid="agent-stream">
            {orderedTurns.length === 0 ? (
              <div className="empty-state">
                <i className="ri-folder-3-line empty-state-icon" aria-hidden="true" />
                <h1 className="empty-state-title">{activeSession.projectName}</h1>
                <p className="empty-state-sub mono">/{activeSession.projectDirectory}</p>
                <div className="prompt-starters">
                  {['Explain this project', 'Review recent changes', 'Find and run tests'].map((prompt, index) => (
                    <button type="button" key={prompt} disabled={!!composerText} onClick={() => {
                      setComposerText(prompt);
                      inputRef.current?.focus();
                    }}>
                      <i className={['ri-book-open-line', 'ri-git-branch-line', 'ri-terminal-box-line'][index]} aria-hidden="true" />
                      {prompt}
                      <i className="ri-arrow-right-up-line" aria-hidden="true" />
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              orderedTurns.map((task) => (
                <TaskTurn key={task.id} task={task} events={events[task.id]} sending={sending}
                  onOpenFile={handleOpenFile} onReuse={reusePrompt} onRetry={(t) => void retryTask(t)} onToast={showToast} />
              ))
            )}

          </div>
        )}

        {tab === 'files' && (
          <ExplorerView
            api={api}
            theme={effectiveTheme}
            requestedFilePath={requestedFilePath}
            onClearRequestedFile={() => setRequestedFilePath(null)}
            onToast={showToast}
          />
        )}
      </main>

      {inSessionView && (
        <>
          <div className="session-bottom-dock" data-testid="session-bottom-dock">
            {showJump && (
              <button type="button" className="scroll-compose-fab" data-testid="scroll-compose-fab"
                aria-label="Jump to latest" onClick={jumpToLatest}>
                <i className="ri-arrow-down-line" aria-hidden="true" />
              </button>
            )}
            {connected === false && (
              <div className="stream-reconnecting" role="status">
                <i className="ri-refresh-line" aria-hidden="true" /> Reconnecting to live updates…
              </div>
            )}
            {pendingTotal > 0 && (
              <div className="queue-banner" data-testid="queue-banner">
                <TapButton type="button" className="queue-banner-left" onClick={() => setQueueSheetOpen(true)}>
                  <span className={`status-dot ${activeTask ? 'running' : 'online'}`} />
                  <span className="queue-banner-text">
                    {queuedCount > 0 ? `${queuedCount} queued` : activeTask && modelLabel(activeTask.model) + ' running'}
                    {queuedCount > 0 && <span className="queue-preview">Next · {queued[0].prompt}</span>}
                  </span>
                  <i className="ri-arrow-right-s-line" aria-hidden="true" />
                </TapButton>
                {activeTask && <>
                  <TapButton type="button" className={`composer-mode-btn ${steerMode ? 'steer' : ''}`}
                    disabled={files.length > 0}
                    aria-pressed={steerMode}
                    onClick={() => {
                      setSteerTarget(steerMode ? null : activeTask.id);
                      setEffortTrayOpen(false);
                      inputRef.current?.focus();
                    }}>
                    <i className="ri-compass-3-line" aria-hidden="true" />
                    {steerMode ? 'Steering' : 'Steer'}
                  </TapButton>
                  <button type="button" className="stop-task" aria-label="Stop response" disabled={stopping}
                    onClick={() => void stopTask(activeTask.id)}>
                    <i className="ri-stop-fill" aria-hidden="true" />Stop
                  </button>
                </>}
              </div>
            )}

            <form
              className="composer-dock"
              data-testid="composer-dock"
              onSubmit={(e) => {
                e.preventDefault();
                void handleSubmitComposer();
              }}
            >
              {(modelUnavailable || sendError?.session === activeSession.id) && (
                <div className="send-error" role="alert">
                  <i className="ri-error-warning-line" aria-hidden="true" />
                  {modelUnavailable ? (selection.loading ? 'Loading models…' : 'Model unavailable. Choose another model or refresh in Settings.') : sendError?.message}
                </div>
              )}
              <DraftFiles files={files} update={updateFiles} disabled={sending} />
              <input type="file" ref={picker} hidden multiple aria-label="Choose attachments" disabled={sending || steerMode}
                onChange={e => {
                  updateFiles([...files, ...Array.from(e.currentTarget.files ?? [])]);
                  e.currentTarget.value = '';
                }} />
              <textarea
                onPaste={e => {
                  if (!steerMode && !sending && e.clipboardData.files?.length) {
                    e.preventDefault();
                    updateFiles([...files, ...Array.from(e.clipboardData.files)]);
                  }
                }}
                ref={inputRef}
                rows={1}
                className="composer-input-area"
                value={composerText}
                readOnly={sending}
                onFocus={() => setEffortTrayOpen(false)}
                onChange={(e) => { setComposerText(e.target.value); setSendError(null); }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229 || e.repeat) return;
                  const touch = window.matchMedia?.('(pointer: coarse)').matches;
                  if (e.key === 'Enter' && !e.shiftKey && (!touch || e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    if (!modelUnavailable) void handleSubmitComposer();
                  }
                }}
                placeholder={steerMode ? 'Guide the running task…' : pendingTotal ? 'Queue another request…' : 'Message Milo…'}
                aria-label="Message input"
              />

              {effortTrayOpen && (
                <EffortSlider
                  value={effort}
                  onChange={changeEffort}
                  compact
                  efforts={efforts}
                  onClose={() => setEffortTrayOpen(false)}
                />
              )}

              <div className="composer-bar">
                <div className="composer-controls">
                  {steerMode && activeTask ? (
                    <span className="steer-label">Steering {modelLabel(activeTask.model)}</span>
                  ) : (
                    <>
                      <button className="attach-button" type="button" aria-label="Attach files" disabled={sending}
                        onClick={() => picker.current?.click()}><i className="ri-attachment-2" /></button>
                      <AgentPicker compact models={models} model={model} connected={!!status?.vault.codexConfigured} onChange={changeModel} />
                      <TapButton
                        type="button"
                        className={`effort-trigger-pill ${effortTrayOpen ? 'open' : ''}`}
                        aria-label={'Effort · ' + effortLabel(effort)}
                        aria-expanded={effortTrayOpen}
                        data-testid="effort-trigger-btn"
                        onClick={() => setEffortTrayOpen((v) => !v)}
                      >
                        <EffortLevelBars value={effort} efforts={efforts} />
                        <span>{effortLabel(effort)}</span>
                      </TapButton>
                    </>
                  )}
                </div>

                <button
                  type="submit"
                  className="composer-send"
                  aria-label="Send"
                  aria-busy={sending}
                  disabled={sending || (!composerText.trim() && !files.length) || modelUnavailable}
                >
                  <i className={sending ? 'ri-loader-4-line spin' : steerMode ? 'ri-compass-3-line' : pendingTotal ? 'ri-play-list-add-line' : 'ri-arrow-up-line'} aria-hidden="true" />
                </button>
              </div>
            </form>
          </div>
        </>
      )}

      {!inSessionView && (
        <nav className="bottom-nav" aria-label="Primary navigation">
          <TapButton
            type="button"
            className={`nav-tab ${tab === 'sessions' ? 'active' : ''}`}
            aria-current={tab === 'sessions' ? 'page' : undefined}
            quiet={tab === 'sessions'}
            onClick={() => setTab('sessions')}
          >
            <i className={tab === 'sessions' ? 'ri-chat-3-fill' : 'ri-chat-3-line'} aria-hidden="true" />
            <span>Sessions</span>
            {globalPendingCount > 0 && <span className="nav-badge">{globalPendingCount}</span>}
          </TapButton>

          <TapButton
            type="button"
            className={`nav-tab ${tab === 'files' ? 'active' : ''}`}
            aria-current={tab === 'files' ? 'page' : undefined}
            quiet={tab === 'files'}
            onClick={() => setTab('files')}
          >
            <i className={tab === 'files' ? 'ri-folder-3-fill' : 'ri-folder-3-line'} aria-hidden="true" />
            <span>Files</span>
          </TapButton>
        </nav>
      )}

      <NewSessionSheet
        open={newSessionOpen}
        api={api}
        projects={projects}
        initialProjectId={newSessionProjectId}
        onCreateProject={async (name, directory) => {
          const res = await api.createProject(name, directory);
          setProjects((prev) => [...prev.filter((p) => p.id !== res.project.id), res.project]);
          showToast('Project created');
          return res.project;
        }}
        onCreateSession={async (projectId, title) => {
          const res = await api.createSession(projectId, title);
          setSessions((prev) => [res.session, ...prev.filter((s) => s.id !== res.session.id)]);
          setActiveSessionId(res.session.id);
          setTab('sessions');
        }}
        onClose={() => setNewSessionOpen(false)}
      />

      <InlineQueueSheet
        open={queueSheetOpen}
        tasks={sessionTasks}
        onReorder={async (ids) => {
          const res = await api.reorderQueue(ids);
          setTasks(res.tasks);
          showToast('Queue reordered');
        }}
        onSteer={async (id, message) => {
          await api.steerTask(id, message);
          showToast('Steering applied');
        }}
        onDeleteOrCancel={async (id) => {
          if (id === activeTask?.id) return stopTask(id);
          const res = await api.deleteOrCancelTask(id);
          const q = await api.listQueue();
          setTasks(q.tasks);
          showToast(res.action === 'cancelled' ? 'Task cancelled' : 'Task removed');
        }}
        onClose={() => setQueueSheetOpen(false)}
      />

      <SettingsSheet
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        status={status}
        unlockKey={api.getUnlockKey()}
        api={api}
        liveSearch={liveSearch}
        onLiveSearch={enabled => {
          setLiveSearch(enabled);
          localStorage.setItem('milo_live_search', enabled ? 'on' : 'off');
        }}
        selection={selection}
        themePref={themePref}
        onSaveUnlockKey={async (key) => {
          api.setUnlockKey(key);
          try {
            const res = await api.unlockVault();
            setStatus((prev) => (prev ? { ...prev, vault: res.vault } : prev));
            void selection.refresh(true);
            showToast('Vault unlocked');
            setSettingsOpen(false);
          } catch (err) {
            showToast(err instanceof Error ? err.message : 'Unlock failed');
          }
        }}
        onLockVault={async () => {
          try {
            const res = await api.lockVault();
            setStatus((prev) => (prev ? { ...prev, vault: res.vault } : prev));
            showToast('Vault locked');
          } catch (err) {
            showToast(err instanceof Error ? err.message : 'Lock failed');
          }
        }}
        onChangeModel={changeModel}
        onChangeTheme={changeTheme}
      />

      {toast && (
        <div className="toast-bar" role="status" data-testid="toast">
          {toast}
        </div>
      )}
    </div>
  );
}
export default App;
