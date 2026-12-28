import type { RowDataPacket } from 'mysql2/promise';
import type { Pool } from '../db/pool';
import { Tenants, tbl } from '../db/tenants';
import { decryptSecret, encryptSecret, last4 } from '../secrets';
import { bestPair, fits, matchAll, type Pair } from './words';
import { FeedClient, type FeedSentence } from './client';
import { subWords } from './words';

const q = async <T extends RowDataPacket = RowDataPacket>(pool: Pool, sql: string, p: unknown[] = []) => (await pool.query<T[]>(sql, p))[0];
const json = <T>(v: unknown, d: T): T => { try { return (typeof v === 'string' ? JSON.parse(v) : v ?? d) as T; } catch { return d; } };
export type FetchFn = typeof fetch;

export interface Connection { configured: boolean; baseUrl: string | null; last4: string | null }

export async function readConnection(pool: Pool, code: string): Promise<Connection & { token: string | null }> {
  const [m] = await q(pool, 'SELECT feed_base_url, feed_token_enc, feed_token_last4 FROM merchants WHERE code = ?', [code]);
  const token = m?.feed_token_enc ? decryptSecret(m.feed_token_enc) : null;
  return { configured: !!m?.feed_base_url, baseUrl: m?.feed_base_url ?? null, last4: m?.feed_token_last4 ?? null, token };
}
export async function saveConnection(pool: Pool, code: string, baseUrl: string, token?: string) {
  const url = baseUrl.trim().replace(/\/+$/, ''); if (!/^https?:\/\/[^\s]+$/i.test(url)) throw new Error('Write the LiveChat address like https://livechat.example.com');
  if (token) await pool.query('UPDATE merchants SET feed_base_url = ?, feed_token_enc = ?, feed_token_last4 = ? WHERE code = ?', [url, encryptSecret(token), last4(token), code]);
  else await pool.query('UPDATE merchants SET feed_base_url = ? WHERE code = ?', [url, code]);
}

const MAX_KEYWORDS = 20, TOP_SYNC = 8, PER_RUN = 600, KEEP = 800;

/** Pulls the keywords and, for the most used ones, the newest customer sentences since last time (kept per keyword with LiveChat's next_after_id), then finds the sub keywords. */
const running = new Set<string>();                                            // a merchant is read by one sync at a time (the timer and the button must not overlap)
export async function syncFeed(pool: Pool, code: string, fetchFn: FetchFn = fetch): Promise<{ keywords: number; sentences: number }> {
  if (running.has(code)) return { keywords: 0, sentences: 0 };
  running.add(code);
  try { return await syncFeed0(pool, code, fetchFn); } finally { running.delete(code); }
}

/** The timer's job: reads the feed of every active merchant that has a LiveChat feed set. One merchant failing does not stop the others. */
export async function syncAllFeeds(pool: Pool, fetchFn: FetchFn = fetch): Promise<{ merchant: string; ok: boolean }[]> {
  const rows = await q(pool, "SELECT code FROM merchants WHERE status = 'active' AND feed_base_url IS NOT NULL AND feed_base_url <> '' AND feed_token_enc IS NOT NULL");
  const out: { merchant: string; ok: boolean }[] = [];
  for (const r of rows) { try { await syncFeed(pool, String(r.code), fetchFn); out.push({ merchant: String(r.code), ok: true }); } catch { out.push({ merchant: String(r.code), ok: false }); } }
  return out;
}

async function syncFeed0(pool: Pool, code: string, fetchFn: FetchFn): Promise<{ keywords: number; sentences: number }> {
  const t = await new Tenants(pool).get(code); if (!t) throw new Error('There is no such merchant.');
  const c = await readConnection(pool, code); if (!c.baseUrl) throw new Error('Set the LiveChat address for this merchant first.');
  const feed = new FeedClient(c.baseUrl, c.token, fetchFn);
  const K = tbl(t.db, 'kw_feed_keywords'), W = tbl(t.db, 'kw_feed_words'), S = tbl(t.db, 'kw_feed_sentences'), C = tbl(t.db, 'kw_feed_cursor');
  const { keywords } = await feed.keywords('last_30_days', MAX_KEYWORDS);
  for (const k of keywords) await pool.query(`INSERT INTO ${K}(keyword, spellings, occurrences, sentences, chats, customers, synced_at) VALUES(?,?,?,?,?,?,NOW())
    ON DUPLICATE KEY UPDATE spellings = VALUES(spellings), occurrences = VALUES(occurrences), sentences = VALUES(sentences), chats = VALUES(chats), customers = VALUES(customers), synced_at = NOW()`,
    [k.keyword, JSON.stringify(k.spellings ?? []), k.occurrences, k.sentences, k.chats, k.customers]);
  let total = 0;
  for (const k of keywords.slice(0, TOP_SYNC)) {
    const [cur] = await q(pool, `SELECT after_id FROM ${C} WHERE keyword = ?`, [k.keyword]);
    let after = Number(cur?.after_id ?? 0), got = 0;
    for (let page = 0; page < 3 && got < PER_RUN; page++) {
      const r = await feed.sentences(k.keyword, { afterId: after, limit: 200 });
      for (const s of r.sentences as FeedSentence[]) {
        await pool.query(`INSERT IGNORE INTO ${S}(message_id, keyword, text, customer_id, sent_at) VALUES(?,?,?,?,?)`,
          [s.message_id, k.keyword, String(s.text).slice(0, 1000), s.customer_id ? String(s.customer_id).slice(0, 80) : null, new Date(s.sent_at)]);
      }
      got += r.sentences.length; total += r.sentences.length; after = r.next_after_id;
      if (!r.has_more) break;
    }
    await pool.query(`INSERT INTO ${C}(keyword, after_id) VALUES(?,?) ON DUPLICATE KEY UPDATE after_id = VALUES(after_id)`, [k.keyword, after]);
    await pool.query(`DELETE FROM ${S} WHERE keyword = ? AND message_id NOT IN (SELECT message_id FROM (SELECT message_id FROM ${S} WHERE keyword = ? ORDER BY message_id DESC LIMIT ${KEEP}) x)`, [k.keyword, k.keyword]);
    const texts = (await q(pool, `SELECT text FROM ${S} WHERE keyword = ?`, [k.keyword])).map((r) => String(r.text));
    await pool.query(`DELETE FROM ${W} WHERE keyword = ?`, [k.keyword]);
    for (const w of subWords(texts, k.keyword, k.spellings ?? [])) await pool.query(`INSERT INTO ${W}(keyword, word, n) VALUES(?,?,?)`, [k.keyword, w.word, w.n]);
  }
  await pool.query(`INSERT INTO ${tbl(t.db, 'kw_meta')}(k, v) VALUES('synced_at', NOW()) ON DUPLICATE KEY UPDATE v = NOW()`);
  return { keywords: keywords.length, sentences: total };
}

const cleanPair = (p: Partial<Pair>, i: number) => ({
  keyword: String(p.keyword ?? '').trim().toLowerCase().slice(0, 80), name: String(p.name ?? '').trim().slice(0, 120) || 'New pair',
  words: [...new Set((Array.isArray(p.words) ? p.words : []).map((w) => String(w).trim().toLowerCase().slice(0, 80)).filter(Boolean))].slice(0, 6),
  answer: p.answer ? String(p.answer).trim().slice(0, 2000) || null : null, position: i,
  entry: p.entry ? String(p.entry).trim().slice(0, 120) || null : null,
  sentences: [...new Set((Array.isArray(p.sentences) ? p.sentences : []).map((x) => String(x).trim().slice(0, 1000)).filter(Boolean))].slice(0, 100),
});

export async function readPairs(pool: Pool, db: string, live = false): Promise<Pair[]> {
  const rows = await q(pool, `SELECT id, keyword, name, words, answer, sentences, entry_key FROM ${tbl(db, live ? 'kw_pairs_live' : 'kw_pairs')} ORDER BY position, id`);
  return rows.map((r) => ({ id: Number(r.id), keyword: r.keyword, name: r.name, words: json<string[]>(r.words, []), answer: r.answer ?? null, sentences: json<string[]>(r.sentences, []), entry: r.entry_key ?? null }));
}
/** Saves the whole draft list (what the page shows). Pairs with no words are not pairs yet and are left out. */
export async function saveDraft(pool: Pool, db: string, pairs: Partial<Pair>[]): Promise<Pair[]> {
  const T = tbl(db, 'kw_pairs'), list = pairs.map(cleanPair).filter((p) => p.keyword && (p.words.length || p.sentences.length));
  await pool.query(`DELETE FROM ${T}`);
  for (const p of list) await pool.query(`INSERT INTO ${T}(keyword, name, words, answer, position, sentences, entry_key) VALUES(?,?,?,?,?,?,?)`, [p.keyword, p.name, JSON.stringify(p.words), p.answer, p.position, JSON.stringify(p.sentences), p.entry]);
  return readPairs(pool, db);
}
export async function publish(pool: Pool, db: string): Promise<number> {
  const live = tbl(db, 'kw_pairs_live');
  await pool.query(`DELETE FROM ${live}`);
  await pool.query(`INSERT INTO ${live}(id, keyword, name, words, answer, position, sentences, entry_key) SELECT id, keyword, name, words, answer, position, sentences, entry_key FROM ${tbl(db, 'kw_pairs')}`);
  await pool.query(`INSERT INTO ${tbl(db, 'kw_meta')}(k, v) VALUES('published_at', NOW()) ON DUPLICATE KEY UPDATE v = NOW()`);
  return (await readPairs(pool, db, true)).length;
}

/** Undo: the draft list becomes a copy of what is live. */
export async function revert(pool: Pool, db: string): Promise<number> {
  const draft = tbl(db, 'kw_pairs');
  await pool.query(`DELETE FROM ${draft}`);
  await pool.query(`INSERT INTO ${draft}(keyword, name, words, answer, position, sentences, entry_key) SELECT keyword, name, words, answer, position, sentences, entry_key FROM ${tbl(db, 'kw_pairs_live')}`);
  return (await readPairs(pool, db)).length;
}

export async function spellingsMap(pool: Pool, db: string): Promise<Map<string, string[]>> {
  const rows = await q(pool, `SELECT keyword, spellings FROM ${tbl(db, 'kw_feed_keywords')}`);
  return new Map(rows.map((r) => [String(r.keyword), json<string[]>(r.spellings, [])]));
}

/** The published pair that fits a customer's message best, or null. Used by the bot at answer time. */
export async function matchLive(pool: Pool, db: string, text: string): Promise<Pair | null> {
  const pairs = await readPairs(pool, db, true); if (!pairs.length) return null;
  const sp = await spellingsMap(pool, db);
  return bestPair(text, pairs, (k) => sp.get(k) ?? []);
}

/** All the pairs a message asks about (one per main keyword), live ones, in the order written. */
export async function matchLiveAll(pool: Pool, db: string, text: string): Promise<Pair[]> {
  const pairs = await readPairs(pool, db, true); if (!pairs.length) return [];
  const sp = await spellingsMap(pool, db);
  return matchAll(text, pairs, (k) => sp.get(k) ?? []);
}

/** For the page: how many of the saved sentences of each keyword fit one of the draft pairs. */
export async function coverage(pool: Pool, db: string, pairs: Pair[]): Promise<Record<string, { matched: number; total: number }>> {
  const sp = await spellingsMap(pool, db), out: Record<string, { matched: number; total: number }> = {};
  for (const r of await q(pool, `SELECT keyword, text FROM ${tbl(db, 'kw_feed_sentences')}`)) {
    const o = (out[r.keyword] ??= { matched: 0, total: 0 }); o.total++;
    if (pairs.some((p) => p.keyword === r.keyword && fits(String(r.text), p, sp.get(p.keyword) ?? []))) o.matched++;
  }
  return out;
}

/** The saved customer sentences of one keyword, newest first, for the left list of the page. */
export async function listSentences(pool: Pool, db: string, keyword: string, search = '', limit = 300): Promise<{ sentences: { id: number; text: string }[]; total: number }> {
  const S = tbl(db, 'kw_feed_sentences'), like = '%' + search.replace(/[\\%_]/g, (m) => '\\' + m) + '%';
  const where = search ? 'keyword = ? AND text LIKE ?' : 'keyword = ?', args = search ? [keyword, like] : [keyword];
  const rows = await q(pool, `SELECT message_id, text FROM ${S} WHERE ${where} ORDER BY sent_at DESC, message_id DESC LIMIT ${Math.max(1, Math.min(500, Math.floor(limit)))}`, args);
  const [c] = await q(pool, `SELECT COUNT(*) AS n FROM ${S} WHERE ${where}`, args);
  return { sentences: rows.map((r) => ({ id: Number(r.message_id), text: String(r.text) })), total: Number(c?.n ?? 0) };
}

/** The answer of a Knowledge base entry in the customer's language (then English, then any language that has one). Null when the entry is missing, switched off (draft), past its end date, or still says TO WRITE: the pair is then skipped. */
export async function entryAnswer(pool: Pool, db: string, key: string, lang: string): Promise<string | null> {
  const rows = await q(pool, `SELECT t.language, t.answer_text FROM ${tbl(db, 'kb_entries')} e JOIN ${tbl(db, 'kb_translations')} t ON t.kb_id = e.id WHERE e.intent_key = ? AND e.status = 'live' AND (e.valid_to IS NULL OR e.valid_to >= CURDATE())`, [key]);
  const ok = rows.filter((r) => String(r.answer_text ?? '').trim() && !/^\s*TO WRITE:/i.test(String(r.answer_text)));
  const pick = ok.find((r) => r.language === lang) ?? ok.find((r) => r.language === 'en') ?? ok[0];
  return pick ? String(pick.answer_text).trim() : null;
}

/** What the bot would say for a pair: the entry's answer if the pair points to an entry, else the text typed in the pair. */
export async function pairAnswer(pool: Pool, db: string, pair: Pair, lang: string): Promise<string | null> {
  return pair.entry ? entryAnswer(pool, db, pair.entry, lang) : pair.answer || null;
}

/** For the Knowledge base page: how many pairs (and how many customer sentences) point to each entry. Counts the saved draft, which is what the Pairing page shows. */
export async function entryUsage(pool: Pool, db: string): Promise<Record<string, { pairs: number; sentences: number }>> {
  const out: Record<string, { pairs: number; sentences: number }> = {};
  for (const p of await readPairs(pool, db)) if (p.entry) { const o = (out[p.entry] ??= { pairs: 0, sentences: 0 }); o.pairs++; o.sentences += p.sentences?.length ?? 0; }
  return out;
}
