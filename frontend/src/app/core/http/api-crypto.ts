import { Injectable } from '@angular/core';
import { HttpErrorResponse, HttpEvent, HttpInterceptorFn, HttpParams, HttpRequest, HttpResponse, HttpHandlerFn } from '@angular/common/http';
import { inject } from '@angular/core';
import { Observable, catchError, from, of, switchMap, throwError } from 'rxjs';

/** A tab's AES key (agreed with the server) and its id. */
interface Session { key: CryptoKey; kid: string; }
export interface Sealed { k: string; iv: string; d: string; }

const LETTERS = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const b64 = (buf: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(buf as ArrayBuffer)));
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/**
 * Encrypted API (the server's ENCRYPT_API switch – on for the live site). When it's on, this tab and the
 * server agree a fresh AES-256-GCM key (ECDH P-256 + HKDF – the key never goes over the network), and every
 * API call becomes one POST to a random address, e.g. /api/k7Q2xP9mZ4aBc3, with a scrambled body.
 * When it's off (your Mac, normally), calls go out as usual.
 */
@Injectable({ providedIn: 'root' })
export class ApiCrypto {
  private session?: Promise<Session | null>;

  /** The key for this tab, or null when encryption is off. Made once, on the first API call. */
  ready(): Promise<Session | null> {
    this.session ??= this.start();
    return this.session;
  }

  /**
   * The server forgot the key (it restarted, or the key is old): make a new one. Calls that failed together
   * share one renewal – only the first replaces the key they all used.
   */
  async renew(used: Session): Promise<Session | null> {
    const current = await this.session;
    if (current && current !== used) return current; // someone already renewed it
    this.session = this.handshake();
    return this.session;
  }

  private async start(): Promise<Session | null> {
    try {
      const res = await fetch('/api/crypto', { credentials: 'same-origin' });
      if (!res.ok || !(await res.json()).enabled) return null;
    } catch {
      this.session = undefined; // offline – ask again on the next call
      return null;
    }
    return this.handshake();
  }

  private async handshake(): Promise<Session | null> {
    const { subtle } = crypto;
    const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
    const res = await fetch('/api/crypto/handshake', {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pub: b64(await subtle.exportKey('raw', pair.publicKey)) }),
    });
    if (!res.ok) throw new Error('Couldn’t set up a secure connection.');
    const s = await res.json() as { pub: string; salt: string; kid: string };
    const serverPub = await subtle.importKey('raw', fromB64(s.pub), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const bits = await subtle.deriveBits({ name: 'ECDH', public: serverPub }, pair.privateKey, 256);
    const ikm = await subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
    const key = await subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: fromB64(s.salt), info: new TextEncoder().encode('monexp-api-v1') },
      ikm, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
    );
    return { key, kid: s.kid };
  }

  /** The real call ({ method, url, body }) packed and scrambled. */
  async seal(s: Session, method: string, url: string, body: unknown): Promise<Sealed> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plain = new TextEncoder().encode(JSON.stringify({ m: method, u: url, b: body ?? null, t: Date.now() }));
    const d = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, s.key, plain);
    return { k: s.kid, iv: b64(iv), d: b64(d) };
  }

  async open<T>(s: Session, env: { iv: string; d: string }): Promise<T> {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(env.iv) }, s.key, fromB64(env.d));
    return JSON.parse(new TextDecoder().decode(plain)) as T;
  }

  /**
   * A new random address for every call: /api/ + 14 letters and digits, always with a capital and a digit
   * (the server's rule – so it never looks like a real route such as /api/installments).
   */
  randomPath(): string {
    const pick = Array.from(crypto.getRandomValues(new Uint8Array(14)), (n) => LETTERS[n % LETTERS.length]);
    const at = crypto.getRandomValues(new Uint8Array(2));
    pick[at[0] % 7] = 'ABCDEFGHJKLMNPQRSTUVWXYZ'[at[1] % 24]; // a capital in the first half
    pick[7 + (at[1] % 7)] = '23456789'[at[0] % 8]; // a digit in the second half
    return '/api/' + pick.join('');
  }
}

const isSealed = (x: unknown): x is { iv: string; d: string } => !!x && typeof x === 'object' && 'd' in x && 'iv' in x;

/**
 * Sends every /api call through ApiCrypto when encryption is on (it must be the last interceptor, so the
 * others still see the real address and the opened answers). Renews the key once if the server lost it.
 */
export const cryptoInterceptor: HttpInterceptorFn = (req, next) => {
  if (!req.url.startsWith('/api') || req.url.startsWith('/api/crypto')) return next(req);
  const api = inject(ApiCrypto);
  return from(api.ready()).pipe(switchMap((s) => (s ? sendSealed(api, s, req, next, true) : next(req))));
};

function sendSealed(api: ApiCrypto, s: Session, req: HttpRequest<unknown>, next: HttpHandlerFn, retry: boolean): Observable<HttpEvent<unknown>> {
  return from(api.seal(s, req.method, req.urlWithParams, req.body)).pipe(
    switchMap((env) => next(req.clone({ method: 'POST', url: api.randomPath(), params: new HttpParams(), body: env }))),
    switchMap((event) => (event instanceof HttpResponse && isSealed(event.body)
      ? from(api.open(s, event.body)).pipe(switchMap((body) => of(event.clone({ body, url: req.url }))))
      : of(event))),
    catchError((err) => {
      if (!(err instanceof HttpErrorResponse)) return throwError(() => err);
      if (err.status === 428 && retry) return from(api.renew(s)).pipe(switchMap((s2) => (s2 ? sendSealed(api, s2, req, next, false) : next(req))));
      if (!isSealed(err.error)) return throwError(() => err);
      return from(api.open(s, err.error)).pipe(switchMap((error) => throwError(() => new HttpErrorResponse({
        error, status: err.status, statusText: err.statusText, headers: err.headers, url: req.url,
      }))));
    }),
  );
}
