# shellcheck shell=bash
# Läuft in einer neuen VM (per stdin an bash), bevor k3s hineinkommt. Argumente: die IPs der anderen VMs.
# Ausgabe wie install/check-host.sh.
set -uo pipefail
if ! getent hosts get.k3s.io >/dev/null; then
  echo "ERROR DNS does not work in the VM (server: $(resolvectl dns 2>/dev/null | awk '/^Link/ && NF > 3 {print $NF; exit}')). Enter another DNS server, e.g. 1.1.1.1"
else
  # irgendeine Antwort reicht, auch 401 oder 404
  for url in https://get.k3s.io https://github.com https://ghcr.io/v2/ https://charts.longhorn.io https://charts.jetstack.io https://cloudnative-pg.github.io; do
    curl -s -o /dev/null -m 15 --retry 2 "$url" || echo "ERROR the VM cannot reach $url. Check gateway, VLAN and firewall"
  done
fi
for ip in "$@"; do
  # mdev-Zeile: rtt min/avg/max/mdev = 0.2/0.3/0.4/0.1 ms
  if ! out=$(ping -c 5 -i 0.2 -W 2 "$ip" 2>/dev/null); then echo "ERROR the VM cannot reach the VM $ip. All VMs have to be in the same network (bridge, VLAN, Proxmox firewall)"
  else
    ms=$(sed -n 's|^rtt [^=]*= [0-9.]*/\([0-9]*\).*|\1|p' <<<"$out")
    [ "${ms:-0}" -lt 10 ] || echo "WARN $ms ms to the VM $ip. The cluster needs a fast network between the VMs (below 10 ms)"
  fi
done
# etcd wartet auf jeden einzelnen Schreibvorgang: 300 kleine, jeder bis auf die Platte
file=$(mktemp ~/.shipli-check.XXXXXX) start=$(date +%s%N)
dd if=/dev/zero of="$file" bs=2k count=300 oflag=dsync 2>/dev/null
ms=$((($(date +%s%N) - start) / 1000000 / 300))
rm -f "$file"
[ "$ms" -lt 10 ] || echo "WARN slow disk: $ms ms per write, etcd wants less than 10. Expect restarts during the install; SHIPLI_CONCURRENT_BUILDS=1 helps later"
exit 0
