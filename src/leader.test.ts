import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { leadership } from './leader.ts';

const url = process.env.DATABASE_URL!;
const db = { skip: !url && 'DATABASE_URL fehlt' };

test('Nur eine Replika führt; fällt ihre Verbindung weg, übernimmt die andere', db, async () => {
  const [a, b] = [leadership(url), leadership(url)];
  assert.equal((await a.check()).leads, true);
  assert.equal((await a.check()).leads, true, 'die eigene Sperre zählt weiter');
  const second = await b.check();
  assert.deepEqual([second.leads, !!second.db], [false, true], 'nicht führen heisst nicht, dass die Datenbank fehlt');
  await a.end();
  // Postgres räumt die Sitzung einen Moment nach dem Schliessen ab
  let leads = false;
  for (let i = 0; i < 50 && !leads; i++) { ({ leads } = await b.check()); if (!leads) await new Promise((r) => setTimeout(r, 50)); }
  assert.equal(leads, true);
  await b.end();
});

test('Ein toter Node hält die Sperre nicht: Postgres prüft die Verbindung alle paar Sekunden', db, async () => {
  const a = leadership(url);
  const { db: conn } = await a.check();
  const rows = await conn!<{ name: string; reset_val: string; source: string }[]>`SELECT name, reset_val, source FROM pg_settings WHERE name LIKE 'tcp_keepalives%' ORDER BY name`;
  assert.deepEqual(rows.map((r) => [r.name, r.source]), [['tcp_keepalives_count', 'client'], ['tcp_keepalives_idle', 'client'], ['tcp_keepalives_interval', 'client']]);
  await a.end();
});

test('Hängt die Verbindung (Primary samt Node weg), wirft die Replika sie weg und verbindet neu', db, async () => {
  // Attrappe des Node-Ausfalls: der Proxy nimmt noch an, leitet aber nichts mehr weiter
  let frozen = false;
  const sockets: Socket[] = [];
  const target = new URL(url);
  const [host, port] = [target.hostname, Number(target.port || 5432)];
  const proxy = createServer((client) => {
    const server = connect(port, host);
    sockets.push(client, server);
    client.on('data', (d) => { if (!frozen) server.write(d); });
    server.on('data', (d) => { if (!frozen) client.write(d); });
    for (const [x, y] of [[client, server], [server, client]]) { x.on('error', () => {}); x.on('close', () => y.destroy()); }
  });
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
  target.port = String((proxy.address() as AddressInfo).port);
  const a = leadership(target.href, 300);
  assert.ok((await a.check()).db);
  frozen = true;
  const start = Date.now();
  assert.deepEqual(await a.check(), { leads: false });
  assert.ok(Date.now() - start < 2000);
  frozen = false;
  assert.ok((await a.check()).db, 'nächste Runde: neue Verbindung');
  await a.end();
  for (const s of sockets) s.destroy();
  proxy.close();
});
