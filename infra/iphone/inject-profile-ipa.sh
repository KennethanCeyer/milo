#!/usr/bin/env bash
set -euo pipefail

# Injects your personal milo-iphone.mobileconfig locally into Milo-unsigned.ipa
# so the iOS app connects automatically on first launch (zero manual import!).
# Never commits or uploads private certificates to Git.
#
# Usage:
#   ./infra/iphone/inject-profile-ipa.sh <path/to/milo-iphone.mobileconfig> [Milo-unsigned.ipa] [Milo-ready.ipa]

if [ $# -lt 1 ]; then
  echo "Usage: $0 <path/to/milo-iphone.mobileconfig> [Milo-unsigned.ipa] [Milo-ready.ipa]" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

PROFILE_PATH="$1"
INPUT_IPA="${2:-$REPO_ROOT/mobile/ios/App/build/dist/Milo-unsigned.ipa}"
OUTPUT_IPA="${3:-$REPO_ROOT/mobile/ios/App/build/dist/Milo-ready.ipa}"

if [ ! -f "$PROFILE_PATH" ]; then
  echo "Error: Profile not found: $PROFILE_PATH" >&2
  exit 1
fi

if [ ! -f "$INPUT_IPA" ]; then
  echo "Error: Unsigned IPA not found: $INPUT_IPA" >&2
  echo "Download Milo-unsigned.ipa from GitHub Actions (Build iOS Native App) first." >&2
  exit 1
fi

if ! grep -q "com.apple.security.pkcs12" "$PROFILE_PATH" || ! grep -q "com.apple.security.root" "$PROFILE_PATH"; then
  echo "Error: $PROFILE_PATH does not look like a valid Milo mTLS .mobileconfig profile." >&2
  exit 1
fi

WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

unzip -q "$INPUT_IPA" -d "$WORK_DIR"

APP_DIR="$(find "$WORK_DIR/Payload" -maxdepth 1 -name '*.app' -type d | head -n 1)"
if [ -z "$APP_DIR" ]; then
  echo "Error: Could not find Payload/*.app inside $INPUT_IPA" >&2
  exit 1
fi

cp "$PROFILE_PATH" "$APP_DIR/milo-bundled.mobileconfig"
chmod 600 "$APP_DIR/milo-bundled.mobileconfig"

mkdir -p "$(dirname "$OUTPUT_IPA")"
ABS_OUT="$(cd "$(dirname "$OUTPUT_IPA")" && pwd)/$(basename "$OUTPUT_IPA")"
rm -f "$ABS_OUT"

(cd "$WORK_DIR" && zip -qr "$ABS_OUT" Payload)
chmod 600 "$ABS_OUT"

echo "Ready! Personalized zero-click IPA created at:"
echo "  $ABS_OUT"
echo ""
echo "Next: Option-click AltServer in the menu bar -> Sideload .ipa -> select your iPhone -> pick Milo-ready.ipa."

if [ "$(uname -s)" = "Darwin" ] && [ -t 1 ]; then
  open -R "$ABS_OUT" >/dev/null 2>&1 || true
fi
