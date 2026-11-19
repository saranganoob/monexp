// Encrypted API (ENCRYPT_API=on): a "browser" made with Web Crypto – the same calls the Angular app uses –
// agrees a key with the server, then signs in and reads data through sealed calls only.
// Uses its own "monexp_test_crypto" database (your real data is never touched).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import request from 'supertest';

process.env.JWT_SECRET ||= 'test-secret-test-secret-test-secret-123';
const { config } = await import('../src/config.js');
config.jwtSecret = process.env.JWT_SECRET;
config.encryptApi = true;
const { createApp } = await import('../src/app.js');
const { User } = await import('../src/models/index.js');

const TEST_DB = (process.env.MONGODB_URI_TEST || 'mongodb://localhost:27017/monexp_test') + '_crypto';
const app = createApp();
const agent = request.agent(app);
const { subtle } = globalThis.crypto;
const b64 = (buf) => Buffer.from(buf).toString('base64');
const fromB64 = (s) => new Uint8Array(Buffer.from(s, 'base64'));
const randomPath = () => '/api/Q' + Array.from({ length: 12 }, () => 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'[Math.floor(Math.random() * 56)]).join('') + '7';

/** What the browser does: ECDH P-256 key pair → shared secret → HKDF-SHA256 → AES-256-GCM key. */
async function browserHandshake() {
  const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const pub = b64(await subtle.exportKey('raw', pair.publicKey));
  const res = await agent.post('/api/crypto/handshake').send({ pub });
  assert.equal(res.status, 200);
  const serverPub = await subtle.importKey('raw', fromB64(res.body.pub), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const bits = await subtle.deriveBits({ name: 'ECDH', public: serverPub }, pair.privateKey, 256);
  const ikm = await subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
  const key = await subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: fromB64(res.body.salt), info: new TextEncoder().encode('monexp-api-v1') },
    ikm, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  return { key, kid: res.body.kid };
}

async function sealIt(s, obj) {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const d = await subtle.encrypt({ name: 'AES-GCM', iv }, s.key, new TextEncoder().encode(JSON.stringify(obj)));
  return { k: s.kid, iv: b64(iv), d: b64(d) };
}
async function openIt(s, env) {
  const plain = await subtle.decrypt({ name: 'AES-GCM', iv: fromB64(env.iv) }, s.key, fromB64(env.d));
  return JSON.parse(new TextDecoder().decode(plain));
}
/** One sealed call, the way the app makes it. */
async function call(s, m, u, b) {
  const res = await agent.post(randomPath()).send(await sealIt(s, { m, u, b, t: Date.now() }));
  return { status: res.status, body: res.body.d ? await openIt(s, res.body) : res.body, raw: res.body };
}

before(async () => {
  await mongoose.connect(TEST_DB);
  assert.match(mongoose.connection.name, /_test_crypto$/);
  await mongoose.connection.dropDatabase();
  await User.create({ email: 'crypto@example.com', passwordHash: await bcrypt.hash('crypto-pass-1', 4) });
});
after(async () => {
  config.encryptApi = false;
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

test('with ENCRYPT_API on, everything goes through sealed calls to random addresses', async () => {
  assert.deepEqual((await agent.get('/api/crypto')).body, { enabled: true });
  // Plain calls are refused – a request copied from the Network tab doesn't work.
  assert.equal((await agent.post('/api/auth/login').send({ identifier: 'crypto@example.com', password: 'crypto-pass-1' })).status, 403);

  const s = await browserHandshake();
  const login = await call(s, 'POST', '/api/auth/login', { identifier: 'crypto@example.com', password: 'crypto-pass-1' });
  assert.equal(login.status, 200);
  assert.equal(login.body.email, 'crypto@example.com');
  assert.ok(login.raw.iv && login.raw.d && !login.raw.email, 'the answer on the wire is scrambled');

  // A real route that's 12 letters long (installments) still works – it can't be mistaken for a random address.
  assert.equal((await call(s, 'GET', '/api/installments?at=2026-11', null)).status, 200);
  // Signed in (the cookie works as before); a missing month answers 200 with exists: false – sealed too.
  const month = await call(s, 'GET', '/api/months/2026-11', null);
  assert.deepEqual([month.status, month.body.exists], [200, false]);
  // Errors are sealed as well.
  const bad = await call(s, 'PATCH', '/api/auth/prefs', { theme: 'pink' });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /Theme/);

  // A wrong or tampered package is refused; an unknown key asks the app to renew it.
  const env = await sealIt(s, { m: 'GET', u: '/api/auth/me', t: Date.now() });
  assert.equal((await agent.post(randomPath()).send({ ...env, d: env.d.slice(0, -4) + 'AAAA' })).status, 400);
  assert.equal((await agent.post(randomPath()).send({ ...env, k: 'nope' })).status, 428);
  // An old copy can't be replayed later.
  assert.equal((await agent.post(randomPath()).send(await sealIt(s, { m: 'GET', u: '/api/auth/me', t: Date.now() - 10 * 60 * 1000 }))).status, 400);
});
