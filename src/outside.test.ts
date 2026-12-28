import { test } from 'node:test';
import assert from 'node:assert/strict';
import { translator } from './i18n.ts';
import { readProbes, testOutside, type Probe } from './outside.ts';

const de = translator('de');
const shut: Probe[] = [{ from: 'DE' }];
const open80: Probe[] = [{ from: 'DE', status: 301 }];
const login: Probe = { from: 'US', status: 307, trusted: true, location: '/login' };
const says = async (shipli: boolean, https: Probe[], http: Probe[]) => {
  const r = await testOutside('a.example.com', shipli, de, async (_, protocol) => (protocol === 'HTTPS' ? https : http));
  return `${r.ok ? '✓' : '✗'} ${r.text}`;
};

test('Test von aussen nennt den Port, der zu ist', async () => {
  assert.match(await says(true, shut, shut), /^✗ .*Port 80 und 443 sind zu/);
  assert.match(await says(true, shut, open80), /^✗ Von aussen ist Port 443 zu/);
  // Traefik antwortet mit seinem eigenen Zertifikat, solange es keines von Let's Encrypt gibt
  assert.match(await says(true, [{ ...login, trusted: false }], shut), /^✗ Von aussen ist Port 80 zu/);
  assert.match(await says(true, [{ ...login, trusted: false }], open80), /^✗ .*Zertifikat gilt noch nicht/);
  assert.match(await says(true, [login], shut), /^✗ .*nicht erneuern/);
});

test('Test von aussen: antwortet Shipli selbst, antwortet eine App', async () => {
  assert.equal(await says(true, [login, { ...login, from: 'FI' }], open80), '✓ a.example.com ist von aussen erreichbar (getestet aus US, FI)');
  // ein Messpunkt ohne Verbindung macht aus einer erreichbaren Seite keine unerreichbare
  assert.equal(await says(true, [{ from: 'BR' }, login], open80), '✓ a.example.com ist von aussen erreichbar (getestet aus US)');
  const page: Probe = { from: 'FI', status: 200, trusted: true, body: '<!doctype html>' };
  assert.match(await says(true, [page], open80), /^✗ .*nicht Shipli \(HTTP 200\)/);
  assert.match(await says(false, [page], open80), /^✓/);
  assert.match(await says(false, [{ ...page, status: 404 }], open80), /^✓/, 'die App darf auf / mit 404 antworten');
  assert.match(await says(false, [{ ...page, status: 404, body: '404 page not found\n' }], open80), /^✗ .*noch keine App/);
  assert.match(await says(false, [{ ...page, status: 502 }], open80), /^✗ .*Fehler 502/);
});

test('Antworten von Globalping: Ausfälle des Messpunkts zählen nicht', () => {
  const failed = (failureSource: string) => ({ probe: { country: 'BR' }, result: { status: 'failed', failureSource, statusCode: null, headers: {}, rawBody: null, tls: null } });
  assert.deepEqual(readProbes([failed('internal'), { probe: { country: 'BR' }, result: { status: 'offline' } }]), []);
  assert.deepEqual(readProbes([failed('target')]).map((p) => p.status), [undefined]);
  const [p] = readProbes([{ probe: { country: 'FI' }, result: { status: 'finished', statusCode: 307, headers: { location: '/login' }, rawBody: '', tls: { authorized: true } } }]);
  assert.deepEqual(p, { from: 'FI', status: 307, trusted: true, location: '/login', body: '' });
});
