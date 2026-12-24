#!/usr/bin/env bash
# Deploy the Hawiyat templates static site on the Hetzner host.
# Run as root: sudo bash -s -- <image-ref> <git-sha> <compose-next-path>
set -euo pipefail

IMAGE_REF="${1:?usage: deploy.sh <image-reference> <git-sha> <compose-next>}"
EXPECTED_SHA="${2:?usage: deploy.sh <image-reference> <git-sha> <compose-next>}"
COMPOSE_NEXT="${3:?usage: deploy.sh <image-reference> <git-sha> <compose-next>}"
if [[ ! "$IMAGE_REF" =~ ^ghcr\.io/hawiyat-org/hawiyat-templates@sha256:[0-9a-f]{64}$ ]]; then
  echo "invalid image reference: $IMAGE_REF" >&2
  exit 1
fi
if [[ ! "$EXPECTED_SHA" =~ ^[0-9a-f]{40}$ ]]; then
  echo "invalid git sha: $EXPECTED_SHA" >&2
  exit 1
fi

ROOT="/opt/hawiyat-compose-templates"
case "$COMPOSE_NEXT" in
  "$ROOT"/docker-compose.yml.next.*) ;;
  *) echo "invalid staged compose path: $COMPOSE_NEXT" >&2; exit 1 ;;
esac

if [ "$(id -u)" -ne 0 ]; then
  echo "deploy.sh must run as root" >&2
  exit 1
fi
if [ ! -d "$ROOT" ] || [ -L "$ROOT" ]; then
  echo "invalid deploy root: $ROOT" >&2
  exit 1
fi
for path in "$COMPOSE_NEXT" "$ROOT/.env.next" "$ROOT/.env.restore" "$ROOT/docker-compose.yml.restore" "$ROOT/.deploy.lock" "$ROOT/docker-compose.yml" "$ROOT/.env" "$ROOT/.env.good" "$ROOT/docker-compose.yml.good" "$ROOT/.env.prev" "$ROOT/docker-compose.yml.prev"; do
  if [ -L "$path" ]; then
    echo "refusing symlink in deploy directory: $path" >&2
    exit 1
  fi
done
if [ ! -s "$COMPOSE_NEXT" ] || [ "$(stat -c %u "$COMPOSE_NEXT")" != "0" ]; then
  echo "missing or non-root compose file: $COMPOSE_NEXT" >&2
  exit 1
fi

exec 9>"$ROOT/.deploy.lock"
if ! flock -n 9; then
  echo "another templates deployment is already running" >&2
  exit 1
fi

cleanup_stage() {
  rm -f "$COMPOSE_NEXT" "$ROOT/.env.next" "$ROOT/.env.restore" "$ROOT/docker-compose.yml.restore"
}
trap cleanup_stage EXIT

if { [ -f "$ROOT/.env" ] && [ ! -f "$ROOT/docker-compose.yml" ]; } || \
   { [ ! -f "$ROOT/.env" ] && [ -f "$ROOT/docker-compose.yml" ]; }; then
  echo "inconsistent previous deploy state in $ROOT" >&2
  exit 1
fi

# Validate and pull the new image before touching the active release.
env IMAGE_REF="$IMAGE_REF" docker compose -p hawiyat-compose-templates \
  -f "$COMPOSE_NEXT" config -q
env IMAGE_REF="$IMAGE_REF" docker compose -p hawiyat-compose-templates \
  -f "$COMPOSE_NEXT" pull app

for active in "$ROOT/.env" "$ROOT/docker-compose.yml"; do
  if [ -f "$active" ] && [ "$(stat -c %u "$active")" != "0" ]; then
    echo "refusing non-root-owned active file: $active" >&2
    exit 1
  fi
done
{
  if [ -f "$ROOT/.env" ]; then
    grep -v '^IMAGE_REF=' "$ROOT/.env" || true
  fi
  printf 'IMAGE_REF=%s\n' "$IMAGE_REF"
} > "$ROOT/.env.next"
chown root:root "$ROOT/.env.next"
chmod 600 "$ROOT/.env.next"
mv "$ROOT/.env.next" "$ROOT/.env"
mv "$COMPOSE_NEXT" "$ROOT/docker-compose.yml"
chown root:root "$ROOT/docker-compose.yml"
chmod 644 "$ROOT/docker-compose.yml"

compose() {
  docker compose -p hawiyat-compose-templates \
    -f "$ROOT/docker-compose.yml" \
    --env-file "$ROOT/.env" "$@"
}

healthy_once() {
  local expected="$1" expected_sha="${2:-}" cid state image check_js
  cid="$(compose ps -q app 2>/dev/null || true)"
  if [ -z "$cid" ]; then return 1; fi
  state="$(docker inspect -f '{{.State.Status}}' "$cid" 2>/dev/null || true)"
  image="$(docker inspect -f '{{.Config.Image}}' "$cid" 2>/dev/null || true)"
  if [ "$state" != "running" ] || [ "$image" != "$expected" ]; then return 1; fi
  if [ -n "$expected_sha" ]; then
    check_js="Promise.all([fetch('http://127.0.0.1:8080/healthz'),fetch('http://127.0.0.1:8080/version.json').then(r=>r.json())]).then(([h,v])=>{if(!h.ok||v.sha!=='$expected_sha')process.exit(1)}).catch(()=>process.exit(1))"
  else
    check_js="fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
  fi
  docker exec "$cid" node -e "$check_js" >/dev/null 2>&1
}

wait_healthy() {
  local expected="$1" expected_sha="${2:-}"
  for _ in $(seq 1 30); do
    if healthy_once "$expected" "$expected_sha"; then
      sleep 3
      if healthy_once "$expected" "$expected_sha"; then
        echo "container healthy and stable: $expected"
        return 0
      fi
    fi
    sleep 2
  done
  return 1
}

# Verify the origin route through host Traefik without depending on public DNS/TLS.
wait_traefik_healthy() {
  local expected_sha="${1:-}" body
  for _ in $(seq 1 18); do
    body="$(curl -ksS --max-time 5 --resolve templates.hawiyat.cloud:443:127.0.0.1 \
      "https://templates.hawiyat.cloud/version.json?t=$(date +%s)" 2>/dev/null || true)"
    if [ -n "$expected_sha" ]; then
      if printf '%s' "$body" | grep -q "\"sha\":\"${expected_sha}\""; then
        echo "traefik route healthy: $expected_sha"
        return 0
      fi
    elif printf '%s' "$body" | grep -q '"sha":'; then
      echo "traefik route healthy"
      return 0
    fi
    sleep 3
  done
  return 1
}

if compose up -d --remove-orphans && wait_healthy "$IMAGE_REF" "$EXPECTED_SHA" && wait_traefik_healthy "$EXPECTED_SHA"; then
  cp "$ROOT/.env" "$ROOT/.env.good"
  chown root:root "$ROOT/.env.good"
  chmod 600 "$ROOT/.env.good"
  cp "$ROOT/docker-compose.yml" "$ROOT/docker-compose.yml.good"
  chown root:root "$ROOT/docker-compose.yml.good"
  chmod 644 "$ROOT/docker-compose.yml.good"
  echo "deployed image: $IMAGE_REF"
  exit 0
fi

echo "new release failed health check; rolling back if previous release exists" >&2
compose logs --tail=100 app || true
if [ -f "$ROOT/.env.good" ] && [ -f "$ROOT/docker-compose.yml.good" ]; then
  cp "$ROOT/.env.good" "$ROOT/.env.restore"
  chown root:root "$ROOT/.env.restore"
  chmod 600 "$ROOT/.env.restore"
  mv "$ROOT/.env.restore" "$ROOT/.env"
  cp "$ROOT/docker-compose.yml.good" "$ROOT/docker-compose.yml.restore"
  chown root:root "$ROOT/docker-compose.yml.restore"
  chmod 644 "$ROOT/docker-compose.yml.restore"
  mv "$ROOT/docker-compose.yml.restore" "$ROOT/docker-compose.yml"
  PREV_IMAGE_REF="$(grep -m1 '^IMAGE_REF=' "$ROOT/.env" | cut -d= -f2- || true)"
  if [ -z "$PREV_IMAGE_REF" ]; then
    PREV_IMAGE_TAG="$(grep -m1 '^IMAGE_TAG=' "$ROOT/.env" | cut -d= -f2- || true)"
    if [[ "$PREV_IMAGE_TAG" =~ ^(sha-[0-9a-f]{40}|latest)$ ]]; then
      PREV_IMAGE_REF="ghcr.io/hawiyat-org/hawiyat-templates:${PREV_IMAGE_TAG}"
    fi
  fi
  if compose up -d --remove-orphans && { [ -z "$PREV_IMAGE_REF" ] || wait_healthy "$PREV_IMAGE_REF"; } && wait_traefik_healthy; then
    echo "rolled back to previous release${PREV_IMAGE_REF:+: $PREV_IMAGE_REF}" >&2
  else
    echo "rollback health check failed" >&2
  fi
else
  compose down --remove-orphans || true
  rm -f "$ROOT/.env" "$ROOT/docker-compose.yml"
  echo "no previous release; removed failed release files" >&2
fi
exit 1
