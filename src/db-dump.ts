// Datenbank als Datei herunterladen. Das Passwort kennt nur CloudNativePG, Shipli darf keine Secrets lesen: darum macht
// ein Job im Namespace des Users den Dump und gibt ihn genau einmal heraus, an den, der sein Token kennt. Shipli holt ihn
// über die Pod-IP und reicht ihn durch, gespeichert wird er nirgends. Lokal gegen k3d (npm run dev) geht das nicht, der
// Laptop erreicht keine Pod-IPs.
import { randomBytes } from 'node:crypto';
import { BatchV1Api, CoreV1Api, KubeConfig, KubernetesObjectApi, type KubernetesObject, type V1Job } from '@kubernetes/client-node';
import type { User } from './auth.ts';
import { DB_IMAGE, databaseState, getDatabase } from './databases.ts';
import { apply, dbOf, defaultPod, labels, namespaceOf, quotaShortfall } from './deploy.ts';
import { getLimits } from './limits.ts';
import { getProject } from './projects.ts';

export const DUMP_PORT = 8432;
const DUMP_MEMORY = 256; // MiB, zählt während des Downloads zum RAM des Users
const DUMP_LABEL = 'shipli/db-dump'; // nicht shipli/project: der Service der App wählt seine Pods danach aus
// Cloudflare gibt nach 100 s ohne Antwort auf
const START_MS = 80_000;

// Python, weil das Postgres-Image nichts anderes mitbringt, was HTTP spricht. Als Text, weil es dort mit python3 -c
// startet; darum ohne Backslash. TCPServer statt HTTPServer: der fragt beim Start das DNS nach dem eigenen Namen
export const DUMP_SERVER = `
import hmac, os, subprocess, sys
from http.server import BaseHTTPRequestHandler
from socketserver import TCPServer

TOKEN = ('Bearer ' + os.environ['DUMP_TOKEN']).encode()
END = bytes([13, 10])

class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    timeout = 10

    def start(self, status, header, value):
        self.send_response(status)
        self.send_header(header, value)
        self.send_header('Connection', 'close')
        self.end_headers()

    def do_GET(self):
        if not hmac.compare_digest(self.headers.get('Authorization', '').encode(), TOKEN):
            return self.start(403, 'Content-Length', '0')
        self.server.done = True
        self.connection.settimeout(300)  # so lange darf der Browser stocken, der Dump hält Sperren in der Datenbank
        errors = open(os.memfd_create('errors'), 'w+b')
        # gzip:1 ist doppelt so schnell wie gzip:6 und kaum grösser; die CPU-Grenze des Users bremst
        dump = subprocess.Popen(['pg_dump', '--no-owner', '--no-acl', '--compress=gzip:1'], stdout=subprocess.PIPE, stderr=errors)
        try:
            chunk = dump.stdout.read1(65536)
            if not chunk:
                dump.wait()
                errors.seek(0)
                text = errors.read()[-2000:]
                self.start(500, 'Content-Length', str(len(text)))
                return self.wfile.write(text)
            self.start(200, 'Transfer-Encoding', 'chunked')
            while chunk:
                self.wfile.write(b'%x' % len(chunk) + END + chunk + END)
                chunk = dump.stdout.read1(65536)
            # sonst fehlt der Schluss, und der Browser meldet einen abgebrochenen Download statt einer halben Datei
            if dump.wait() == 0:
                self.wfile.write(b'0' + END + END)
        finally:
            dump.kill()

TCPServer.allow_reuse_address = True
server = TCPServer(('', ${DUMP_PORT}), Handler)
server.done = False
server.timeout = 120
server.handle_timeout = sys.exit  # niemand holt ihn ab
while not server.done:
    server.handle_request()
`;

/** Job für einen Download und die NetworkPolicy, die Shipli zu ihm lässt. */
export function dumpManifests(user: string, project: string, token: string): [KubernetesObject, V1Job] {
  const namespace = namespaceOf(user);
  const secret = (key: string) => ({ valueFrom: { secretKeyRef: { name: `${dbOf(project)}-app`, key } } });
  const meta = { labels: { ...labels(user), [DUMP_LABEL]: project } };
  return [
    {
      apiVersion: 'networking.k8s.io/v1',
      kind: 'NetworkPolicy',
      metadata: { name: 'shipli-db-dump', namespace, labels: labels(user) },
      spec: {
        podSelector: { matchExpressions: [{ key: DUMP_LABEL, operator: 'Exists' }] },
        policyTypes: ['Ingress'],
        ingress: [{
          _from: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'shipli-system' } }, podSelector: { matchLabels: { app: 'shipli' } } }],
          ports: [{ protocol: 'TCP', port: DUMP_PORT }],
        }],
      },
    } as KubernetesObject,
    {
      apiVersion: 'batch/v1',
      kind: 'Job',
      // fester Name: pro Projekt läuft nur ein Download. Endet wie die anderen Pods auf zwei Teile (projectOfPod)
      metadata: { name: `${project}-dump`, namespace, ...meta },
      spec: {
        backoffLimit: 0,
        activeDeadlineSeconds: 3600,
        ttlSecondsAfterFinished: 0,
        template: {
          metadata: meta,
          spec: {
            restartPolicy: 'Never',
            automountServiceAccountToken: false,
            securityContext: { runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } },
            // dort liegt das Image schon, sonst reichen START_MS beim ersten Mal knapp nicht
            affinity: { podAffinity: { preferredDuringSchedulingIgnoredDuringExecution: [{ weight: 100, podAffinityTerm: { topologyKey: 'kubernetes.io/hostname', labelSelector: { matchLabels: { 'cnpg.io/cluster': dbOf(project) } } } }] } },
            containers: [{
              name: 'dump',
              image: DB_IMAGE,
              command: ['python3', '-c', DUMP_SERVER],
              env: [
                { name: 'DUMP_TOKEN', value: token },
                { name: 'PGHOST', value: `${dbOf(project)}-rw` },
                { name: 'PGUSER', ...secret('username') },
                { name: 'PGDATABASE', ...secret('dbname') },
                { name: 'PGPASSWORD', ...secret('password') },
              ],
              resources: { limits: { memory: `${DUMP_MEMORY}Mi` } },
              securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } },
            }],
          },
        },
      },
    },
  ];
}

/** Dump der Datenbank als Strom; signal: der Browser hat abgebrochen. */
export async function dumpDatabase(user: User, projectId: number, signal: AbortSignal): Promise<{ file: string; body: ReadableStream }> {
  const project = await getProject(user.id, projectId);
  if (!project) throw new Error('Projekt nicht gefunden');
  if (!await getDatabase(user.id, projectId)) throw new Error('Dieses Projekt hat keine Datenbank');
  if (!(await databaseState(user.name, project.name))?.ready) throw new Error('Die Datenbank läuft gerade nicht. Versuch es später nochmals.');

  const kc = new KubeConfig();
  kc.loadFromDefault();
  const core = kc.makeApiClient(CoreV1Api);
  const namespace = namespaceOf(user.name);
  // vorher prüfen: sonst nimmt Kubernetes den Job an, und sein Pod kommt nie
  const limits = await getLimits(user.id);
  const quota = await core.readNamespacedResourceQuota({ name: 'shipli-default', namespace }).catch(() => undefined);
  if (quotaShortfall(user.name, limits, quota?.status, { ...defaultPod(user.name, limits), 'limits.memory': `${DUMP_MEMORY}Mi` })) {
    throw new Error(`Der Download braucht kurz ${DUMP_MEMORY} MiB RAM und etwas CPU aus deiner Grenze, so viel ist nicht frei. Stoppe etwas, oder frag den Admin nach mehr.`);
  }

  const token = randomBytes(32).toString('hex');
  const [policy, manifest] = dumpManifests(user.name, project.name, token);
  await apply(KubernetesObjectApi.makeApiClient(kc), policy);
  const job = await kc.makeApiClient(BatchV1Api).createNamespacedJob({ namespace, body: manifest }).catch((err) => {
    if ((err as { code?: number }).code === 409) throw new Error('Für diese Datenbank läuft schon ein Download. Nach einem Abbruch geht es in zwei Minuten wieder.');
    throw err;
  });

  // ohne Token antwortet der Pod mit 403: dann läuft er, und die NetworkPolicy ist auf seinem Node angekommen
  const labelSelector = `batch.kubernetes.io/controller-uid=${job.metadata!.uid}`;
  const until = Date.now() + START_MS;
  let url = '';
  while (!url || (await fetch(url, { signal: AbortSignal.timeout(2000) }).catch(() => undefined))?.status !== 403) {
    if (signal.aborted || Date.now() > until) throw new Error('Der Download ist nicht rechtzeitig gestartet. Versuch es in zwei Minuten nochmals.');
    await new Promise((r) => setTimeout(r, 500));
    const ip = (await core.listNamespacedPod({ namespace, labelSelector })).items[0]?.status?.podIP;
    if (ip) url = `http://${ip}:${DUMP_PORT}/`;
  }
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal });
  if (!res.ok || !res.body) throw new Error(`Der Dump ist gescheitert: ${(await res.text()).trim().slice(-500)}`);
  return { file: `${project.name}-${new Date().toISOString().slice(0, 10)}.sql.gz`, body: res.body };
}
