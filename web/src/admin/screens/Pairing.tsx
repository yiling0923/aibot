import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../lib/api';
import { usePanel } from '../store';
import { useT } from '../i18n';
import '../../styles/pairing.css';
import { Select } from '../Select';
import Tour, { type TourStep } from '../Tour';

interface Pair { id?: number; key: string; keyword: string; name: string; words: string[]; answer: string; sentences: string[]; entry: string | null }
interface KeywordRow { keyword: string; spellings: string[]; sentences: number; chats: number; customers: number }
interface Page {
  connection: { configured: boolean; baseUrl: string | null; last4: string | null }; keywords: KeywordRow[]; words: Record<string, { word: string; n: number }[]>;
  pairs: { id: number; keyword: string; name: string; words: string[]; answer: string | null; sentences?: string[]; entry?: string | null }[]; coverage: Record<string, { matched: number; total: number }>;
  botMode?: string; syncedAt: string | null; publishedAt: string | null; livePairs: number; changed: boolean;
}
interface Match { name: string; words: string[]; keyword: string; answer: string | null }


/** The guided tour of this page (Next / Back). The texts are translated by the panel's i18n. */
const TOUR: TourStep[] = [
  { title: 'Welcome To Keyword Pairing', text: 'This short tour shows how to teach the bot what to answer. It takes about two minutes. Use Next and Back to move.' },
  { title: '1 · Choose A Main Keyword', text: 'Start with the main word customers use, for example “deposit”. The number is how many customer sentences were saved for it.', target: ['[data-tour="keyword"]'] },
  { title: '2 · Look At What Customers Say', text: 'These are real customer sentences. The main keyword is in blue. Next you will learn to move them into pairs.', target: ['[data-tour="sentences"]'] },
  { title: '3 · Pick Several Sentences', text: 'Click one sentence. Hold Ctrl and click more to add them (Cmd on a Mac). Hold Shift and click to pick a whole range. Press Esc to clear.', target: ['[data-tour="sentences"]'], demo: 'pick', corner: true },
  { title: '4 · Drag And Drop Into A Pair', text: 'Drag one of the picked sentences. All picked sentences move together. Drop them on a pair, or on “New Pair” to start a new one.', target: ['[data-tour="sentences"]', '[data-testid="pair"]', '.pairing .newp'], demo: 'drag', corner: true },
  { title: '5 · Make A Pair With Sub Keywords', text: 'A pair is the main keyword plus extra words, like “deposit + how”. Drag a sub keyword to the front or back of the main keyword to say where it must be.', target: ['.pairing .pc .in2'] },
  { title: '6 · Write The Bot Answer', text: 'Type what the bot should say. Press “+ Add Row” to add more lines. The bot sends all rows together.', target: ['.pairing .pc .entstack'] },
  { title: '7 · Start A New Pair', text: 'Drop a sentence here and a new pair is made for you, with the main keyword already inside.', target: ['.pairing .newp'] },
  { title: '8 · Test Before You Save', text: 'Type a customer sentence and press Check. You will see which pair fits and what the bot would answer.', target: ['.pairing .ptry'] },
  { title: '9 · Save', text: 'Press Save to make the pairs live. The bot uses them straight away. You can open this tour again any time with “Help?”.', target: ['[data-tour="save"]'] },
];

let seq = 0;
const newKey = () => 'p' + ++seq;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
/** A pair has no title to type: its name is made from its words ("Deposit how"). */
const wordOf = (w: string) => ({ text: w.replace(/^[<>]/, ''), pos: w[0] === '<' ? 'before' : w[0] === '>' ? 'after' : 'any' });
const nameOf = (x: Pick<Pair, 'keyword' | 'words'>) => cap([...x.words.filter((w) => w[0] === '<'), x.keyword, ...x.words.filter((w) => w[0] !== '<')].map((w) => w.replace(/^[<>]/, '')).join(' ').replace(/\[|\]/g, ''));
const fromServer = (p: Page['pairs'][number]): Pair => ({ id: p.id, key: newKey(), keyword: p.keyword, name: p.name, words: p.words, answer: p.answer ?? '', sentences: p.sentences ?? [], entry: p.entry ?? null });
const escRe = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A sentence with the main keyword (and its spellings) in bold blue. */
function Hl({ text, terms }: { text: string; terms: string[] }) {
  const ts = terms.filter(Boolean).sort((a, b) => b.length - a.length); if (!ts.length) return <>{text}</>;
  const re = new RegExp('(?<![\\p{L}\\p{N}])(' + ts.map(escRe).join('|') + ')(?![\\p{L}\\p{N}])', 'giu');
  return <>{text.split(re).map((x, i) => (i % 2 ? <em key={i} className="hl">{x}</em> : x))}</>;
}
const ago = (iso: string | null, t: (s: string, v?: Record<string, string | number>) => string) => {
  if (!iso) return t('never');
  const m = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  return m < 2 ? t('just now') : m < 90 ? t('{n} min ago', { n: m }) : m < 2880 ? t('{n} hours ago', { n: Math.round(m / 60) }) : t('{n} days ago', { n: Math.round(m / 1440) });
};

/** Keyword pairing: the keywords LiveChat reports, and the pairs staff make from them ("how" + "deposit" = "How to deposit"). A published pair is what the bot follows. */
export default function Pairing() {
  const p = usePanel(); const { t } = useT();
  const [d, setD] = useState<Page | null>(null); const [err, setErr] = useState('');
  const [pairs, setPairs] = useState<Pair[]>([]); const [sel, setSel] = useState('');
  const [changed, setChanged] = useState(false);
  const [tab, setTab] = useState<'' | 'pairs' | 'conn'>(''); const [busy, setBusy] = useState<'' | 'sync' | 'publish' | 'mode'>(''); const [over, setOver] = useState(''); const [dragging, setDragging] = useState(false);
  // The left panel and the pairs share the width: drag the bar between them (the choice is remembered on this computer).
  const [split, setSplit] = useState<number>(() => { const n = Number(localStorage.getItem('pairSplit')); return n >= 22 && n <= 70 ? n : 40; });
  const boardRef = useRef<HTMLDivElement>(null);
  // The guided tour opens by itself the first time this page is seen, and again from the "? Guided Tour" button.
  const [tour, setTour] = useState(false);
  const closeTour = () => { setTour(false); try { localStorage.setItem('tourPairSeen', '1'); } catch { /* ignore */ } };
  const startDrag = (e: React.PointerEvent) => {
    e.preventDefault(); const el = boardRef.current; if (!el) return; const box = el.getBoundingClientRect(); let last = split;
    const move = (ev: PointerEvent) => { last = Math.round(Math.min(70, Math.max(22, ((ev.clientX - box.left) / box.width) * 100)) * 10) / 10; setSplit(last); };
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); document.body.style.userSelect = ''; localStorage.setItem('pairSplit', String(last)); };
    document.body.style.userSelect = 'none'; window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
  };
  const nudge = (e: React.KeyboardEvent) => { if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return; e.preventDefault(); const v = Math.min(70, Math.max(22, split + (e.key === 'ArrowLeft' ? -2 : 2))); setSplit(v); localStorage.setItem('pairSplit', String(v)); };
  const [sents, setSents] = useState<{ id: number; text: string }[]>([]); const [sentTotal, setSentTotal] = useState(0); const [search, setSearch] = useState(''); const [rev, setRev] = useState(0);
  const [subKey, setSubKey] = useState(''); const [subText, setSubText] = useState('');
  const [test, setTest] = useState(''); const [said, setSaid] = useState<{ answer: string; decision: string } | null>(null); const [hit, setHit] = useState<{ draft: Match | null; live: Match | null; drafts?: Match[] } | null>(null);
  const [conn, setConn] = useState({ baseUrl: '', token: '' }); const loaded = useRef(false); const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const merchant = p.merchant;

  const load = useCallback(async () => {
    const x = await api<Page>('/api/admin/pairing?merchant=' + encodeURIComponent(merchant));
    loaded.current = false; setD(x); setPairs(x.pairs.map(fromServer)); setChanged(x.changed); setSel((s) => (x.keywords.some((k) => k.keyword === s) ? s : x.keywords[0]?.keyword ?? ''));
    setConn((c) => ({ ...c, baseUrl: x.connection.baseUrl ?? c.baseUrl })); setRev((n) => n + 1);
  }, [merchant]);
  useEffect(() => {                                                              // the sentences of the chosen keyword, newest first
    if (!sel) { setSents([]); setSentTotal(0); return; }
    let alive = true; const h = setTimeout(() => { api<{ sentences: { id: number; text: string }[]; total: number }>('/api/admin/pairing/sentences?merchant=' + encodeURIComponent(merchant) + '&keyword=' + encodeURIComponent(sel) + '&q=' + encodeURIComponent(search)).then((r) => { if (alive) { setSents(r.sentences); setSentTotal(r.total); } }).catch(() => undefined); }, search ? 250 : 0);
    return () => { alive = false; clearTimeout(h); };
  }, [merchant, sel, search, rev]);
  useEffect(() => { let alive = true; setErr(''); setD(null); load().catch((e: Error) => { if (alive) setErr(e.message); }); return () => { alive = false; }; }, [load]);

  // The server reads LiveChat by itself every few minutes: look at the new sentences now and then, without touching the pairs being edited.
  const idle = useRef({ busy: '', dragging: false }); idle.current = { busy, dragging };
  useEffect(() => {
    const id = setInterval(() => {
      if (idle.current.busy || idle.current.dragging || (typeof document !== 'undefined' && document.hidden)) return;
      api<Page>('/api/admin/pairing?merchant=' + encodeURIComponent(merchant)).then((x) => { setD((o) => (o ? { ...o, keywords: x.keywords, words: x.words, syncedAt: x.syncedAt } : o)); setRev((n) => n + 1); }).catch(() => undefined);
    }, 60_000);
    return () => clearInterval(id);
  }, [merchant]);

  /** Every change is saved as a draft after a short pause. Nothing reaches customers until Save. */
  const edit = (fn: (l: Pair[]) => Pair[]) => {
    setPairs((l) => { const n = fn(l); loaded.current = true; clearTimeout(timer.current); timer.current = setTimeout(() => save(n), 500); return n; });
  };
  const save = async (list: Pair[]) => {
    try {
      const r = await api<{ pairs: Page['pairs']; coverage: Page['coverage']; changed: boolean }>('/api/admin/pairing/pairs', { merchant, pairs: list.map((x) => ({ keyword: x.keyword, name: nameOf(x), words: x.words, answer: x.answer, sentences: x.sentences, entry: x.entry })) });
      setChanged(r.changed);
    } catch (e) { p.toast((e as Error).message); }
  };
  useEffect(() => () => clearTimeout(timer.current), []);

  const mine = pairs.filter((x) => x.keyword === sel);
  /** The answer is one text; its rows are separated by a blank line (the bot sends them together, one after the other). */
  const rowsOf = (a: string) => (a === '' ? [''] : a.split('\n\n'));
  const putRows = (key: string, rows: string[]) => edit((l) => l.map((y) => (y.key === key ? { ...y, answer: rows.length === 1 && rows[0] === '' ? '' : rows.join('\n\n') } : y)));
  const setRow = (key: string, i: number, v: string) => { const x = pairs.find((y) => y.key === key); if (x) putRows(key, rowsOf(x.answer).map((r, j) => (j === i ? v.replace(/\n\s*\n/g, '\n') : r))); };
  const addRow = (key: string) => { const x = pairs.find((y) => y.key === key); if (x) putRows(key, [...rowsOf(x.answer), '']); };
  const dropRow = (key: string, i: number) => { const x = pairs.find((y) => y.key === key); if (x) putRows(key, rowsOf(x.answer).filter((_, j) => j !== i)); };
  // Answers are typed by hand. A pair made earlier with a Knowledge base entry gets that entry's text as its own rows (once), then stops using the entry.
  const kbs = p.draft.kb.filter((e) => e.merchant === merchant);
  const textOfEntry = (k: string) => { const tr = (kbs.find((e) => e.intent_key === k)?.translations ?? {}) as Record<string, { answer_text?: string }>; return (tr.en?.answer_text || Object.values(tr).find((v) => v?.answer_text)?.answer_text || '').trim(); };
  useEffect(() => {
    if (!kbs.length || !pairs.some((x) => x.entry)) return;
    edit((l) => l.map((y) => (y.entry ? { ...y, entry: null, answer: y.answer || (/^\s*TO WRITE:/i.test(textOfEntry(y.entry)) ? '' : textOfEntry(y.entry)) } : y)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pairs, kbs.length]);
  const hasAnswer = (x: Pair) => !!x.answer.trim();
  const ready = !!d && d.keywords.length > 0 && tab !== 'conn';
  useEffect(() => { if (!ready) return; let seen = '1'; try { seen = localStorage.getItem('tourPairSeen') ?? ''; } catch { /* ignore */ } if (!seen) { const id = setTimeout(() => setTour(true), 700); return () => clearTimeout(id); } }, [ready]);
  const row = d?.keywords.find((k) => k.keyword === sel);
  const terms = [sel, ...(row?.spellings ?? [])];
  const paired = new Set(pairs.flatMap((x) => x.sentences)); const free = sents.filter((x) => !paired.has(x.text));
  const addSentences = (key: string, texts: string[]) => edit((l) => l.map((x) => (x.key === key ? { ...x, sentences: [...x.sentences, ...texts.filter((t0, i) => !x.sentences.includes(t0) && texts.indexOf(t0) === i)] } : x)));
  const newPair = (texts: string | string[]) => edit((l) => [...l, { key: newKey(), keyword: sel, name: '', words: [], answer: '', sentences: ([] as string[]).concat(texts), entry: null }]);
  // Picking many sentences: Ctrl/Cmd-click one, Shift-click a range, Ctrl+A all shown, Esc or a plain click clears. They are dragged together.
  const [picked, setPicked] = useState<string[]>([]); const anchor = useRef(-1);
  const freeTexts = free.map((x) => x.text); const pickedNow = [...new Set(freeTexts.filter((x) => picked.includes(x)))];     // the same words sent twice are one sentence
  useEffect(() => { if (!picked.length) return; const k = (e: KeyboardEvent) => { if (e.key === 'Escape') setPicked([]); }; document.addEventListener('keydown', k); return () => document.removeEventListener('keydown', k); }, [picked.length]);
  const pickClick = (e: React.MouseEvent, i: number, text: string) => {
    if (e.ctrlKey || e.metaKey) { setPicked(pickedNow.includes(text) ? pickedNow.filter((x) => x !== text) : [...pickedNow, text]); anchor.current = i; return; }
    if (e.shiftKey && anchor.current >= 0) { const [a, b] = [Math.min(anchor.current, i), Math.max(anchor.current, i)]; setPicked([...new Set([...pickedNow, ...freeTexts.slice(a, b + 1)])]); return; }
    if (pickedNow.length) { setPicked([]); return; }
    newPair(text);
  };
  const addSub = (key: string) => {
    const w = subText.trim().toLowerCase(); setSubKey(''); setSubText(''); if (!w) return;
    edit((l) => l.map((x) => (x.key === key && !x.words.some((z) => wordOf(z).text === w) && x.keyword !== w ? { ...x, words: [...x.words, w] } : x)));
  };
  // A sub keyword is dragged to the left or right of the main keyword (or next to another sub keyword). "<" = before the main keyword, ">" = after it.
  const [dragSub, setDragSub] = useState<{ key: string; w: string } | null>(null);
  const [subHot, setSubHot] = useState('');
  const moveSub = (key: string, w: string, target: string, right: boolean) => edit((l) => l.map((y) => {
    if (y.key !== key) return y;
    const rest = y.words.filter((z) => z !== w); const text = wordOf(w).text;
    if (target === '*main') { const at = rest.findIndex((z) => z[0] !== '<'); const i = at < 0 ? rest.length : at; return { ...y, words: [...rest.slice(0, i), (right ? '>' : '<') + text, ...rest.slice(i)] }; }
    const ti = rest.indexOf(target); if (ti < 0) return y;
    return { ...y, words: [...rest.slice(0, ti + (right ? 1 : 0)), (target[0] === '<' ? '<' : '>') + text, ...rest.slice(ti + (right ? 1 : 0))] };
  }));
  const dropProps = (x: Pair, target: string) => ({
    onDragOver: (e: React.DragEvent) => { if (!dragSub || dragSub.key !== x.key || dragSub.w === target) return; e.preventDefault(); e.stopPropagation(); const r = e.currentTarget.getBoundingClientRect(); setSubHot(x.key + '|' + target + (e.clientX >= r.left + r.width / 2 ? ':r' : ':l')); },
    onDragLeave: () => setSubHot(''),
    onDrop: (e: React.DragEvent) => { if (!dragSub || dragSub.key !== x.key || dragSub.w === target) return; e.preventDefault(); e.stopPropagation(); const r = e.currentTarget.getBoundingClientRect(); moveSub(x.key, dragSub.w, target, e.clientX >= r.left + r.width / 2); setDragSub(null); setSubHot(''); },
  });
  const hotOf = (x: Pair, target: string) => (subHot.startsWith(x.key + '|' + target + ':') ? (subHot.endsWith(':r') ? ' hotr' : ' hotl') : '');
  const subChip = (x: Pair, w: string) => { const { text } = wordOf(w); return (
    <span key={w} className={'plus-w' + hotOf(x, w)} {...dropProps(x, w)}><span className="plus">+</span><span className="chip subc" draggable title={t('Drag it before or after the main keyword')} onDragStart={(e) => { e.dataTransfer?.setData?.('text/plain', text); setDragSub({ key: x.key, w }); }} onDragEnd={() => { setDragSub(null); setSubHot(''); }}>
      <span className="pw" aria-label={t('Sub keyword {w}', { w: text })}>{text}</span>
      <button type="button" className="x" aria-label={t('Remove {w}', { w: text })} onClick={() => edit((l) => l.map((y) => (y.key === x.key ? { ...y, words: y.words.filter((z) => z !== w) } : y)))}>×</button>
    </span></span>); };
  const dragSentence = (e: React.DragEvent, text: string) => {
    const many = pickedNow.includes(text) && pickedNow.length > 1 ? pickedNow : null;
    e.dataTransfer.setData('text/plain', text); e.dataTransfer.effectAllowed = 'copy';
    if (many) {      // the whole pick moves together, shown as a small stack with the number
      e.dataTransfer.setData('application/x-sentences', JSON.stringify(many));
      const g = document.createElement('div'); g.className = 'dragstack'; g.textContent = t('{n} sentences', { n: many.length }); document.body.appendChild(g);
      try { e.dataTransfer.setDragImage(g, 12, 12); } catch { /* old browsers */ } setTimeout(() => g.remove(), 0);
    }
    setDragging(true);
  };
  const drop = (e: React.DragEvent, key: string | 'new') => {
    e.preventDefault(); setOver(''); setDragging(false); let list: string[] = []; try { list = JSON.parse(e.dataTransfer.getData('application/x-sentences') || '[]'); } catch { /* one sentence */ }
    if (!list.length) { const w = e.dataTransfer.getData('text/plain'); if (!w) return; list = [w]; }
    list = [...new Set(list)];
    if (key === 'new') newPair(list); else addSentences(key, list);
    if (list.length > 1) p.toast(t('{n} sentences added', { n: list.length })); setPicked([]);
  };
  const dragOver = (e: React.DragEvent, id: string) => { e.preventDefault(); if (over !== id) setOver(id); };

  const turnOn = async () => {
    setBusy('mode');
    try { await api('/api/admin/merchants/' + encodeURIComponent(merchant) + '/mode', { mode: 'answering' }); await load(); await p.reloadAll?.(); p.toast(t('The bot now answers customers.')); }
    catch (e) { p.toast((e as Error).message); } finally { setBusy(''); }
  };
  const sync = async () => {
    setBusy('sync');
    try { const r = await api<{ keywords: number; sentences: number }>('/api/admin/pairing/sync', { merchant }); await load(); p.toast(t('Got {n} keywords from LiveChat. {s} new sentences.', { n: r.keywords, s: r.sentences })); }
    catch (e) { p.toast((e as Error).message); } finally { setBusy(''); }
  };
  const saveConn = async () => {
    try { await api('/api/admin/pairing/connection', { merchant, baseUrl: conn.baseUrl, token: conn.token || undefined }); setConn((c) => ({ ...c, token: '' })); await load(); p.toast(t('Saved')); }
    catch (e) { p.toast((e as Error).message); }
  };
  const publish = async () => {
    setBusy('publish'); clearTimeout(timer.current);
    try { await save(pairs); const r = await api<{ live: number }>('/api/admin/pairing/publish', { merchant }); await load(); p.toast(t('Saved. The bot now follows {n} pairs.', { n: r.live })); }
    catch (e) { p.toast((e as Error).message); } finally { setBusy(''); }
  };
  const tryIt = async () => {
    if (!test.trim()) return;
    setSaid(null); setHit(await api('/api/admin/pairing/test', { merchant, text: test }));
    try { setSaid(await api('/api/admin/pairing/chat', { merchant, text: test, session: 'pair-test-' + Date.now().toString(36) })); } catch (e) { p.toast((e as Error).message); }
  };

  if (err) return <div className="card"><h2>{t('Keyword pairing')}</h2><div className="sub">{err}</div></div>;
  if (!d) return <div className="card"><div className="sub">{t('Loading…')}</div></div>;
  const showConn = tab ? tab === 'conn' : !d.connection.configured;

  return (
    <div className="pairing">
      <div className="phead2">
        <div className="ptitle"><h1>{t('Keyword pairing')} · {p.M.name}</h1>
          <div className="prow-h">{d.connection.configured ? <><button className="btn sm" type="button" disabled={busy === 'sync'} onClick={sync}>{busy === 'sync' ? t('Getting…') : t('Sync now')}</button>{!showConn ? <button className="btn sm pri" type="button" data-tour="save" disabled={!changed || !!busy} onClick={publish}>{busy === 'publish' ? t('Saving…') : changed ? t('Save') : t('Saved')}</button> : null}</> : null}{!showConn && d.keywords.length ? <button className="btn sm" type="button" onClick={() => setTour(true)}>{t('Help?')}</button> : null}</div></div>
        <div className="sub">{t('Drag customer sentences into a pair. Add sub keywords to each pair and write the answer.')}</div>
        <div className="ptabs" role="tablist">
          <button type="button" role="tab" aria-selected={!showConn} onClick={() => setTab('pairs')}>{t('Pairs')}</button>
          <button type="button" role="tab" aria-selected={showConn} onClick={() => setTab('conn')}>{t('LiveChat connection')}</button>
        </div>
      </div>

      {d.botMode === 'listening' ? (
        <div className="silent" role="status"><span><b>{t('The bot is silent for this merchant.')}</b> {t('It only listens and saves chats, so it does not answer customers, even with saved pairs.')}</span>
          {p.isAdmin ? <button className="btn sm pri" type="button" disabled={busy === 'mode'} onClick={turnOn}>{t('Turn on answering')}</button> : <span className="sub">{t('Ask an admin to turn on answering.')}</span>}</div>
      ) : null}

      {showConn ? (
        <div className="pgrid2">
          <div className="pcard setcard">
            <div className="chd"><span className="ico-tile">⇄</span><div><h3>{d.connection.configured ? t('LiveChat connection') : t('Connect to LiveChat')}</h3>
              <div className="sub">{t('LiveChat already catches the keywords. Give the bot the address and the open API token of this merchant, and it reads them from there.')}</div></div></div>
            {p.isAdmin ? <>
              <div className="srow"><div><b>{t('LiveChat address')}</b><div className="sub">{t('The web address of LiveChat, for example https://livechat.example.com')}</div></div>
                <input aria-label={t('LiveChat address')} placeholder="https://livechat.example.com" value={conn.baseUrl} onChange={(e) => setConn({ ...conn, baseUrl: e.target.value })} /></div>
              <div className="srow"><div><b>{t('Open API token')}</b><div className="sub">{d.connection.last4 ? t('A token is saved (ends with {l}). Type a new one only to replace it.', { l: d.connection.last4 }) : t('One token for this merchant. It is kept secret.')}</div></div>
                <input aria-label={t('Open API token')} type="password" placeholder={t('Open API token (kept secret)')} value={conn.token} onChange={(e) => setConn({ ...conn, token: e.target.value })} /></div>
              <div className="srow end"><span /><button className="btn pri" type="button" onClick={saveConn}>{t('Save')}</button></div></>
              : <div className="srow"><div className="sub">{t('An admin needs to connect this merchant to LiveChat first.')}</div></div>}
          </div>
          <div className="pcard setcard"><div className="chd"><span className="ico-tile">i</span><div><h3>{t('Connection details')}</h3><div className="sub">{t('What the bot has read so far.')}</div></div></div>
            <div className="kv"><span>{t('Status')}</span><b className={d.connection.configured ? 'okc' : ''}>{d.connection.configured ? '● ' + t('Connected') : t('Not connected')}</b></div>
            <div className="kv"><span>{t('Keywords')}</span><b>{d.keywords.length}</b></div>
            <div className="kv"><span>{t('Last read')}</span><b>{ago(d.syncedAt, t)}</b></div>
            <div className="kv"><span>{t('Pairs live')}</span><b>{d.livePairs}</b></div>
            {d.connection.configured ? <div className="srow end"><span /><button className="btn sm" type="button" disabled={busy === 'sync'} onClick={sync}>{busy === 'sync' ? t('Getting…') : t('Sync now')}</button></div> : null}
          </div>
        </div>
      ) : !d.keywords.length ? (
        <div className="pcard"><div className="sub">{t('No keywords yet. Press Sync now to read them from LiveChat.')}</div></div>
      ) : (
        <>
          <div className="pboard" ref={boardRef} style={{ gridTemplateColumns: `minmax(0,${split}fr) 10px minmax(0,${100 - split}fr)` }}>
            <div className="pside">
              <div className="pcard" data-tour="keyword"><label className="elabel" htmlFor="kwsel">{t('Main keyword')}</label>
                <Select id="kwsel" className="kwsel" aria-label={t('Main keyword')} value={sel} onChange={(e) => setSel(e.target.value)}>
                  {d.keywords.map((k) => <option key={k.keyword} value={k.keyword}>{k.keyword} · {k.sentences}{pairs.some((x) => x.keyword === k.keyword) ? ' ✓' : ''}</option>)}</Select>
              </div>
              <div className="pcard" data-tour="sentences"><h3>{t('Customer sentences')}</h3>
                <input className="ssearch" aria-label={t('Search sentences')} placeholder={t('Search sentences…')} value={search} onChange={(e) => setSearch(e.target.value)} />
                <div className="slist">{free.length ? free.map((x, i) => (
                  <div key={x.id} className={'srow2' + (pickedNow.includes(x.text) ? ' picked' : '')} draggable role="button" tabIndex={0} data-testid="sentence" aria-label={x.text} aria-pressed={pickedNow.includes(x.text)}
                    onDragStart={(e) => dragSentence(e, x.text)} onDragEnd={() => { setDragging(false); setOver(''); }} onClick={(e) => pickClick(e, i, x.text)}
                    onKeyDown={(e) => { if (e.key === 'Enter') newPair(x.text); else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') { e.preventDefault(); setPicked(freeTexts); } }}><span className="grip" aria-hidden>⋮⋮</span><span><Hl text={x.text} terms={terms} /></span></div>))
                  : <span className="sub">{sents.length ? t('Every sentence here is already in a pair.') : t('No sentences yet for this keyword.')}</span>}</div>
                <div className="sub sfoot">{t('Showing {n} of {total} · {p} in pairs', { n: free.length, total: sentTotal, p: mine.reduce((a, x) => a + x.sentences.length, 0) })}{pickedNow.length ? <> · <b className="pickn">{t('{n} selected', { n: pickedNow.length })}</b></> : null}</div>
              </div>
            </div>

            <div className="psplit" role="separator" aria-orientation="vertical" aria-label={t('Drag to change the width')} aria-valuenow={Math.round(split)} aria-valuemin={22} aria-valuemax={70} tabIndex={0} title={t('Drag to change the width')} onPointerDown={startDrag} onKeyDown={nudge} onDoubleClick={() => { setSplit(40); localStorage.setItem('pairSplit', '40'); }} />
            <div className="pcard pmain">
              <div className="phd"><h3>{t('Pairs for “{k}”', { k: sel })}</h3>
                <span className="sub">{mine.length === 1 ? t('1 pair') : t('{n} pairs', { n: mine.length })} · <b className="okc">{mine.filter(hasAnswer).length} {t('with an answer')}</b></span></div>
              {mine.map((x) => (
                <div className={'pc' + (over === x.key ? ' hot' : '')} key={x.key} onDragOver={(e) => dragOver(e, x.key)} onDragLeave={() => setOver('')} onDrop={(e) => drop(e, x.key)} data-testid="pair">
                  <div className="top">
                    <span className={'dotp ' + (hasAnswer(x) ? 'ok' : 'warn')} title={hasAnswer(x) ? t('Has an answer') : t('Needs an answer')} />
                    <span className="tools" style={{ marginLeft: 'auto' }}>
                      <button type="button" className="ico" title={t('Copy')} aria-label={t('Copy pair')} onClick={() => edit((l) => { const i = l.findIndex((y) => y.key === x.key); return [...l.slice(0, i + 1), { ...x, id: undefined, key: newKey(), name: x.name + ' 2' }, ...l.slice(i + 1)]; })}>⧉</button>
                      <button type="button" className="ico" title={t('Delete')} aria-label={t('Delete pair')} onClick={() => edit((l) => l.filter((y) => y.key !== x.key))}>🗑</button></span>
                  </div>
                  <div className="pbody">
                    <div><div className="elabel">{t('Customer says')}</div>
                      <div className="in2">
                        {x.words.filter((w) => w[0] === '<').map((w) => subChip(x, w))}
                        <span className={'chip kwmain' + hotOf(x, '*main')} {...dropProps(x, '*main')}>{x.keyword} 🔒</span>
                        {x.words.filter((w) => w[0] !== '<').map((w) => subChip(x, w))}
                        {subKey === x.key
                          ? <input className="subin" autoFocus aria-label={t('Sub keyword')} placeholder={t('type a word')} value={subText} onChange={(e) => setSubText(e.target.value)} onBlur={() => addSub(x.key)} onKeyDown={(e) => { if (e.key === 'Enter') addSub(x.key); if (e.key === 'Escape') { setSubKey(''); setSubText(''); } }} />
                          : <button type="button" className="slot" onClick={() => { setSubKey(x.key); setSubText(''); }}>{t('+ Sub keyword')}</button>}
                      </div>
                      <div className="elabel sl">{t('Sentences in this pair')}</div>
                      {x.sentences.map((st) => (
                        <div className="sent2" key={st} draggable onDragStart={(e) => dragSentence(e, st)} onDragEnd={() => { setDragging(false); setOver(''); }}>
                          <span><Hl text={st} terms={terms} /></span>
                          <button type="button" className="x" aria-label={t('Remove sentence')} onClick={() => edit((l) => l.map((y) => (y.key === x.key ? { ...y, sentences: y.sentences.filter((z) => z !== st) } : y)))}>×</button></div>))}
                      {over === x.key || dragging || !x.sentences.length ? <div className={'dz' + (over === x.key ? ' hot' : '')}>{over === x.key ? t('Drop here') : t('Drop a sentence here')}</div> : null}
                    </div>
                    <div className="arr">➜</div>
                    <div><div className="elabel">{t('Bot answers')}</div>
                      <div className="entstack">
                            {rowsOf(x.answer).map((r, i, all) => (
                              <div className="arow" key={i}>
                                <textarea className={'ans' + (r ? ' has' : '')} aria-label={all.length > 1 ? t('Answer row {n} for {k}', { n: i + 1, k: nameOf(x) }) : t('Answer for {n}', { n: nameOf(x) })} placeholder={t('Write the answer')} value={r} rows={1} onChange={(e) => setRow(x.key, i, e.target.value)} />
                                {all.length > 1 ? <button type="button" className="ico" title={t('Remove row')} aria-label={t('Remove row {n}', { n: i + 1 })} onClick={() => dropRow(x.key, i)}>×</button> : null}</div>))}
                            <button type="button" className="btn sm entbtn" onClick={() => addRow(x.key)}>{t('+ Add row')}</button></div></div>
                  </div>
                </div>
              ))}
              <div className={'newp' + (over === 'new' ? ' hot' : '')} onDragOver={(e) => dragOver(e, 'new')} onDragLeave={() => setOver('')} onDrop={(e) => drop(e, 'new')}>
                {t('＋ New pair: drop a sentence here')}<div className="sub">{t('“{k}” is added as the main keyword', { k: sel })}</div></div>
              <div className="sub">{t('Drag a sentence onto a pair, or press × to take it out. A green dot means the pair has an answer.')}</div>
            </div>
          </div>

          <div className="pcard ptry"><h3>{t('Try a sentence')}</h3>
            <div className="ptryrow"><input aria-label={t('Try a sentence')} placeholder={t('For example: depo how long')} value={test} onChange={(e) => setTest(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') void tryIt(); }} />
              <button className="btn sm" type="button" onClick={tryIt}>{t('Check')}</button></div>
            {hit ? <div className="tryhits" role="status">
              {(hit.drafts?.length ? hit.drafts : hit.draft ? [hit.draft] : []).map((d, i) => (
                <div className="tryhit" key={i + d.name}>
                  <span className={'tdot ' + (d.answer ? 'ok' : 'warn')} />
                  <span className="tlabel">{t('Pair that fits')}</span>
                  <b>{d.name}</b><span className="tkw">{[d.keyword, ...d.words.map((w) => w.replace(/^[<>]/, ''))].join(' + ')}</span>{d.answer ? null : <span className="tnote">{t('no answer written yet')}</span>}
                  {hit.live?.name !== hit.draft?.name && d === (hit.drafts?.[0] ?? hit.draft) ? <span className="tnote">{hit.live ? t('Live right now: {n}', { n: hit.live.name }) : t('Not live yet')}</span> : null}
                </div>))}
              {!(hit.drafts?.length || hit.draft) ? <div className="tryhit"><span className="sub">{t('No pair fits this sentence.')}</span></div> : null}
            </div> : null}
            {said ? (said.decision === 'handover' || said.decision === 'close'
              ? <div className="silent" role="status"><b>{t('A person takes over.')}</b> {t('A complaint, a question about the customer\'s own account, a secret or a request for a person is never answered by a pair.')}</div>
              : said.decision === 'silent'
              ? <div className="silent" role="status"><b>{t('The bot stayed silent.')}</b> {t('This merchant is only listening. Turn on answering above.')}</div>
              : <div className="tchat" role="status"><span className="elabel">{t('What the bot answers a customer')}</span>
                  <div className="trow me"><div className="tb me">{test}</div></div>
                  <div className="trow"><span className="tav">Bot</span><div className="tb bot">{said.answer}</div></div></div>) : null}
          </div>
        </>
      )}
      {tour ? <Tour steps={TOUR} onClose={closeTour} /> : null}
    </div>
  );
}
