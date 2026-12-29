#!/usr/bin/env bash
set -euo pipefail
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
kubectl kustomize "$OVERLAY" > "$out/rendered.yaml"
{
  echo 'apiVersion: kustomize.config.k8s.io/v1beta1'
  echo 'kind: Kustomization'
  echo 'resources:'
  echo '  - rendered.yaml'
  if [ -n "$RESTART" ]; then
    sha=$(sha256sum "$out/rendered.yaml" | cut -c1-16)
    # target без namespace: rendered Deployment уже має namespace
    # overlay, тож SMP без target його не знаходить.
    echo 'patches:'
    echo '  - target:'
    echo '      kind: Deployment'
    echo "      name: $RESTART"
    echo '    patch: |-'
    echo '      apiVersion: apps/v1'
    echo '      kind: Deployment'
    echo '      metadata:'
    echo "        name: $RESTART"
    echo '      spec:'
    echo '        template:'
    echo '          metadata:'
    echo '            annotations:'
    echo "              $RESTART_ANNOTATION: '$sha'"
  fi
} > "$out/kustomization.yaml"
kubectl kustomize "$out" > /dev/null
repo="${REGISTRY%/}/${ARTIFACT#/}"
flux push artifact "oci://${repo}:${VERSION}" \
  --path="$out" \
  --source="${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}" \
  --revision="${GITHUB_REF_NAME}@sha1:${GITHUB_SHA}"
echo "опубліковано ${repo}:${VERSION}"
