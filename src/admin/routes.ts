import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { RowDataPacket } from 'mysql2/promise';
import type { Pool } from '../db/pool';
import { Engine } from '../engine/engine';
import { Bot } from '../bot/responder';
import { loadKnowledge } from '../db/loadKnowledge';
import '../auth/types';
import { effectiveSnapshot, scopeSnapshot } from './scope';
import type { SessionUser } from '../auth/session';
import type { AiService } from '../ai/types';
import { checkDraft, checkTranslation } from '../ai/validator';
import { Store } from '../bot/store';
import { detectTextLanguage } from '../engine/detect';
import { knowledgeFromSnapshot, readMerchants, readSnapshot, writeSnapshot, type MerchantMeta, type Snapshot } from './snapshot';
import { Tenants, tbl } from '../db/tenants';
import { ensureVersions, readVersion, merchantSig, merchantSlice, recordVersion, sharedSig, sharedSlice, versionState, withMerchantSlice, withSharedSlice, type MerchantSlice, type SharedSlice } from './versions';

export interface AdminCtx { pool: Pool; reloadBot: () => Promise<Bot>; drafts: Map<string, Bot>; ai: AiService; api?: import('../bot/merchantApi').MerchantApi }

const q = async <T extends RowDataPacket = RowDataPacket>(pool: Pool, sql: string, p: unknown[] = []) => (await pool.query<T[]>(sql, p))[0];

const ago = (d: Date) => {
  const s = Math.max(0, (Date.now() - d.getTime()) / 1000);
  return s < 90 ? 'just now' : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} hours ago` : `${Math.round(s / 86400)} days ago`;
};

/** Runs every sample message of every merchant (each merchant's own test cases) through the engine built from this knowledge. */
/** Puts the bot's written reason for a hand-over under one plain heading. */
export function handReason(decision: string, why: string): string {
  if (decision === 'ABUSE') return 'Rude message';
  const w = why.toLowerCase();
  if (w.includes('needs staff') || w.includes('needs-staff')) return 'Needs a person (set on the entry)';
  if (w.includes('already asked') || w.includes('still unclear') || w.includes('not understood') || w.includes('no answer') || w.includes('did not understand')) return 'Not understood, asked once already';
  if (w.includes('human agent') || w.includes('asks for a human') || w.includes('asks to speak')) return 'Customer asked for a person';
  if (w.includes('picture') || w.includes('file')) return 'Picture or file sent';
  if (w.includes('details were collected')) return 'Details collected, a person continues';
  if (w.includes('another merchant') || w.includes('secret') || w.includes('change the bot') || w.includes('trigger phrase') || w.includes('bank account')) return 'Safety rule';
  return 'Other';
}

export async function runTests(pool: Pool, engine: Engine, only?: string[]) {
  const out: { merchant: string; message: string; language: string; expected: string; expIntent: string | null; got: string; gotIntent: string | null; ok: boolean }[] = [];
  for (const t of await new Tenants(pool).list()) {
    if (!engine.hasMerchant(t.code) || (only && !only.includes(t.code))) continue;
    const cases = await q(pool, `SELECT message, language, expected_decision, expected_intent FROM ${tbl(t.db, 'eval_cases')} ORDER BY id`);
    for (const c of cases) {
      const r = engine.analyze(c.message, t.code, 0);
      const got = r.decision, gotIntent = got === 'ANSWER' ? r.top.intent : null;
      const ok = got === c.expected_decision && (c.expected_decision !== 'ANSWER' || gotIntent === c.expected_intent);
      out.push({ merchant: t.code, message: c.message, language: c.language, expected: c.expected_decision, expIntent: c.expected_intent, got, gotIntent, ok });
    }
  }
  return out;
}

/**
 * Which merchants' sample messages need running for this draft. A change to one merchant's answers only affects that merchant, so only its
 * messages are run (this is what makes Publish fast: running every merchant's messages took 5 seconds or more). A change to the shared word lists
 * reaches every merchant, and with nothing changed everything is run, as before. Undefined means every merchant.
 */
function merchantsToTest(snap: Snapshot, current: Snapshot): string[] | undefined {
  if (sharedSig(sharedSlice(snap)) !== sharedSig(sharedSlice(current))) return undefined;
  const changed = Object.keys(snap.settings).filter((c) => merchantSig(merchantSlice(snap, c)) !== merchantSig(merchantSlice(current, c)));
  return changed.length ? changed : undefined;
}

/** The merchants a person may work with: all of them for an admin, only their own for merchant staff. */
async function merchantsFor(pool: Pool, user: SessionUser): Promise<MerchantMeta[]> {
  const all = await readMerchants(pool);
  return user.role === 'admin' ? all : all.filter((m) => m.code === user.merchant);
}

async function engineFor(pool: Pool, snap: Snapshot, includeDrafts: boolean, merchants: MerchantMeta[]) {
  const known = await loadKnowledge(pool);
  const limits = Object.fromEntries(known.merchants.map((m) => [m.code, m.limits]));
  return new Engine(knowledgeFromSnapshot(snap, merchants, limits, includeDrafts));
}

const forbidden = (reply: FastifyReply) => reply.code(403).send({ error: 'You can only work with your own merchant.' });

export function adminRoutes(app: FastifyInstance, ctx: AdminCtx) {
  const { pool } = ctx;
  const A = '/api/admin';
  /** Staff may only ask about their own merchant. */
  const mayUse = (req: FastifyRequest, merchant: string | undefined) => req.user!.role === 'admin' || req.user!.merchant === merchant;

  app.get(`${A}/state`, async (req) => {
    const user = req.user!;
    await ensureVersions(pool);
    const merchants = await merchantsFor(pool, user);
    const v = await versionState(pool, user, merchants.map((m) => m.code));
    const history = v.history.map((h) => ({ kind: h.kind, merchant: h.merchant, version: h.version, actor: h.actor, summary: h.summary, ago: ago(h.created_at) }));
    return { versions: v.versions, sharedVer: v.sharedVer, stamp: v.stamp, merchants, snapshot: scopeSnapshot(user, await readSnapshot(pool)), history,
      user: { username: user.username, role: user.role, merchant: user.merchant }, ai: { pick: ctx.ai.canPick, write: ctx.ai.canWrite, describe: ctx.ai.canDescribe, translate: ctx.ai.canTranslate, suggest: !!ctx.ai.canSuggest, draft: !!ctx.ai.canDraft } };
  });

  app.post<{ Body: { snapshot: Snapshot; includeDrafts?: boolean } }>(`${A}/tests`, async (req) => {
    const user = req.user!;
    const current = await readSnapshot(pool);
    const snap = effectiveSnapshot(user, current, req.body.snapshot);
    const metas = await readMerchants(pool), only = merchantsToTest(snap, current);
    const all = await runTests(pool, await engineFor(pool, snap, !!req.body.includeDrafts, metas), only);
    // The same messages on what is live now: a message that already failed there is not caused by this draft (`wasOk` false), so the Publish window can list only what the change broke.
    const live = await runTests(pool, await engineFor(pool, current, !!req.body.includeDrafts, metas), only);
    const before = new Map(live.map((r) => [r.merchant + '|' + r.language + '|' + r.message, r.ok] as const));
    const marked = all.map((r) => { const w = before.get(r.merchant + '|' + r.language + '|' + r.message); return w === undefined ? r : { ...r, wasOk: w }; });
    const results = user.role === 'admin' ? marked : marked.filter((r) => r.merchant === user.merchant);
    return { results, pass: results.filter((r) => r.ok).length, total: results.length };
  });

  /** Publishes the draft. Only the merchants whose data really changed get a new version (each has its own history),
   *  and the shared word lists get one only if they changed. */
  app.post<{ Body: { snapshot: Snapshot; changes: string[] } }>(`${A}/publish`, async (req, reply) => {
    const user = req.user!;
    const { snapshot, changes = [] } = req.body ?? ({} as never);
    if (!snapshot?.kb) return reply.code(400).send({ error: 'snapshot is required' });
    const current = await readSnapshot(pool);
    const snap = effectiveSnapshot(user, current, snapshot);
    // (The sample messages are NOT run again here: the Publish window already ran them on this draft, and running them twice doubled the wait.)
    const changed = Object.keys(snap.settings).filter((c) => merchantSig(merchantSlice(snap, c)) !== merchantSig(merchantSlice(current, c)));
    const sharedChanged = sharedSig(sharedSlice(snap)) !== sharedSig(sharedSlice(current));
    await ensureVersions(pool);                                           // so there is always an earlier version to go back to
    await writeSnapshot(pool, snap, { merchants: changed, shared: sharedChanged });
    const after = await readSnapshot(pool);
    const summary = `${changes.length} change${changes.length === 1 ? '' : 's'} published: ${changes.slice(0, 2).join('; ')}${changes.length > 2 ? '…' : ''}`;
    const published: { scope: 'merchant' | 'shared'; code?: string; ver: number }[] = [];
    for (const code of changed) published.push({ scope: 'merchant', code, ver: await recordVersion(pool, { kind: 'merchant', code }, user.username, summary, merchantSlice(after, code)) });
    if (sharedChanged) published.push({ scope: 'shared', ver: await recordVersion(pool, { kind: 'shared' }, user.username, summary, sharedSlice(after)) });
    await ctx.reloadBot();
    return { published };
  });

  /** Rolls one merchant (or the shared word lists, when no merchant is given) back to a saved version. Other merchants are not touched.
   *  Staff may roll back their own merchant; the shared lists are for admins. */
  app.post<{ Body: { merchant?: string | null; version: number } }>(`${A}/rollback`, async (req, reply) => {
    const user = req.user!; const merchant = req.body?.merchant || null;
    if (merchant ? !mayUse(req, merchant) : user.role !== 'admin') return reply.code(403).send({ error: merchant ? 'You can only roll back your own merchant.' : 'Only an admin can roll back the shared word lists.' });
    if (merchant && !(await new Tenants(pool).get(merchant))) return reply.code(404).send({ error: 'unknown merchant' });
    const scope = merchant ? ({ kind: 'merchant', code: merchant } as const) : ({ kind: 'shared' } as const);
    const row = await readVersion(pool, scope, Number(req.body?.version));
    if (!row) return reply.code(404).send({ error: 'unknown version' });
    const current = await readSnapshot(pool);
    const slice = JSON.parse(row.snapshot);
    const summary = `Rolled back to v${row.version}`;
    if (merchant) await writeSnapshot(pool, withMerchantSlice(current, merchant, slice as MerchantSlice), { merchants: [merchant], shared: false });
    else await writeSnapshot(pool, withSharedSlice(current, slice as SharedSlice), { merchants: [], shared: true });
    const ver = await recordVersion(pool, scope, user.username, summary, slice);
    await ctx.reloadBot();
    return { ver, scope: scope.kind, merchant };
  });

  /** A copy of the bot built from the panel's draft, so the Test chat tab can try changes before they are published.
   *  For staff it only knows their own merchant. */
  app.post<{ Body: { snapshot: Snapshot; includeDrafts?: boolean } }>(`${A}/draft`, async (req) => {
    const user = req.user!;
    const snap = effectiveSnapshot(user, await readSnapshot(pool), req.body.snapshot);
    const known = await loadKnowledge(pool);
    const limits = Object.fromEntries(known.merchants.map((m) => [m.code, m.limits]));
    const bot = new Bot(knowledgeFromSnapshot(snap, await merchantsFor(pool, user), limits, !!req.body.includeDrafts), ctx.api, ctx.ai);
    const id = randomUUID(); ctx.drafts.set(id, bot);
    while (ctx.drafts.size > 20) ctx.drafts.delete(ctx.drafts.keys().next().value!);
    return { draftId: id };
  });

  /* ---------- keywords (each merchant's words are in its own database) ---------- */
  const tenants = new Tenants(pool);
  /** The merchant's own table, or null when there is no such merchant. */
  const mt = async (code: string | undefined, table: string) => { const t = code ? await tenants.get(code) : null; return t ? tbl(t.db, table) : null; };

  app.get<{ Querystring: { merchant: string } }>(`${A}/keywords`, async (req, reply) => {
    if (!mayUse(req, req.query.merchant)) return forbidden(reply);
    const T = await mt(req.query.merchant, 'keyword_store'); if (!T) return [];
    const rows = await q(pool, `SELECT word, language, hits, status, source, note, guess, first_seen, last_seen FROM ${T} ORDER BY hits DESC, word`);
    return rows.map((r) => ({ w: r.word, lg: r.language, n: Number(r.hits), ignored: r.status === 'ignored', from: r.source === 'test' ? 'Test chat' : 'Live chat', h: r.note ?? '', guess: r.guess ?? null, isNew: r.source === 'test', first: ago(r.first_seen), last: ago(r.last_seen), lastTs: new Date(r.last_seen).getTime() }));
  });

  /** Asks Claude to describe the keywords that have no description yet (the newest first), a few at a time. */
  app.post<{ Body: { merchant: string } }>(`${A}/keywords/describe`, async (req, reply) => {
    const merchant = req.body?.merchant;
    if (!mayUse(req, merchant)) return forbidden(reply);
    if (!ctx.ai.canDescribe) return reply.code(409).send({ error: 'The AI is not set up yet. Add the Anthropic key to .env.' });
    const known = await loadKnowledge(pool);
    const merchantName = known.merchants.find((m) => m.code === merchant)?.name ?? merchant;
    const topics = Object.keys(known.globalAliases);
    const K = await mt(merchant, 'keyword_store'), M = await mt(merchant, 'chat_messages'); if (!K || !M) return { done: 0, tried: 0 };
    const rows = await q(pool, `SELECT word FROM ${K} WHERE note IS NULL AND status <> 'ignored' ORDER BY last_seen DESC LIMIT 15`);
    const store = new Store(pool); let done = 0;
    for (const r of rows) {
      const sample = (await q(pool, `SELECT text FROM ${M} WHERE text LIKE ? ORDER BY created_at DESC LIMIT 1`, [`%${String(r.word).replace(/[%_\\]/g, '\\$&')}%`]))[0]?.text ?? String(r.word);
      const d = await ctx.ai.describeWord({ merchant, word: r.word, sample, merchantName, topics });
      if (d) { await store.setNote(merchant, r.word, d.note, d.type); done++; }
    }
    return { done, tried: rows.length };
  });

  /** Translates an entry's answer (and its example questions) into another language, as a draft for a person to check.
   *  The numbers, links and menu paths of the answer must come back unchanged, otherwise the translation is refused. */
  app.post<{ Body: { merchant: string; from?: string; to: string; answer: string; examples?: string[]; style?: string } }>(`${A}/translate`, async (req, reply) => {
    const b = req.body ?? ({} as never);
    if (!mayUse(req, b.merchant)) return forbidden(reply);
    const langs = ['en', 'ms', 'zh', 'vi', 'th', 'tl'] as const; type L = (typeof langs)[number];
    const from = (b.from ?? 'en') as L, to = b.to as L;
    if (!langs.includes(from) || !langs.includes(to) || from === to) return reply.code(400).send({ error: 'Choose two different languages (en, ms, zh, vi, th or tl).' });
    const answer = String(b.answer ?? '').trim();
    if (!answer) return reply.code(400).send({ error: 'Write the answer first, then translate it.' });
    if (!ctx.ai.canTranslate) return reply.code(409).send({ error: 'The AI is not set up yet. Add the Anthropic key to .env.' });
    const examples = (Array.isArray(b.examples) ? b.examples : []).map((x) => String(x).trim()).filter(Boolean).slice(0, 20);
    const name = (await tenants.get(b.merchant))?.name ?? b.merchant;
    const t = await ctx.ai.translate({ merchant: b.merchant, style: typeof b.style === 'string' ? b.style.slice(0, 5000) : undefined, merchantName: name, from, to, answer: answer.slice(0, 4000), examples });
    if (!t) return reply.code(502).send({ error: 'The translation could not be made. Try again in a moment. If it keeps failing, check the AI key in .env and the monthly token limit of this merchant (Usage & billing).' });
    const check = checkTranslation(t.answer, answer);
    if (!check.ok) return reply.code(422).send({ error: `The translation was refused because ${check.reason}. Try again, or write it yourself.` });
    return { answer: t.answer, examples: t.examples };
  });

  /** Which language a text typed in the panel is written in, so the AI can write the others from it. `lang` is null when it cannot tell. */
  app.post<{ Body: { text?: string } }>(`${A}/detect-language`, async (req) => ({ lang: detectTextLanguage(String(req.body?.text ?? '').slice(0, 4000)) }));

  /** Suggests new example questions for an entry, as a draft for a person to approve one by one. The questions already on the entry are never returned again. */
  app.post<{ Body: { merchant: string; lang?: string; intentKey?: string; topic?: string; answer?: string; examples?: string[]; count?: number } }>(`${A}/suggest-questions`, async (req, reply) => {
    const b = req.body ?? ({} as never);
    if (!mayUse(req, b.merchant)) return forbidden(reply);
    const langs = ['en', 'ms', 'zh', 'vi', 'th', 'tl'] as const; type L = (typeof langs)[number];
    const lang = (b.lang ?? 'en') as L;
    if (!langs.includes(lang)) return reply.code(400).send({ error: 'Choose a language (en, ms, zh, vi, th or tl).' });
    const answer = String(b.answer ?? '').trim();
    if (!answer) return reply.code(400).send({ error: 'Write the answer first: the AI writes questions that this answer fits.' });
    if (!ctx.ai.canSuggest || !ctx.ai.suggestQuestions) return reply.code(409).send({ error: 'The AI is not set up yet. Add the Anthropic key to .env.' });
    const examples = (Array.isArray(b.examples) ? b.examples : []).map((x) => String(x).trim()).filter(Boolean).slice(0, 40);
    const count = Math.max(1, Math.min(10, Math.round(Number(b.count) || 6)));
    const name = (await tenants.get(b.merchant))?.name ?? b.merchant;
    const got = await ctx.ai.suggestQuestions({ merchant: b.merchant, merchantName: name, lang, intentKey: String(b.intentKey ?? '').slice(0, 80), topic: String(b.topic ?? '').slice(0, 60), answer: answer.slice(0, 3000), examples, count });
    if (!got) return reply.code(502).send({ error: 'The AI could not make suggestions. Try again in a moment.' });
    const seen = new Set(examples.map((x) => x.toLowerCase()));
    const questions = got.filter((x) => x.length >= 2 && x.length <= 120 && !/[<>]/.test(x) && !seen.has(x.toLowerCase()) && (seen.add(x.toLowerCase()), true)).slice(0, count);
    if (!questions.length) return reply.code(422).send({ error: 'The AI only gave questions the entry already has. Try again, or add your own.' });
    return { questions };
  });

  /** Drafts one clean answer from the replies staff gave to a group of questions (the Learning page). The draft may not contain a number, link or menu path that no staff reply has; a person edits and approves it before it is saved. */
  app.post<{ Body: { merchant: string; questions?: string[]; replies?: string[] } }>(`${A}/learning/draft-answer`, async (req, reply) => {
    const b = req.body ?? ({} as never);
    if (!mayUse(req, b.merchant)) return forbidden(reply);
    const clean = (v: unknown, n: number, len: number) => (Array.isArray(v) ? v : []).map((x) => String(x).replace(/\s+/g, ' ').trim().slice(0, len)).filter(Boolean).slice(0, n);
    const questions = clean(b.questions, 10, 200), replies = clean(b.replies, 8, 600);
    if (!replies.length) return reply.code(400).send({ error: 'There is no staff reply to write the answer from.' });
    if (!ctx.ai.canDraft || !ctx.ai.draftAnswer) return reply.code(409).send({ error: 'The AI is not set up yet. Add the Anthropic key to .env.' });
    const name = (await tenants.get(b.merchant))?.name ?? b.merchant;
    const d = await ctx.ai.draftAnswer({ merchant: b.merchant, merchantName: name, questions, replies });
    if (!d) return reply.code(502).send({ error: 'The AI could not write a draft. Try again in a moment.' });
    if (d.conflict) return reply.code(422).send({ error: 'The staff replies do not agree with each other (for example two different times or amounts), so no draft was written. Decide the right answer and write it yourself.' });
    if (!d.answer) return reply.code(422).send({ error: 'The staff replies do not contain an answer to these questions, so no draft was written.' });
    const check = checkDraft(d.answer, replies);
    if (!check.ok) return reply.code(422).send({ error: `The draft was refused because ${check.reason}. Try again, or write it yourself.` });
    return { answer: d.answer };
  });

  /* ---------- messages the bot did not understand ---------- */
  /** The messages the bot could not answer, most frequent first. Open ones come before the ones that were dealt with. */
  app.get<{ Querystring: { merchant: string } }>(`${A}/unmatched`, async (req, reply) => {
    if (!mayUse(req, req.query.merchant)) return forbidden(reply);
    const U = await mt(req.query.merchant, 'unmatched_messages'); if (!U) return [];
    const rows = await q(pool, `SELECT text, language, hits, resolved, resolution, first_seen, last_seen FROM ${U} ORDER BY resolved, hits DESC, last_seen DESC LIMIT 500`);
    return rows.map((r) => ({ text: r.text, language: r.language, hits: Number(r.hits), resolved: !!r.resolved, resolution: r.resolution ?? null, first: ago(r.first_seen), last: ago(r.last_seen) }));
  });

  /** Marks messages as dealt with (resolution "added" or "ignored"), or opens them again (resolution null). */
  app.post<{ Body: { merchant: string; texts: string[]; resolution: 'added' | 'ignored' | null } }>(`${A}/unmatched/resolve`, async (req, reply) => {
    const { merchant, texts, resolution } = req.body ?? ({} as never);
    if (!mayUse(req, merchant)) return forbidden(reply);
    if (!Array.isArray(texts) || !texts.length) return { ok: true, changed: 0 };
    if (resolution !== null && resolution !== 'added' && resolution !== 'ignored') return reply.code(400).send({ error: 'resolution must be added, ignored or null.' });
    const U = await mt(merchant, 'unmatched_messages'); if (!U) return { ok: true, changed: 0 };
    const [r] = await pool.query<import('mysql2/promise').ResultSetHeader>(`UPDATE ${U} SET resolved = ?, resolution = ? WHERE text IN (?)`, [resolution !== null, resolution, texts.map((x) => String(x).slice(0, 500))]);
    return { ok: true, changed: r.affectedRows };
  });

  /* ---------- report: how the bot is doing ---------- */
  const HELPED = new Set(['ANSWER', 'CHOICE', 'CLARIFY', 'SMALLTALK', 'ACCOUNT', 'AMOUNT', 'REFUSE']);
  /** What the bot did over the last 7 or 30 days: how many messages it handled, did not understand or handed to a person. */
  app.get<{ Querystring: { merchant: string; days?: string; test?: string; from?: string; to?: string } }>(`${A}/report`, async (req, reply) => {
    if (!mayUse(req, req.query.merchant)) return forbidden(reply);
    const includeTest = req.query.test !== '0';
    // the period: the last 7 or 30 days, or two dates the person picked (both days included, at most a year)
    const [{ today }] = await q(pool, `SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS today`);
    const dayNo = (iso: string) => Math.floor(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 86400000);
    const dayIso = (n: number) => new Date(n * 86400000).toISOString().slice(0, 10);
    const ISO = /^\d{4}-\d{2}-\d{2}$/; const custom = ISO.test(req.query.from ?? '') && ISO.test(req.query.to ?? '');
    let first = dayNo(today) - ((Number(req.query.days) === 30 ? 30 : 7) - 1), last = dayNo(today);
    if (custom) {
      first = dayNo(req.query.from!); last = dayNo(req.query.to!);
      if (last < first || last - first > 365) return reply.code(400).send({ error: 'Choose a start date before the end date, and at most one year.' });
    }
    const days = last - first + 1, start = dayIso(first), end = dayIso(last + 1), prevStart = dayIso(first - days);
    const P = [start, end];
    const D = await mt(req.query.merchant, 'bot_decisions'), M = await mt(req.query.merchant, 'chat_messages'), S = await mt(req.query.merchant, 'chat_sessions'), E = await mt(req.query.merchant, 'kb_entries'), U = await mt(req.query.merchant, 'unmatched_messages');
    const empty = { chatsBy: { members: 0, visitors: 0 }, prev: { total: 0, helped: 0, notUnderstood: 0, handedOver: 0 }, topicRates: [] as unknown[], languages: [] as unknown[], reasons: [] as unknown[], days, from: start, to: dayIso(last), total: 0, helped: 0, notUnderstood: 0, handedOver: 0, rude: 0, byDecision: {} as Record<string, number>, daily: [] as unknown[], topAnswers: [] as unknown[], topMissing: [] as unknown[], tests: 0, topTopics: [] as unknown[], handedByTopic: [] as unknown[], topKeywords: [] as unknown[], accuracy: { right: 0, wrong: 0, checked: 0, wrongRate: null as number | null }, recent: [] as unknown[] };
    if (!D || !M || !S || !E || !U) return empty;
    const where = `d.created_at >= ? AND d.created_at < ? AND d.decision <> 'HANDED'${includeTest ? '' : " AND s.source = 'live'"}`;
    const base = `FROM ${D} d JOIN ${M} m ON m.id = d.message_id JOIN ${S} s ON s.id = m.session_id WHERE ${where}`;
    const rows = await q(pool, `SELECT DATE_FORMAT(d.created_at, '%Y-%m-%d') AS day, d.decision, COUNT(*) AS n ${base} GROUP BY day, d.decision`, P);
    const byDecision: Record<string, number> = {}; const perDay = new Map<string, { total: number; helped: number; notUnderstood: number; handedOver: number }>();
    for (const r of rows) {
      const n = Number(r.n); byDecision[r.decision] = (byDecision[r.decision] ?? 0) + n;
      const d = perDay.get(r.day) ?? { total: 0, helped: 0, notUnderstood: 0, handedOver: 0 }; d.total += n;
      if (HELPED.has(r.decision)) d.helped += n; if (r.decision === 'REASK') d.notUnderstood += n; if (r.decision === 'HANDOFF') d.handedOver += n; perDay.set(r.day, d);
    }
    const sum = (f: (k: string) => boolean) => Object.entries(byDecision).filter(([k]) => f(k)).reduce((a, [, v]) => a + v, 0);
    const daily = []; for (let n = first; n <= last; n++) { const key = dayIso(n); daily.push({ day: key, ...(perDay.get(key) ?? { total: 0, helped: 0, notUnderstood: 0, handedOver: 0 }) }); }
    const top = await q(pool, `SELECT e.intent_key AS intent, COUNT(*) AS n FROM ${D} d JOIN ${M} m ON m.id = d.message_id JOIN ${S} s ON s.id = m.session_id JOIN ${E} e ON e.id = d.matched_kb_id WHERE ${where} AND d.decision = 'ANSWER' GROUP BY e.intent_key ORDER BY n DESC, e.intent_key LIMIT 8`, P);
    const missing = await q(pool, `SELECT text, hits FROM ${U} WHERE resolved = false ORDER BY hits DESC, last_seen DESC LIMIT 8`);
    const [t] = await q(pool, `SELECT COUNT(*) AS n FROM ${D} d JOIN ${M} m ON m.id = d.message_id JOIN ${S} s ON s.id = m.session_id WHERE d.created_at >= ? AND d.created_at < ? AND s.source = 'test' AND d.decision <> 'HANDED'`, P);
    // the plan's reports: top topics, topics handed to a person most, top keywords, and how often staff marked an answer wrong
    const F = await mt(req.query.merchant, 'feedback');
    const topics = await q(pool, `SELECT d.topic AS topic, COUNT(*) AS n, SUM(d.decision = 'HANDOFF') AS handed, SUM(d.decision = 'REASK') AS reask ${base} AND d.topic IS NOT NULL GROUP BY d.topic ORDER BY n DESC`, P);
    const kwRows = await q(pool, `SELECT d.keywords AS k ${base} AND d.keywords IS NOT NULL ORDER BY d.id DESC LIMIT 5000`, P);
    const kwCount = new Map<string, number>(); for (const r of kwRows) for (const w of String(r.k).split('\n')) { const x = w.trim().toLowerCase(); if (x) kwCount.set(x, (kwCount.get(x) ?? 0) + 1); }
    // the period before this one, so the report can show up or down arrows
    // who the chats are from: logged-in members (LiveChat sent a member id) or visitors
    const whoRows = await q(pool, `SELECT (s.customer_ref IS NOT NULL) AS member, COUNT(DISTINCT s.id) AS n ${base} GROUP BY member`, P);
    const chatsBy = { members: Number(whoRows.find((r) => Number(r.member) === 1)?.n ?? 0), visitors: Number(whoRows.find((r) => Number(r.member) === 0)?.n ?? 0) };
    const prevWhere = `d.created_at >= ? AND d.created_at < ? AND d.decision <> 'HANDED'${includeTest ? '' : " AND s.source = 'live'"}`;
    const prevBase = `FROM ${D} d JOIN ${M} m ON m.id = d.message_id JOIN ${S} s ON s.id = m.session_id WHERE ${prevWhere}`;
    const prevRows = await q(pool, `SELECT d.decision, COUNT(*) AS n ${prevBase} GROUP BY d.decision`, [prevStart, start]);
    const prev = { total: 0, helped: 0, notUnderstood: 0, handedOver: 0 };
    for (const r of prevRows) { const n = Number(r.n); prev.total += n; if (HELPED.has(r.decision)) prev.helped += n; if (r.decision === 'REASK') prev.notUnderstood += n; if (r.decision === 'HANDOFF') prev.handedOver += n; }
    const prevTopics = await q(pool, `SELECT d.topic AS topic, COUNT(*) AS n, SUM(d.decision = 'HANDOFF' OR d.decision = 'REASK') AS bad ${prevBase} AND d.topic IS NOT NULL GROUP BY d.topic`, [prevStart, start]);
    const prevRate = new Map(prevTopics.map((r) => [r.topic as string, Number(r.n) ? 1 - Number(r.bad) / Number(r.n) : null]));
    // which language customers write in, and where the bot understands least
    const langRows = await q(pool, `SELECT COALESCE(NULLIF(s.language, ''), 'other') AS lang, COUNT(*) AS n, SUM(d.decision = 'REASK') AS nu ${base} GROUP BY lang ORDER BY n DESC`, P);
    // why chats went to a person: the bot writes a reason for every decision; group the reasons into a few plain headings
    const whyRows = await q(pool, `SELECT d.decision, d.why, COUNT(*) AS n ${base} AND d.decision IN ('HANDOFF', 'ABUSE') GROUP BY d.decision, d.why LIMIT 3000`, P);
    const reasonCount = new Map<string, number>();
    for (const r of whyRows) { const k = handReason(String(r.decision), String(r.why ?? '')); reasonCount.set(k, (reasonCount.get(k) ?? 0) + Number(r.n)); }
    let right = 0, wrong = 0; let recent: Record<string, unknown>[] = [];
    if (F) {
      const fb = await q(pool, `SELECT v.verdict, COUNT(*) AS n FROM (SELECT d.id, (SELECT f.verdict FROM ${F} f WHERE f.decision_id = d.id ORDER BY f.id DESC LIMIT 1) AS verdict ${base}) v WHERE v.verdict IS NOT NULL GROUP BY v.verdict`, P);
      for (const r of fb) { if (r.verdict === 'right') right = Number(r.n); if (r.verdict === 'wrong') wrong = Number(r.n); }
      recent = await q(pool, `SELECT d.id, m.text AS question, d.reply_text AS answer, d.topic, DATE_FORMAT(d.created_at, '%Y-%m-%d %H:%i') AS at, (SELECT f.verdict FROM ${F} f WHERE f.decision_id = d.id ORDER BY f.id DESC LIMIT 1) AS verdict ${base} AND d.decision = 'ANSWER' ORDER BY d.id DESC LIMIT 10`, P);
    }
    return { days, from: start, to: dayIso(last), total: sum(() => true), helped: sum((k) => HELPED.has(k)), notUnderstood: byDecision.REASK ?? 0, handedOver: byDecision.HANDOFF ?? 0, rude: byDecision.ABUSE ?? 0, byDecision, daily,
      topAnswers: top.map((r) => ({ intent: r.intent, n: Number(r.n) })), topMissing: missing.map((r) => ({ text: r.text, hits: Number(r.hits) })), tests: Number(t.n),
      prev, chatsBy,
      topTopics: topics.slice(0, 8).map((r) => ({ topic: r.topic, n: Number(r.n) })),
      topicRates: topics.slice(0, 8).map((r) => { const n = Number(r.n), rate = n ? 1 - (Number(r.handed) + Number(r.reask)) / n : 0, pr = prevRate.get(r.topic) ?? null; return { topic: r.topic, n, rate, prevRate: pr }; }),
      languages: langRows.map((r) => ({ lang: r.lang, n: Number(r.n), notUnderstood: Number(r.nu) })),
      reasons: [...reasonCount].map(([reason, n]) => ({ reason, n })).sort((a, b) => b.n - a.n),
      handedByTopic: topics.map((r) => ({ topic: r.topic, handed: Number(r.handed) + Number(r.reask), total: Number(r.n) })).filter((r) => r.handed > 0).sort((a, b) => b.handed - a.handed).slice(0, 8),
      topKeywords: [...kwCount].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([word, n]) => ({ word, n })),
      accuracy: { right, wrong, checked: right + wrong, wrongRate: right + wrong ? wrong / (right + wrong) : null },
      recent: recent.map((r) => ({ id: Number(r.id), question: r.question, answer: r.answer, topic: r.topic, at: r.at, verdict: r.verdict ?? null })) };
  });

  /** Staff mark a bot answer right or wrong (or take the mark back). The report shows the share marked wrong. */
  app.post<{ Body: { merchant: string; decisionId: number; verdict: 'right' | 'wrong' | null } }>(`${A}/feedback`, async (req, reply) => {
    const { merchant, decisionId, verdict } = req.body ?? ({} as never);
    if (!mayUse(req, merchant)) return forbidden(reply);
    if (verdict !== 'right' && verdict !== 'wrong' && verdict !== null) return reply.code(400).send({ error: 'The mark must be right or wrong.' });
    const D = await mt(merchant, 'bot_decisions'), F = await mt(merchant, 'feedback'); if (!D || !F) return reply.code(404).send({ error: 'There is no such merchant.' });
    const [d] = await q(pool, `SELECT id FROM ${D} WHERE id = ?`, [Number(decisionId)]); if (!d) return reply.code(404).send({ error: 'That answer was not found.' });
    await pool.query(`DELETE FROM ${F} WHERE decision_id = ?`, [d.id]);
    if (verdict) await pool.query(`INSERT INTO ${F}(decision_id, agent_id, verdict) VALUES(?,?,?)`, [d.id, req.user!.username, verdict]);
    return { ok: true, verdict };
  });

  /** Recent customer messages that contain a word (the "Recent chats with this word" list). */
  app.get<{ Querystring: { merchant: string; word: string } }>(`${A}/keywords/samples`, async (req, reply) => {
    if (!mayUse(req, req.query.merchant)) return forbidden(reply);
    const M = await mt(req.query.merchant, 'chat_messages'); if (!M) return [];
    const like = `%${String(req.query.word ?? '').replace(/[%_\\]/g, '\\$&')}%`;
    const rows = await q(pool, `SELECT text FROM ${M} WHERE role = 'customer' AND text LIKE ? ORDER BY created_at DESC LIMIT 5`, [like]);
    return rows.map((r) => r.text as string);
  });

  app.post<{ Body: { merchant: string; words: string[]; ignored: boolean } }>(`${A}/keywords/ignore`, async (req, reply) => {
    const { merchant, words, ignored } = req.body;
    if (!mayUse(req, merchant)) return forbidden(reply);
    if (!words?.length) return { ok: true };
    const K = await mt(merchant, 'keyword_store'); if (!K) return { ok: true };
    await pool.query(`UPDATE ${K} SET status = ? WHERE word IN (?)`, [ignored ? 'ignored' : 'new', words]);
    return { ok: true };
  });

  /** Words written per week. week 0 = the last 7 days, -1 = the 7 days before, and so on. */
  app.get<{ Querystring: { merchant: string; week?: string } }>(`${A}/ranking`, async (req, reply) => {
    if (!mayUse(req, req.query.merchant)) return forbidden(reply);
    const week = Math.min(0, Math.max(-12, Number(req.query.week ?? 0) || 0));
    const DAILY = await mt(req.query.merchant, 'keyword_daily'), K = await mt(req.query.merchant, 'keyword_store');
    if (!DAILY || !K) return { rows: [], total: 0, from: '', to: '' };
    const range = async (w: number) => q(pool, `SELECT word, DATEDIFF(DATE_ADD(CURDATE(), INTERVAL ? DAY), day) AS back, hits FROM ${DAILY}
      WHERE day BETWEEN DATE_ADD(CURDATE(), INTERVAL ? DAY) AND DATE_ADD(CURDATE(), INTERVAL ? DAY)`, [w * 7, w * 7 - 6, w * 7]);
    const [cur, prev] = [await range(week), await range(week - 1)];
    const series = new Map<string, number[]>(); let total = 0;
    for (const r of cur) { const a = series.get(r.word) ?? Array(7).fill(0); a[6 - Number(r.back)] += Number(r.hits); series.set(r.word, a); total += Number(r.hits); }
    const before = new Map<string, number>(); for (const r of prev) before.set(r.word, (before.get(r.word) ?? 0) + Number(r.hits));
    const meta = new Map((await q(pool, `SELECT word, language, note, status FROM ${K}`)).map((r) => [r.word as string, r]));
    const rows = [...series.entries()].map(([w, s]) => {
      const n = s.reduce((a, b) => a + b, 0), p = before.get(w) ?? 0, m = meta.get(w);
      return { w, n, c: p ? Math.round(((n - p) / p) * 100) : 100, lg: m?.language ?? 'en', h: m?.note ?? '', series: s, ignored: m?.status === 'ignored' };
    }).sort((a, b) => b.n - a.n || a.w.localeCompare(b.w));
    const [d] = await q(pool, 'SELECT DATE_FORMAT(DATE_ADD(CURDATE(), INTERVAL ? DAY), "%b %e") AS a, DATE_FORMAT(DATE_ADD(CURDATE(), INTERVAL ? DAY), "%b %e") AS b', [week * 7 - 6, week * 7]);
    return { rows, total, from: d.a, to: d.b };
  });
}
