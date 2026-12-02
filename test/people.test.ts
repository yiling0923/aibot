import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createPool, type Pool } from '../src/db/pool';
import { migrate } from '../src/db/migrate';
import { seed, DEMO_ADMIN, DEMO_STAFF_PASSWORD } from '../src/db/seed';
import { buildApp } from '../src/server/app';
import { seedJson } from './helpers';
import { issueKey, resolveKey } from '../src/connector/keys';

const url = process.env.TEST_DATABASE_URL;
let pool: Pool | null = null;
let reachable = false;
if (url) { pool = createPool(url, 4); try { await pool.query('select 1'); reachable = true; } catch { /* skipped below */ } }

describe.skipIf(!reachable)('merchants and logins (needs TEST_DATABASE_URL)', () => {
  let app: FastifyInstance, admin = '', staffA = '';
  beforeAll(async () => { await migrate(pool!, { reset: true }); await seed(pool!); app = await buildApp({ pool: pool!, logger: false }); });
  afterAll(async () => { await app?.close(); await pool?.end(); });

  const login = async (username: string, password: string) => {
    const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } });
    return { status: r.statusCode, cookie: String(r.headers['set-cookie'] ?? '').split(';')[0], body: r.json() };
  };
  const post = (url: string, payload: object, cookie: string) => app.inject({ method: 'POST', url, payload, headers: { cookie } });
  const get = (url: string, cookie: string) => app.inject({ method: 'GET', url, headers: { cookie } });

  it('signs in', async () => { admin = (await login(DEMO_ADMIN.username, DEMO_ADMIN.password)).cookie; staffA = (await login('luckypay', DEMO_STAFF_PASSWORD)).cookie; expect(admin && staffA).toBeTruthy(); });

  it('only an admin can see or change merchants and logins', async () => {
    expect((await get('/api/admin/people', staffA)).statusCode).toBe(403);
    expect((await post('/api/admin/merchants', { code: 'HACK', name: 'Hack' }, staffA)).statusCode).toBe(403);
    expect((await post('/api/admin/users', { username: 'evil', password: 'secret1', role: 'admin' }, staffA)).statusCode).toBe(403);
    expect((await post('/api/admin/users/password', { username: 'admin', password: 'newpass1' }, staffA)).statusCode).toBe(403);
    expect((await post('/api/admin/users/delete', { username: 'admin' }, staffA)).statusCode).toBe(403);
    expect((await login(DEMO_ADMIN.username, DEMO_ADMIN.password)).status).toBe(200);          // still the old password
  });

  it('adds a merchant with an empty knowledge base (when the default entries are switched off) and its own login', async () => {
    const r = await post('/api/admin/merchants', { code: 'w88', name: 'W88', language: 'en', tone: 'formal', handoffGroup: 201, defaultEntries: false, login: { username: 'w88', password: 'w88pass1' } }, admin);
    expect(r.statusCode).toBe(200); expect(r.json().code).toBe('W88');
    const people = (await get('/api/admin/people', admin)).json();
    const w = people.merchants.find((m: { code: string }) => m.code === 'W88');
    expect(w).toMatchObject({ name: 'W88', entries: 0, tone: 'formal', handoffGroup: 201, logins: ['w88'] });
    expect(people.merchants.length).toBe(seedJson.merchants.length + 1);

    const staff = await login('w88', 'w88pass1');
    expect(staff.status).toBe(200); expect(staff.body.user).toEqual({ username: 'w88', role: 'staff', merchant: 'W88' });
    const st = (await get('/api/admin/state', staff.cookie)).json();
    expect(st.merchants.map((m: { code: string }) => m.code)).toEqual(['W88']);
    expect(st.snapshot.kb).toEqual([]);
    expect(st.snapshot.settings.W88.tools).toMatchObject({ deposit_status: true, balance: false });
    expect(st.snapshot.settings.W88.handoff.en).toBeTruthy();                                     // the fixed messages are filled in
    expect((await get('/api/admin/keywords?merchant=MERCH_A', staff.cookie)).statusCode).toBe(403);
    expect((await get('/api/admin/keywords?merchant=W88', staff.cookie)).statusCode).toBe(200);
  });

  it('a new merchant starts with the default entries (a copy of the first merchant\'s, as drafts) unless switched off', async () => {
    const r = await post('/api/admin/merchants', { code: 'dflt', name: 'Default Co', language: 'en' }, admin);
    expect(r.statusCode).toBe(200); expect(r.json().defaultEntries).toBeGreaterThan(5);
    const st = (await get('/api/admin/state', admin)).json();
    const mine = st.snapshot.kb.filter((e: { merchant: string }) => e.merchant === 'DFLT'), tpl = st.snapshot.kb.filter((e: { merchant: string }) => e.merchant === seedJson.merchants[0].code);
    expect(mine.length).toBe(tpl.length);                                                           // the same entries
    expect(mine.every((e: { status: string }) => e.status === 'draft')).toBe(true);                // all drafts: a person checks the amounts first
    expect(mine.map((e: { intent_key: string }) => e.intent_key).sort()).toEqual(tpl.map((e: { intent_key: string }) => e.intent_key).sort());
    expect(mine[0].translations.en.answer_text).toBeTruthy();
    const people = (await get('/api/admin/people', admin)).json();
    expect(people.merchants.find((m: { code: string }) => m.code === 'DFLT').entries).toBe(tpl.length);
    const off = await post('/api/admin/merchants', { code: 'bare', name: 'Bare Co', defaultEntries: false }, admin);
    expect(off.json().defaultEntries).toBe(0);
  });

  it('the new merchant\'s bot works: it asks again, then hands off', async () => {
    const c = (await login('w88', 'w88pass1')).cookie;
    const s = (await post('/api/chat/start', { merchant: 'W88' }, c)).json();
    expect(s.greeting.text).toContain('W88');
    expect((await post('/api/chat/message', { sessionId: s.sessionId, text: 'apa tu' }, c)).json().turn.trace.decision).toBe('REASK');
    expect((await post('/api/chat/message', { sessionId: s.sessionId, text: 'hmm blah blah' }, c)).json().turn.trace.decision).toBe('HANDOFF');
  });

  it('archives a merchant (lists, bot key and logins stop) without erasing anything, and restores it', async () => {
    expect((await post('/api/admin/merchants', { code: 'ARCH', name: 'Arch Co', login: { username: 'archco', password: 'archpass1' } }, admin)).statusCode).toBe(200);
    const { key } = await issueKey(pool!, 'ARCH', { createdBy: 'test' });
    expect(await resolveKey(pool!, 'Bearer ' + key)).toBe('ARCH');
    expect((await post('/api/admin/merchants/ARCH/archive', { confirm: 'wrong' }, admin)).statusCode).toBe(400);              // the code must be typed
    expect((await post('/api/admin/merchants/ARCH/archive', { confirm: 'ARCH' }, staffA)).statusCode).toBe(403);                // only an admin
    expect((await post('/api/admin/merchants/ARCH/archive', { confirm: 'arch' }, admin)).statusCode).toBe(200);
    const list = (await get('/api/admin/people', admin)).json().merchants.find((m: { code: string }) => m.code === 'ARCH');
    expect(list.status).toBe('archived'); expect(list.entries).toBeGreaterThan(0);                                              // still there, nothing erased
    expect((await get('/api/admin/state', admin)).json().merchants.map((m: { code: string }) => m.code)).not.toContain('ARCH');   // gone from the panel's lists
    expect(await resolveKey(pool!, 'Bearer ' + key)).toBeNull();                                                              // the bot key does not work
    expect((await login('archco', 'archpass1')).status).toBe(401);                                                            // nor does the staff login
    expect((await post('/api/admin/merchants', { code: 'ARCH', name: 'Again' }, admin)).statusCode).toBe(409);               // the code stays taken
    expect((await post('/api/admin/merchants/ARCH/restore', {}, admin)).statusCode).toBe(200);
    expect(await resolveKey(pool!, 'Bearer ' + key)).toBe('ARCH'); expect((await login('archco', 'archpass1')).status).toBe(200);   // everything works again
    expect((await get('/api/admin/state', admin)).json().merchants.map((m: { code: string }) => m.code)).toContain('ARCH');
    expect((await post('/api/admin/merchants/NOPE/archive', { confirm: 'NOPE' }, admin)).statusCode).toBe(404);
  });

  it('a merchant can get its country and languages when it is added', async () => {
    expect((await post('/api/admin/merchants', { code: 'vn1', name: 'Viet One', language: 'vi', country: 'vn', languages: ['en'], defaultEntries: false }, admin)).statusCode).toBe(200);
    const m = (await get('/api/admin/people', admin)).json().merchants.find((x: { code: string }) => x.code === 'VN1');
    expect(m.country).toBe('VN'); expect(m.languages).toEqual(['en', 'vi']);                       // the main language is always on
    expect((await post('/api/admin/merchants', { code: 'all1', name: 'All One', defaultEntries: false }, admin)).statusCode).toBe(200);
    const a = (await get('/api/admin/people', admin)).json().merchants.find((x: { code: string }) => x.code === 'ALL1');
    expect(a.country).toBeNull(); expect(a.languages.length).toBe(6);                               // nothing chosen: all languages, as before
  });

  it('refuses a bad or duplicate merchant code and says why', async () => {
    const before = (await get('/api/admin/people', admin)).json().merchants.length;
    expect((await post('/api/admin/merchants', { code: 'W88', name: 'Again' }, admin)).statusCode).toBe(409);
    expect((await post('/api/admin/merchants', { code: 'x', name: 'Short' }, admin)).statusCode).toBe(400);
    expect((await post('/api/admin/merchants', { code: 'has space', name: 'Bad' }, admin)).statusCode).toBe(400);
    expect((await post('/api/admin/merchants', { code: 'NONAME', name: '  ' }, admin)).statusCode).toBe(400);
    expect((await get('/api/admin/people', admin)).json().merchants.length).toBe(before);      // the refused ones were not added
  });

  it('each merchant has its own versions: a publish and a roll back never touch another merchant', async () => {
    const w = (await login('w88', 'w88pass1')).cookie;
    const st0 = (await get('/api/admin/state', admin)).json();
    const mine = (await get('/api/admin/state', w)).json().snapshot;
    mine.kb.push({ id: 1, merchant: 'W88', category: 'General', intent_key: 'deposit_how', topic: 'deposit', aspect: 'how', topic_optional: false, status: 'live', translations: { en: { question_examples: ['how to deposit'], answer_text: 'W88 deposit steps.' } } });
    mine.mAliases.W88 = [{ language: 'en', variant: 'topup88', canonical: 'deposit' }];
    const pub = (await post('/api/admin/publish', { snapshot: mine, changes: ['Added entry'] }, w)).json();
    expect(pub.published).toEqual([{ scope: 'merchant', code: 'W88', ver: st0.versions.W88 + 1 }]);   // only W88 got a version, not MERCH_A, not the shared lists

    // roll MERCH_A back to its first version: W88 keeps its entry and short form
    expect((await post('/api/admin/rollback', { merchant: 'MERCH_A', version: 1 }, admin)).statusCode).toBe(200);
    let snap = (await get('/api/admin/state', admin)).json().snapshot;
    expect(snap.kb.some((e: { merchant: string; intent_key: string }) => e.merchant === 'W88' && e.intent_key === 'deposit_how')).toBe(true);
    expect(snap.mAliases.W88.some((a: { variant: string }) => a.variant === 'topup88')).toBe(true);
    expect(snap.kb.filter((e: { merchant: string }) => e.merchant === 'MERCH_A').length).toBe(11);

    // roll W88 back to when it was added: its entry goes, the other merchants stay as they are
    expect((await post('/api/admin/rollback', { merchant: 'W88', version: 1 }, admin)).statusCode).toBe(200);
    snap = (await get('/api/admin/state', admin)).json().snapshot;
    expect(snap.kb.some((e: { merchant: string }) => e.merchant === 'W88')).toBe(false);
    expect(snap.kb.filter((e: { merchant: string }) => e.merchant === 'MERCH_A').length).toBe(11);
    expect((await get('/api/admin/state', admin)).json().versions.W88).toBe(st0.versions.W88 + 2);   // its publish and its own roll back (the MERCH_A roll back did not count)
  });

  it('creates, resets and removes logins, with safeguards', async () => {
    expect((await post('/api/admin/users', { username: 'amy', password: 'amypass1', role: 'staff', merchant: 'MERCH_B' }, admin)).statusCode).toBe(200);
    expect((await post('/api/admin/users', { username: 'amy', password: 'other123', role: 'staff', merchant: 'MERCH_B' }, admin)).statusCode).toBe(409);
    expect((await post('/api/admin/users', { username: 'bob', password: 'bobpass1', role: 'staff', merchant: 'NOPE' }, admin)).statusCode).toBe(400);
    expect((await post('/api/admin/users', { username: 'bob', password: 'abc', role: 'admin' }, admin)).statusCode).toBe(400);
    expect((await login('amy', 'amypass1')).body.user.merchant).toBe('MERCH_B');
    expect((await post('/api/admin/users/password', { username: 'amy', password: 'reset999' }, admin)).statusCode).toBe(200);
    expect((await login('amy', 'amypass1')).status).toBe(401); expect((await login('amy', 'reset999')).status).toBe(200);
    expect((await post('/api/admin/users/delete', { username: 'admin' }, admin)).statusCode).toBe(400);   // not yourself
    expect((await post('/api/admin/users/delete', { username: 'amy' }, admin)).statusCode).toBe(200);
    expect((await login('amy', 'reset999')).status).toBe(401);
    expect((await post('/api/admin/users/delete', { username: 'ghost' }, admin)).statusCode).toBe(404);
  });

  it('keeps at least one admin', async () => {
    await post('/api/admin/users', { username: 'boss2', password: 'boss2pass', role: 'admin' }, admin);
    const boss2 = (await login('boss2', 'boss2pass')).cookie;
    expect((await post('/api/admin/users/delete', { username: 'admin' }, boss2)).statusCode).toBe(200);    // two admins: one may go
    expect((await post('/api/admin/users/delete', { username: 'boss2' }, boss2)).statusCode).toBe(400);     // not yourself
  });

  it('anyone can change their own password, but only with the current one', async () => {
    const w = (await login('w88', 'w88pass1')).cookie;
    expect((await post('/api/auth/password', { current: 'wrong', password: 'brandnew1' }, w)).statusCode).toBe(403);
    expect((await post('/api/auth/password', { current: 'w88pass1', password: 'abc' }, w)).statusCode).toBe(400);
    expect((await post('/api/auth/password', { current: 'w88pass1', password: 'brandnew1' }, w)).statusCode).toBe(200);
    expect((await login('w88', 'w88pass1')).status).toBe(401); expect((await login('w88', 'brandnew1')).status).toBe(200);
  });
});
