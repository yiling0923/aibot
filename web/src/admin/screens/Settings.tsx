import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../../lib/api';
import { usePanel } from '../store';
import { LANGS, LANG_NAMES, LN, clone } from '../model';
import { useT } from '../i18n';

const TN: Record<string, string> = { deposit_status: 'Deposit status', withdraw_status: 'Withdrawal status', balance: 'Balance', transactions: 'Recent transactions', points: 'Points and level' };
const FN: Record<string, string> = { deposit_status: 'get_recent_deposits', withdraw_status: 'get_recent_withdrawals', balance: 'get_balance', transactions: 'get_recent_transactions', points: 'get_points' };

interface Basics { currency: string; retentionDays: number; name: string; domain: string; defaultLanguage: string; languages: string[]; monthlyTokenLimit: number | null; tokensMonth: number; tokensToday: number; entries: number; questionsToday: number; avgConfidence: number | null }
const PRESETS: [string, string][] = [
  ['Formal tone', 'Always use formal, professional language.'], ['Warm and friendly', 'Use a warm, friendly and casual tone.'],
  ['Address as “Dear Member”', 'Address the customer as "Dear Member".'], ['Max 2 sentences', 'Keep every translation or reworded reply to 2 sentences at most.'],
  ['Simple everyday words', 'Use simple everyday words, avoid jargon.'], ['Never use emoji', 'Never use emoji.'],
];
const MAX_INSTRUCTIONS = 5000;
const LNAME: Record<string, string> = Object.fromEntries(LANG_NAMES);

export default function Settings() {
  const p = usePanel();
  return <Form key={p.merchant} />;
}

/** A card: a small icon, a title and a hint, then its rows. */
function SCard({ id, icon, title, sub, right, children }: { id?: string; icon: string; title: React.ReactNode; sub?: React.ReactNode; right?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <section className="scard" id={id}><div className="sch"><span className="sic" aria-hidden="true">{icon}</span><div className="scb"><h3>{title}</h3>{sub ? <div className="sub">{sub}</div> : null}</div>{right}</div>{children}</section>
  );
}
/** One setting on a row: its name and hint on the left, the control on the right. */
function SRw({ label, hint, tag, children, dim }: { label: React.ReactNode; hint?: React.ReactNode; tag?: string; children: React.ReactNode; dim?: boolean }) {
  return <div className={'srw' + (dim ? ' dim' : '')}><div className="srl"><b>{label}{tag ? <span className="stag">{tag}</span> : null}</b>{hint ? <span className="sub">{hint}</span> : null}</div><div className="src">{children}</div></div>;
}

/** One setting as a row: the words on the left, a switch on the right. A locked row is on and cannot be changed. */
function SRow({ title, sub, tag, checked, onChange, disabled }: { title: string; sub: React.ReactNode; tag?: string; checked: boolean; onChange?: (v: boolean) => void; disabled?: boolean }) {
  const { t: T } = useT(); title = T(title); if (typeof sub === 'string') sub = T(sub);
  return (
    <SRw label={title} tag={tag ? T(tag) : undefined} hint={sub} dim={disabled && tag === 'not available yet'}>
      <label className="switch"><input type="checkbox" role="switch" aria-label={title} checked={checked} disabled={disabled} onChange={(e) => onChange?.(e.target.checked)} /><span className="track"><span className="thumb" /></span></label>
    </SRw>
  );
}

function Form() {
  const p = usePanel(); const { t: T } = useT(); const lock = !p.isAdmin; const nav = useNavigate();
  const [s, setS] = useState(() => clone(p.draft.settings[p.merchant]));
  const [lang, setLang] = useState('en');
  const [tab, setTabState] = useState(() => { try { return localStorage.getItem('settingsTab') || 'general'; } catch { return 'general'; } });
  const setTab = (t: string) => { setTabState(t); try { localStorage.setItem('settingsTab', t); } catch { /* ignore */ } };
  const base = useRef(clone(p.draft.settings[p.merchant]));        // what the draft held when the page opened or was last saved
  const [b, setB] = useState<Basics | null>(null); const [f, setF] = useState({ name: '', domain: '', limit: '', retention: '', currency: 'RM', languages: new Set<string>() }); const [busy, setBusy] = useState(false);
  const loadBasics = useCallback(async () => {
    try { const x = await api<Basics>(`/api/admin/merchants/${encodeURIComponent(p.merchant)}/basics`); setB(x); setF({ name: x.name, domain: x.domain, limit: x.monthlyTokenLimit === null ? '' : String(x.monthlyTokenLimit), retention: x.retentionDays ? String(x.retentionDays) : '', currency: x.currency || 'RM', languages: new Set(x.languages) }); } catch { setB(null); }
  }, [p.merchant]);
  useEffect(() => { void loadBasics(); }, [loadBasics]);
  const saveBasics = async (quiet = false): Promise<boolean> => {
    setBusy(true);
    try {
      await api(`/api/admin/merchants/${encodeURIComponent(p.merchant)}/basics`, { name: f.name, domain: f.domain, monthlyTokenLimit: f.limit.trim() === '' ? null : Number(f.limit), retentionDays: f.retention.trim() === '' ? 0 : Number(f.retention), currency: f.currency.trim(), languages: [...f.languages] });
      await api(`/api/admin/merchants/${encodeURIComponent(p.merchant)}/basics`, { name: f.name, domain: f.domain, monthlyTokenLimit: f.limit.trim() === '' ? null : Number(f.limit), retentionDays: f.retention.trim() === '' ? 0 : Number(f.retention), currency: f.currency.trim(), languages: [...f.languages] });
      return true;
    } catch (e) { p.toast((e as Error).message); return false; } finally { setBusy(false); }
  };
  const addPreset = (line: string) => { const cur = s.ai_instructions ?? ''; if (cur.includes(line)) return; const next = (cur.trim() ? cur.replace(/\s+$/, '') + '\n' : '') + '- ' + line; if (next.length <= MAX_INSTRUCTIONS) up({ ai_instructions: next }); };
  const up = (patch: Partial<typeof s>) => setS({ ...s, ...patch });
  const msg = (k: 'kind' | 'closing' | 'handoff' | 'more_help', v: string) => up({ [k]: { ...s[k], [lang]: v } });
  const save = (withBasics = false) => {
    p.edit((d, note) => {
      const t = d.settings[p.merchant]; t.ai_instructions = (s.ai_instructions ?? '').slice(0, MAX_INSTRUCTIONS); t.trigger_phrases = s.trigger_phrases ?? ''; t.tone = s.tone; t.kind = s.kind; t.closing = s.closing; t.handoff = s.handoff; t.more_help = s.more_help; t.more_help_on = s.more_help_on;
      if (p.isAdmin) { t.handoff_complaint = s.handoff_complaint !== false; t.handoff_account = s.handoff_account !== false; t.handoff_group = s.handoff_group; t.answer = s.answer; t.clarify = s.clarify; t.tools = s.tools; t.abuse_close_after = Math.max(0, Math.min(10, +s.abuse_close_after || 0)); t.reask_times = Math.max(0, Math.min(3, Math.round(Number(s.reask_times ?? 1)))); t.max_choices = Math.max(1, Math.min(5, Math.round(+s.max_choices || 3))); }
      note('Changed settings for ' + p.M.name);
    });
    base.current = clone(s); p.toast(T(withBasics ? 'Saved. Press Publish to make it live.' : 'Saved to draft'));
  };
  /** One button for the whole page: the basics (saved at once) and the settings (saved to the draft). With `thenPublish` the Publish window opens next, so a change is two clicks: change, Save and publish. */
  const saveAll = async (thenPublish = false) => {
    let withBasics = false;
    if (!lock && basicsDirty) { if (!(await saveBasics(true))) return; withBasics = true; }
    save(withBasics);
    try { await p.publishNow(); p.toast(T('Saved. The bot uses it now.')); } catch (e) { p.toast(T('Could not save: {e}', { e: (e as Error).message })); }
  };
  /** The groups of settings that differ from the draft, by name, for the unsaved-changes bar. */
  const LABEL: Record<string, string> = { tone: 'Tone', answer: 'Match levels', clarify: 'Match levels', ai_instructions: 'Bot instructions', handoff_complaint: 'Complaint or dispute', handoff_account: 'Account details', trigger_phrases: 'Trigger phrases', tools: 'Account tools', max_choices: 'Choices', reask_times: 'Ask again', more_help_on: 'Line after choices', abuse_close_after: 'Rude messages', kind: 'Messages', closing: 'Messages', handoff: 'Messages', more_help: 'Messages', handoff_group: 'Human group' };
  const changed0 = [...new Set((Object.keys(s) as (keyof typeof s)[]).filter((k) => JSON.stringify(s[k] ?? null) !== JSON.stringify(base.current[k] ?? null)).map((k) => LABEL[k as string] ?? String(k)))].map((x) => T(x));
  const changed = basicsDirty0() ? [...changed0, T('Basics')] : changed0;
  const discard = () => { setS(clone(base.current)); if (b) setF({ name: b.name, domain: b.domain, limit: b.monthlyTokenLimit === null ? '' : String(b.monthlyTokenLimit), retention: b.retentionDays ? String(b.retentionDays) : '', currency: b.currency || 'RM', languages: new Set(b.languages) }); p.toast(T('Changes discarded')); };
  const basicsDirty = basicsDirty0();
  function basicsDirty0() { return !!b && (f.name !== b.name || f.domain !== b.domain || f.limit !== (b.monthlyTokenLimit === null ? '' : String(b.monthlyTokenLimit)) || f.retention !== (b.retentionDays ? String(b.retentionDays) : '') || f.currency !== (b.currency || 'RM') || [...f.languages].sort().join() !== [...b.languages].sort().join()); }
  const side = (_tab: string, body: React.ReactNode) => <div className="sett">{body}</div>;          // the cards of a tab, one under the other
  const TABS: [string, string][] = [['general', T('General')], ['replies', T('Replies')], ['handoff', T('Handoff')], ['ai', T('AI help')], ['messages', T('Messages')], ...(p.isAdmin ? [['audit', T('Audit log')] as [string, string]] : [])];
  const cur = TABS.some(([k]) => k === tab) ? tab : 'general';
  const adm = lock ? ' ' + T('(admin only)') : '';
  return (
    <>
      <div className="head"><div><h2 style={{ margin: 0 }}>{T('Merchant settings')} · {p.M.name}</h2><div className="sub">{T('How the bot behaves for this merchant. Press Save and the bot uses your changes at once.')}</div></div><span className="tools"><button className="btn pri" type="button" onClick={() => void saveAll(true)}>{T('Save')}</button></span></div>
      {b && <div className="btiles"><div className="rptile"><i style={{ background: '#7fa8e8' }} /><small>{T('Answers (knowledge base)')}</small><b>{b.entries}</b></div><div className="rptile"><i style={{ background: '#7fc4a8' }} /><small>{T('Questions today')}</small><b>{b.questionsToday}</b></div>
        <div className="rptile"><i style={{ background: '#9b8bd8' }} /><small>{T('AI tokens today')}</small><b>{b.tokensToday.toLocaleString()}</b></div><div className="rptile"><i style={{ background: '#f0c27b' }} /><small>{T('Average confidence')}</small><b>{b.avgConfidence === null ? '—' : Math.round(b.avgConfidence * 100) + '%'}</b></div></div>}
      <div className="tabs stabs" role="tablist">{TABS.map(([k, l]) => <button key={k} type="button" role="tab" aria-selected={k === cur} onClick={() => setTab(k)}>{l}</button>)}</div>
      {cur === 'general' && (b ? side('general', <>
      <SCard id="rs-basics" icon="▤" title={T('Basics')} right={<span className="lock">{lock ? T('Only an admin can change these') : T('Saved together with the other settings: use Save at the top.')}</span>}>
        <SRw label={T('Name')}><input aria-label={T('Name')} value={f.name} disabled={lock} onChange={(e) => setF({ ...f, name: e.target.value })} /></SRw>
        <SRw label={T('Domain (optional)')}><input aria-label={T('Domain (optional)')} value={f.domain} placeholder="merchant-domain.com" disabled={lock} onChange={(e) => setF({ ...f, domain: e.target.value })} /></SRw>
        <SRw label={T('Monthly AI token limit (empty = unlimited)')} hint={T('Used this month: {n}. When the limit is reached the bot keeps answering from the knowledge base; only the AI help stops until next month.', { n: b.tokensMonth.toLocaleString() })}><input aria-label={T('Monthly AI token limit (empty = unlimited)')} type="number" min={0} value={f.limit} placeholder={T('e.g. 500000')} disabled={lock} onChange={(e) => setF({ ...f, limit: e.target.value })} /></SRw>
        <SRw label={T('Money sign in bot messages')} hint={T('For example RM, SGD, $ or ฿. It appears in "RM500 is within the limits".')}><input aria-label={T('Money sign in bot messages')} value={f.currency} maxLength={8} placeholder="RM" disabled={lock} onChange={(e) => setF({ ...f, currency: e.target.value })} /></SRw>
        <SRw label={T('Keep conversations for (days)')} hint={T('Chats older than this are deleted every day. Empty or 0 keeps them for ever. The Report only counts chats that are kept. The keyword counts are not changed.')}><input aria-label={T('Keep conversations for (days)')} type="number" min={0} max={3650} value={f.retention} placeholder="0" disabled={lock} onChange={(e) => setF({ ...f, retention: e.target.value })} /></SRw>
      </SCard>
      <SCard icon="🌐" title={T('Languages the bot answers in')} sub={T('The country, the languages and automatic translation are set in Knowledge base → Languages.')} right={<button className="btn sm" type="button" onClick={() => nav('/admin/kb', { state: { tab: 'languages' } })}>{T('Open Languages')}</button>} />
      </>) : <div className="card sub">{T('The basics could not be loaded.')}</div>)}
      {cur === 'replies' && side('replies', <>
      <SCard id="rs-match" icon="💬" title={T('Replies and matching')} sub={T('How sure the bot must be before it answers.')}>
        <SRw label={T('Tone of replies')}><Seg label={T('Tone of replies')} value={s.tone} options={[['friendly', T('Friendly')], ['formal', T('Formal')]]} onChange={(v) => up({ tone: v as 'friendly' | 'formal' })} /></SRw>
        <SRw label={T('Answer by itself when the match is at least')}><div className="sbadge"><span className="rval" aria-live="polite">{s.answer.toFixed(2)}</span></div><div className="slider"><span className="sub">{T('looser')}</span><input type="range" aria-label={T('Answer by itself when the match is at least')} min="0.5" max="0.95" step="0.01" value={s.answer} disabled={lock} onChange={(e) => up({ answer: +e.target.value })} /><span className="sub">{T('stricter')}</span></div></SRw>
        <SRw label={T('Ask with buttons when the match is at least')}><div className="sbadge"><span className="rval" aria-live="polite">{s.clarify.toFixed(2)}</span></div><div className="slider"><span className="sub">{T('looser')}</span><input type="range" aria-label={T('Ask with buttons when the match is at least')} min="0.2" max="0.7" step="0.01" value={s.clarify} disabled={lock} onChange={(e) => up({ clarify: +e.target.value })} /><span className="sub">{T('stricter')}</span></div></SRw>
      </SCard>
      <SCard id="rs-choices" icon="☰" title={T('Choices the bot offers')} sub={T('When the bot is not sure, it offers a few choices. Keep them short so the customer is not lost. "Talk to an agent" is always added and is not counted.')}>
        <SRw label={T('Most choices shown at once') + adm}><Seg label={T('Most choices shown at once')} value={String(s.max_choices)} disabled={lock} options={[['1', '1'], ['2', '2'], ['3', '3'], ['4', '4'], ['5', '5']]} onChange={(v) => up({ max_choices: +v })} /></SRw>
        <SRow title={'Add a line after the choices'} sub={'Such as “If you need other help, you can contact an agent.” Reword it per language under Fixed messages.'} checked={s.more_help_on} onChange={(v) => up({ more_help_on: v })} />
      </SCard>
      <SCard id="rs-lost" icon="？" title={T('When the bot does not understand')} sub={T('If a message has no topic or question word the bot knows, it asks the customer to say more (with the topics to choose from). After the number of times below, a person takes over. A message that names a topic this merchant has no answer for goes to a person at once.')}>
        <SRw label={T('Ask again this many times before a person takes over') + adm} hint={T('The customer can always ask for an agent.')}><Seg label={T('Ask again this many times')} value={String(s.reask_times ?? 1)} disabled={lock} options={[['0', T('0 (hand over at once)')], ['1', T('1 (the usual)')], ['2', '2'], ['3', '3']]} onChange={(v) => up({ reask_times: +v })} /></SRw>
      </SCard>
      <SCard id="rs-rude" icon="☹" title={T('Rude or upset customers')} sub={T('The bot replies kindly first, asks for the problem and offers an agent. It closes the chat only if the customer keeps being rude.')}>
        <SRw label={T('Close the chat after this many rude messages') + adm} hint={T('1 = close at the first rude message, 0 = never close')}><input className="rnum" type="number" min="0" max="10" aria-label={T('Close the chat after this many rude messages')} value={s.abuse_close_after} disabled={lock} onChange={(e) => up({ abuse_close_after: +e.target.value })} /></SRw>
      </SCard>
      </>)}
      {cur === 'handoff' && side('handoff', <>
      <SCard id="rs-rules" icon="🛡" title={T('Handoff rules')} sub={T("When the bot hands the chat to a person it sends this merchant's handoff message (see the Messages tab).")}>
        <SRow title="Customer asks for a person" tag="always on" sub={'e.g. “agent”, “real person”, “转人工”'} checked disabled />
        <SRow title="Complaint or dispute" tag={lock ? 'admin only' : undefined} sub={'e.g. “money not received”, “bukti transfer”, “scam”: a person takes over. Off: the bot answers from the knowledge base as for any question.'} checked={s.handoff_complaint !== false} disabled={lock} onChange={(v) => up({ handoff_complaint: v })} />
        <SRow title="Account details written in the chat" tag={lock ? 'admin only' : undefined} sub="A phone or bank account number (8 to 16 digits): a person takes over. The bot never repeats them." checked={s.handoff_account !== false} disabled={lock} onChange={(v) => up({ handoff_account: v })} />
        <SRow title="Same question again, or the bot cannot answer" tag="always on" sub="The bot asks once, then hands over, so it never loops." checked disabled />
        <SRow title="Picture or file sent" tag="always on" sub="The bot cannot open pictures or files, so it thanks the customer and hands the chat to a person. This needs the LiveChat picture patch (see the README). A guided answer can ask for a receipt first." checked disabled />
        <SRw label={T('Custom trigger phrases')} hint={T('Comma separated, any language. A message that contains one of these goes straight to a person.')}><input aria-label={T('Custom trigger phrases')} value={s.trigger_phrases ?? ''} placeholder={T('vip, withdraw lambat, urgent')} onChange={(e) => up({ trigger_phrases: e.target.value })} /></SRw>
      </SCard>
      <SCard id="rs-who" icon="👤" title={T('Who takes over')}>
        <SRw label={T('Offer a person after N bot replies')} hint={T("Set on the merchant's page, step 3: it is synced with LiveChat.")}><button className="btn sm" type="button" onClick={() => nav('/admin/merchants/' + p.merchant)}>{T('Open the merchant page')}</button></SRw>
      </SCard>
      </>)}
      {cur === 'ai' && side('ai', <>
      <SCard id="rs-ai" icon="✦" title={T('Bot instructions (style rules)')} sub={T('Added to the rules the AI follows when it helps: describing new words, translating answers and rewording a reply. It only shapes wording and tone and never writes new facts. A fixed reply such as “if the customer asks about promotions, always say…” belongs in the Knowledge base as an answer.')}>
        <div className="sfull"><textarea rows={6} maxLength={MAX_INSTRUCTIONS} aria-label={T('Bot instructions')} placeholder={T('- Always use formal, professional language.\n- Address the customer as "Dear Member".')} value={s.ai_instructions ?? ''} onChange={(e) => up({ ai_instructions: e.target.value })} />
          <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 4 }} className="sub"><span>{T('Added to the AI rules for this merchant. Max {n} characters.', { n: MAX_INSTRUCTIONS })}</span><span>{(s.ai_instructions ?? '').length} / {MAX_INSTRUCTIONS}</span></div></div>
        <div className="sfull"><b className="sflab">{T('Quick presets, click to add')}</b>
          <div className="presets">{PRESETS.map(([label, line]) => <button key={label} type="button" className="preset" onClick={() => addPreset(line)}>＋ {T(label)}</button>)}</div></div>
      </SCard>
      </>)}
      {cur === 'messages' && side('messages', <>
      <SCard id="rs-msgs" icon="✉" title={T('Fixed messages')}>
        <div className="sfull"><div className="tabs ltabs" role="tablist">{LANGS.map((l) => <button key={l} type="button" role="tab" aria-selected={l === lang} onClick={() => setLang(l)}>{LN[l]}</button>)}</div></div>
        <div className="sfull"><label className="sflab" htmlFor="m-kind">{T('Kind reply to a rude or upset customer (leave empty to use the standard reply)')}</label><textarea id="m-kind" lang={lang} value={s.kind[lang] || ''} onChange={(e) => msg('kind', e.target.value)} /></div>
        <div className="sfull"><label className="sflab" htmlFor="m-closing">{T('Last message before the chat is closed (after repeated rude messages)')}</label><textarea id="m-closing" lang={lang} value={s.closing[lang] || ''} onChange={(e) => msg('closing', e.target.value)} /></div>
        <div className="sfull"><label className="sflab" htmlFor="m-more">{T('Line after the choices (leave empty to use the standard sentence)')}</label><textarea id="m-more" lang={lang} value={s.more_help[lang] || ''} onChange={(e) => msg('more_help', e.target.value)} /></div>
        <div className="sfull"><label className="sflab" htmlFor="m-handoff">{T('Message when transferring to a human')}</label><textarea id="m-handoff" lang={lang} value={s.handoff[lang] || ''} onChange={(e) => msg('handoff', e.target.value)} /></div>
      </SCard>
      </>)}
      {cur === 'audit' && p.isAdmin && <AuditLog merchant={p.merchant} merchantName={p.M.name} />}
      {changed.length > 0 && <div className="ubar" role="region" aria-label={T('Unsaved changes')}><b>{T(changed.length === 1 ? '1 unsaved change' : '{n} unsaved changes', { n: changed.length })}</b><span className="ulist">{changed.join(' · ')}</span>
        <span className="uact"><button className="btn" type="button" onClick={discard}>{T('Discard')}</button><button className="btn pri" type="button" onClick={() => void saveAll(true)}>{T('Save')}</button></span></div>}
    </>
  );
}

interface AuditRow { id: number; at: string; username: string | null; role: string | null; merchant: string | null; action: string; detail: string | null; ok: boolean; reason: string | null; ip: string | null }
interface AuditList { total: number; page: number; size: number; rows: AuditRow[]; people: string[]; actions: string[]; keepDays: number }
const when = (iso: string) => { const d = new Date(iso); const z = (n: number) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}`; };

/** Who did what, from which address, and whether it worked. Admins only; the server keeps 90 days. */
export function AuditLog({ merchant, merchantName, startAll }: { merchant: string; merchantName: string; startAll?: boolean }) {
  const { t: T } = useT();
  const [f, setF] = useState({ scope: startAll ? 'all' : 'this', who: '', action: '', result: '', days: '', q: '' }); const [page, setPage] = useState(1);
  const [d, setD] = useState<AuditList | null>(null); const [err, setErr] = useState('');
  const qs = (extra = '') => { const u = new URLSearchParams({ merchant, scope: f.scope }); for (const k of ['who', 'action', 'result', 'days', 'q'] as const) if (f[k]) u.set(k, f[k]); return u.toString() + extra; };
  useEffect(() => { let live = true; setErr(''); api<AuditList>('/api/admin/audit?' + qs('&page=' + page)).then((x) => { if (live) setD(x); }).catch((e: Error) => { if (live) setErr(e.message); }); return () => { live = false; };   // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [merchant, f, page]);
  const set = (patch: Partial<typeof f>) => { setF({ ...f, ...patch }); setPage(1); };
  const pages = d ? Math.max(1, Math.ceil(d.total / d.size)) : 1;
  return (
    <section className="scard audit">
      <div className="sch"><span className="sic" aria-hidden="true">🕘</span><div className="scb"><h3>{T('Audit log')}</h3><div className="sub">{T('Who did what, from which address, and whether it worked. Only an admin can see this. Kept for {n} days.', { n: d?.keepDays ?? 90 })}</div></div>
        <a className="btn sm" href={'/api/admin/audit.csv?' + qs()} download>{T('Download CSV')}</a></div>
      <div className="afilters">
        <select aria-label={T('Show')} value={f.scope} onChange={(e) => set({ scope: e.target.value })}><option value="this">{merchantName}</option><option value="all">{T('All merchants')}</option></select>
        <select aria-label={T('Person')} value={f.who} onChange={(e) => set({ who: e.target.value })}><option value="">{T('Everyone')}</option>{(d?.people ?? []).map((x) => <option key={x} value={x}>{x}</option>)}</select>
        <select aria-label={T('Action')} value={f.action} onChange={(e) => set({ action: e.target.value })}><option value="">{T('Any action')}</option>{(d?.actions ?? []).map((x) => <option key={x} value={x}>{x}</option>)}</select>
        <select aria-label={T('Result')} value={f.result} onChange={(e) => set({ result: e.target.value })}><option value="">{T('Any result')}</option><option value="ok">{T('Success')}</option><option value="fail">{T('Failed')}</option></select>
        <select aria-label={T('Period')} value={f.days} onChange={(e) => set({ days: e.target.value })}><option value="">{T('Last 90 days')}</option><option value="1">{T('Last 24 hours')}</option><option value="7">{T('Last 7 days')}</option><option value="30">{T('Last 30 days')}</option></select>
        <input type="search" aria-label={T('Search')} placeholder={T('Search')} value={f.q} onChange={(e) => set({ q: e.target.value })} />
      </div>
      {err ? <div className="sfull sub">{err}</div> : !d ? <div className="sfull sub">{T('Loading…')}</div> : (
        <div className="tablewrap"><table className="ptable atable"><thead><tr><th>{T('When')}</th><th>{T('Who')}</th><th>{T('Action')}</th><th>{T('Result')}</th><th>{T('IP address')}</th></tr></thead><tbody>
          {d.rows.map((r) => <tr key={r.id}>
            <td className="nowrap">{when(r.at)}</td>
            <td><b>{r.username ?? '—'}</b>{r.role ? <div className="sub">{r.role === 'admin' ? T('Admin|role') : T('Staff')}</div> : null}</td>
            <td><b>{T(r.action)}</b>{d.rows.length && r.merchant && f.scope === 'all' ? <span className="stag">{r.merchant}</span> : null}{r.detail ? <div className="sub adetail">{r.detail}</div> : null}</td>
            <td>{r.ok ? <span className="pill ok">{T('Success')}</span> : <><span className="pill bad">{T('Failed')}</span>{r.reason ? <div className="areason">{r.reason}</div> : null}</>}</td>
            <td className="mono">{r.ip ?? '—'}</td></tr>)}
          {!d.rows.length && <tr><td colSpan={5}><div className="kwempty"><b>{T('Nothing recorded yet.')}</b><span>{T('Sign-ins and changes will appear here.')}</span></div></td></tr>}
        </tbody></table></div>)}
      {d && d.total > d.size && <div className="apager"><span className="sub">{T('{n} records', { n: d.total })}</span><span><button className="btn sm" type="button" disabled={page <= 1} onClick={() => setPage(page - 1)}>{T('Previous')}</button> <span className="sub">{page} / {pages}</span> <button className="btn sm" type="button" disabled={page >= pages} onClick={() => setPage(page + 1)}>{T('Next')}</button></span></div>}
    </section>
  );
}

/** A row of pill buttons: pick one (replaces a drop-down with only a few choices). */
function Seg({ label, value, options, onChange, disabled }: { label: string; value: string; options: [string, string][]; onChange: (v: string) => void; disabled?: boolean }) {
  return <div className="seg" role="radiogroup" aria-label={label}>{options.map(([v, l]) => <button key={v} type="button" role="radio" aria-checked={value === v} className={value === v ? 'on' : ''} disabled={disabled} onClick={() => onChange(v)}>{l}</button>)}</div>;
}
