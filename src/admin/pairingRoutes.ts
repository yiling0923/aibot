import type { FastifyInstance } from 'fastify';
import '../auth/types';
import type { RowDataPacket } from 'mysql2/promise';
import type { Pool } from '../db/pool';
import { Tenants, tbl } from '../db/tenants';
import { ask, AskError } from '../connector/ask';
import type { Bot } from '../bot/responder';
import type { Store } from '../bot/store';
import { FeedError } from '../feed/client';
import { coverage, entryUsage, listSentences, pairAnswer, publish, revert, readConnection, readPairs, saveConnection, saveDraft, spellingsMap, syncFeed, type FetchFn } from '../feed/store';
import { bestPair, matchAll, type Pair } from '../feed/words';
import { detectTextLanguage } from '../engine/detect';

const q = async <T extends RowDataPacket = RowDataPacket>(pool: Pool, sql: string, p: unknown[] = []) => (await pool.query<T[]>(sql, p))[0];
const same = (a: Pair[], b: Pair[]) => JSON.stringify(a.map((p) => [p.keyword, p.name, p.words, p.answer, p.sentences ?? [], p.entry ?? null])) === JSON.stringify(b.map((p) => [p.keyword, p.name, p.words, p.answer, p.sentences ?? [], p.entry ?? null]));

/** The Keywords pairing page: the keywords LiveChat reports, the pairs staff make, and publishing them so the bot answers by them. */
export function pairingRoutes(app: FastifyInstance, ctx: { pool: Pool; fetchFn?: FetchFn; getBot?: () => Promise<Bot>; store?: Store; timeoutMs?: number }) {
  const { pool } = ctx;
  const may = (req: { user?: { role: string; merchant?: string | null } }, code: string) => req.user?.role === 'admin' || (req.user?.merchant ?? null) === code;
  const tenantOf = async (req: { user?: { role: string; merchant?: string | null } }, reply: { code: (n: number) => { send: (b: unknown) => unknown } }, code: string) => {
    if (!may(req, code)) { reply.code(403).send({ error: 'You cannot use this merchant.' }); return null; }
    const t = await new Tenants(pool).get(code); if (!t) { reply.code(404).send({ error: 'There is no such merchant.' }); return null; }
    return t;
  };

  app.get<{ Querystring: { merchant: string } }>('/api/admin/pairing', async (req, reply) => {
    const code = String(req.query.merchant ?? ''), t = await tenantOf(req, reply, code); if (!t) return;
    const conn = await readConnection(pool, code);
    const [mm] = await q(pool, 'SELECT bot_mode FROM merchants WHERE code = ?', [code]);
    const keywords = (await q(pool, `SELECT keyword, spellings, sentences, chats, customers, occurrences FROM ${tbl(t.db, 'kw_feed_keywords')} ORDER BY sentences DESC`))
      .map((r) => ({ keyword: r.keyword, spellings: typeof r.spellings === 'string' ? JSON.parse(r.spellings) : r.spellings ?? [], sentences: Number(r.sentences), chats: Number(r.chats), customers: Number(r.customers) }));
    const words: Record<string, { word: string; n: number }[]> = {};
    for (const r of await q(pool, `SELECT keyword, word, n FROM ${tbl(t.db, 'kw_feed_words')} ORDER BY n DESC`)) (words[r.keyword] ??= []).push({ word: r.word, n: Number(r.n) });
    const pairs = await readPairs(pool, t.db), live = await readPairs(pool, t.db, true);
    const meta = Object.fromEntries((await q(pool, `SELECT k, DATE_FORMAT(v, '%Y-%m-%dT%H:%i:%sZ') AS v FROM ${tbl(t.db, 'kw_meta')}`)).map((r) => [r.k, r.v]));
    return {
      connection: { configured: conn.configured, baseUrl: conn.baseUrl, last4: conn.last4 }, keywords, words, pairs, coverage: await coverage(pool, t.db, pairs),
      botMode: String(mm?.bot_mode ?? 'answering'), syncedAt: meta.synced_at ?? null, publishedAt: meta.published_at ?? null, livePairs: live.length, changed: !same(pairs, live),
    };
  });

  /** For the Knowledge base page: how many pairs point to each entry. */
  app.get<{ Querystring: { merchant: string } }>('/api/admin/pairing/usage', async (req, reply) => {
    const code = String(req.query.merchant ?? ''), t = await tenantOf(req, reply, code); if (!t) return;
    return { usage: await entryUsage(pool, t.db) };
  });

  /** The customer sentences of one keyword (newest first) for the list on the left. */
  app.get<{ Querystring: { merchant: string; keyword?: string; q?: string } }>('/api/admin/pairing/sentences', async (req, reply) => {
    const code = String(req.query.merchant ?? ''), t = await tenantOf(req, reply, code); if (!t) return;
    return listSentences(pool, t.db, String(req.query.keyword ?? '').toLowerCase(), String(req.query.q ?? '').trim().slice(0, 100));
  });

  app.post<{ Body: { merchant?: string; pairs?: Partial<Pair>[] } }>('/api/admin/pairing/pairs', async (req, reply) => {
    const code = String(req.body?.merchant ?? ''), t = await tenantOf(req, reply, code); if (!t) return;
    const pairs = await saveDraft(pool, t.db, Array.isArray(req.body?.pairs) ? req.body.pairs : []);
    return { pairs, coverage: await coverage(pool, t.db, pairs), changed: !same(pairs, await readPairs(pool, t.db, true)) };
  });

  app.post<{ Body: { merchant?: string } }>('/api/admin/pairing/publish', async (req, reply) => {
    const code = String(req.body?.merchant ?? ''), t = await tenantOf(req, reply, code); if (!t) return;
    return { live: await publish(pool, t.db) };
  });

  /** Undo: the draft goes back to what is live. */
  app.post<{ Body: { merchant?: string } }>('/api/admin/pairing/revert', async (req, reply) => {
    const code = String(req.body?.merchant ?? ''), t = await tenantOf(req, reply, code); if (!t) return;
    return { pairs: await revert(pool, t.db) };
  });

  app.post<{ Body: { merchant?: string } }>('/api/admin/pairing/sync', async (req, reply) => {
    const code = String(req.body?.merchant ?? ''), t = await tenantOf(req, reply, code); if (!t) return;
    try { return await syncFeed(pool, code, ctx.fetchFn); }
    catch (e) { return reply.code(e instanceof FeedError && e.status < 500 ? 400 : 502).send({ error: (e as Error).message }); }
  });

  app.post<{ Body: { merchant?: string; baseUrl?: string; token?: string } }>('/api/admin/pairing/connection', async (req, reply) => {
    if (req.user?.role !== 'admin') return reply.code(403).send({ error: 'Only an admin can set the LiveChat connection.' });
    const code = String(req.body?.merchant ?? ''), t = await tenantOf(req, reply, code); if (!t) return;
    try { await saveConnection(pool, code, String(req.body?.baseUrl ?? ''), req.body?.token ? String(req.body.token).trim() : undefined); }
    catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    return { connection: { ...(await readConnection(pool, code)), token: undefined } };
  });

  /** "Try a sentence": which pair would answer it, in the draft and in what is live. */
  app.post<{ Body: { merchant?: string; text?: string } }>('/api/admin/pairing/test', async (req, reply) => {
    const code = String(req.body?.merchant ?? ''), t = await tenantOf(req, reply, code); if (!t) return;
    const text = String(req.body?.text ?? '').slice(0, 500), sp = await spellingsMap(pool, t.db), of = (k: string) => sp.get(k) ?? [];
    const draft = bestPair(text, await readPairs(pool, t.db), of), live = bestPair(text, await readPairs(pool, t.db, true), of);
    const lang = detectTextLanguage(text) ?? 'en', shown = async (x: Pair | null) => (x ? { ...x, answer: await pairAnswer(pool, t.db, x, lang) } : null);      // a pair that points to an entry shows the entry's answer
    return { draft: await shown(draft), live: await shown(live), drafts: await Promise.all(matchAll(text, await readPairs(pool, t.db), of).map(shown)) };
  });
  /** "Test chat": asks this merchant's bot one question exactly as LiveChat would (same code, saved as a test chat), so no LiveChat is needed. */
  app.post<{ Body: { merchant?: string; text?: string; session?: string } }>('/api/admin/pairing/chat', async (req, reply) => {
    const code = String(req.body?.merchant ?? ''), t = await tenantOf(req, reply, code); if (!t) return;
    if (!ctx.getBot || !ctx.store) return reply.code(503).send({ error: 'The test chat is not available.' });
    const session = /^[A-Za-z0-9._:-]{1,64}$/.test(String(req.body?.session ?? '')) ? String(req.body?.session) : 'pair-test-' + Date.now().toString(36);
    try {
      const r = await ask({ pool, bot: await ctx.getBot(), store: ctx.store, timeoutMs: ctx.timeoutMs, source: 'test' }, t.code, { question: String(req.body?.text ?? '').slice(0, 300), session_id: session });
      return { answer: r.answer, decision: r.decision, topic: r.topic, choices: r.choices };
    } catch (e) { return reply.code(e instanceof AskError ? e.status : 500).send({ error: (e as Error).message }); }
  });
}
