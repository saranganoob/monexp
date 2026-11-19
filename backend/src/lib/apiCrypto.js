// Encrypted API (switch: ENCRYPT_API=on – meant for the live site; off on your Mac unless you turn it on).
//
// When on, the browser and the server agree on a fresh AES-256 key per browser tab (ECDH P-256 + HKDF-SHA256 –
// the key itself never travels over the network). Every API call is then one POST to a random address,
// e.g. /api/k7Q2xP9mZ4aBc3, with a scrambled body { k, iv, d }; inside is the real call { m, u, b, t }.
// The server opens it, runs the normal route, and seals the answer the same way. Plain /api calls are refused,
// so a request copied from the Network tab is useless without the tab's key.
//
// This hides data and API names from anyone looking at the Network tab. HTTPS already protects the traffic;
// this is extra privacy on top, not a replacement for it.
import crypto from 'node:crypto';
import { config } from '../config.js';

const INFO = Buffer.from('monexp-api-v1');
const KEY_TTL_MS = 12 * 60 * 60 * 1000; // a tab's key lasts 12 hours, then it quietly makes a new one
const MAX_KEYS = 5000;
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000; // a sealed request older than this is refused (no replaying old copies)
/**
 * The random address an encrypted call goes to: 14 letters and digits with at least one capital and one digit,
 * so it can never look like a real route (those are lowercase words, e.g. /api/installments).
 */
export const SEALED_PATH = /^\/api\/(?=[A-Za-z0-9]*[A-Z])(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{14}$/;

const keys = new Map(); // kid → { key, expires }

function prune() {
  const now = Date.now();
  for (const [kid, k] of keys) if (k.expires < now) keys.delete(kid);
  while (keys.size > MAX_KEYS) keys.delete(keys.keys().next().value); // oldest first
}

/** The browser's public key in, the server's public key + a key id out; both sides now share an AES key. */
export function handshake(clientPublicKeyB64) {
  const clientPub = Buffer.from(String(clientPublicKeyB64 || ''), 'base64');
  if (clientPub.length !== 65) throw new Error('bad public key');
  const ecdh = crypto.createECDH('prime256v1');
  const serverPub = ecdh.generateKeys();
  const secret = ecdh.computeSecret(clientPub);
  const salt = crypto.randomBytes(16);
  const key = Buffer.from(crypto.hkdfSync('sha256', secret, salt, INFO, 32));
  const kid = crypto.randomBytes(16).toString('base64url');
  prune();
  keys.set(kid, { key, expires: Date.now() + KEY_TTL_MS });
  return { pub: serverPub.toString('base64'), salt: salt.toString('base64'), kid };
}

/** AES-256-GCM. The auth tag is the last 16 bytes of d (as the browser's Web Crypto writes it). */
export function seal(key, obj) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return { iv: iv.toString('base64'), d: data.toString('base64') };
}

export function open(key, env) {
  const iv = Buffer.from(String(env?.iv || ''), 'base64');
  const data = Buffer.from(String(env?.d || ''), 'base64');
  if (iv.length !== 12 || data.length < 17) throw new Error('bad envelope');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(data.subarray(data.length - 16));
  const plain = Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]);
  return JSON.parse(plain.toString('utf8'));
}

// Only these work without encryption while it's on: the switch check, the key exchange and the health check.
const PLAIN_OK = new Set(['/api/crypto', '/api/crypto/handshake', '/api/health']);

/**
 * Express middleware (mounted before the routes). With encryption off it does nothing.
 * With it on: opens sealed calls and turns them back into the normal request (so every route, the sign-in
 * limit and the login check work as before), seals every JSON answer, and refuses plain /api calls.
 */
export function apiCrypto(req, res, next) {
  if (!config.encryptApi || !req.path.startsWith('/api')) return next();
  if (PLAIN_OK.has(req.path)) return next();
  if (!(req.method === 'POST' && SEALED_PATH.test(req.path))) {
    return res.status(403).json({ error: 'This server only accepts encrypted requests.' });
  }
  const entry = keys.get(String(req.body?.k || ''));
  if (!entry || entry.expires < Date.now()) {
    // The server restarted or the key is old: the app makes a new key and sends the call again.
    return res.status(428).json({ error: 'The secure connection needs to be renewed.', renewKey: true });
  }
  let inner;
  try {
    inner = open(entry.key, req.body);
  } catch {
    return res.status(400).json({ error: 'This request couldn’t be read.' });
  }
  const method = String(inner?.m || '').toUpperCase();
  const url = String(inner?.u || '');
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method) || !url.startsWith('/api/') || SEALED_PATH.test(url.split('?')[0])) {
    return res.status(400).json({ error: 'This request couldn’t be read.' });
  }
  if (!Number.isFinite(inner.t) || Math.abs(Date.now() - inner.t) > MAX_CLOCK_SKEW_MS) {
    return res.status(400).json({ error: 'This request is too old – please try again.' });
  }

  // From here on it's the real request.
  req.method = method;
  req.url = url;
  req.originalUrl = url;
  req.body = inner.b ?? {};
  res.locals.seal = (obj) => seal(entry.key, obj);
  const json = res.json.bind(res);
  res.json = (obj) => json(seal(entry.key, obj));
  next();
}
