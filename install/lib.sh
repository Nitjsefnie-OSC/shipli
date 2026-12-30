# shellcheck shell=bash
# Fragen und Prüfungen des Installers, von install/proxmox.sh eingebunden. Eine Prüfung (Name endet auf _ok) nennt den
# Grund auf stdout und gibt 1 zurück, wenn der Wert nicht geht; ask fragt dann nochmals.

die() { echo "Error: $*" >&2; exit 1; }

# --- Dialoge: whiptail, sonst einfache Eingabe ----------------------------------------------------------------------

tui() { [ -t 0 ] && command -v whiptail >/dev/null; }
# Höhe für einen Text in einem 76 Zeichen breiten Fenster, $2: Zeilen für Eingabe oder Auswahl
height() {
  local n max; max=$(($(tput lines 2>/dev/null || echo 24) - 1))
  n=$(($(fold -s -w 70 <<<"$1" | wc -l) + ${2:-0} + 7)); echo $((n < 10 ? 10 : n > max ? max : n))
}
notice() {
  if [ -z "${SHIPLI_YES:-}" ] && tui; then whiptail --title Shipli --msgbox "$1" "$(height "$1")" 76
  else echo "$1" >&2; fi
}
yesno() {
  [ -n "${SHIPLI_YES:-}" ] && return "${2:-0}"
  if tui; then
    local no=(); [ "${2:-0}" = 1 ] && no=(--defaultno)
    whiptail --title Shipli ${no[@]+"${no[@]}"} --yesno "$1" "$(height "$1")" 76
  else local a; read -rp "$1 [y/n]: " a; [[ $a = [jJyY]* ]]; fi
}
# menu "Frage" <Wert> <Text> [<Wert> <Text> …]: gibt den gewählten Wert aus
menu() {
  local q=$1 a; shift
  if tui; then whiptail --title Shipli --notags --menu "$q" "$(height "$q" $(($# / 2)))" 76 $(($# / 2)) "$@" 3>&1 1>&2 2>&3
  else
    { echo "$q"; printf '  %s: %s\n' "$@"; } >&2
    while read -rp "Choice: " a; do
      for ((i = 1; i <= $#; i += 2)); do [ "$a" = "${!i}" ] && { echo "$a"; return; }; done
    done
    return 1
  fi
}

# ask VAR "Frage" [Vorgabe] [optional] [Prüfung]: bleibt, wenn VAR schon gesetzt ist (Umgebung oder bestehende
# Konfiguration). Nach „Werte ändern“ (forget) ist die letzte Antwort die Vorgabe. Mit auto=1 gilt die Vorgabe ohne
# Frage, solange es eine gibt und sie die Prüfung besteht
ask() {
  local var=$1 q=$2 opt=${4:-} check=${5:-} old=old_$1 v=${!1:-} def why
  def=${!old:-${3:-}}
  printf -v "$var" %s ""   # solange er geprüft wird, gilt der eigene Wert aus der Umgebung nicht als vergeben (taken)
  if [ -n "${auto:-}" ] && [ -z "$v" ]; then
    if [ -z "$def" ] && [ "$opt" = optional ]; then return; fi
    if [ -n "$def" ] && { [ -z "$check" ] || "$check" "$def" >/dev/null; }; then v=$def; fi
  fi
  while :; do
    if [ -z "$v" ]; then
      if [ -n "${SHIPLI_YES:-}" ]; then v=$def
      elif tui; then v=$(whiptail --title Shipli --inputbox "$q" "$(height "$q" 1)" 76 "$def" 3>&1 1>&2 2>&3) || die "cancelled"
      else read -rp "$q [$def]: " v || die "cancelled"; v=${v:-$def}; fi
    fi
    v=${v#"${v%%[![:space:]]*}"} v=${v%"${v##*[![:space:]]}"}   # Leerzeichen vom Einfügen
    if [ -z "$v" ]; then
      [ "$opt" != optional ] || break
      why="Please enter a value."
      [ -z "${SHIPLI_YES:-}" ] || die "$var is missing"
    elif [ -z "$check" ] || why=$("$check" "$v"); then break
    fi
    [ -z "${SHIPLI_YES:-}" ] || die "$var: $why"
    notice "$why"
    def=${v:-$def} v=""
  done
  printf -v "$var" %s "$v"
}

# --- Adressen --------------------------------------------------------------------------------------------------------

is_ip() {
  local o='(0|[1-9][0-9]{0,2})'
  [[ $1 =~ ^$o\.$o\.$o\.$o$ ]] && ((BASH_REMATCH[1] < 256 && BASH_REMATCH[2] < 256 && BASH_REMATCH[3] < 256 && BASH_REMATCH[4] < 256))
}
is_private() { [[ $1 =~ ^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.) ]]; }
ip_int() { local a b c d; IFS=. read -r a b c d <<<"$1"; echo $(((a << 24) + (b << 16) + (c << 8) + d)); }
int_ip() { echo "$(($1 >> 24 & 255)).$(($1 >> 16 & 255)).$(($1 >> 8 & 255)).$(($1 & 255))"; }
# same_net <ip> <ip> <prefix>
same_net() { [ $(($(ip_int "$1") >> (32 - $3))) = $(($(ip_int "$2") >> (32 - $3))) ]; }
# nächste IP: next_ip 10.0.0.11 2 -> 10.0.0.13
next_ip() { int_ip $(($(ip_int "$1") + $2)); }
taken() { [[ " ${nodes[*]-} ${SHIPLI_API_VIP:-} ${SHIPLI_INGRESS_IP:-} ${SHIPLI_GATEWAY:-} " == *" $1 "* ]]; }
# nächste IP nach der ersten Node, die noch nicht vergeben ist
free_ip() { local n=1; while taken "$(next_ip "${nodes[0]}" $n)"; do n=$((n + 1)); done; next_ip "${nodes[0]}" $n; }
# Antwortet dort schon ein Gerät? Manche schlucken ping, im selben Netz verrät sie dann ihre MAC-Adresse (ARP)
answers() {
  ip neigh flush to "$1" >/dev/null 2>&1 || true   # sonst zählte ein Gerät, das schon weg ist
  ping -c 1 -W 1 "$1" >/dev/null 2>&1 || ip neigh show to "$1" 2>/dev/null | grep -q lladdr
}
# free_run <gateway> <prefix> <anzahl>: erste von so vielen freien Adressen hintereinander, möglichst weit oben im Netz,
# weil Router meist weiter unten verteilen (DHCP). Schaut höchstens 40 Adressen im /24 des Gateways an
free_run() {
  local p=$(($2 < 24 ? 24 : $2)) n=$3 size top low i run=0 free
  size=$((1 << (32 - p)))
  top=$((($(ip_int "$1") / size + 1) * size - 2)) low=$((size - 2 < 40 ? top - size + 3 : top - 39))
  free=" $(for ((i = low; i <= top; i++)); do (ip=$(int_ip $i); taken "$ip" || [ "$ip" = "$1" ] || answers "$ip" || echo "$i") & done; wait) "
  free=${free//$'\n'/ }
  for ((i = top; i >= low; i--)); do
    if [[ $free == *" $i "* ]]; then run=$((run + 1)); else run=0; fi
    [ $run != "$n" ] || { int_ip $i; return; }
  done
}
ip_ok() { is_ip "$1" || { echo "$1 is not an IPv4 address, e.g. 192.168.1.50"; return 1; }; }
prefix_ok() { [[ $1 =~ ^[0-9]+$ ]] && (($1 >= 8 && $1 <= 29)) || { echo "$1 is not a prefix length between 8 and 29. 255.255.255.0 is 24"; return 1; }; }
# Eine Adresse für eine VM, die API oder den Eingang. Die Policies sperren Apps und Builds nur von privaten Netzen aus:
# Nodes mit öffentlicher IP könnten sie erreichen
address_ok() {
  local ip=$1 p=${SHIPLI_PREFIX:-24} first
  ip_ok "$ip" || return 1
  is_private "$ip" || { echo "$ip is not a private address. Apps are only kept away from private networks (10/8, 172.16/12, 192.168/16)"; return 1; }
  if is_ip "${SHIPLI_GATEWAY:-}"; then
    same_net "$ip" "$SHIPLI_GATEWAY" "$p" || { echo "$ip is not in the network of the gateway $SHIPLI_GATEWAY/$p"; return 1; }
    first=$(($(ip_int "$ip") & ((1 << (32 - p)) - 1)))
    [ $first != 0 ] && [ $first != $(((1 << (32 - p)) - 1)) ] || { echo "$ip is the network or broadcast address of the network"; return 1; }
    [ "$ip" != "$SHIPLI_GATEWAY" ] || { echo "$ip is the gateway"; return 1; }
  fi
  ! answers "$ip" || { echo "$ip already answers, choose an unused address"; return 1; }
}
new_address_ok() { ! taken "$1" || { echo "$1 is used twice"; return 1; }; address_ok "$1"; }
# alle zusammen, auch die aus der Umgebung
check_ips() {
  local ip why
  for ip in "$@"; do
    why=$(address_ok "$ip") || die "$why"
    [ "$(printf '%s\n' "${nodes[@]}" "$SHIPLI_API_VIP" "$SHIPLI_INGRESS_IP" | grep -cxF "$ip")" = 1 ] || die "$ip is used twice"
  done
}

# --- übrige Eingaben (landen unverändert in den Manifesten) ---------------------------------------------------------

name_ok() { [[ $1 =~ ^[a-z]([a-z0-9-]{0,40}[a-z0-9])?$ ]] || { echo "Only lower case letters, digits and hyphens, starting with a letter"; return 1; }; }
host_ok() {
  [[ $1 =~ ^([A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z][A-Za-z0-9-]*[A-Za-z0-9]$ ]] || { echo "\"$1\" is not a host name like shipli.example.com (without https:// and without a path)"; return 1; }
}
email_ok() { [[ $1 =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$ ]] || { echo "\"$1\" is not an email address"; return 1; }; }
vlan_ok() { [[ $1 =~ ^[0-9]+$ ]] && (($1 >= 1 && $1 <= 4094)) || { echo "A VLAN tag is a number from 1 to 4094, or empty for none"; return 1; }; }
word_ok() { [[ $1 =~ ^[A-Za-z0-9._-]+$ ]] || { echo "\"$1\" contains characters that are not allowed"; return 1; }; }
key_ok() { ssh-keygen -lf /dev/stdin <<<"$1" >/dev/null 2>&1 || { echo "This is not a public SSH key (one line starting with ssh-ed25519 or ssh-rsa)"; return 1; }; }
proxies_ok() { local i; for i in $1; do is_ip "${i%/*}" && [[ $i =~ ^[0-9.]+(/([0-9]|[12][0-9]|3[0-2]))?$ ]] || { echo "\"$i\" is not an IPv4 address or network"; return 1; }; done; }

# --- Ergebnis der Prüfungen ------------------------------------------------------------------------------------------

# Zeilen „ERROR …“, „WARN …“ und „NOTE …“ (install/check-host.sh, check-vm.sh): was ist falsch und was hilft
problems() { grep -c "^$1 " <<<"$2" || true; }
show_problems() { sed -n -e 's/^ERROR /  ✖ /p' -e 's/^WARN /  ! /p' -e 's/^NOTE /  · /p' <<<"$1" | awk '!seen[$0]++'; }

# Stimmt der DNS-Eintrag der Oberfläche schon? $1 Name, $2 öffentliche IP
check_dns() {
  local a aaaa
  a=$(getent ahostsv4 "$1" 2>/dev/null | awk '{print $1; exit}') || true
  aaaa=$(getent ahostsv6 "$1" 2>/dev/null | awk '$1 !~ /^::ffff:/ {print $1; exit}') || true
  if [ -z "$a" ]; then echo "NOTE DNS: $1 has no entry yet. Create an A record $1 -> $2"
  elif [ "$a" != "$2" ]; then echo "NOTE DNS: $1 points to $a, not to $2. That is only right behind the Cloudflare proxy or with your own DNS at home"; fi
  [ -z "$aaaa" ] || echo "NOTE DNS: $1 has an AAAA record ($aaaa). Delete it, Shipli is not reachable over IPv6 and the certificate would fail"
}
