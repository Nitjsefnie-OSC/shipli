# shellcheck shell=bash
# Läuft auf einem Proxmox-Host (per stdin an bash), bevor dort etwas angelegt wird, und ändert nichts.
# Argumente: <storage> <bridge> <kerne> <ram-mb> <disk, z. B. 60G> <anzahl-vms>
# Ausgabe: Zeilen „ERROR …“ (so geht es nicht) und „WARN …“ (geht vielleicht), leer heisst alles in Ordnung.
set -uo pipefail
storage=$1 bridge=$2 cores=$3 memory=$4 disk=$5 count=$6
gb() { echo "$(($1 / 1024 / 1024)) GB"; }   # aus KiB

major=$(pveversion 2>/dev/null | sed -n 's|^pve-manager/\([0-9]*\).*|\1|p')
[ "${major:-0}" -ge 8 ] || echo "ERROR Proxmox VE ${major:-?} is too old, Shipli needs version 8 or newer"
[ -e /dev/kvm ] || echo "ERROR no hardware virtualization (/dev/kvm is missing). Turn on Intel VT-x or AMD-V in the BIOS"

# Name Type Status Total Used Available %
images=$(pvesm status --content images 2>/dev/null | awk 'NR > 1 && $3 == "active"')
line=$(awk -v s="$storage" '$1 == s' <<<"$images")
if [ -z "$line" ]; then
  echo "ERROR storage \"$storage\" is missing, off or not enabled for disk images. Available here: $(awk '{print $1}' <<<"$images" | paste -sd' ' -)"
elif [[ $disk =~ ^([0-9]+)G$ ]]; then
  need=$((BASH_REMATCH[1] * 1024 * 1024 * count)) free=$(awk '{print $6}' <<<"$line")
  if [ "$free" -lt $((20 * 1024 * 1024 * count)) ]; then echo "ERROR storage \"$storage\" has only $(gb "$free") left, $count VM(s) with $disk need $(gb $need)"
  elif [ "$free" -lt $need ]; then echo "WARN storage \"$storage\" has $(gb "$free") left, $count VM(s) with $disk can grow to $(gb $need)"; fi
fi
# hierhin lädt infra/proxmox-vm.sh das Ubuntu-Image
free=$(df -Pk "$([ -d /var/lib/vz ] && echo /var/lib/vz || echo /var/lib)" | awk 'NR == 2 {print $4}')
[ "$free" -ge $((2 * 1024 * 1024)) ] || echo "ERROR /var/lib/vz has only $((free / 1024)) MB left, the Ubuntu image needs 2 GB"

if [ ! -d "/sys/class/net/$bridge/bridge" ] && ! ovs-vsctl br-exists "$bridge" 2>/dev/null; then
  echo "ERROR network bridge \"$bridge\" does not exist. Available here: $(for b in /sys/class/net/*/bridge; do [ -d "$b" ] && basename "$(dirname "$b")"; done | grep -vE '^(fwbr|docker|br-)' | paste -sd' ' -)"
fi

have=$(nproc)
[ "$have" -ge "$cores" ] || echo "ERROR the host has $have CPU threads, a VM with $cores cores does not start. Set SHIPLI_VM_CORES=$have"
total=$(($(awk '/^MemTotal:/ {print $2}' /proc/meminfo) / 1024)) avail=$(($(awk '/^MemAvailable:/ {print $2}' /proc/meminfo) / 1024))
if [ "$total" -lt $((memory * count)) ]; then echo "ERROR the host has $total MB RAM, $count VM(s) need $((memory * count)) MB"
elif [ "$avail" -lt $((memory * count)) ]; then echo "WARN only $avail MB RAM free, $count VM(s) need $((memory * count)) MB. Stop other VMs if the host gets slow"; fi

curl -sS -o /dev/null -m 15 https://cloud-images.ubuntu.com/ 2>/dev/null \
  || echo "ERROR cannot reach https://cloud-images.ubuntu.com. Check DNS and internet access of the host"
exit 0
