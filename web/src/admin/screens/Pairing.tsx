import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../lib/api';
import { usePanel } from '../store';
import { useT } from '../i18n';
import '../../styles/pairing.css';

interface Pair { id?: number; key: string; keyword: string; name: string; words: string[]; answer: string }
interface KeywordRow { keyword: string; spellings: string[]; sentences: number; chats: number; customers: number }
interface Page {
  connection: { configured: boolean; baseUrl: string | null; last4: string | null }; keywords: KeywordRow[]; words: Record<string, { word: string; n: number }[]>;
  pairs: { id: number; keyword: string; name: string; words: string[]; answer: string | null }[]; coverage: Record<string, { matched: number; total: number }>;
  syncedAt: string | null; publishedAt: string | null; livePairs: number; changed: boolean;
}
interface Match { name: string; words: string[]; keyword: string; answer: string | null }

let seq = 0;
const newKey = () => 'p' + ++seq;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const isNum = (w: string) => /^\[(amount|number|phone|email)\]$/.test(w);
const fromServer = (p: Page['pairs'][number]): Pair => ({ id: p.id, key: newKey(), keyword: p.keyword, name: p.name, words: p.words, answer: p.answer ?? '' });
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
  const [cov, setCov] = useState<Page['coverage']>({}); const [changed, setChanged] = useState(false);
  const [tab, setTab] = useState<'' | 'pairs' | 'conn'>(''); const [busy, setBusy] = useState<'' | 'sync' | 'publish'>(''); const [over, setOver] = useState('');
  const [test, setTest] = useState(''); const [hit, setHit] = useState<{ draft: Match | null; live: Match | null } | null>(null);
  const [conn, setConn] = useState({ baseUrl: '', token: '' }); const loaded = useRef(false); const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const merchant = p.merchant;

  const load = useCallback(async () => {
    const x = await api<Page>('/api/admin/pairing?merchant=' + encodeURIComponent(merchant));
    loaded.current = false; setD(x); setPairs(x.pairs.map(fromServer)); setCov(x.coverage); setChanged(x.changed); setSel((s) => (x.keywords.some((k) => k.keyword === s) ? s : x.keywords[0]?.keyword ?? ''));
    setConn((c) => ({ ...c, baseUrl: x.connection.baseUrl ?? c.baseUrl }));
  }, [merchant]);
  useEffect(() => { let alive = true; setErr(''); setD(null); load().catch((e: Error) => { if (alive) setErr(e.message); }); return () => { alive = false; }; }, [load]);

  /** Every change is saved as a draft after a short pause. Nothing reaches customers until Save and publish. */
  const edit = (fn: (l: Pair[]) => Pair[]) => {
    setPairs((l) => { const n = fn(l); loaded.current = true; clearTimeout(timer.current); timer.current = setTimeout(() => save(n), 500); return n; });
  };
  const save = async (list: Pair[]) => {
    try {
      const r = await api<{ pairs: Page['pairs']; coverage: Page['coverage']; changed: boolean }>('/api/admin/pairing/pairs', { merchant, pairs: list.map((x) => ({ keyword: x.keyword, name: x.name, words: x.words, answer: x.answer })) });
      setCov(r.coverage); setChanged(r.changed);
    } catch (e) { p.toast((e as Error).message); }
  };
  useEffect(() => () => clearTimeout(timer.current), []);

  const mine = pairs.filter((x) => x.keyword === sel);
  const words = (d?.words[sel] ?? []);
  const row = d?.keywords.find((k) => k.keyword === sel);
  const addWord = (key: string, w: string) => edit((l) => l.map((x) => (x.key === key && !x.words.includes(w) ? { ...x, words: [...x.words, w] } : x)));
  const newPair = (w: string) => edit((l) => [...l, { key: newKey(), keyword: sel, name: cap(`${sel} ${w}`.replace(/\[|\]/g, '')), words: [w], answer: '' }]);
  const drop = (e: React.DragEvent, key: string | 'new') => {
    e.preventDefault(); setOver(''); const w = e.dataTransfer.getData('text/plain'); if (!w) return;
    if (key === 'new') newPair(w); else addWord(key, w);
  };
  const dragOver = (e: React.DragEvent, id: string) => { e.preventDefault(); if (over !== id) setOver(id); };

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
    try { await save(pairs); const r = await api<{ live: number }>('/api/admin/pairing/publish', { merchant }); await load(); p.toast(t('Live. The bot now follows {n} pairs.', { n: r.live })); }
    catch (e) { p.toast((e as Error).message); } finally { setBusy(''); }
  };
  const undo = async () => {                                                      // back to what is live
    clearTimeout(timer.current);
    try {
      await api('/api/admin/pairing/revert', { merchant }); await load();
    } catch (e) { p.toast((e as Error).message); }
  };
  const tryIt = async () => { if (test.trim()) setHit(await api('/api/admin/pairing/test', { merchant, text: test })); };

  if (err) return <div className="card"><h2>{t('Keyword pairing')}</h2><div className="sub">{err}</div></div>;
  if (!d) return <div className="card"><div className="sub">{t('Loading…')}</div></div>;
  const c = cov[sel]; const showConn = tab ? tab === 'conn' : !d.connection.configured;

  return (
    <div className="pairing">
      <div className="phead2">
        <div className="eyebrow">{t('Workspace')}</div>
        <div className="ptitle"><h1>{t('Keyword pairing')} · {p.M.name}</h1>
          <div className="prow-h">{d.connection.configured ? <><span className="sub">✓ {t('Keywords from LiveChat · updated {when}', { when: ago(d.syncedAt, t) })}</span><button className="btn sm" type="button" disabled={busy === 'sync'} onClick={sync}>{busy === 'sync' ? t('Getting…') : t('Sync now')}</button></> : null}</div></div>
        <div className="sub">{t('Pair the words customers use. The bot follows your pairs to understand each question.')}</div>
        <div className="ptabs" role="tablist">
          <button type="button" role="tab" aria-selected={!showConn} onClick={() => setTab('pairs')}>{t('Pairs')}</button>
          <button type="button" role="tab" aria-selected={showConn} onClick={() => setTab('conn')}>{t('LiveChat connection')}</button>
        </div>
      </div>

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
          <div className="phelp"><span><b>1</b> {t('Choose a keyword on the left')}</span><span><b>2</b> {t('Drag words from the list on the left into a pair')}</span><span><b>3</b> {t('Write what the bot answers')}</span></div>
          <div className="pboard">
            <div className="pside">
              <div className="pcard"><h3>{t('Main keywords')}</h3>
                <div className="kwl">{d.keywords.map((k) => (
                  <button key={k.keyword} type="button" className={'kw' + (k.keyword === sel ? ' sel' : '')} aria-pressed={k.keyword === sel} onClick={() => setSel(k.keyword)}>
                    {k.keyword}<small>{pairs.some((x) => x.keyword === k.keyword) ? '✓ ' : ''}{k.sentences}</small></button>))}</div>
              </div>
              <div className="pcard"><h3>{t('Words found with “{k}”', { k: sel })}</h3>
                <div className="sub">{t('Drag a word onto a pair, or click it to start a new pair.')}</div>
                <div className="chips">{words.length ? words.map((w) => (
                  <span key={w.word} className={'chip' + (isNum(w.word) ? ' num' : '')} draggable role="button" tabIndex={0} aria-label={w.word}
                    onDragStart={(e) => { e.dataTransfer.setData('text/plain', w.word); e.dataTransfer.effectAllowed = 'copy'; }} onClick={() => newPair(w.word)}
                    onKeyDown={(e) => { if (e.key === 'Enter') newPair(w.word); }}>{w.word}<small>{w.n}</small></span>)) : <span className="sub">{t('No words yet for this keyword.')}</span>}</div>
              </div>
            </div>

            <div className="pcard pmain">
              <div className="phd"><h3>{t('Pairs for “{k}”', { k: sel })}</h3>
                <span className="sub">{mine.length === 1 ? t('1 pair') : t('{n} pairs', { n: mine.length })}{c ? <> · <b className="okc">{c.matched} {t('of')} {c.total}</b> {t('sentences matched')}</> : null}</span></div>
              {row?.spellings.length ? <div className="sub">{t('Also counted as “{k}”: {s}', { k: sel, s: row.spellings.slice(0, 8).join(', ') })}</div> : null}
              <div className="lanes"><span>{t('The customer says (words)')}</span><span /><span>{t('The bot answers')}</span></div>
              {mine.map((x) => (
                <div className="pr" key={x.key}>
                  <div className={'pc' + (over === x.key ? ' hot' : '')} onDragOver={(e) => dragOver(e, x.key)} onDragLeave={() => setOver('')} onDrop={(e) => drop(e, x.key)} data-testid="pair">
                    <div className="top">
                      <input className="pname" aria-label={t('Pair name')} value={x.name} onChange={(e) => edit((l) => l.map((y) => (y.key === x.key ? { ...y, name: e.target.value } : y)))} />
                      <span className="tools">
                        <button type="button" className="ico" title={t('Copy')} aria-label={t('Copy pair')} onClick={() => edit((l) => { const i = l.findIndex((y) => y.key === x.key); return [...l.slice(0, i + 1), { ...x, id: undefined, key: newKey(), name: x.name + ' 2' }, ...l.slice(i + 1)]; })}>⧉</button>
                        <button type="button" className="ico" title={t('Delete')} aria-label={t('Delete pair')} onClick={() => edit((l) => l.filter((y) => y.key !== x.key))}>🗑</button></span>
                    </div>
                    <div className="in2">
                      <span className="chip kwmain">{x.keyword} 🔒</span>
                      {x.words.map((w) => <span key={w} className="plus-w"><span className="plus">+</span><span className={'chip' + (isNum(w) ? ' num' : '')}>{w}<button type="button" className="x" aria-label={t('Remove {w}', { w })} onClick={() => edit((l) => l.map((y) => (y.key === x.key ? { ...y, words: y.words.filter((z) => z !== w) } : y)))}>×</button></span></span>)}
                      <span className={'slot' + (over === x.key ? ' hot' : '')}>{over === x.key ? t('Drop here') : t('+ drop a word')}</span>
                    </div>
                  </div>
                  <div className="arr">→</div>
                  <textarea className={'ans' + (x.answer ? ' has' : '')} aria-label={t('Answer for {n}', { n: x.name })} placeholder={t('Write the answer')} value={x.answer} rows={3} onChange={(e) => edit((l) => l.map((y) => (y.key === x.key ? { ...y, answer: e.target.value } : y)))} />
                </div>
              ))}
              <div className={'newp' + (over === 'new' ? ' hot' : '')} onDragOver={(e) => dragOver(e, 'new')} onDragLeave={() => setOver('')} onDrop={(e) => drop(e, 'new')}>
                {t('＋ New pair: drop a word here')}<div className="sub">{t('“{k}” is added for you', { k: sel })}</div></div>
              <div className="sub">{t('Rows line up by themselves. Drag a word onto a pair, press × to take it out, rename a pair by typing its name.')}</div>
            </div>
          </div>

          <div className="pcard ptry"><h3>{t('Try a sentence')}</h3>
            <div className="ptryrow"><input aria-label={t('Try a sentence')} placeholder={t('For example: depo how long')} value={test} onChange={(e) => setTest(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') void tryIt(); }} />
              <button className="btn sm" type="button" onClick={tryIt}>{t('Check')}</button></div>
            {hit ? <div className="sub" role="status">{hit.draft ? <>{t('Pair that fits')}: <b>{hit.draft.name}</b> ({[hit.draft.keyword, ...hit.draft.words].join(' + ')}){hit.draft.answer ? '' : ' · ' + t('no answer written yet')}</> : t('No pair fits this sentence.')}
              {hit.draft?.name !== hit.live?.name ? ' · ' + (hit.live ? t('Live right now: {n}', { n: hit.live.name }) : t('Not live yet')) : ''}</div> : null}
          </div>
          <div className="pbar" role="status">
            <span>{changed ? <><b>{t('Changes not live yet')}</b> · {t('customers still get the last published pairs')}</> : <><b className="liveg">● {t('Live in LiveChat')}</b> · {t('{n} pairs', { n: d.livePairs })} · {t('published {when}', { when: ago(d.publishedAt, t) })}</>}</span>
            <span className="pbtns"><button className="btn sm" type="button" disabled={!changed || !!busy} onClick={undo}>{t('Undo')}</button>
              <button className="btn sm pri" type="button" disabled={!changed || !!busy} onClick={publish}>{busy === 'publish' ? t('Publishing…') : t('Save and publish')}</button></span>
          </div>
        </>
      )}
    </div>
  );
}
