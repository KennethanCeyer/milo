#!/usr/bin/env bash
set -euo pipefail

# Zero-downtime Blue-Green reload script for Antigravity Daemon on GCP VM.
# Starts standby slot (9001 <-> 9002), verifies /internal/health, atomically
# switches Nginx upstream, reloads Nginx (0 dropped connections), then drains old slot.

CURRENT_PORT=$(grep -oE '900[12]' /etc/nginx/conf.d/agy-upstream.inc | head -n1 || echo "9001")
if [ "$CURRENT_PORT" = "9001" ]; then
  NEXT_PORT="9002"
else
  NEXT_PORT="9001"
fi

echo "Zero-downtime deploy: active=${CURRENT_PORT} -> next=${NEXT_PORT}"

systemctl enable --now "agy-daemon@${NEXT_PORT}.service"
systemctl restart "agy-daemon@${NEXT_PORT}.service"

# Wait for standby slot health check (verifies DB + static index.html availability)
READY=0
for i in $(seq 1 30); do
  if curl -sf --max-time 3 "http://127.0.0.1:${NEXT_PORT}/internal/health" | grep -q '"status":"ok"'; then
    READY=1
    break
  fi
  sleep 0.5
done

if [ "$READY" -ne 1 ]; then
  echo "ERROR: Standby slot ${NEXT_PORT} failed health check; keeping ${CURRENT_PORT} live."
  systemctl stop "agy-daemon@${NEXT_PORT}.service" || true
  exit 1
fi

# Atomic upstream swap + zero-downtime Nginx reload
printf "server 127.0.0.1:%s;\n" "$NEXT_PORT" > /etc/nginx/conf.d/agy-upstream.inc.tmp
mv /etc/nginx/conf.d/agy-upstream.inc.tmp /etc/nginx/conf.d/agy-upstream.inc
nginx -t
systemctl reload nginx

echo "Switched traffic to ${NEXT_PORT}. Gracefully draining old slot ${CURRENT_PORT}..."
sleep 2
if [ "$CURRENT_PORT" != "$NEXT_PORT" ]; then
  systemctl stop "agy-daemon@${CURRENT_PORT}.service" || true
  systemctl disable "agy-daemon@${CURRENT_PORT}.service" || true
fi

echo "Zero-downtime reload complete! Live slot: ${NEXT_PORT}"
