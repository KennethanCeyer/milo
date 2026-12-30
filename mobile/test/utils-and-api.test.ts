import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bootstrapPairFromHash,
  DaemonApiClient,
  getStoredServerUrl,
  getStoredUnlockKey,
  setStoredServerUrl,
  setStoredUnlockKey
} from '../src/api/client';
import { formatBytes, formatDuration, looksLikeWorkspaceFile, parseInlineTokens, parseRichMessage } from '../src/utils/fileLinks';
import { inferLanguageFromPath } from '../src/components/CodeEditorView';
import { formatErrorMessage, isClientCertificateError, isVaultLockedError, MILO_ERROR_MESSAGES } from '../src/utils/formatError';

describe('formatErrorMessage', () => {
  it('unwraps nested JSON API errors into concise human-readable summaries', () => {
    const nested = JSON.stringify({
      error: {
        code: 400,
        message: JSON.stringify({
          error: { code: 400, message: 'Function call is missing a thought_signature in functionCall parts' }
        })
      }
    });
    const res1 = formatErrorMessage(nested);
    expect(res1.summary).toContain('Invalid model request format');
    expect(res1.detail).toContain('thought_signature');

    expect(formatErrorMessage('Vault is locked (403)').summary).toBe(MILO_ERROR_MESSAGES.vaultLocked);
    expect(formatErrorMessage('Rate limit 429 exceeded').summary).toContain('Rate limit exceeded');
    expect(formatErrorMessage('Cancelled by user').summary).toContain('Task was cancelled');
    expect(formatErrorMessage('Failed to fetch').summary).toContain('Network connection interrupted');
    expect(formatErrorMessage('Short custom error').summary).toBe('Short custom error');
    expect(formatErrorMessage(JSON.stringify({ message: 'x'.repeat(120) })).summary).toContain('An error occurred');
  });

  it('distinguishes server RAM Vault lock errors from mTLS client certificate errors', () => {
    const vaultCases = [
      'Vault locked: unlock key or passphrase required to decrypt API key',
      'Vault locked: X-Client-Unlock-Key required',
      'X-Client-Unlock-Key header or passphrase required',
      'Vault is locked: an authorized client certificate with unlock key is required',
      'Vault must be unlocked before setting or rotating the Vault Passphrase',
      'Vault key decryption failed',
      'Certificate-bound key decryption failed',
      JSON.stringify({ error: 'Vault locked: unlock key or passphrase required to decrypt API key' })
    ];
    for (const msg of vaultCases) {
      const formatted = formatErrorMessage(msg);
      expect(isVaultLockedError(msg)).toBe(true);
      expect(isClientCertificateError(msg)).toBe(false);
      expect(formatted.summary).toBe(MILO_ERROR_MESSAGES.vaultLocked);
      expect(formatted.summary).toContain('RAM Vault is locked');
      expect(formatted.summary).toContain('Settings');
      expect(formatted.summary).toContain('Certificate Unlock Key');
      expect(formatted.summary).toContain('Passphrase');
      expect(formatted.summary).toContain('agy:*');
      expect(formatted.detail).toBeTruthy();
    }

    const certCases = [
      'Authorized client certificate required',
      'Client certificate is not authorized',
      JSON.stringify({ error: 'Authorized client certificate required' })
    ];
    for (const msg of certCases) {
      const formatted = formatErrorMessage(msg);
      expect(isVaultLockedError(msg)).toBe(false);
      expect(isClientCertificateError(msg)).toBe(true);
      expect(formatted.summary).toBe(MILO_ERROR_MESSAGES.certRequired);
      expect(formatted.summary).not.toContain('RAM Vault');
    }

    // Generic 401/403 authentication errors do not falsely blame vault lock
    const genericAuth = formatErrorMessage(JSON.stringify({ error: { code: 401, message: 'Authentication required' } }));
    expect(genericAuth.summary).toBe(MILO_ERROR_MESSAGES.authRequired);
  });
});

describe('fileLinks utilities', () => {
  it('renders incomplete and extended fence headers while a message is streaming', () => {
    for (const language of ['c++', 'c#', 'objective-c', 'ts']) {
      expect(parseRichMessage('```' + language + ' title="sample"\npartial')).toEqual([
        { kind: 'code_block', language, code: 'partial' }
      ]);
    }
  });

  it('parses workspace links, file:// links, inline backtick paths, code blocks, and lists', () => {
    expect(looksLikeWorkspaceFile('src/app.ts')).toBe(true);
    expect(looksLikeWorkspaceFile('repos/dst-mods/yes-chef/modmain.lua')).toBe(true);
    expect(looksLikeWorkspaceFile('repos/up/main.go')).toBe(true);
    expect(looksLikeWorkspaceFile('media/demo.mp4')).toBe(true);
    expect(looksLikeWorkspaceFile('https://example.com/a.ts')).toBe(false);
    expect(looksLikeWorkspaceFile('../etc/passwd.txt')).toBe(false);
    expect(looksLikeWorkspaceFile('plainword')).toBe(false);

    const tokens = parseInlineTokens('Open [app.ts](workspace://src/app.ts), [pic](file:///media/pic.png), `notes/readme.md`, and `const x = 1` plus [web](https://google.com).');
    expect(tokens.filter((t) => t.kind === 'file_link')).toEqual([
      { kind: 'file_link', label: 'app.ts', path: 'src/app.ts' },
      { kind: 'file_link', label: 'pic', path: 'media/pic.png' },
      { kind: 'file_link', label: 'readme.md', path: 'notes/readme.md' }
    ]);
    expect(tokens.some((t) => t.kind === 'code' && t.value === 'const x = 1')).toBe(true);
    expect(tokens.some((t) => t.kind === 'external_link' && t.href === 'https://google.com')).toBe(true);

    const mdTokens = parseInlineTokens('**Root file ([main.go](workspace://repos/up/main.go)):** *italic* ~~old~~ __strong2__');
    expect(mdTokens[0].kind).toBe('strong');
    expect(mdTokens.some((t) => t.kind === 'em')).toBe(true);
    expect(mdTokens.some((t) => t.kind === 'del')).toBe(true);

    const blocks = parseRichMessage('# Summary\n\nCheck [demo.ts](workspace://demo.ts)\n\n- item one\n- item two\n\n1. first\n2. second\n\n```ts\nconst a = 1;\n```');
    expect(blocks.map((b) => b.kind)).toEqual(['heading', 'paragraph', 'list', 'ordered_list', 'code_block']);

    const tableMd = [
      'Intro paragraph',
      '| Platform | Support | Monthly Cost |',
      '| :--- | :---: | ---: |',
      '| **Linux** | `a | b` | $18 |',
      '| Windows \\| Server | Line 1<br>Line 2 | [cfg](workspace://config.json) |',
      '| macOS | Short |',
      '',
      '---',
      '',
      '> Quoted note one',
      '> Quoted note two'
    ].join('\n');
    const richBlocks = parseRichMessage(tableMd);
    expect(richBlocks.map((b) => b.kind)).toEqual(['paragraph', 'table', 'hr', 'blockquote']);
    const tbl = richBlocks[1];
    expect(tbl.kind).toBe('table');
    if (tbl.kind === 'table') {
      expect(tbl.alignments).toEqual(['left', 'center', 'right']);
      expect(tbl.headers).toHaveLength(3);
      expect(tbl.rows).toHaveLength(3);
      expect(tbl.rows[0][1]).toEqual([{ kind: 'code', value: 'a | b' }]);
      expect(tbl.rows[1][0]).toEqual([{ kind: 'text', value: 'Windows | Server' }]);
      expect(tbl.rows[1][1].some((t) => t.kind === 'line_break')).toBe(true);
      expect(tbl.rows[1][2]).toEqual([{ kind: 'file_link', label: 'cfg', path: 'config.json' }]);
      expect(tbl.rows[2][2]).toEqual([]);
    }
    const quote = richBlocks[3];
    expect(quote.kind).toBe('blockquote');
    if (quote.kind === 'blockquote') {
      expect(quote.lines).toHaveLength(2);
    }

    // Streaming table with header + separator only, and non-table setext / mismatched columns
    const streamingTable = parseRichMessage('| Col A | Col B |\n| --- | --- |');
    expect(streamingTable).toHaveLength(1);
    expect(streamingTable[0].kind).toBe('table');

    const nonTable = parseRichMessage('Plain title\n---\nNot | a | table\n| --- |');
    expect(nonTable.some((b) => b.kind === 'table')).toBe(false);
    expect(nonTable.some((b) => b.kind === 'hr')).toBe(true);

    // GFM task lists and ***bold italic*** inline formatting
    const taskBlocks = parseRichMessage('- [x] ***Done*** task\n- [ ] Pending task\n- Regular bullet');
    expect(taskBlocks[0].kind).toBe('task_list');
    if (taskBlocks[0].kind === 'task_list') {
      expect(taskBlocks[0].items).toHaveLength(2);
      expect(taskBlocks[0].items[0].checked).toBe(true);
      expect(taskBlocks[0].items[0].tokens[0]).toEqual({
        kind: 'strong',
        children: [{ kind: 'em', children: [{ kind: 'text', value: 'Done' }] }]
      });
      expect(taskBlocks[0].items[1].checked).toBe(false);
    }
    expect(taskBlocks[1].kind).toBe('list');

    expect(inferLanguageFromPath('repos/dst-mods/yes-chef/modmain.lua')).toBe('lua');
    expect(inferLanguageFromPath('repos/up/main.go')).toBe('go');
    expect(inferLanguageFromPath('Dockerfile')).toBe('dockerfile');
    expect(inferLanguageFromPath('Makefile')).toBe('shell');
    expect(inferLanguageFromPath('README')).toBeUndefined();

    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(3 * 1024 * 1024)).toBe('3.0 MB');
    expect(formatDuration(0)).toBe('0:00');
    expect(formatDuration(125)).toBe('2:05');
    expect(formatDuration(-5)).toBe('0:00');
  });
});

describe('DaemonApiClient & pair hash bootstrap', () => {
  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('extracts #pair= unlock key from hash and stores settings', () => {
    const fakeLoc = { hash: '#pair=my-secret-unlock', pathname: '/', search: '' } as Location;
    expect(bootstrapPairFromHash(fakeLoc)).toBe('my-secret-unlock');
    expect(getStoredUnlockKey()).toBe('my-secret-unlock');

    expect(bootstrapPairFromHash({ hash: '', pathname: '/', search: '' } as Location)).toBeNull();
    expect(bootstrapPairFromHash({ hash: '#other=1', pathname: '/', search: '' } as Location)).toBeNull();

    setStoredUnlockKey('');
    expect(getStoredUnlockKey()).toBe('');
    setStoredServerUrl('https://example.local:8443/');
    expect(getStoredServerUrl()).toBe('https://example.local:8443');
    setStoredServerUrl('');
    expect(getStoredServerUrl()).toBe('');
  });

  it('calls all REST endpoints with X-Client-Unlock-Key and handles SSE subscriptions', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/error')) {
        return new Response(JSON.stringify({ error: 'Denied' }), { status: 403 });
      }
      return new Response(JSON.stringify({ ok: true, tasks: [], entries: [] }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const api = new DaemonApiClient({ baseUrl: 'https://daemon.test:8443/', unlockKey: 'k123' });
    api.setBaseUrl('https://daemon.test:8443');
    api.setUnlockKey('k456');
    expect(api.getBaseUrl()).toBe('https://daemon.test:8443');
    expect(api.getUnlockKey()).toBe('k456');
    expect(api.mediaUrl('media/a.mp4')).toContain('media%2Fa.mp4');

    await api.getStatus();
    await api.unlockVault();
    await api.lockVault();
    await api.listProjects();
    await api.createProject('Backend', 'src', true);
    await api.deleteProject('prj_1');
    await api.listSessions();
    await api.createSession('prj_1', 'Audit');
    await api.renameSession('ses_1', 'Audit 2');
    await api.deleteSession('ses_1');
    await api.listQueue();
    await api.listQueue('ses_1');
    await api.getTaskDetail('tsk_1');
    await api.enqueueTask('hello', 'gemini-4-neon', 4096, 'ses_1');
    await api.reorderQueue(['tsk_2', 'tsk_1']);
    await api.steerTask('tsk_1', 'faster');
    await api.deleteOrCancelTask('tsk_1');
    await api.listFiles('src');
    await api.listFiles('', 'demo');
    await api.makeDirectory('src/new');
    await api.statFile('src/a.ts');
    await api.readTextFile('src/a.ts');
    await api.saveTextFile('src/a.ts', 'x');
    await api.deleteFile('src/a.ts');

    expect(fetchMock).toHaveBeenCalledTimes(24);
    const firstHeaders = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(firstHeaders['X-Client-Unlock-Key']).toBe('k456');

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Locked' }), { status: 403 }));
    await expect(api.unlockVault()).rejects.toThrow('Locked');

    // Mock EventSource
    const listeners: Record<string, (e: MessageEvent) => void> = {};
    let closed = false;
    class MockES {
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      addEventListener(name: string, fn: (e: MessageEvent) => void) {
        listeners[name] = fn;
      }
      close() {
        closed = true;
      }
    }
    vi.stubGlobal('EventSource', MockES);

    const onSnapshot = vi.fn();
    const onQueueUpdated = vi.fn();
    const onTaskEvent = vi.fn();
    const onVaultStatus = vi.fn();
    const onConnectionChange = vi.fn();

    const unsub = api.subscribeEvents({ onSnapshot, onQueueUpdated, onTaskEvent, onVaultStatus, onConnectionChange });
    listeners['snapshot']?.({ data: JSON.stringify({ tasks: [], vault: { unlocked: true }, activeTaskId: null }) } as MessageEvent);
    listeners['queue_updated']?.({ data: JSON.stringify({ tasks: [] }) } as MessageEvent);
    listeners['task_event']?.({ data: JSON.stringify({ taskId: 'tsk_1', event: { id: 1 } }) } as MessageEvent);
    listeners['vault_status']?.({ data: JSON.stringify({ unlocked: false }) } as MessageEvent);
    expect(onSnapshot).toHaveBeenCalled();
    expect(onQueueUpdated).toHaveBeenCalled();
    expect(onTaskEvent).toHaveBeenCalled();
    expect(onVaultStatus).toHaveBeenCalled();
    unsub();
    expect(closed).toBe(true);
  });
});
