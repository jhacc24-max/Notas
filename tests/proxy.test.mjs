// Pruebas del proxy server/worker.js (sin red: el proveedor de IA se simula). Corre con: node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../server/worker.js';

const ORIGIN = 'https://jhacc24-max.github.io';
const TOKEN = 'x'.repeat(40);
const ENV = { OPENAI_API_KEY: 'sk-prueba', APP_TOKEN: TOKEN, ALLOWED_ORIGIN: ORIGIN };

let upstreamCalls = 0;
globalThis.fetch = async () => { upstreamCalls++; return new Response(JSON.stringify({ text: 'hola' }), { status: 200 }); };

const audio = () => { const f = new FormData(); f.append('file', new Blob([new Uint8Array(100)], { type: 'audio/webm' }), 'nota.webm'); return f; };
const req = (headers = {}, method = 'POST') => new Request('https://proxy.example/', { method, headers, body: method === 'POST' ? audio() : undefined });
const call = async (env, headers, method) => { const before = upstreamCalls; const res = await worker.fetch(req(headers, method), env); return { res, gasto: upstreamCalls - before }; };
const ok = { Origin: ORIGIN, Authorization: `Bearer ${TOKEN}` };

test('uso normal: origen y token correctos → transcribe', async () => {
  const { res, gasto } = await call(ENV, ok);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { text: 'hola' });
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  assert.equal(gasto, 1);
});

test('preflight CORS del origen permitido → 204', async () => {
  const { res, gasto } = await call(ENV, { Origin: ORIGIN }, 'OPTIONS');
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  assert.equal(gasto, 0);
});

test('varios orígenes separados por coma', async () => {
  const env = { ...ENV, ALLOWED_ORIGIN: `${ORIGIN}/, http://localhost:8181` };
  assert.equal((await call(env, ok)).res.status, 200);
  assert.equal((await call(env, { ...ok, Origin: 'http://localhost:8181' })).res.status, 200);
});

test('ATAQUE: sin APP_TOKEN configurado → rechaza todo (falla cerrado)', async () => {
  const { APP_TOKEN, ...sinToken } = ENV;
  for (const h of [{}, { Origin: ORIGIN }, ok, { Origin: ORIGIN, Authorization: 'Bearer ' }]) {
    const { res, gasto } = await call(sinToken, h);
    assert.equal(res.status, 500); assert.equal(gasto, 0);
  }
});

test('ATAQUE: APP_TOKEN corto o vacío → rechaza todo', async () => {
  for (const t of ['', 'corto123']) {
    const { res, gasto } = await call({ ...ENV, APP_TOKEN: t }, { Origin: ORIGIN, Authorization: `Bearer ${t}` });
    assert.equal(res.status, 500); assert.equal(gasto, 0);
  }
});

test('ATAQUE: sin ALLOWED_ORIGIN o con "*" → rechaza todo', async () => {
  const { ALLOWED_ORIGIN, ...sinOrigen } = ENV;
  for (const env of [sinOrigen, { ...ENV, ALLOWED_ORIGIN: '*' }, { ...ENV, ALLOWED_ORIGIN: `${ORIGIN},*` }, { ...ENV, ALLOWED_ORIGIN: 'https://*.github.io' }]) {
    const { res, gasto } = await call(env, ok);
    assert.equal(res.status, 500); assert.equal(gasto, 0);
  }
});

test('ATAQUE: sin OPENAI_API_KEY → 500 sin llamar al proveedor', async () => {
  const { OPENAI_API_KEY, ...sinClave } = ENV;
  const { res, gasto } = await call(sinClave, ok);
  assert.equal(res.status, 500); assert.equal(gasto, 0);
});

test('ATAQUE: pedido sin cabecera Origin (curl, script) → 403 aunque traiga token', async () => {
  const { res, gasto } = await call(ENV, { Authorization: `Bearer ${TOKEN}` });
  assert.equal(res.status, 403); assert.equal(gasto, 0);
});

test('ATAQUE: otro origen o parecido → 403 y sin permiso CORS', async () => {
  for (const o of ['https://malo.example', 'https://jhacc24-max.github.io.malo.example', 'http://jhacc24-max.github.io', 'null']) {
    const { res, gasto } = await call(ENV, { ...ok, Origin: o });
    assert.equal(res.status, 403); assert.equal(gasto, 0);
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), null);
  }
  const pre = await call(ENV, { Origin: 'https://malo.example' }, 'OPTIONS');
  assert.equal(pre.res.status, 403);
});

test('ATAQUE: origen correcto pero token falso, ausente o mal formado → 401', async () => {
  for (const a of [undefined, '', 'Bearer', 'Bearer ', `Bearer ${TOKEN}x`, `bearer ${TOKEN}`, TOKEN, 'Bearer otro-token-de-cuarenta-caracteres-xx']) {
    const h = { Origin: ORIGIN }; if (a !== undefined) h.Authorization = a;
    const { res, gasto } = await call(ENV, h);
    assert.equal(res.status, 401, String(a)); assert.equal(gasto, 0);
  }
});

test('límite de pedidos por IP (si está activado) → 429', async () => {
  const env = { ...ENV, RATE_LIMITER: { limit: async () => ({ success: false }) } };
  const { res, gasto } = await call(env, ok);
  assert.equal(res.status, 429); assert.equal(gasto, 0);
});

test('método distinto de POST → 405', async () => {
  const { res } = await call(ENV, ok, 'GET');
  assert.equal(res.status, 405);
});
