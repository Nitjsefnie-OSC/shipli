import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CHUNK_BYTES, uploadFile } from './import-upload.ts';

const file = new Blob([new Uint8Array(CHUNK_BYTES * 2 + 5)]);

test('Upload: Stücke der Reihe nach, was nicht ankam, kommt nochmals', async () => {
  const calls: [number, number, boolean][] = [];
  const answers = [undefined, 503, 200, 200, 502, 200];
  const sent: number[] = [];
  const ok = await uploadFile(file, async (part, offset, last) => {
    calls.push([offset, part.size, last]);
    const status = answers.shift();
    if (!status) throw new TypeError('kein Netz');
    return new Response(null, { status });
  }, (n) => sent.push(n), () => false, 1);
  assert.equal(ok, true);
  const [a, b, c] = [[0, CHUNK_BYTES, false], [CHUNK_BYTES, CHUNK_BYTES, false], [CHUNK_BYTES * 2, 5, true]];
  assert.deepEqual(calls, [a, a, a, b, c, c]);
  assert.deepEqual(sent, [CHUNK_BYTES, CHUNK_BYTES * 2, file.size]);
});

test('Upload: hört auf, wenn der Import vorbei ist oder ablehnt', async () => {
  let calls = 0;
  const send = async () => { calls++; return new Response(null, { status: calls > 1 ? 410 : 200 }); };
  assert.equal(await uploadFile(file, send, () => {}, () => false, 1), false);
  assert.equal(calls, 2);
  // der Pod antwortet nie mehr, aber der Stand sagt, dass es vorbei ist
  let ended = false;
  assert.equal(await uploadFile(file, async () => { ended = true; return new Response(null, { status: 503 }); }, () => {}, () => ended, 1), false);
});
