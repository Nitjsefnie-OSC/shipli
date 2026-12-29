#!/usr/bin/env bash
# Deployt eine echte App in einen Wegwerf-Cluster (k3d): Code holen, Railpack, BuildKit, Registry, Pod, Traefik, HTTP 200.
# Das Test-Repo braucht im Build apt-get: das war vom 05. bis 11.12.2026 kaputt, und die eigenen Apps brauchen es nicht.
# Aufruf: scripts/deploy-test.sh   (Docker, k3d, kubectl und npm ci; räumt danach auf)
# shortcut: ohne CNPG, Longhorn und Policies aus deploy/shipli.yaml; die prüft der Installer-Test auf echten VMs
set -euo pipefail
cd "$(dirname "$0")/.."
name=shipli-test repo=https://github.com/heroku/node-js-getting-started host=app--test.127.0.0.1.sslip.io
tmp=$(mktemp -d)
export KUBECONFIG=$tmp/kubeconfig
cleanup() {
  k3d cluster delete $name; k3d registry delete k3d-$name-registry; docker rm -fv $name-db; rm -rf "$tmp"
}
trap 'cleanup >/dev/null 2>&1' EXIT

# dieselben Versionen wie im Betrieb
k3s=$(sed -n 's/^K3S_VERSION=//p' infra/k3s-node.sh)
zot=$(sed -n 's/^ *image: \(ghcr.io\/project-zot\/.*\)/\1/p' infra/manifests/zot.yaml | head -1)
k3d registry create $name-registry --image "$zot" --no-help
k3d cluster create $name --image "rancher/k3s:${k3s/+/-}" --registry-use k3d-$name-registry:5000 \
  -p 127.0.0.1:0:80@loadbalancer --kubeconfig-update-default=false --timeout 180s
k3d kubeconfig get $name > "$KUBECONFIG"
port=$(docker port k3d-$name-serverlb 80/tcp | head -1 | cut -d: -f2)

docker run -d --name $name-db -p 127.0.0.1:0:5432 -e POSTGRES_USER=shipli -e POSTGRES_PASSWORD=shipli -e POSTGRES_DB=shipli \
  --tmpfs /var/lib/postgresql postgres:18-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5 -c fsync=off >/dev/null
sql() { docker exec $name-db psql -h 127.0.0.1 -U shipli -v ON_ERROR_STOP=1 -qc "$1"; }
for _ in $(seq 30); do sql 'SELECT 1' >/dev/null 2>&1 && break; sleep 1; done
db=$(docker port $name-db 5432/tcp | head -1)
export DATABASE_URL="postgres://shipli:shipli@$db/shipli"
npm run -s db:init
sql "INSERT INTO users (email, name, password_hash) VALUES ('test@example.com', 'test', 'x')"

# aus deploy/shipli.yaml nur, was ein Build braucht
awk 'BEGIN { RS = "\n---\n" } /kind: Namespace/ && /name: shipli-builds/ || /kind: ConfigMap/ && /name: buildkit-ids/ { print $0 "\n---" }' deploy/shipli.yaml | kubectl apply -f -
kubectl -n shipli-builds create secret docker-registry zot-push-test --docker-server=k3d-$name-registry:5000 --docker-username=x --docker-password=x
# k3s installiert Traefik erst nach dem Start
for i in $(seq 90); do kubectl get crd ingressroutes.traefik.io >/dev/null 2>&1 && break; [ "$i" = 90 ] && { echo "Traefik kommt nicht" >&2; exit 1; }; sleep 2; done
kubectl -n kube-system wait deploy/traefik --for=create --timeout=60s
kubectl -n kube-system rollout status deploy/traefik --timeout=120s

sha=$(git ls-remote "$repo" HEAD | cut -f1)
if ! SHIPLI_REGISTRY_PUSH=k3d-$name-registry:5000 npm run -s deploy -- test app "$repo" "$sha" 2>&1 | tee "$tmp/log"; then
  kubectl get pods -A
  kubectl -n shipli-builds describe pods | tail -40
  exit 1
fi
grep -q 'install apt packages' "$tmp/log" || { echo "FEHLER: der Build brauchte kein apt-get mehr, das Test-Repo prüft es nicht länger" >&2; exit 1; }

for _ in $(seq 30); do
  code=$(curl -s -o /dev/null -m 5 -w '%{http_code}' -H "Host: $host" "http://127.0.0.1:$port/" || true)
  [ "$code" = 200 ] && { echo "ok    App antwortet mit 200"; exit 0; }
  sleep 2
done
echo "FEHLER: App antwortet mit $code statt 200" >&2
kubectl get pods,ingressroute -A >&2
exit 1
