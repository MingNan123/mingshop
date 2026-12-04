import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { randomInt } from 'node:crypto';
import type { APIContext } from 'astro';
import { onRequest } from './middleware';

// Native fetch supplies immutable response headers. The local server only
// creates inputs; all response policy is exercised through the real middleware.
const server = createServer((request, response) => {
  const policy = new URL(request.url!, 'http://127.0.0.1').searchParams.get('policy');
  response.writeHead(303, {
    'cache-control': 'no-store',
    'location': 'https://shop.example.test/clean-return',
    'x-frame-options': 'SAMEORIGIN',
    'x-content-type-options': 'fixture-unsafe',
    'strict-transport-security': 'max-age=0',
    'permissions-policy': 'geolocation=*',
    ...(policy ? { 'referrer-policy': policy } : {}),
  });
  response.end('local security fixture');
});
let origin: string;
beforeAll(async () => {
  // Use a real, legal high port rather than changing Undici's URL policy or
  // accepting a randomly assigned OS port from its blocked-port range.
  for (let attempt = 0; attempt < 20; attempt++) {
    const port = randomInt(20000, 49000);
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
      });
      origin = `http://127.0.0.1:${port}`;
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    }
  }
  throw new Error('No local security fixture port available');
});
afterAll(async () => {
  server.closeAllConnections();
  if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
});

async function throughMiddleware(response: Response) {
  // An unprotected, non-document API path needs no fixture authentication or DB.
  const url = new URL('https://shop.example.test/api/security-fixture');
  const context = { url, request: new Request(url), locals: {} } as APIContext;
  return onRequest(context, async () => response);
}

describe('real middleware response security headers', () => {
  for (const immutable of [false, true]) {
    it.each([
      { policy: '', expected: 'strict-origin-when-cross-origin', label: 'uses the default' },
      { policy: 'no-referrer', expected: 'no-referrer', label: 'preserves the stricter route policy' },
      { policy: 'unsafe-url', expected: 'strict-origin-when-cross-origin', label: 'overrides a weaker route policy' },
    ])(`${immutable ? 'native immutable' : 'mutable'} response $label`, async ({ policy, expected }) => {
      const headers = {
        'cache-control': 'no-store', 'x-frame-options': 'SAMEORIGIN',
        'location': 'https://shop.example.test/clean-return',
        'x-content-type-options': 'fixture-unsafe', 'strict-transport-security': 'max-age=0',
        'permissions-policy': 'geolocation=*', ...(policy ? { 'referrer-policy': policy } : {}),
      };
      const input = immutable
        ? await fetch(origin + '/?policy=' + encodeURIComponent(policy), { redirect: 'manual' })
        : new Response('local security fixture', { headers, status: 303 });
      if (immutable) expect(() => input.headers.set('fixture-proof', 'cannot-write')).toThrow(TypeError);
      const output = await throughMiddleware(input);
      if (immutable) expect(output).not.toBe(input);
      else expect(output).toBe(input);
      expect(output.status).toBe(303);
      expect(output.headers.get('location')).toBe('https://shop.example.test/clean-return');
      expect(output.headers.get('referrer-policy')).toBe(expected);
      expect(output.headers.get('x-frame-options')).toBe('DENY');
      expect(output.headers.get('x-content-type-options')).toBe('nosniff');
      expect(output.headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains');
      expect(output.headers.get('permissions-policy')).toBe('camera=(), microphone=(), geolocation=()');
      expect(output.headers.get('cache-control')).toBe('no-store');
      expect(await output.text()).toBe('local security fixture');
    });
  }
});
