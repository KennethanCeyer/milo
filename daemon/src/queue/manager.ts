import { isCodex } from '../agent/models.js';
import { EventEmitter } from 'node:events';
import type { DaemonDatabase, TaskDetail, TaskEventRecord, TaskRecord, SteeringRecord } from '../db/database.js';
import type { RuntimeKeyVault } from '../crypto/vault.js';
import { formatReadableError, type AgentRunner } from '../agent/runner.js';

export interface DaemonStreamEvent {
  event: string;
  data: Record<string, unknown>;
}

export interface QueueManagerOptions {
  db: DaemonDatabase;
  vault: RuntimeKeyVault;
  runner: AgentRunner;
  defaultModel?: string;
  defaultThinkingBudget?: number;
  autoLockOnDrain?: boolean;
  /** Maximum number of different sessions that can execute concurrently (default 3). Within a session tasks are strictly sequential. */
  maxConcurrentSessions?: number;
}

interface ActiveWorker {
  taskId: string;
  sessionKey: string;
  controller: AbortController;
  codex: boolean;
}

/**
 * Per-session sequential queue executor with safe cross-session concurrency.
 * - Within the same session (or global unscoped tasks), Task N+1 starts ONLY after Task N finishes.
 * - Across different sessions, up to maxConcurrentSessions tasks run concurrently (Codex stays serialized to protect OAuth token rotation).
 * - Runs autonomously on the server even when all clients disconnect.
 * - Automatically locks & zeroizes the in-memory API key once all active and queued tasks drain.
 */
export class QueueManager extends EventEmitter {
  private db: DaemonDatabase;
  private vault: RuntimeKeyVault;
  private runner: AgentRunner;
  private defaultModel: string;
  private defaultThinkingBudget: number;
  private autoLockOnDrain: boolean;
  private maxConcurrentSessions: number;

  private activeWorkers = new Map<string, ActiveWorker>();
  private draining = false;
  private idleResolvers: Array<() => void> = [];

  constructor(opts: QueueManagerOptions) {
    super();
    this.db = opts.db;
    this.vault = opts.vault;
    this.runner = opts.runner;
    this.defaultModel = opts.defaultModel ?? 'gemini-4-neon';
    this.defaultThinkingBudget = opts.defaultThinkingBudget ?? 4096;
    this.autoLockOnDrain = opts.autoLockOnDrain ?? true;
    this.maxConcurrentSessions = Math.max(1, opts.maxConcurrentSessions ?? 3);
    this.db.recoverInterruptedTasks();
  }

  enqueue(input: {
    prompt: string;
    clientCn: string;
    sessionId?: string;
    model?: string;
    thinkingBudget?: number;
    effort?: string;
    notifyFingerprint?: string;
    liveSearch?: boolean;
    attachments?: TaskRecord['attachments'];
  }): TaskRecord {
    const prompt = input.prompt.trim();
    if (!prompt) {
      throw new Error('Prompt cannot be empty');
    }
    if (input.sessionId) {
      const ses = this.db.getSession(input.sessionId);
      if (!ses) {
        throw new Error('Session not found');
      }
    }
    const model = input.model?.trim() || this.defaultModel;
    if (model.startsWith('codex:') && !/^codex:[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(model)) throw new Error('Invalid Codex model');
    if (input.effort !== undefined && !/^[a-z][a-z0-9_-]{0,31}$/.test(input.effort)) throw new Error('Invalid effort');
    const task = this.db.createTask({
      prompt,
      sessionId: input.sessionId ?? null,
      model,
      effort: input.effort,
      notifyFingerprint: input.notifyFingerprint,
      liveSearch: input.liveSearch,
      attachments: input.attachments,
      thinkingBudget: input.thinkingBudget ?? this.defaultThinkingBudget,
      clientCn: input.clientCn
    });
    this.broadcast('queue_updated', { tasks: this.db.listTasks() });
    this.broadcast('sessions_updated', { sessions: this.db.listSessions(), projects: this.db.listProjects() });
    this.triggerWorker();
    return task;
  }

  listTasks(limit = 100, sessionId?: string): TaskRecord[] {
    return this.db.listTasks(limit, sessionId);
  }

  notifySessionsChanged(): void {
    this.broadcast('sessions_updated', { sessions: this.db.listSessions(), projects: this.db.listProjects() });
  }

  getTaskDetail(id: string): TaskDetail | null {
    return this.db.getTaskDetail(id);
  }

  reorder(orderedIds: string[]): TaskRecord[] {
    const tasks = this.db.reorderQueuedTasks(orderedIds);
    this.broadcast('queue_updated', { tasks });
    return tasks;
  }

  steer(taskId: string, content: string): SteeringRecord {
    const trimmed = content.trim();
    if (!trimmed) {
      throw new Error('Steering message cannot be empty');
    }
    const task = this.db.getTask(taskId);
    if (!task) {
      throw new Error('Task not found');
    }
    if (task.status !== 'queued' && task.status !== 'running') {
      throw new Error(`Cannot steer a task in ${task.status} state`);
    }
    const steering = this.db.addSteering(taskId, trimmed);
    const ev = this.db.appendEvent(taskId, 'steering', {
      steeringId: steering.id,
      content: trimmed,
      status: 'pending'
    });
    this.broadcast('task_event', { taskId, event: ev });
    this.broadcast('queue_updated', { tasks: this.db.listTasks() });
    return steering;
  }

  deleteOrCancel(taskId: string): { action: 'cancelled' | 'deleted'; taskId: string } {
    const task = this.db.getTask(taskId);
    if (!task) {
      throw new Error('Task not found');
    }
    if (task.status === 'running') {
      const worker = this.activeWorkers.get(taskId);
      if (worker) {
        worker.controller.abort();
      }
      this.db.updateTaskStatus(taskId, 'cancelled', 'Cancelled by user');
      const ev = this.db.appendEvent(taskId, 'status', { status: 'cancelled' });
      this.broadcast('task_event', { taskId, event: ev });
      this.broadcast('queue_updated', { tasks: this.db.listTasks() });
      return { action: 'cancelled', taskId };
    }
    this.db.deleteTask(taskId);
    this.broadcast('queue_updated', { tasks: this.db.listTasks() });
    return { action: 'deleted', taskId };
  }

  getActiveTaskId(): string | null {
    const first = this.activeWorkers.keys().next();
    return first.done ? null : first.value;
  }

  getActiveTaskIds(): string[] {
    return Array.from(this.activeWorkers.keys());
  }

  isProcessing(): boolean {
    return this.activeWorkers.size > 0;
  }

  triggerWorker(): void {
    if (this.draining || !this.vault.isUnlocked()) return;

    while (this.activeWorkers.size < this.maxConcurrentSessions) {
      const busySessions = Array.from(this.activeWorkers.values(), (w) => w.sessionKey);
      const codexBusy = Array.from(this.activeWorkers.values()).some((w) => w.codex);
      const next = this.db.getNextQueuedTask(busySessions, codexBusy);
      if (!next) break;

      const sessionKey = next.sessionId ?? '__global__';
      const controller = new AbortController();
      const worker: ActiveWorker = {
        taskId: next.id,
        sessionKey,
        controller,
        codex: isCodex(next.model)
      };
      this.activeWorkers.set(next.id, worker);
      this.db.updateTaskStatus(next.id, 'running');
      this.emitTaskEvent(next.id, 'status', { status: 'running' });
      this.broadcast('queue_updated', { tasks: this.db.listTasks() });

      void this.runWorker(next, worker);
    }
  }

  async waitForIdle(): Promise<void> {
    if (this.activeWorkers.size === 0) return;
    await new Promise<void>((resolve) => {
      this.idleResolvers.push(resolve);
    });
  }

  async beginGracefulDrain(): Promise<void> {
    this.draining = true;
    await this.waitForIdle();
    this.vault.lock();
  }

  private async runWorker(task: TaskRecord, worker: ActiveWorker): Promise<void> {
    try {
      await this.executeSingleTask(task, worker.controller);
    } finally {
      this.activeWorkers.delete(task.id);
      this.broadcast('queue_updated', { tasks: this.db.listTasks() });
      this.broadcast('sessions_updated', { sessions: this.db.listSessions(), projects: this.db.listProjects() });

      if (!this.draining && this.vault.isUnlocked()) {
        this.triggerWorker();
      }

      if (this.activeWorkers.size === 0) {
        if (this.autoLockOnDrain && this.db.countActiveOrQueued() === 0 && this.vault.isUnlocked()) {
          this.vault.lock();
          this.broadcast('vault_status', this.vault.getStatus());
        }
        const resolvers = this.idleResolvers.splice(0);
        for (const resolve of resolvers) {
          resolve();
        }
      }
    }
  }

  private async executeSingleTask(task: TaskRecord, controller: AbortController): Promise<void> {
    try {
      const credential = isCodex(task.model)
        ? { codexAuth: this.vault.getCodexAuth() }
        : { apiKey: this.vault.getDecryptedKey() };
      const session = task.sessionId ? this.db.getSession(task.sessionId) : null;
      const priorTurns = task.sessionId ? this.db.getSessionPriorTurns(task.sessionId, task.id) : [];
      await this.runner.runTask({
        prompt: task.prompt,
        ...credential,
        model: task.model,
        thinkingBudget: task.thinkingBudget,
        effort: task.effort,
        liveSearch: task.liveSearch,
        attachments: task.attachments,
        projectDirectory: session?.projectDirectory,
        priorTurns,
        signal: controller.signal,
        callbacks: {
          onThoughtDelta: (text) => {
            this.emitTaskEvent(task.id, 'thought_delta', { text });
          },
          onContentDelta: (text) => {
            this.emitTaskEvent(task.id, 'content_delta', { text });
          },
          onToolCall: (name, args) => {
            this.emitTaskEvent(task.id, 'tool_call', { name, args });
          },
          onToolResult: (name, result) => {
            this.emitTaskEvent(task.id, 'tool_result', { name, result });
          },
          onFileRef: (filePath) => {
            this.emitTaskEvent(task.id, 'file_ref', { path: filePath });
          },
          consumePendingSteerings: () => {
            const pending = this.db.getPendingSteerings(task.id);
            if (pending.length === 0) return [];
            this.db.markSteeringsApplied(pending.map((p) => p.id));
            return pending.map((p) => p.content);
          },
          hasPendingSteerings: () => this.db.getPendingSteerings(task.id).length > 0,
          onSteeringApplied: (steerings) => {
            this.emitTaskEvent(task.id, 'steering', { status: 'applied', items: steerings });
          }
        }
      });

      const current = this.db.getTask(task.id);
      if (current && current.status === 'running') {
        this.db.updateTaskStatus(task.id, 'completed');
        this.emitTaskEvent(task.id, 'status', { status: 'completed' });
      }
    } catch (err) {
      const current = this.db.getTask(task.id);
      const isCancelled = controller.signal.aborted || current?.status === 'cancelled';
      if (isCancelled) {
        if (current && current.status !== 'cancelled') {
          this.db.updateTaskStatus(task.id, 'cancelled', 'Cancelled by user');
          this.emitTaskEvent(task.id, 'status', { status: 'cancelled' });
        }
      } else {
        const message = formatReadableError(err);
        this.db.updateTaskStatus(task.id, 'failed', message);
        this.emitTaskEvent(task.id, 'status', { status: 'failed', error: message });
      }
    }
  }

  private emitTaskEvent(taskId: string, type: TaskEventRecord['type'], payload: Record<string, unknown>): void {
    const ev = this.db.appendEvent(taskId, type, payload);
    this.broadcast('task_event', { taskId, event: ev });
    if (type === 'status' && (payload.status === 'completed' || payload.status === 'failed')) {
      this.emit('settled', taskId, payload.status);
    }
  }

  private broadcast(event: string, data: Record<string, unknown>): void {
    this.emit('stream', { event, data } satisfies DaemonStreamEvent);
  }
}
