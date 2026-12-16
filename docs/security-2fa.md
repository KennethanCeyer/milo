# Milo Two-Factor Authentication (2FA) & Recovery Security Guide

Milo provides **optional** RFC 6238 TOTP Two-Factor Authentication compatible with **Google Authenticator**, **KeePassXC**, **KeePassDX**, **KeePass 2**, **1Password**, and **Authy**, layered on top of strict TLS 1.3 mutual TLS (mTLS) and certificate-bound AES-256-GCM vault encryption.

---

## Security Architecture & Threat Mitigations

Every classic 2FA and account-recovery pitfall is mitigated by design:

| Threat | Mitigation in Milo |
| --- | --- |
| **Plaintext recovery code leak** | Recovery codes are NEVER stored in plaintext. Milo generates 10 codes with 64-bit CSPRNG entropy (`XXXX-XXXX-XXXX-XXXX`), hashes each with a unique 16-byte random salt via `scrypt` (`N=16384, r=8, p=1`), and displays plaintext **once only** on enrollment or rotation. |
| **TOTP replay attack** | Milo records the highest accepted 30-second time step (`last_used_step`) monotonically and strictly rejects any code with `step <= last_used_step`, even within the same 30-second window. |
| **Timing side-channels** | TOTP codes, session HMACs, and scrypt recovery hashes are compared with `crypto.timingSafeEqual`. Recovery verification scans all unused codes in constant work without early exit. |
| **Brute-force guessing** | Per-certificate failure tracking enforces exponential lockout after 5 consecutive failures (`60s -> 120s -> 240s -> 480s -> 900s` max), returning HTTP `429 Too Many Requests` with `retryAfterSec`. |
| **Unverified activation lockout** | Enrollment is a strict two-step handshake (`POST /api/2fa/setup` with 10-minute pending TTL -> `POST /api/2fa/confirm` requiring a live 6-digit code from the user's app). |
| **Recovery-code privilege escalation** | Regenerating 10 fresh recovery codes requires a **live 6-digit TOTP code** (a single leaked recovery code cannot mint 10 fresh codes). |
| **Cross-device session theft** | Verified 2FA session tokens (`m2fa_<id>.<nonce>.<hmac>`) are cryptographically bound to the client's mTLS certificate SHA-256 fingerprint, stored hashed in SQLite, transmitted via `HttpOnly; SameSite=Strict` cookie or `X-Milo-2FA-Token`, and revoked atomically on disable or recovery. |
| **QR secret leakage** | QR codes are rendered locally on the Milo daemon as inline SVG (`qrcode` package) with zero third-party network calls. |

---

## Step-by-Step Setup

### 1. Open Settings -> Two-Factor Auth (Optional)

Tap the top-right **Settings** button in Milo, scroll to **Two-Factor Auth (Optional)**, pick your preferred preset (**Google Authenticator** or **KeePassXC / KeePass**), and tap **Set Up Two-Factor Auth**.

![Milo 2FA Setup QR & KeePass URI](./images/guide-05-settings-2fa-setup.png)

- **Google Authenticator / KeePassDX (mobile)**: Scan the locally generated QR code.
- **KeePassXC / KeePass 2 (desktop)**: Tap **Copy KeePass URI** and paste the `otpauth://totp/...` URI directly into your KeePass entry's TOTP setup (or use **Copy Secret** with `SHA1`, `6 digits`, `30s`).
- Optionally toggle **Require 2FA for MCP bridge** depending on whether your desktop MCP agent should require a 2FA token (`AGY_2FA_TOKEN` / `AGY_2FA_CODE`) or rely solely on mTLS + unlock key.

### 2. Verify & Save Your 10 One-Time Recovery Codes

Enter the live 6-digit code from your authenticator and tap **Verify & Enable**. Immediately store the 10 single-use recovery codes shown once in KeePassXC or an offline backup.

![Milo 10 One-Time Recovery Codes](./images/guide-06-2fa-recovery-codes.png)

---

## Recovery Procedures (If You Lose Your Authenticator)

### Option A: Sign In Once With a Recovery Code

On the **Two-Factor Verification** gate, tap **Lost authenticator? Use a recovery code**, enter one unused `XXXX-XXXX-XXXX-XXXX` code, and tap **Sign In With Recovery Code**. That single code is atomically consumed and a 12-hour certificate-bound 2FA session is granted.

### Option B: Safely Reset & Re-Enroll Using a Recovery Code

If your phone or KeePass authenticator is permanently lost:

1. On the **Two-Factor Verification** gate, switch to recovery mode.
2. Enter one unused recovery code and tap **Disable Lost 2FA & Re-Enroll**.
3. Milo consumes the recovery code, disables the lost 2FA secret, revokes all active 2FA sessions, records `2fa_recover_reset` in `audit_log`, and opens **Settings** so you can immediately enroll a new authenticator.

![Milo 2FA Gate & Recovery](./images/guide-07-2fa-gate-recovery.png)

### Option C: Local Server Break-Glass Recovery (Both Authenticator & All Recovery Codes Lost)

If you lose **both** your authenticator device **and** all 10 recovery codes, remote HTTP recovery is intentionally impossible. An operator with authenticated SSH/IAP access to the host can run the local break-glass CLI:

```bash
sudo -u agy-daemon node /opt/antigravity-remote/daemon/dist/cli/recover-2fa.js \
  --db=/var/lib/agy-daemon/daemon.sqlite \
  --confirm RESET_2FA \
  --reason "lost-device-and-codes"
```

This disables 2FA, wipes pending/active TOTP secrets and recovery codes, revokes all 2FA sessions, and appends a `2fa_break_glass_reset` entry to `audit_log`. Re-enroll a new authenticator immediately afterward in Milo Settings.

---

## REST API Reference

| Endpoint | Method | Auth | Purpose |
| --- | --- | --- | --- |
| `/api/2fa/status` | `GET` | mTLS | Returns `{ twoFactor: { enabled, verified, label, remainingRecoveryCodes, totalRecoveryCodes, enforceOnMcp, retryAfterSec, ... } }` |
| `/api/2fa/setup` | `POST` | mTLS + 2FA* | Begins two-step enrollment; returns `{ setup: { secret, formattedSecret, otpauthUri, qrSvg, expiresAt } }` |
| `/api/2fa/confirm` | `POST` | mTLS + 2FA* | Verifies 6-digit code, activates 2FA, sets `HttpOnly` cookie, and returns 10 recovery codes once |
| `/api/2fa/verify` | `POST` | mTLS | Verifies 6-digit TOTP or single-use recovery code and issues fingerprint-bound `sessionToken` |
| `/api/2fa/recover` | `POST` | mTLS | Consumes one recovery code to safely disable lost 2FA and revoke all sessions |
| `/api/2fa/recovery-codes/regenerate` | `POST` | mTLS + 2FA | Requires a live 6-digit TOTP code; invalidates old recovery codes and emits 10 fresh ones once |
| `/api/2fa/disable` | `POST` | mTLS + 2FA | Requires valid TOTP or recovery code; disables 2FA and revokes all sessions |
| `/api/2fa/config` | `PATCH` | mTLS + 2FA | Updates `{ enforceOnMcp: boolean }` |

*\*When 2FA is not yet enabled, `/setup` and `/confirm` require only mTLS.*
