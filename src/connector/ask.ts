import { extractPairs, recordPairs } from '../learning/collect';
import { saveChoiceHint } from '../learning/choices';
import { matchLiveAll, pairAnswer } from '../feed/store';
import { detectTextLanguage } from '../engine/detect';
import { createHash, randomUUID } from 'node:crypto';
import type { RowDataPacket } from 'mysql2/promise';
import type { Pool } from '../db/pool';
import { Tenants, tbl } from '../db/tenants';
import { newSession, type Bot, type Button, type Session, type Turn } from '../bot/responder';
import type { Store } from '../bot/store';
import type { Lang } from '../engine/types';

/**
 * The LiveChat connector. LiveChat calls POST /api/v1/ai/ask with a question; this turns it into a bot decision and back.
 *
 *   In (LiveChat's existing format):  { question, history: [{role, text, created_at}], session_id? }   (+ optional member)
 *   Out:                              { answer, confidence, should_escalate, should_close, close_message, session_id }
 *   Also sent, for other channels and for staff: decision, topic, keywords, choices.
 *
 * The chat's memory is kept in the merchant's own database (bot_sessions), so a restart loses nothing.
 * LiveChat has no buttons, so choices are written into the answer as a numbered list, and the next message may pick one.
 */
export class AskError extends Error { constructor(public status: number, message: string) { super(message); } }

export interface Member { id: string; name: string; rank?: string }
export interface Choice { label: string; value: string }
export interface AskResponse {
  answer: string; confidence: number; should_escalate: boolean; should_close: boolean; close_message: string | null; session_id: string;
  decision: 'answer' | 'clarify' | 'handover' | 'close' | 'silent';
  /** The flow of the plan: the words the customer typed (keywords), what they want (topic), and the answer (answer_id, the knowledge base entry). */
  topic: string | null; keywords: string[]; choices: Choice[]; answer_id: number | null;
  /** True only for a plain answer that depends on nothing but the words of the question. LiveChat keeps a reply by those words for every customer, so every other reply is marked false and given a confidence under its cache limit. */
  cacheable: boolean;
  /** Set when a guided answer is finished: the details the customer gave, as one line for staff (LiveChat keeps `reason` with the message). */
  reason?: string; metadata?: { collected?: { kind: string; value: string }[]; customer?: Customer };
  /** Who the bot is talking to: a logged-in member (LiveChat sent a member id) or a visitor. The bot reads no account data either way. */
  customer: Customer;
}
export interface Customer { type: 'member' | 'visitor'; member_id: string | null; name: string | null; rank: string | null }
const customerOf = (m: { id: string; name: string; rank?: string } | null | undefined): Customer => (m ? { type: 'member', member_id: m.id, name: m.name || null, rank: m.rank ?? null } : { type: 'visitor', member_id: null, name: null, rank: null });
interface State { session: Session; choices: Button[] | null; lang: Lang | null }
export interface AskDeps { pool: Pool; bot: Bot; store: Store; timeoutMs?: number; /** 'test' for the panel's "Test the link" button: saved as a test chat, not as live traffic. Default 'live'. */ source?: 'live' | 'test' }

const SESSION_ID = /^[A-Za-z0-9._:-]{1,64}$/;
const DUPLICATE_WINDOW_MS = 10 * 60 * 1000;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const q = async <T extends RowDataPacket = RowDataPacket>(pool: Pool, sql: string, p: unknown[] = []) => (await pool.query<T[]>(sql, p))[0];

/** The customer, when the channel says who they are. Several spellings are accepted (LiveChat calls the id externalId). */
export function parseMember(raw: unknown): Member | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const id = o.id ?? o.member_id ?? o.external_id ?? o.externalId;
  if (typeof id !== 'string' && typeof id !== 'number') return null;
  const sid = String(id).trim(); if (!sid || sid.length > 255) return null;
  return { id: sid, name: String(o.name ?? '').slice(0, 255), rank: o.rank != null ? String(o.rank).slice(0, 64) : o.member_rank != null ? String(o.member_rank).slice(0, 64) : undefined };
}

/** A picture, video or file from the customer, as LiveChat tells it (only its kind and name, never the file). */
export function parseAttachment(raw: unknown): { kind: string; name: string } | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const name = typeof o.name === 'string' ? o.name.trim().slice(0, 255) : '';
  if (!name) return null;
  return { kind: typeof o.kind === 'string' ? o.kind.slice(0, 20) : 'file', name };
}

export { matchChoice } from '../bot/choices';

const OR_WORD: Record<string, string> = { en: 'or', ms: 'atau', zh: '或', vi: 'hoặc', th: 'หรือ', tl: 'o' };

/** LiveChat has no buttons, so the choices are written as one sentence: "Deposits, Withdrawals or Talk to an agent." */
function renderChoices(buttons: Button[], lang: string | null): { text: string; choices: Choice[] } {
  const l = buttons.map((b) => b.label), or = OR_WORD[lang ?? 'en'] ?? 'or';
  const text = l.length < 2 ? l.join('') : lang === 'zh' ? l.slice(0, -1).join('、') + or + l[l.length - 1] : l.slice(0, -1).join(', ') + ' ' + or + ' ' + l[l.length - 1];
  return { text: text + (lang === 'zh' ? '？' : '?'), choices: buttons.map((b) => ({ label: b.label, value: `${b.kind}:${b.key}` })) };
}

function decisionOf(turn: Turn, s: Session, hasChoices: boolean): AskResponse['decision'] {
  const d = String(turn.trace.decision ?? '');
  if (turn.locked || s.closed) return 'close';
  if (s.handed) return 'handover';
  if (hasChoices || d === 'CHOICE' || d === 'CLARIFY' || d === 'REASK') return 'clarify';
  return 'answer';
}

export async function ask(deps: AskDeps, merchant: string, body: Record<string, unknown>): Promise<AskResponse> {
  const { pool, bot, store } = deps;
  const question = typeof body.question === 'string' ? body.question.trim().slice(0, 2000) : '';
  if (!question) throw new AskError(400, 'question is required.');
  const history = Array.isArray(body.history) ? body.history : [];
  let sessionId: string | null = null;
  if (body.session_id != null && body.session_id !== '') {
    if (typeof body.session_id !== 'string' || !SESSION_ID.test(body.session_id)) throw new AskError(400, 'session_id must be up to 64 letters, digits, dots, dashes or colons.');
    sessionId = body.session_id;
  }
  // LiveChat may send who the customer is ("member"). The bot only notes it: a member id means a logged-in member, none means a visitor. It reads no account data.
  const member = parseMember(body.member);
  const file = parseAttachment(body.attachment);                     // the customer sent a picture, video or file: the question is its name

  const tenant = await new Tenants(pool).get(merchant);
  if (!tenant) throw new AskError(404, 'Unknown merchant.');
  const SESSIONS = tbl(tenant.db, 'bot_sessions'), REQUESTS = tbl(tenant.db, 'bot_requests');

  // A merchant that only LISTENS (first weeks in LiveChat): the bot stays silent, so LiveChat posts nothing and staff answer as usual. The question and the
  // staff replies LiveChat sends in `history` are saved (personal details masked) for the Learning screen. The bot answers only after an admin says so.
  const [modeRow] = await q(pool, 'SELECT bot_mode FROM merchants WHERE code = ?', [merchant]);
  if (modeRow?.bot_mode === 'listening') {
    const sid = sessionId ?? `bot_${randomUUID()}`;
    if (!file) { try { await recordPairs(pool, tenant.db, sid, extractPairs(history, question), null); } catch (e) { console.error('learning: could not save the chat', e); } }
    return { answer: '', confidence: 0, should_escalate: false, should_close: false, close_message: null, session_id: sid, decision: 'silent', topic: null, keywords: [], choices: [], answer_id: null, cacheable: false, customer: customerOf(member) };
  }

  // LiveChat sends no message id and retries when it hears nothing: the same request gets the same answer, and the chat does not move twice.
  const requestKey = sha([merchant, sessionId ?? '', member?.id ?? '', question, file ? JSON.stringify(file) : '', JSON.stringify(history)].join('\u0001'));   // who is asking is part of the request
  const [seen] = await q(pool, `SELECT response, created_at FROM ${REQUESTS} WHERE request_key = ?`, [requestKey]);
  if (seen) {
    if (Date.now() - new Date(seen.created_at).getTime() < DUPLICATE_WINDOW_MS) return JSON.parse(seen.response) as AskResponse;
    await pool.query(`DELETE FROM ${REQUESTS} WHERE request_key = ?`, [requestKey]);
  }

  const id = sessionId ?? `bot_${randomUUID()}`;
  const [row] = await q(pool, `SELECT state FROM ${SESSIONS} WHERE session_id = ?`, [id]);
  const state: State = row ? (JSON.parse(row.state) as State) : { session: newSession(id, merchant, null), choices: null, lang: null };
  state.session.merchant = merchant;
  state.session.member = member ?? state.session.member ?? null;   // who it is (member id, name, rank), kept for this chat
  const customer = customerOf(state.session.member);

  const started = Date.now();
  const fallback = (): AskResponse => {                       // slow or not ready: pass the chat to a person, never leave the customer in silence
    const cfg = bot.engine.hasMerchant(merchant) ? bot.engine.merchant(merchant) : null;
    const lang = state.lang ?? (cfg?.defaultLanguage as Lang) ?? 'en';
    const text = cfg ? (cfg.handoff[lang] ?? cfg.handoff.en ?? '') : '';
    return { answer: text, confidence: 0, should_escalate: true, should_close: false, close_message: null, session_id: id, decision: 'handover', topic: null, keywords: [], choices: [], answer_id: null, cacheable: false, customer, metadata: { customer } };
  };

  let abandoned = false;
  const work = async (): Promise<AskResponse> => {
    // Keyword pairs the merchant published: a customer message that fits a pair with an answer gets that answer (the pair with the most keywords wins).
    if (!file && !state.session.handed && !state.session.closed) {
      // A complaint, an account question, a secret or a request for a person is never answered by a pair: a person reads it (the same rules as the rest of the bot).
      const st = bot.engine.hasMerchant(merchant) ? null : (await q(pool, `SELECT handoff_complaint, handoff_account, trigger_phrases FROM ${tbl(tenant.db, 'settings')} LIMIT 1`).catch(() => []))[0];
      const person = bot.engine.needsPerson(question, merchant, { complaint: st ? !!(st.handoff_complaint ?? 1) : undefined, account: st ? !!(st.handoff_account ?? 1) : undefined, phrases: st?.trigger_phrases ? String(st.trigger_phrases).split(',').map((x: string) => x.trim()).filter(Boolean) : [] });
      const lang0 = detectTextLanguage(question) ?? state.lang ?? 'en';
      const found: Awaited<ReturnType<typeof matchLiveAll>> = [];
      if (!person) for (const x of await matchLiveAll(pool, tenant.db, question).catch(() => [])) {
        const text = await pairAnswer(pool, tenant.db, x, lang0).catch(() => null);      // a pair that points to an entry uses the entry's answer; an entry that is off (or has no answer) means the pair is skipped
        if (text) found.push({ ...x, answer: text });
      }
      const pair = found[0];
      if (pair?.answer) {
        const kws = [...new Set(found.flatMap((x) => [x.keyword, ...x.words]))];
        const answer = [...new Set(found.map((x) => String(x.answer)))].join('\n\n');         // two questions in one message: both are answered, one after the other
        const res: AskResponse = { answer, confidence: 0.95, should_escalate: false, should_close: false, close_message: null, session_id: id, decision: 'answer', topic: pair.name, keywords: kws, choices: [], answer_id: null, cacheable: false, customer };
        if (!abandoned) { await store.hear(merchant, question, state.lang ?? 'en', false, deps.source ?? 'live'); }
        return res;
      }
    }
    if (!bot.engine.hasMerchant(merchant)) return fallback();
    const s = state.session;
    if (s.handed || s.closed) return { answer: '', confidence: 0, should_escalate: s.handed, should_close: s.closed, close_message: null, session_id: id, decision: 'silent', topic: null, keywords: [], choices: [], answer_id: null, cacheable: false, customer };

    // LiveChat keeps a reply by the words of the question, for every customer: so no reply carries personal account data (it is for staff).
    // Exception: a merchant who switched it on, and a logged-in member. Those replies are never kept (cacheable false, see below).
    s.noPersonal = true;                                                                // no account answers, ever: a person takes those
    const personalOk = false;
    if (state.choices && !s.choices) s.choices = state.choices;       // a chat saved before the choices moved into the session
    state.choices = null;
    // A reply to the choices ("deposit", "depo", "2", "the first one") is read by the bot itself, so every channel behaves the same.
    s.fileNext = !!file;
    const turn: Turn | null = await bot.message(s, question);
    s.fileNext = false;
    if (!turn) return fallback();
    const cl = turn.trace.choiceLearned as { text?: string; intent?: string } | undefined;                          // the customer chose an answer for a message the rules could not place: a suggestion for staff
    if (cl?.text && cl.intent) { try { await saveChoiceHint(pool, tenant.db, cl.text, cl.intent); } catch (e) { console.error('learning: could not save the choice', e); } }

    const lang = (turn.log?.lang ?? (turn.trace.lang as Lang | undefined) ?? s.lang ?? state.lang) as Lang | null; state.lang = lang;
    let answer = turn.messages.filter((m) => m.kind === 'bot').map((m) => m.text).join('\n\n');
    let choices: Choice[] = [];
    if (turn.buttons?.length) { const r = renderChoices(turn.buttons, lang); answer = (answer ? answer + '\n\n' : '') + r.text + (turn.hint ? '\n\n' + turn.hint : ''); choices = r.choices; }
    const decision = decisionOf(turn, s, choices.length > 0);
    const cacheable = decision === 'answer' && !!turn.cacheable && !personalOk;
    const conf = Math.min(1, Math.max(0, Number(turn.trace.conf ?? 0)));
    const res: AskResponse = {
      answer, confidence: cacheable ? conf : Math.min(conf, 0.8), should_escalate: s.handed, should_close: turn.locked || s.closed,
      close_message: turn.locked || s.closed ? answer : null, session_id: id, decision,
      topic: typeof turn.trace.topic === 'string' ? turn.trace.topic : null, keywords: Array.isArray(turn.trace.kw) ? (turn.trace.kw as string[]) : [], choices,
      answer_id: decision === 'answer' && typeof turn.trace.answerId === 'number' ? turn.trace.answerId : null, cacheable,
      customer,
      ...(turn.handover ? { reason: turn.handover.reason, metadata: { collected: turn.handover.collected, customer } } : s.handed ? { metadata: { customer } } : {}),
    };
    if (!abandoned && turn.log) {
      const matched = turn.trace.decision === 'ANSWER' ? ((turn.trace.top as { id?: number } | undefined)?.id ?? null) : null;
      if (!file) await store.hear(merchant, turn.log.text, turn.log.lang, turn.log.notUnderstood, deps.source ?? 'live');
      void store.logTurn({ merchant, sessionKey: id, customerRef: (member ?? state.session.member)?.id ?? null, text: turn.log.text, lang: turn.log.lang, decision: turn.log.decision, confidence: res.confidence,
        reply: answer, matchedKbId: matched, why: String(turn.trace.why ?? '').slice(0, 500), topic: typeof turn.trace.topic === 'string' ? turn.trace.topic : null, keywords: Array.isArray(turn.trace.kw) ? (turn.trace.kw as string[]) : [], source: deps.source ?? 'live' });
    }
    return res;
  };

  const limit = deps.timeoutMs ?? 8000; let timer: NodeJS.Timeout | undefined;
  const slow = new Promise<'slow'>((resolve) => { timer = setTimeout(() => resolve('slow'), limit); });
  const safe = work().catch((e): AskResponse => { console.error('connector: the bot failed, handing over', e); return fallback(); });
  const outcome = await Promise.race([safe, slow]).finally(() => clearTimeout(timer));
  let response: AskResponse;
  if (outcome === 'slow') { abandoned = true; state.session.handed = true; response = fallback(); }
  else response = outcome;

  await pool.query(`INSERT INTO ${SESSIONS}(session_id, state, language) VALUES(?,?,?) ON DUPLICATE KEY UPDATE state = VALUES(state), language = VALUES(language)`, [id, JSON.stringify(state), state.lang]);
  await pool.query(`INSERT IGNORE INTO ${REQUESTS}(request_key, session_id, decision, latency_ms, response) VALUES(?,?,?,?,?)`, [requestKey, id, response.decision, Date.now() - started, JSON.stringify(response)]);
  if (Math.random() < 0.02) void pool.query(`DELETE FROM ${REQUESTS} WHERE created_at < DATE_SUB(NOW(), INTERVAL 1 DAY)`).catch(() => undefined);
  return response;
}
