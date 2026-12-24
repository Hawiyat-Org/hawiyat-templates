#!/usr/bin/env bash
# Deploy the Hawiyat templates static site on the Hetzner host.
# Usage: sudo bash deploy.sh <image-tag>
# Expects docker-compose.yml.next in /opt/hawiyat-compose-templates.
set -euo pipefail

TAG="${1:?usage: deploy.sh <image-tag>}"
ROOT="/opt/hawiyat-compose-templates"
COMPOSE_NEXT="$ROOT/docker-compose.yml.next"

if [ ! -s "$COMPOSE_NEXT" ]; then
  echo "missing next compose file: $COMPOSE_NEXT" >&2
  exit 1
fi

if [ -f "$ROOT/.env" ]; then cp -p "$ROOT/.env" "$ROOT/.env.prev"; fi
if [ -f "$ROOT/docker-compose.yml" ]; then
  cp -p "$ROOT/docker-compose.yml" "$ROOT/docker-compose.yml.prev"
fi

mv "$COMPOSE_NEXT" "$ROOT/docker-compose.yml"
printf 'IMAGE_TAG=%s\n' "$TAG" > "$ROOT/.env"
chmod 644 "$ROOT/docker-compose.yml" "$ROOT/.env"

compose() {
  docker compose -p hawiyat-compose-templates \
    -f "$ROOT/docker-compose.yml" \
    --env-file "$ROOT/.env" "$@"
}

wait_healthy() {
  local cid
  for _ in $(seq 1 30); do
    cid="$(compose ps -q app 2>/dev/null || true)"
    if [ -n "$cid" ] && docker exec "$cid" node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
      echo "healthz ok: $cid"
      return 0
    fi
    sleep 2
  done
  return 1
}

if compose pull app && compose up -d --remove-orphans && wait_healthy; then
  echo "deployed image tag: $TAG"
  exit 0
fi

echo "new release failed health check; rolling back if previous release exists" >&2
compose logs --tail=100 app || true
if [ -f "$ROOT/.env.prev" ] && [ -f "$ROOT/docker-compose.yml.prev" ]; then
  mv "$ROOT/.env.prev" "$ROOT/.env"
  mv "$ROOT/docker-compose.yml.prev" "$ROOT/docker-compose.yml"
  if compose up -d --remove-orphans && wait_healthy; then
    echo "rolled back to previous release" >&2
  else
    echo "rollback health check failed" >&2
  fi
fi
exit 1
