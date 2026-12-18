#!/usr/bin/env bash
set -euo pipefail

# Hardened 24/7 zero-downtime VM setup script (runs on Ubuntu 24.04 GCP e2-micro)
# Architecture:
#   Internet -> Nginx TLS 1.3 mTLS (:8443, ssl_verify_client on)
#            -> Localhost active upstream (127.0.0.1:9001 blue OR 127.0.0.1:9002 green)
#            -> Unprivileged systemd daemon (agy-daemon) with zeroized RAM KeyVault
#   SSH allowed ONLY via GCP IAP (35.235.240.0/20) — port 22 blocked from public internet!

export DEBIAN_FRONTEND=noninteractive

# 1. Add 2GB swap so e2-micro (1GB RAM) runs comfortably 24/7/365
if [ ! -f /swapfile ]; then
  fallocate -l 2G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

# 2. Install Nginx, Node.js 24, git, ffmpeg, ufw, unattended-upgrades
apt-get update -qq
apt-get install -y -qq curl ca-certificates gnupg nginx git ffmpeg ufw unattended-upgrades openssl

if ! command -v node >/dev/null 2>&1 || [ "$(node -v | cut -d. -f1 | tr -d v)" -lt 24 ]; then
  curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
  apt-get install -y -qq nodejs
fi

npm install -g --no-audit --no-fund @openai/codex@0.177.4
# Ubuntu 24.04 restricts unprivileged user namespaces by default. Grant only
# the root-installed Codex sandbox helper its required user namespace.
BWRAP="$(npm root -g)/@openai/codex/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/codex-resources/bwrap"
if [ -x "$BWRAP" ] && [ -f /proc/sys/kernel/apparmor_restrict_unprivileged_userns ]; then
  cat >/etc/apparmor.d/milo-codex-bwrap <<EOF
abi <abi/4.0>,
include <tunables/global>
profile milo-codex-bwrap "$BWRAP" flags=(unconfined) {
  userns,
}
EOF
  apparmor_parser -r /etc/apparmor.d/milo-codex-bwrap
fi

# 3. Create unprivileged system user and strict directory permissions
if ! id -u agy-daemon >/dev/null 2>&1; then
  useradd --system --no-create-home --shell /usr/sbin/nologin agy-daemon
fi

mkdir -p /opt/antigravity-remote/mobile-good /var/lib/agy-daemon/{certs,workspace,mobile-dist,jobs} /etc/agy-daemon
chown -R agy-daemon:agy-daemon /var/lib/agy-daemon
chown -R root:agy-daemon /var/lib/agy-daemon/mobile-dist /opt/antigravity-remote/mobile-good
chmod -R a+rX,go-w /var/lib/agy-daemon/mobile-dist /opt/antigravity-remote/mobile-good
chmod 700 /var/lib/agy-daemon /var/lib/agy-daemon/certs

# 4. Generate local Nginx <-> Daemon proxy shared secret (never exposed externally)
if [ ! -f /etc/agy-daemon/proxy.secret ]; then
  openssl rand -hex 32 > /etc/agy-daemon/proxy.secret
  chmod 640 /etc/agy-daemon/proxy.secret
  chown root:agy-daemon /etc/agy-daemon/proxy.secret
fi

PROXY_SECRET="$(cat /etc/agy-daemon/proxy.secret)"

# 5. Create systemd template unit for Blue (9001) / Green (9002) zero-downtime instances
cat >/etc/systemd/system/agy-daemon@.service <<EOF
[Unit]
Description=Antigravity Remote Agent Daemon (slot %i)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=agy-daemon
Group=agy-daemon
RuntimeDirectory=milo-codex-%i
RuntimeDirectoryMode=0700
WorkingDirectory=/opt/antigravity-remote/daemon
Environment=NODE_ENV=production
Environment=AGY_HOST=127.0.0.1
Environment=AGY_PORT=%i
Environment=AGY_DATA_DIR=/var/lib/agy-daemon
Environment=HOME=/var/lib/agy-daemon
Environment=GH_CONFIG_DIR=/var/lib/agy-daemon/.config/gh
Environment=AGY_VAULT_PATH=/var/lib/agy-daemon/vault.json
Environment=AGY_DB_PATH=/var/lib/agy-daemon/daemon.sqlite
Environment=AGY_WORKSPACE_DIR=/var/lib/agy-daemon/workspace
Environment=AGY_STATIC_DIR=/var/lib/agy-daemon/mobile-dist
Environment=AGY_FALLBACK_STATIC_DIR=/opt/antigravity-remote/mobile-good
Environment=AGY_JOBS_DIR=/var/lib/agy-daemon/jobs
Environment=AGY_MAX_CONCURRENT_SESSIONS=7
Environment=AGY_TRUSTED_PROXY_SECRET=${PROXY_SECRET}
Environment=AGY_UPLIFT_SERVER_BIN=/opt/antigravity-remote/server/dist/milo-server
Environment=AGY_WORKERS=2
Environment=AGY_AUTO_LOCK_ON_DRAIN=true
Environment=NODE_OPTIONS=--max-old-space-size=1536
ExecStart=/usr/bin/node /opt/antigravity-remote/daemon/dist/index.js
Restart=always
RestartSec=2
TimeoutStopSec=30
KillSignal=SIGTERM
KillMode=control-group
SendSIGKILL=yes
MemoryHigh=2500M
MemoryMax=3200M
TasksMax=512

# Systemd Hardening Sandbox
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictRealtime=true
RestrictSUIDSGID=true
ReadWritePaths=/var/lib/agy-daemon

[Install]
WantedBy=multi-user.target
EOF

# 6. Configure Nginx TLS 1.3 strict mTLS terminator on :8443 with Blue/Green upstream include
cat >/etc/nginx/conf.d/agy-upstream.inc <<EOF
server 127.0.0.1:9001;
EOF

rm -f /etc/nginx/sites-enabled/default

cat >/etc/nginx/sites-available/antigravity-mtls <<EOF
limit_req_zone \$ssl_client_fingerprint zone=agy_limit:10m rate=20r/s;

upstream agy_backend {
    include /etc/nginx/conf.d/agy-upstream.inc;
    keepalive 32;
}

server {
    listen 8443 ssl http2;
    listen [::]:8443 ssl http2;
    server_name _;

    ssl_certificate     /var/lib/agy-daemon/certs/server.crt;
    ssl_certificate_key /var/lib/agy-daemon/certs/server.key;
    ssl_client_certificate /var/lib/agy-daemon/certs/ca.crt;
    ssl_verify_client   on;
    ssl_verify_depth    2;
    ssl_protocols       TLSv1.3;
    ssl_prefer_server_ciphers on;
    ssl_session_cache   shared:SSL:10m;
    ssl_session_timeout 1d;
    ssl_session_tickets on;

    client_max_body_size 16m;

    location = /api/events {
        proxy_pass http://agy_backend;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host \$host;
        proxy_set_header X-Proxy-Secret "${PROXY_SECRET}";
        proxy_set_header X-Client-Cert-Verify \$ssl_client_verify;
        proxy_set_header X-Client-Cert-Pem \$ssl_client_escaped_cert;
        gzip off;
        proxy_buffering off;
        proxy_cache off;
        chunked_transfer_encoding on;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }

    location ~ ^/(?:api/|mcp$) {
        limit_req zone=agy_limit burst=40 nodelay;
        proxy_pass http://agy_backend;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host \$host;
        proxy_set_header X-Proxy-Secret "${PROXY_SECRET}";
        proxy_set_header X-Client-Cert-Verify \$ssl_client_verify;
        proxy_set_header X-Client-Cert-Pem \$ssl_client_escaped_cert;
        gzip off;
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }

    location / {
        limit_req zone=agy_limit burst=60 nodelay;
        proxy_pass http://agy_backend;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host \$host;
        proxy_set_header X-Proxy-Secret "${PROXY_SECRET}";
        proxy_set_header X-Client-Cert-Verify \$ssl_client_verify;
        proxy_set_header X-Client-Cert-Pem \$ssl_client_escaped_cert;
        gzip on;
        gzip_comp_level 5;
        gzip_min_length 256;
        gzip_vary on;
        gzip_proxied any;
        gzip_types text/css application/javascript text/javascript application/json image/svg+xml font/woff font/woff2 application/manifest+json;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
EOF

ln -sf /etc/nginx/sites-available/antigravity-mtls /etc/nginx/sites-enabled/antigravity-mtls

# Nginx needs read access to certs dir (server.crt, server.key, ca.crt)
usermod -aG agy-daemon www-data || true
chmod 750 /var/lib/agy-daemon /var/lib/agy-daemon/certs

# 7. Configure UFW host firewall (only 8443 + SSH from GCP IAP)
ufw --force reset
ufw default deny incoming
ufw default allow outgoing
ufw allow 8443/tcp comment 'Antigravity mTLS HTTPS'
ufw allow from 35.235.240.0/20 to any port 22 proto tcp comment 'GCP IAP SSH only'
ufw --force enable

# 8. Install zero-kill staged release promotion timer (runs every 60s; promotes staged CD bundles once idle)
cat >/etc/systemd/system/milo-staged-reload.service <<'EOF'
[Unit]
Description=Promote staged Milo Blue-Green release when daemon is idle
After=network-online.target

[Service]
Type=oneshot
ExecStart=/opt/antigravity-remote/infra/promote-staged-release.sh
EOF

cat >/etc/systemd/system/milo-staged-reload.timer <<'EOF'
[Unit]
Description=Check every 60s for staged Milo releases awaiting idle zero-kill cutover

[Timer]
OnBootSec=60s
OnUnitActiveSec=60s
Unit=milo-staged-reload.service

[Install]
WantedBy=timers.target
EOF

# 9. Enable automatic security updates and staged release timer
systemctl enable --now unattended-upgrades || true
systemctl daemon-reload
systemctl enable --now milo-staged-reload.timer || true
echo "VM hardened setup complete."
