import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { issueToken } from '../src/lib/auth.js';
import { freshDb, makeApp } from './helpers.js';

let fixture: Awaited<ReturnType<typeof freshDb>>;
let app: FastifyInstance;

beforeAll(async () => {
  fixture = await freshDb();
  app = await makeApp(fixture.db);
});
afterAll(async () => {
  await app?.close();
  await fixture?.drop();
});

const headers = (token: string) => ({ authorization: 'Bearer ' + token });
const post = (url: string, payload?: object, token?: string) =>
  app.inject({ method: 'POST', url, payload, headers: token ? headers(token) : undefined });
const refresh = (token: string) => post('/v1/auth/refresh', { refresh_token: token });
const me = (token: string) => app.inject({ url: '/v1/me', headers: headers(token) });
const password = 'a long test password';
const signup = async (email: string) => {
  const response = await post('/v1/auth/signup', { email, password });
  expect(response.statusCode).toBe(200);
  expect(response.headers['cache-control']).toBe('no-store');
  return response.json();
};

describe('refresh sessions', () => {
  it('stores only a hash, accepts one concurrent rotation and rejects replay and expiry', async () => {
    const initial = (await post('/v1/auth/device', {
      device_secret: randomBytes(32).toString('base64url'), platform: 'android',
    })).json();
    const stored = (await fixture.db.query('SELECT refresh_hash FROM auth_sessions WHERE user_id = $1', [initial.user_id])).rows[0];
    expect(stored.refresh_hash).toBe(createHash('sha256').update(initial.refresh_token).digest('hex'));
    const responses = await Promise.all([refresh(initial.refresh_token), refresh(initial.refresh_token)]);
    expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 401]);
    const renewed = responses.find((r) => r.statusCode === 200)!.json();
    expect(renewed.refresh_token).not.toBe(initial.refresh_token);
    expect(renewed.refresh_expires_at).toBe(initial.refresh_expires_at);
    expect((await me(renewed.access_token)).statusCode).toBe(200);
    expect((await refresh(initial.refresh_token)).json().error).toBe('invalid_refresh_token');
    await fixture.db.query("UPDATE auth_sessions SET expires_at = now() - interval '1 second' WHERE user_id = $1", [initial.user_id]);
    expect((await refresh(renewed.refresh_token)).statusCode).toBe(401);
    expect((await me(renewed.access_token)).statusCode).toBe(401);
  });

  it('revokes one browser session without revoking a separate login, then signs out everywhere', async () => {
    const email = 'sessions@example.test';
    const first = await signup(email);
    const other = (await post('/v1/auth/login', { email, password })).json();
    const legacy = await issueToken(first.user_id);
    expect((await me(legacy)).statusCode).toBe(200);
    expect((await post('/v1/auth/sign-out', undefined, first.access_token)).statusCode).toBe(200);
    expect((await refresh(first.refresh_token)).statusCode).toBe(401);
    expect((await me(first.access_token)).statusCode).toBe(401);
    expect((await me(other.access_token)).statusCode).toBe(200);
    expect((await post('/v1/auth/sign-out-everywhere', undefined, other.access_token)).statusCode).toBe(200);
    expect((await refresh(other.refresh_token)).statusCode).toBe(401);
    expect((await me(other.access_token)).statusCode).toBe(401);
    expect((await me(legacy)).statusCode).toBe(401);
    const audit = await fixture.db.query("SELECT action FROM audit_logs WHERE actor_id = $1 AND action LIKE 'auth.session%'", [first.user_id]);
    expect(audit.rows.map((row) => row.action).sort()).toEqual(['auth.session_revoked', 'auth.sessions_revoked']);
  });

  it('invalidates access and refresh tokens when the password changes', async () => {
    const email = 'password@example.test';
    const first = await signup(email);
    const second = (await post('/v1/auth/login', { email, password })).json();
    const nextPassword = 'the replacement password';
    expect((await post('/v1/me/password', { current_password: password, new_password: nextPassword }, first.access_token)).statusCode).toBe(200);
    expect((await refresh(first.refresh_token)).statusCode).toBe(401);
    expect((await refresh(second.refresh_token)).statusCode).toBe(401);
    expect((await me(second.access_token)).statusCode).toBe(401);
    expect((await post('/v1/auth/login', { email, password: nextPassword })).statusCode).toBe(200);
  });
});
