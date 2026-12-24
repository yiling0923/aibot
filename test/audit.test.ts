import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createPool, type Pool } from '../src/db/pool';
import { migrate } from '../src/db/migrate';
import { seed, DEMO_ADMIN, DEMO_STAFF_PASSWORD } from '../src/db/seed';
import { buildApp } from '../src/server/app';
import { summarize, purgeAudit, record } from '../src/admin/audit';

describe('audit summary', () => {
  it('never writes passwords, tokens or keys, and keeps long lists short', () => {
    const s = summarize({ username: 'bob', password: 'hunter2', apiKey: 'sk-123', token: 't', note: 'x'.repeat(200), items: [1, 2, 3], nested: { a: 1 }, empty: '' })!;
    expect(s).toContain('username: bob'); expect(s).toContain('password: (hidden)'); expect(s).toContain('apiKey: (hidden)'); expect(s).toContain('items: 3 items');
    expect(s).not.toContain('hunter2'); expect(s).not.toContain('sk-123'); expect(s).not.toContain('x'.repeat(100));
    expect(summarize(null)).toBeNull();
  });
});

const url = process.env.TEST_DATABASE_URL;
let pool: Pool | null = null;
let reachable = false;
if (url) { pool = createPool(url, 4); try { await pool.query('select 1'); reachable = true; } catch { /* skipped below */ } }

describe.skipIf(!reachable)('audit log (needs TEST_DATABASE_URL)', () => {
  let app: FastifyInstance; let admin = '', staff = '';
  beforeAll(async () => { await migrate(pool!, { reset: true }); await seed(pool!); app = await buildApp({ pool: pool!, logger: false }); });
  afterAll(async () => { await app?.close(); await pool?.end(); });
  const login = async (username: string, password: string, ip = '203.0.113.9') => {
    const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password }, remoteAddress: ip });
    return String(r.headers['set-cookie'] ?? '').split(';')[0];
  };
  const post = (u: string, payload: object, cookie: string, ip = '203.0.113.9') => app.inject({ method: 'POST', url: u, payload, headers: { cookie }, remoteAddress: ip });
  const rows = async (q = '') => (await app.inject({ method: 'GET', url: '/api/admin/audit' + q, headers: { cookie: admin } })).json() as { total: number; rows: { username: string; role: string | null; action: string; detail: string | null; ok: boolean; reason: string | null; ip: string | null; merchant: string | null }[]; people: string[]; actions: string[] };

  it('records a failed and a good sign-in with the address and the reason', async () => {
    await login('luckypay', 'wrong-password', '198.51.100.7');
    admin = await login(DEMO_ADMIN.username, DEMO_ADMIN.password, '203.0.113.9'); staff = await login('luckypay', DEMO_STAFF_PASSWORD, '203.0.113.20');
    const r = await rows();
    const bad = r.rows.find((x) => x.action === 'Sign-in' && !x.ok)!;
    expect(bad.username).toBe('luckypay'); expect(bad.ip).toBe('198.51.100.7'); expect(bad.reason).toBeTruthy();
    const good = r.rows.find((x) => x.action === 'Sign-in' && x.ok && x.username === DEMO_ADMIN.username)!;
    expect(good.role).toBe('admin'); expect(good.ip).toBe('203.0.113.9'); expect(good.reason).toBeNull();
  });

  it('records a change with who, role and address, and hides the password', async () => {
    const r = await post('/api/admin/users', { username: 'audit_new', password: 'Secret-pass-1', role: 'staff', merchant: 'MERCH_A' }, admin);
    expect(r.statusCode).toBeLessThan(300);
    const x = (await rows()).rows.find((y) => y.action === 'Added a login')!;
    expect(x.username).toBe(DEMO_ADMIN.username); expect(x.ok).toBe(true); expect(x.ip).toBe('203.0.113.9');
    expect(x.detail).toContain('audit_new'); expect(x.detail).not.toContain('Secret-pass-1');
  });

  it('records a failed change with the reason', async () => {
    const r = await post('/api/admin/users', { username: 'audit_new', password: 'Another-pass-1', role: 'staff', merchant: 'MERCH_A' }, admin);
    const x = (await rows()).rows.find((y) => y.action === 'Added a login' && !y.ok);
    if (r.statusCode >= 400) { expect(x).toBeTruthy(); expect(x!.reason).toBeTruthy(); }          // a failure always has its reason
    const bad = await post('/api/admin/users', { username: '', password: '' }, admin);
    expect(bad.statusCode).toBeGreaterThanOrEqual(400);
    const y = (await rows('?result=fail')).rows.filter((z) => z.action === 'Added a login');
    expect(y.length).toBeGreaterThan(0); expect(y.every((z) => !z.ok && !!z.reason)).toBe(true);
  });

  it('only an admin can read it, and a staff member is turned away', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/admin/audit', headers: { cookie: staff } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/admin/audit.csv', headers: { cookie: staff } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/admin/audit' })).statusCode).toBe(401);
  });

  it('staff changes are recorded under their merchant, and filters work', async () => {
    await post('/api/admin/draft', { merchant: 'MERCH_A', snapshot: {} }, staff, '203.0.113.20');
    const all = await rows('?scope=all');
    expect(all.people).toEqual(expect.arrayContaining([DEMO_ADMIN.username, 'luckypay']));
    const mine = await rows('?scope=all&who=luckypay'); expect(mine.rows.length).toBeGreaterThan(0); expect(mine.rows.every((x) => x.username === 'luckypay')).toBe(true);
    const ok = await rows('?scope=all&result=ok'); expect(ok.rows.every((x) => x.ok)).toBe(true);
    const act = await rows('?scope=all&action=' + encodeURIComponent('Added a login')); expect(act.rows.every((x) => x.action === 'Added a login')).toBe(true);
    const m = await rows('?merchant=MERCH_A'); expect(m.rows.every((x) => x.merchant === 'MERCH_A')).toBe(true);
    const q = await rows('?scope=all&q=198.51.100.7'); expect(q.rows.length).toBeGreaterThan(0);
  });

  it('downloads a CSV with the same rows', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/admin/audit.csv?scope=all', headers: { cookie: admin } });
    expect(r.statusCode).toBe(200); expect(String(r.headers['content-type'])).toContain('text/csv');
    const lines = r.body.trim().split('\r\n');
    expect(lines[0]).toBe('When (UTC),Who,Role,Merchant,Action,Details,Result,Why it failed,IP address');
    expect(lines.length).toBeGreaterThan(3); expect(r.body).toContain('Failed'); expect(r.body).not.toContain('Secret-pass-1');
  });

  it('deletes rows older than the keep time', async () => {
    await record(pool!, { username: 'old', role: 'admin', action: 'Old thing', ok: true, ip: '1.1.1.1' });
    await pool!.query("UPDATE audit_log SET at = NOW(3) - INTERVAL 91 DAY WHERE action = 'Old thing'");
    await record(pool!, { username: 'new', role: 'admin', action: 'New thing', ok: true });
    expect(await purgeAudit(pool!, 90)).toBeGreaterThanOrEqual(1);
    const [left] = await pool!.query("SELECT action FROM audit_log WHERE action IN ('Old thing','New thing')");
    expect((left as { action: string }[]).map((x) => x.action)).toEqual(['New thing']);
  });
});
