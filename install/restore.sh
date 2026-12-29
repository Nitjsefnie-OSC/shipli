#!/usr/bin/env bash
# Backups zurückholen, aufgerufen als `shipli restore …` (install/proxmox.sh). Anleitung: README, „Restore“.
# Projekte holt der Dienst wiederherstellen im Cluster zurück, hier kommt nur der Auftrag her. Die Datenbank von Shipli
# geht von hier aus, weil dabei Shipli selbst steht.
set -euo pipefail
cd "$(dirname "$0")/.."
. infra/env.sh
die() { echo "Error: $*" >&2; exit 1; }
[ -n "$SHIPLI_BACKUP_TARGET" ] || die "SHIPLI_BACKUP_TARGET is not set in $SHIPLI_ENV, there are no backups"
confirm() {
  [ -n "${SHIPLI_YES:-}" ] && return
  local a; read -rp "$1 [y/n]: " a; [[ $a = [jJyY]* ]] || die "cancelled"
}
in_shipli() { k -n shipli-system exec deploy/shipli -- node scripts/restore.ts "$@"; }

# Backups des Volumes mit den Dumps, das neueste zuerst: Zeit, Herkunft, Adresse, Grösse (Tab dazwischen). Nach einem
# Neuaufbau liegen dort die des alten Clusters und bald auch schon die des neuen mit seiner leeren Datenbank
dumps() {
  local current
  current=$(k -n shipli-system get pvc shipli-db-dumps -o 'jsonpath={.spec.volumeName}')
  k -n longhorn-system get backups.longhorn.io -o json | CURRENT=$current perl -MJSON::PP -0777 -ne '
    for my $b (@{decode_json($_)->{items}}) {
      my $s = $b->{status} // {}; next unless ($s->{state} // "") eq "Completed";
      my $k = eval { decode_json($s->{labels}{KubernetesStatus}) } or next;
      next unless ($k->{namespace} // "") eq "shipli-system" && ($k->{pvcName} // "") eq "shipli-db-dumps";
      print join("\t", substr($s->{snapshotCreatedAt}, 0, 16) . "Z", $s->{volumeName} eq $ENV{CURRENT} ? "this cluster" : "earlier cluster", $s->{url}, $s->{volumeSize}), "\n";
    }' | sort -r
}

vol="" stopped=""
cleanup() {
  local rc=$?
  trap - EXIT
  k -n shipli-system delete pod/shipli-db-restore --ignore-not-found >/dev/null || true
  if [ -n "$vol" ]; then
    k -n shipli-system delete pvc/shipli-db-restore --ignore-not-found >/dev/null || true
    k delete "pv/$vol" --ignore-not-found >/dev/null || true
    k -n longhorn-system delete "volumes.longhorn.io/$vol" --ignore-not-found >/dev/null || true
  fi
  if [ -n "$stopped" ]; then
    # so viele, wie deploy/shipli.yaml verlangt
    k -n shipli-system scale deploy/shipli --replicas=2 >/dev/null || rc=1
    k -n shipli-system scale deploy/zot-sync deploy/wiederherstellen --replicas=1 >/dev/null || rc=1
    k -n shipli-system patch cronjob shipli-db-dump -p '{"spec":{"suspend":false}}' >/dev/null || rc=1
    [ $rc = 0 ] || echo "Shipli is starting again. Check: kubectl -n shipli-system get deploy" >&2
  fi
  exit $rc
}

shipli_db() {
  local when=${1:-} list line origin url="" size="" state active
  export SHIPLI_RESTORE_WITHOUT_DUMP=${SHIPLI_RESTORE_WITHOUT_DUMP:-} SHIPLI_RESTORE_SOURCE='emptyDir: {}' SHIPLI_RESTORE_FILES='/dumps/before-restore-*.dump'
  if [ "$when" != undo ]; then
    list=$(dumps)
    [ -n "$list" ] || die "no backup of the database dump found yet (a new cluster needs a few minutes to read the backup target)"
    if [ -z "$when" ]; then
      cut -f1,2 <<<"$list"
      echo "Restore one with: shipli restore shipli-db <time>"
      return
    fi
    line=$(awk -F'\t' -v t="$when" '$1 == t' <<<"$list" | head -1)
    [ -n "$line" ] || die "no backup from $when, run without a time to see the list"
    IFS=$'\t' read -r _ origin url size <<<"$line"
    SHIPLI_RESTORE_SOURCE='persistentVolumeClaim: { claimName: shipli-db-restore }' SHIPLI_RESTORE_FILES='/backup/shipli-*.dump'
  fi
  # der Dienst merkt sich seine Schritte in dieser Datenbank
  active=$(k -n shipli-system exec "$(k -n shipli-system get pod -l cnpg.io/cluster=shipli-db,cnpg.io/instanceRole=primary -o name | head -1)" -c postgres -- \
    psql -d shipli -tAc "SELECT count(*) FROM restores WHERE status IN ('waiting', 'running')" 2>/dev/null || echo 0)
  [ "$active" = 0 ] || die "a project is being restored right now, wait until it has finished"
  confirm "Replace the Shipli database with $([ "$when" = undo ] && echo "its state before the last restore" || echo "the dump from $when ($origin)")? The interface is offline for a few minutes and running deploys are cancelled. Apps keep running."
  trap cleanup EXIT

  if [ -n "$url" ]; then
    vol=shipli-db-restore-$(date +%s)
    echo "Loading the backup …"
    k apply -f - >/dev/null <<EOF
apiVersion: longhorn.io/v1beta2
kind: Volume
metadata: { name: $vol, namespace: longhorn-system }
spec: { fromBackup: "$url", size: "$size", frontend: blockdev, dataEngine: v1, accessMode: rwo, staleReplicaTimeout: 30 }
EOF
    for i in $(seq 1 360); do
      state=$(k -n longhorn-system get "volumes.longhorn.io/$vol" -o 'jsonpath={.status.restoreInitiated} {.status.restoreRequired} {.status.state} {.status.robustness}')
      case $state in "true false detached "*) break ;; *" faulted") die "Longhorn cannot load this backup, choose another one" ;; esac
      [ "$i" = 360 ] && die "the backup was not loaded after 30 min ($state)"
      sleep "${SHIPLI_WAIT:-5}"
    done
    size=$(k -n longhorn-system get "volumes.longhorn.io/$vol" -o 'jsonpath={.spec.size}')
    k apply -f - >/dev/null <<EOF
apiVersion: v1
kind: PersistentVolume
metadata: { name: $vol }
spec:
  capacity: { storage: "$size" }
  accessModes: [ReadWriteOnce]
  persistentVolumeReclaimPolicy: Retain
  storageClassName: longhorn
  claimRef: { namespace: shipli-system, name: shipli-db-restore }
  csi: { driver: driver.longhorn.io, fsType: ext4, volumeHandle: $vol }
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata: { name: shipli-db-restore, namespace: shipli-system }
spec:
  accessModes: [ReadWriteOnce]
  storageClassName: longhorn
  volumeName: $vol
  resources: { requests: { storage: "$size" } }
EOF
  fi

  echo "Stopping Shipli …"
  stopped=1
  k -n shipli-system patch cronjob shipli-db-dump -p '{"spec":{"suspend":true}}' >/dev/null
  k -n shipli-system scale deploy/shipli deploy/zot-sync deploy/wiederherstellen --replicas=0 >/dev/null
  k -n shipli-system wait pod -l 'app in (shipli, zot-sync, wiederherstellen)' --for=delete --timeout=180s >/dev/null
  k -n shipli-system delete pod/shipli-db-restore --ignore-not-found >/dev/null
  infra/render.sh install/db-restore.yaml | k apply -f - >/dev/null
  for i in $(seq 1 180); do
    state=$(k -n shipli-system get pod/shipli-db-restore -o 'jsonpath={.status.phase}')
    case $state in Succeeded | Failed) break ;; esac
    [ "$i" = 180 ] && die "the restore did not finish after 15 min ($state)"
    sleep "${SHIPLI_WAIT:-5}"
  done
  k -n shipli-system logs shipli-db-restore
  [ "$state" = Succeeded ] || die "the database is unchanged"

  echo "Starting Shipli …"
  # cleanup startet es wieder; danach noch prüfen, ob der Schlüssel zu dieser Datenbank passt
  (cleanup) || die "Shipli does not start again"
  vol="" stopped=""
  trap - EXIT
  k -n shipli-system rollout status deploy/shipli --timeout=300s >/dev/null
  k -n shipli-system exec deploy/shipli -- node scripts/seal.ts >/dev/null \
    || die "the database is restored, but data-key does not match it: variables and GitHub keys cannot be read. Put the data-key of that time into the secret shipli-daten"
  echo "The Shipli database is restored$([ "$when" = undo ] || echo " from $when"). Undo: shipli restore shipli-db undo"
}

case ${1:-} in
  list)
    in_shipli list
    n=$(dumps | grep -c . || true)
    echo "shipli-db: $n backups"
    ;;
  shipli-db) shipli_db "${2:-}" ;;
  all)
    confirm "Restore every project that is missing in this cluster from its latest backup?"
    in_shipli all
    ;;
  */*)
    [ -z "${3:-}" ] || confirm "Replace the ${2:-} of $1 with the backup from $3? The app is offline for a few minutes."
    in_shipli "$@"
    ;;
  *) die "usage: shipli restore list
       shipli restore <user>/<project> folder|database [<time>|latest]   (without a time: list)
       shipli restore shipli-db [<time>|undo]
       shipli restore all                                                (new cluster, after shipli-db)" ;;
esac
