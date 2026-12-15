import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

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
  liveSearch?: boolean;
  attachments?: import('../files/attachments.js').Attachment[];
  id: string;
  sessionId: string | null;
  prompt: string;
  status: TaskStatus;
  position: number;
  model: string;
  thinkingBudget: number;
  effort?: string;
  clientCn: string;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  error: string | null;
}

export type TaskEventType =
  | 'thought_delta'
  | 'content_delta'
  | 'tool_call'
  | 'tool_result'
  | 'steering'
  | 'status'
  | 'file_ref';

export interface TaskEventRecord {
  id: number;
  taskId: string;
  seq: number;
  type: TaskEventType;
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

export class DaemonDatabase {
  private db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        directory TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id, updated_at);

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
        prompt TEXT NOT NULL,
        status TEXT NOT NULL,
        position INTEGER NOT NULL,
        model TEXT NOT NULL,
        thinking_budget INTEGER NOT NULL,
        client_cn TEXT NOT NULL,
        created_at TEXT NOT NULL,
        started_at TEXT,
        completed_at TEXT,
        error TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_status_pos ON tasks(status, position);

      CREATE TABLE IF NOT EXISTS task_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_task_events_task_seq ON task_events(task_id, seq);

      CREATE TABLE IF NOT EXISTS steering_messages (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        content TEXT NOT NULL,
        applied INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        applied_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_steering_task ON steering_messages(task_id, applied);

      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        client_fingerprint TEXT NOT NULL,
        client_cn TEXT NOT NULL,
        action TEXT NOT NULL,
        detail TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);

    // Safe migration for existing databases created before session_id existed
    const cols = this.db.prepare(`PRAGMA table_info(tasks)`).all() as Array<{ name: string }>;
    this.db.exec('CREATE TABLE IF NOT EXISTS push_subscriptions (fingerprint TEXT PRIMARY KEY, subscription TEXT NOT NULL)');
    if (!cols.some(c => c.name === 'notify_fp')) this.db.exec('ALTER TABLE tasks ADD COLUMN notify_fp TEXT');
    if (!cols.some(c => c.name === 'live_search')) this.db.exec('ALTER TABLE tasks ADD COLUMN live_search INTEGER DEFAULT 0');
    if (!cols.some((c) => c.name === 'attachments')) this.db.exec('ALTER TABLE tasks ADD COLUMN attachments TEXT');
    if (!cols.some((c) => c.name === 'effort')) this.db.exec('ALTER TABLE tasks ADD COLUMN effort TEXT');
    if (!cols.some((c) => c.name === 'session_id')) {
      this.db.exec(`ALTER TABLE tasks ADD COLUMN session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE`);
    }
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_session ON tasks(session_id, created_at)`);
  }

  close(): void {
    this.db.close();
  }

  ping(): boolean {
    try {
      const row = this.db.prepare('SELECT 1 AS ok').get() as { ok?: number } | undefined;
      return row?.ok === 1;
    } catch {
      return false;
    }
  }

  notificationTarget(id: string) {
    return this.db.prepare('SELECT notify_fp AS fingerprint, session_id AS sessionId FROM tasks WHERE id = ? AND notify_fp IS NOT NULL')
      .get(id) as { fingerprint: string; sessionId: string | null } | undefined;
  }

  pushSubscription(fp: string): import('web-push').PushSubscription | undefined {
    const row = this.db.prepare('SELECT subscription FROM push_subscriptions WHERE fingerprint = ?').get(fp);
    return row ? JSON.parse(String(row.subscription)) : undefined;
  }

  savePush(fp: string, sub: import('web-push').PushSubscription | null) {
    if (sub) this.db.prepare('INSERT OR REPLACE INTO push_subscriptions VALUES (?, ?)').run(fp, JSON.stringify(sub));
    else this.db.prepare('DELETE FROM push_subscriptions WHERE fingerprint = ?').run(fp);
  }

  // ---- Projects ----

  createProject(input: { name: string; directory: string }): ProjectRecord {
    const name = input.name.trim();
    if (!name) throw new Error('Project name cannot be empty');
    const directory = input.directory.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const id = `prj_${crypto.randomBytes(6).toString('hex')}`;
    const now = new Date().toISOString();
    this.db
      .prepare(`INSERT INTO projects (id, name, directory, created_at) VALUES (?, ?, ?, ?)`)
      .run(id, name, directory, now);
    return this.getProject(id)!;
  }

  getProject(id: string): ProjectRecord | null {
    const row = this.db.prepare(`SELECT * FROM projects WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    return row ? this.mapProject(row) : null;
  }

  listProjects(): ProjectRecord[] {
    const rows = this.db.prepare(`SELECT * FROM projects ORDER BY created_at ASC`).all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapProject(r));
  }

  deleteProject(id: string): boolean {
    const info = this.db.prepare(`DELETE FROM projects WHERE id = ?`).run(id);
    return Number(info.changes) > 0;
  }

  // ---- Sessions ----

  createSession(input: { projectId: string; title?: string }): SessionRecord {
    const project = this.getProject(input.projectId);
    if (!project) {
      throw new Error('Project not found: a project must be selected before creating a session');
    }
    const id = `ses_${crypto.randomBytes(6).toString('hex')}`;
    const now = new Date().toISOString();
    const title = (input.title ?? '').trim() || 'New session';
    this.db
      .prepare(`INSERT INTO sessions (id, project_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
      .run(id, project.id, title, now, now);
    return this.getSession(id)!;
  }

  getSession(id: string): SessionRecord | null {
    const row = this.db
      .prepare(`
        SELECT s.*, p.name AS project_name, p.directory AS project_directory,
          (SELECT COUNT(*) FROM tasks t WHERE t.session_id = s.id) AS task_count,
          (SELECT COUNT(*) FROM tasks t WHERE t.session_id = s.id AND t.status = 'running') AS running_count,
          (SELECT COUNT(*) FROM tasks t WHERE t.session_id = s.id AND t.status = 'queued') AS queued_count
        FROM sessions s
        JOIN projects p ON p.id = s.project_id
        WHERE s.id = ?
      `)
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapSession(row) : null;
  }

  listSessions(): SessionRecord[] {
    const rows = this.db
      .prepare(`
        SELECT s.*, p.name AS project_name, p.directory AS project_directory,
          (SELECT COUNT(*) FROM tasks t WHERE t.session_id = s.id) AS task_count,
          (SELECT COUNT(*) FROM tasks t WHERE t.session_id = s.id AND t.status = 'running') AS running_count,
          (SELECT COUNT(*) FROM tasks t WHERE t.session_id = s.id AND t.status = 'queued') AS queued_count
        FROM sessions s
        JOIN projects p ON p.id = s.project_id
        ORDER BY s.updated_at DESC
      `)
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSession(r));
  }

  renameSession(id: string, title: string): SessionRecord | null {
    const clean = title.trim();
    if (!clean) throw new Error('Session title cannot be empty');
    this.db.prepare(`UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?`).run(clean, new Date().toISOString(), id);
    return this.getSession(id);
  }

  touchSession(id: string): void {
    this.db.prepare(`UPDATE sessions SET updated_at = ? WHERE id = ?`).run(new Date().toISOString(), id);
  }

  deleteSession(id: string): boolean {
    const info = this.db.prepare(`DELETE FROM sessions WHERE id = ?`).run(id);
    return Number(info.changes) > 0;
  }

  getSessionPriorTurns(sessionId: string, excludeTaskId: string, limit = 8): Array<{ prompt: string; answer: string }> {
    const rows = this.db
      .prepare(`
        SELECT id, prompt FROM tasks
        WHERE session_id = ? AND id != ? AND status = 'completed'
        ORDER BY created_at DESC
        LIMIT ?
      `)
      .all(sessionId, excludeTaskId, limit) as Array<{ id: string; prompt: string }>;

    return rows.reverse().map((row) => {
      const events = this.getTaskEvents(row.id);
      const answer = events
        .filter((e) => e.type === 'content_delta' && typeof e.payload.text === 'string')
        .map((e) => String(e.payload.text))
        .join('');
      return { prompt: row.prompt, answer };
    });
  }

  // ---- Tasks & Queue ----

  recoverInterruptedTasks(): number {
    const stmt = this.db.prepare(`
      UPDATE tasks
      SET status = 'queued', started_at = NULL
      WHERE status = 'running'
    `);
    const info = stmt.run();
    return Number(info.changes);
  }

  createTask(input: {
    prompt: string;
    model: string;
    thinkingBudget: number;
    effort?: string;
    notifyFingerprint?: string;
    liveSearch?: boolean;
    attachments?: TaskRecord['attachments'];
    clientCn: string;
    sessionId?: string | null;
  }): TaskRecord {
    const id = `tsk_${crypto.randomBytes(6).toString('hex')}`;
    const now = new Date().toISOString();
    const maxRow = this.db
      .prepare(`SELECT COALESCE(MAX(position), 0) AS max_pos FROM tasks WHERE status = 'queued'`)
      .get() as { max_pos: number };
    const position = Number(maxRow.max_pos) + 1;
    const sessionId = input.sessionId ?? null;

    this.db
      .prepare(`
        INSERT INTO tasks (id, session_id, prompt, status, position, model, thinking_budget, effort, attachments, client_cn, created_at, notify_fp, live_search)
        VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(id, sessionId, input.prompt, position, input.model, input.thinkingBudget, input.effort ?? null, input.attachments ? JSON.stringify(input.attachments) : null, input.clientCn, now, input.notifyFingerprint ?? null, input.liveSearch ? 1 : 0);

    if (sessionId) {
      const ses = this.getSession(sessionId);
      if (ses && ses.title === 'New session') {
        const autoTitle = input.prompt.replace(/\s+/g, ' ').trim().slice(0, 40);
        this.renameSession(sessionId, autoTitle);
      } else {
        this.touchSession(sessionId);
      }
    }

    return this.getTask(id)!;
  }

  getTask(id: string): TaskRecord | null {
    const row = this.db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    return row ? this.mapTask(row) : null;
  }

  listTasks(limit = 100, sessionId?: string): TaskRecord[] {
    if (sessionId) {
      const rows = this.db
        .prepare(`
          SELECT * FROM tasks
          WHERE session_id = ?
          ORDER BY
            CASE status
              WHEN 'running' THEN 0
              WHEN 'queued' THEN 1
              ELSE 2
            END ASC,
            CASE WHEN status = 'queued' THEN position ELSE 0 END ASC,
            created_at DESC
          LIMIT ?
        `)
        .all(sessionId, limit) as Array<Record<string, unknown>>;
      return rows.map((r) => this.mapTask(r));
    }

    const rows = this.db
      .prepare(`
        SELECT * FROM tasks
        ORDER BY
          CASE status
            WHEN 'running' THEN 0
            WHEN 'queued' THEN 1
            ELSE 2
          END ASC,
          CASE WHEN status = 'queued' THEN position ELSE 0 END ASC,
          created_at DESC
        LIMIT ?
      `)
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTask(r));
  }

  getNextQueuedTask(excludeSessionKeys: string[] = [], excludeCodex = false): TaskRecord | null {
    const clauses: string[] = [`status = 'queued'`];
    const params: string[] = [];
    if (excludeSessionKeys.length > 0) {
      const placeholders = excludeSessionKeys.map(() => '?').join(', ');
      clauses.push(`COALESCE(session_id, '__global__') NOT IN (${placeholders})`);
      params.push(...excludeSessionKeys);
    }
    if (excludeCodex) {
      clauses.push(`model != 'codex' AND model NOT LIKE 'codex:%'`);
    }
    const row = this.db
      .prepare(`SELECT * FROM tasks WHERE ${clauses.join(' AND ')} ORDER BY position ASC, created_at ASC LIMIT 1`)
      .get(...params) as Record<string, unknown> | undefined;
    return row ? this.mapTask(row) : null;
  }

  getRunningTask(): TaskRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM tasks WHERE status = 'running' LIMIT 1`)
      .get() as Record<string, unknown> | undefined;
    return row ? this.mapTask(row) : null;
  }

  countActiveOrQueued(): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM tasks WHERE status IN ('queued', 'running')`)
      .get() as { cnt: number };
    return Number(row.cnt);
  }

  updateTaskStatus(id: string, status: TaskStatus, error: string | null = null): TaskRecord | null {
    const now = new Date().toISOString();
    if (status === 'running') {
      this.db
        .prepare(`UPDATE tasks SET status = ?, started_at = ?, error = NULL WHERE id = ?`)
        .run(status, now, id);
    } else if (status === 'completed' || status === 'failed' || status === 'cancelled') {
      this.db
        .prepare(`UPDATE tasks SET status = ?, completed_at = ?, error = ? WHERE id = ?`)
        .run(status, now, error, id);
    } else {
      this.db.prepare(`UPDATE tasks SET status = ?, error = ? WHERE id = ?`).run(status, error, id);
    }
    return this.getTask(id);
  }

  reorderQueuedTasks(orderedIds: string[]): TaskRecord[] {
    const queued = this.db
      .prepare(`SELECT id FROM tasks WHERE status = 'queued' ORDER BY position ASC, created_at ASC`)
      .all() as Array<{ id: string }>;
    const queuedSet = new Set(queued.map((q) => q.id));

    const finalOrder: string[] = [];
    const seen = new Set<string>();
    for (const id of orderedIds) {
      if (queuedSet.has(id) && !seen.has(id)) {
        finalOrder.push(id);
        seen.add(id);
      }
    }
    for (const q of queued) {
      if (!seen.has(q.id)) {
        finalOrder.push(q.id);
      }
    }

    const update = this.db.prepare(`UPDATE tasks SET position = ? WHERE id = ?`);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      finalOrder.forEach((id, idx) => {
        update.run(idx + 1, id);
      });
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return this.listTasks();
  }

  deleteTask(id: string): boolean {
    const info = this.db.prepare(`DELETE FROM tasks WHERE id = ?`).run(id);
    return Number(info.changes) > 0;
  }

  appendEvent(taskId: string, type: TaskEventType, payload: Record<string, unknown>): TaskEventRecord {
    const now = new Date().toISOString();
    const seqRow = this.db
      .prepare(`SELECT COALESCE(MAX(seq), 0) AS max_seq FROM task_events WHERE task_id = ?`)
      .get(taskId) as { max_seq: number };
    const seq = Number(seqRow.max_seq) + 1;
    const info = this.db
      .prepare(`INSERT INTO task_events (task_id, seq, type, payload_json, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(taskId, seq, type, JSON.stringify(payload), now);
    return {
      id: Number(info.lastInsertRowid),
      taskId,
      seq,
      type,
      payload,
      createdAt: now
    };
  }

  getTaskEvents(taskId: string): TaskEventRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM task_events WHERE task_id = ? ORDER BY seq ASC`)
      .all(taskId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      taskId: String(r.task_id),
      seq: Number(r.seq),
      type: String(r.type) as TaskEventType,
      payload: JSON.parse(String(r.payload_json)) as Record<string, unknown>,
      createdAt: String(r.created_at)
    }));
  }

  addSteering(taskId: string, content: string): SteeringRecord {
    const id = `str_${crypto.randomBytes(6).toString('hex')}`;
    const now = new Date().toISOString();
    this.db
      .prepare(`INSERT INTO steering_messages (id, task_id, content, applied, created_at) VALUES (?, ?, ?, 0, ?)`)
      .run(id, taskId, content, now);
    return { id, taskId, content, applied: false, createdAt: now, appliedAt: null };
  }

  getPendingSteerings(taskId: string): SteeringRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM steering_messages WHERE task_id = ? AND applied = 0 ORDER BY created_at ASC`)
      .all(taskId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSteering(r));
  }

  getAllSteerings(taskId: string): SteeringRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM steering_messages WHERE task_id = ? ORDER BY created_at ASC`)
      .all(taskId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSteering(r));
  }

  markSteeringsApplied(ids: string[]): void {
    if (ids.length === 0) return;
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`UPDATE steering_messages SET applied = 1, applied_at = ? WHERE id = ?`);
    for (const id of ids) {
      stmt.run(now, id);
    }
  }

  getTaskDetail(id: string): TaskDetail | null {
    const task = this.getTask(id);
    if (!task) return null;
    return {
      ...task,
      events: this.getTaskEvents(id),
      steerings: this.getAllSteerings(id)
    };
  }

  logAudit(clientFingerprint: string, clientCn: string, action: string, detail: string): void {
    this.db
      .prepare(`INSERT INTO audit_log (client_fingerprint, client_cn, action, detail, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(clientFingerprint, clientCn, action, detail, new Date().toISOString());
  }

  getAuditLogs(limit = 50): Array<{ id: number; clientFingerprint: string; clientCn: string; action: string; detail: string; createdAt: string }> {
    const rows = this.db
      .prepare(`SELECT * FROM audit_log ORDER BY id DESC LIMIT ?`)
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      clientFingerprint: String(r.client_fingerprint),
      clientCn: String(r.client_cn),
      action: String(r.action),
      detail: String(r.detail),
      createdAt: String(r.created_at)
    }));
  }

  private mapProject(r: Record<string, unknown>): ProjectRecord {
    return {
      id: String(r.id),
      name: String(r.name),
      directory: String(r.directory),
      createdAt: String(r.created_at)
    };
  }

  private mapSession(r: Record<string, unknown>): SessionRecord {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      projectName: String(r.project_name),
      projectDirectory: String(r.project_directory),
      title: String(r.title),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
      taskCount: Number(r.task_count ?? 0),
      runningCount: Number(r.running_count ?? 0),
      queuedCount: Number(r.queued_count ?? 0)
    };
  }

  private mapTask(r: Record<string, unknown>): TaskRecord {
    return {
      id: String(r.id),
      sessionId: r.session_id ? String(r.session_id) : null,
      prompt: String(r.prompt),
      status: String(r.status) as TaskStatus,
      position: Number(r.position),
      model: String(r.model),
      thinkingBudget: Number(r.thinking_budget),
      liveSearch: Boolean(r.live_search),
      attachments: r.attachments ? JSON.parse(String(r.attachments)) : undefined,
      effort: r.effort ? String(r.effort) : undefined,
      clientCn: String(r.client_cn),
      createdAt: String(r.created_at),
      startedAt: r.started_at ? String(r.started_at) : null,
      completedAt: r.completed_at ? String(r.completed_at) : null,
      error: r.error ? String(r.error) : null
    };
  }

  private mapSteering(r: Record<string, unknown>): SteeringRecord {
    return {
      id: String(r.id),
      taskId: String(r.task_id),
      content: String(r.content),
      applied: Number(r.applied) === 1,
      createdAt: String(r.created_at),
      appliedAt: r.applied_at ? String(r.applied_at) : null
    };
  }
}
