# Zero-`.p12` Authentication & Cloudflare Tunnel Migration Specification

This specification defines the zero-downtime migration of Milo from private-CA client certificate authentication (`.p12` / `.mobileconfig` mTLS) to a modern, zero-inbound-port architecture built on **Cloudflare Tunnel**, **WebAuthn Passkeys**, **Scoped Device Tokens**, and **RAM-Only Vault v2**.

---

## 1. Motivation & Design Goals

Client-certificate mTLS works well for single-host prototypes, but distributing `.p12` files and `.mobileconfig` profiles creates high operational friction on iOS, macOS, and Windows while requiring public inbound TLS ports (`443`, `8443`, `80`) on the VM.

The target architecture eliminates `.p12` distribution without weakening Milo's zero-trust security posture:

1. **Zero public inbound ports on the VM**: All external HTTPS traffic enters through an outbound-only `cloudflared` tunnel (`Cloudflare Tunnel`). Only GCP Identity-Aware Proxy (IAP) administrative/federation tunnels remain at the infrastructure layer.
2. **Phishing-resistant human authentication**: Browsers and mobile PWAs authenticate with hardware-backed **WebAuthn Passkeys** (Face ID, Touch ID, Windows Hello, YubiKey), backed by opaque server-side `HttpOnly` sessions and an optional TOTP + Master Passphrase recovery path.
3. **Least-privilege machine authentication**: MCP bridges (`mcp-bridge`) and deployment CLIs (`milo-deploy`) authenticate with revocable, scoped **Device Tokens** (`Authorization: Bearer milo_tok_...`) instead of private X.509 client certificates.
4. **Preserved RAM-only zero-trust Vault**: Plaintext API keys and Codex session credentials never touch disk. The Data Encryption Key (DEK) stays strictly in process memory and is zeroized on lock or graceful shutdown.
5. **Zero-downtime 3 phase rollout**: Existing `:443` / `:8443` mTLS clients, running daemon tasks, and IAP federation peers continue uninterrupted until every client is verified on the new stack.

---

## 2. Target Architecture

```mermaid
flowchart LR
    subgraph Clients["Clients (Zero .p12 / Zero CA Profile)"]
        PWA["Mobile PWA / Browser\n(WebAuthn Passkey + Cookie)"]
        MCP["PC / Mac MCP Bridge & CLI\n(Scoped Device Token)"]
    end

    subgraph Edge["Cloudflare Edge"]
        DNS["milo.example.com\n(Proxied CNAME)"]
        CF["Edge TLS 1.3 + WAF\n(+ Optional CF Access)"]
    end

    subgraph VM["Milo VM (Zero Public Inbound Ports)"]
        CFD["cloudflared\n(Outbound Tunnel)"]
        NGX["Nginx Loopback\n127.0.0.1:8088\nStrips mTLS headers\nInjects X-Proxy-Secret"]
        DAEMON["Milo Daemon\n127.0.0.1:9001 / 9002\n(Blue-Green Slots)"]
        VAULT["RAM-Only Vault v2\n(AES-256-GCM DEK)"]
        DB["SQLite State\n(Passkeys, Sessions, Tokens)"]
    end

    subgraph Fed["Decoupled Federation"]
        IAP["GCP IAP TCP :43241\n(upped comm E2EE)"]
    end

    PWA -->|"HTTPS"| DNS --> CF --> CFD --> NGX --> DAEMON
    MCP -->|"HTTPS Bearer"| DNS
    DAEMON --- VAULT
    DAEMON --- DB
    IAP -.->|"Independent of HTTP/mTLS"| VM
```

### Parallel Coexistence Topology (Phase 1 & Phase 2)

During Phase 1 and Phase 2, the existing mTLS listeners stay completely untouched while the Cloudflare Tunnel serves a parallel staging hostname (`next.milo.example.com`):

| Listener | Hostname | Auth Mode | Purpose |
| :--- | :--- | :--- | :--- |
| Nginx `:443` (LE TLS + private CA mTLS) | `milo.example.com` | Legacy mTLS | Live PWA/browser traffic during migration |
| Nginx `:8443` (private CA TLS + mTLS) | `milo.example.com:8443` | Legacy mTLS | Live pinned-CA `mcp-bridge` and `milo-deploy` |
| Nginx `:80` (ACME webroot + 301) | `milo.example.com` | Public ACME only | Preserved while Let's Encrypt cert is active |
| Nginx `127.0.0.1:8088` (via `cloudflared`) | `next.milo.example.com` | Passkey + Scoped Device Token | Parallel zero-`.p12` validation & client cutover |

> **Fail-Closed Security Invariant**: The `127.0.0.1:8088` Nginx loopback listener MUST inject `X-Proxy-Secret` and `X-Milo-Tunnel: cloudflare`, and MUST explicitly clear `X-Client-Cert-Verify`, `X-Client-Cert-Pem`, `X-Client-Cert-Fingerprint`, and `X-Client-Cert-CN` (`""`). It must never forge `X-Client-Cert-Verify: SUCCESS`. Any unauthenticated request arriving through the tunnel fails closed with `401 Unauthorized`.

---

## 3. Authentication & Authorization Design

### 3.1 Unified `AuthContext` (`daemon/src/server.up`)

Extend `AuthContext` to support all 3 credential classes cleanly:

```ts
export type AuthPrincipalType = 'mtls' | 'passkey' | 'device_token';

export type AuthScope =
  | 'ui:full'
  | 'mcp:read'
  | 'mcp:write'
  | 'queue:manage'
  | 'host_actions:write'
  | 'vault:unlock'
  | 'admin:devices';

export interface AuthContext {
  principalId: string;        // e.g. "mtls:<fp>", "passkey:<credId>", "token:<tokId>"
  principalType: AuthPrincipalType;
  fingerprint: string;        // Backward-compatible 64-hex identifier (cert fp or SHA-256 of principalId)
  clientCn: string;           // Human-readable device label
  scopes: AuthScope[];
  unlockKey?: string;         // Optional RAM vault unlock material from request
}
```

#### Resolution Order in `authenticate(req)`

1. **Legacy mTLS (Phase 1 and 2 compatibility)**:
   - Direct TLS 1.3 mTLS socket (`tlsSocket.authorized === true`), OR
   - Trusted proxy header (`X-Proxy-Secret` constant-time match + `X-Client-Cert-Verify === 'SUCCESS'` + valid authorized `X-Client-Cert-Pem` / fingerprint).
   - Grants `principalType: 'mtls'` and full scopes (`['ui:full', 'mcp:read', 'mcp:write', 'queue:manage', 'host_actions:write', 'vault:unlock', 'admin:devices']`).
2. **Scoped Device Token (`Authorization: Bearer milo_tok_...`)**:
   - Parse `milo_tok_<tokenId>_<rawSecret>`, compute `SHA-256(rawSecret)`, look up `<tokenId>` in SQLite `device_tokens`, compare hashes with `crypto.timingSafeEqual`, verify `revoked_at IS NULL` and `expires_at` (if set) is in the future.
   - Update `last_used_at` (throttled to avoid excessive SQLite writes) and return `principalType: 'device_token'` with the token's assigned scopes.
   - Route handlers enforce required scopes (for example, `POST /mcp` requires `mcp:read` / `mcp:write`; `PATCH /api/host-actions/:id` requires `host_actions:write`; device token creation/revocation requires `admin:devices`).
3. **Browser Session Cookie (`__Host-milo_session`)**:
   - Parse cookie, compute `SHA-256(sessionToken)`, look up in SQLite `auth_sessions`, verify not expired and not revoked.
   - For all non-GET/HEAD/OPTIONS requests authenticated via cookie, verify `Origin` matches allowed origins (or `Sec-Fetch-Site` is `same-origin`) as defense-in-depth alongside `SameSite=Strict`.
   - Return `principalType: 'passkey'` with `ui:full` + session scopes.
4. **Fail closed**: If none of the above succeed, return `null` (`401 Unauthorized` on protected routes; public routes are strictly limited to `/internal/health` loopback, static login assets, and `/api/auth/*` handshake endpoints).

---

### 3.2 WebAuthn Passkeys & Sessions

#### Endpoints

| Method & Path | Auth Required | Purpose |
| :--- | :--- | :--- |
| `GET /api/auth/session` | Optional | Returns `{ authenticated, authModes, client, vault }` (never leaks secrets) |
| `POST /api/auth/passkey/register/options` | Existing auth (`admin:devices`) OR single-use CLI invite token | Issues WebAuthn creation challenge (`userVerification: "required"`, `residentKey: "required"`, optional `prf` extension probe) |
| `POST /api/auth/passkey/register/verify` | Same as above | Verifies attestation (`rpId`, `origin`, single-use challenge, COSE ES256/RS256 public key), stores credential in `webauthn_credentials`, optionally wraps Vault DEK |
| `POST /api/auth/passkey/login/options` | None (rate-limited) | Issues single-use 5 minute WebAuthn assertion challenge |
| `POST /api/auth/passkey/login/verify` | None (rate-limited) | Verifies assertion signature + `signCount` monotonicity, sets `__Host-milo_session` cookie (`HttpOnly; Secure; SameSite=Strict; Path=/`), optionally unlocks RAM Vault if PRF output is supplied |
| `POST /api/auth/logout` | Cookie session | Revokes current server-side session and clears `__Host-milo_session` |
| `GET /api/auth/devices` | `admin:devices` | Lists enrolled passkeys, active sessions, scoped device tokens, and legacy mTLS certificates |
| `DELETE /api/auth/devices/:kind/:id` | `admin:devices` | Immediately revokes a passkey, session, or device token |

#### Recovery & Bootstrap Enrollment

- **First Passkey Enrollment (Zero Lockout)**:
  - During Phase 1 and 2, any already-authenticated mTLS session can directly enroll the first iPhone/PC/MacBook Passkey in the UI.
  - For headless or fresh installs (Phase 3+), a local CLI command (`milo-daemon auth invite --label "iphone" --ttl 10m`) creates a single-use 256-bit enrollment code displayed as a QR code or URL (`https://milo.example.com/enroll#code=...`), consumed atomically on first passkey registration.
- **Emergency Recovery (Passphrase + Optional TOTP)**:
  - An offline recovery passphrase (scrypt-derived) + optional RFC 6238 TOTP secret stored inside the encrypted Vault allows unlocking the Vault and enrolling a replacement Passkey if all registered hardware authenticators are lost.

---

### 3.3 Scoped Device Tokens (`mcp-bridge` & `milo-deploy`)

#### Token Format & Storage

- Format: `milo_tok_<12-char-id>_<43-char-base64url-256bit-secret>`
- Database table `device_tokens`:
  - `id TEXT PRIMARY KEY`
  - `label TEXT NOT NULL` (for example `pc-mcp`, `mac-mcp`, `ci-status`)
  - `token_hash TEXT NOT NULL` (hex `SHA-256` of raw secret)
  - `scopes_json TEXT NOT NULL`
  - `created_by TEXT NOT NULL`
  - `created_at TEXT NOT NULL`
  - `expires_at TEXT` (nullable or configurable TTL, default 90 days with easy rotation)
  - `last_used_at TEXT`
  - `revoked_at TEXT`
- Plaintext token is returned **once** at creation time and never logged or stored in plaintext on the server.

#### `mcp-bridge` Dual-Mode Transport (`mcp-bridge/src/bridge.up`)

Extend `BridgeConfig` and `MtlsMcpBridge` (keeping the exported class name/alias backward-compatible):

1. **Token Mode (Target)**:
   - Triggered when `MILO_DEVICE_TOKEN` (or `MILO_TOKEN_FILE`, mode `0600`, default `~/.milo/token`) is configured.
   - Uses standard system root CAs over HTTPS (`https://milo.example.com/mcp` or `https://next.milo.example.com/mcp`), with no `ca.crt`, `client.crt`, or `client.key` required.
   - Sends `Authorization: Bearer <token>` and optional `X-Client-Unlock-Key` (from `MILO_UNLOCK_KEY_FILE`, mode `0600`) when the token holds the `vault:unlock` scope.
2. **Legacy mTLS Mode (Phase 1 and 2 Compatibility)**:
   - Continues to work identically when `caCertPath`, `clientCertPath`, and `clientKeyPath` are supplied against `https://milo.example.com:8443/mcp`.

---

## 4. RAM-Only Vault v2 (`daemon/src/crypto/vault.up`)

Milo's defining security guarantee is that `GEMINI_API_KEY` and Codex credentials remain encrypted at rest (`AES-256-GCM`) and are decrypted only into process RAM by an authenticated client's unlock material.

### 4.1 Backward-Compatible Schema Evolution

`vault.json` supports both `version: 1` (read-only compatible) and `version: 2`:

```ts
export interface WrappedDekEntryV2 {
  id: string;                 // e.g. "passkey:<credId>", "token:<tokId>", "recovery:primary"
  kind: 'mtls' | 'passkey_prf' | 'passphrase' | 'device_token';
  label: string;
  kdf: 'hkdf-sha256' | 'scrypt-v1';
  salt: string;               // base64url 32-byte salt
  wrappedDek: string;         // base64 AES-256-GCM ciphertext
  iv: string;
  tag: string;
  revoked?: boolean;
  createdAt: string;
}

export interface VaultFileV2 {
  version: 2;
  algorithm: 'aes-256-gcm';
  kdf: 'hkdf-sha256';
  encryptedApiKey: EncryptedBlob;
  encryptedCodex?: EncryptedBlob;
  encryptedCodexSession?: EncryptedBlob;
  wrappedDeks: Record<string, WrappedDekEntry>;       // Legacy mTLS entries preserved verbatim
  wrappedDeksV2?: Record<string, WrappedDekEntryV2>;  // New zero-.p12 entries
}
```

### 4.2 Unlock Flows Without `.p12`

1. **WebAuthn PRF (Preferred: Biometric Unlock)**:
   - During Passkey registration/login, the browser passes a fixed application-domain salt (`"milo-vault:prf-salt:v2"`) via WebAuthn `extensions.prf`.
   - Supported authenticators (iOS/macOS Passkeys, Chrome/Edge platform authenticators, FIDO2 keys with `hmac-secret`) return a deterministic 32-byte secret directly from hardware.
   - The browser sends the PRF-derived unlock key over HTTPS strictly in the login/unlock POST body (never stored in `localStorage` or cookies).
   - The daemon derives `KEK = HKDF-SHA256(prfOutput, salt, "milo-vault:dek-wrap:v2")`, unwraps the DEK into RAM, and immediately zeroizes the KEK and PRF buffer.
2. **Passphrase Fallback (Non-PRF Authenticators)**:
   - When an authenticator does not expose `prf`, Passkey login authenticates the session and the UI prompts once (per daemon restart) for the Vault Passphrase.
   - The daemon derives `KEK = scrypt(passphrase, salt, N=131072, r=8, p=1, keylen=32)`, unwraps the DEK into RAM, and zeroizes both passphrase and KEK buffers.
3. **Scoped Device Token (`vault:unlock`)**:
   - Trusted bridges (such as a primary workstation's `pc-mcp` token with `vault:unlock` scope) hold a 32-byte local unlock key file (`0600`) paired with a `wrappedDeksV2["token:<tokId>"]` entry.
   - Sending `Authorization: Bearer <token>` + `X-Client-Unlock-Key: <key>` unwraps the DEK in RAM after a Blue-Green restart, matching existing unattended MCP ergonomics.

### 4.3 Runtime Safety Invariants

- Never edit `vault.json` externally while the daemon has active tasks; all upgrades from `v1` -> `v2` occur lazily inside `VaultManager` (when enrolling the first v2 principal while unlocked) using atomic temp-file + `fsync` + `rename` with mode `0600`.
- When a principal (passkey or device token) is revoked, mark its corresponding `wrappedDeksV2[id].revoked = true` and delete its wrapped entry so even a leaked unlock key can never unwrap the DEK again.

---

## 5. SQLite Schema Additions (`daemon/src/db/database.up`)

Add idempotent migrations (`CREATE TABLE IF NOT EXISTS`) on daemon startup without altering existing `projects`, `sessions`, `tasks`, `task_events`, `steerings`, or `host_actions` tables:

- `webauthn_credentials(id TEXT PRIMARY KEY, label TEXT NOT NULL, public_key_pem TEXT NOT NULL, algorithm INTEGER NOT NULL, sign_count INTEGER NOT NULL DEFAULT 0, transports_json TEXT, prf_supported INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT)`
- `auth_challenges(id TEXT PRIMARY KEY, purpose TEXT NOT NULL, challenge TEXT NOT NULL, metadata_json TEXT, expires_at TEXT NOT NULL, consumed_at TEXT)`
- `auth_sessions(id_hash TEXT PRIMARY KEY, principal_id TEXT NOT NULL, principal_label TEXT NOT NULL, scopes_json TEXT NOT NULL, created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT)`
- `device_tokens(id TEXT PRIMARY KEY, label TEXT NOT NULL, token_hash TEXT NOT NULL, scopes_json TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT, last_used_at TEXT, revoked_at TEXT)`
- `auth_invites(id TEXT PRIMARY KEY, label TEXT NOT NULL, code_hash TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, consumed_at TEXT)`

---

## 6. Federation & Deployment Compatibility Contract

1. **MacBook / Host Federation (`upped comm` over GCP IAP `:43241`)**:
   - Completely decoupled from HTTP/mTLS and Cloudflare Tunnel.
   - Continues authenticating via GCP IAM (IAP TCP tunnel) + `upped comm` 80-bit room key + 256-bit passphrase + strict command allowlist.
2. **Nginx & Let's Encrypt (`milo-daemon`)**:
   - Keep `/etc/nginx/sites-available/antigravity-mtls` (`:443` and `:8443`) and `/etc/nginx/sites-available/milo-http-acme` (`:80`) untouched during Phase 1 and Phase 2.
   - Add a dedicated loopback site `/etc/nginx/sites-available/milo-tunnel-loopback` listening strictly on `127.0.0.1:8088`, proxying to `http://agy_backend` with `X-Proxy-Secret`, `X-Milo-Tunnel: cloudflare`, `X-Forwarded-Proto: https`, and stripped `X-Client-Cert-*` headers.
3. **Zero-Kill Blue-Green CD (`infra/gcp/deploy-release.sh`)**:
   - Because active tasks defer Blue-Green slot swaps into `.staged-release/`, deploying Phase 1 changes never kills in-flight agent runs.

---

## 7. 3-Phase Zero-Downtime Rollout Plan

### Phase 1: Parallel Stack & Implementation (Zero Breaking Changes)

1. **Infrastructure (non-disruptive)**:
   - Create Cloudflare Tunnel (`milo-daemon-tunnel`, `config_src: "cloudflare"`).
   - Route `next.milo.example.com` -> `http://127.0.0.1:8088` via proxied CNAME.
   - Install hardened `cloudflared` systemd unit on the VM with token stored at `/etc/cloudflared/token` (`0600`).
   - Add loopback Nginx listener `127.0.0.1:8088` with stripped mTLS headers.
2. **Daemon, Bridge & Web UI**:
   - Implement WebAuthn Passkey endpoints, `auth_sessions`, `device_tokens`, `auth_invites`, and Vault v2 (`daemon/src/crypto/vault.up`, `daemon/src/db/database.up`, `daemon/src/server.up`).
   - Add Passkey login/enrollment screen, Vault passphrase/PRF unlock dialog, and Device/Token management panel in `mobile/src/`.
   - Add Bearer Device Token mode to `mcp-bridge/src/bridge.up` and `milo-deploy` CLI while keeping mTLS default until Phase 2 cutover.
   - Add full automated tests covering Passkey verification, CSRF/origin rejection, scoped device token enforcement, Vault v1/v2 compatibility, and tunnel fail-closed `401` behavior.
3. **Deploy & Verify**:
   - Push to `main` and let WIF CD deploy via zero-kill Blue-Green reload.
   - Verify `https://milo.example.com` and `:8443` mTLS remain 100% healthy.
   - Verify `https://next.milo.example.com` rejects unauthenticated API calls with `401` and allows Passkey login + Vault unlock + Device Token MCP calls.

### Phase 2: Client Cutover

1. Register Passkeys on iPhone (iCloud Keychain / Face ID), MacBook (Touch ID), and primary workstation via `https://next.milo.example.com`.
2. Verify RAM Vault unlock (PRF biometric unlock + passphrase fallback) across a Blue-Green restart.
3. Mint per-device Scoped Device Tokens (`pc-mcp`, `mac-mcp`) and switch local `mcp-bridge` and `milo-deploy` configurations from `~/.milo/clients/*.crt` to `~/.milo/token` (`0600`) pointing at `https://next.milo.example.com`.
4. Run all normal workflows for 24 to 48 hours and confirm zero remaining mTLS errors or regressions.

### Phase 3: DNS Cutover & `.p12` Decommission

1. Update `milo.example.com` DNS from direct `A` record to proxied `CNAME <TUNNEL_ID>.cfargotunnel.com` and add `milo.example.com` to the Cloudflare Tunnel ingress (pointing to `http://127.0.0.1:8088`).
2. Update WebAuthn `MILO_WEBAUTHN_RP_ID=milo.example.com` (note: enrolling Passkeys with `rpId: "milo.example.com"` from Phase 1 allows credentials registered on `next.milo.example.com` to work seamlessly on `milo.example.com` without re-enrollment!).
3. Disable public Nginx listeners (`:443`, `:8443`, `:80`), remove public GCP ingress firewall rules for ports `80/443/8443` (achieving **zero public inbound ports** on the VM), and disable certbot renewal timer.
4. Remove `.p12` / `.mobileconfig` client profiles from iPhone, macOS Keychain, and workstation disk, and archive legacy mTLS provisioning docs.

> **WebAuthn `rpId` Tip**: Configure `MILO_WEBAUTHN_RP_ID=milo.example.com` (the parent registrable domain) from Day 1 while testing on `https://next.milo.example.com`. Because WebAuthn permits `rpId` to be a registrable suffix of the origin host (`next.milo.example.com` -> `milo.example.com`), every Passkey enrolled during Phase 2 continues working automatically after the Phase 3 DNS cutover to `https://milo.example.com`.

---

## 8. Verification & Rollback Checklist

### Automated Verification

- [ ] `daemon` tests: WebAuthn register/verify, signCount replay rejection, session cookie flags (`HttpOnly; Secure; SameSite=Strict`), CSRF origin check, Scoped Device Token allow/deny per scope, instant revocation, Vault v1 read + v2 wrap/unwrap + zeroization.
- [ ] Security negative test: request to loopback tunnel with forged `X-Client-Cert-Verify: SUCCESS` header MUST be stripped by Nginx and rejected with `401`.
- [ ] `mcp-bridge` tests: Bearer token transport (`Authorization: Bearer ...`), optional `X-Client-Unlock-Key`, and legacy mTLS backward compatibility.
- [ ] `mobile` build + tests: Passkey login UI, Device Token creation/revocation UI, Vault unlock UI.

### Instant Rollback (Phase 1 & Phase 2)

- Stop `cloudflared-milo.service` on the VM or set `MILO_AUTH_PASSKEY_ENABLED=0` in `/etc/agy-daemon/daemon.env`.
- Because `:443` and `:8443` mTLS listeners and `vault.json` v1 `wrappedDeks` remain intact throughout Phase 1 and 2, rollback has zero impact on legacy mTLS clients.
