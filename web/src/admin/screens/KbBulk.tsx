import { useMemo, useState } from 'react';
import { usePanel } from '../store';
import { LN, type Entry } from '../model';
import { useT } from '../i18n';
import { Modal } from '../ui';
import { sourceLang, targetLangs } from '../autotr';
import { Select } from '../Select';

type Tr = { question_examples: string[]; answer_text: string; ai?: boolean };
const trOf = (e: Entry, l: string): Tr => (e.translations as Record<string, Tr>)[l] || { question_examples: [], answer_text: '' };

export type Where = 'answers' | 'examples';
export interface Change { id: number; key: string; lang: string; where: Where; before: string; after: string }

/** What a find & replace would change: one row per entry, language and place. Nothing is changed here. */
export function replacePlan(list: Entry[], find: string, repl: string, where: Where, langs: string[]): Change[] {
  if (!find) return [];
  const out: Change[] = [];
  for (const e of list) for (const l of langs) {
    const tr = trOf(e, l);
    if (where === 'answers') {
      if (tr.answer_text.includes(find)) out.push({ id: e.id, key: e.intent_key, lang: l, where, before: tr.answer_text, after: tr.answer_text.split(find).join(repl) });
    } else {
      const text = tr.question_examples.join('\n');
      if (text.includes(find)) out.push({ id: e.id, key: e.intent_key, lang: l, where, before: text, after: text.split(find).join(repl) });
    }
  }
  return out;
}

/** Shows the old text with the found words in red, then the new text with the replacement in green. */
function Diff({ before, find, repl }: { before: string; find: string; repl: string }) {
  const parts = before.split(find);
  const mix = (mark: string, cls: string) => parts.flatMap((x, i) => (i < parts.length - 1 ? [x, <i key={i} className={cls}>{mark}</i>] : [x]));
  return <div className="bdiff">{mix(find, 'bold')}<span className="barr"> → </span>{mix(repl, 'bnew')}</div>;
}

/** Parses pasted rows (tab, semicolon or comma between cells): entry, answer, example questions separated by | */
export function parseRows(text: string): { key: string; answer: string; examples: string[] }[] {
  const rows = text.split(/\r?\n/).map((x) => x.trim()).filter(Boolean).map((line) => {
    const sep = line.includes('\t') ? '\t' : line.includes(';') ? ';' : ',';
    const c = line.split(sep).map((x) => x.trim().replace(/^"|"$/g, ''));
    return { key: c[0] || '', answer: c[1] || '', examples: (c[2] || '').split('|').map((x) => x.trim()).filter(Boolean) };
  });
  return rows.length && /^(entry|key|intent)/i.test(rows[0].key) ? rows.slice(1) : rows;
}

/** The CSV of the entries: one row each, with the answers in every language of the merchant and the example questions of the main language. */
export function entriesCsv(list: Entry[], langs: string[], src: string): string {
  const q = (s: string) => '"' + s.replace(/"/g, '""') + '"';
  const head = ['entry', 'topic', 'status', ...langs.map((l) => 'answer_' + l), 'examples_' + src];
  const rows = list.map((e) => [e.intent_key, e.topic, e.status, ...langs.map((l) => trOf(e, l).answer_text), trOf(e, src).question_examples.join(' | ')]);
  return [head, ...rows].map((r) => r.map(q).join(',')).join('\r\n');
}

/** The buttons for the ticked entries. One place, used in the table header and in the list view. */
export function BulkButtons({ n, topics, canTranslate, onLive, onDraft, onTopic, onTranslate, onReplace, onExport, onDelete, onClear }: {
  n: number; topics: string[]; canTranslate: boolean; onLive: () => void; onDraft: () => void; onTopic: (t: string) => void; onTranslate: () => void; onReplace: () => void; onExport: () => void; onDelete: () => void; onClear: () => void;
}) {
  const { t } = useT();
  return (
    <div className="bbar" role="region" aria-label={t('Selected entries')}>
      <b className="bn">{n} {t('selected')}</b>
      <button className="btn sm" type="button" onClick={onLive}><span aria-hidden="true">● </span>{t('Set live')}</button>
      <button className="btn sm" type="button" onClick={onDraft}><span aria-hidden="true">○ </span>{t('Set draft')}</button>
      <Select className="btn sm bsel" aria-label={t('Change topic')} value="" onChange={(e) => { if (e.target.value) onTopic(e.target.value); }}>
        <option value="">{t('Change topic')}</option>{topics.map((x) => <option key={x} value={x}>{x}</option>)}
      </Select>
      <button className="btn sm" type="button" disabled={!canTranslate} title={t(canTranslate ? 'Fill the empty languages of the ticked entries with the AI' : 'The AI is off. Add the Anthropic key to .env.')} onClick={onTranslate}>{t('Translate empty')}</button>
      <button className="btn sm" type="button" onClick={onReplace}><span aria-hidden="true">⇄ </span>{t('Find & replace…')}</button>
      <button className="btn sm" type="button" onClick={onExport}>{t('Export CSV')}</button>
      <span className="bgrow" />
      <button className="btn sm bad" type="button" onClick={onDelete}>{t('Delete')}</button>
      <button className="btn sm" type="button" onClick={onClear}><span aria-hidden="true">✕ </span>{t('Clear')}</button>
    </div>
  );
}

/** The Bulk edit pop-up: change a field, find & replace, or paste a table. It works on the ticked entries (or on all shown entries when none are ticked). */
export function BulkModal({ list, scope, start, topics, onClose }: { list: Entry[]; scope: 'ticked' | 'shown'; start: 'field' | 'replace' | 'paste'; topics: string[]; onClose: () => void }) {
  const p = usePanel(); const { t } = useT();
  const [tab, setTab] = useState(start);
  const src = sourceLang(p.M); const langsAll = [src, ...targetLangs(p.M)];
  const [status, setStatus] = useState<'keep' | 'live' | 'draft'>('keep'); const [topic, setTopic] = useState(''); const [newTopic, setNewTopic] = useState('');
  const [find, setFind] = useState(''); const [repl, setRepl] = useState(''); const [where, setWhere] = useState<Where>('answers'); const [lg, setLg] = useState<string>(src);
  const [paste, setPaste] = useState('');
  const n = list.length; const scopeText = scope === 'ticked' ? t(n === 1 ? '1 ticked entry' : '{n} ticked entries', { n }) : t('all {n} shown entries', { n });

  const langs = lg === 'all' ? langsAll : [lg];
  const plan = useMemo(() => replacePlan(list, find, repl, where, langs), [list, find, repl, where, lg]); // eslint-disable-line react-hooks/exhaustive-deps
  const planIds = new Set(plan.map((c) => c.id));
  const rows = useMemo(() => parseRows(paste), [paste]);
  const byKey = new Map(list.concat(p.draft.kb.filter((e) => e.merchant === p.merchant && !list.includes(e))).map((e) => [e.intent_key, e]));
  const found = rows.filter((r) => byKey.has(r.key)); const missing = rows.filter((r) => !byKey.has(r.key));
  const chosenTopic = (newTopic.trim() || topic).trim();

  const done = (msg: string) => { p.toast(msg); onClose(); };
  const applyField = () => {
    const ids = new Set(list.map((e) => e.id)); let c = 0;
    p.edit((d, note) => {
      d.kb.forEach((e) => {
        if (!ids.has(e.id) || e.merchant !== p.merchant) return;
        let ch = false;
        if (status !== 'keep' && e.status !== status) { e.status = status; ch = true; }
        if (chosenTopic && e.topic !== chosenTopic) { e.topic = chosenTopic; ch = true; }
        if (ch) { e.dirty = true; c++; }
      });
      note(`Bulk edit: changed ${c} entr${c === 1 ? 'y' : 'ies'} (${p.M.name})`);
    });
    done(c ? t(c === 1 ? 'Changed 1 entry. Press Save to make it live.' : 'Changed {n} entries. Press Save to make them live.', { n: c }) : t('Nothing to change.'));
  };
  const applyReplace = () => {
    if (!plan.length) return;
    p.edit((d, note) => {
      plan.forEach((c) => {
        const e = d.kb.find((x) => x.id === c.id && x.merchant === p.merchant); if (!e) return;
        const tr = e.translations as Record<string, Tr>; const cur = tr[c.lang] || { question_examples: [], answer_text: '' };
        tr[c.lang] = c.where === 'answers' ? { ...cur, answer_text: c.after, ai: undefined } : { ...cur, question_examples: [...new Set(c.after.split('\n').map((x) => x.trim()).filter(Boolean))] };
        e.dirty = true;
      });
      note(`Bulk replace in ${planIds.size} entr${planIds.size === 1 ? 'y' : 'ies'} (${p.M.name})`);
    });
    done(t(planIds.size === 1 ? 'Changed 1 entry. Press Save to make it live.' : 'Changed {n} entries. Press Save to make them live.', { n: planIds.size }));
  };
  const applyPaste = () => {
    if (!found.length) return;
    p.edit((d, note) => {
      found.forEach((r) => {
        const e = d.kb.find((x) => x.intent_key === r.key && x.merchant === p.merchant); if (!e) return;
        const tr = e.translations as Record<string, Tr>; const cur = tr[src] || { question_examples: [], answer_text: '' };
        tr[src] = { question_examples: r.examples.length ? [...new Set(r.examples)].slice(0, 40) : cur.question_examples, answer_text: r.answer || cur.answer_text };
        e.dirty = true;
      });
      note(`Bulk paste: updated ${found.length} entr${found.length === 1 ? 'y' : 'ies'} (${p.M.name})`);
    });
    done(t(found.length === 1 ? 'Updated 1 entry. Press Save to make it live.' : 'Updated {n} entries. Press Save to make them live.', { n: found.length }));
  };

  const tabs: ['field' | 'replace' | 'paste', string][] = [['field', 'Change a field'], ['replace', 'Find & replace'], ['paste', 'Paste a table']];
  return (
    <Modal label={t('Bulk edit')} onClose={onClose} small wide>
      <div className="bm">
        <div className="bmh"><h3>{t('Bulk edit')} · {scopeText}</h3><button className="btn" type="button" onClick={onClose}>{t('Close')}</button></div>
        <div className="bmt" role="tablist">{tabs.map(([k, l]) => <button key={k} type="button" role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{t(l)}</button>)}</div>

        {tab === 'field' && <div>
          <div className="bmr"><b>{t('Status')}</b><div className="segs" role="group" aria-label={t('Status')}>{([['keep', 'Keep'], ['live', 'Live'], ['draft', 'Draft']] as const).map(([k, l]) => <button key={k} type="button" aria-pressed={status === k} onClick={() => setStatus(k)}>{t(l)}</button>)}</div></div>
          <div className="bmr"><b>{t('Topic')}</b><div className="bmf"><Select aria-label={t('Topic')} value={topic} onChange={(e) => setTopic(e.target.value)}><option value="">{t('Keep as it is')}</option>{topics.map((x) => <option key={x} value={x}>{x}</option>)}</Select><input type="text" aria-label={t('or a new topic')} placeholder={t('or a new topic')} value={newTopic} onChange={(e) => setNewTopic(e.target.value)} /></div></div>
          <div className="bmx"><button className="btn" type="button" onClick={onClose}>{t('Cancel')}</button><button className="btn pri" type="button" disabled={status === 'keep' && !chosenTopic} onClick={applyField}>{t('Apply to {n} entries', { n })}</button></div>
        </div>}

        {tab === 'replace' && <div>
          <div className="bmr"><b>{t('Find')}</b><input type="text" aria-label={t('Find')} value={find} onChange={(e) => setFind(e.target.value)} autoFocus /></div>
          <div className="bmr"><b>{t('Replace with')}</b><input type="text" aria-label={t('Replace with')} value={repl} onChange={(e) => setRepl(e.target.value)} /></div>
          <div className="bmr"><b>{t('Look in')}</b><div className="segs" role="group" aria-label={t('Look in')}>{([['answers', 'Answers'], ['examples', 'Example questions']] as const).map(([k, l]) => <button key={k} type="button" aria-pressed={where === k} onClick={() => setWhere(k)}>{t(l)}</button>)}</div></div>
          <div className="bmr"><b>{t('Language')}</b><div className="segs" role="group" aria-label={t('Language')}>{[...langsAll.map((l) => [l, LN[l]] as const), ['all', t('All')] as const].map(([k, l]) => <button key={k} type="button" aria-pressed={lg === k} onClick={() => setLg(k)}>{l}</button>)}</div></div>
          <div className="bpv" aria-live="polite">
            {!find ? <div className="bnote">{t('Type the text to find. You see the change here before anything is changed.')}</div> : !plan.length ? <div className="bnote">{t('This text was not found.')}</div> : <>
              {plan.slice(0, 4).map((c) => <div key={c.id + c.lang + c.where}><small>{c.key} · {LN[c.lang]}</small><Diff before={c.before} find={find} repl={repl} /></div>)}
              <div className="bnote">{plan.length > 4 ? t('…and {n} more. ', { n: plan.length - 4 }) : ''}{t(planIds.size === 1 ? 'Found in 1 of {n} entries.' : 'Found in {k} of {n} entries.', { k: planIds.size, n })}{planIds.size < n ? ' ' + t('The others are left as they are.') : ''}</div></>}
          </div>
          <div className="bmx"><button className="btn" type="button" onClick={onClose}>{t('Cancel')}</button><button className="btn pri" type="button" disabled={!plan.length} onClick={applyReplace}>{t(planIds.size === 1 ? 'Apply to 1 entry' : 'Apply to {n} entries', { n: planIds.size })}</button></div>
        </div>}

        {tab === 'paste' && <div>
          <p className="bnote">{t('Paste rows from Excel or Google Sheets: entry name, answer ({l}), example questions separated by |. The entry names must already exist.', { l: LN[src] })}</p>
          <textarea className="bpaste" aria-label={t('Paste a table')} rows={7} placeholder={'deposit_how\tTo make a deposit, go to Wallet…\thow to deposit | how to dep | depo how'} value={paste} onChange={(e) => setPaste(e.target.value)} />
          <div className="bpv" aria-live="polite">{rows.length ? <div className="bnote">{t('{k} rows match an entry.', { k: found.length })}{missing.length ? ' ' + t('Not found, left out: {l}', { l: missing.slice(0, 6).map((r) => r.key || '—').join(', ') + (missing.length > 6 ? '…' : '') }) : ''}</div> : <div className="bnote">{t('Nothing pasted yet.')}</div>}</div>
          <div className="bmx"><button className="btn" type="button" onClick={onClose}>{t('Cancel')}</button><button className="btn pri" type="button" disabled={!found.length} onClick={applyPaste}>{t(found.length === 1 ? 'Apply to 1 entry' : 'Apply to {n} entries', { n: found.length })}</button></div>
        </div>}
      </div>
    </Modal>
  );
}
