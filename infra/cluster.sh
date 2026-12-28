# shellcheck shell=bash
# Gemeinsames von rollout.sh, update-shipli.sh und update-nodes.sh, nach env.sh einbinden.

# Befehl auf einer Node. Ohne ServerAlive bliebe das Skript hängen, wenn die Node mitten im Befehl neu startet
vssh() {
  local ip=$1; shift
  ssh -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=8 -o StrictHostKeyChecking=accept-new "ubuntu@$ip" "$@"
}

# Befehl beim Primary der Shipli-Datenbank, mit -i samt stdin; postgres-0 ist das alte Postgres vor dem Umzug auf CloudNativePG
db_exec() {
  local pod in=""
  [ "$1" = -i ] && { in=-i; shift; }
  pod=$(k -n shipli-system get pod -l cnpg.io/cluster=shipli-db,cnpg.io/instanceRole=primary -o name 2>/dev/null </dev/null | head -1)
  if [ -n "$pod" ]; then k -n shipli-system exec $in "$pod" -c postgres -- "$@"
  else k -n shipli-system exec $in postgres-0 -- env PGUSER=shipli "$@"; fi
}
sqlq() { db_exec psql -d shipli -tAc "$1"; }
# laufende Deploys
running() { sqlq "SELECT count(*) FROM deployments WHERE status = 'building' AND alive_at > now() - interval '2 minutes'"; }

# Antworten Oberfläche und zot? Setzt ui und zot auf den HTTP-Status.
# -k: das Zertifikat gibt es erst, wenn DNS und Portweiterleitung stehen
answers() {
  ui=$(curl -sk -o /dev/null -w '%{http_code}' -m 10 --resolve "$SHIPLI_HOST:443:$SHIPLI_INGRESS_IP" "https://$SHIPLI_HOST/login" || true)
  zot=$(curl -s -o /dev/null -w '%{http_code}' -m 5 "http://$first:30500/v2/" || true)
  [ "$ui" = 200 ] && [ "$zot" = 401 ]
}

# Dump der Shipli-Datenbank in den Konfig-Ordner, also ausserhalb des Clusters; die fünf neuesten bleiben. Setzt dump
dump_db() {
  dump=$state/dumps/shipli-$(printf %s "${SHIPLI_VERSION:-unknown}" | tr -c 'A-Za-z0-9._-' -)-$(date -u +%Y%m%dT%H%M%SZ).dump
  # einmal ganz zurücklesen: bricht die Verbindung mitten im Dump ab, meldet kubectl exec das nicht immer
  if (umask 077; mkdir -p "$state/dumps" && db_exec pg_dump -Fc shipli > "$dump.part") && [ -s "$dump.part" ] \
    && db_exec -i pg_restore -f /dev/null < "$dump.part"; then mv "$dump.part" "$dump"
  else rm -f "$dump.part"; return 1; fi
  # shellcheck disable=SC2012
  ls -1t "$state"/dumps/shipli-*.dump | tail -n +6 | while IFS= read -r f; do rm -f "$f"; done
}

# etcd-Snapshot auf der Node $1; k3s räumt von Hand ausgelöste nicht selbst auf, darum hier (die fünf neuesten bleiben)
etcd_snapshot() {
  local out
  out=$(vssh "$1" 'sudo k3s etcd-snapshot save --name pre-update && { sudo k3s etcd-snapshot prune --name pre-update --etcd-snapshot-retention 5 || true; }' 2>&1) \
    || { echo "$out" >&2; return 1; }
}
