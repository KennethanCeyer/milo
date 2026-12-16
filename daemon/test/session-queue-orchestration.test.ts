import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AgentRunner,
  executeWorkspaceTool,
  MAX_AGENT_ENQUEUES_PER_TASK,
  type ModelProvider,
  type StreamChunk
} from '../src/agent/runner.js';
import { createEncryptedVault, RuntimeKeyVault } from '../src/crypto/vault.js';
import { DaemonDatabase } from '../src/db/database.js';
import { WorkspaceManager } from '../src/files/workspace.js';
import { McpHandler } from '../src/mcp/handler.js';
import { QueueManager } from '../src/queue/manager.js';

function createTempSetup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-session-orch-'));
  const wsDir = path.join(tmp, 'workspace');
  fs.mkdirSync(path.join(wsDir, 'repos', 'up'), { recursive: true });
  fs.mkdirSync(path.join(wsDir, 'repos', 'upkit'), { recursive: true });
  fs.mkdirSync(path.join(wsDir, 'repos', 'upstudio'), { recursive: true });
  const workspace = new WorkspaceManager(wsDir);
  const db = new DaemonDatabase(':memory:');
  const devFp = 'a'.repeat(64);
  const { vault: vaultFile, clientUnlockKeys } = createEncryptedVault('test-gemini-key', [
    { label: 'dev-client', fingerprint: devFp }
  ]);
  const clientKey = clientUnlockKeys['dev-client'];
  const vault = new RuntimeKeyVault(vaultFile);
  vault.unlock(devFp, clientKey);
  return { tmp, wsDir, workspace, db, vault, devFp, clientKey };
}

describe('Single-writer session & queue orchestration tools', () => {
  it('orchestrates cross-project /goal enqueueing end-to-end through QueueManager', async () => {
    const { tmp, workspace, db, vault } = createTempSetup();
    try {
      const upProj = db.createProject({ name: 'up', directory: 'repos/up' });
      const upSession = db.createSession({ projectId: upProj.id, title: 'up main session' });
      const rootSession = db.createSession({ projectId: null, title: 'upstudio root' });

      let upstudioTurn = 0;
      const provider: ModelProvider = {
        async *streamTurn(params): AsyncGenerator<StreamChunk> {
          if (params.history.some((m) => m.text?.includes('Cross-repo coordinator'))) {
            if (upstudioTurn === 0) {
              upstudioTurn += 1;
              yield {
                kind: 'function_call',
                name: 'list_sessions',
                args: { project: 'up', limit: 20 }
              };
              yield {
                kind: 'function_call',
                name: 'enqueue_session_task',
                args: {
                  project: 'up',
                  prompt: '/goal Add DAP support to up debug',
                  effort: 'high',
                  clientRequestId: 'upstudio-goal-up-v1'
                }
              };
              yield {
                kind: 'function_call',
                name: 'enqueue_session_task',
                args: {
                  projectDirectory: 'repos/upkit',
                  prompt: '/goal Add IDE docking primitives to upkit',
                  sessionTitle: 'upkit IDE goals',
                  clientRequestId: 'upstudio-goal-upkit-v1'
                }
              };
              // Idempotent duplicate should not create a second task
              yield {
                kind: 'function_call',
                name: 'enqueue_session_task',
                args: {
                  project: 'up',
                  prompt: '/goal Add DAP support to up debug',
                  clientRequestId: 'upstudio-goal-up-v1'
                }
              };
              yield {
                kind: 'function_call',
                name: 'create_session',
                args: {
                  projectDirectory: 'repos/upstudio',
                  title: 'upstudio sub-session'
                }
              };
              yield {
                kind: 'function_call',
                name: 'list_queue_tasks',
                args: { status: 'all', limit: 20 }
              };
              yield {
                kind: 'function_call',
                name: 'get_task_detail',
                args: { taskId: 'tsk_missing_check' }
              };
              yield {
                kind: 'function_call',
                name: 'enqueue_session_task',
                args: {
                  sessionId: upSession.id,
                  prompt: '/goal Second queued up task',
                  clientRequestId: 'upstudio-goal-up-v2'
                }
              };
              yield {
                kind: 'function_call',
                name: 'enqueue_session_task',
                args: {
                  sessionId: upSession.id,
                  prompt: '/goal Third queued up task',
                  clientRequestId: 'upstudio-goal-up-v3'
                }
              };
              return;
            }
            if (upstudioTurn === 1) {
              upstudioTurn += 1;
              const upQueued = db.listTasks(20, upSession.id).filter((t) => t.status === 'queued');
              if (upQueued.length >= 2) {
                yield {
                  kind: 'function_call',
                  name: 'steer_session_task',
                  args: { taskId: upQueued[0].id, message: 'Keep it fast' }
                };
                yield {
                  kind: 'function_call',
                  name: 'reorder_session_queue',
                  args: { orderedIds: [upQueued[1].id, upQueued[0].id], sessionId: upSession.id }
                };
                yield {
                  kind: 'function_call',
                  name: 'cancel_or_requeue_task',
                  args: { taskId: upQueued[1].id, requeue: false }
                };
                return;
              }
            }
            yield { kind: 'text', text: 'All cross-project /goal tasks enqueued.' };
            return;
          }
          // Slightly slow down child tasks so second/third queued up tasks stay queued during turn 1
          await new Promise((r) => setTimeout(r, 30));
          yield { kind: 'text', text: 'Child goal executed cleanly.' };
        }
      };

      const runner = new AgentRunner({ workspace, provider });
      const queue = new QueueManager({
        db,
        vault,
        runner,
        autoLockOnDrain: false,
        maxConcurrentSessions: 4
      });

      const rootTask = queue.enqueue({
        prompt: 'Cross-repo coordinator: enqueue goals for up and upkit',
        clientCn: 'dev-client',
        sessionId: rootSession.id,
        model: 'gemini-4-neon',
        effort: 'high'
      });

      await queue.waitForIdle();
      // Give any newly triggered child workers a tick to finish too
      await queue.waitForIdle();

      const allTasks = db.listTasks(50);
      // Root task + up v1 + up v2 (v3 was deleted) + upkit task = 4
      expect(allTasks.length).toBe(4);
      expect(allTasks.every((t) => t.status === 'completed')).toBe(true);

      const upTasks = db.listTasks(20, upSession.id);
      expect(upTasks.length).toBe(2);
      expect(upTasks.some((t) => t.prompt === '/goal Add DAP support to up debug' && t.effort === 'high')).toBe(true);

      const upkitProject = db.findProjectByDirectory('repos/upkit');
      expect(upkitProject).not.toBeNull();
      const upkitSessions = db.listSessions().filter((s) => s.projectId === upkitProject!.id);
      expect(upkitSessions.length).toBe(1);
      expect(upkitSessions[0].title).toBe('upkit IDE goals');
      const upkitTasks = db.listTasks(20, upkitSessions[0].id);
      expect(upkitTasks.length).toBe(1);
      expect(upkitTasks[0].prompt).toBe('/goal Add IDE docking primitives to upkit');

      const rootDetail = db.getTaskDetail(rootTask.id);
      const toolResults = rootDetail!.events.filter((e) => e.type === 'tool_result');
      const dedupResult = toolResults[3].payload.result as Record<string, unknown>;
      expect(dedupResult.ok).toBe(true);
      expect(dedupResult.deduplicated).toBe(true);
    } finally {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('supports create_session, list_queue_tasks, get_task_detail, cancel_or_requeue_task, steer_session_task, reorder_session_queue, and safety guards', async () => {
    const { tmp, workspace, db, vault } = createTempSetup();
    try {
      const runner = new AgentRunner({ workspace });
      const queue = new QueueManager({
        db,
        vault,
        runner,
        autoLockOnDrain: false
      });
      // Lock vault so queued tasks remain queued for inspection/reordering/cancelling
      vault.lock();

      const orchestrator = {
        listProjects: () => db.listProjects(),
        listSessions: () => db.listSessions(),
        addOrGetProject: (input: { directory: string; name?: string; createIfMissing?: boolean }) => {
          const dir = input.directory.replace(/^\/+|\/+$/g, '');
          const existing = db.findProjectByDirectory(dir);
          if (existing) return { created: false, project: existing };
          if (input.createIfMissing) workspace.makeDirectory(dir);
          const project = db.createProject({ name: input.name || dir.split('/').pop() || dir, directory: dir });
          queue.notifySessionsChanged();
          return { created: true, project };
        },
        createSession: (input: Parameters<DaemonDatabase['createSession']>[0]) => db.createSession(input),
        enqueue: (input: Parameters<QueueManager['enqueue']>[0]) => queue.enqueue(input),
        listTasks: (limit?: number, sessionId?: string) => queue.listTasks(limit, sessionId),
        getTaskDetail: (taskId: string) => queue.getTaskDetail(taskId),
        deleteOrCancel: (taskId: string) => queue.deleteOrCancel(taskId),
        steer: (taskId: string, content: string, clientRequestId?: string) => queue.steer(taskId, content, clientRequestId),
        reorder: (orderedIds: string[], sessionId?: string) => queue.reorder(orderedIds, sessionId),
        notifySessionsChanged: () => queue.notifySessionsChanged()
      };

      // Unavailable orchestrator errors cleanly across all orchestration tools
      for (const toolName of [
        'list_sessions',
        'create_session',
        'enqueue_session_task',
        'list_queue_tasks',
        'get_task_detail',
        'cancel_or_requeue_task',
        'steer_session_task',
        'reorder_session_queue'
      ]) {
        const noOrch = await executeWorkspaceTool(workspace, toolName, {}, undefined, { db });
        expect(noOrch.ok).toBe(false);
      }

      const ctx = {
        db,
        queue: orchestrator,
        enqueuedCounter: { count: 0 },
        sessionId: null as string | null,
        taskId: 'tsk_current_self',
        model: 'gemini-4-neon',
        effort: 'high',
        thinkingBudget: 4096,
        clientCn: 'dev-client'
      };

      // 1. create_session by projectDirectory & by projectName
      const created1 = await executeWorkspaceTool(
        workspace,
        'create_session',
        {
          projectDirectory: 'repos/upstudio',
          projectName: 'upstudio',
          title: 'UpStudio macOS Verification',
          executionTarget: 'federated',
          hostName: 'Mac Studio',
          hostOs: 'macos',
          peerId: 'mac-runner'
        },
        undefined,
        ctx
      );
      expect(created1.ok).toBe(true);
      expect(created1.projectCreated).toBe(true);
      const studioSes = created1.session as { id: string; projectId: string };
      ctx.sessionId = studioSes.id;

      const created2 = await executeWorkspaceTool(
        workspace,
        'create_session',
        { projectName: 'up', title: 'up secondary' },
        undefined,
        ctx
      );
      expect(created2.ok).toBe(true);

      const created3 = await executeWorkspaceTool(
        workspace,
        'create_session',
        { projectName: 'upstudio', title: 'upstudio second' },
        undefined,
        ctx
      );
      expect(created3.ok).toBe(true);
      expect(created3.projectCreated).toBe(false);

      // 2. list_sessions (filtered + unfiltered) & create_session with hostOs variants
      const listedAll = await executeWorkspaceTool(workspace, 'list_sessions', {}, undefined, ctx);
      expect(listedAll.ok).toBe(true);
      const listed = await executeWorkspaceTool(workspace, 'list_sessions', { project: 'upstudio', limit: 10 }, undefined, ctx);
      expect(listed.ok).toBe(true);
      expect((listed.sessions as unknown[]).length).toBe(2);

      for (const hostOs of ['windows', 'linux', 'cloud']) {
        const c = await executeWorkspaceTool(
          workspace,
          'create_session',
          { projectId: studioSes.projectId, executionTarget: 'local', hostOs },
          undefined,
          ctx
        );
        expect(c.ok).toBe(true);
      }

      // Validation error branches
      expect((await executeWorkspaceTool(workspace, 'get_task_detail', { taskId: '' }, undefined, ctx)).ok).toBe(false);
      expect((await executeWorkspaceTool(workspace, 'cancel_or_requeue_task', { taskId: '' }, undefined, ctx)).ok).toBe(false);
      expect((await executeWorkspaceTool(workspace, 'cancel_or_requeue_task', { taskId: 'tsk_404' }, undefined, ctx)).ok).toBe(false);
      expect((await executeWorkspaceTool(workspace, 'steer_session_task', { taskId: '', message: 'x' }, undefined, ctx)).ok).toBe(false);
      expect((await executeWorkspaceTool(workspace, 'steer_session_task', { taskId: 'tsk_1', message: '' }, undefined, ctx)).ok).toBe(false);

      // 3. enqueue_session_task: default session, explicit sessionId, project with createSessionIfMissing=false
      const enqDefault = await executeWorkspaceTool(
        workspace,
        'enqueue_session_task',
        { prompt: '/goal Task 1 in current session', effort: 'medium' },
        undefined,
        ctx
      );
      expect(enqDefault.ok).toBe(true);
      const task1 = enqDefault.task as { id: string; sessionId: string; effort: string };
      expect(task1.sessionId).toBe(studioSes.id);
      expect(task1.effort).toBe('medium');

      const enqExplicit = await executeWorkspaceTool(
        workspace,
        'enqueue_session_task',
        { sessionId: studioSes.id, prompt: '/goal Task 2 in current session' },
        undefined,
        ctx
      );
      expect(enqExplicit.ok).toBe(true);
      const task2 = enqExplicit.task as { id: string };

      const enqNoSession = await executeWorkspaceTool(
        workspace,
        'enqueue_session_task',
        { projectDirectory: 'repos/upkit', createSessionIfMissing: false, prompt: '/goal fail' },
        undefined,
        ctx
      );
      expect(enqNoSession.ok).toBe(false);
      expect(String(enqNoSession.error)).toMatch(/No existing session/);

      const enqBadSession = await executeWorkspaceTool(
        workspace,
        'enqueue_session_task',
        { sessionId: 'ses_nonexistent', prompt: '/goal fail' },
        undefined,
        ctx
      );
      expect(enqBadSession.ok).toBe(false);

      const enqEmpty = await executeWorkspaceTool(workspace, 'enqueue_session_task', { prompt: '   ' }, undefined, ctx);
      expect(enqEmpty.ok).toBe(false);

      // 4. list_queue_tasks with filters
      const qActive = await executeWorkspaceTool(
        workspace,
        'list_queue_tasks',
        { status: 'active', project: 'upstudio', limit: 20 },
        undefined,
        ctx
      );
      expect(qActive.ok).toBe(true);
      expect((qActive.tasks as unknown[]).length).toBe(2);

      const qCompleted = await executeWorkspaceTool(
        workspace,
        'list_queue_tasks',
        { status: 'completed' },
        undefined,
        ctx
      );
      expect(qCompleted.ok).toBe(true);
      expect((qCompleted.tasks as unknown[]).length).toBe(0);

      // 5. steer_session_task & reorder_session_queue
      const steered = await executeWorkspaceTool(
        workspace,
        'steer_session_task',
        { taskId: task1.id, message: 'Focus on Retina capture first', clientRequestId: 'steer-1' },
        undefined,
        ctx
      );
      expect(steered.ok).toBe(true);

      const reordered = await executeWorkspaceTool(
        workspace,
        'reorder_session_queue',
        { orderedIds: [task2.id, task1.id], sessionId: studioSes.id },
        undefined,
        ctx
      );
      expect(reordered.ok).toBe(true);

      // 6. get_task_detail (with & without events)
      db.appendEvent(task1.id, 'content_delta', { text: 'Partial preview output' });
      const detail = await executeWorkspaceTool(
        workspace,
        'get_task_detail',
        { taskId: task1.id, includeEvents: true },
        undefined,
        ctx
      );
      expect(detail.ok).toBe(true);
      expect(detail.answerPreview).toBe('Partial preview output');
      expect(Array.isArray(detail.events)).toBe(true);

      // 7. cancel_or_requeue_task: self-cancel guard
      const selfCancel = await executeWorkspaceTool(
        workspace,
        'cancel_or_requeue_task',
        { taskId: 'tsk_current_self', requeue: true },
        undefined,
        ctx
      );
      expect(selfCancel.ok).toBe(false);
      expect(String(selfCancel.error)).toMatch(/Cannot cancel/);

      // 8. cancel_or_requeue_task: delete queued medium task and requeue as high
      const requeued = await executeWorkspaceTool(
        workspace,
        'cancel_or_requeue_task',
        {
          taskId: task1.id,
          requeue: true,
          effort: 'high',
          model: 'gemini-4-neon',
          clientRequestId: 'requeue-task1-high'
        },
        undefined,
        ctx
      );
      expect(requeued, JSON.stringify(requeued)).toMatchObject({ ok: true });
      expect((requeued.cancelled as { action: string }).action).toBe('deleted');
      const newTask = requeued.requeuedTask as { id: string; effort: string; prompt: string };
      expect(newTask.effort).toBe('high');
      expect(newTask.prompt).toBe('/goal Task 1 in current session');

      // 9. cancel_or_requeue_task on completed task keeps original and creates fresh copy
      db.updateTaskStatus(task2.id, 'completed');
      const requeueCompleted = await executeWorkspaceTool(
        workspace,
        'cancel_or_requeue_task',
        { taskId: task2.id, requeue: true, promptOverride: '/goal Re-run Task 2' },
        undefined,
        ctx
      );
      expect(requeueCompleted.ok).toBe(true);
      expect((requeueCompleted.cancelled as { action: string }).action).toBe('kept');
      expect((requeueCompleted.requeuedTask as { prompt: string }).prompt).toBe('/goal Re-run Task 2');

      // 10. Safety limit guard
      ctx.enqueuedCounter.count = MAX_AGENT_ENQUEUES_PER_TASK;
      const overLimit = await executeWorkspaceTool(
        workspace,
        'enqueue_session_task',
        { prompt: '/goal should fail over limit' },
        undefined,
        ctx
      );
      expect(overLimit.ok).toBe(false);
      expect(String(overLimit.error)).toMatch(/safety limit/i);

      const overLimitRequeue = await executeWorkspaceTool(
        workspace,
        'cancel_or_requeue_task',
        { taskId: newTask.id, requeue: true },
        undefined,
        ctx
      );
      expect(overLimitRequeue.ok).toBe(false);
    } finally {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('exposes session_list, agent_requeue_task, and clientRequestId parity over MCP', async () => {
    const { tmp, workspace, db, vault, devFp, clientKey } = createTempSetup();
    try {
      const slowProvider: ModelProvider = {
        async *streamTurn(params): AsyncGenerator<StreamChunk> {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 5000);
            params.signal.addEventListener('abort', () => {
              clearTimeout(timer);
              resolve();
            });
          });
          yield { kind: 'text', text: 'done' };
        }
      };
      const runner = new AgentRunner({ workspace, provider: slowProvider });
      const queue = new QueueManager({ db, vault, runner, autoLockOnDrain: false });
      vault.lock();
      const mcp = new McpHandler({ queue, workspace, vault, db });
      const auth = { clientCn: 'pc-mcp', fingerprint: devFp, unlockKey: clientKey };

      const upProj = db.createProject({ name: 'up', directory: 'repos/up' });
      const ses = db.createSession({ projectId: upProj.id, title: 'MCP up session' });

      const listRes = (await mcp.handle(
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'session_list', arguments: { project: 'up' } } },
        auth
      )) as { result: { content: Array<{ text: string }> } };
      const parsedList = JSON.parse(listRes.result.content[0].text) as { sessions: Array<{ id: string }> };
      expect(parsedList.sessions).toHaveLength(1);
      expect(parsedList.sessions[0].id).toBe(ses.id);

      // Lock vault before enqueue so task stays queued for requeue test (agent_enqueue_task unlocks vault)
      const enq1Res = (await mcp.handle(
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'agent_enqueue_task',
            arguments: {
              sessionId: ses.id,
              prompt: '/goal MCP goal',
              model: 'gemini-4-neon',
              effort: 'medium',
              clientRequestId: 'mcp-req-1'
            }
          }
        },
        auth
      )) as { result: { content: Array<{ text: string }> } };
      const task1 = JSON.parse(enq1Res.result.content[0].text) as { id: string; effort: string };

      const enq2Res = (await mcp.handle(
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'agent_enqueue_task',
            arguments: {
              sessionId: ses.id,
              prompt: '/goal MCP goal',
              clientRequestId: 'mcp-req-1'
            }
          }
        },
        auth
      )) as { result: { content: Array<{ text: string }> } };
      const task1Dup = JSON.parse(enq2Res.result.content[0].text) as { id: string };
      expect(task1Dup.id).toBe(task1.id);

      const reqRes = (await mcp.handle(
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'agent_requeue_task',
            arguments: {
              taskId: task1.id,
              effort: 'high',
              clientRequestId: 'mcp-req-1-high'
            }
          }
        },
        auth
      )) as { result: { content: Array<{ text: string }> } };
      // Test unfiltered session_list & error paths in MCP
      const allListRes = (await mcp.handle(
        { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'session_list', arguments: { limit: 10 } } },
        auth
      )) as { result: { content: Array<{ text: string }> } };
      expect(JSON.parse(allListRes.result.content[0].text).sessions.length).toBeGreaterThanOrEqual(1);

      const badReqRes = (await mcp.handle(
        { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'agent_requeue_task', arguments: { taskId: 'tsk_nope' } } },
        auth
      )) as { result: { isError: boolean } };
      expect(badReqRes.result.isError).toBe(true);

      const reqPayload = JSON.parse(reqRes.result.content[0].text) as { task: { id: string; effort: string; prompt: string } };
      expect(reqPayload.task.effort).toBe('high');
      expect(reqPayload.task.prompt).toBe('/goal MCP goal');
      expect(reqPayload.task.id).not.toBe(task1.id);
      await queue.beginGracefulDrain(1000);
    } finally {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
