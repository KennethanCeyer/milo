#!/usr/bin/env bash
set -euo pipefail

# One-shot bootstrapper for GitHub Actions CD via GCP Workload Identity Federation (OIDC).
# Configures keyless authentication from GitHub Actions (`main` branch) to your Milo GCP VM
# over Identity-Aware Proxy (IAP) + OS Login, and writes masked repository secrets/variables.
#
# Usage:
#   ./infra/gcp/setup-wif-cd.sh \
#     --project <GCP_PROJECT_ID> \
#     --zone <GCP_ZONE> \
#     --vm <GCP_VM_NAME> \
#     --repo <OWNER/REPO> \
#     [--pool github-actions-pool] \
#     [--provider github-oidc] \
#     [--sa github-milo-cd] \
#     [--skip-gh] \
#     [--dry-run]

PROJECT_ID="${MILO_PROJECT:-}"
ZONE="${MILO_ZONE:-}"
VM_NAME="${MILO_VM:-}"
GH_REPO="${MILO_GH_REPO:-}"
POOL_ID="github-actions-pool"
PROVIDER_ID="github-oidc"
SA_NAME="github-milo-cd"
SKIP_GH=0
DRY_RUN=0

usage() {
  cat <<'EOF'
Usage: setup-wif-cd.sh --project <id> --zone <zone> --vm <name> --repo <owner/repo> [options]

Options:
  --project <id>        GCP project ID hosting the Milo VM
  --zone <zone>         GCP Compute Engine zone (e.g. us-west1-b)
  --vm <name>           GCP Compute Engine instance name
  --repo <owner/repo>   GitHub repository allowed to deploy (e.g. owner/milo)
  --pool <id>           Workload Identity Pool ID (default: github-actions-pool)
  --provider <id>       OIDC Provider ID (default: github-oidc)
  --sa <name>           Service account short name (default: github-milo-cd)
  --skip-gh             Configure GCP only; print gh secret/variable commands instead
  --dry-run             Print all gcloud and gh commands without executing
  -h, --help            Show this help message
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --project) PROJECT_ID="$2"; shift 2 ;;
    --zone) ZONE="$2"; shift 2 ;;
    --vm) VM_NAME="$2"; shift 2 ;;
    --repo) GH_REPO="$2"; shift 2 ;;
    --pool) POOL_ID="$2"; shift 2 ;;
    --provider) PROVIDER_ID="$2"; shift 2 ;;
    --sa) SA_NAME="$2"; shift 2 ;;
    --skip-gh) SKIP_GH=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage; exit 2 ;;
  esac
done

for required in PROJECT_ID ZONE VM_NAME GH_REPO; do
  if [ -z "${!required}" ]; then
    echo "ERROR: Missing required option for ${required}" >&2
    usage
    exit 2
  fi
done

run_cmd() {
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '[dry-run] %s\n' "$*"
  else
    "$@"
  fi
}

SA_EMAIL="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
if [ "$DRY_RUN" -eq 1 ]; then
  PROJECT_NUMBER="<PROJECT_NUMBER>"
  VM_SA_EMAIL="<VM_ATTACHED_SA_EMAIL>"
else
  if ! command -v gcloud >/dev/null 2>&1; then
    echo "ERROR: gcloud CLI not found. Install Google Cloud SDK and run 'gcloud auth login'." >&2
    exit 1
  fi
  if [ -z "$(gcloud auth list --filter=status:ACTIVE --format='value(account)' 2>/dev/null | head -n1)" ]; then
    echo "ERROR: No active gcloud account. Run 'gcloud auth login' before setup-wif-cd.sh." >&2
    exit 1
  fi
  if [ "$SKIP_GH" -eq 0 ]; then
    if ! command -v gh >/dev/null 2>&1; then
      echo "ERROR: gh CLI not found. Install GitHub CLI or re-run with --skip-gh." >&2
      exit 1
    fi
    if ! gh auth status >/dev/null 2>&1; then
      echo "ERROR: gh CLI is not authenticated. Run 'gh auth login' or re-run with --skip-gh." >&2
      exit 1
    fi
  fi
  PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"
  VM_SA_EMAIL="$(gcloud compute instances describe "$VM_NAME" --project="$PROJECT_ID" --zone="$ZONE" --format='value(serviceAccounts[0].email)' 2>/dev/null || true)"
fi

WIF_PROVIDER="projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/${POOL_ID}/providers/${PROVIDER_ID}"
WIF_MEMBER="principalSet://iam.googleapis.com/projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/${POOL_ID}/attribute.repository/${GH_REPO}"

echo "=== 1. Enable required GCP APIs ==="
run_cmd gcloud services enable \
  iam.googleapis.com \
  iamcredentials.googleapis.com \
  iap.googleapis.com \
  compute.googleapis.com \
  oslogin.googleapis.com \
  --project="$PROJECT_ID"

echo "=== 2. Ensure Workload Identity Pool (${POOL_ID}) ==="
if [ "$DRY_RUN" -eq 1 ] || ! gcloud iam workload-identity-pools describe "$POOL_ID" --project="$PROJECT_ID" --location="global" >/dev/null 2>&1; then
  run_cmd gcloud iam workload-identity-pools create "$POOL_ID" \
    --project="$PROJECT_ID" \
    --location="global" \
    --display-name="GitHub Actions Pool"
fi

echo "=== 3. Ensure GitHub OIDC Provider (${PROVIDER_ID}) ==="
if [ "$DRY_RUN" -eq 1 ] || ! gcloud iam workload-identity-pools providers describe "$PROVIDER_ID" --project="$PROJECT_ID" --location="global" --workload-identity-pool="$POOL_ID" >/dev/null 2>&1; then
  run_cmd gcloud iam workload-identity-pools providers create-oidc "$PROVIDER_ID" \
    --project="$PROJECT_ID" \
    --location="global" \
    --workload-identity-pool="$POOL_ID" \
    --display-name="GitHub Actions OIDC" \
    --issuer-uri="https://token.actions.githubusercontent.com" \
    --attribute-mapping="google.subject=assertion.sub,attribute.actor=assertion.actor,attribute.repository=assertion.repository,attribute.ref=assertion.ref" \
    --attribute-condition="assertion.repository=='${GH_REPO}' && assertion.ref=='refs/heads/main'"
fi

echo "=== 4. Ensure dedicated CD Service Account (${SA_EMAIL}) ==="
if [ "$DRY_RUN" -eq 1 ] || ! gcloud iam service-accounts describe "$SA_EMAIL" --project="$PROJECT_ID" >/dev/null 2>&1; then
  run_cmd gcloud iam service-accounts create "$SA_NAME" \
    --project="$PROJECT_ID" \
    --display-name="GitHub Actions Milo Blue-Green CD"
fi

echo "=== 5. Bind GitHub repository OIDC identity to ${SA_EMAIL} ==="
run_cmd gcloud iam service-accounts add-iam-policy-binding "$SA_EMAIL" \
  --project="$PROJECT_ID" \
  --role="roles/iam.workloadIdentityUser" \
  --member="$WIF_MEMBER"

echo "=== 6. Grant least-privilege IAP + OS Login roles for Blue-Green deploy ==="
run_cmd gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/iap.tunnelResourceAccessor" \
  --condition=None

run_cmd gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/compute.viewer" \
  --condition=None

run_cmd gcloud compute instances add-iam-policy-binding "$VM_NAME" \
  --project="$PROJECT_ID" \
  --zone="$ZONE" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/compute.osAdminLogin"

if [ -n "$VM_SA_EMAIL" ]; then
  run_cmd gcloud iam service-accounts add-iam-policy-binding "$VM_SA_EMAIL" \
    --project="$PROJECT_ID" \
    --member="serviceAccount:${SA_EMAIL}" \
    --role="roles/iam.serviceAccountUser"
fi

echo "=== 7. Ensure OS Login is enabled on VM (${VM_NAME}) ==="
run_cmd gcloud compute instances add-metadata "$VM_NAME" \
  --project="$PROJECT_ID" \
  --zone="$ZONE" \
  --metadata="enable-oslogin=TRUE"

echo "=== 8. Configure GitHub Actions Secrets & CD Toggle on ${GH_REPO} ==="
if [ "$SKIP_GH" -eq 1 ]; then
  cat <<EOF
Run the following commands with an authenticated gh CLI:
  gh secret set MILO_GCP_WIF_PROVIDER --repo "${GH_REPO}" --body "${WIF_PROVIDER}"
  gh secret set MILO_GCP_SERVICE_ACCOUNT --repo "${GH_REPO}" --body "${SA_EMAIL}"
  gh secret set MILO_GCP_PROJECT --repo "${GH_REPO}" --body "${PROJECT_ID}"
  gh secret set MILO_GCP_ZONE --repo "${GH_REPO}" --body "${ZONE}"
  gh secret set MILO_GCP_VM --repo "${GH_REPO}" --body "${VM_NAME}"
  gh variable set MILO_CD_ENABLED --repo "${GH_REPO}" --body "true"
EOF
else
  run_cmd gh secret set MILO_GCP_WIF_PROVIDER --repo "$GH_REPO" --body "$WIF_PROVIDER"
  run_cmd gh secret set MILO_GCP_SERVICE_ACCOUNT --repo "$GH_REPO" --body "$SA_EMAIL"
  run_cmd gh secret set MILO_GCP_PROJECT --repo "$GH_REPO" --body "$PROJECT_ID"
  run_cmd gh secret set MILO_GCP_ZONE --repo "$GH_REPO" --body "$ZONE"
  run_cmd gh secret set MILO_GCP_VM --repo "$GH_REPO" --body "$VM_NAME"
  run_cmd gh variable set MILO_CD_ENABLED --repo "$GH_REPO" --body "true"
fi

echo "Done! Pushing to ${GH_REPO} main will now run CI and automatically trigger zero-downtime Blue-Green CD."
