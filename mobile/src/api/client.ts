export type TaskStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface ProjectRecord {
  id: string;
  name: string;
  directory: string;
  createdAt: string;
}

export interface SessionRecord {
  id: string;
  projectId: string;
  projectName: string;
  projectDirectory: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  taskCount: number;
  runningCount: number;
  queuedCount: number;
}

export interface TaskRecord {
  id: string;
  sessionId: string | null;
  prompt: string;
  status: TaskStatus;
  position: number;
  model: string;
  thinkingBudget: number;
  liveSearch?: boolean;
  effort?: string;
  attachments?: { name: string; path: string; mime: string; size: number }[];
  clientCn: string;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  error: string | null;
}

export interface TaskEventRecord {
  id: number;
  taskId: string;
  seq: number;
  type: 'thought_delta' | 'content_delta' | 'tool_call' | 'tool_result' | 'steering' | 'status' | 'file_ref';
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface SteeringRecord {
  id: string;
  taskId: string;
  content: string;
  applied: boolean;
  createdAt: string;
  appliedAt: string | null;
}

export interface TaskDetail extends TaskRecord {
  events: TaskEventRecord[];
  steerings: SteeringRecord[];
}

export interface VaultStatus {
  codexConfigured?: boolean;
  unlocked: boolean;
  unlockedBy: string | null;
  unlockedAt: string | null;
  authorizedClients: number;
}

export interface DaemonStatusResponse {
  status: string;
  startedAt: string;
  client: { cn: string; fingerprint: string };
  vault: VaultStatus;
  activeTaskId: string | null;
  activeTaskIds?: string[];
}

export type FileKind = 'directory' | 'code' | 'image' | 'audio' | 'video' | 'text' | 'binary';

export interface WorkspaceEntry {
  name: string;
  path: string;
  kind: FileKind;
  mimeType: string;
  size: number;
  mtime: string;
  language?: string;
}

const STORAGE_UNLOCK_KEY = 'agy_unlock_key_v1';
const STORAGE_SERVER_URL = 'agy_server_url_v1';

export function bootstrapPairFromHash(loc: Location = window.location): string | null {
  if (!loc.hash) return null;
  const match = /pair=([^&]+)/.exec(loc.hash);
  if (!match) return null;
  const key = decodeURIComponent(match[1]).trim();
  if (key) {
    localStorage.setItem(STORAGE_UNLOCK_KEY, key);
    try {
      window.history.replaceState(null, '', loc.pathname + loc.search);
    } catch {
      // Ignore in test environments
    }
    return key;
  }
  return null;
}

export function getStoredUnlockKey(): string {
  return localStorage.getItem(STORAGE_UNLOCK_KEY) ?? '';
}

export function setStoredUnlockKey(key: string): void {
  const trimmed = key.trim();
  if (trimmed) {
    localStorage.setItem(STORAGE_UNLOCK_KEY, trimmed);
  } else {
    localStorage.removeItem(STORAGE_UNLOCK_KEY);
  }
}

export function getStoredServerUrl(): string {
  return localStorage.getItem(STORAGE_SERVER_URL) ?? '';
}

export function setStoredServerUrl(url: string): void {
  const clean = url.trim().replace(/\/+$/, '');
  if (clean) {
    localStorage.setItem(STORAGE_SERVER_URL, clean);
  } else {
    localStorage.removeItem(STORAGE_SERVER_URL);
  }
}

export class DaemonApiClient {
  private baseUrl: string;
  private unlockKey: string;

  constructor(opts?: { baseUrl?: string; unlockKey?: string }) {
    this.baseUrl = (opts?.baseUrl ?? getStoredServerUrl()).replace(/\/+$/, '');
    this.unlockKey = opts?.unlockKey ?? getStoredUnlockKey();
  }

  setUnlockKey(key: string): void {
    this.unlockKey = key.trim();
    setStoredUnlockKey(this.unlockKey);
  }

  getUnlockKey(): string {
    return this.unlockKey;
  }

  setBaseUrl(url: string): void {
    this.baseUrl = url.trim().replace(/\/+$/, '');
    setStoredServerUrl(this.baseUrl);
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  mediaUrl(relPath: string): string {
    const encoded = encodeURIComponent(relPath);
    return `${this.baseUrl}/api/files/content?path=${encoded}&raw=1`;
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const headers: Record<string, string> = {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(this.unlockKey ? { 'X-Client-Unlock-Key': this.unlockKey } : {}),
      ...((init?.headers as Record<string, string>) ?? {})
    };
    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers,
      credentials: 'same-origin'
    });
    const text = await res.text();
    const parsed = text ? JSON.parse(text) : {};
    if (!res.ok) {
      throw new Error(parsed.error || `HTTP ${res.status}`);
    }
    return parsed as T;
  }

  pushInfo(): Promise<{ publicKey: string; subscribed: boolean }> {
    return this.request('/api/push');
  }

  setPush(subscription: PushSubscriptionJSON | null) {
    return this.request('/api/push', subscription
      ? { method: 'PUT', body: JSON.stringify({ subscription }) }
      : { method: 'DELETE' });
  }

  getModels(refresh = false): Promise<import('../utils/formatError').ModelCatalog> {
    return this.request('/api/models' + (refresh ? '?refresh=1' : ''));
  }

  getStatus(): Promise<DaemonStatusResponse> {
    return this.request('/api/status');
  }

  unlockVault(): Promise<{ vault: VaultStatus }> {
    return this.request('/api/vault/unlock', { method: 'POST' });
  }

  lockVault(): Promise<{ vault: VaultStatus }> {
    return this.request('/api/vault/lock', { method: 'POST' });
  }

  listProjects(): Promise<{ projects: ProjectRecord[] }> {
    return this.request('/api/projects');
  }

  createProject(name: string, directory: string, createIfMissing = false): Promise<{ project: ProjectRecord }> {
    return this.request('/api/projects', {
      method: 'POST',
      body: JSON.stringify({ name, directory, createIfMissing })
    });
  }

  deleteProject(projectId: string): Promise<{ deleted: string }> {
    return this.request(`/api/projects/${encodeURIComponent(projectId)}`, { method: 'DELETE' });
  }

  listSessions(): Promise<{ projects: ProjectRecord[]; sessions: SessionRecord[] }> {
    return this.request('/api/sessions');
  }

  createSession(projectId: string, title?: string): Promise<{ session: SessionRecord }> {
    return this.request('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ projectId, title })
    });
  }

  renameSession(sessionId: string, title: string): Promise<{ session: SessionRecord }> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ title })
    });
  }

  deleteSession(sessionId: string): Promise<{ deleted: string }> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
  }

  listQueue(sessionId?: string): Promise<{ tasks: TaskRecord[]; activeTaskId: string | null; activeTaskIds?: string[]; vault: VaultStatus }> {
    const q = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
    return this.request(`/api/queue${q}`);
  }

  getTaskDetail(taskId: string): Promise<{ task: TaskDetail }> {
    return this.request(`/api/queue/${encodeURIComponent(taskId)}`);
  }

  enqueueTask(
    prompt: string,
    model?: string,
    thinkingBudget?: number,
    sessionId?: string,
    effort?: string,
    attachments?: { name: string; data: string }[],
    liveSearch?: boolean
  ): Promise<{ task: TaskRecord }> {
    return this.request('/api/queue', {
      method: 'POST',
      body: JSON.stringify({ prompt, model, thinkingBudget, sessionId, effort, attachments, liveSearch })
    });
  }

  reorderQueue(orderedIds: string[]): Promise<{ tasks: TaskRecord[] }> {
    return this.request('/api/queue/reorder', {
      method: 'PATCH',
      body: JSON.stringify({ orderedIds })
    });
  }

  steerTask(taskId: string, message: string): Promise<{ steering: SteeringRecord }> {
    return this.request(`/api/queue/${encodeURIComponent(taskId)}/steer`, {
      method: 'POST',
      body: JSON.stringify({ message })
    });
  }

  deleteOrCancelTask(taskId: string, cancelOnly = false): Promise<{ action: string; taskId: string }> {
    return this.request(`/api/queue/${encodeURIComponent(taskId)}${cancelOnly ? '?cancelOnly=1' : ''}`, {
      method: 'DELETE'
    });
  }

  listFiles(relPath = '', query?: string): Promise<{ path: string; entries: WorkspaceEntry[] }> {
    const params = new URLSearchParams();
    if (query) {
      params.set('q', query);
    } else {
      params.set('path', relPath);
    }
    return this.request(`/api/files?${params.toString()}`);
  }

  makeDirectory(relPath: string): Promise<{ entry: WorkspaceEntry }> {
    return this.request('/api/files/mkdir', {
      method: 'POST',
      body: JSON.stringify({ path: relPath })
    });
  }

  statFile(relPath: string): Promise<{ entry: WorkspaceEntry }> {
    return this.request(`/api/files/stat?path=${encodeURIComponent(relPath)}`);
  }

  readTextFile(relPath: string): Promise<{ entry: WorkspaceEntry; content: string }> {
    return this.request(`/api/files/content?path=${encodeURIComponent(relPath)}`);
  }

  saveTextFile(relPath: string, content: string): Promise<{ entry: WorkspaceEntry }> {
    return this.request('/api/files/content', {
      method: 'PUT',
      body: JSON.stringify({ path: relPath, content })
    });
  }

  deleteFile(relPath: string): Promise<{ deleted: string }> {
    return this.request(`/api/files?path=${encodeURIComponent(relPath)}`, {
      method: 'DELETE'
    });
  }

  subscribeEvents(handlers: {
    onSnapshot?: (data: {
      projects?: ProjectRecord[];
      sessions?: SessionRecord[];
      tasks: TaskRecord[];
      vault: VaultStatus;
      activeTaskId: string | null;
      activeTaskIds?: string[];
    }) => void;
    onQueueUpdated?: (data: { tasks: TaskRecord[] }) => void;
    onSessionsUpdated?: (data: { projects: ProjectRecord[]; sessions: SessionRecord[] }) => void;
    onTaskEvent?: (data: { taskId: string; event: TaskEventRecord }) => void;
    onVaultStatus?: (data: VaultStatus) => void;
    onConnectionChange?: (connected: boolean) => void;
  }): () => void {
    if (typeof EventSource === 'undefined') {
      return () => {};
    }
    const es = new EventSource(`${this.baseUrl}/api/events`);
    es.onopen = () => handlers.onConnectionChange?.(true);
    es.onerror = () => handlers.onConnectionChange?.(false);

    es.addEventListener('snapshot', (e) => {
      handlers.onConnectionChange?.(true);
      handlers.onSnapshot?.(JSON.parse((e as MessageEvent).data));
    });
    es.addEventListener('queue_updated', (e) => {
      handlers.onQueueUpdated?.(JSON.parse((e as MessageEvent).data));
    });
    es.addEventListener('sessions_updated', (e) => {
      handlers.onSessionsUpdated?.(JSON.parse((e as MessageEvent).data));
    });
    es.addEventListener('task_event', (e) => {
      handlers.onTaskEvent?.(JSON.parse((e as MessageEvent).data));
    });
    es.addEventListener('vault_status', (e) => {
      handlers.onVaultStatus?.(JSON.parse((e as MessageEvent).data));
    });

    return () => {
      es.close();
    };
  }
}
