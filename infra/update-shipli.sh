#!/usr/bin/env bash
# Bringt eine neue Version auf den laufenden Cluster: sichern, Komponenten und Shipli ausrollen, bei einem Fehler zurück.
# Aufruf: infra/update-shipli.sh <image>   (von `shipli update`)
# Exit 3: die neue Version läuft und antwortet, nur die Nacharbeit am Schluss von rollout.sh ist gescheitert
set -euo pipefail
cd "$(dirname "$0")/.."
. infra/env.sh
. infra/cluster.sh
image=$1
# der Link zeigt bis zum Schluss von `shipli update` auf die alte Version
old_src=$(cd "$HOME/shipli/current" 2>/dev/null && pwd -P || true)
old=$(k -n shipli-system get deploy shipli --ignore-not-found -o 'jsonpath={.spec.template.spec.containers[0].image}')
legacy=$(k -n shipli-system get statefulset postgres --ignore-not-found -o name)

dump=""
if [ -z "$old" ]; then echo "Shipli is not running yet, nothing to back up"
elif [ -n "${SHIPLI_SKIP_BACKUP:-}" ]; then echo "Backup skipped (SHIPLI_SKIP_BACKUP)"
else
  echo "Saving the Shipli database and etcd …"
  dump_db || { echo "The database could not be dumped, nothing was changed (SHIPLI_SKIP_BACKUP=1 updates without a backup)" >&2; exit 1; }
  echo "Database dump: $dump"
  etcd_snapshot "$first" || { echo "The etcd snapshot failed, nothing was changed (SHIPLI_SKIP_BACKUP=1 updates without a backup)" >&2; exit 1; }
  echo "etcd snapshot: pre-update-* in /var/lib/rancher/k3s/server/db/snapshots on $first"
fi

for ip in "${nodes[@]}"; do infra/node-firewall.sh "$ip"; done
infra/manifests-sync.sh --apply >/dev/null

# rollout.sh hält hier fest, wie weit es kam: leer = nichts ausgerollt, applied = ausgerollt, running = antwortet
SHIPLI_ROLLOUT_STATE=$(mktemp)
export SHIPLI_ROLLOUT_STATE
trap 'rm -f "$SHIPLI_ROLLOUT_STATE"' EXIT
trap '[ ! -s "$SHIPLI_ROLLOUT_STATE" ] || echo "Interrupted in the middle of the rollout. Run shipli update again to finish it" >&2; exit 130' INT TERM HUP
infra/rollout.sh "$image" && exit 0
case $(cat "$SHIPLI_ROLLOUT_STATE") in
  running) echo "$image is running and answers, but the last step failed (see above). Run shipli update again to repeat it" >&2; exit 3 ;;
  "") echo "Shipli was not changed${old:+, $old keeps running}" >&2; exit 1 ;;
esac
[ -n "$old" ] || exit 1
if [ -n "$legacy" ]; then
  echo "No automatic way back: this update moves the database to CloudNativePG. Fix the problem above and run shipli update again" >&2; exit 1
fi

# nach dem Zurückrollen sind die neuen Pods weg, darum vorher zeigen, woran es lag
{
  echo "--- Pods and last log lines of the new version"
  k -n shipli-system get pod -l 'app in (shipli, zot-sync)' || true
  pod=$(k -n shipli-system get pod -l app=shipli --sort-by=.metadata.creationTimestamp -o name | tail -1 || true)
  [ -z "$pod" ] || k -n shipli-system logs "$pod" --tail=20 || true
  echo "---"
  echo "The update failed, going back to $old …"
} >&2

# Das ganze Manifest der alten Version, nicht nur das Image: Umgebung, Rechte und Policies gehören dazu. Fehlt ihr Ordner,
# bleibt nur das Image. Das alte Image läuft mit dem neuen Schema, die Datenbank bleibt also, wie sie ist
deployments() { awk '/^---/ {f=0} /^kind: Deployment$/ {f=1} f && /^  name: / {print $2; f=0}' "$1" | sort; }
back() {
  local manifest d
  if [ -f "$old_src/deploy/shipli.yaml" ]; then
    manifest=$(cd "$old_src" && . infra/env.sh && SHIPLI_IMAGE=$old infra/render.sh deploy/shipli.yaml) || return 1
    k apply -f - <<<"$manifest" >/dev/null || return 1
    # Dienste, die erst die neue Version kennt, blieben sonst mit dem gescheiterten Image stehen
    for d in $(comm -23 <(deployments deploy/shipli.yaml) <(deployments "$old_src/deploy/shipli.yaml")); do
      k -n shipli-system delete deploy "$d" --ignore-not-found >/dev/null || return 1
    done
  else
    k -n shipli-system set image deploy/shipli "shipli=$old" >/dev/null || return 1
    k -n shipli-system set image deploy/zot-sync "zot-sync=$old" >/dev/null || return 1
    k -n shipli-system set image cronjob/backup-waechter "backup-waechter=$old" >/dev/null || return 1
    [ -z "$(k -n shipli-system get deploy wiederherstellen --ignore-not-found -o name)" ] ||
      k -n shipli-system set image deploy/wiederherstellen "wiederherstellen=$old" >/dev/null || return 1
  fi
  k -n shipli-system rollout status deploy/shipli --timeout=300s >/dev/null || return 1
  k -n shipli-system rollout status deploy/zot-sync --timeout=120s >/dev/null || return 1
  for _ in $(seq 1 12); do answers && return 0; sleep 5; done
  echo "Interface: $ui (expected 200), zot without login: $zot (expected 401)" >&2
  return 1
}
if back; then
  echo "Shipli is back on the previous version and answers. The update did NOT happen, the configuration still names ${SHIPLI_VERSION:-the old version}.
Cluster components (infra/manifests: Longhorn, cert-manager, CloudNativePG, zot) stay on the new release, they cannot go back." >&2
else
  echo "Going back to $old did not work either. Look at: kubectl -n shipli-system get pods, kubectl -n zot get pods" >&2
fi
[ -z "$dump" ] || echo "Database dump from before the update: $dump" >&2
exit 1
