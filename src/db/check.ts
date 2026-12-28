import 'dotenv/config';
import { getPool, closePool } from './pool';

/** Checks the database connection the way the bot uses it: who it is, what it may do, and whether each merchant database can be read.  npm run db:check */
(async () => {
  const pool = getPool();
  try {
    const one = async (sql: string) => (await pool.query(sql))[0] as Record<string, unknown>[];
    const w = (await one('SELECT CURRENT_USER() u, USER() c, DATABASE() d, VERSION() v'))[0];
    console.log(`connected as ${w.u} (asked as ${w.c}) to database ${w.d}, server ${w.v}`);
    console.log('\nPermissions of this connection:');
    for (const g of await one('SHOW GRANTS')) console.log('  ' + Object.values(g)[0]);
    const m = await one('SELECT code, status, db_name FROM merchants ORDER BY id');
    console.log(`\nMerchants (${m.length}):`);
    for (const r of m) {
      const db = String(r.db_name ?? '');
      if (!db) { console.log(`  ${r.code}: no db_name`); continue; }
      try { const [rows] = await pool.query(`SELECT COUNT(*) n FROM \`${db}\`.versions`); console.log(`  OK    ${r.code} -> ${db} (${(rows as { n: number }[])[0].n} versions)`); }
      catch (e) { console.log(`  FAIL  ${r.code} -> ${db}: ${(e as Error).message}`); }
    }
    for (const t of ['shared_versions', 'admin_users', 'audit_log']) {
      try { await pool.query(`SELECT 1 FROM ${t} LIMIT 1`); console.log(`  OK    ${t}`); } catch (e) { console.log(`  FAIL  ${t}: ${(e as Error).message}`); }
    }
  } finally { await closePool(); }
})().catch((e) => { console.error('Could not even connect:', (e as Error).message); process.exitCode = 1; });
