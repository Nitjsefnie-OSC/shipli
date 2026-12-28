// Einspielen in die Datenbank eines Projekts, Gegenstück zu src/db-dump.ts: ein Job im Namespace des Users bekommt die
// Daten (hochgeladene Datei oder pg_dump einer fremden Datenbank) und spielt sie mit den Rechten der App ein. Der Dump kann
// beliebiges SQL enthalten, darum hat der Job nichts, was der User nicht ohnehin hat: das Passwort seiner Datenbank, kein
// Token der Kubernetes-API und das Netz seines Namespace.
import { isIP } from 'node:net';
import type { KubernetesObject, V1Job } from '@kubernetes/client-node';
import { DB_IMAGE } from './databases.ts';
import { dbOf, labels, namespaceOf } from './deploy.ts';

export const LOAD_PORT = 8433;
export const LOAD_MEMORY = 256; // MiB, zählt während des Imports zum RAM des Users
const LOAD_LABEL = 'shipli/db-load'; // nicht shipli/project: der Service der App wählt seine Pods danach aus
const LOAD_SECONDS = 7200;
/** So lange bleibt der fertige Job stehen; in dieser Zeit muss Shipli sein Ergebnis abholen (src/db-import.ts). */
const RESULT_SECONDS = 3600;

// So gilt ein Import ganz oder gar nicht: alles läuft in einer Transaktion, die zuerst alles Alte löscht. Drei Dinge
// könnten sie im Skript des Users vorzeitig beenden:
// - psql-Befehle (\connect, \!, \copy … program): \restrict sperrt sie alle
// - COMMIT: scheitert an der verzögerten Constraint auf shipli_import, bis der Schluss die doppelte Zeile löscht
// - ROLLBACK: danach ist die Sitzung nur noch lesend
// Ob sie galt, sagt am Ende Postgres selbst (pg_xact_status), nicht der Exit-Code von psql.
//
// Python wie in db-dump.ts. String.raw, damit die Backslashes ankommen; darum keine Backticks und kein Dollar vor {
export const LOADER = String.raw`
import glob, gzip, hmac, io, itertools, json, os, queue, re, secrets, signal, subprocess, sys, threading, time, zlib
from http.server import BaseHTTPRequestHandler
from socketserver import TCPServer

RESULT = '/dev/termination-log'
MAX_CHUNK = 4 * 2**20
IDLE = 180
TOKEN = ('Bearer ' + os.environ.get('LOAD_TOKEN', '')).encode()
SOURCE = json.loads(os.environ.get('LOAD_SOURCE') or 'null')
# in Debian liegen in /usr/bin nur Umleitungen, die nach einem lokalen Cluster suchen
BASE = {'PATH': ':'.join([*glob.glob('/usr/lib/postgresql/*/bin'), os.environ['PATH']]), 'HOME': '/', 'LC_ALL': 'C', 'PGCONNECT_TIMEOUT': '15'}
TARGET = {**BASE, **{k: v for k, v in os.environ.items() if k.startswith('PG')}}
state = {'phase': 'start', 'bytes': 0}
notes = []
children = []
stopped = []


class Fail(Exception):
    def __init__(self, code, text=''):
        self.code, self.text = code, text


def stop(code):
    """Aus jedem Thread: der erste Grund zählt, die Hauptschleife merkt es am toten psql."""
    stopped.append(code)
    for c in children:
        c.kill()


def spawn(args, env, **more):
    p = subprocess.Popen(args, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, **more)
    children.append(p)
    # kam stop() dazwischen, sah es diesen Prozess noch nicht
    if stopped:
        p.kill()
    p.errors = Tail(p.stderr)
    return p


class Tail(threading.Thread):
    """Liest mit und behält Anfang und Ende, sonst stünde der andere Prozess vor einer vollen Pipe."""

    def __init__(self, pipe):
        super().__init__(daemon=True)
        self.pipe, self.first, self.last = pipe, b'', b''
        self.start()

    def run(self):
        for block in blocks(self.pipe):
            self.first = (self.first + block)[:200]
            self.last = (self.last + block)[-65536:]

    def text(self):
        self.join(10)
        return self.last.decode('utf-8', 'replace')


def blocks(f):
    while True:
        block = f.read1(65536)
        if not block:
            return
        yield block


class Blocks(io.RawIOBase):
    def __init__(self, source):
        self.source, self.rest = iter(source), memoryview(b'')

    def readable(self):
        return True

    def readinto(self, buffer):
        while not self.rest:
            block = next(self.source, None)
            if block is None:
                return 0
            self.rest = memoryview(block)
        n = min(len(buffer), len(self.rest))
        buffer[:n] = self.rest[:n]
        self.rest = self.rest[n:]
        return n


def reader(source):
    return io.BufferedReader(Blocks(source), 2**18)


# ---- Quelle 1: Datei in Stücken. Kleine Anfragen statt einer grossen: Proxys brechen lange ab (Traefik nach 60 s), und
# ein verlorenes Stück schickt der Browser einfach nochmals

class Upload(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    timeout = 40
    received = 0
    ended = False
    # zwei Stücke Vorrat; mehr nimmt er erst an, wenn die Datenbank nachkommt
    queue = queue.Queue(2)

    def reply(self, status):
        self.send_response(status)
        self.send_header('Content-Length', '0')
        self.send_header('Connection', 'close')
        self.end_headers()
        self.close_connection = True

    def do_PUT(self):
        if not hmac.compare_digest(self.headers.get('Authorization', '').encode(), TOKEN):
            return self.reply(403)
        offset, last = int(self.headers['X-Offset']), self.headers.get('X-Last') == '1'
        size = int(self.headers['Content-Length'])
        if not 0 <= size <= MAX_CHUNK:
            return self.reply(413)
        data = self.rfile.read(size)
        if len(data) != size:
            return
        # die Antwort auf das letzte Mal ging verloren
        if Upload.ended or (offset < Upload.received and offset + size <= Upload.received):
            return self.reply(200)
        if offset != Upload.received:
            return self.reply(409)
        if offset + size > int(os.environ['FILE_LIMIT']):
            self.reply(413)
            return stop('file_size')
        try:
            Upload.queue.put((data, last), timeout=20)
        except queue.Full:
            return self.reply(503)
        Upload.received += size
        Upload.ended = last
        self.reply(200)

    def log_message(self, *args):
        pass


def upload():
    waited = time.monotonic()
    while True:
        try:
            data, last = Upload.queue.get(timeout=1)
        except queue.Empty:
            if stopped:
                return
            if time.monotonic() - waited > IDLE:
                raise Fail('upload')
            continue
        yield data
        if last:
            return
        waited = time.monotonic()


# ---- Quelle 2: fremde Datenbank

# gibt es hier nicht und halten keine Daten der App; alles andere, was fehlt, meldet Postgres
SKIP_EXTENSIONS = {'pg_stat_statements', 'pg_graphql', 'pg_net', 'pg_cron', 'pgjwt', 'pgsodium', 'supabase_vault', 'hypopg', 'index_advisor'}
# gehören zu Supabase, nicht zur App
SUPABASE = {'_analytics', '_realtime', 'auth', 'cron', 'extensions', 'graphql', 'graphql_public', 'net', 'pgbouncer', 'pgsodium', 'pgsodium_masks',
            'realtime', 'storage', 'supabase_functions', 'supabase_migrations', 'vault'}
ABOUT_SOURCE = """SELECT pg_catalog.json_build_object(
  'schemas', (SELECT pg_catalog.json_agg(nspname) FROM pg_catalog.pg_namespace WHERE nspname !~ '^pg_' AND nspname <> 'information_schema'),
  'extensions', (SELECT pg_catalog.json_agg(extname) FROM pg_catalog.pg_extension WHERE extname <> 'plpgsql'),
  'supabase', EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'supabase_admin'))"""


def redact(text):
    """Fehlertexte landen in der Datenbank von Shipli, die Zugangsdaten gehören nicht dorthin."""
    for v in sorted((SOURCE[k] for k in ('host', 'user', 'password', 'dbname')), key=len, reverse=True):
        # kurze Werte nur als ganzes Wort, sonst verschwände bei „db“ die halbe Meldung
        text = text.replace(v, '•••') if len(v) > 7 else re.sub(r'(?<!\w)' + re.escape(v) + r'(?!\w)', '•••', text)
    return re.sub(r'\b\d+\.\d+\.\d+\.\d+\b', '•••', text)


def quoted(name):
    return '"' + name.replace('"', '""') + '"'


def remote():
    env = {**BASE, 'PGHOST': SOURCE['host'], 'PGPORT': str(SOURCE['port']), 'PGUSER': SOURCE['user'], 'PGPASSWORD': SOURCE['password'],
           'PGDATABASE': SOURCE['dbname'], 'PGSSLMODE': SOURCE['sslmode']}
    if SOURCE['sslmode'] == 'verify-full':
        env['PGSSLROOTCERT'] = 'system'
    if SOURCE.get('channel_binding'):
        env['PGCHANNELBINDING'] = SOURCE['channel_binding']
    # zuerst nur verbinden: so kommt ein falsches Passwort sofort zurück
    p = spawn(['psql', '-XqAt', '-c', ABOUT_SOURCE], env, stdin=subprocess.DEVNULL)
    about = p.stdout.read()
    if p.wait() != 0:
        raise Fail('source', redact(error_of(p.errors.text())))
    about = json.loads(about)
    pick = []
    if about['supabase']:
        # mit --schema lässt pg_dump auch weg, was nur ein Superuser anlegen darf (Event-Trigger)
        own = [s for s in about['schemas'] or [] if s not in SUPABASE]
        pick = ['--schema=' + quoted(s) for s in own]
        pick += ['--extension=' + quoted(e) for e in about['extensions'] or [] if e not in SKIP_EXTENSIONS]
        skipped = sorted(set(about['schemas'] or []) & SUPABASE - {'extensions'})
        notes.extend('Schema ' + s for s in skipped)
    # über das Custom-Format statt gleich als SQL: derselbe Weg wie eine hochgeladene .dump-Datei
    dump = spawn(['pg_dump', '--format=custom', '--compress=0', '--no-owner', '--no-acl', '--no-publications', '--no-subscriptions',
                  '--no-security-labels', *pick], env, stdin=subprocess.DEVNULL)

    def data():
        yield from blocks(dump.stdout)
        if dump.wait() != 0:
            raise Fail('source', redact(error_of(dump.errors.text())))
    return data()


# ---- Format erkennen und zu SQL machen

def error_of(text):
    """Nur die Zeile mit dem Fehler: DETAIL und CONTEXT zitieren Daten."""
    found = re.findall(r'(?:ERROR|FATAL|PANIC|error): +(.*)|(backslash commands are restricted.*)', text)
    # pg_dump und psql melden den Verbindungsfehler in einer Zeile, die Ursache steht hinten
    line = next((a or b for a, b in found), '') or next((l for l in text.splitlines() if l.strip()), '')
    return line.strip()[:400]


def restore(source):
    """Custom- und Tar-Format: pg_restore macht daraus ein Skript wie von pg_dump."""
    p = spawn(['pg_restore', '--no-owner', '--no-acl', '--no-publications', '--no-subscriptions', '--no-security-labels', '--file=-'], BASE, stdin=subprocess.PIPE)
    broken = []

    def feed():
        try:
            for block in source:
                p.stdin.write(block)
        except BrokenPipeError:
            pass
        except BaseException as e:
            broken.append(e)
            p.kill()
        finally:
            try:
                p.stdin.close()
            except BrokenPipeError:
                pass
    feeder = threading.Thread(target=feed, daemon=True)
    feeder.start()
    yield from blocks(p.stdout)
    code = p.wait()
    # nach einem Erfolg nicht auf den Rest der Datei warten, bei pg_dump aber auf dessen Exit-Code
    if code != 0 or SOURCE:
        feeder.join(30)
    if broken:
        raise broken[0]
    if SOURCE and feeder.is_alive():
        raise Fail('source', 'pg_dump')
    if code != 0:
        raise Fail('archive', error_of(p.errors.text()))


def sql_of(source):
    for _ in range(3):
        head = source.read(1024)
        source = reader(itertools.chain([head], blocks(source)))
        if head.startswith(b'\x1f\x8b'):
            source = io.BufferedReader(gzip.GzipFile(fileobj=source))
        elif head.startswith(b'PGDMP') or (head[257:262] == b'ustar' and head.startswith(b'toc.dat')):
            source = reader(restore(blocks(source)))
        else:
            break
    for code, hit in [
        ('empty_file', not head.strip()),
        ('utf16', head.startswith((b'\xff\xfe', b'\xfe\xff'))),
        ('zip', head.startswith(b'PK')),
        ('mysql', re.search(rb'-- (MySQL|MariaDB) dump', head)),
        ('cluster', b'-- PostgreSQL database cluster dump' in head),
        ('format', b'\0' in head),
    ]:
        if hit:
            raise Fail(code)
    if head.startswith(b'\xef\xbb\xbf'):
        source.read(3)
    return source, b'-- PostgreSQL database dump' in head


# ---- Skript von pg_dump durchreichen und weglassen, was hier nicht geht. Jeder Eintrag darin beginnt mit einer Zeile
# „-- Name: …; Type: …; Schema: …; Owner: …“; Daten (COPY) laufen unverändert durch

ENTRY = re.compile(rb'-- (?:Data for |Statistics for )?Name: (.*); Type: ([A-Z ]+); Schema: .*; Owner: ?[^;]*(?:; Tablespace: .*)?\r?\n$')
OWNER = re.compile(rb'''ALTER [A-Z ]+ .+ OWNER TO ("[^"]+"|[^\s"';]+);\r?\n$''')
# die Rollen, Rechte und die Datenbank selbst gehören zum alten Anbieter
SILENT = {b'ACL', b'DEFAULT ACL', b'DATABASE', b'DATABASE PROPERTIES', b'SECURITY LABEL'}
# das darf nur ein Superuser, oder es gilt einer Replikation, die es hier nicht gibt
LOUD = {b'EVENT TRIGGER': 'Event-Trigger', b'PUBLICATION': 'Publication', b'SUBSCRIPTION': 'Subscription'}
QUIET_PARTS = {b'PUBLICATION TABLE', b'PUBLICATION TABLES IN SCHEMA', b'SUBSCRIPTION TABLE'}
MAX_ENTRY = 4 * 2**20


def note(what, name):
    notes.append(what + ' ' + name.decode('utf-8', 'replace'))


def kept(kind, name, lines):
    """Zeilen eines Eintrags, die bleiben."""
    if kind is None:
        # Vorspann: mit --clean stehen hier alle DROP, die Datenbank ist aber schon leer
        return [l for l in lines if l.startswith((b'SET ', b'SELECT pg_catalog.set_config', b'--')) or not l.strip()]
    if kind in SILENT or kind in QUIET_PARTS:
        return []
    if kind in LOUD:
        note(LOUD[kind], name)
        return []
    if kind == b'COMMENT':
        what, _, which = name.partition(b' ')
        if name.startswith((b'EVENT TRIGGER ', b'PUBLICATION ', b'SUBSCRIPTION ', b'DATABASE ')) or (what == b'EXTENSION' and which.decode() in SKIP_EXTENSIONS):
            return []
    if kind == b'EXTENSION':
        if name.decode() in SKIP_EXTENSIONS:
            note('Extension', name)
            return []
        # mit --schema oder --extension fehlt das Schema der Extension im Dump
        schema = re.search(rb'WITH SCHEMA (.+);', b''.join(lines))
        return [b'CREATE SCHEMA IF NOT EXISTS ' + schema[1] + b';\n', *lines] if schema and schema[1] != b'pg_catalog' else lines
    if kind == b'SCHEMA' and name == b'public':
        lines = [b'CREATE SCHEMA IF NOT EXISTS public;\n' if l.rstrip() == b'CREATE SCHEMA public;' else l for l in lines]
    # „ALTER … OWNER TO alter_user;“ ist immer die letzte Zeile
    end = len(lines)
    while end and (not lines[end - 1].strip() or lines[end - 1].startswith(b'--')):
        end -= 1
    return lines[:end - 1] + lines[end:] if end and OWNER.match(lines[end - 1]) else lines


def dump_script(source, out):
    kind, name, held, size = None, b'', [], 0
    direct = copying = complete = False
    fresh, comment, key = True, False, None
    while True:
        line = source.readline(2**20)
        if not line:
            break
        start, fresh = fresh, line.endswith(b'\n')
        if copying:
            out(line)
            copying = not (start and line.rstrip(b'\r\n') == b'\\.')
            continue
        if start:
            if key is None and kind is None and line.startswith(b'\\restrict '):
                key = line.split()[1]
                continue
            if key and line.rstrip() == b'\\unrestrict ' + key:
                continue
            entry = comment and ENTRY.match(line)
            comment = line.startswith(b'--')
            complete = complete or line.startswith(b'-- PostgreSQL database dump complete')
            if entry:
                for l in kept(kind, name, held):
                    out(l)
                name, kind = entry[1], entry[2]
                held, size, direct = [], 0, kind.endswith((b' DATA', b'BLOBS', b'BLOB METADATA'))
            # Large Objects packt pg_dump in eigene Transaktionen
            if kind in (b'BLOBS', b'BLOB METADATA') and (line.strip() in (b'BEGIN;', b'COMMIT;') or line.startswith(b'ALTER LARGE OBJECT ')):
                continue
            if kind == b'TABLE DATA' and line.startswith(b'COPY ') and line.rstrip().endswith(b' FROM stdin;'):
                copying = True
        if direct:
            out(line)
            continue
        held.append(line)
        size += len(line)
        if size > MAX_ENTRY:
            for l in held:
                out(l)
            held, direct = [], True
    if copying or not complete:
        raise Fail('truncated')
    for l in kept(kind, name, held):
        out(l)


def any_script(source, out):
    """Von Hand oder von einem anderen Werkzeug geschrieben: unverändert, nur ein COMMIT am Schluss fällt weg."""
    tail = b''
    for block in blocks(source):
        tail += block
        if len(tail) > 2**17:
            out(tail[:-2**16])
            tail = tail[-2**16:]
    lines = tail.splitlines(True)
    end = len(lines)
    while end and (not lines[end - 1].strip() or lines[end - 1].startswith(b'--')):
        end -= 1
    if end:
        lines[end - 1] = re.sub(rb'(?i)(^|;)\s*COMMIT( WORK| TRANSACTION)?\s*;\s*$', b'\\1\n', lines[end - 1])
    out(b''.join(lines))
    # schliesst einen Befehl ohne Strichpunkt ab. Nicht nach COPY: psql hört bei einem leeren Befehl dort ohne Meldung auf
    if end and lines[end - 1].rstrip() != b'\\.':
        out(b'\n;\n')


# ---- Ziel

NOT_EMPTY = """
DO $shipli$ BEGIN
  IF EXISTS (
    SELECT 1 FROM (
      SELECT oid, relnamespace AS ns, 'pg_catalog.pg_class'::pg_catalog.regclass AS class FROM pg_catalog.pg_class WHERE relpersistence <> 't'
      UNION ALL SELECT oid, pronamespace, 'pg_catalog.pg_proc'::pg_catalog.regclass FROM pg_catalog.pg_proc
      UNION ALL SELECT oid, typnamespace, 'pg_catalog.pg_type'::pg_catalog.regclass FROM pg_catalog.pg_type WHERE typtype IN ('e', 'd')
    ) o JOIN pg_catalog.pg_namespace n ON n.oid = o.ns
    WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = o.class AND d.objid = o.oid AND d.deptype = 'e')
  ) THEN RAISE EXCEPTION 'shipli_not_empty'; END IF;
END $shipli$;"""

# client_connection_check_interval: stirbt der Pod, hört auch ein langes CREATE INDEX auf
BEFORE = r"""\restrict %s
BEGIN READ WRITE;
SELECT pg_catalog.pg_current_xact_id();
SET client_connection_check_interval = '2s';
SET LOCAL lock_timeout = '20s';
%s
DROP OWNED BY CURRENT_USER CASCADE;
CREATE SCHEMA IF NOT EXISTS public AUTHORIZATION pg_database_owner;
GRANT USAGE ON SCHEMA public TO PUBLIC;
CREATE TEMP TABLE shipli_import (x int CONSTRAINT shipli_commit UNIQUE DEFERRABLE INITIALLY DEFERRED);
INSERT INTO shipli_import VALUES (1), (1);
SET LOCAL lock_timeout = 0;
"""
AFTER = """
DELETE FROM pg_temp.shipli_import;
COMMIT;
"""


def watch_size():
    """Alte und neue Daten liegen bis zum COMMIT nebeneinander. Läuft das Volume voll, startet Postgres nicht mehr."""
    limit = int(os.environ['DB_LIMIT'])
    p = spawn(['psql', '-XqAt'], TARGET, stdin=subprocess.PIPE)
    try:
        while True:
            p.stdin.write(b'SELECT pg_catalog.pg_database_size(pg_catalog.current_database());\n')
            p.stdin.flush()
            if int(p.stdout.readline()) > limit:
                return stop('db_size')
            time.sleep(0.5)
    except (OSError, ValueError):
        pass  # keine Verbindung: dann scheitert auch der Import


def committed(xid):
    """Sagt Postgres selbst; None: keine Antwort."""
    for _ in range(120):
        p = subprocess.run(['psql', '-XqAt', '-c', "SELECT pg_catalog.pg_xact_status('%d')" % xid], env=TARGET, stdin=subprocess.DEVNULL, capture_output=True)
        answer = p.stdout.strip()
        if answer in (b'committed', b'aborted'):
            return answer == b'committed'
        time.sleep(0.5)
    return None


def load(source):
    script, from_pg_dump = sql_of(source)
    state['phase'] = 'load'
    psql = spawn(['psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-f', '-'],
                 {**TARGET, 'PGOPTIONS': '-c default_transaction_read_only=on -c client_min_messages=warning', 'PGAPPNAME': 'shipli-import'}, stdin=subprocess.PIPE)
    output = Tail(psql.stdout)

    def out(data):
        state['bytes'] += len(data)
        psql.stdin.write(data)

    try:
        try:
            psql.stdin.write((BEFORE % (secrets.token_hex(16), '' if os.environ.get('REPLACE') else NOT_EMPTY)).encode())
            psql.stdin.flush()
            threading.Thread(target=watch_size, daemon=True).start()
            (dump_script if from_pg_dump else any_script)(script, out)
            state['phase'] = 'finish'
            psql.stdin.write(AFTER.encode())
            psql.stdin.close()
        except BrokenPipeError:
            pass  # psql ist am Fehler im Skript ausgestiegen, der steht in stderr
        psql.wait()
    except BaseException:
        psql.kill()
        raise
    output.join(10)
    first = output.first.split(b'\n')[0].decode()
    if first.isdigit():
        done = committed(int(first))
        if done:
            return
        if done is None:
            raise Fail('unknown')
    if stopped:
        raise Fail(stopped[0])
    text = error_of(psql.errors.text())
    # ohne Fehler und ohne COMMIT: der Schluss ging in einem offenen COPY oder Text unter
    raise Fail('sql' if text else 'truncated', text)


def main():
    signal.signal(signal.SIGTERM, lambda *_: stop('stopped'))
    deadline = threading.Timer(int(os.environ['SECONDS_LEFT']), stop, ['time'])
    deadline.daemon = True
    deadline.start()

    def progress():
        shown = None
        while True:
            now = json.dumps({**state, 'received': Upload.received})
            if now != shown:
                print(now, flush=True)
                shown = now
            time.sleep(2)
    threading.Thread(target=progress, daemon=True).start()

    try:
        if SOURCE:
            source = remote()
        else:
            TCPServer.allow_reuse_address = True
            threading.Thread(target=TCPServer(('', ${LOAD_PORT}), Upload).serve_forever, daemon=True).start()
            source = upload()
        load(reader(source))
        result = {'ok': True}
    except Fail as e:
        result = {'ok': False, 'code': stopped[0] if stopped else e.code, 'text': e.text}
    except (EOFError, zlib.error, gzip.BadGzipFile):
        result = {'ok': False, 'code': 'truncated'}
    except Exception as e:
        # ohne Text: er könnte Daten zitieren
        result = {'ok': False, 'code': stopped[0] if stopped else 'internal', 'text': type(e).__name__}
    result['bytes'] = state['bytes']
    result['notes'] = [n[:80] for n in notes[:15]]
    # Kubernetes nimmt höchstens 4096 Bytes
    with open(RESULT, 'w', encoding='utf-8') as f:
        f.write(json.dumps(result, ensure_ascii=False))
    for c in children:
        c.kill()
    sys.stdout.flush()
    # die letzte Antwort an den Browser soll noch hinaus
    time.sleep(0.5)
    os._exit(0 if result['ok'] else 1)


main()
`;

export type Source = { host: string; port: number; user: string; password: string; dbname: string; sslmode: string; channel_binding?: string };

/**
 * Verbindungs-URL in Teile zerlegen. Kein Fehler hier zitiert die Eingabe: was new URL() wirft, trägt sie als Feld mit
 * und stünde sonst im Log.
 */
export function parseSource(input: string): Source {
  // die Anbieter zeigen oft den ganzen Befehl: psql 'postgresql://…'
  const text = /(?:^|[\s'"=])(postgres(?:ql)?:\/\/[^\s'"]+)/.exec(input)?.[1];
  if (!text) throw new Error('Die Verbindungs-URL beginnt mit postgres:// oder postgresql://');
  let source: Source | undefined;
  let query = new URLSearchParams();
  try {
    const u = new URL(text);
    query = u.searchParams;
    const [user, password, dbname] = [u.username, u.password, u.pathname.slice(1)].map(decodeURIComponent);
    const port = Number(u.port || 5432);
    if (user && password && dbname && u.hostname && !/[\0\r\n]/.test(user + password + dbname)) source = { host: u.hostname, port, user, password, dbname, sslmode: 'require' };
  } catch { /* unten */ }
  if (!source) throw new Error('Die Verbindungs-URL ist unvollständig. Sie braucht User, Passwort, Adresse und Datenbank; Sonderzeichen im Passwort als %40 usw. schreiben.');
  const { host, port } = source;
  if (host.startsWith('[')) throw new Error('Shipli erreicht nur IPv4-Adressen. Nimm eine Adresse mit IPv4 oder lade eine Datei hoch.');
  if (!/^[A-Za-z0-9._-]+$/.test(host)) throw new Error('Die Adresse in der Verbindungs-URL ist ungültig');
  if (!isIP(host) && (!host.includes('.') || /\.(internal|flycast|local)$/i.test(host))) {
    throw new Error('Diese Adresse gilt nur im Netz des Anbieters. Nimm die öffentliche URL (Railway: DATABASE_PUBLIC_URL, Render: External Database URL) oder lade eine Datei hoch.');
  }
  if (/-pooler\./i.test(host) || (port === 6543 && /\.supabase\.(co|com)$/i.test(host))) {
    throw new Error('Diese URL geht über einen Pooler, damit geht kein Export. Nimm bei Neon die URL ohne „-pooler“, bei Supabase den „Session pooler“ (Port 5432).');
  }
  const mode = query.get('sslmode') ?? '';
  // ohne Angabe verschlüsselt: libpq fiele sonst still auf Klartext zurück, und die Daten gehen durchs Internet
  if (['disable', 'allow', 'prefer'].includes(mode)) source.sslmode = mode;
  if (mode.startsWith('verify-')) source.sslmode = 'verify-full';
  const binding = query.get('channel_binding') ?? '';
  if (['disable', 'prefer', 'require'].includes(binding)) source.channel_binding = binding;
  return source;
}

/** Datenbank und WAL teilen sich das Volume (max_wal_size: ein Viertel, src/databases.ts), dazu die eingebauten Datenbanken. */
export const loadLimitMib = (sizeMib: number) => Math.floor(sizeMib * 0.6);

export type LoadInput = {
  name: string; // des Jobs; zwei Teile weniger ergeben das Projekt (projectOfPod)
  sizeMib: number;
  replace: boolean; // sonst scheitert der Import, wenn etwas in der Datenbank liegt
  from: { token: string } | { secret: string }; // Datei in Stücken, oder Secret mit der Quelle (JSON von parseSource)
};

/** Job, der einspielt, und die NetworkPolicy, die Shipli mit der Datei zu ihm lässt. */
export function loadManifests(user: string, project: string, { name, sizeMib, replace, from }: LoadInput): [KubernetesObject, V1Job] {
  const namespace = namespaceOf(user);
  const secret = (key: string) => ({ valueFrom: { secretKeyRef: { name: `${dbOf(project)}-app`, key } } });
  const meta = { labels: { ...labels(user), [LOAD_LABEL]: project } };
  return [
    {
      apiVersion: 'networking.k8s.io/v1',
      kind: 'NetworkPolicy',
      metadata: { name: 'shipli-db-load', namespace, labels: labels(user) },
      spec: {
        podSelector: { matchExpressions: [{ key: LOAD_LABEL, operator: 'Exists' }] },
        policyTypes: ['Ingress'],
        ingress: [{
          _from: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'shipli-system' } }, podSelector: { matchLabels: { app: 'shipli' } } }],
          ports: [{ protocol: 'TCP', port: LOAD_PORT }],
        }],
      },
    } as KubernetesObject,
    {
      apiVersion: 'batch/v1',
      kind: 'Job',
      metadata: { name, namespace, ...meta },
      spec: {
        backoffLimit: 0,
        // der Job hört eine Minute vorher selbst auf: danach löscht Kubernetes den Pod samt dem Ergebnis
        activeDeadlineSeconds: LOAD_SECONDS,
        ttlSecondsAfterFinished: RESULT_SECONDS,
        template: {
          metadata: meta,
          spec: {
            restartPolicy: 'Never',
            automountServiceAccountToken: false,
            securityContext: { runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } },
            // dort liegt das Image schon
            affinity: { podAffinity: { preferredDuringSchedulingIgnoredDuringExecution: [{ weight: 100, podAffinityTerm: { topologyKey: 'kubernetes.io/hostname', labelSelector: { matchLabels: { 'cnpg.io/cluster': dbOf(project) } } } }] } },
            containers: [{
              name: 'load',
              image: DB_IMAGE,
              command: ['python3', '-c', LOADER],
              env: [
                'token' in from ? { name: 'LOAD_TOKEN', value: from.token } : { name: 'LOAD_SOURCE', valueFrom: { secretKeyRef: { name: from.secret, key: 'source' } } },
                { name: 'REPLACE', value: replace ? '1' : '' },
                { name: 'DB_LIMIT', value: String(loadLimitMib(sizeMib) * 2 ** 20) },
                { name: 'FILE_LIMIT', value: String(sizeMib * 2 ** 20) },
                { name: 'SECONDS_LEFT', value: String(LOAD_SECONDS - 60) },
                { name: 'PGHOST', value: `${dbOf(project)}-rw` },
                { name: 'PGUSER', ...secret('username') },
                { name: 'PGDATABASE', ...secret('dbname') },
                { name: 'PGPASSWORD', ...secret('password') },
              ],
              resources: { limits: { memory: `${LOAD_MEMORY}Mi` } },
              securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } },
            }],
          },
        },
      },
    },
  ];
}

export type LoadResult = { ok: boolean; code: string; text: string; bytes: number; notes: string[] };

/** Ergebnis des Jobs (Termination-Message). Darin steht Text aus der Datei des Users: Längen begrenzen, nichts voraussetzen. */
export function readResult(message: string | undefined): LoadResult | undefined {
  try {
    const r = JSON.parse(message ?? '') as Record<string, unknown>;
    // Nullzeichen nimmt Postgres nicht an
    const text = (v: unknown, max: number) => (typeof v === 'string' ? v.replaceAll('\0', '').slice(0, max) : '');
    return {
      ok: r.ok === true,
      code: text(r.code, 20),
      text: text(r.text, 400),
      bytes: Number.isSafeInteger(r.bytes) ? Math.max(0, r.bytes as number) : 0,
      notes: Array.isArray(r.notes) ? r.notes.slice(0, 15).map((n) => text(n, 80)) : [],
    };
  } catch {
    return undefined;
  }
}

/** Aus dem Ergebnis eines gescheiterten Imports ein Satz für den User. */
export function loadError({ code, text }: Pick<LoadResult, 'code' | 'text'>, sizeMib: number): Error {
  const mb = (mib: number) => `${mib.toLocaleString('de-CH')} MB`;
  switch (code) {
    case 'upload': return new Error('Das Hochladen brach ab. Lass die Seite offen, bis die ganze Datei oben ist.');
    case 'file_size': return new Error(`Die Datei ist grösser als die Datenbank (${mb(sizeMib)}). Leg die Datenbank grösser an.`);
    case 'db_size': return new Error(`Der Platz reicht nicht: alte und neue Daten zusammen dürfen während des Imports höchstens ${mb(loadLimitMib(sizeMib))} brauchen, der Rest gehört dem Protokoll von Postgres. Leg die Datenbank neu und grösser an.`);
    case 'time': return new Error('Der Import dauerte länger als zwei Stunden und wurde abgebrochen.');
    case 'memory': return new Error('Der Import brauchte mehr RAM, als er hat, zum Beispiel für eine sehr lange Zeile. Exportiere im Custom-Format (pg_dump --format=custom).');
    case 'stopped': return new Error('Der Server hat den Import beendet, zum Beispiel für ein Update. Versuch es nochmals.');
    case 'unknown': return new Error('Die Datenbank antwortete am Schluss nicht mehr. Entweder ist alles neu oder alles wie vorher: schau in deiner App nach, bevor du es nochmals versuchst.');
    case 'truncated': return new Error('Die Datei hört mittendrin auf oder ist beschädigt. Exportiere sie nochmals.');
    case 'empty_file': return new Error('Die Datei ist leer');
    case 'utf16': return new Error('Die Datei ist in UTF-16, das macht die PowerShell mit „>“. Exportiere mit pg_dump --file=dump.sql.');
    case 'zip': return new Error('Das ist eine Zip-Datei. Entpacke sie zuerst.');
    case 'mysql': return new Error('Das ist ein Dump von MySQL oder MariaDB, Shipli hat nur Postgres.');
    case 'cluster': return new Error('Das ist ein Dump des ganzen Servers (pg_dumpall). Exportiere nur deine Datenbank mit pg_dump.');
    case 'format': return new Error('Dieses Format kennt Shipli nicht. Es gehen .sql, .sql.gz und das Custom-Format von pg_dump (.dump).');
    case 'archive': return /unsupported version/.test(text)
      ? new Error('Die Datei stammt von einem neueren pg_dump, als Shipli es kennt. Exportiere sie als SQL (pg_dump --format=plain).')
      : new Error(`pg_restore kann die Datei nicht lesen: ${text}`);
    case 'source': return sourceError(text);
    case 'sql': return sqlError(text);
    default: return new Error('Der Import ist gescheitert. Versuch es nochmals oder frag den Admin.');
  }
}

function sourceError(text: string): Error {
  if (/password authentication failed|no password supplied|SASL|role .* does not exist|Tenant or user not found/i.test(text)) return new Error('Die andere Datenbank lehnt User oder Passwort ab');
  if (/could not translate host name/.test(text)) return new Error('Die Adresse der anderen Datenbank gibt es nicht');
  if (/does not support SSL/.test(text)) return new Error('Die andere Datenbank kann keine Verschlüsselung. Häng ?sslmode=disable an die URL, dann gehen die Daten unverschlüsselt durchs Internet, oder lade eine Datei hoch.');
  if (/certificate/i.test(text)) return new Error('Das Zertifikat der anderen Datenbank lässt sich nicht prüfen. Nimm sslmode=require statt verify-full, wenn du dem Weg dorthin traust.');
  if (/timeout|timed out|refused|unreachable|No route/i.test(text)) return new Error('Die andere Datenbank ist nicht erreichbar. Sie muss aus dem Internet über IPv4 offen sein, private Netze sperrt Shipli. Bei Supabase geht nur der „Session pooler“.');
  if (/server version mismatch/.test(text)) return new Error('Die andere Datenbank läuft mit einer neueren Version als Postgres 18. Lade eine SQL-Datei hoch.');
  if (/permission denied/.test(text)) return new Error(`Dem User der anderen Datenbank fehlen Rechte zum Exportieren: ${text}`);
  return new Error(`Der Export der anderen Datenbank ist gescheitert: ${text}`);
}

function sqlError(text: string): Error {
  if (text.includes('shipli_not_empty')) return new Error('Die Datenbank ist nicht leer. Der Import ersetzt alles darin: bestätige das mit dem Namen des Projekts.');
  if (text.includes('shipli_commit')) return new Error('Die Datei enthält mittendrin ein COMMIT. Shipli spielt alles auf einmal ein, damit bei einem Fehler nichts verloren geht: nimm BEGIN und COMMIT heraus oder exportiere mit pg_dump.');
  if (text.includes('read-only transaction')) return new Error('Die Datei enthält mittendrin ein ROLLBACK. Nimm es heraus oder exportiere mit pg_dump.');
  if (text.includes('backslash commands')) return new Error('Die Datei enthält psql-Befehle (\\connect, \\copy, \\i …), die gehen hier nicht. Exportiere mit pg_dump.');
  if (text.includes('lock timeout')) return new Error('Deine App benutzt die Datenbank gerade. Stoppe die App und versuch es nochmals.');
  if (/No space left|could not extend/.test(text)) return new Error('Der Platz der Datenbank reicht nicht. Leg sie grösser an.');
  const extension = /extension "([^"]+)" is not available/.exec(text) ?? /permission denied to create extension "([^"]+)"/.exec(text);
  if (extension) return new Error(`Die Datei braucht die Postgres-Extension ${extension[1]}, die gibt es in Shipli nicht. Exportiere ohne die Tabellen, die sie brauchen.`);
  const type = /type "(?:[^"]+\.)?(geometry|geography|vector|halfvec)" does not exist/.exec(text);
  if (type) return new Error(`Die Datei braucht den Typ ${type[1]}, aber die Extension dazu fehlt im Export. Exportiere die ganze Datenbank statt nur ein Schema.`);
  const foreign = /(?:schema|role) "(auth|storage|realtime|vault|graphql|supabase_\w+|anon|authenticated|authenticator|service_role)" does not exist/.exec(text)
    ?? /permission denied to create event trigger "([^"]+)"/.exec(text);
  if (foreign) return new Error(`Der Dump hängt an ${foreign[1]}, das gibt es nur bei Supabase. Shipli übernimmt nur deine eigenen Tabellen: entferne vor dem Export Fremdschlüssel und Policies, die darauf zeigen, und exportiere mit pg_dump --schema=public.`);
  return new Error(`Postgres hat die Daten abgelehnt: ${text}`);
}
