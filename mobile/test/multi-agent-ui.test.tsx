import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { DaemonApiClient, type DaemonStatusResponse } from '../src/api/client';
import { AgentPicker } from '../src/components/AgentPicker';
import { DirectoryPickerModal } from '../src/components/DirectoryPickerModal';
import { SettingsSheet } from '../src/components/SettingsSheet';
import { TwoFactorSettings } from '../src/components/TwoFactorSettings';
import { meetsModelMinimum, useModels } from '../src/useModels';
import {
  AGENT_PROVIDER_ORDER,
  detectProvider,
  effortLabel,
  modelLabel,
  providerIcon,
  providerLabel,
  type AgentProviderInfo,
  type ModelOption
} from '../src/utils/formatError';

const ALL_PROVIDERS: AgentProviderInfo[] = [
  {
    id: 'codex',
    name: 'Codex',
    shortName: 'Codex',
    description: 'OpenAI Codex CLI',
    icon: 'ri-openai-fill',
    kind: 'cli',
    modelPrefix: 'codex:',
    defaultModel: 'codex:gpt-6.3-astra',
    available: true,
    configured: true,
    binaryFound: true,
    authSource: 'oauth',
    statusDetail: 'Ready (Vault login)'
  },
  {
    id: 'agy',
    name: 'AGY',
    shortName: 'AGY',
    description: 'AGY CLI with Google OAuth',
    icon: 'ri-sparkling-2-fill',
    kind: 'cli',
    modelPrefix: 'agy:',
    defaultModel: 'agy:gemini-4-neon',
    available: true,
    configured: true,
    binaryFound: true,
    authSource: 'oauth',
    statusDetail: 'Ready (OAuth CLI)'
  },
  {
    id: 'gemini',
    name: 'Gemini',
    shortName: 'Gemini',
    description: 'Google Gemini API',
    icon: 'ri-gemini-fill',
    kind: 'api',
    modelPrefix: '',
    defaultModel: 'gemini-4-neon',
    available: true,
    configured: true,
    binaryFound: true,
    authSource: 'api_key',
    statusDetail: 'Ready (Vault API key)'
  },
  {
    id: 'claude',
    name: 'Claude Code',
    shortName: 'Claude',
    description: 'Anthropic Claude Code CLI',
    icon: 'ri-claude-fill',
    kind: 'cli',
    modelPrefix: 'claude:',
    defaultModel: 'claude:claude-sonnet-4-6',
    available: true,
    configured: true,
    binaryFound: true,
    authSource: 'api_key',
    statusDetail: 'Ready (CLI + API key)'
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    shortName: 'OpenCode',
    description: 'OpenCode multi-provider CLI',
    icon: 'ri-code-box-line',
    kind: 'cli',
    modelPrefix: 'opencode:',
    defaultModel: 'opencode:anthropic/claude-sonnet-4-5',
    available: true,
    configured: true,
    binaryFound: true,
    authSource: 'cli',
    statusDetail: 'Ready (OpenCode CLI)'
  },
  {
    id: 'aider',
    name: 'Aider',
    shortName: 'Aider',
    description: 'Aider CLI',
    icon: 'ri-git-branch-line',
    kind: 'cli',
    modelPrefix: 'aider:',
    defaultModel: 'aider:claude-sonnet-4-5',
    available: false,
    configured: false,
    binaryFound: false,
    authSource: 'api_key',
    statusDetail: 'CLI not installed'
  }
];

const MULTI_MODELS: ModelOption[] = [
  { id: 'codex:gpt-6.3-astra', label: 'GPT-6.3 Astra', provider: 'codex', efforts: ['low', 'high'], defaultEffort: 'high' },
  { id: 'agy:gemini-4-neon', label: 'Gemini Neon', provider: 'agy', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
  { id: 'gemini-4-neon', label: 'Gemini 4 Neon', provider: 'gemini', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
  { id: 'claude:claude-sonnet-4-6', label: 'Claude Sonnet 4.6', provider: 'claude', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'medium' },
  { id: 'opencode:anthropic/claude-sonnet-4-5', label: 'Anthropic / Claude Sonnet 4.5', provider: 'opencode', efforts: ['auto', 'high'], defaultEffort: 'auto' }
];

describe('Neutral multi-agent helpers, AgentPicker, and SettingsSheet', () => {
  it('detects, labels, icons, and filters models across all 6 providers without Antigravity hardcoding', () => {
    expect(AGENT_PROVIDER_ORDER).toEqual(['codex', 'agy', 'gemini', 'claude', 'opencode', 'aider']);
    expect(detectProvider('gemini-4-neon')).toBe('gemini');
    expect(detectProvider('agy:gemini-4-neon')).toBe('agy');
    expect(detectProvider('codex:gpt-6.3-astra')).toBe('codex');
    expect(detectProvider('claude:claude-sonnet-4-6')).toBe('claude');
    expect(detectProvider('opencode:anthropic/claude-sonnet-4-5')).toBe('opencode');
    expect(detectProvider('gemini-cli:gemini-2.5-pro')).toBe('gemini');
    expect(detectProvider('aider:claude-sonnet-4-5')).toBe('aider');

    expect(providerLabel('agy')).toBe('AGY');
    expect(providerLabel('gemini')).toBe('Gemini');
    expect(providerLabel('codex')).toBe('Codex');
    expect(providerLabel('claude')).toBe('Claude Code');
    expect(providerLabel('opencode')).toBe('OpenCode');
    expect(providerLabel('gemini-cli')).toBe('Gemini');
    expect(providerLabel('aider')).toBe('Aider');
    expect(providerLabel('custom')).toBe('Custom');

    expect(providerIcon('agy')).toBe('ri-sparkling-2-fill');
    expect(providerIcon('gemini')).toBe('ri-gemini-fill');
    expect(providerIcon('codex')).toBe('ri-openai-fill');
    expect(providerIcon('claude')).toBe('ri-claude-fill');
    expect(providerIcon('opencode')).toBe('ri-code-box-line');
    expect(providerIcon('aider')).toBe('ri-git-branch-line');

    expect(modelLabel('codex')).toBe('Codex');
    expect(modelLabel('agy')).toBe('AGY');
    expect(modelLabel('agy:gemini-4-neon')).toBe('4 Neon');
    expect(modelLabel('claude')).toBe('Claude Code');
    expect(modelLabel('opencode')).toBe('OpenCode');
    expect(modelLabel('gemini-cli')).toBe('Gemini');
    expect(modelLabel('aider')).toBe('Aider');
    expect(modelLabel('opencode:anthropic/claude-sonnet-4-5')).toBe('Anthropic / Claude Sonnet 4 5');
    expect(effortLabel('xhigh')).toBe('XHigh');

    expect(meetsModelMinimum('agy:gemini-4-neon')).toBe(true);
    expect(meetsModelMinimum('gemini-4-neon')).toBe(true);
    expect(meetsModelMinimum('gemini-3.8-flash')).toBe(false);
    expect(meetsModelMinimum('codex:gpt-6.3-astra')).toBe(true);
    expect(meetsModelMinimum('codex:gpt-6.2-sol')).toBe(false);
    expect(meetsModelMinimum('claude:claude-sonnet-4-6')).toBe(true);
    expect(meetsModelMinimum('opencode:anthropic/claude-sonnet-4-5')).toBe(true);
    expect(meetsModelMinimum('aider:claude-sonnet-4-5')).toBe(true);
  });

  it('renders all providers in AgentPicker and SettingsSheet with neutral labels and zero Antigravity copy', async () => {
    const onChange = vi.fn();
    const { container } = render(
      <AgentPicker
        compact
        model="claude:claude-sonnet-4-6"
        models={MULTI_MODELS}
        connected={true}
        providers={ALL_PROVIDERS}
        onChange={onChange}
      />
    );

    expect(container.textContent).not.toMatch(/antigravity/i);
    const select = screen.getByLabelText('Model') as HTMLSelectElement;
    expect(Array.from(select.querySelectorAll('optgroup'), (g) => g.label)).toEqual([
      'Codex',
      'AGY',
      'Gemini',
      'Claude Code',
      'OpenCode',
      'Aider'
    ]);
    fireEvent.change(select, { target: { value: 'opencode:anthropic/claude-sonnet-4-5' } });
    expect(onChange).toHaveBeenCalledWith('opencode:anthropic/claude-sonnet-4-5');

    const api = new DaemonApiClient('', 'test-unlock');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ providers: ALL_PROVIDERS }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    );
    const provRes = await api.getProviders();
    expect(provRes.providers).toHaveLength(6);
    fetchSpy.mockRestore();

    const status: DaemonStatusResponse = {
      status: 'ok',
      startedAt: new Date().toISOString(),
      client: { cn: 'pc', fingerprint: 'a'.repeat(64) },
      vault: { unlocked: true, codexConfigured: true, unlockedBy: 'pc', unlockedAt: new Date().toISOString(), authorizedClients: 2 },
      providers: ALL_PROVIDERS,
      activeTaskId: null
    };

    const settingsRender = render(
      <SettingsSheet
        open={true}
        onClose={() => {}}
        status={status}
        unlockKey="test-unlock"
        api={api}
        liveSearch={false}
        onLiveSearch={() => {}}
        selection={{
          models: MULTI_MODELS,
          model: 'claude:claude-sonnet-4-6',
          current: MULTI_MODELS[2],
          efforts: ['low', 'medium', 'high', 'max'],
          effort: 'medium',
          loading: false,
          stale: ['gemini', 'claude'],
          providers: ALL_PROVIDERS,
          refresh: vi.fn(),
          select: vi.fn(),
          reuse: vi.fn(),
          changeEffort: vi.fn()
        }}
        themePref="dark"
        onSaveUnlockKey={async () => {}}
        onLockVault={async () => {}}
        onChangeModel={onChange}
        onChangeTheme={() => {}}
      />
    );

    expect(settingsRender.container.textContent).not.toMatch(/antigravity/i);
    expect(screen.getByTestId('agent-providers-panel')).toBeInTheDocument();
    expect(screen.getByTestId('provider-row-agy')).toHaveTextContent('AGY');
    expect(screen.getByTestId('provider-row-claude')).toHaveTextContent('Claude Code');
    expect(screen.getByTestId('provider-row-opencode')).toHaveTextContent('OpenCode');
    expect(screen.getByTestId('provider-row-aider')).toHaveTextContent('CLI not installed');
    expect(screen.getByText('Could not refresh Gemini, Claude Code. Retry when idle.')).toBeInTheDocument();
  });

  it('exercises useModels multi-provider reuse, changeEffort, refresh failure, and client provider/repo/concurrency endpoints', async () => {
    localStorage.clear();
    localStorage.setItem('milo_model_v1', 'gemini-4-neon');
    localStorage.setItem('milo_effort_v1', 'max');

    const api = new DaemonApiClient('', 'unlock-123');
    const getModelsSpy = vi
      .spyOn(api, 'getModels')
      .mockResolvedValueOnce({ models: MULTI_MODELS, stale: [], providers: ALL_PROVIDERS })
      .mockRejectedValueOnce(new Error('offline'));

    const { result } = renderHook(() => useModels(api));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.models).toHaveLength(5);
    expect(result.current.effort).toBe('xhigh');

    act(() => {
      result.current.select('claude:claude-sonnet-4-6');
    });
    expect(result.current.model).toBe('claude:claude-sonnet-4-6');

    act(() => {
      result.current.changeEffort('max');
    });
    expect(result.current.effort).toBe('max');

    act(() => {
      result.current.reuse({
        id: 't1',
        sessionId: 's1',
        prompt: 'p',
        model: 'codex:gpt-6.3-astra',
        thinkingBudget: 24576,
        status: 'completed',
        position: 0,
        clientCn: 'pc',
        createdAt: '',
        startedAt: null,
        finishedAt: null,
        error: null
      });
    });
    expect(result.current.model).toBe('codex:gpt-6.3-astra');

    await act(async () => {
      await result.current.refresh(true);
    });
    expect(result.current.stale).toEqual(['codex', 'agy']);
    getModelsSpy.mockRestore();

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ concurrency: { maxConcurrentSessions: 6, allowConcurrentCodex: true, activeSessions: 0, min: 1, max: 16 } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ projects: [], added: [] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ repoPath: 'repos/demo', cloned: true }), { status: 200 }));

    const conc = await api.getConcurrencySettings();
    expect(conc.concurrency.maxConcurrentSessions).toBe(6);
    await api.autoSyncProjects('repos');
    await api.addWorkspaceRepo({ url: 'owner/demo', autoAddProject: true });
    fetchSpy.mockRestore();
  });

  it('exercises DirectoryPickerModal breadcrumbs and TwoFactorSettings cancel flow', async () => {
    const api = new DaemonApiClient('', 'unlock-123');
    const listSpy = vi.spyOn(api, 'listFiles').mockResolvedValue({
      entries: [{ name: 'sub', path: 'repos/sub', kind: 'directory', size: 0, modifiedAt: '' }]
    });
    const onSelect = vi.fn();
    render(<DirectoryPickerModal open={true} initialPath="repos/milo" api={api} onClose={() => {}} onSelect={onSelect} />);
    await waitFor(() => expect(listSpy).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: 'repos' }));
    fireEvent.click(screen.getByRole('button', { name: 'Workspace' }));
    listSpy.mockRestore();

    const setupSpy = vi.spyOn(api, 'beginTwoFactorSetup').mockResolvedValue({
      setup: {
        secret: 'JBSWY3DPEHPK3PXP',
        otpauthUri: 'otpauth://totp/Milo:pc?secret=JBSWY3DPEHPK3PXP&issuer=Milo',
        qrSvg: '<svg></svg>',
        label: 'Authenticator',
        expiresAt: new Date(Date.now() + 600_000).toISOString()
      }
    });
    render(
      <TwoFactorSettings
        api={api}
        twoFactor={{ enabled: false, verified: true, remainingRecoveryCodes: 0, enforceOnMcp: false, lockedOut: false, retryAfterSec: 0 }}
        onStatusChange={() => {}}
      />
    );
    fireEvent.click(screen.getByTestId('twofa-start-setup-btn'));
    await waitFor(() => expect(screen.getByTestId('twofa-confirm-btn')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('twofa-confirm-btn')).not.toBeInTheDocument());
    setupSpy.mockRestore();
  });

  it('recovers selectable models and auto-switches off unconfigured Gemini when /api/models returns empty while providers are ready', async () => {
    localStorage.clear();
    localStorage.setItem('milo_model_v1', 'gemini-4-neon');

    const readyWithoutGemini = ALL_PROVIDERS.map((p) =>
      p.id === 'codex' || p.id === 'agy'
        ? { ...p, available: true, configured: true }
        : { ...p, available: false, configured: false, statusDetail: 'Not configured' }
    );

    const api = new DaemonApiClient('', 'unlock-123');
    const getModelsSpy = vi.spyOn(api, 'getModels').mockResolvedValueOnce({
      models: [],
      stale: ['codex'],
      providers: readyWithoutGemini
    });

    const { result } = renderHook(() => useModels(api));
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.models.map((m) => m.id)).toEqual(['codex:gpt-6.3-astra', 'agy:gemini-4-neon']);
    expect(result.current.model).toBe('codex:gpt-6.3-astra');
    expect(result.current.current?.id).toBe('codex:gpt-6.3-astra');
    getModelsSpy.mockRestore();

    const onChange = vi.fn();
    render(
      <AgentPicker
        compact
        model="codex:gpt-6.3-astra"
        models={[]}
        connected={true}
        providers={readyWithoutGemini}
        onChange={onChange}
      />
    );
    const select = screen.getByLabelText('Model') as HTMLSelectElement;
    const enabledOptions = Array.from(select.querySelectorAll('option')).filter((opt) => !opt.disabled);
    expect(enabledOptions.map((opt) => opt.value)).toEqual(['codex:gpt-6.3-astra', 'agy:gemini-4-neon']);
    fireEvent.change(select, { target: { value: 'agy:gemini-4-neon' } });
    expect(onChange).toHaveBeenCalledWith('agy:gemini-4-neon');
  });
});
