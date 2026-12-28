import { Children, Fragment, isValidElement, useEffect, useId, useLayoutEffect, useRef, useState, type ChangeEvent, type ReactElement, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useT } from './i18n';

interface Opt { value: string; label: ReactNode; text: string; sub?: string; disabled?: boolean }
const textOf = (n: ReactNode): string => (n == null || typeof n === 'boolean' ? '' : Array.isArray(n) ? n.map(textOf).join('') : typeof n === 'object' && 'props' in n ? textOf((n as ReactElement<{ children?: ReactNode }>).props.children) : String(n));

/** The <option> elements inside the children (also inside fragments and arrays), as a plain list. */
function collect(children: ReactNode, out: Opt[] = []): Opt[] {
  Children.forEach(children, (c) => {
    if (!isValidElement(c)) return;
    const p = c.props as { value?: string | number; children?: ReactNode; disabled?: boolean; 'data-sub'?: string };
    if (c.type === 'option') { const text = textOf(p.children); out.push({ value: String(p.value ?? text), label: p.children ?? text, text, sub: p['data-sub'], disabled: p.disabled }); }
    else if (c.type === Fragment || c.type === 'optgroup') collect(p.children, out);
  });
  return out;
}

const Chevron = () => <svg className="nsel-chev" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>;
const Tick = () => <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 12.5 10 17.5 19 7.5" /></svg>;

interface Props {
  value?: string | number; onChange?: (e: ChangeEvent<HTMLSelectElement>) => void; children?: ReactNode; className?: string; id?: string; disabled?: boolean; style?: React.CSSProperties;
  'aria-label'?: string; icon?: ReactNode; searchPlaceholder?: string; title?: string;
}

/** A dropdown in the panel's own look, used instead of the browser's plain <select>. It takes the same props and <option> children, so a screen only changes the tag name.
 *  A real <select> stays in the page (hidden, not focusable): the label and tests still find it, and it holds the value. Lists of 8 or more get a search box. */
export function Select({ value, onChange, children, className, id, disabled, style, icon, searchPlaceholder, title, ...rest }: Props) {
  const { t } = useT(); const uid = useId();
  const all = collect(children); const cur = String(value ?? '');
  const sel = all.find((o) => o.value === cur);
  const action = /\b(bsel|mv)\b/.test(className ?? '');                                        // an action menu ("Change topic", "Move to…"): its empty first row is only the title
  const opts = action ? all.filter((o) => o.value !== '') : all;
  const [open, setOpen] = useState(false); const [q, setQ] = useState(''); const [hi, setHi] = useState(0);
  const btn = useRef<HTMLButtonElement>(null); const pop = useRef<HTMLDivElement>(null); const native = useRef<HTMLSelectElement>(null);
  const [box, setBox] = useState<{ left: number; top: number; width: number; up: boolean; max: number; fs: string } | null>(null);
  const searchable = opts.length >= 8;
  const shown = searchable && q.trim() ? opts.filter((o) => (o.text + ' ' + (o.sub ?? '')).toLowerCase().includes(q.trim().toLowerCase())) : opts;

  const place = () => {
    const r = btn.current?.getBoundingClientRect(); if (!r) return;
    const room = window.innerHeight - r.bottom - 12; const above = r.top - 12; const up = room < 220 && above > room;
    setBox({ left: Math.max(8, Math.min(r.left, window.innerWidth - r.width - 8)), top: up ? r.top - 6 : r.bottom + 6, width: Math.max(r.width, 120), up, fs: getComputedStyle(btn.current!).fontSize, max: Math.max(160, Math.min(340, up ? above : room)) });
  };
  useLayoutEffect(() => { if (open) place(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [open]);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { const n = e.target as Node; if (!pop.current?.contains(n) && !btn.current?.contains(n)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); btn.current?.focus(); } };       // closes only the list, not a pop-up behind it
    const move = (e: Event) => { if (!pop.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', away); document.addEventListener('keydown', key, true); window.addEventListener('resize', move); window.addEventListener('scroll', move, true);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', key, true); window.removeEventListener('resize', move); window.removeEventListener('scroll', move, true); };
  }, [open]);
  useEffect(() => { if (open) { setQ(''); setHi(Math.max(0, opts.findIndex((o) => o.value === cur))); } /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [open]);
  useEffect(() => { if (open) pop.current?.querySelector<HTMLElement>('[data-hi="1"]')?.scrollIntoView({ block: 'nearest' }); }, [hi, open, q]);

  const pick = (o: Opt) => {
    if (o.disabled) return; setOpen(false); btn.current?.focus();
    if (o.value === cur) return;
    const s = native.current; if (!s) return;
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set; setter?.call(s, o.value);          // the same change event a native select would send
    s.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (!open) { if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) { e.preventDefault(); setOpen(true); } return; }
    if (e.key === 'ArrowDown') { e.preventDefault(); setHi((h) => Math.min(shown.length - 1, h + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setHi((h) => Math.max(0, h - 1)); }
    else if (e.key === 'Enter') { e.preventDefault(); if (shown[hi]) pick(shown[hi]); }
  };

  return (
    <span className={'nsel' + (disabled ? ' off' : '')} style={style}>
      <select ref={native} id={id} className="nsel-native" tabIndex={-1} value={cur} disabled={disabled} onChange={onChange} {...rest}>{children}</select>
      <button ref={btn} type="button" className={'nsel-btn ' + (className ?? '') + (open ? ' open' : '')} disabled={disabled} title={title} aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? uid : undefined}
        onClick={() => setOpen((o) => !o)} onKeyDown={onKey}>
        {icon ? <span className="nsel-ic" aria-hidden="true">{icon}</span> : null}
        <span className="nsel-val">{sel ? sel.label : (all[0]?.label ?? '')}</span><Chevron />
      </button>
      {open && box && createPortal(
        <div ref={pop} id={uid} className={'nsel-pop' + (box.up ? ' up' : '')} role="listbox" style={{ left: box.left, width: box.width, fontSize: box.fs, ...(box.up ? { bottom: window.innerHeight - box.top } : { top: box.top }), maxHeight: box.max }} onKeyDown={onKey}>
          {searchable && <div className="nsel-sw"><input type="search" autoFocus className="nsel-search" placeholder={searchPlaceholder ?? t('Search')} aria-label={searchPlaceholder ?? t('Search')} value={q} onChange={(e) => { setQ(e.target.value); setHi(0); }} onKeyDown={onKey} /></div>}
          <div className="nsel-list">
            {shown.map((o, i) => (
              <button key={o.value + i} type="button" role="option" aria-selected={o.value === cur} data-hi={i === hi ? '1' : undefined} disabled={o.disabled} className={'nsel-opt' + (o.value === cur ? ' on' : '') + (i === hi ? ' hi' : '')} onMouseEnter={() => setHi(i)} onClick={() => pick(o)}>
                <span className="nsel-t"><b>{o.label}</b>{o.sub ? <small>{o.sub}</small> : null}</span>{o.value === cur ? <span className="nsel-tick"><Tick /></span> : null}
              </button>
            ))}
            {!shown.length && <div className="nsel-none">{t('No match')}</div>}
          </div>
        </div>, document.body)}
    </span>
  );
}
