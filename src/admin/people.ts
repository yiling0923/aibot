import type { FastifyInstance, FastifyReply } from 'fastify';
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { Pool } from '../db/pool';
import { hashPassword } from '../auth/passwords';
import { checkLogin, upsertUser } from '../auth/users';
import type { Bot } from '../bot/responder';
import { readSnapshot, writeSnapshot } from './snapshot';
import { merchantSlice, recordVersion } from './versions';
import { Tenants, tbl } from '../db/tenants';
import { parseLangs } from '../db/loadKnowledge';
import { LANGS } from '../engine/types';
import '../auth/types';

export interface PeopleCtx { pool: Pool; reloadBot: () => Promise<Bot> }

const q = async <T extends RowDataPacket = RowDataPacket>(pool: Pool, sql: string, p: unknown[] = []) => (await pool.query<T[]>(sql, p))[0];
const fail = (reply: FastifyReply, code: number, error: string) => reply.code(code).send({ error });
const TOOLS = ['deposit_status', 'withdraw_status', 'balance', 'transactions', 'points'];
const FALLBACK_MSG = {
  closing: { en: 'This chat has been closed due to inappropriate language. Thank you for understanding.', ms: 'Sembang ini ditutup kerana bahasa yang tidak sesuai. Terima kasih.', zh: '由于不当用语，本次对话已结束。感谢您的理解。', vi: 'Cuộc trò chuyện này đã được đóng vì có ngôn từ không phù hợp. Cảm ơn anh/chị đã thông cảm.', th: 'แชตนี้ถูกปิดเนื่องจากใช้ถ้อยคำไม่เหมาะสม ขอบคุณที่เข้าใจค่ะ', tl: 'Isinara na po ang chat na ito dahil sa hindi angkop na pananalita. Salamat po sa pag-unawa.' },
  handoff: { en: 'Let me connect you to our team who can help you better. Please wait a moment!', ms: 'Biar saya sambungkan anda kepada pasukan kami yang boleh membantu. Sila tunggu sebentar!', zh: '让我为您转接客服团队，请稍等片刻！', vi: 'Để mình kết nối anh/chị với nhân viên có thể hỗ trợ tốt hơn. Vui lòng đợi một chút nhé!', th: 'ขอโอนสายให้เจ้าหน้าที่ที่ช่วยได้ดียิ่งขึ้นนะคะ รอสักครู่ค่ะ!', tl: 'Ikokonekta ko po kayo sa aming team na mas makakatulong sa inyo. Maghintay lang po sandali!' },
};

/** Merchants and logins. Only an admin may use these, except changing your own password. */
export function peopleRoutes(app: FastifyInstance, ctx: PeopleCtx) {
  const { pool } = ctx; const A = '/api/admin';
  const adminOnly = (req: { user?: { role: string } }, reply: FastifyReply) => (req.user?.role === 'admin' ? true : (fail(reply, 403, 'Only an admin can do this.'), false));

  app.get(`${A}/people`, async (req, reply) => {
    if (!adminOnly(req, reply)) return;
    const merchants: RowDataPacket[] = [];
    for (const t of await new Tenants(pool).list(true)) {                      // each merchant's own database is asked
      const [m] = await q(pool, 'SELECT code, name, default_language, livechat_group_id, handoff_group_id, country, languages FROM merchants WHERE id = ?', [t.id]);
      const [st] = await q(pool, `SELECT tone FROM ${tbl(t.db, 'settings')} WHERE id = 1`); const [n] = await q(pool, `SELECT COUNT(*) AS n FROM ${tbl(t.db, 'kb_entries')}`);
      let today = 0; try { const [c] = await q(pool, `SELECT COUNT(DISTINCT m.session_id) AS n FROM ${tbl(t.db, 'chat_messages')} m JOIN ${tbl(t.db, 'chat_sessions')} s ON s.id = m.session_id WHERE s.source = 'live' AND m.created_at >= CURDATE()`); today = Number(c?.n ?? 0); } catch { /* an older database: no count */ }
      merchants.push({ ...m, status: t.status, tone: st?.tone ?? 'friendly', entries: n.n, chatsToday: today } as RowDataPacket);
    }
    const keyInfo = new Map<string, { last: Date | null }>();           // an active bot key per merchant, and when LiveChat last used it
    try { for (const r of await q(pool, 'SELECT m.code, MAX(k.last_used_at) AS last FROM bot_api_keys k JOIN merchants m ON m.id = k.merchant_id WHERE k.revoked_at IS NULL GROUP BY m.code')) keyInfo.set(r.code, { last: r.last ?? null }); } catch { /* no key table yet */ }
    const users = await q(pool, 'SELECT u.username, u.role, m.code AS merchant FROM admin_users u LEFT JOIN merchants m ON m.id = u.merchant_id ORDER BY u.role, u.username');
    return {
      merchants: merchants.map((m) => ({ code: m.code, name: m.name, language: m.default_language, tone: m.tone, status: m.status === 'active' ? 'active' : 'archived', entries: Number(m.entries), country: m.country ? String(m.country) : null, languages: parseLangs(m.languages) ?? [...LANGS], chatsToday: Number(m.chatsToday ?? 0), livechatGroup: m.livechat_group_id, handoffGroup: m.handoff_group_id,
        logins: users.filter((u) => u.merchant === m.code).map((u) => u.username),
        link: { hasKey: keyInfo.has(m.code), lastUsedAt: keyInfo.get(m.code)?.last ?? null } })),
      users: users.map((u) => ({ username: u.username, role: u.role, merchant: u.merchant })),
    };
  });

  /** Adds a merchant with an empty knowledge base. The first staff login can be created in the same step. */
  app.post<{ Body: { code: string; name: string; language?: string; tone?: string; handoffGroup?: number | null; livechatGroup?: number | null; country?: string | null; languages?: string[]; defaultEntries?: boolean; login?: { username: string; password: string } } }>(`${A}/merchants`, async (req, reply) => {
    if (!adminOnly(req, reply)) return;
    const b = req.body ?? ({} as never);
    const code = String(b.code ?? '').trim().toUpperCase(), name = String(b.name ?? '').trim();
    if (!/^[A-Z0-9_]{2,30}$/.test(code)) return fail(reply, 400, 'Code: 2-30 letters, digits or underscore, for example W88.');
    if (!name || name.length > 100) return fail(reply, 400, 'Give the merchant a name.');
    const language = ['en', 'ms', 'zh', 'vi', 'th', 'tl'].includes(String(b.language)) ? String(b.language) : 'en';
    const tone = b.tone === 'formal' ? 'formal' : 'friendly';
    const country = /^[A-Za-z]{2}$/.test(String(b.country ?? '')) ? String(b.country).toUpperCase() : null;
    const langList = Array.isArray(b.languages) ? [...new Set([language, ...b.languages.map(String)])].filter((x) => (LANGS as readonly string[]).includes(x)) : [];
    const langsCol = langList.length && langList.length < LANGS.length ? LANGS.filter((x) => langList.includes(x)).join(',') : null;      // null = all languages (the default)
    const group = (v: unknown) => (v === null || v === undefined || v === '' || Number.isNaN(Number(v)) ? null : Math.trunc(Number(v)));
    if (b.login && (!b.login.username || !b.login.password)) return fail(reply, 400, 'Login: enter a username and a password, or leave both empty.');

    // Fixed messages start from the first merchant's wording, so the new merchant works straight away.
    const tenants = new Tenants(pool); const firstTenant = (await tenants.list(true))[0];
    const [first] = firstTenant ? await q(pool, `SELECT closing_msg, handoff_msg FROM ${tbl(firstTenant.db, 'settings')} WHERE id = 1`) : [];
    const closing = first?.closing_msg ?? JSON.stringify(FALLBACK_MSG.closing), handoff = first?.handoff_msg ?? JSON.stringify(FALLBACK_MSG.handoff);
    const asText = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));

    try {
      await pool.query('INSERT INTO merchants(code, name, default_language, livechat_group_id, handoff_group_id, country, languages, bot_mode, listening_since) VALUES(?,?,?,?,?,?,?,\'listening\',NOW())', [code, name, language, group(b.livechatGroup), group(b.handoffGroup), country, langsCol]);   // a new merchant starts by listening: the bot is silent and learns until an admin starts it
    } catch (e) {
      if ((e as { code?: string }).code === 'ER_DUP_ENTRY') return fail(reply, 409, `A merchant with the code ${code} already exists (it may be archived: restore it from Merchants & logins).`);
      throw e;
    }
    try {
      const dbName = await tenants.ensure(code);                              // the merchant's own database, with all its tables
      const D = (t: string) => tbl(dbName, t);
      await pool.query(`INSERT INTO ${D('settings')}(id, tone, closing_msg, handoff_msg, kind_reply) VALUES(1,?,?,?,?)`, [tone, asText(closing), asText(handoff), '{}']);
      for (const t of TOOLS) await pool.query(`INSERT INTO ${D('tools')}(tool, enabled) VALUES(?,?)`, [t, t.endsWith('_status')]);
    } catch (e) {
      await pool.query('DELETE FROM merchants WHERE code = ?', [code]);        // do not leave a half-made merchant behind
      return fail(reply, 500, (e as Error).message);
    }

    // The default knowledge base: a copy of the first merchant's entries, as DRAFTS (their amounts are that merchant's, so a person checks them before they go live).
    let copied = 0;
    if (b.defaultEntries !== false && firstTenant) {
      try {
        const snap = await readSnapshot(pool); const tpl = firstTenant.code;
        const src = snap.kb.filter((e) => e.merchant === tpl);
        if (src.length && snap.settings[code]) {
          let id = Math.max(0, ...snap.kb.map((e) => e.id));
          snap.kb.push(...src.map((e) => ({ ...JSON.parse(JSON.stringify(e)), merchant: code, id: ++id, status: 'draft' as const, ends_on: null, dirty: undefined })));
          snap.mAliases[code] = JSON.parse(JSON.stringify(snap.mAliases[tpl] ?? []));            // the merchant's own topic words come along, so the entries find their topics
          await writeSnapshot(pool, snap, { merchants: [code], shared: false }); copied = src.length;
        }
      } catch { /* the merchant is made; it just starts empty */ }
    }

    if (b.login) {
      try { await upsertUser(pool, { username: b.login.username, password: b.login.password, role: 'staff', merchant: code }); }
      catch (e) { return fail(reply, 400, `The merchant ${code} was added, but the login was not: ${(e as Error).message}`); }
    }
    await recordVersion(pool, { kind: 'merchant', code }, req.user!.username, `Added merchant ${name} (${code})` + (copied ? ` with ${copied} default entries (drafts)` : ''), merchantSlice(await readSnapshot(pool), code));
    await ctx.reloadBot();
    return { code, name, defaultEntries: copied };
  });

  /** Archives a merchant: it leaves the lists and the dropdown, its bot key and its staff logins stop working. Nothing is erased, and Restore brings it back. */
  app.post<{ Params: { code: string }; Body: { confirm?: string } }>(`${A}/merchants/:code/archive`, async (req, reply) => {
    if (!adminOnly(req, reply)) return;
    const code = String(req.params.code ?? '').trim().toUpperCase();
    const [m] = await q(pool, "SELECT id FROM merchants WHERE code = ? AND status = 'active'", [code]); if (!m) return fail(reply, 404, 'There is no active merchant ' + code + '.');
    if (String(req.body?.confirm ?? '').trim().toUpperCase() !== code) return fail(reply, 400, 'Type the merchant code ' + code + ' to confirm.');
    if (Number((await q(pool, "SELECT COUNT(*) AS n FROM merchants WHERE status = 'active'"))[0].n) <= 1) return fail(reply, 400, 'The last merchant cannot be archived.');
    await pool.query("UPDATE merchants SET status = 'archived' WHERE id = ?", [m.id]);
    await ctx.reloadBot();
    return { archived: code };
  });
  app.post<{ Params: { code: string } }>(`${A}/merchants/:code/restore`, async (req, reply) => {
    if (!adminOnly(req, reply)) return;
    const code = String(req.params.code ?? '').trim().toUpperCase();
    const r = (await pool.query<ResultSetHeader>("UPDATE merchants SET status = 'active' WHERE code = ? AND status <> 'active'", [code]))[0];
    if (!r.affectedRows) return fail(reply, 404, 'There is no archived merchant ' + code + '.');
    await ctx.reloadBot();
    return { restored: code };
  });

  app.post<{ Body: { username: string; password: string; role: 'admin' | 'staff'; merchant?: string } }>(`${A}/users`, async (req, reply) => {
    if (!adminOnly(req, reply)) return;
    const b = req.body ?? ({} as never);
    if (b.role !== 'admin' && b.role !== 'staff') return fail(reply, 400, 'Choose admin or staff.');
    const username = String(b.username ?? '').trim().toLowerCase();
    if ((await q(pool, 'SELECT 1 FROM admin_users WHERE username = ?', [username])).length) return fail(reply, 409, `The username ${username} is already used.`);
    try { await upsertUser(pool, { username, password: String(b.password ?? ''), role: b.role, merchant: b.merchant }); }
    catch (e) { return fail(reply, 400, (e as Error).message); }
    return { username };
  });

  app.post<{ Body: { username: string; password: string } }>(`${A}/users/password`, async (req, reply) => {
    if (!adminOnly(req, reply)) return;
    const { username, password } = req.body ?? ({} as never);
    if (String(password ?? '').length < 6) return fail(reply, 400, 'Password: at least 6 characters.');
    const r = (await pool.query<ResultSetHeader>('UPDATE admin_users SET password_hash = ? WHERE username = ?', [hashPassword(password), String(username).toLowerCase()]))[0];
    return r.affectedRows ? { ok: true } : fail(reply, 404, 'No such user.');
  });

  app.post<{ Body: { username: string } }>(`${A}/users/delete`, async (req, reply) => {
    if (!adminOnly(req, reply)) return;
    const username = String(req.body?.username ?? '').toLowerCase();
    if (username === req.user!.username) return fail(reply, 400, 'You cannot remove your own login.');
    const [target] = await q(pool, 'SELECT role FROM admin_users WHERE username = ?', [username]);
    if (!target) return fail(reply, 404, 'No such user.');
    if (target.role === 'admin' && Number((await q(pool, "SELECT COUNT(*) AS n FROM admin_users WHERE role = 'admin'"))[0].n) <= 1) return fail(reply, 400, 'There must be at least one admin.');
    await pool.query('DELETE FROM admin_users WHERE username = ?', [username]);
    return { ok: true };
  });

  /** Anyone can change their own password. */
  app.post<{ Body: { current: string; password: string } }>('/api/auth/password', async (req, reply) => {
    const { current, password } = req.body ?? ({} as never);
    if (String(password ?? '').length < 6) return fail(reply, 400, 'The new password needs at least 6 characters.');
    if (!(await checkLogin(pool, req.user!.username, String(current ?? '')))) return fail(reply, 403, 'The current password is wrong.');
    await pool.query('UPDATE admin_users SET password_hash = ? WHERE username = ?', [hashPassword(password), req.user!.username]);
    return { ok: true };
  });
}
