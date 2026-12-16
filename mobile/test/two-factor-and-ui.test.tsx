import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SessionsHomeView } from '../src/components/SessionsHomeView';
import { NewSessionSheet } from '../src/components/NewSessionSheet';
import { TwoFactorSettings } from '../src/components/TwoFactorSettings';
import { TwoFactorGate } from '../src/components/TwoFactorGate';
import { DaemonApiClient, type ProjectRecord, type SessionRecord, type TwoFactorStatus } from '../src/api/client';

const makeProjects = (count: number): ProjectRecord[] =>
  Array.from({ length: count }, (_, idx) => ({
    id: `prj_${idx + 1}`,
    name: `Project ${idx + 1}`,
    directory: `repos/proj-${idx + 1}`,
    createdAt: '2026-12-16T00:00:00.000Z'
  }));

const makeSession = (overrides: Partial<SessionRecord> = {}): SessionRecord => ({
  id: 'ses_gen_1',
  projectId: null,
  projectName: 'General',
  projectDirectory: '',
  title: 'Quick General Chat',
  createdAt: '2026-12-16T00:00:00.000Z',
  updatedAt: '2026-12-16T00:00:00.000Z',
  taskCount: 2,
  runningCount: 0,
  queuedCount: 0,
  ...overrides
});

const makeTwoFactorStatus = (overrides: Partial<TwoFactorStatus> = {}): TwoFactorStatus => ({
  enabled: false,
  verified: true,
  label: 'Google Authenticator / KeePass',
  account: 'iphone',
  issuer: 'Milo',
  enforceOnMcp: true,
  remainingRecoveryCodes: 0,
  totalRecoveryCodes: 0,
  enabledAt: null,
  lockedUntil: null,
  retryAfterSec: 0,
  hasPendingSetup: false,
  ...overrides
});

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

describe('SessionsHomeView top-level General Chat (No Project)', () => {
  it('offers quick general chat without a project even when zero projects exist', async () => {
    const user = userEvent.setup();
    const onNewSession = vi.fn();
    const onQuickGeneral = vi.fn().mockResolvedValue(undefined);
    render(
      <SessionsHomeView
        projects={[]}
        sessions={[]}
        onOpenSession={vi.fn()}
        onNewSession={onNewSession}
        onQuickGeneralSession={onQuickGeneral}
        onDeleteSession={vi.fn()}
        onDeleteProject={vi.fn()}
      />
    );

    expect(screen.getByTestId('sessions-empty')).toBeInTheDocument();
    await user.click(screen.getByTestId('empty-new-general-session-btn'));
    expect(onQuickGeneral).toHaveBeenCalledTimes(1);

    await user.click(screen.getByTestId('empty-new-session-btn'));
    expect(onNewSession).toHaveBeenCalledWith('__create_project__');
  });

  it('renders General section above projects with general sessions and project sessions', async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    const onQuickGeneral = vi.fn().mockResolvedValue(undefined);
    const projects = makeProjects(2);
    const sessions = [
      makeSession({ id: 'ses_g1', projectId: null, title: 'Top-Level General Chat' }),
      makeSession({ id: 'ses_p1', projectId: 'prj_1', projectName: 'Project 1', projectDirectory: 'repos/proj-1', title: 'P1 Work' })
    ];

    const { rerender } = render(
      <SessionsHomeView
        projects={projects}
        sessions={sessions}
        onOpenSession={onOpen}
        onNewSession={vi.fn()}
        onQuickGeneralSession={onQuickGeneral}
        onDeleteSession={vi.fn()}
        onDeleteProject={vi.fn()}
      />
    );

    expect(screen.getByTestId('general-sessions-group')).toBeInTheDocument();
    expect(screen.getByText('Top-Level General Chat')).toBeInTheDocument();
    await user.click(screen.getByText('Top-Level General Chat'));
    expect(onOpen).toHaveBeenCalledWith('ses_g1');

    await user.click(screen.getByTestId('new-general-session-btn'));
    expect(onQuickGeneral).toHaveBeenCalledTimes(1);

    // Delete session & delete project & empty project/general rows
    const onDeleteSession = vi.fn().mockResolvedValue(undefined);
    const onDeleteProject = vi.fn().mockResolvedValue(undefined);
    const onNew = vi.fn();
    rerender(
      <SessionsHomeView
        projects={[projects[0]]}
        sessions={[makeSession({ id: 'ses_run', projectId: 'prj_1', title: 'Running Task', runningCount: 1, queuedCount: 0, taskCount: 1 })]}
        onOpenSession={onOpen}
        onNewSession={onNew}
        onDeleteSession={onDeleteSession}
        onDeleteProject={onDeleteProject}
      />
    );
    await user.click(screen.getByTestId('start-general-chat-row'));
    expect(onNew).toHaveBeenCalledWith('__none__');
    await user.click(screen.getByLabelText('Delete session Running Task'));
    expect(onDeleteSession).toHaveBeenCalledWith('ses_run');
    await user.click(screen.getByLabelText('Delete project Project 1'));
    expect(onDeleteProject).toHaveBeenCalledWith('prj_1');
    await user.click(screen.getByLabelText('New session in Project 1'));
    expect(onNew).toHaveBeenCalledWith('prj_1');
  });
});

describe('NewSessionSheet auto-scroll and General session selection', () => {
  it('auto-scrolls to the pre-selected project when opened via project + button and after creating a new project', async () => {
    const user = userEvent.setup();
    const scrollIntoViewMock = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewMock;

    const api = new DaemonApiClient({ baseUrl: '' });
    vi.spyOn(api, 'listFiles').mockResolvedValue({
      path: '',
      entries: [
        { name: 'new-repo', path: 'new-repo', kind: 'directory', mimeType: 'inode/directory', size: 0, mtime: '' }
      ]
    });

    const projects = makeProjects(10);
    const onCreateSession = vi.fn().mockResolvedValue(undefined);
    const createdProj: ProjectRecord = {
      id: 'prj_11',
      name: 'Brand New Repo',
      directory: 'new-repo',
      createdAt: '2026-12-16T01:00:00.000Z'
    };
    const onCreateProject = vi.fn().mockResolvedValue(createdProj);

    const { rerender } = render(
      <NewSessionSheet
        open={true}
        api={api}
        projects={projects}
        initialProjectId="prj_10"
        onCreateProject={onCreateProject}
        onCreateSession={onCreateSession}
        onClose={vi.fn()}
      />
    );

    // Selected project summary shows Project 10 and scrollIntoView was called
    expect(screen.getByTestId('selected-project-summary')).toHaveTextContent('Project 10');
    expect(scrollIntoViewMock).toHaveBeenCalledWith({ block: 'center', behavior: 'auto' });

    // Create a new project inline -> returns to list with prj_11 selected and scrolled into view
    scrollIntoViewMock.mockClear();
    await user.click(screen.getByTestId('add-project-inline-btn'));
    await user.click(screen.getByTestId('open-dir-picker-btn'));
    await waitFor(() => expect(screen.getByTestId('picker-row-new-repo')).toBeInTheDocument());
    await user.click(screen.getByTestId('picker-row-new-repo'));
    await user.click(screen.getByTestId('confirm-directory-btn'));
    const nameInput = screen.getByLabelText('Project Name');
    await user.clear(nameInput);
    await user.type(nameInput, 'Brand New Repo');
    await user.click(screen.getByTestId('create-project-btn'));

    rerender(
      <NewSessionSheet
        open={true}
        api={api}
        projects={[...projects, createdProj]}
        initialProjectId="prj_10"
        onCreateProject={onCreateProject}
        onCreateSession={onCreateSession}
        onClose={vi.fn()}
      />
    );

    await waitFor(() => expect(screen.getByTestId('selected-project-summary')).toHaveTextContent('Brand New Repo'));
    expect(scrollIntoViewMock).toHaveBeenCalledWith({ block: 'center', behavior: 'auto' });

    // Selecting General (No Project) passes projectId=null to onCreateSession
    await user.click(screen.getByTestId('select-project-none'));
    expect(screen.getByTestId('selected-project-summary')).toHaveTextContent('General (No Project)');
    await user.click(screen.getByTestId('start-session-btn'));
    expect(onCreateSession).toHaveBeenCalledWith(null, undefined);
  });
});

describe('TwoFactorSettings & TwoFactorGate UI flows', () => {
  it('completes 2FA setup (QR/KeePass URI -> verify -> recovery codes -> rotate -> disable)', async () => {
    const user = userEvent.setup();
    const api = new DaemonApiClient({ baseUrl: '' });
    const onStatusChange = vi.fn();
    const onToast = vi.fn();

    vi.spyOn(api, 'beginTwoFactorSetup').mockResolvedValue({
      setup: {
        secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
        formattedSecret: 'GEZD GNBV GY3T QOJQ GEZD GNBV GY3T QOJQ',
        otpauthUri: 'otpauth://totp/Milo:iphone?secret=GEZDGNBVGY3TQOJQ&issuer=Milo',
        qrSvg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>',
        label: 'KeePassXC',
        account: 'iphone',
        issuer: 'Milo',
        algorithm: 'SHA1',
        digits: 6,
        period: 30,
        expiresAt: '2026-12-16T10:00:00.000Z'
      }
    });

    const enabledStatus = makeTwoFactorStatus({
      enabled: true,
      verified: true,
      label: 'KeePassXC',
      remainingRecoveryCodes: 10,
      totalRecoveryCodes: 10,
      enabledAt: '2026-12-16T09:00:00.000Z'
    });

    vi.spyOn(api, 'confirmTwoFactorSetup').mockResolvedValue({
      enabled: true,
      recoveryCodes: ['AAAA-BBBB-CCCC-DDDD', 'EEEE-FFFF-1111-2222'],
      remainingRecoveryCodes: 10,
      sessionToken: 'm2fa_tok.n.m',
      expiresAt: '2026-12-16T21:00:00.000Z',
      twoFactor: enabledStatus
    });

    vi.spyOn(api, 'updateTwoFactorConfig').mockResolvedValue({
      twoFactor: { ...enabledStatus, enforceOnMcp: false }
    });

    vi.spyOn(api, 'regenerateRecoveryCodes').mockResolvedValue({
      recoveryCodes: ['9999-8888-7777-6666'],
      remainingRecoveryCodes: 10,
      twoFactor: enabledStatus
    });

    vi.spyOn(api, 'disableTwoFactor').mockResolvedValue({
      disabled: true,
      twoFactor: makeTwoFactorStatus({ enabled: false })
    });

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:mock');
    URL.revokeObjectURL = vi.fn();

    const { rerender } = render(
      <TwoFactorSettings
        api={api}
        twoFactor={makeTwoFactorStatus()}
        onStatusChange={onStatusChange}
        onToast={onToast}
      />
    );

    await user.click(screen.getByText('KeePassXC / KeePass'));
    await user.click(screen.getByTestId('twofa-start-setup-btn'));
    await waitFor(() => expect(screen.getByTestId('twofa-enrollment')).toBeInTheDocument());

    await user.click(screen.getByTestId('twofa-copy-secret-btn'));
    await user.click(screen.getByTestId('twofa-copy-uri-btn'));
    expect(writeText).toHaveBeenCalledTimes(2);

    await user.type(screen.getByTestId('twofa-confirm-input'), '123456');
    await user.click(screen.getByTestId('twofa-confirm-btn'));

    await waitFor(() => expect(screen.getByTestId('twofa-recovery-panel')).toBeInTheDocument());
    expect(screen.getByText('AAAA-BBBB-CCCC-DDDD')).toBeInTheDocument();
    await user.click(screen.getByTestId('twofa-copy-codes-btn'));
    await user.click(screen.getByTestId('twofa-download-codes-btn'));
    await user.click(screen.getByTestId('twofa-ack-codes-btn'));

    // Re-render with enabled status -> test MCP toggle, rotate recovery codes, and disable
    rerender(
      <TwoFactorSettings
        api={api}
        twoFactor={enabledStatus}
        onStatusChange={onStatusChange}
        onToast={onToast}
      />
    );

    expect(screen.getByTestId('twofa-remaining-codes')).toHaveTextContent('10/10');
    await user.click(screen.getByTestId('twofa-mcp-toggle'));
    await waitFor(() => expect(api.updateTwoFactorConfig).toHaveBeenCalledWith(false));

    await user.click(screen.getByTestId('twofa-open-regen-btn'));
    await user.type(screen.getByTestId('twofa-manage-input'), '654321');
    await user.click(screen.getByTestId('twofa-manage-submit-btn'));
    await waitFor(() => expect(screen.getByText('9999-8888-7777-6666')).toBeInTheDocument());
    await user.click(screen.getByTestId('twofa-ack-codes-btn'));

    await user.click(screen.getByTestId('twofa-open-disable-btn'));
    await user.type(screen.getByTestId('twofa-manage-input'), '654321');
    await user.click(screen.getByTestId('twofa-manage-submit-btn'));
    await waitFor(() => expect(api.disableTwoFactor).toHaveBeenCalledWith('654321'));

    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
  });

  it('verifies TOTP code and handles lost-authenticator recovery reset in TwoFactorGate', async () => {
    const user = userEvent.setup();
    const api = new DaemonApiClient({ baseUrl: '' });
    const onVerified = vi.fn();
    const onRecovered = vi.fn();

    const lockedStatus = makeTwoFactorStatus({ enabled: true, verified: false, remainingRecoveryCodes: 10, totalRecoveryCodes: 10 });
    vi.spyOn(api, 'verifyTwoFactor').mockResolvedValueOnce({
      verified: true,
      method: 'totp',
      sessionToken: 'm2fa_ok.n.m',
      expiresAt: '2026-12-16T21:00:00.000Z',
      remainingRecoveryCodes: 10,
      twoFactor: { ...lockedStatus, verified: true }
    });
    vi.spyOn(api, 'recoverTwoFactor').mockResolvedValueOnce({
      disabled: true,
      twoFactor: makeTwoFactorStatus({ enabled: false, verified: true })
    });

    render(
      <TwoFactorGate
        api={api}
        twoFactor={lockedStatus}
        onVerified={onVerified}
        onRecovered={onRecovered}
      />
    );

    await user.type(screen.getByTestId('twofa-gate-input'), '123456');
    await user.click(screen.getByTestId('twofa-gate-submit-btn'));
    await waitFor(() => expect(onVerified).toHaveBeenCalledTimes(1));

    // Switch to recovery mode and reset lost 2FA
    await user.click(screen.getByTestId('twofa-gate-toggle-recovery'));
    fireEvent.change(screen.getByTestId('twofa-gate-input'), { target: { value: 'AAAA-BBBB-CCCC-DDDD' } });
    await user.click(screen.getByTestId('twofa-gate-reset-btn'));
    await waitFor(() => expect(onRecovered).toHaveBeenCalledTimes(1));

    // Error & lockout banner rendering
    vi.spyOn(api, 'verifyTwoFactor').mockRejectedValueOnce(new Error('Invalid 2FA code'));
    render(
      <TwoFactorGate
        api={api}
        twoFactor={makeTwoFactorStatus({ enabled: true, verified: false, retryAfterSec: 45 })}
        onVerified={onVerified}
        onRecovered={onRecovered}
      />
    );
    expect(screen.getByText(/Retry in 45s/)).toBeInTheDocument();
    const inputs = screen.getAllByTestId('twofa-gate-input');
    await user.type(inputs[inputs.length - 1], '000000');
    const submits = screen.getAllByTestId('twofa-gate-submit-btn');
    await user.click(submits[submits.length - 1]);
    await waitFor(() => expect(screen.getByTestId('twofa-gate-error')).toHaveTextContent('Invalid 2FA code'));
  });
});
