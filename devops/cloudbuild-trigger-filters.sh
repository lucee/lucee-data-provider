#!/usr/bin/env bash
# Apply the included-files filters documented in devops/cloudbuild-triggers.md
# to the Cloud Build GitHub triggers in GCP project fine-way-396107.
#
# These settings live in the GCP console, not in git. This script only
# updates the trigger filters; it does not deploy anything.
#
# Usage:
#   devops/cloudbuild-trigger-filters.sh          # print the commands
#   devops/cloudbuild-trigger-filters.sh --apply  # run them
set -euo pipefail

PROJECT=fine-way-396107
REGION=global
APPLY=0

if [[ "${1:-}" == "--apply" ]]; then
  APPLY=1
elif [[ "${1:-}" != "" ]]; then
  echo "Usage: $0 [--apply]" >&2
  exit 2
fi

# trigger-id|comma-separated globs
TRIGGERS=(
  "b40e43f4-fd52-45bf-800e-31657819f623|apps/updateserver-maven/**,apps/updateserver/Dockerfile,devops/.CFconfig-update.json5"
  "c89b26c9-dd0e-4f75-bc0d-16832989a3ed|apps/maven-bridge/**"
  "8ca7872c-c0b7-4d26-b726-58faf73a42b8|apps/skill/**"
  "f1427889-2f3b-4bf4-a448-7b3f02a41fbd|apps/download8/**"
)

if [[ "$APPLY" -eq 0 ]]; then
  echo "Dry run. Re-run with --apply to update the triggers."
  echo
fi

for entry in "${TRIGGERS[@]}"; do
  id="${entry%%|*}"
  globs="${entry#*|}"
  if [[ "$APPLY" -eq 1 ]]; then
    gcloud builds triggers update github "$id" \
      --project="$PROJECT" \
      --region="$REGION" \
      --included-files="$globs"
  else
    cat <<CMD
gcloud builds triggers update github $id \\
  --project=$PROJECT --region=$REGION \\
  --included-files='$globs'

CMD
  fi
done

if [[ "$APPLY" -eq 1 ]]; then
  echo
  echo "Current includedFiles:"
  for entry in "${TRIGGERS[@]}"; do
    id="${entry%%|*}"
    echo "=== $id ==="
    gcloud builds triggers describe "$id" \
      --project="$PROJECT" \
      --region="$REGION" \
      --format='value(name,includedFiles)'
  done
fi
