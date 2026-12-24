import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from '../db/pool';
import { config } from '../config';

/**
 * Audit log. One row for every change an admin or staff member makes and for every sign-in:
 * who, when, from which address, what, whether it worked and, if not, why.
 * It is recorded by one hook (not inside each route), from the table below.
 * Passwords, tokens and keys are never written down, only the fact that they changed.
 */
interface Rule { method: string; path: RegExp; action: string }
const R = (method: string, path: string, action: string): Rule => ({ method, path: new RegExp('^' + path + '/?$'), action });
const M = '/api/admin/merchants/[^/]+';
export const RULES: Rule[] = [
  R('POST', '/api/auth/login', 'Sign-in'), R('POST', '/api/auth/logout', 'Sign-out'), R('POST', '/api/auth/password', 'Changed own password'),
  R('POST', '/api/admin/users', 'Added a login'), R('POST', '/api/admin/users/delete', 'Removed a login'), R('POST', '/api/admin/users/password', 'Reset a login password'),
  R('POST', '/api/admin/merchants', 'Added a merchant'), R('POST', M + '/archive', 'Archived a merchant'), R('POST', M + '/restore', 'Restored a merchant'),
  R('POST', M + '/basics', 'Changed merchant settings'), R('POST', M + '/mode', 'Changed bot mode'),
  R('POST', M + '/bot-key', 'Replaced the bot key'), R('POST', M + '/bot-key/revoke', 'Revoked the bot key'),
  R('POST', M + '/ai-key', 'Saved an AI key'), R('POST', M + '/ai-key/remove', 'Removed an AI key'),
  R('POST', M + '/livechat', 'Changed the LiveChat connection'), R('POST', M + '/livechat/remove', 'Removed the LiveChat connection'),
  R('POST', M + '/livechat/sync', 'Synced LiveChat'), R('POST', M + '/livechat/handoff', 'Changed the LiveChat handoff'),
  R('POST', M + '/api', 'Changed the customer API'),
  R('POST', '/api/admin/pairing/pairs', 'Saved pairs'), R('POST', '/api/admin/pairing/publish', 'Published pairs'), R('POST', '/api/admin/pairing/revert', 'Reverted pairs'),
  R('POST', '/api/admin/pairing/connection', 'Changed the keyword feed connection'), R('POST', '/api/admin/pairing/sync', 'Synced LiveChat keywords'),
  R('POST', '/api/admin/draft', 'Saved knowledge base changes'), R('POST', '/api/admin/publish', 'Published the knowledge base'), R('POST', '/api/admin/rollback', 'Rolled back a version'),
  R('POST', '/api/admin/remove', 'Removed an item'), R('POST', '/api/admin/translate', 'Translated answers'),
  R('POST', '/api/admin/keywords/ignore', 'Ignored a keyword'), R('POST', '/api/admin/keywords/describe', 'Described a keyword'),
  R('POST', '/api/admin/unmatched/resolve', 'Resolved a message nobody answered'), R('POST', '/api/admin/learning/choices/resolve', 'Resolved a learning item'), R('POST', '/api/admin/learning/import', 'Imported learning items'),
  R('POST', '/api/admin/billing/markup', 'Changed the billing markup'), R('POST', '/api/admin/billing/price', 'Changed an AI price'), R('POST', '/api/admin/billing/price/remove', 'Removed an AI price'),
  R('POST', '/api/reload', 'Reloaded the bot'),
];
const SECRET = /pass|token|secret|key|authorization|cookie|snapshot/i;

/** A short, safe line about what was sent: keys with small values, no secrets, no big lists. */
export function summarize(body: unknown, max = 300): string | null {
  if (!body || typeof body !== 'object') return null;
  const out: string[] = [];
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    if (v === undefined || v === null || v === '') continue;
    if (SECRET.test(k)) { out.push(`${k}: (hidden)`); continue; }
    if (Array.isArray(v)) out.push(`${k}: ${v.length} item${v.length === 1 ? '' : 's'}`);
    else if (typeof v === 'object') out.push(`${k}: …`);
    else out.push(`${k}: ${String(v).replace(/\s+/g, ' ').slice(0, 60)}`);
  }
  const s = out.join(' · ');
  return s ? s.slice(0, max) : null;
}

const merchantOf = (req: FastifyRequest): string | null => {
  const m = /^\/api\/admin\/merchants\/([^/?]+)/.exec(req.url); if (m) return decodeURIComponent(m[1]);
  const b = req.body as { merchant?: unknown; code?: unknown } | undefined;
  if (typeof b?.merchant === 'string' && b.merchant) return b.merchant;
  const q = (req.query as { merchant?: string } | undefined)?.merchant; if (q) return q;
  return req.user?.role === 'staff' ? req.user.merchant : null;
};

export interface AuditRow { id: number; at: string; username: string | null; role: string | null; merchant: string | null; action: string; detail: string | null; ok: boolean; reason: string | null; ip: string | null }
export interface AuditEntry { username?: string | null; role?: string | null; merchant?: string | null; action: string; detail?: string | null; ok: boolean; reason?: string | null; ip?: string | null }

/** Writes one row. Never throws: a broken log must not break the action. */
export async function record(pool: Pool, e: AuditEntry): Promise<void> {
  try {
    await pool.query('INSERT INTO audit_log (username, role, merchant, action, detail, ok, reason, ip) VALUES (?,?,?,?,?,?,?,?)',
      [e.username ?? null, e.role ?? null, e.merchant ?? null, e.action.slice(0, 80), e.detail?.slice(0, 400) ?? null, e.ok ? 1 : 0, e.reason?.slice(0, 300) ?? null, e.ip?.slice(0, 64) ?? null]);
  } catch { /* ignore */ }
}
export async function purgeAudit(pool: Pool, days = config.auditKeepDays): Promise<number> {
  if (!(days > 0)) return 0;
  const [r] = await pool.query('DELETE FROM audit_log WHERE at < (NOW(3) - INTERVAL ? DAY)', [Math.floor(days)]); return (r as { affectedRows?: number }).affectedRows ?? 0;
}

export interface AuditFilter { merchant?: string; scope?: string; who?: string; action?: string; result?: string; days?: number; q?: string }
function where(f: AuditFilter): { sql: string; args: unknown[] } {
  const w: string[] = [], args: unknown[] = [];
  if (f.merchant && f.scope !== 'all') { w.push('(merchant = ?)'); args.push(f.merchant); }
  if (f.who) { w.push('username = ?'); args.push(f.who); }
  if (f.action) { w.push('action = ?'); args.push(f.action); }
  if (f.result === 'ok') w.push('ok = 1'); else if (f.result === 'fail') w.push('ok = 0');
  if (f.days && f.days > 0) { w.push('at >= (NOW(3) - INTERVAL ? DAY)'); args.push(Math.floor(f.days)); }
  if (f.q?.trim()) { const like = '%' + f.q.trim().replace(/[%_\\]/g, '\\$&') + '%'; w.push('(action LIKE ? OR username LIKE ? OR detail LIKE ? OR reason LIKE ? OR ip LIKE ?)'); args.push(like, like, like, like, like); }
  return { sql: w.length ? 'WHERE ' + w.join(' AND ') : '', args };
}
const shape = (r: Record<string, unknown>): AuditRow => ({ id: Number(r.id), at: new Date(r.at as string).toISOString(), username: (r.username as string) ?? null, role: (r.role as string) ?? null, merchant: (r.merchant as string) ?? null, action: String(r.action), detail: (r.detail as string) ?? null, ok: !!r.ok, reason: (r.reason as string) ?? null, ip: (r.ip as string) ?? null });

export async function listAudit(pool: Pool, f: AuditFilter, page = 1, size = 25) {
  const { sql, args } = where(f);
  const [c] = await pool.query(`SELECT COUNT(*) n FROM audit_log ${sql}`, args); const total = Number((c as { n: number }[])[0].n);
  const [rows] = await pool.query(`SELECT * FROM audit_log ${sql} ORDER BY at DESC, id DESC LIMIT ? OFFSET ?`, [...args, size, Math.max(0, (page - 1) * size)]);
  return { total, rows: (rows as Record<string, unknown>[]).map(shape) };
}

const csvCell = (v: unknown) => { const s = v == null ? '' : String(v); return /[",\r\n]/.test(s) || /^[=+\-@]/.test(s) ? '"' + (/^[=+\-@]/.test(s) ? "'" : '') + s.replace(/"/g, '""') + '"' : s; };

export function auditRoutes(app: FastifyInstance, ctx: { pool: Pool }) {
  const { pool } = ctx; const A = '/api/admin/audit';
  const adminOnly = (req: FastifyRequest) => req.user?.role === 'admin';
  const filt = (q: Record<string, string | undefined>): AuditFilter => ({ merchant: q.merchant, scope: q.scope, who: q.who, action: q.action, result: q.result, days: q.days ? Number(q.days) : undefined, q: q.q });
  app.get<{ Querystring: Record<string, string | undefined> }>(A, async (req, reply) => {
    if (!adminOnly(req)) return reply.code(403).send({ error: 'Only an admin can see the audit log.' });
    const f = filt(req.query); const page = Math.max(1, Number(req.query.page) || 1);
    const { total, rows } = await listAudit(pool, f, page, 25);
    const { sql, args } = where({ merchant: f.merchant, scope: f.scope });
    const [p] = await pool.query(`SELECT DISTINCT username FROM audit_log ${sql} ${sql ? 'AND' : 'WHERE'} username IS NOT NULL ORDER BY username`, args);
    const [a] = await pool.query(`SELECT DISTINCT action FROM audit_log ${sql} ORDER BY action`, args);
    return { total, page, size: 25, rows, people: (p as { username: string }[]).map((x) => x.username), actions: (a as { action: string }[]).map((x) => x.action), keepDays: config.auditKeepDays };
  });
  app.get<{ Querystring: Record<string, string | undefined> }>(A + '.csv', async (req, reply) => {
    if (!adminOnly(req)) return reply.code(403).send({ error: 'Only an admin can see the audit log.' });
    const { rows } = await listAudit(pool, filt(req.query), 1, 5000);
    const head = ['When (UTC)', 'Who', 'Role', 'Merchant', 'Action', 'Details', 'Result', 'Why it failed', 'IP address'];
    const lines = [head.join(','), ...rows.map((r) => [r.at, r.username, r.role, r.merchant, r.action, r.detail, r.ok ? 'Success' : 'Failed', r.reason, r.ip].map(csvCell).join(','))];
    reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', 'attachment; filename="audit-log.csv"'); return lines.join('\r\n') + '\r\n';
  });

  // Recording: one hook for every change in the table above.
  const out = new WeakMap<FastifyRequest, string>();
  app.addHook('onSend', async (req, reply, payload) => { if (reply.statusCode >= 400 || req.url.startsWith('/api/auth/login')) out.set(req, typeof payload === 'string' ? payload : ''); return payload; });
  app.addHook('onResponse', async (req, reply) => {
    const route = req.url.split('?')[0];
    const rule = RULES.find((r) => r.method === req.method && r.path.test(route)); if (!rule) return;
    const ok = reply.statusCode < 400; let reason: string | null = null, user: { username: string | null; role: string | null } | null = req.user ? { username: req.user.username, role: req.user.role } : null;
    let body: { error?: string; message?: string; user?: { username: string; role: string } } = {};
    try { body = JSON.parse(out.get(req) || '{}'); } catch { /* not JSON */ }
    if (!ok) reason = String(body.error ?? body.message ?? `Error ${reply.statusCode}`);
    if (route === '/api/auth/login') { const b = req.body as { username?: string } | undefined; user = ok && body.user ? { username: body.user.username, role: body.user.role } : { username: String(b?.username ?? '').slice(0, 100) || null, role: null }; }
    if (!user?.username) return;
    const detail = route === '/api/auth/login' || route === '/api/auth/logout' ? null : summarize(req.body);
    await record(pool, { username: user.username, role: user.role, merchant: merchantOf(req), action: rule.action, detail, ok, reason, ip: req.ip });
  });
}
