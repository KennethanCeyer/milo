import type { QueueManager } from '../queue/manager.js';
import type { WorkspaceManager } from '../files/workspace.js';
import type { RuntimeKeyVault } from '../crypto/vault.js';

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export const MCP_TOOLS = [
  {
    name: 'agent_enqueue_task',
    description: 'Submit a new task to the Milo daemon sequential queue. Requires a valid client certificate unlock key.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Instruction or task prompt for the agent' },
        sessionId: { type: 'string', description: 'Optional session ID bound to a project directory' },
        model: { type: 'string', description: 'Use codex:<model> for a specific Codex model, codex for the default, or a Gemini model ID for Antigravity' },
        liveSearch: { type: 'boolean', description: 'Allow live web search for current public information' },
        effort: { type: 'string', description: 'Reasoning level supported by the model, or auto' },
        thinkingBudget: { type: 'number', description: 'Optional thinking token budget' }
      },
      required: ['prompt']
    }
  },
  {
    name: 'agent_list_queue',
    description: 'List active, queued, and recent tasks in the Milo daemon queue.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Maximum tasks to return (default 50)' }
      }
    }
  },
  {
    name: 'agent_get_task',
    description: 'Get full task details including thought trace, tool calls, answer text, and steering history.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Task ID (e.g., tsk_...)' }
      },
      required: ['taskId']
    }
  },
  {
    name: 'agent_reorder_queue',
    description: 'Reorder pending queued tasks by specifying their IDs in desired execution order.',
    inputSchema: {
      type: 'object',
      properties: {
        orderedIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Ordered array of queued task IDs'
        }
      },
      required: ['orderedIds']
    }
  },
  {
    name: 'agent_steer_task',
    description: 'Send a live steering instruction to a running or queued task.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Target task ID' },
        message: { type: 'string', description: 'Steering instruction to inject' }
      },
      required: ['taskId', 'message']
    }
  },
  {
    name: 'agent_cancel_task',
    description: 'Delete a queued task or cancel a currently running task.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Target task ID' }
      },
      required: ['taskId']
    }
  },
  {
    name: 'workspace_list_files',
    description: 'List files and folders inside the remote daemon workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path inside workspace (empty for root)' }
      }
    }
  },
  {
    name: 'workspace_read_file',
    description: 'Read a text/code file from the remote daemon workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative file path' }
      },
      required: ['path']
    }
  },
  {
    name: 'workspace_write_file',
    description: 'Create or update a text/code file in the remote daemon workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative file path' },
        content: { type: 'string', description: 'Full file content' }
      },
      required: ['path', 'content']
    }
  },
  {
    name: 'daemon_status',
    description: 'Inspect daemon health, vault lock state, queue depth, and active task.',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  }
];

export class McpHandler {
  private queue: QueueManager;
  private workspace: WorkspaceManager;
  private vault: RuntimeKeyVault;
  private startedAt: string;

  constructor(deps: {
    queue: QueueManager;
    workspace: WorkspaceManager;
    vault: RuntimeKeyVault;
  }) {
    this.queue = deps.queue;
    this.workspace = deps.workspace;
    this.vault = deps.vault;
    this.startedAt = new Date().toISOString();
  }

  async handle(
    req: JsonRpcRequest,
    auth: { clientCn: string; fingerprint: string; unlockKey?: string }
  ): Promise<JsonRpcResponse | null> {
    const id = req.id ?? null;

    if (req.method === 'notifications/initialized') {
      return null;
    }

    if (req.method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (req.method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: {
            tools: { listChanged: false }
          },
          serverInfo: {
            name: 'milo',
            version: '1.0.0'
          }
        }
      };
    }

    if (req.method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: MCP_TOOLS }
      };
    }

    if (req.method === 'tools/call') {
      const params = req.params ?? {};
      const toolName = String(params.name ?? '');
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      try {
        const output = this.callTool(toolName, args, auth);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
            isError: false
          }
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
            isError: true
          }
        };
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${req.method}` }
    };
  }

  private callTool(
    name: string,
    args: Record<string, unknown>,
    auth: { clientCn: string; fingerprint: string; unlockKey?: string }
  ): unknown {
    switch (name) {
      case 'agent_enqueue_task': {
        if (!this.vault.isUnlocked()) {
          if (!auth.unlockKey) {
            throw new Error('Vault is locked: request must include X-Client-Unlock-Key bound to client certificate');
          }
          this.vault.unlock(auth.fingerprint, auth.unlockKey);
        }
        return this.queue.enqueue({
          prompt: String(args.prompt ?? ''),
          clientCn: auth.clientCn,
          sessionId: typeof args.sessionId === 'string' ? args.sessionId : undefined,
          model: typeof args.model === 'string' ? args.model : undefined,
          liveSearch: args.liveSearch === true,
          effort: typeof args.effort === 'string' ? args.effort : undefined,
          thinkingBudget: typeof args.thinkingBudget === 'number' ? args.thinkingBudget : undefined
        });
      }
      case 'agent_list_queue': {
        const limit = typeof args.limit === 'number' ? args.limit : 50;
        return { tasks: this.queue.listTasks(limit) };
      }
      case 'agent_get_task': {
        const detail = this.queue.getTaskDetail(String(args.taskId ?? ''));
        if (!detail) throw new Error('Task not found');
        return detail;
      }
      case 'agent_reorder_queue': {
        const ids = Array.isArray(args.orderedIds) ? args.orderedIds.map(String) : [];
        return { tasks: this.queue.reorder(ids) };
      }
      case 'agent_steer_task': {
        return this.queue.steer(String(args.taskId ?? ''), String(args.message ?? ''));
      }
      case 'agent_cancel_task': {
        return this.queue.deleteOrCancel(String(args.taskId ?? ''));
      }
      case 'workspace_list_files': {
        return { entries: this.workspace.listDirectory(typeof args.path === 'string' ? args.path : '') };
      }
      case 'workspace_read_file': {
        return this.workspace.readTextFile(String(args.path ?? ''));
      }
      case 'workspace_write_file': {
        return this.workspace.writeTextFile(String(args.path ?? ''), String(args.content ?? ''));
      }
      case 'daemon_status': {
        return {
          status: 'ok',
          startedAt: this.startedAt,
          vault: this.vault.getStatus(),
          activeTaskId: this.queue.getActiveTaskId(),
          queueCount: this.queue.listTasks(200).filter((t) => t.status === 'queued' || t.status === 'running').length
        };
      }
      default:
        throw new Error(`Unknown MCP tool: ${name}`);
    }
  }
}
