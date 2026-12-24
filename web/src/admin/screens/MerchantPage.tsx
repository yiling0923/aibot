import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { api } from '../../lib/api';
import { usePanel } from '../store';
import { Modal, Pill } from '../ui';
import { useT } from '../i18n';

interface KeyRow { id: number; prefix: string; createdBy: string | null; createdAt: string; lastUsedAt: string | null }
interface AiRow { provider: 'anthropic' | 'openai'; configured: boolean; last4: string | null; updatedAt: string | null; updatedBy: string | null; using: 'merchant' | 'shared' | 'none' }
interface CheckItem { key: string; title: string; state: 'done' | 'todo' | 'optional' | 'warn'; detail: string; action?: { to: 'users' | 'key' | 'livechat' | 'imp' | 'kb' | 'lchat' | 'learn'; label: string } }
interface Setup { items: CheckItem[]; done: number; total: number }
interface Conn {
  setup: Setup;
  merchant: { code: string; name: string; language: string; tone: string; entries: number; logins: string[] };
  livechat: { baseUrl: string; askUrl: string; keys: KeyRow[]; stoppedKeys: number; liveChats7d: number; lastLiveChat: string | null };
  ai: Record<'anthropic' | 'openai', AiRow>;
}
interface LcLink { configured: boolean; baseUrl: string | null; email: string | null; handoffAfterReplies: number | null; syncedAt: string | null; error: string | null }
interface LinkTest { ok: boolean; ms: number; hasKey: boolean; answer: string; decision: string; choices: { label: string }[] }

type TF = (s: string, v?: Record<string, string | number>) => string;
const when = (iso: string | null, T: TF) => (iso ? new Date(iso).toLocaleString() : T('never'));
/** The detail line of a checklist item from the server, in the panel language. The ones with numbers or dates are matched and written out again. */
const tDetail = (T: TF, x: string): string => {
  let m: RegExpMatchArray | null;
  if ((m = x.match(/^(\d+) staff logins? can sign in to the panel\.$/))) return T(m[1] === '1' ? '1 staff login can sign in to the panel.' : '{n} staff logins can sign in to the panel.', { n: m[1] });
  if ((m = x.match(/^LiveChat last called the bot on (.*) \(UTC\)\.$/))) return T('LiveChat last called the bot on {d} (UTC).', { d: m[1] });
  if ((m = x.match(/^(\d+) live answers are ready\.$/))) return T('{n} live answers are ready.', { n: m[1] });
  if ((m = x.match(/^Only (\d+) live answers? (?:is|are) ready\. Aim for at least (\d+)\.(?: (\d+) (?:is a draft|are drafts): set the good ones live and publish\.)?$/)))
    return T(m[1] === '1' ? 'Only 1 live answer is ready. Aim for at least {a}.' : 'Only {n} live answers are ready. Aim for at least {a}.', { n: m[1], a: m[2] }) + (m[3] ? ' ' + T(m[3] === '1' ? '1 is a draft: set the good ones live and publish.' : '{d} are drafts: set the good ones live and publish.', { d: m[3] }) : '');
  if ((m = x.match(/^(\d+) (?:entry still says|entries still say) TO WRITE\./))) return T(m[1] === '1' ? '1 entry still says TO WRITE. The bot ignores it until the real answer is written.' : '{n} entries still say TO WRITE. The bot ignores them until the real answer is written.', { n: m[1] });
  if ((m = x.match(/^(\d+) chats? so far \(tests and real customers\)\.$/))) return T(m[1] === '1' ? '1 chat so far (tests and real customers).' : '{n} chats so far (tests and real customers).', { n: m[1] });
  return T(x);
};
const LANG: Record<string, string> = { en: 'English', ms: 'Malay', zh: 'Chinese', vi: 'Vietnamese', th: 'Thai', tl: 'Filipino' };

/** One merchant: what LiveChat needs to reach its bot, its bot key, its own AI keys, and a button that tests the link. Admin only. */
export default function MerchantPage() {
  const p = usePanel(); const nav = useNavigate(); const { t: T, lang } = useT(); const zh = lang === 'zh'; const { code = '' } = useParams();
  const [c, setC] = useState<Conn | null>(null); const [err, setErr] = useState('');
  const [tab, setTab] = useState<'conn' | 'ai' | 'logins'>('conn'); const [arch, setArch] = useState<string | null>(null);        // the Archive window: the code typed so far
  const [fresh, setFresh] = useState<string | null>(null);        // a key just made: shown once
  const [test, setTest] = useState<LinkTest | null>(null); const [busy, setBusy] = useState('');
  const load = useCallback(async () => {
    try { setC(await api<Conn>(`/api/admin/merchants/${encodeURIComponent(code)}/connection`)); setErr(''); } catch (e) { setErr((e as Error).message); }
  }, [code]);
  useEffect(() => { setC(null); setFresh(null); setTest(null); setTab('conn'); void load(); }, [load]);
  // While the bot waits for the first call from LiveChat, look again every few seconds, so the green "connected" line appears by itself.
  const waiting = !!c && !!c.livechat.keys[0] && (!c.livechat.keys[0].lastUsedAt || Date.now() - new Date(c.livechat.keys[0].lastUsedAt).getTime() > 30 * 60000);
  useEffect(() => { if (!waiting) return; const id = setInterval(() => { void load(); }, 8000); return () => clearInterval(id); }, [waiting, load]);
  const copy = async (text: string) => { try { await navigator.clipboard.writeText(text); p.toast(T('Copied')); } catch { p.toast(T('Could not copy. Select the text and copy it.')); } };
  const run = async (label: string, fn: () => Promise<void>) => { setBusy(label); try { await fn(); } catch (e) { p.toast((e as Error).message); } finally { setBusy(''); } };

  if (err) return <div className="card"><h2>{T('Merchant')}</h2><div className="sub">{err}</div><button className="btn" type="button" onClick={() => nav('/admin/users')}>{T('Back to merchants')}</button></div>;
  if (!c) return <div className="card"><div className="sub">{T('Loading…')}</div></div>;
  const { merchant: m, livechat: lc } = c; const key = lc.keys[0];

  const makeKey = () => run('key', async () => {
    if (key && !confirm(T('Replace the key? The current key stops working at once, and LiveChat will be cut off until you paste the new key into it.'))) return;
    const r = await api<{ key: string }>(`/api/admin/merchants/${m.code}/bot-key`, { replace: true });
    setFresh(r.key); await load();
  });
  const stopKey = () => run('stop', async () => {
    if (!confirm(T('Stop the key? LiveChat will get no answers from the bot until you make a new key.'))) return;
    await api(`/api/admin/merchants/${m.code}/bot-key/revoke`, {}); setFresh(null); await load(); p.toast(T('Key stopped'));
  });
  const runTest = () => run('test', async () => setTest(await api<LinkTest>(`/api/admin/merchants/${m.code}/test-link`, { question: 'Can you help?' })));

  const archive = () => run('archive', async () => {
    await api(`/api/admin/merchants/${encodeURIComponent(m.code)}/archive`, { confirm: arch });
    setArch(null); await p.reloadAll(); p.toast(T('Archived {n}. Nothing was erased: you can restore it in Merchants & logins.', { n: m.name })); nav('/admin/users');
  });
  const aiOwn = Object.values(c.ai).some((r) => r.using === 'merchant'), aiShared = Object.values(c.ai).some((r) => r.using === 'shared');
  return (
    <div className="mpage mgrid">
      <div className="mhead"><div><h1 className="pagetitle">{m.name} <span className="mcodepill">{m.code}</span> <Pill c="ok">{T('Active')}</Pill></h1>
        <div className="sub">{T("Everything LiveChat needs to reach this merchant's bot.")}</div></div>
        <button className="btn" type="button" onClick={() => nav('/admin/users')}>← {T('All merchants')}</button></div>
      <aside className="mside">
        <SetupChecklist s={c.setup} code={m.code} onMakeKey={makeKey} />
        <div className="card mkvs">
          <div className="mkv"><span>{T('Answers')}</span><b>{m.entries}</b></div><div className="mkv"><span>{T('Main language')}</span><b>{T(LANG[m.language] ?? m.language)}</b></div>
          <div className="mkv"><span>{T('Tone')}</span><b>{T(m.tone[0].toUpperCase() + m.tone.slice(1))}</b></div><div className="mkv"><span>{T('Real chats, 7 days')}</span><b>{lc.liveChats7d}</b></div></div>
      </aside>
      <div className="mmain">
      <div className="mtabs"><div className="segs" role="group" aria-label={T('Merchant sections')}>{([['conn', 'Connection'], ['ai', 'AI & usage'], ['logins', 'Logins']] as const).map(([k, l]) => <button key={k} type="button" aria-pressed={tab === k} onClick={() => setTab(k)}>{T(l)}</button>)}</div></div>
      {tab === 'conn' && <>
      <Step n={1} done={!!key} title={T('LiveChat connection')} badge={T(key ? 'Bot key active' : 'No bot key yet')} tone={key ? 'ok' : 'warn'}
        sub={zh ? <>在 LiveChat 里打开这个商户的 <b>Chat → AI Bot</b> 页面，打开机器人，并粘贴下面两个值。</> : <>In LiveChat, open this merchant's <b>Chat → AI Bot</b> page, switch the bot on, and paste the two values below.</>}>
        <Row label={T('1 · Bot address (LiveChat → "API URL")')}><div className="mrow"><input readOnly value={lc.baseUrl} onFocus={(e) => e.target.select()} style={{ flexGrow: 1 }} aria-label={T('Bot address')} /><button className="btn" type="button" onClick={() => void copy(lc.baseUrl)}>{T('Copy')}</button><button className="btn pri" type="button" disabled={busy === 'test'} title={T("Sends “Can you help?” to the bot the way LiveChat does, using this merchant's answers. It shows the bot's side only; it cannot see whether LiveChat can reach this address. Saved as a test chat.")} onClick={runTest}>{T(busy === 'test' ? 'Testing…' : 'Test the link')}</button></div></Row>
        {test && (
          <div className="note" style={{ marginTop: 8, background: test.ok && test.hasKey ? 'var(--okbg)' : test.ok ? 'var(--warnbg)' : 'var(--badbg)' }}>
            <b>{T('The bot answered in {ms} ms', { ms: test.ms })}</b> ({test.decision}).{!test.hasKey && ' ' + T('Warning: there is no active key yet, so LiveChat cannot get this answer.')}
            <div style={{ whiteSpace: 'pre-wrap', marginTop: 6 }}>{test.answer}</div>
          </div>
        )}
        <div className="sub mhint">{zh ? <>LiveChat 会自己加上 <span className="mono">/api/v1/ai/ask</span>。如果 LiveChat 运行在另一台电脑或 Docker 里，<span className="mono">localhost</span> 在那里不起作用：请使用那台电脑访问这个机器人的地址，或在 .env 里设置 <span className="mono">PUBLIC_URL</span>。</> : <>LiveChat adds <span className="mono">/api/v1/ai/ask</span> itself. If LiveChat runs on another computer or in Docker, <span className="mono">localhost</span> will not work from there: use the address that computer uses to reach this bot, or set <span className="mono">PUBLIC_URL</span> in .env.</>}</div>
        <Row label={T('2 · Bot key (LiveChat → "API Key")')}>
        {fresh ? (
          <div className="note" style={{ background: 'var(--okbg)' }}>
            <b>{T('Copy this key now. It is shown only once.')}</b>
            <div className="mrow" style={{ marginTop: 8 }}><input readOnly className="mono" value={fresh} onFocus={(e) => e.target.select()} style={{ flexGrow: 1 }} /><button className="btn pri" type="button" onClick={() => void copy(fresh)}>{T('Copy key')}</button></div>
            <div className="sub" style={{ marginTop: 6 }}>{T("Paste it into LiveChat's API Key box and save. The bot cannot show it again, only make a new one.")}</div>
          </div>
        ) : key ? (
          <div className="keyline"><span className="mono">{key.prefix}…</span><Pill c="ok">{T('Active')}</Pill>
            <details className="kdet"><summary>{T('Details')}</summary><span className="sub">{T('Made')} {when(key.createdAt, T)}{key.createdBy ? ' ' + T('by {u}', { u: key.createdBy }) : ''} · {T('last used by LiveChat:')} {when(key.lastUsedAt, T)}{lc.stoppedKeys ? ' · ' + T(lc.stoppedKeys > 1 ? '{n} older keys stopped' : '1 older key stopped', { n: lc.stoppedKeys }) : ''}</span></details></div>
        ) : <div className="sub">{T('No key yet. LiveChat cannot use the bot until you make one.')}</div>}
        <div className="mrow" style={{ marginTop: 8 }}>
          <button className={'btn' + (key ? '' : ' pri')} type="button" disabled={busy === 'key'} onClick={makeKey}>{T(key ? 'Replace key' : 'Make key')}</button>
          {key && <button className="btn danger" type="button" disabled={busy === 'stop'} onClick={stopKey}>{T('Stop key')}</button>}
        </div>
        </Row>
        {key && (key.lastUsedAt
          ? (Date.now() - new Date(key.lastUsedAt).getTime() < 30 * 60000
            ? <div className="note" role="status" style={{ background: 'var(--okbg)', marginTop: 10 }}><b>✓ {T('LiveChat is connected.')}</b> {T('Its last call to the bot: {d}.', { d: when(key.lastUsedAt, T) })}</div>
            : <div className="note" role="status" style={{ background: 'var(--warnbg)', marginTop: 10 }}><b>{T('LiveChat has not called the bot lately.')}</b> {T('Its last call with this key was {d}. If the bot does not answer now, LiveChat is not using this key: check that the same merchant is chosen in LiveChat, its AI Bot is on, and the key and address there are these ones.', { d: when(key.lastUsedAt, T) })}</div>)
          : <div className="note" role="status" style={{ background: 'var(--warnbg)', marginTop: 10 }}><b>{T('Waiting for LiveChat…')}</b> {T('The bot cannot see inside LiveChat. This turns green when LiveChat calls the bot with this key: paste the key in LiveChat, switch the bot on, and send a test message. This page looks again every few seconds.')}</div>)}
      </Step>

      <HandoffSync code={m.code} />
      </>}
      {tab === 'ai' && <>

      <Step n={3} done={aiOwn || aiShared} title={T('AI keys')} badge={T(aiOwn ? 'Own key' : aiShared ? 'Using shared key' : 'AI off')} tone={aiOwn ? 'ok' : aiShared ? 'info' : ''}
        sub={zh ? <>可选。有自己的密钥时，这个商户的 AI 用量记在它自己的账户上。没有时，机器人使用 <span className="mono">.env</span> 里的共用密钥，或在没有 AI 的情况下运行。密钥加密保存，只会显示最后 4 个字符。</> : <>Optional. With its own key, this merchant's AI use is billed to its own account. Without one, the bot uses the shared key from <span className="mono">.env</span>, or runs without AI. Keys are saved encrypted and only the last 4 characters are ever shown.</>}>
        <AiKeyRow code={m.code} provider="anthropic" title="Claude (Anthropic)" help="Picks the right answer when no keyword matches, describes new keywords, and translates answers." row={c.ai.anthropic} onChange={load} />
        <AiKeyRow code={m.code} provider="openai" title="ChatGPT (OpenAI)" help="Only used to reword replies, and only if OPENAI_MODEL is set in .env." row={c.ai.openai} onChange={load} />
      </Step>
      <div className="card"><div className="mrow sp2"><div><b>{T('Usage & billing')}</b><div className="sub">{T('Tokens, calls and cost for this merchant are on the Usage & billing page.')}</div></div><button className="btn" type="button" onClick={() => nav('/admin/billing')}>{T('Open Usage & billing')} →</button></div></div>
      </>}
      {tab === 'logins' && <div className="card mlog"><div className="mhd"><div className="mdot" aria-hidden="true">👥</div><div className="mhb"><h3>{T('Logins')} <Pill>{m.logins.length}</Pill></h3><div className="sub">{T('Staff can only see their own merchant.')}</div></div>
        <button className="btn pri" type="button" onClick={() => nav('/admin/users')}>＋ {T('Manage logins')}</button></div>
        {m.logins.length ? <table className="mtable"><thead><tr><th>{T('Username')}</th><th>{T('Role')}</th></tr></thead><tbody>{m.logins.map((l) => <tr key={l}><td><b>{l}</b></td><td>{T('Staff')}</td></tr>)}</tbody></table> : <div className="sub mpad">{T('No staff login yet')}</div>}</div>}
      <div className="card dangerzone"><div className="mrow sp2"><div><b>{T('Archive this merchant')}</b><div className="sub">{T('It leaves the lists, and its bot key and staff logins stop working. Nothing is erased: you can restore it later.')}</div></div>
        <button className="btn danger" type="button" onClick={() => setArch('')}>{T('Archive merchant')}</button></div></div>
      {arch !== null && <Modal small label={T('Archive merchant')} onClose={() => setArch(null)}>
        <h2>{T('Archive {n}?', { n: m.name })}</h2>
        <p>{T('Customers of this merchant get no answers from the bot, and its staff cannot sign in. The answers, chats and settings stay saved. LiveChat is not changed: remove or switch off the merchant there yourself.')}</p>
        <label className="fld"><span>{T('Type the merchant code {c} to confirm', { c: m.code })}</span><input autoFocus value={arch} onChange={(e) => setArch(e.target.value)} aria-label={T('Merchant code')} /></label>
        <div className="head" style={{ marginTop: 12 }}><button className="btn" type="button" onClick={() => setArch(null)}>{T('Cancel')}</button>
          <button className="btn danger" type="button" disabled={arch.trim().toUpperCase() !== m.code || busy === 'archive'} onClick={archive}>{T(busy === 'archive' ? 'Archiving…' : 'Archive merchant')}</button></div></Modal>}
      </div>
    </div>
  );
}

/** The setup checklist: what is done for this merchant, what is still to do, and a button for each. It folds away when everything is done. */
function SetupChecklist({ s, code, onMakeKey }: { s: Setup; code: string; onMakeKey: () => void }) {
  const p = usePanel(); const nav = useNavigate(); const { t: T } = useT();
  const complete = s.done === s.total && !s.items.some((x) => x.state === 'warn');
  const [open, setOpen] = useState(!complete);
  useEffect(() => { setOpen(!complete); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [code]);
  const scroll = (id: string) => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  const go = (to: NonNullable<CheckItem['action']>['to']) => {
    if (to === 'users') nav('/admin/users');
    else if (to === 'key') onMakeKey();
    else if (to === 'livechat') scroll('mstep-1');
    else { p.setMerchant(code); nav(to === 'imp' ? '/admin/imp' : to === 'kb' ? '/admin/kb' : to === 'learn' ? '/admin/learn' : '/admin/lchat'); }
  };
  const icon = (st: CheckItem['state']) => (st === 'done' ? '✓' : st === 'warn' ? '!' : st === 'optional' ? '–' : '');
  const pct = s.total ? Math.round((s.done / s.total) * 100) : 0;
  return (
    <div className={'card' + (complete && !open ? ' thin' : '')} aria-label={T('Setup checklist')}>
      <div className="head"><div><h2>{T('Setup checklist')} <span className={'pill ' + (complete ? 'ok' : 'warn')}>{complete ? T('complete') : T('{a} of {b} done', { a: s.done, b: s.total })}</span></h2>
        {!(complete && !open) && <div className="sub">{T(complete ? 'Everything the bot needs is in place for this merchant.' : 'What this merchant still needs before its bot can answer real customers.')}</div>}</div>
        <button className="btn sm" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>{T(open ? 'Hide' : 'Show the checklist')}</button></div>
      {!(complete && !open) && <div className="cbar" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label={T('Setup progress')}><i style={{ width: pct + '%' }} /></div>}
      {open && <ul className="checklist">{s.items.map((x) => (
        <li key={x.key} className={'chk ' + x.state}>
          <span className={'cdot ' + x.state} aria-hidden="true">{icon(x.state)}</span>
          <div className="cbody"><b>{T(x.title)}</b><span className="sr-only"> ({T(x.state === 'done' ? 'done' : x.state === 'todo' ? 'to do' : x.state === 'warn' ? 'needs attention' : 'optional')})</span><div className="sub">{tDetail(T, x.detail)}</div></div>
          {x.action && x.state !== 'done' && <button className={'btn sm' + (x.state === 'todo' ? ' pri' : '')} type="button" onClick={() => go(x.action!.to)}>{T(x.action.label)}</button>}
        </li>))}</ul>}
    </div>
  );
}

/** One numbered step of the merchant setup: a dot (a tick when done), a title with a short note, a status tag on the right, and the content. */
function Step({ n, done, title, badge, tone, sub, children }: { n: number; done: boolean; title: string; badge: string; tone: string; sub: ReactNode; children: ReactNode }) {
  return (
    <div className="card mstep" id={'mstep-' + n}>
      <div className="mhd"><div className={'mdot' + (done ? '' : ' todo')} aria-hidden="true">{done ? '✓' : n}</div>
        <div className="mhb"><h3>{title}</h3><div className="sub">{sub}</div></div><Pill c={tone}>{badge}</Pill></div>
      <div className="mbd">{children}</div></div>
  );
}

/** One setting on a row: its name and hint on the left, the box and buttons on the right. */
function Row({ label, hint, children }: { label: ReactNode; hint?: ReactNode; children: ReactNode }) {
  return <div className="mrw"><div className="mrl"><b>{label}</b>{hint ? <span className="sub">{hint}</span> : null}</div><div className="mrc">{children}</div></div>;
}

function AiKeyRow({ code, provider, title, help, row, onChange }: { code: string; provider: 'anthropic' | 'openai'; title: string; help: string; row: AiRow; onChange: () => Promise<void> }) {
  const p = usePanel(); const { t: T } = useT(); const [val, setVal] = useState(''); const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try { await api(`/api/admin/merchants/${code}/ai-key`, { provider, key: val }); setVal(''); await onChange(); p.toast(T('{t} key saved', { t: title })); }
    catch (e) { p.toast((e as Error).message); } finally { setBusy(false); }
  };
  const remove = async () => {
    if (!confirm(T("Remove this merchant's {t} key? It will use the shared key (if any) from then on.", { t: title }))) return;
    try { await api(`/api/admin/merchants/${code}/ai-key/remove`, { provider }); await onChange(); p.toast(T('Key removed')); } catch (e) { p.toast((e as Error).message); }
  };
  return (
    <Row label={<>{title} {row.using === 'merchant' ? <Pill c="ok">{T('Own key')} ····{row.last4}</Pill> : row.using === 'shared' ? <Pill c="info">{T('Using the shared key')}</Pill> : <Pill>{T('Off')}</Pill>}</>}
      hint={<>{T(help)}{row.configured ? ' ' + T('Saved {d}', { d: when(row.updatedAt, T) }) + (row.updatedBy ? ' ' + T('by {u}', { u: row.updatedBy }) : '') + '.' : ''}</>}>
      <div className="mrow" style={{ flexWrap: 'wrap' }}>
        <input type="password" autoComplete="off" placeholder={T(row.configured ? 'Paste a new key to replace it' : 'Paste the key')} value={val} onChange={(e) => setVal(e.target.value)} style={{ flexGrow: 1, minWidth: 180 }} aria-label={T('{t} key', { t: title })} />
        <button className="btn pri" type="button" disabled={busy || val.trim().length < 12} onClick={save}>{T(row.configured ? 'Replace key' : 'Save key')}</button>
        {row.configured && <button className="btn" type="button" onClick={remove}>{T('Remove')}</button>}
      </div>
    </Row>
  );
}

/** "Ask for a person after N bot replies": the same number in LiveChat and in the bot. LiveChat wins; a change made here goes to LiveChat first. */
function HandoffSync({ code }: { code: string }) {
  const p = usePanel(); const { t: T } = useT(); const base = `/api/admin/merchants/${encodeURIComponent(code)}/livechat`;
  const [l, setL] = useState<LcLink | null>(null); const [f, setF] = useState({ baseUrl: '', email: '', password: '' }); const [n, setN] = useState(''); const [busy, setBusy] = useState(''); const [msg, setMsg] = useState('');
  const apply = (x: LcLink) => { setL(x); setN(x.handoffAfterReplies === null ? '' : String(x.handoffAfterReplies)); };
  const run = async (what: string, fn: () => Promise<LcLink>, ok: string) => { setBusy(what); setMsg(''); try { apply(await fn()); p.toast(T(ok)); } catch (e) { setMsg((e as Error).message); } finally { setBusy(''); } };
  useEffect(() => { api<LcLink>(base).then(apply).catch((e) => setMsg((e as Error).message)); }, [base]);
  const sub = <>{T('After this many bot replies, LiveChat asks the customer if they want a person (0 = never). It is one number: change it in LiveChat or here and the other follows. LiveChat is the source of truth: the bot copies it every minute and whenever this page opens. A change made here is sent to LiveChat first and saved only if LiveChat accepts it.')}</>;
  if (!l) return <Step n={2} done={false} title={T('Human Handoff')} badge={T('Loading…')} tone="" sub={sub}><div className="sub">{msg || T('Loading…')}</div></Step>;
  const badge = !l.configured ? T('Not connected') : l.error ? T('Last sync failed') : T('In sync · {n} replies', { n: l.handoffAfterReplies ?? '?' });
  return (
    <Step n={2} done={l.configured && !l.error} title={T('Human Handoff')} badge={badge} tone={!l.configured ? '' : l.error ? 'bad' : 'ok'} sub={sub}>
      {l.configured ? <>
        <Row label={T('Ask for a person after N replies')}><div className="mrow" style={{ flexWrap: 'wrap' }}>
          <input aria-label={T('Ask for a person after N replies')} type="number" min={0} max={100} value={n} onChange={(e) => setN(e.target.value)} style={{ width: 100 }} />
          <button className="btn pri" type="button" disabled={!!busy || n === '' || Number(n) === l.handoffAfterReplies} onClick={() => run('push', () => api<LcLink>(base + '/handoff', { value: Number(n) }), 'Saved in LiveChat and here')}>{T('Save to LiveChat')}</button>
          <button className="btn" type="button" disabled={!!busy} onClick={() => run('sync', () => api<LcLink>(base + '/sync', {}), 'Copied from LiveChat')}>{T('Sync now')}</button>
          <button className="btn ghost" type="button" disabled={!!busy} onClick={() => run('rm', async () => { await api(base + '/remove', {}); return { configured: false, baseUrl: null, email: null, handoffAfterReplies: null, syncedAt: null, error: null }; }, 'Disconnected')}>{T('Disconnect')}</button></div></Row>
        <div className="sub mhint">{T('Connected to')} <span className="mono">{l.baseUrl}</span> {T('as')} {l.email}.{l.syncedAt ? ' ' + T('Last copied {d}.', { d: when(l.syncedAt, T) }) : ''}{l.error ? <> <Pill c="bad">{l.error}</Pill></> : null}</div>
      </> : <>
        <Row label={T('LiveChat address')}><input aria-label={T('LiveChat address')} value={l.baseUrl ?? f.baseUrl} placeholder="http://localhost:8080" onChange={(e) => setF({ ...f, baseUrl: e.target.value })} /></Row>
        <Row label={T("This merchant's LiveChat email")}><input aria-label={T("This merchant's LiveChat email")} value={f.email} autoComplete="off" onChange={(e) => setF({ ...f, email: e.target.value })} /></Row>
        <Row label={T('Password (saved encrypted)')}><input aria-label={T('Password (saved encrypted)')} type="password" value={f.password} autoComplete="off" onChange={(e) => setF({ ...f, password: e.target.value })} /></Row>
        <div className="mrow" style={{ marginTop: 12 }}><button className="btn pri" type="button" disabled={!!busy} onClick={() => run('connect', () => api<LcLink>(base, f), 'Connected to LiveChat')}>{T(busy === 'connect' ? 'Checking…' : 'Connect and copy the number')}</button></div></>}
      {msg && <div className="note" style={{ marginTop: 8, background: 'var(--badbg)' }}>{msg}</div>}
    </Step>
  );
}
