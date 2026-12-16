import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DaemonApiClient } from '../src/api/client';
import { App } from '../src/App';
import { PasskeyAuthGate } from '../src/components/PasskeyAuthGate';
import { VaultUnlockModal } from '../src/components/VaultUnlockModal';
import { SecurityDevicesSettings } from '../src/components/SecurityDevicesSettings';
import { base64UrlToBytes, bytesToBase64Url, extractEnrollInviteCodeFromHash } from '../src/utils/webauthn';

describe('Zero-.p12 Passkey Auth Gate, Vault Unlock Modal & Security/Devices UI', () => {
  const originalCredentials = navigator.credentials;
  const originalPublicKeyCredential = (window as unknown as { PublicKeyCredential?: unknown }).PublicKeyCredential;

  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    (window as unknown as { PublicKeyCredential: unknown }).PublicKeyCredential = function PublicKeyCredential() {};
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) }
    });
  });

  afterEach(() => {
    cleanup();
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: originalCredentials
    });
    (window as unknown as { PublicKeyCredential?: unknown }).PublicKeyCredential = originalPublicKeyCredential;
  });

  it('encodes/decodes base64url and extracts invite code from /enroll#code=...', () => {
    const sample = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
    const b64 = bytesToBase64Url(sample);
    expect(b64).not.toMatch(/[+/=]/);
    expect(Array.from(base64UrlToBytes(b64))).toEqual(Array.from(sample));

    const fakeLoc = {
      hash: '#code=test-invite-xyz',
      pathname: '/enroll',
      search: ''
    } as unknown as Location;
    expect(extractEnrollInviteCodeFromHash(fakeLoc)).toBe('test-invite-xyz');
  });

  it('completes Passkey Sign-In (with PRF), Invite Enrollment, and Recovery Passphrase in PasskeyAuthGate', async () => {
    const prfBytes = new Uint8Array(32).fill(7);
    const mockGet = vi.fn().mockResolvedValue({
      rawId: new Uint8Array([1, 2, 3, 4]).buffer,
      response: {
        clientDataJSON: new TextEncoder().encode('{"type":"webauthn.get"}').buffer,
        authenticatorData: new Uint8Array(37).buffer,
        signature: new Uint8Array([9, 9, 9]).buffer
      },
      getClientExtensionResults: () => ({ prf: { results: { first: prfBytes.buffer } } })
    });
    const mockCreate = vi.fn().mockResolvedValue({
      rawId: new Uint8Array([5, 6, 7, 8]).buffer,
      response: {
        clientDataJSON: new TextEncoder().encode('{"type":"webauthn.create"}').buffer,
        attestationObject: new Uint8Array([10, 20, 30]).buffer,
        getTransports: () => ['internal']
      },
      getClientExtensionResults: () => ({ prf: { enabled: true, results: { first: prfBytes.buffer } } })
    });
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: { get: mockGet, create: mockCreate }
    });

    const api = new DaemonApiClient({ baseUrl: '' });
    vi.spyOn(api, 'beginPasskeyLogin').mockResolvedValue({
      challengeId: 'chg_1',
      options: {
        challenge: 'AAAA',
        rpId: 'milo.example.com',
        allowCredentials: [{ id: 'AQIDBA', type: 'public-key' }],
        extensions: { prf: { eval: { first: 'milo-vault:prf-salt:v2' } } }
      }
    });
    vi.spyOn(api, 'verifyPasskeyLogin').mockResolvedValue({
      authenticated: true,
      vaultUnlocked: true,
      vault: { unlocked: true, unlockedBy: 'iPhone', unlockedAt: null, authorizedClients: 1 }
    });
    vi.spyOn(api, 'beginPasskeyRegister').mockResolvedValue({
      challengeId: 'chg_2',
      options: {
        challenge: 'BBBB',
        rp: { id: 'milo.example.com', name: 'Milo' },
        user: { id: 'AAAA', name: 'iphone', displayName: 'iPhone' },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
        extensions: { prf: { eval: { first: 'milo-vault:prf-salt:v2' } } }
      }
    });
    vi.spyOn(api, 'verifyPasskeyRegister').mockResolvedValue({
      credential: { id: 'cred-new', label: 'iPhone 16', vaultBound: true },
      vault: { unlocked: true, unlockedBy: 'iPhone 16', unlockedAt: null, authorizedClients: 1 }
    });
    vi.spyOn(api, 'recoveryUnlock').mockResolvedValue({
      authenticated: true,
      vault: { unlocked: true, unlockedBy: 'Emergency Recovery', unlockedAt: null, authorizedClients: 1 }
    });

    const onAuthenticated = vi.fn();
    render(
      <PasskeyAuthGate
        api={api}
        authSession={{
          authenticated: false,
          authModes: { mtls: false, passkey: true, deviceToken: true, tunnel: true },
          webAuthn: { rpId: 'milo.example.com', prfSalt: 'milo-vault:prf-salt:v2', passkeyCount: 1 },
          client: null,
          vault: { unlocked: false, hasPassphrase: true }
        }}
        onAuthenticated={onAuthenticated}
      />
    );

    fireEvent.click(screen.getByTestId('passkey-signin-btn'));
    await waitFor(() => expect(onAuthenticated).toHaveBeenCalledWith({ vaultUnlocked: true }));

    // Switch to Invite Code tab
    fireEvent.click(screen.getByTestId('auth-tab-enroll'));
    fireEvent.change(screen.getByTestId('enroll-device-label-input'), { target: { value: 'iPhone 16' } });
    fireEvent.change(screen.getByTestId('enroll-invite-code-input'), { target: { value: 'inv-secret-code' } });
    fireEvent.click(screen.getByTestId('enroll-passkey-submit'));
    await waitFor(() => expect(onAuthenticated).toHaveBeenCalledTimes(2));

    // Switch to Recovery tab
    fireEvent.click(screen.getByTestId('auth-tab-recovery'));
    fireEvent.change(screen.getByTestId('recovery-passphrase-input'), { target: { value: 'my-strong-recovery-passphrase' } });
    fireEvent.change(screen.getByTestId('recovery-totp-input'), { target: { value: '123456' } });
    fireEvent.click(screen.getByTestId('recovery-unlock-submit'));
    await waitFor(() => expect(onAuthenticated).toHaveBeenCalledTimes(3));
    fireEvent.click(screen.getByTestId('auth-tab-signin'));
  });

  it('unlocks RAM vault via VaultUnlockModal passphrase', async () => {
    const api = new DaemonApiClient({ baseUrl: '' });
    vi.spyOn(api, 'unlockVault').mockResolvedValue({
      vault: { unlocked: true, unlockedBy: 'Vault Passphrase', unlockedAt: new Date().toISOString(), authorizedClients: 1, hasPassphrase: true }
    });
    const onUnlocked = vi.fn();
    const onClose = vi.fn();

    render(
      <VaultUnlockModal
        open={true}
        onClose={onClose}
        api={api}
        hasPassphrase={true}
        onUnlocked={onUnlocked}
      />
    );

    fireEvent.change(screen.getByTestId('vault-modal-passphrase-input'), { target: { value: 'correct-horse-battery' } });
    fireEvent.click(screen.getByTestId('vault-modal-submit'));

    await waitFor(() => expect(onUnlocked).toHaveBeenCalledTimes(1));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('manages Passkeys, Scoped Device Tokens, Invites, Passphrase, Sessions & mTLS in SecurityDevicesSettings', async () => {
    const api = new DaemonApiClient({ baseUrl: '' });
    const mockDevices = {
      passkeys: [
        {
          id: 'pk_1',
          label: 'MacBook Pro',
          algorithm: -7,
          signCount: 4,
          transports: ['internal'],
          prfSupported: true,
          vaultBound: true,
          createdAt: '2026-12-16T00:00:00Z',
          lastUsedAt: '2026-12-16T01:00:00Z'
        }
      ],
      sessions: [
        {
          id: 'sess_1',
          idHash: 'hash_sess_1',
          principalId: 'passkey:pk_1',
          principalLabel: 'MacBook Pro',
          scopes: ['ui:full' as const],
          current: true,
          createdAt: '2026-12-16T00:00:00Z',
          lastSeenAt: '2026-12-16T01:00:00Z',
          expiresAt: '2026-12-23T00:00:00Z'
        }
      ],
      deviceTokens: [
        {
          id: 'tok_1',
          label: 'pc-mcp',
          scopes: ['mcp:read' as const, 'mcp:write' as const],
          vaultBound: true,
          createdBy: 'passkey:pk_1',
          createdAt: '2026-12-16T00:00:00Z',
          expiresAt: null,
          lastUsedAt: null
        }
      ],
      invites: [],
      mtlsClients: [
        { label: 'legacy-iphone', fingerprint: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789', revoked: false, createdAt: '2026-01-01T00:00:00Z' }
      ],
      vault: { unlocked: true, unlockedBy: 'MacBook Pro', unlockedAt: null, authorizedClients: 1, hasPassphrase: false },
      availableScopes: ['ui:full' as const, 'mcp:read' as const, 'mcp:write' as const, 'queue:manage' as const, 'host_actions:write' as const, 'vault:unlock' as const, 'admin:devices' as const]
    };

    vi.spyOn(api, 'listAuthDevices').mockResolvedValue(mockDevices);
    vi.spyOn(api, 'beginPasskeyRegister').mockResolvedValue({
      challengeId: 'chg_pk',
      options: {
        challenge: 'CCCC',
        rp: { id: 'milo.example.com', name: 'Milo' },
        user: { id: 'AAAA', name: 'mac', displayName: 'Mac' },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }]
      }
    });
    vi.spyOn(api, 'verifyPasskeyRegister').mockResolvedValue({
      credential: { id: 'pk_new', label: 'Mac Mini', vaultBound: false },
      vault: mockDevices.vault
    });
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: {
        create: vi.fn().mockResolvedValue({
          rawId: new Uint8Array([1, 2]).buffer,
          response: {
            clientDataJSON: new TextEncoder().encode('{}').buffer,
            attestationObject: new Uint8Array([1]).buffer,
            getTransports: () => ['internal']
          },
          getClientExtensionResults: () => ({})
        }),
        get: vi.fn()
      }
    });
    vi.spyOn(api, 'createDeviceToken').mockResolvedValue({
      token: 'milo_tok_abc123456789_secretvalue',
      unlockKey: 'unlock-key-once-value',
      deviceToken: {
        id: 'abc123456789',
        label: 'mac-mcp',
        scopes: ['mcp:read', 'mcp:write', 'queue:manage', 'vault:unlock'],
        vaultBound: true,
        createdBy: 'passkey:pk_1',
        createdAt: '2026-12-16T00:00:00Z',
        expiresAt: null,
        lastUsedAt: null
      }
    });
    vi.spyOn(api, 'createAuthInvite').mockResolvedValue({
      code: 'invite-code-once',
      enrollUrl: 'https://next.milo.example.com/enroll#code=invite-code-once',
      invite: { id: 'inv_1', label: 'iPad', createdBy: 'passkey:pk_1', createdAt: '2026-12-16T00:00:00Z', expiresAt: '2026-12-16T00:10:00Z' }
    });
    vi.spyOn(api, 'revokeAuthDevice').mockResolvedValue({
      revoked: true,
      vault: mockDevices.vault
    });
    vi.spyOn(api, 'setVaultPassphrase').mockResolvedValue({
      vault: { ...mockDevices.vault, hasPassphrase: true }
    });
    vi.spyOn(api, 'logout').mockResolvedValue({ loggedOut: true });

    const onToast = vi.fn();
    const onSignedOut = vi.fn();
    render(
      <SecurityDevicesSettings
        api={api}
        principalType="passkey"
        vaultUnlocked={true}
        onSignedOut={onSignedOut}
        onToast={onToast}
      />
    );

    await waitFor(() => expect(screen.getByTestId('passkey-row-pk_1')).toBeInTheDocument());
    expect(screen.getByTestId('token-row-tok_1')).toBeInTheDocument();
    expect(screen.getByTestId('session-row-sess_1')).toBeInTheDocument();
    expect(screen.getByTestId('mtls-row-abcdef01')).toBeInTheDocument();

    // Refresh & Enroll Passkey
    fireEvent.click(screen.getByLabelText('Refresh devices'));
    fireEvent.change(screen.getByTestId('new-passkey-label-input'), { target: { value: 'Mac Mini' } });
    fireEvent.click(screen.getByTestId('enroll-passkey-btn'));
    await waitFor(() => expect(api.verifyPasskeyRegister).toHaveBeenCalledTimes(1));

    // Create Scoped Device Token with TTL change and vault:unlock checked
    fireEvent.change(screen.getByLabelText('Token expiry'), { target: { value: '30' } });
    fireEvent.change(screen.getByTestId('new-token-label-input'), { target: { value: 'mac-mcp' } });
    fireEvent.click(screen.getByTestId('token-scope-vault:unlock'));
    fireEvent.click(screen.getByTestId('create-device-token-btn'));
    await waitFor(() => expect(screen.getByTestId('created-token-value')).toHaveTextContent('milo_tok_abc123456789_secretvalue'));
    expect(screen.getByTestId('created-token-unlock-key')).toHaveTextContent('unlock-key-once-value');
    fireEvent.click(screen.getByTestId('copy-created-token-btn'));
    fireEvent.click(screen.getByText('Copy Unlock Key'));

    // Create Invite & copy code/URL
    fireEvent.change(screen.getByTestId('new-invite-label-input'), { target: { value: 'iPad' } });
    fireEvent.click(screen.getByTestId('create-invite-btn'));
    await waitFor(() => expect(screen.getByTestId('created-invite-box')).toBeInTheDocument());
    fireEvent.click(screen.getByText('Copy Code'));
    fireEvent.click(screen.getByText('Copy URL'));

    // Save Vault Passphrase
    fireEvent.change(screen.getByTestId('vault-passphrase-set-input'), { target: { value: 'strong-passphrase-2026' } });
    fireEvent.click(screen.getByTestId('vault-passphrase-save-btn'));
    await waitFor(() => expect(api.setVaultPassphrase).toHaveBeenCalledWith('strong-passphrase-2026'));

    // Revoke token, passkey, session, and legacy mTLS client
    fireEvent.click(screen.getByTestId('revoke-token-tok_1'));
    fireEvent.click(screen.getByTestId('revoke-passkey-pk_1'));
    fireEvent.click(screen.getByTestId('revoke-session-sess_1'));
    const mtlsRow = screen.getByTestId('mtls-row-abcdef01');
    fireEvent.click(mtlsRow.querySelector('button')!);
    await waitFor(() => expect(api.revokeAuthDevice).toHaveBeenCalledTimes(4));

    // Sign out
    fireEvent.click(screen.getByTestId('auth-signout-btn'));
    await waitFor(() => expect(onSignedOut).toHaveBeenCalledTimes(1));
  });

  it('shows PasskeyAuthGate automatically in App when /api/status returns 401 on a tunnel host', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/api/status')) {
          return new Response(JSON.stringify({ error: 'Authentication required' }), { status: 401 });
        }
        if (url.endsWith('/api/auth/session')) {
          return new Response(
            JSON.stringify({
              authenticated: false,
              authModes: { mtls: false, passkey: true, deviceToken: true, tunnel: true },
              webAuthn: { rpId: 'milo.example.com', prfSalt: 'milo-vault:prf-salt:v2', passkeyCount: 1 },
              client: null,
              vault: { unlocked: false, hasPassphrase: true }
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({}), { status: 200 });
      })
    );

    render(<App />);
    await waitFor(() => expect(screen.getByTestId('passkey-auth-gate')).toBeInTheDocument());
  });
});
