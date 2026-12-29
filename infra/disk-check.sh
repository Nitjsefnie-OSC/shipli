#!/usr/bin/env bash
# Misst, wie lange die Platte einer VM für einen Schreibvorgang samt fdatasync braucht. etcd wartet auf jeden; ist die
# Platte zu langsam, wählt es ständig neu und k3s startet neu. Richtwert von etcd: 99 % unter 10 ms.
# Nur mit python3, das cloud-init auf jeder Ubuntu-VM mitbringt. Dauert etwa 5 s.
# Aufruf: infra/disk-check.sh <ip>   Exit 0: schnell genug, 1: zu langsam, 2: nicht messbar
set -euo pipefail
ip=$1
# eigene Funktion, weil bash 3.2 ein Heredoc innerhalb von $(…) falsch liest
measure() {
  ssh -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new "ubuntu@$ip" sudo python3 - <<'PY'
import os, time
# dieselbe Platte wie später etcd. Gleich wieder gelöscht: so bleibt auch nach einem Abbruch nichts liegen
path = "/var/lib/shipli-disk-check.%d" % os.getpid()
fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
os.unlink(path)
# wie das WAL von etcd: 64 MB vorab belegt, dann kleine Blöcke der Reihe nach
os.posix_fallocate(fd, 0, 64 << 20)
os.fsync(fd)
block, times, end = os.urandom(2300), [], time.monotonic() + 5
while time.monotonic() < end and len(times) < 20000:
    start = time.monotonic()
    os.write(fd, block)
    os.fdatasync(fd)
    times.append(time.monotonic() - start)
times.sort()
print(int(times[int(len(times) * 0.99)] * 1e6), len(times))
PY
}
out=$(measure) || out=""
[[ $out =~ ^([0-9]+)\ ([0-9]+)$ ]] || { echo "Disk of $ip: could not be measured" >&2; exit 2; }
us=${BASH_REMATCH[1]} n=${BASH_REMATCH[2]}
ms=$((us / 1000)).$((us % 1000 / 100))
if [ "$us" -lt 10000 ]; then echo "Disk of $ip: 99 % of $n synced writes took less than $ms ms, fast enough for etcd (limit 10 ms)"; exit 0; fi
echo "WARNING: the disk of $ip is too slow for etcd: 99 % of $n synced writes took up to $ms ms, it should be under 10 ms.
  Expect k3s to restart now and then and builds to stall. Better: an SSD with power-loss protection, or less load on this one." >&2
exit 1
