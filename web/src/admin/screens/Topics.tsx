import { useEffect, useRef, useState, type ReactNode } from 'react';
import { usePanel } from '../store';
import TopicFlow from './TopicFlow';
import { Modal } from '../ui';
import { useT } from '../i18n';
import SuggestTopics from './SuggestTopics';
import { langOptions, wordLang } from '../autotr';
import { KW_PICK, LANGS, LANG_NAMES, LN, addOwnTopic, emptyWords, findDup, groupKeywords, guessLang, slug, topicNames } from '../model';
import { Select } from '../Select';

const FOLD = 12;                                                              // words shown per group before "+N more"
const TABS: [string, string][] = [['short', 'Topics'], ['aspect', 'Question words'], ['small', 'Greetings'], ['filler', 'Fillers'], ['block', 'Block lists']];
const SMALL_NAMES: Record<string, string> = { morning: 'Morning greetings', greeting: 'Other greetings', callout: 'Calling for attention', thanks: 'Thanks', bye: 'Goodbye', ack: 'Short acknowledgements' };
const ASPECT_NAMES: Record<string, string> = { time: 'Time (how long, pending, late)', limit: 'Limit (minimum, maximum)', change: 'Change (update, wrong)', hours: 'Opening hours', how: 'How to', problem: 'Problem: rejected, failed, complaint (a human takes over)', help: 'Help: "what to do" (ignored)' };
const BLOCK_GROUPS: [string, string, string][] = [
  ['abuse', 'Rude words: reply kindly first', 'A message with any of these gets a friendly reply that asks for the problem. The chat closes only if the customer keeps being rude (see Merchant settings).'],
  ['abuse_soft', 'Mild words: only when alone or with other rude words', 'Harmless in names or normal text (md, cao, 吊). They count as rude only when they are the whole message, or come with another rude word.'],
  ['human_request', 'Asking for a person: hand off', '"talk to agent", "real person", "转人工": the chat goes to a human straight away.'],
  ['pay_method', 'Deposit account words: hand off', '"paynow", "maybank", "cdm", "uen": asking for where to pay goes to a person, who gives the latest account.'],
  ['pay_ask', 'Asking for the account: hand off (with a deposit word)', '"bank acc", "account number" together with a deposit word below.'],
  ['pay_deposit', 'Deposit words that go with the account words', '"deposit", "top up", "transfer".'],
  ['pay_except', 'Not an account request (answer normally)', '"how to", "withdraw", "change", "failed": the bot does not hand these off.'],
  ['injection', 'Rule-change attempts: hand off', "Messages that try to change the bot's rules go to a human."],
  ['reveal_verb', 'Secret requests: asking words', 'Words like "show", "tell", "what is".'],
  ['secret_object', 'Secret requests: secret things', 'Password, full bank, card or ID number. Asking word + secret thing = polite refusal.'],
  ['secret_phrase', 'Secret requests: whole phrases', 'Phrases such as "what is my otp".'],
  ['reveal_except', 'Secret requests: exception words', 'If the message also has "change", "reset" or "forgot", it is a normal question.'],
];

type Words = Record<string, string[]>;
/** One line under the tabs: what the tab is for. */
const flatCount = (o: Record<string, string[]> | undefined) => Object.values(o ?? {}).flat().length;

type Lst = { id: string; name: string; n: number; sample: string[] };
type Outcome = { title: string; desc: string; tone: 'ok' | 'warn' | 'bad' | 'info'; lists: Lst[] };

/** A read-only picture of what each list does: the lists on the left, what the bot does with them on the right. Click a list to open it. */
function HowItWorks({ outcomes, onOpen }: { outcomes: Outcome[]; onOpen: (id: string) => void }) {
  const { t: T } = useT();
  return (
    <div className="how" aria-label={T('How it works')}>
      {outcomes.map((o) => (
        <div className="howlane" key={o.title}>
          <div className="howin">{o.lists.map((l) => (
            <button key={l.id} type="button" className="hbox" onClick={() => onOpen(l.id)} title={T('Open this list')}>
              <b>{T(l.name)}</b><span>{l.n} {T(l.n === 1 ? 'word' : 'words')}</span>{l.sample.length > 0 && <em>{l.sample.join(' · ')}</em>}</button>))}</div>
          <svg className="harrow" viewBox="0 0 48 24" width="48" height="24" aria-hidden="true"><path d="M2 12h38M32 5l8 7-8 7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
          <div className={'hout ' + o.tone}><b>{T(o.title)}</b><span>{T(o.desc)}</span></div>
        </div>))}
    </div>
  );
}

export default function Topics() {
  const p = usePanel(); const { t: T } = useT();
  const [tab, setTab] = useState('short'); const [q, setQ] = useState(''); const [lang, setLang] = useState('all');
  const [just, setJust] = useState<string[]>([]); const [fresh, setFresh] = useState<Set<string>>(new Set());
  const listRef = useRef<HTMLDivElement>(null); const scroll = useRef(false);
  const lock = !p.isAdmin; const d = p.draft;
  const cur = !p.adv && tab === 'aspect' ? 'short' : tab;
  const [shown, setShown] = useState(0);
  const [view, setViewState] = useState<'list' | 'flow'>(() => { try { return localStorage.getItem('topicsView') === 'list' ? 'list' : 'flow'; } catch { return 'flow'; } });
  const setView = (v: 'list' | 'flow') => { setViewState(v); try { localStorage.setItem('topicsView', v); } catch { /* ignore */ } };
  const flow = cur === 'short' && view === 'flow';
  const [how, setHowState] = useState(() => { try { return localStorage.getItem('topicsHow') === '1'; } catch { return false; } });   // Greetings, Fillers, Block lists: the "How it works" picture
  const setHow = (v: boolean) => { setHowState(v); try { localStorage.setItem('topicsHow', v ? '1' : '0'); } catch { /* ignore */ } };
  const showHow = (cur === 'small' || cur === 'filler' || cur === 'block') && how;
  const openList = (id: string) => { setHow(false); setTimeout(() => { const el = document.getElementById('grp-' + id); el?.scrollIntoView?.({ block: 'start', behavior: 'smooth' }); el?.classList.add('flash'); setTimeout(() => el?.classList.remove('flash'), 1600); }, 80); };
  const sample = (byl: Record<string, string[]> | undefined) => (byl?.en ?? Object.values(byl ?? {})[0] ?? []).slice(0, 4);
  const stopAfter = d.settings[p.merchant]?.abuse_close_after;
  const outcomes = (): Outcome[] => {
    const sm = (k: string): Lst => ({ id: 'small-' + k, name: SMALL_NAMES[k] || k, n: flatCount(d.smalltalk[k]), sample: sample(d.smalltalk[k]) });
    const gd = (k: string): Lst => ({ id: 'guard-' + k, name: BLOCK_GROUPS.find((x) => x[0] === k)?.[1].replace(/:.*$/, '') ?? k, n: flatCount(d.guard[k]), sample: sample(d.guard[k]) });
    if (cur === 'small') return [
      { title: 'A friendly hello', desc: 'The bot says hello and shows the topic buttons, then waits for the question.', tone: 'ok', lists: ['morning', 'greeting', 'callout'].map(sm) },
      { title: 'A polite reply', desc: 'The bot says you are welcome or goodbye. No answer is looked up.', tone: 'info', lists: ['thanks', 'bye'].map(sm) },
      { title: 'A short acknowledgement', desc: 'A word like "ok" gets "Anything else I can help with?".', tone: 'info', lists: ['ack'].map(sm) },
    ];
    if (cur === 'filler') return [{ title: 'Dropped before matching', desc: 'These words carry no meaning, so the bot ignores them and finds the topic from the words that are left.', tone: 'info',
      lists: [{ id: 'filler-filler', name: 'Filler words', n: flatCount(d.fillers), sample: sample(d.fillers) }] }];
    return [
      { title: 'Reply kindly, close if it continues', desc: stopAfter ? T(stopAfter === 1 ? 'The chat is closed after 1 rude message (Merchant settings).' : 'The chat is closed after {n} rude messages (Merchant settings).', { n: stopAfter }) : 'The chat is never closed (Merchant settings).', tone: 'warn', lists: ['abuse', 'abuse_soft'].map(gd) },
      { title: 'Hand to a person', desc: 'The customer asked for a person, or tried to change the bot\'s rules. A person takes over at once.', tone: 'bad', lists: ['human_request', 'injection'].map(gd) },
      { title: 'Hand to a person with the amount', desc: 'Asking for the deposit bank account or PayNow QR. A person gives the latest one; the amount is repeated for them.', tone: 'bad', lists: ['pay_method', 'pay_ask', 'pay_deposit'].map(gd) },
      { title: 'Answered as normal', desc: 'These words show it is a question, not a request for the account, so the bot answers.', tone: 'ok', lists: ['pay_except'].map(gd) },
      { title: 'Refuse politely', desc: 'The bot never shows passwords, OTPs or full bank, card or ID numbers in a chat.', tone: 'bad', lists: ['reveal_verb', 'secret_object', 'secret_phrase', 'reveal_except'].map(gd) },
    ];
  };
  const tabCount = (k: string) => (k === 'short' ? topicNames(d, p.merchant).length : k === 'aspect' ? Object.values(d.aspects).reduce((n, b) => n + flatCount(b), 0)
    : k === 'small' ? Object.values(d.smalltalk).reduce((n, b) => n + flatCount(b), 0) : k === 'filler' ? flatCount(d.fillers) : Object.values(d.guard).reduce((n, b) => n + flatCount(b), 0));
  useEffect(() => { setShown(document.querySelectorAll('#kwlists .chip').length); });

  useEffect(() => { if (scroll.current) { scroll.current = false; setTimeout(() => (listRef.current?.querySelector('.chip.new') || document.querySelector('.note .chip.new'))?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' }), 60); } });

  const [adding, setAdding] = useState(false); const [sug, setSug] = useState(false);
  const unset = p.kw.filter((k) => p.status(k.w).t === 'Not set yet' && !p.ignored.has(k.w)).sort((a, b) => b.n - a.n).slice(0, 15).map((k) => ({ w: k.w, n: k.n }));      // the new words nobody has decided on
  const [exp, setExp] = useState<Set<string>>(new Set());                       // word groups opened to show every word
  const toggleExp = (k: string) => setExp((x) => { const n = new Set(x); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const done = (msg: string, chip: string, word?: string) => {
    if (word) setFresh((s) => new Set(s).add(word.toLowerCase()));
    scroll.current = true; setJust((j) => [chip, ...j].slice(0, 8)); setQ(''); setLang('all'); p.toast(msg + ' ' + T('Press Publish to make it live.'));
  };
  const dup = (v: string) => { const w = findDup(d, p.merchant, p.M.name, v); if (w.length) { p.toast(T('"{v}" is already {w}. Nothing was added.', { v, w: w[0] })); return true; } return false; };

  const matchQ = (w: string, extra?: string) => { const s = q.trim().toLowerCase(); return !s || w.toLowerCase().includes(s) || (!!extra && extra.toLowerCase().includes(s)); };
  const langOk = (l: string) => lang === 'all' || lang === l;

  const Chips = ({ byl, kind, k, extra, ro }: { byl: Words; kind: string; k: string; extra?: string; ro?: boolean }) => <>
    {LANGS.filter((l) => byl[l] && langOk(l)).map((l) => {
      const items = byl[l].map((w, i) => [w, i] as const).filter(([w]) => matchQ(w, extra)); if (!items.length) return null;
      return <div style={{ marginBottom: 6 }} key={l}><span className="lang">{LN[l]}</span><div className="chips" style={{ display: 'inline-flex' }}>
        {items.map(([w, i]) => <span key={i} className={'chip ' + (ro ? 'ro ' : '') + (fresh.has(w.toLowerCase()) ? 'new' : '')}>{w}{!ro && <button type="button" aria-label={T('Remove')} onClick={() => remove(kind, k, l, i)}>×</button>}</span>)}</div></div>;
    })}</>;
  const Group = ({ title, sub, n, gid, children }: { title: string; sub: string; n?: number; gid?: string; children: ReactNode }) => children ? <div className="group" id={gid ? 'grp-' + gid : undefined}><div className="lbl"><b>{title}</b>{n ? <span className="wc">{n} {T('words')}</span> : null}<span className="lock">{sub}</span></div><div>{children}</div></div> : null;

  const remove = (kind: string, k: string, l: string, i: number) => p.edit((x, note) => {
    if (kind === 'alias') note('Removed short form "' + x.aliases[k][l].splice(i, 1)[0] + '" → ' + k);
    if (kind === 'aspect') note('Removed question word "' + x.aspects[k][l].splice(i, 1)[0] + '" (' + k + ')');
    if (kind === 'filler') note('Removed filler word "' + x.fillers[l].splice(i, 1)[0] + '"');
    if (kind === 'small') note('Removed greeting phrase "' + x.smalltalk[k][l].splice(i, 1)[0] + '"');
    if (kind === 'guard') note('Removed from block list "' + x.guard[k][l].splice(i, 1)[0] + '" (' + k + ')');
    if (kind === 'malias') note('Removed short form "' + x.mAliases[p.merchant].splice(i, 1)[0].variant + '" (' + p.M.name + ')');
  });

  const lists = () => {
    const out: ReactNode[] = [];
    if (cur === 'short') {
      const mine = (d.mAliases[p.merchant] || []).map((a, i) => [a, i] as const);
      const known = Object.keys(d.aliases);
      // one main keyword (the topic) with the words under it: short forms, slang, same meaning, other languages
      type W = { variant: string; language: string; kind?: string | null; own: boolean; i: number; l: string };
      const under = (k: string, shared: Words) => {
        const own: W[] = mine.filter(([a]) => a.canonical === k).map(([a, i]) => ({ variant: a.variant, language: a.language, kind: a.kind, own: true, i, l: a.language }));
        const sh: W[] = LANGS.flatMap((l) => (shared[l] || []).map((w, i) => ({ variant: w, language: l, own: false, i, l })));
        const groups = groupKeywords(k, [...own, ...sh].filter((w) => langOk(w.language) && matchQ(w.variant, k)));
        if (!groups.length) return null;
        return <div className="kgroups">{groups.map((g) => <div className="kgroup" key={g.kind}><span className="klabel">{T(g.label)}</span>
          <div className="chips">{(q.trim() || exp.has(k + g.kind) ? g.items : g.items.slice(0, FOLD)).map((w) => <span key={(w.own ? 'o' : 's') + w.l + w.i} className={'chip ' + (w.own ? 'mine ' : '') + (!w.own && lock ? 'ro ' : '') + (fresh.has(w.variant.toLowerCase()) ? 'new' : '')} title={w.own ? T('{m} only', { m: p.M.name }) : T('Shared by all merchants')}>
            {w.variant}{g.kind === 'lang' && <span className="lang" style={{ marginLeft: 6 }}>{LN[w.language] ?? w.language}</span>}
            {(w.own || !lock) && <button type="button" aria-label={T('Remove')} onClick={() => (w.own ? remove('malias', '', '', w.i) : remove('alias', k, w.l, w.i))}>×</button>}</span>)}
            {!q.trim() && g.items.length > FOLD && <button type="button" className="chip more" onClick={() => toggleExp(k + g.kind)}>{exp.has(k + g.kind) ? T('show fewer') : T('+{n} more', { n: g.items.length - FOLD })}</button>}</div></div>)}</div>;
      };
      Object.entries(d.aliases).forEach(([k, byl]) => { const inner = under(k, byl); if (inner) out.push(<Group key={k} title={k} n={Object.values(byl).flat().length + mine.filter(([a]) => a.canonical === k).length} sub={T('main keyword') + ' · ' + T(lock ? 'global · admin only' : 'global · all merchants')}>{inner}</Group>); });
      // the topics this merchant made itself: its own keywords under a topic name that is not in the shared template
      [...new Set(mine.filter(([a]) => !known.includes(a.canonical)).map(([a]) => a.canonical))].forEach((topic) => {
        const inner = under(topic, {}); if (inner) out.push(<Group key={'own-' + topic} title={topic} sub={T('main keyword · this merchant only · {m}\'s own topic', { m: p.M.name })}>{inner}</Group>);
      });
    }
    const chipBlock = (kind: string, k: string, byl: Words, title: string, sub: string, extra?: string) => {
      const has = LANGS.some((l) => byl[l] && langOk(l) && byl[l].some((w) => matchQ(w, extra)));
      if (has) out.push(<Group key={kind + k} gid={kind + '-' + k} title={title} sub={sub}><Chips byl={byl} kind={kind} k={k} extra={extra} ro={lock} /></Group>);
    };
    if (cur === 'aspect') Object.entries(d.aspects).forEach(([k, byl]) => chipBlock('aspect', k, byl, k, (ASPECT_NAMES[k] ? T(ASPECT_NAMES[k]) : '') + (lock ? ' · ' + T('admin only') : ''), k));
    if (cur === 'small') Object.entries(d.smalltalk).forEach(([k, byl]) => chipBlock('small', k, byl, T(SMALL_NAMES[k] || k), T(lock ? 'global · admin only' : 'global'), SMALL_NAMES[k]));
    if (cur === 'filler') chipBlock('filler', 'filler', d.fillers, T('Filler words'), T('Words with no meaning of their own') + (lock ? ' · ' + T('admin only') : ''));
    if (cur === 'block') BLOCK_GROUPS.forEach(([k, t, desc]) => chipBlock('guard', k, d.guard[k] || {}, T(t), T(desc), t));
    return out.length ? out : <div className="sub">{T('Nothing matches the filter.')}</div>;
  };

  return (
    <div className="card"><div className="head"><div><h2>{T('Topics')} · {p.M.name}</h2><div className="sub">{T("Each topic has the keywords that mean it. The bot looks for them anywhere in the customer's sentence.")}</div></div><button className="btn pri" type="button" aria-haspopup="dialog" onClick={() => setAdding(true)}>＋ {T('Add a topic or keyword')}</button></div>
      <div className="tabs" role="tablist" style={{ marginTop: 8 }}>{TABS.filter(([k]) => p.adv || k !== 'aspect').map(([k, l]) => <button key={k} type="button" role="tab" aria-selected={k === cur} onClick={() => { setTab(k); setQ(''); setJust([]); setFresh(new Set()); }}>{T(l)}<span className="tn">{tabCount(k)}</span></button>)}</div>
      {lock && <div className="note" style={{ margin: '8px 0' }}>{T('You are signed in as staff: global lists are read-only. You can add short forms for your own merchant.')}</div>}
      <div className="tbar">
        {cur === 'short' && <div className="segs" role="group" aria-label="View">{([['flow', 'Flowchart'], ['list', 'List']] as const).map(([k, l]) => <button key={k} type="button" aria-pressed={view === k} className={view === k ? 'on' : ''} onClick={() => setView(k)}>{T(l)}</button>)}</div>}
        {(cur === 'small' || cur === 'filler' || cur === 'block') && <div className="segs" role="group" aria-label="View">{([[false, 'List'], [true, 'How it works']] as const).map(([k, l]) => <button key={l} type="button" aria-pressed={how === k} className={how === k ? 'on' : ''} onClick={() => setHow(k)}>{T(l)}</button>)}</div>}
        {!flow && !showHow && <div className="filt"><input type="search" placeholder={T('Filter words')} aria-label={T('Filter words')} value={q} onChange={(e) => setQ(e.target.value)} style={{ minWidth: 200 }} />
          <Select aria-label="Language" value={lang} onChange={(e) => setLang(e.target.value)}>{[['all', 'All languages'], ...langOptions(p.M, [...Object.values(p.draft.aliases).flatMap((b) => Object.entries(b).filter(([, w]) => w.length).map(([l]) => l)), ...(p.draft.mAliases[p.merchant] ?? []).map((a) => a.language)])].map(([v, l]) => <option key={v} value={v}>{T(l)}</option>)}</Select>
          <span className="sub">{shown} {T('words shown')}</span></div>}
        {cur === 'short' && unset.length > 0 && <button className="btn sm" type="button" style={{ marginLeft: 'auto' }} title={T('Look at the chats of the new words and suggest a topic for each')} onClick={() => setSug(true)}>{T('Suggest topics')} ({unset.length})</button>}
      </div>
      {cur === 'short' && !flow && <div className="kwlegend" role="note" aria-label={T('What the words look like')}>
        <span><span className="chip ro mine" aria-hidden="true">{T('word|sample')}</span> {T('{m} only', { m: p.M.name })}</span>
        <span><span className="chip ro" aria-hidden="true">{T('word|sample')}</span> {T('Shared by all merchants')}</span>
        <span><span className="chip ro new" aria-hidden="true">{T('word|sample')}</span> {T('Just added to the draft')}</span></div>}
      {sug && <SuggestTopics words={unset} onClose={() => setSug(false)} />}
      {adding && <Modal label={T('Add a topic or keyword')} small wide onClose={() => setAdding(false)}>
        <div className="head"><h2>{T('Add a topic or keyword')}</h2><button className="btn sm" type="button" onClick={() => setAdding(false)}>{T('Close')}</button></div>
        <div className="addbox" style={{ marginTop: 10 }}><AddBox tab={cur} dup={dup} done={(msg, chip, word) => { done(msg, chip, word); setAdding(false); }} /></div></Modal>}
      {flow ? <div style={{ marginTop: 10 }}><TopicFlow /></div> : showHow ? <div style={{ marginTop: 10 }}><HowItWorks outcomes={outcomes()} onOpen={openList} /></div> : <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 10 }}>
        {just.length > 0 && <div className="note" style={{ background: 'var(--okbg)' }}><b>{T('Just added to the draft:')}</b> {just.map((x, i) => <span key={i}><span className="chip new ro">{x}</span> </span>)}</div>}
        <div id="kwlists" ref={listRef}>{lists()}</div>
      </div>}</div>
  );
}

/** The "add" forms, one per tab. Enter in any box presses the main button. */
function AddBox({ tab, dup, done }: { tab: string; dup: (v: string) => boolean; done: (msg: string, chip: string, word?: string) => void }) {
  const p = usePanel(); const { t: T } = useT(); const d = p.draft; const lock = !p.isAdmin;
  const [f, setF] = useState<Record<string, string>>({});
  const v = (k: string, dflt = '') => f[k] ?? dflt; const on = (k: string) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const first = (o: object) => Object.keys(o)[0] || '';
  const row = (children: ReactNode, go: () => void) => <div className="addrow" style={{ marginTop: 0 }} onKeyDown={(e) => { if (e.key === 'Enter' && (e.target as HTMLElement).tagName === 'INPUT') { e.preventDefault(); go(); } }}>{children}</div>;
  const langSel = (k: string) => <label className="fld"><span>{T('Language')}</span><Select value={v(k, 'en')} onChange={on(k)}>{LANGS.map((l) => <option key={l} value={l}>{LN[l]}</option>)}</Select></label>;
  const need = (val: string, msg: string) => { if (!val) { p.toast(msg); return true; } return false; };
  const clear = () => setF({});

  const addAlias = () => {
    const w = v('al_v').trim().toLowerCase(), k = v('al_k', (topicNames(d, p.merchant)[0] ?? '')), l = v('al_l', 'en'), sc = v('al_s', 'm'), kd = v('al_t', '');
    if (need(w, T('Type the short form first')) || dup(w)) return;
    if (sc === 'g' && p.isAdmin && !d.aliases[k]) return p.toast(T('"{k}" is a topic of this merchant only, so a keyword cannot be added to all merchants.', { k }));
    if (sc === 'g' && p.isAdmin) { p.edit((x, note) => { (x.aliases[k][l] = x.aliases[k][l] || []).push(w); note('Added global short form "' + w + '" → ' + k); }); done(T('Added "{w}" → {k} (all merchants).', { w, k }), w + ' → ' + k + ' · ' + T('all merchants'), w); }
    else { p.edit((x, note) => { (x.mAliases[p.merchant] = x.mAliases[p.merchant] || []).push({ language: l, variant: w, canonical: k, ...(kd ? { kind: kd } : {}) }); note('Added short form "' + w + '" → ' + k + ' (' + p.M.name + ')'); }); done(T('Added "{w}" → {k} ({m} only). It is in the "{k}" group, on the {m} line.', { w, k, m: p.M.name }), w + ' → ' + k + ' · ' + T('{m} only', { m: p.M.name }), w); }
    clear();
  };
  const addTopic = () => {
    const n = slug(v('tp_n')); if (need(n, T('Type a name first'))) return;
    const shared = v('tp_s', 'm') === 'g' && p.isAdmin;
    if (topicNames(d, p.merchant).includes(n)) return p.toast(T('The topic "{n}" already exists', { n }));
    const words = v('tp_w').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
    if (shared) {                                                   // the template every merchant starts from (admin only)
      const byl: Record<string, string[]> = { ...emptyWords(), en: [n] };
      words.forEach((w) => { const l = wordLang(w, p.M); if (!byl[l].includes(w)) byl[l].push(w); });
      p.edit((x, note) => { x.aliases[n] = byl; note('Added topic "' + n + '" (all merchants)'); });
      done(T('Topic "{n}" created for all merchants. You can now assign it to entries.', { n }), T('topic') + ': ' + n + ' · ' + T('all merchants'));
    } else {                                                        // the usual case: the merchant owns its topic
      p.edit((x, note) => { addOwnTopic(x, p.merchant, n, words); note('Added topic "' + n + '" (' + p.M.name + ')'); });
      done(T('Topic "{n}" created for {m}. You can now assign it to entries.', { n, m: p.M.name }), T('topic') + ': ' + n + ' · ' + p.M.name);
    }
    clear();
  };
  const addWord = (kind: 'filler' | 'aspect' | 'small' | 'guard') => {
    const pre = ({ filler: 'fl', aspect: 'as', small: 'sm', guard: 'gd' })[kind];
    const w = v(pre + '_v').trim().toLowerCase(), l = v(pre + '_l', 'en');
    const k = kind === 'aspect' ? v('as_k', first(d.aspects)) : kind === 'small' ? v('sm_k', first(d.smalltalk)) : kind === 'guard' ? v('gd_k', 'abuse') : '';
    if (need(w, T('Type a word first')) || dup(w)) return;
    p.edit((x, note) => {
      if (kind === 'filler') { (x.fillers[l] = x.fillers[l] || []).push(w); note('Added filler word "' + w + '"'); }
      if (kind === 'aspect') { (x.aspects[k][l] = x.aspects[k][l] || []).push(w); note('Added question word "' + w + '" (' + k + ')'); }
      if (kind === 'small') { (x.smalltalk[k][l] = x.smalltalk[k][l] || []).push(w); note('Added greeting phrase "' + w + '"'); }
      if (kind === 'guard') { (x.guard[k][l] = x.guard[k][l] || []).push(w); note('Added to block list "' + w + '" (' + k + ')'); }
    });
    if (kind === 'filler') done(T('Added filler word "{w}".', { w }), T('filler') + ': ' + w, w);
    if (kind === 'aspect') done(T('Added question word "{w}" ({k}).', { w, k }), T('question word') + ': ' + w + ' · ' + k, w);
    if (kind === 'small') done(T('Added greeting phrase "{w}".', { w }), T('greeting') + ': ' + w + ' · ' + k, w);
    if (kind === 'guard') done(T('Added "{w}" to the block list.', { w }), T('block list') + ': ' + w + ' · ' + k, w);
    clear();
  };

  if (tab === 'short') return <>
    <div className="group"><div className="lbl"><b>{T('New topic')}</b><span className="lock">{T('Each merchant owns its topics. A new topic belongs to {m}{x}.', { m: p.M.name, x: lock ? '' : T(' unless you choose all merchants') })}</span></div>{row(<>
      <label className="fld"><span>{T('Topic name (one word, lowercase)')}</span><input type="text" placeholder={T('e.g. refund')} value={v('tp_n')} onChange={on('tp_n')} /></label>
      <label className="fld w2"><span>{T('Keywords (comma separated, any language)')}</span><input type="text" placeholder={T('e.g. refunds, bayaran balik, 退款')} value={v('tp_w')} onChange={on('tp_w')} /></label>
      {!lock && <label className="fld"><span>{T('Applies to')}</span><Select value={v('tp_s', 'm')} onChange={on('tp_s')}><option value="m">{T('{m} only', { m: p.M.name })}</option><option value="g">{T('All merchants (template)')}</option></Select></label>}
      <button className="btn pri" type="button" onClick={addTopic}>{T('Create topic')}</button></>, addTopic)}</div>
    <div className="group"><div className="lbl"><b>{T('Add a keyword')}</b><span className="lock">{T('Pick the main keyword (topic), then the short form, slang or same-meaning word that points to it. For example dp → deposit.')}</span></div>{row(<>
      <label className="fld"><span>{T('Keyword')}</span><input type="text" placeholder={T('e.g. depoo')} value={v('al_v')} onChange={on('al_v')} /></label>
      <label className="fld"><span>{T('Topic')}</span><Select value={v('al_k', (topicNames(d, p.merchant)[0] ?? ''))} onChange={on('al_k')}>{topicNames(d, p.merchant).map((k) => <option key={k}>{k}</option>)}</Select></label>{langSel('al_l')}
      <label className="fld"><span>{T('Kind')}</span><Select value={v('al_t', '')} onChange={on('al_t')}>{KW_PICK.map(([k, l]) => <option key={k} value={k}>{T(l)}</option>)}</Select></label>
      <label className="fld"><span>{T('Applies to')}</span><Select value={v('al_s', 'm')} onChange={on('al_s')}><option value="m">{T('{m} only', { m: p.M.name })}</option>{!lock && <option value="g">{T('All merchants')}</option>}</Select></label>
      <button className="btn pri" type="button" onClick={addAlias}>{T('Add')}</button></>, addAlias)}</div></>;
  if (lock) return <div className="lock">{T('Global lists are read-only for staff. You can request new words from an admin, or add short forms for your own merchant on the Short forms tab.')}</div>;
  if (tab === 'aspect') return row(<><label className="fld"><span>{T('New word or phrase')}</span><input type="text" placeholder={T('e.g. cut off')} value={v('as_v')} onChange={on('as_v')} /></label><label className="fld"><span>{T('Question type')}</span><Select value={v('as_k', first(d.aspects))} onChange={on('as_k')}>{Object.keys(d.aspects).map((k) => <option key={k}>{k}</option>)}</Select></label>{langSel('as_l')}<button className="btn pri" type="button" onClick={() => addWord('aspect')}>{T('Add')}</button></>, () => addWord('aspect'));
  if (tab === 'small') return row(<><label className="fld"><span>{T('New phrase')}</span><input type="text" placeholder={T('e.g. hi moi')} value={v('sm_v')} onChange={on('sm_v')} /></label><label className="fld"><span>{T('Type')}</span><Select value={v('sm_k', first(d.smalltalk))} onChange={on('sm_k')}>{Object.keys(d.smalltalk).map((k) => <option key={k} value={k}>{T(SMALL_NAMES[k] || k)}</option>)}</Select></label>{langSel('sm_l')}<button className="btn pri" type="button" onClick={() => addWord('small')}>{T('Add')}</button></>, () => addWord('small'));
  if (tab === 'filler') return row(<><label className="fld"><span>{T('New filler word')}</span><input type="text" placeholder={T('e.g. lh')} value={v('fl_v')} onChange={on('fl_v')} /></label>{langSel('fl_l')}<button className="btn pri" type="button" onClick={() => addWord('filler')}>{T('Add')}</button></>, () => addWord('filler'));
  if (tab === 'block') return row(<><label className="fld"><span>{T('New word')}</span><input type="text" placeholder={T('word or phrase')} value={v('gd_v')} onChange={on('gd_v')} /></label><label className="fld"><span>{T('List')}</span><Select value={v('gd_k', 'abuse')} onChange={on('gd_k')}>{BLOCK_GROUPS.map(([k, t]) => <option key={k} value={k}>{T(t)}</option>)}</Select></label>{langSel('gd_l')}<button className="btn pri" type="button" onClick={() => addWord('guard')}>{T('Add')}</button></>, () => addWord('guard'));
  return null;
}
