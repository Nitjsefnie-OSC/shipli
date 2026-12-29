import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

// Die Skripte laufen mit einer erfundenen Konfiguration, und im PATH stehen Attrappen vor den echten Programmen:
// nichts davon erreicht einen Server. Jede Attrappe schreibt ihre Argumente nach calls.
function run(t: { after(fn: () => void): void }, script: string, config: Record<string, string>, stubs: Record<string, string>, args: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'shipli-infra-'));
  t.after(() => rmSync(dir, { recursive: true }));
  mkdirSync(join(dir, 'bin'));
  const calls = join(dir, 'calls');
  writeFileSync(calls, '');
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(dir, 'bin', name), `#!/bin/bash\necho "${name} $*" >> "${calls}"\n${body}\n`);
    chmodSync(join(dir, 'bin', name), 0o755);
  }
  for (const [name, text] of Object.entries(config)) writeFileSync(join(dir, name), text);
  const env = { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, SHIPLI_ENV: join(dir, 'shipli.env'), KUBECONFIG: join(dir, 'kubeconfig') };
  const r = spawnSync('bash', [script, ...args], { env, encoding: 'utf8' });
  return { out: r.stdout + r.stderr, calls: readFileSync(calls, 'utf8') };
}
// das Bash von macOS (3.2) kennt zu wenig für den ganzen Installer, auf Proxmox ist es 5
const bash5 = Number(spawnSync('bash', ['-c', 'echo ${BASH_VERSINFO[0]}'], { encoding: 'utf8' }).stdout) >= 5;

/** Der Installer mit Attrappen bis zu den Fragen und Prüfungen; answers sind die Eingaben. Beim Anlegen der VMs bricht er ab. */
function install(t: { after(fn: () => void): void }, stubs: Record<string, string>, answers: string[], env: Record<string, string> = {}, config = '', args: string[] = [], files: Record<string, string> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'shipli-install-'));
  t.after(() => rmSync(home, { recursive: true }));
  for (const d of ['bin', 'cli', '.ssh']) mkdirSync(join(home, d));
  for (const f of ['id_ed25519', 'id_ed25519.pub']) writeFileSync(join(home, '.ssh', f), 'ssh-ed25519 AAAA test');
  const file = join(home, 'shipli.env');
  if (config) writeFileSync(file, config);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(home, name)), { recursive: true });
    writeFileSync(join(home, name), text);
  }
  writeFileSync(join(home, 'calls'), '');
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(home, 'bin', name), `#!${realBash}\necho "${name} $*" >> "${home}/calls"\n${body.replaceAll('/bin/bash', realBash)}\n`);
    chmodSync(join(home, 'bin', name), 0o755);
  }
  const r = spawnSync(realBash, ['install/proxmox.sh', ...args], {
    env: { NODE_ENV: 'test', PATH: `${join(home, 'bin')}:${process.env.PATH}`, HOME: home, SHIPLI_ENV: file, SHIPLI_BIN: join(home, 'cli'), SHIPLI_PROFILE: join(home, 'cli'), ...env }, encoding: 'utf8', input: answers.join('\n') + '\n', timeout: 60_000,
  });
  return { out: r.stdout + r.stderr, status: r.status, calls: readFileSync(join(home, 'calls'), 'utf8'), read: (f: string) => readFileSync(join(home, f), 'utf8'), config: existsSync(file) ? readFileSync(file, 'utf8') : '' };
}
const realBash = spawnSync('bash', ['-c', 'command -v bash'], { encoding: 'utf8' }).stdout.trim();
const example = readFileSync('install/shipli.env.example', 'utf8');

test('manifests-sync.sh zeigt die Schlüssel des Backups nicht im Vergleich', (t) => {
  const { out } = run(t, 'infra/manifests-sync.sh', {
    'shipli.env': `${example}\nSHIPLI_BACKUP_TARGET=s3://shipli@garage/\nSHIPLI_BACKUP_ENDPOINT=http://10.0.5.10:3900\n`,
    'backup-s3': 'AWS_ACCESS_KEY_ID=neue-kennung\nAWS_SECRET_ACCESS_KEY=neues-geheimnis\n',
  }, {
    // auf der Node liegt noch der alte Schlüssel
    ssh: `case "$*" in *backup.yaml*) sed -e 's/"\${SHIPLI_BACKUP_KEY_ID}"/"alte-kennung"/' -e 's/"\${SHIPLI_BACKUP_KEY}"/"altes-geheimnis"/' "${process.cwd()}/infra/backup.yaml";; esac`,
  });
  assert.match(out, /AWS_SECRET_ACCESS_KEY/, 'der Unterschied selbst bleibt sichtbar');
  for (const secret of ['neue-kennung', 'neues-geheimnis', 'alte-kennung', 'altes-geheimnis']) assert.ok(!out.includes(secret), secret);
});

test('Backup auf ein NAS braucht keine Schlüssel, S3 schon, ein falsches Ziel fällt auf', (t) => {
  const { SHIPLI_BACKUP_TARGET: _, ...clean } = process.env;
  const sync = (target: string, keys = '') => {
    const dir = mkdtempSync(join(tmpdir(), 'shipli-backup-'));
    t.after(() => rmSync(dir, { recursive: true }));
    writeFileSync(join(dir, 'shipli.env'), `${example}\nSHIPLI_BACKUP_TARGET=${target}\n`);
    if (keys) writeFileSync(join(dir, 'backup-s3'), keys);
    const r = spawnSync('bash', ['-c', '. infra/env.sh; render infra/manifests/longhorn.yaml; render infra/backup.yaml'], { env: { ...clean, SHIPLI_ENV: join(dir, 'shipli.env') }, encoding: 'utf8' });
    return { ok: r.status === 0, out: r.stdout + r.stderr };
  };
  const nas = sync('nfs://10.0.5.10:/volume1/shipli');
  assert.ok(nas.ok, nas.out);
  assert.match(nas.out, /backupTarget: nfs:\/\/10\.0\.5\.10:\/volume1\/shipli\n\s+backupTargetCredentialSecret: *\n/);
  assert.match(sync('s3://shipli@garage/').out, /backup-s3 is missing/);
  assert.match(sync('s3://shipli@garage/', 'AWS_ACCESS_KEY_ID=a\nAWS_SECRET_ACCESS_KEY=b\n').out, /backupTargetCredentialSecret: shipli-backup\n/);
  // ein Ordner ohne nfs:// oder der Doppelpunkt vergessen: gleich abbrechen, nicht erst beim ersten Backup merken
  for (const wrong of ['/mnt/nas', 'nfs://10.0.5.10/volume1', 'smb://nas/shipli']) {
    const r = sync(wrong);
    assert.ok(!r.ok && /expected nfs:/.test(r.out), wrong);
  }
});

test('release.sh: Passwort für zot nie in den Argumenten eines Programms', (t) => {
  const { calls } = run(t, 'deploy/release.sh', { 'shipli.env': example, 'zot-release': 'geheimes-passwort', kubeconfig: '' }, {
    kubectl: 'exit 1',
    // hält fest, ob die Anmeldung trotzdem ankommt
    docker: `tmp=$(sed -n 's/.*-v \\([^:]*\\):.*/\\1/p' <<<"$*"); [ -n "$tmp" ] && echo "docker-auth $(cat "$tmp/auth.json" 2>/dev/null | tr -d ' \\n')" >> "$(dirname "$0")/../calls"; true`,
    // bricht vor dem Ausrollen ab
    curl: `[ "$1" = -K ] && echo "curl-config $(cat "$2")" >> "$(dirname "$0")/../calls"; exit 22`,
  });
  const argv = calls.split('\n').filter((l) => /^(docker|curl|kubectl) /.test(l));
  assert.ok(argv.some((l) => l.startsWith('docker run')) && argv.some((l) => l.startsWith('curl ')), calls);
  for (const line of argv) assert.ok(!line.includes('geheimes-passwort'), line);
  const auth = Buffer.from('release:geheimes-passwort').toString('base64');
  assert.ok(calls.includes(`docker-auth {"auths":{"10.0.80.11:30500":{"auth":"${auth}"}}}`), calls);
  assert.ok(calls.includes('curl-config user = "release:geheimes-passwort"'), calls);
});

// haben die Server nicht dieselbe Einstellung, startet k3s auf der neuen Node nicht
test('k3s-node.sh: scheitert nur der erste Start, wartet es auf den nächsten Versuch von systemd', (t) => {
  // die Node führt das Skript mit den Attrappen aus; is-active klappt erst beim zweiten Mal
  const join = (unit: string) => run(t, 'infra/k3s-node.sh', { 'shipli.env': example }, {
    ssh: 'case "$*" in *"bash -s"*) bash -s;; *) cat >/dev/null;; esac',
    sudo: 'case "$1" in INSTALL*) cat >/dev/null; exit 1;; esac', curl: '', sleep: '',
    systemctl: `case "$*" in "cat k3s") ${unit};; "is-active -q k3s") [ -e "$0.versucht" ] || { touch "$0.versucht"; exit 3; };; *) exit 1;; esac`,
  }, ['10.0.80.12', 'join']).out;
  assert.match(join('true'), /tries again by itself[\s\S]*k3s installed on 10\.0\.80\.12/);
  assert.doesNotMatch(join('false'), /k3s installed/, 'gar nicht installiert: gleich melden');
});

test('k3s-node.sh: neuer Cluster verschlüsselt Secrets, eine Node übernimmt die Einstellung der ersten', (t) => {
  const config = (mode: string, first: string) => run(t, 'infra/k3s-node.sh', { 'shipli.env': example }, {
    ssh: `case "$*" in *encryption-config.json*) echo ${first};; *config.yaml*) sed 's/^/config /' >> "$(dirname "$0")/../calls";; *) cat >/dev/null;; esac`,
  }, ['10.0.80.12', mode]).calls;
  assert.match(config('join', 'true'), /^config secrets-encryption: true$/m);
  const old = config('join', 'false');
  assert.match(old, /^config secrets-encryption: false$/m);
  // gefragt wird die erste Node, nicht die neue
  assert.match(old, /ubuntu@10\.0\.80\.11 .*encryption-config\.json/);
  assert.match(old, /^config kubelet-arg: \[pod-max-pids=4096\]$/m);
});

test('secrets.sh: antwortet die API nicht, entsteht kein neues Datenbank-Passwort', (t) => {
  const apply = (error: string) => run(t, 'infra/secrets.sh', { 'shipli.env': example, kubeconfig: '' }, {
    kubectl: `case "$*" in *"get secret"*) echo "${error}" >&2; exit 1;; *"-f -"*) sed 's/^/yaml /' >> "$(dirname "$0")/../calls";; esac`,
  });
  assert.match(apply('Error from server (NotFound): secrets not found').calls, /^yaml {3}password: /m);
  const down = apply('The connection to the server was refused');
  assert.ok(!down.calls.includes('password: '), down.calls);
  assert.match(down.out, /cannot be read/);
});

// Funktionen aus install/lib.sh; ping antwortet nur unter 10.0.80.13
const lib = (code: string) => {
  const r = spawnSync('bash', ['-c', `set -euo pipefail
. install/lib.sh
ping() { [ "\${!#}" = 10.0.80.13 ]; }
ip() { :; }
nodes=(10.0.80.11 10.0.80.12); SHIPLI_API_VIP=10.0.80.13 SHIPLI_INGRESS_IP=10.0.80.20
${code}`], { encoding: 'utf8', input: '' });
  return (r.stdout + r.stderr).trim();
};

test('Installer: Adressen müssen privat, frei, verschieden und im Netz des Gateways sein', () => {
  assert.equal(lib('free_ip'), '10.0.80.14');
  assert.equal(lib('check_ips "${nodes[@]}" "$SHIPLI_INGRESS_IP"; echo gut'), 'gut');
  assert.match(lib('check_ips "$SHIPLI_API_VIP"'), /already answers/);
  assert.match(lib('nodes=(203.0.113.5); check_ips 203.0.113.5'), /not a private address/);
  assert.match(lib('nodes=(10.0.80.300); check_ips 10.0.80.300'), /not an IPv4/);
  assert.match(lib('address_ok 10.0.80.08'), /not an IPv4/, 'führende Null: bash rechnete oktal');
  assert.match(lib('nodes=(10.0.80.20); check_ips 10.0.80.20'), /used twice/);
  assert.match(lib('new_address_ok 10.0.80.12'), /used twice/);
  const net = 'SHIPLI_GATEWAY=192.168.4.1 SHIPLI_PREFIX=23;';
  assert.equal(lib(`${net} address_ok 192.168.5.200; echo gut`), 'gut');
  assert.match(lib(`${net} address_ok 192.168.6.10`), /not in the network/);
  assert.match(lib(`${net} address_ok 192.168.5.255`), /broadcast/);
  assert.match(lib(`${net} address_ok 192.168.4.1`), /gateway/);
  // schluckt ping, verrät sich aber über ARP
  assert.match(lib('ip() { [ "$2" = flush ] || echo "10.0.80.50 dev vmbr0 lladdr aa:bb:cc:dd:ee:ff REACHABLE"; }; address_ok 10.0.80.50'), /already answers/);
});

test('Installer: falsche Eingaben fallen sofort auf', () => {
  const ok = (check: string, value: string) => lib(`${check} '${value}' >/dev/null && echo gut || echo falsch`) === 'gut';
  for (const [check, good, bad] of [
    ['host_ok', ['shipli.example.com', '1-2-3-4.sslip.io'], ['https://shipli.example.com', 'shipli', 'shipli.example.com/x', '10.0.0.1', '-a.ch']],
    ['email_ok', ['a.b+c@example.com'], ['a@b', 'a b@example.com', 'example.com']],
    ['vlan_ok', ['80'], ['0', '4095', 'x']],
    ['prefix_ok', ['24'], ['255.255.255.0', '32']],
    ['proxies_ok', ['10.0.5.41', '10.0.5.41/32 10.0.6.0/24'], ['proxy', '10.0.5.41/33']],
    ['name_ok', ['shipli', 'web-1'], ['Shipli', '-a', 'a-']],
  ] as const) {
    for (const v of good) assert.ok(ok(check, v), `${check} ${v}`);
    for (const v of bad) assert.ok(!ok(check, v), `${check} ${v}`);
  }
  // ohne Fragen gibt es keine zweite Chance, der Grund steht in der Meldung
  assert.match(lib('SHIPLI_YES=1 SHIPLI_HOST=https://x.ch; ask SHIPLI_HOST frage "" "" host_ok'), /^Error: SHIPLI_HOST: .*without https/);
});

// Attrappen eines Proxmox-Hosts und zweier weiterer, die nicht im selben Cluster sind: SSH geht dort erst nach ssh-copy-id.
// Skripte für einen Host kommen per stdin an ssh oder bash, die Antwort hängt an einem Stück ihres Textes
const proxmox = (check = '') => {
  const answer = (id: string) => `script=$(cat)
case "$script" in
  *machine-id*) echo ${id};;
  *"route show default"*) echo "vmbr0 - 192.168.1.1 24 192.168.1.1";;
  *nextid*) echo 100;;
  *pvesm*) ${check || 'true'};;
  *"qm config"*) ;;
  *cloud-images*) exit 1;;
  *) [ -z "$script" ] || true;;
esac`;
  return {
    qm: '', pveversion: 'echo pve-manager/9.1.1/x', ping: 'exit 1', ip: '', getent: 'exit 2', id: 'echo 0', hostname: 'echo pve',
    pvesh: `case "$*" in *status*) echo '[{"type":"node","name":"pve","ip":"192.168.1.10"}]';; *) echo '[{"node":"pve","status":"online"}]';; esac`,
    curl: 'echo 203.0.113.7',
    // die lokale Maschine: on_host startet bash -s
    bash: `[ "$1" = -s ] || exec /bin/bash "$@"\n${answer('eins')}`,
    ssh: `d=$(dirname "$0")/..; h=; for a in "$@"; do case $a in root@*) h=\${a#root@};; esac; done
[ -f "$d/key-$h" ] || { echo "Permission denied" >&2; exit 255; }
${answer('$h')}`,
    'ssh-copy-id': 'd=$(dirname "$0")/..; touch "$d/key-${!##root@}"',
    'ssh-keygen': '', 'ssh-add': '',
    // gibt es auf macOS nicht: setsid startet nur, flock meldet immer „frei“. Auf Linux laufen die echten
    ...(process.platform === 'linux' ? {} : {
    setsid: 'exec "$@"', nohup: 'exec "$@"', flock: '',
    tail: `case "$*" in *--pid*) while kill -0 "$(sed 's/.*--pid=\\([0-9]*\\).*/\\1/' <<<"$*")" 2>/dev/null; do sleep 0.1; done; cat "\${!#}";; *) exec /usr/bin/tail "$@";; esac`,
    }),
  };
};

test('Installer: drei Hosts ohne Cluster, einmal Passwort, Tippfehler fragt nochmals', { skip: !bash5 }, (t) => {
  const { out, calls, config } = install(t, proxmox(), [
    'guided', '3', '', '', '192.168.1.11', '192.168.1.12', // Anzahl, Name, Hosts
    '', '', '', '', '', // Bridge, VLAN, Gateway, Netzmaske, DNS
    '192.168.2.50', '192.168.1.50', '', '', '', '', // erste IP im falschen Netz, dann richtig; der Rest folgt daraus
    '', 'https://shipli.example.com', 'shipli.example.com', 'ich@example.com', '', '', '', 'n', '', 'go',
  ]);
  assert.match(out, /192\.168\.2\.50 is not in the network of the gateway/);
  assert.match(out, /without https/);
  assert.match(out, /has no entry yet. Create an A record/);
  assert.match(calls, /ssh-copy-id .*root@192\.168\.1\.11/);
  assert.match(calls, /ssh-copy-id .*root@192\.168\.1\.12/);
  assert.match(config, /^SHIPLI_NODES=192\.168\.1\.50\\ 192\.168\.1\.51\\ 192\.168\.1\.52$/m);
  assert.match(config, /^SHIPLI_PVE_HOSTS=pve\\ 192\.168\.1\.11\\ 192\.168\.1\.12$/m);
  assert.match(config, /^SHIPLI_API_VIP=192\.168\.1\.53$/m);
  assert.match(config, /^SHIPLI_INGRESS_IP=192\.168\.1\.54$/m);
  assert.match(config, /^SHIPLI_HOST=shipli\.example\.com$/m);
});

test('Installer: scheitert eine Prüfung, wird nichts angelegt und nichts gespeichert', { skip: !bash5 }, (t) => {
  const env = { SHIPLI_YES: '1', SHIPLI_NODES: '192.168.1.50', SHIPLI_HOST: 'shipli.example.com', SHIPLI_ADMIN_EMAIL: 'ich@example.com' };
  const { out, config, status } = install(t, proxmox('echo "ERROR storage \\"local-lvm\\" is missing"'), [], env);
  assert.match(out, /✖ pve: storage "local-lvm" is missing/);
  assert.match(out, /nothing was created/);
  assert.notEqual(status, 0);
  assert.equal(config, '');
});

test('Installer automatisch: fragt nur, was er nicht herausfinden kann', { skip: !bash5 }, (t) => {
  const stubs = proxmox('echo "Name Type Status Total Used Available %"; echo "local dir active 9 1 99999999 1%"; echo "tank zfspool active 9 1 199999999 1%"');
  // die obersten Adressen sind belegt, .251 bis .254
  stubs.ping = 'case "${!#}" in *.25[1-4]) exit 0;; esac; exit 1';
  const { config } = install(t, stubs, ['auto', '3', '192.168.1.11', '192.168.1.12', 'shipli.example.com', 'ich@example.com', 'n', 'go'], { SHIPLI_SKIP_CHECKS: '1' });
  for (const line of ['NODES=192.168.1.246\\ 192.168.1.247\\ 192.168.1.248', 'API_VIP=192.168.1.249', 'INGRESS_IP=192.168.1.250', 'GATEWAY=192.168.1.1',
    'STORAGE=tank', 'BRIDGE=vmbr0', 'PUBLIC_IP=203.0.113.7', 'HOST=shipli.example.com']) assert.ok(config.includes(`SHIPLI_${line}\n`), `${line}\n${config}`);
});

test('Installer: freie Adressen am Stück', () => {
  const run = (net: string, n: number, used: string) => lib(`nodes=() SHIPLI_API_VIP= SHIPLI_INGRESS_IP=; ping() { [[ "\${!#}" =~ ^(${used})$ ]]; }; free_run ${net} ${n}`);
  assert.equal(run('192.168.1.1 24', 5, 'x'), '192.168.1.250');
  assert.equal(run('192.168.1.1 24', 3, '192.168.1.25[0-9]'), '192.168.1.247');
  assert.equal(run('192.168.1.254 24', 3, 'x'), '192.168.1.251');
  assert.equal(run('10.0.3.1 16', 3, 'x'), '10.0.3.252');
  assert.equal(run('10.0.0.1 29', 5, 'x'), '10.0.0.2');
  assert.equal(run('10.0.0.1 29', 5, '10.0.0.4'), '', 'kein Platz: dann fragt der Installer');
});

const saved = `SHIPLI_NAME=web\nSHIPLI_NODES=192.168.1.60\nSHIPLI_PVE_HOSTS=pve\nSHIPLI_VMIDS=100\nSHIPLI_GATEWAY=192.168.1.1\nSHIPLI_PREFIX=24
SHIPLI_DNS=192.168.1.1\nSHIPLI_API_VIP=192.168.1.61\nSHIPLI_INGRESS_IP=192.168.1.62\nSHIPLI_BRIDGE=vmbr0\nSHIPLI_STORAGE=falsch\nSHIPLI_HOST=web.example.com
SHIPLI_ADMIN_EMAIL=ich@example.com\nSHIPLI_PUBLIC_IP=203.0.113.7\nSHIPLI_DOMAIN=203-0-113-7.sslip.io\nSHIPLI_BLOCKED_DOMAINS=example.com\nSHIPLI_TRUSTED_IPS=[]\n`;

test('Installer im Hintergrund: scheitert er, stehen Schritt, Grund und der nächste Befehl da', { skip: !bash5 }, (t) => {
  const stubs = { ...proxmox(), qm: 'exit 1' };
  // sleep steht für die VM: sie läuft weiter und darf die Sperre des Installers nicht behalten
  stubs.bash = stubs.bash.replace('*pvesm*)', '*"qm create"*) sleep 20 >/dev/null 2>&1 & echo "storage kaputt" >&2; exit 1;;\n  *pvesm*)');
  const { out, status, read } = install(t, stubs, [], { SHIPLI_YES: '1' }, saved);
  assert.match(out, /You can close this window/);
  assert.match(out, /✖ Stopped at: 1 of 4: virtual machines/);
  assert.match(out, /storage kaputt/);
  assert.match(out, /Continue with: shipli install/);
  assert.notEqual(status, 0);
  assert.equal(read('result').trim(), '1');
  assert.match(read('login-note'), /stopped/);
  assert.match(read('cli/shipli.sh'), /login-note/);
  assert.match(read('cli/shipli'), /^#!.*bash/, 'der Befehl shipli ist schon vor dem Ende da');
});

test('shipli status: Adresse, Login und was noch fehlt', { skip: !bash5 }, (t) => {
  const status = (cert: string) => {
    const stubs = { ...proxmox(), ssh: `case "$*" in *certificate*) echo ${cert};; *challenges*) echo "wrong status code 404";; *nodes*) echo "web-1 Ready control-plane 5m v1";; esac` };
    return install(t, stubs, [], {}, saved, ['status'], { 'shipli/current': '', 'admin-password': 'geheim123' }).out;
  };
  const open = status('False');
  assert.match(open, /https:\/\/web\.example\.com/);
  assert.match(open, /geheim123/);
  assert.match(open, /✔ 1 of 1 VMs are running/);
  assert.match(open, /✖ DNS: web\.example\.com has no entry yet/);
  assert.match(open, /forward TCP 80 and 443 to 192\.168\.1\.62/);
  assert.match(open, /wrong status code 404/);
  const done = status('True');
  assert.match(done, /✔ HTTPS certificate/);
  assert.doesNotMatch(done, /forward TCP/);
});

test('Installer: nach einem Abbruch lassen sich die Werte ändern, die alten sind die Vorgabe', { skip: !bash5 }, (t) => {
  const { config } = install(t, proxmox(), ['change', '1', '', '', '', '', '', '', '', '', '', '', 'local-zfs', '', '', '', '', '', 'n', '', 'go'], {}, saved);
  assert.match(config, /^SHIPLI_NAME=web$/m);
  assert.match(config, /^SHIPLI_NODES=192\.168\.1\.60$/m);
  assert.match(config, /^SHIPLI_STORAGE=local-zfs$/m);
  assert.match(config, /^SHIPLI_HOST=web\.example\.com$/m);
});

test('check-host.sh: Speicher, Bridge und Proxmox-Version', { skip: process.platform !== 'linux' }, (t) => {
  const check = (args: string[], free: number) => run(t, 'install/check-host.sh', {}, {
    pveversion: 'echo pve-manager/7.4-3/x', curl: '', 'ovs-vsctl': '[ "$2" = vmbr0 ]', nproc: 'echo 8',
    pvesm: `echo "Name Type Status Total Used Available %"; echo "local-lvm lvmthin active 999999999 1 ${free} 1.00%"; echo "nas nfs inactive 0 0 0 0.00%"`,
  }, args).out;
  const good = check(['local-lvm', 'vmbr0', '4', '1', '60G', '1'], 100 * 1024 ** 2);
  assert.match(good, /ERROR Proxmox VE 7 is too old/);
  assert.doesNotMatch(good, /storage|bridge|RAM|CPU/);
  assert.match(check(['local-lvm', 'vmbr0', '4', '1', '60G', '1'], 30 * 1024 ** 2), /WARN storage "local-lvm" has 30 GB left/);
  assert.match(check(['local-lvm', 'vmbr0', '4', '1', '60G', '3'], 30 * 1024 ** 2), /ERROR storage "local-lvm" has only 30 GB left/);
  const bad = check(['nas', 'vmbr9', '16', '99999999', '60G', '1'], 1);
  assert.match(bad, /ERROR storage "nas" is missing, off .* Available here: local-lvm$/m);
  assert.match(bad, /ERROR network bridge "vmbr9" does not exist/);
  assert.match(bad, /ERROR the host has 8 CPU threads/);
  assert.match(bad, /ERROR the host has \d+ MB RAM/);
});

// save() schreibt die Konfiguration nach jedem update neu, was in der Liste fehlt, ist danach weg
test('Installer behält beim Speichern jede Einstellung aus der Vorlage', () => {
  const script = readFileSync('install/proxmox.sh', 'utf8');
  const saved = script.match(/\n {3}for v in ([\s\S]*?); do/)![1].split(/[\s\\]+/);
  const known = [...example.matchAll(/^#?(SHIPLI_\w+)=/gm)].map((m) => m[1]);
  assert.ok(known.length > 10);
  assert.deepEqual(known.filter((v) => !saved.includes(v)), []);
});

// ein Tag kann jemand nachträglich austauschen, die Prüfsumme nicht
test('Images und GitHub Actions stehen mit Prüfsumme da', () => {
  const read = (files: string[], pattern: RegExp) => files.flatMap((f) => [...readFileSync(f, 'utf8').matchAll(pattern)].map((m) => `${f}: ${m[1]}`));
  const manifests = readdirSync('infra/manifests').map((f) => `infra/manifests/${f}`);
  const images = [
    ...read([...manifests, 'infra/backup.yaml', 'infra/isolation-test.sh', 'deploy/shipli.yaml'], /^\s+(?:- )?image: (\S+)/gm),
    ...read(['Dockerfile'], /^FROM (\S+)/gm),
    ...read(['deploy/release.sh'], /(quay\.io\/\S+)/g),
  ].filter((i) => !i.endsWith('${SHIPLI_IMAGE}')); // das setzt infra/rollout.sh selbst auf den Digest
  assert.ok(images.length >= 7, images.join('\n'));
  assert.deepEqual(images.filter((i) => !/@sha256:[0-9a-f]{64}$/.test(i)), []);
  // ohne ./: ein Workflow aus diesem Repo kommt immer aus demselben Commit
  const actions = read(readdirSync('.github/workflows').map((f) => `.github/workflows/${f}`), /uses: ([^.\s]\S*)/g);
  assert.ok(actions.length >= 5);
  assert.deepEqual(actions.filter((a) => !/@[0-9a-f]{40}$/.test(a)), []);
});
