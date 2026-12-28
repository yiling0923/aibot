import 'dotenv/config';
import type { RowDataPacket } from 'mysql2/promise';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createPool, type Pool } from '../src/db/pool';
import { migrate } from '../src/db/migrate';
import { seed, DEMO_ADMIN, DEMO_STAFF_PASSWORD } from '../src/db/seed';
import { buildApp } from '../src/server/app';
import { bestPair, matchAll, fits, hasPhrase, subWords, tokens, type Pair } from '../src/feed/words';
import { readPairs, syncFeed, syncAllFeeds } from '../src/feed/store';
import { FeedClient, FeedError } from '../src/feed/client';
import { Tenants, tbl } from '../src/db/tenants';

const SENTENCES = [
  'deposit how to?', 'how to deposit ah', 'depo how', 'how do i deposit', 'deposit how long', 'depo how long ah', 'how long deposit take',
  'minimum deposit 30', 'deposit minimum amount', 'I already deposit 100, account [number]', 'deposit not in yet', 'deposit not in', 'my deposit pay now boleh',
];
const pair = (p: Partial<Pair>): Pair => ({ id: 1, keyword: 'deposit', name: 'x', words: [], answer: null, ...p });

describe('reading customer sentences (no database)', () => {
  it('splits words, turns visible numbers into [amount] and keeps masked ones', () => {
    expect(tokens('Deposit RM50, ref [number]!')).toEqual(['deposit', 'rm50', 'ref', '[number]']);
    expect(tokens('deposit 100 now')).toEqual(['deposit', '[amount]', 'now']);
  });
  it('finds a whole word or phrase only', () => {
    expect(hasPhrase('how long ah', 'how long')).toBe(true);
    expect(hasPhrase('showing', 'how')).toBe(false);
    expect(hasPhrase('deposit 100', '[amount]')).toBe(true);
  });
  it('finds sub keywords next to a main keyword, with counts, and leaves out the main keyword and its spellings', () => {
    const w = subWords(SENTENCES, 'deposit', ['depo']);
    const map = new Map(w.map((x) => [x.word, x.n]));
    expect(map.get('how')).toBeGreaterThanOrEqual(5); expect(map.get('how long')).toBe(3); expect(map.get('not in')).toBe(2);
    expect(map.has('deposit')).toBe(false); expect(map.has('depo')).toBe(false);
  });
  it('a sentence fits a pair when it has the main keyword (or a spelling) and every word; the pair with more words wins', () => {
    const a = pair({ id: 1, name: 'How to deposit', words: ['how'] }), b = pair({ id: 2, name: 'Deposit time', words: ['how', 'long'] });
    expect(fits('depo how to?', a, ['depo'])).toBe(true);
    expect(fits('how to withdraw', a, ['depo'])).toBe(false);
    expect(bestPair('deposit how long ah', [a, b], () => [])?.name).toBe('Deposit time');
    expect(bestPair('how to deposit', [a, b], () => [])?.name).toBe('How to deposit');
    expect(bestPair('hello', [a, b], () => [])).toBeNull();
    // where a sub keyword stands: "<how to" must be before the main keyword, ">how" after it
    const pre: Pair = { id: 5, keyword: 'deposit', name: 'Steps', words: ['<how to'], answer: null }, post: Pair = { id: 6, keyword: 'deposit', name: 'Mine', words: ['>how'], answer: null };
    expect(fits('how to deposit', pre, [])).toBe(true); expect(fits('my deposit how for now', pre, [])).toBe(false);
    expect(fits('my deposit how for now', post, [])).toBe(true); expect(fits('how to deposit', post, [])).toBe(false);
    expect(fits('depo how to', { ...pre, words: ['<how to'] }, ['depo'])).toBe(false); expect(fits('how to depo', pre, ['depo'])).toBe(true);
    // two questions in one message: one pair for each main keyword, in the order written
    const chk: Pair = { id: 3, keyword: 'check', name: 'Check', words: [], answer: 'C' }, dep: Pair = { id: 4, keyword: 'deposit', name: 'Dep', words: [], answer: 'D' };
    expect(matchAll('help me check the turnover, I need depo 200 also', [dep, chk], (k) => (k === 'deposit' ? ['depo'] : [])).map((x) => x.name)).toEqual(['Check', 'Dep']);
    expect(matchAll('deposit how long ah', [a, b], () => []).map((x) => x.name)).toEqual(['Deposit time']);     // one keyword: still one pair (the most words)
  });
});

const feedFetch = (calls: string[]) => (async (input: unknown) => {
  const url = new URL(String(input)); calls.push(url.pathname + url.search);
  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
  if (url.pathname.endsWith('/keywords')) return json({ range: {}, timezone: 'Asia/Singapore', keywords: [{ keyword: 'deposit', spellings: ['depo'], occurrences: 20, sentences: SENTENCES.length, chats: 9, customers: 7 }] });
  const after = Number(url.searchParams.get('after_id') ?? 0);
  const rows = SENTENCES.map((text, i) => ({ message_id: i + 1, conversation_id: 1, conversation_status: 'closed', customer_id: 'c' + (i % 4), text, sent_at: '2026-12-20T03:00:00Z' })).filter((r) => r.message_id > after).slice(0, 5);
  const last = rows.length ? rows[rows.length - 1].message_id : after;
  return json({ keyword: 'deposit', sentences: rows, next_after_id: last, has_more: last < SENTENCES.length });
}) as unknown as typeof fetch;

describe('the feed client (no database)', () => {
  it('sends the token, and turns an error into a plain message', async () => {
    let auth = '';
    const f = (async (_u: unknown, init: { headers: Record<string, string> }) => { auth = init.headers.authorization ?? ''; return new Response(JSON.stringify({ error: 'invalid_token' }), { status: 401 }); }) as unknown as typeof fetch;
    await expect(new FeedClient('https://x.test/', 'lci_abc', f).keywords()).rejects.toThrow(FeedError);
    expect(auth).toBe('Bearer lci_abc');
    await new FeedClient('https://x.test', null, f).keywords().catch(() => 0); expect(auth).toBe('');       // no token: no header (it may be added on the way out)
  });
});

const url = process.env.TEST_DATABASE_URL;
let pool: Pool | null = null; let reachable = false;
if (url) { pool = createPool(url, 6); try { await pool.query('select 1'); reachable = true; } catch { /* skipped below */ } }

describe.skipIf(!reachable)('keyword pairing: sync, pairs, publish, and the bot answering by them (needs TEST_DATABASE_URL)', () => {
  let app: FastifyInstance; let admin = ''; let staff = ''; let key = ''; let db = '';
  const as = (cookie: string, method: 'GET' | 'POST', path: string, payload?: object) => app.inject({ method, url: path, payload: payload as object, headers: { cookie } });
  const ask = (question: string, sid = 'p-1') => app.inject({ method: 'POST', url: '/api/v1/ai/ask', payload: { question, session_id: sid, history: [] }, headers: { authorization: 'Bearer ' + key } });
  const calls: string[] = [];
  beforeAll(async () => {
    await migrate(pool!, { reset: true }); await seed(pool!);
    app = await buildApp({ pool: pool!, logger: false });
    const login = async (payload: object) => String((await app.inject({ method: 'POST', url: '/api/auth/login', payload })).headers['set-cookie']).split(';')[0];
    admin = await login(DEMO_ADMIN); staff = await login({ username: 'luckypay', password: DEMO_STAFF_PASSWORD });
    key = (await as(admin, 'POST', '/api/admin/merchants/MERCH_A/bot-key', {})).json().key;
    db = (await new Tenants(pool!).get('MERCH_A'))!.db;
  });
  afterAll(async () => { await app?.close(); await pool?.end(); });

  it('needs the LiveChat address first; only an admin sets the connection, and the token is never shown back', async () => {
    await expect(syncFeed(pool!, 'MERCH_A', feedFetch(calls))).rejects.toThrow(/address/);
    expect((await as(staff, 'POST', '/api/admin/pairing/connection', { merchant: 'MERCH_A', baseUrl: 'https://x.test' })).statusCode).toBe(403);
    expect((await as(admin, 'POST', '/api/admin/pairing/connection', { merchant: 'MERCH_A', baseUrl: 'nonsense' })).statusCode).toBe(400);
    const r = await as(admin, 'POST', '/api/admin/pairing/connection', { merchant: 'MERCH_A', baseUrl: 'https://x.test/', token: 'lci_secret_abcd' });
    expect(r.statusCode).toBe(200); expect(r.body).not.toContain('lci_secret'); 
    expect((await as(admin, 'GET', '/api/admin/pairing?merchant=MERCH_A')).json().connection).toEqual({ configured: true, baseUrl: 'https://x.test', last4: 'abcd' });
  });

  it('syncs keywords and sentences page by page, keeps the cursor, and finds the sub keywords', async () => {
    const r = await syncFeed(pool!, 'MERCH_A', feedFetch(calls));
    expect(r).toEqual({ keywords: 1, sentences: SENTENCES.length });
    expect(calls.filter((c) => c.includes('after_id')).length).toBeGreaterThanOrEqual(2);     // it followed next_after_id
    const again = await syncFeed(pool!, 'MERCH_A', feedFetch(calls)); expect(again.sentences).toBe(0);   // nothing new: nothing fetched twice
    const page = (await as(staff, 'GET', '/api/admin/pairing?merchant=MERCH_A')).json();
    expect(page.keywords[0]).toMatchObject({ keyword: 'deposit', spellings: ['depo'] });
    expect(page.words.deposit.find((w: { word: string }) => w.word === 'how long').n).toBe(3);
    expect((await as(staff, 'GET', '/api/admin/pairing?merchant=MERCH_B')).statusCode).toBe(403);
  });
  it('the timer reads every merchant that has a feed, and one failing merchant does not stop the job', async () => {
    const ok = await syncAllFeeds(pool!, feedFetch(calls));
    expect(ok).toContainEqual({ merchant: 'MERCH_A', ok: true });
    const bad = await syncAllFeeds(pool!, (async () => { throw new Error('network down'); }) as unknown as typeof fetch);
    expect(bad).toContainEqual({ merchant: 'MERCH_A', ok: false });
  });

  it('saves draft pairs, counts the sentences they cover, and the bot does not answer by them until they are published', async () => {
    const put = (await as(staff, 'POST', '/api/admin/pairing/pairs', { merchant: 'MERCH_A', pairs: [
      { keyword: 'deposit', name: 'How to deposit', words: ['how'], answer: 'Open Deposit, pick a bank, pay, and send the receipt.' },
      { keyword: 'deposit', name: 'Deposit time', words: ['how', 'long'], answer: 'Usually within 5 minutes.' },
      { keyword: 'deposit', name: 'Empty', words: [] }] })).json();
    expect(put.pairs.map((p: Pair) => p.name)).toEqual(['How to deposit', 'Deposit time']);       // a pair with no words is not saved
    expect(put.coverage.deposit.matched).toBeGreaterThanOrEqual(6); expect(put.changed).toBe(true);
    expect((await ask('how to deposit', 'p-a')).json().answer).not.toContain('pick a bank');
  });

  it('after Save and publish the bot answers by the pair; the pair with more keywords wins; a pair without an answer falls back to the old rules', async () => {
    expect((await as(staff, 'POST', '/api/admin/pairing/publish', { merchant: 'MERCH_A' })).json().live).toBe(2);
    const a = (await ask('how to deposit?', 'p-b')).json();
    expect(a.decision).toBe('answer'); expect(a.answer).toContain('pick a bank'); expect(a.topic).toBe('How to deposit'); expect(a.keywords).toEqual(['deposit', 'how']);
    const b = (await ask('depo how long ah', 'p-c')).json();                                        // "depo" is a spelling of deposit
    expect(b.answer).toBe('Usually within 5 minutes.'); expect(b.topic).toBe('Deposit time');
    const page = (await as(staff, 'GET', '/api/admin/pairing?merchant=MERCH_A')).json(); expect(page.changed).toBe(false); expect(page.livePairs).toBe(2);
    const t = (await as(staff, 'POST', '/api/admin/pairing/test', { merchant: 'MERCH_A', text: 'deposit how long' })).json(); expect(t.live.name).toBe('Deposit time');
  });

  it('a changed draft is not live until it is published again', async () => {
    await as(staff, 'POST', '/api/admin/pairing/pairs', { merchant: 'MERCH_A', pairs: [{ keyword: 'deposit', name: 'How to deposit', words: ['how'], answer: 'NEW TEXT' }] });
    expect((await ask('how to deposit?', 'p-d')).json().answer).toContain('pick a bank');
    await as(staff, 'POST', '/api/admin/pairing/publish', { merchant: 'MERCH_A' });
    expect((await ask('how to deposit??', 'p-e')).json().answer).toBe('NEW TEXT');
    expect((await readPairs(pool!, db, true)).length).toBe(1);
  });

  it('Undo puts the draft back to what is live', async () => {
    await as(staff, 'POST', '/api/admin/pairing/pairs', { merchant: 'MERCH_A', pairs: [{ keyword: 'deposit', name: 'Other', words: ['minimum'], answer: 'x' }] });
    expect((await as(staff, 'GET', '/api/admin/pairing?merchant=MERCH_A')).json().changed).toBe(true);
    expect((await as(staff, 'POST', '/api/admin/pairing/revert', { merchant: 'MERCH_A' })).json().pairs).toBe(1);
    const page = (await as(staff, 'GET', '/api/admin/pairing?merchant=MERCH_A')).json();
    expect(page.changed).toBe(false); expect(page.pairs[0].name).toBe('How to deposit'); expect(['answering', 'listening']).toContain(page.botMode);
  });
  it('lists the saved customer sentences newest first (with search), and a pair keeps the sentences dragged into it; an exact paired sentence goes to its pair', async () => {
    const list = (await as(staff, 'GET', '/api/admin/pairing/sentences?merchant=MERCH_A&keyword=deposit')).json();
    expect(list.total).toBe(SENTENCES.length); expect(list.sentences.length).toBe(SENTENCES.length);
    expect(list.sentences[0].id).toBeGreaterThan(list.sentences[list.sentences.length - 1].id);                 // newest first
    const found = (await as(staff, 'GET', '/api/admin/pairing/sentences?merchant=MERCH_A&keyword=deposit&q=how')).json();
    expect(found.sentences.length).toBeGreaterThan(0); expect(found.sentences.every((x: { text: string }) => /how/i.test(x.text))).toBe(true);
    expect((await as(staff, 'GET', '/api/admin/pairing/sentences?merchant=MERCH_B&keyword=deposit')).statusCode).toBe(403);
    const one = list.sentences[0].text as string;
    await as(staff, 'POST', '/api/admin/pairing/pairs', { merchant: 'MERCH_A', pairs: [{ keyword: 'deposit', name: 'Only sentences', words: [], sentences: [one, one, ' '], answer: 'Exact answer.' }] });
    const page = (await as(staff, 'GET', '/api/admin/pairing?merchant=MERCH_A')).json();
    expect(page.pairs[0].words).toEqual([]); expect(page.pairs[0].sentences).toEqual([one]);                       // no sub keyword needed; duplicates and blanks left out
    const t = (await as(staff, 'POST', '/api/admin/pairing/test', { merchant: 'MERCH_A', text: one })).json();
    expect(t.draft.name).toBe('Only sentences');
    await as(staff, 'POST', '/api/admin/pairing/revert', { merchant: 'MERCH_A' });
  });
  it('a pair with only the main keyword and a dragged sentence (no sub keyword) answers a message that has the keyword, once it is saved; before that the old rules answer', async () => {
    await as(staff, 'POST', '/api/admin/pairing/pairs', { merchant: 'MERCH_A', pairs: [{ keyword: 'deposit', name: 'Deposit', words: [], sentences: ['and daily deposit in'], answer: 'Only keyword answer.' }] });
    expect((await ask('help me deposit my daily', 'p-d')).json().answer).not.toBe('Only keyword answer.');          // saved as a draft only: not live yet
    await as(staff, 'POST', '/api/admin/pairing/publish', { merchant: 'MERCH_A' });
    const r = (await ask('help me deposit my daily', 'p-e')).json();
    expect(r.answer).toBe('Only keyword answer.'); expect(r.decision).toBe('answer');
    const chat = (await as(staff, 'POST', '/api/admin/pairing/chat', { merchant: 'MERCH_A', text: 'help me deposit my daily', session: 'pair-test-1' })).json();   // the test chat inside the page
    expect(chat.answer).toBe('Only keyword answer.');
    expect((await as(staff, 'POST', '/api/admin/pairing/chat', { merchant: 'MERCH_B', text: 'hi' })).statusCode).toBe(403);
    await as(staff, 'POST', '/api/admin/pairing/revert', { merchant: 'MERCH_A' });
  });
  it('a message with two questions gets both answers, in the order written', async () => {
    await as(staff, 'POST', '/api/admin/pairing/pairs', { merchant: 'MERCH_A', pairs: [
      { keyword: 'deposit', name: 'Deposit', words: [], sentences: ['deposit 100'], answer: 'Deposit answer.' }, { keyword: 'turnover', name: 'Turnover', words: [], sentences: ['my turnover'], answer: 'Turnover answer.' }] });
    await as(staff, 'POST', '/api/admin/pairing/publish', { merchant: 'MERCH_A' });
    const r = (await ask('check my turnover and I need deposit 200 also', 'p-two')).json();
    expect(r.answer).toBe('Turnover answer.\n\nDeposit answer.');
    expect((await ask('deposit please', 'p-one')).json().answer).toBe('Deposit answer.');
    await as(staff, 'POST', '/api/admin/pairing/revert', { merchant: 'MERCH_A' });
  });
  it('a complaint, an account question or a request for a person is never answered by a pair: a person takes over', async () => {
    await as(staff, 'POST', '/api/admin/pairing/pairs', { merchant: 'MERCH_A', pairs: [{ keyword: 'deposit', name: 'Deposit', words: [], sentences: ['deposit 100'], answer: 'Deposit answer.' }] });
    await as(staff, 'POST', '/api/admin/pairing/publish', { merchant: 'MERCH_A' });
    expect((await ask('how to deposit', 'c-ok')).json().answer).toBe('Deposit answer.');
    for (const [i, m] of ['my deposit was rejected', 'deposit failed again', 'I want a real person about my deposit', 'what is my balance, I want to deposit'].entries()) {
      const r = (await ask(m, 'c-' + i)).json();
      expect(r.answer, m).not.toBe('Deposit answer.'); expect(r.decision, m).not.toBe('answer');
    }
    await as(staff, 'POST', '/api/admin/pairing/revert', { merchant: 'MERCH_A' });
  });
  it('a pair can point to a Knowledge base entry: the bot answers with the entry\'s answer, a switched-off entry makes the pair skipped, and the Knowledge base page can count the pairs', async () => {
    const T = (n: string) => tbl(db, n);
    const [e] = (await pool!.query<RowDataPacket[]>(`SELECT e.id, e.intent_key, t.answer_text FROM ${T('kb_entries')} e JOIN ${T('kb_translations')} t ON t.kb_id = e.id WHERE e.status = 'live' AND t.language = 'en' AND t.answer_text <> '' AND e.entry_type = 'answer' LIMIT 1`))[0];
    expect(e, 'the demo merchant has a live English entry').toBeTruthy();
    const saved = (await as(staff, 'POST', '/api/admin/pairing/pairs', { merchant: 'MERCH_A', pairs: [{ keyword: 'deposit', name: 'Deposit', words: [], sentences: ['deposit 100'], entry: e.intent_key, answer: 'Typed text that must not be used.' }] })).json();
    expect(saved.pairs[0].entry).toBe(e.intent_key);
    expect((await as(staff, 'GET', '/api/admin/pairing/usage?merchant=MERCH_A')).json().usage).toEqual({ [e.intent_key]: { pairs: 1, sentences: 1 } });
    expect((await as(staff, 'GET', '/api/admin/pairing/usage?merchant=MERCH_B')).statusCode).toBe(403);                       // staff of another merchant
    await as(staff, 'POST', '/api/admin/pairing/publish', { merchant: 'MERCH_A' });
    expect((await ask('deposit 100', 'e-1')).json().answer).toBe(e.answer_text);                                        // the entry's answer, not the text typed in the pair
    const t = (await as(staff, 'POST', '/api/admin/pairing/test', { merchant: 'MERCH_A', text: 'deposit 100' })).json(); expect(t.live.answer).toBe(e.answer_text);
    await pool!.query(`UPDATE ${T('kb_entries')} SET status = 'draft' WHERE id = ?`, [e.id]);                             // the entry is switched off
    expect((await ask('deposit 100', 'e-2')).json().answer).not.toBe(e.answer_text);                                    // the pair is skipped, the old rules answer
    await pool!.query(`UPDATE ${T('kb_entries')} SET status = 'live' WHERE id = ?`, [e.id]);
    await as(staff, 'POST', '/api/admin/pairing/revert', { merchant: 'MERCH_A' });
  });
});
