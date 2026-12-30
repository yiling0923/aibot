import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useT } from './i18n';

/** One step of a guided tour. `target` is a list of CSS selectors to light up (none: the box sits in the middle). `demo` plays a small animation on the real page without changing any data. */
export interface TourStep { title: string; text: string; target?: string[]; demo?: 'pick' | 'drag'; corner?: boolean }

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const PICK = 'tour-pick';

/** A step-by-step guide: the page goes dim, one part lights up, and a small box explains it. Next and Back move, Skip or Esc closes. */
export default function Tour({ steps, onClose }: { steps: TourStep[]; onClose: () => void }) {
  const { t } = useT();
  const [i, setI] = useState(0);
  const [box, setBox] = useState<{ l: number; t: number; w: number; h: number } | null>(null);
  const [vw, setVw] = useState(() => ({ w: window.innerWidth, h: window.innerHeight }));
  const cur = useRef<HTMLDivElement>(null); const ghost = useRef<HTMLDivElement>(null); const hint = useRef<HTMLDivElement>(null); const next = useRef<HTMLButtonElement>(null);
  const step = steps[i]; const last = i === steps.length - 1;
  const go = (n: number) => setI(Math.min(steps.length - 1, Math.max(0, n)));

  const find = (sels?: string[]) => (sels ?? []).map((s) => document.querySelector<HTMLElement>(s)).filter((e): e is HTMLElement => !!e);

  // Light up the target(s): the box around them follows the page when it scrolls or the window changes size.
  useLayoutEffect(() => {
    const measure = () => {
      setVw({ w: window.innerWidth, h: window.innerHeight });
      const els = find(step.target); if (!els.length) { setBox(null); return; }
      const rs = els.map((e) => e.getBoundingClientRect()); const l = Math.min(...rs.map((r) => r.left)), tp = Math.min(...rs.map((r) => r.top));
      setBox({ l, t: tp, w: Math.max(...rs.map((r) => r.right)) - l, h: Math.max(...rs.map((r) => r.bottom)) - tp });
    };
    find(step.target)[0]?.scrollIntoView?.({ block: "center" });
    measure(); window.addEventListener('resize', measure); window.addEventListener('scroll', measure, true);
    return () => { window.removeEventListener('resize', measure); window.removeEventListener('scroll', measure, true); };
  }, [i]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { next.current?.focus(); }, [i]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); setI((n) => Math.min(steps.length - 1, n + 1)); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); setI((n) => Math.max(0, n - 1)); }
    };
    window.addEventListener('keydown', key, true); return () => window.removeEventListener('keydown', key, true);
  }, [onClose, steps.length]);

  // The small animations: a hand picks two sentences (Ctrl + click) and drags them to a pair. Only looks; the page data never changes.
  useEffect(() => {
    if (!step.demo) return;
    let alive = true; const rows = () => Array.from(document.querySelectorAll<HTMLElement>('[data-testid="sentence"]'));
    const mark = (on: boolean, els: HTMLElement[]) => els.forEach((e) => e.classList.toggle(PICK, on));
    const clear = () => rows().forEach((e) => e.classList.remove(PICK));
    const at = (el: HTMLElement, dx = 70): [number, number] => { const r = el.getBoundingClientRect(); return [r.left + dx, r.top + r.height / 2]; };
    const put = (el: HTMLElement | null, x: number, y: number) => { if (el) { el.style.left = x + 'px'; el.style.top = y + 'px'; } };
    const say = (text: string, x: number, y: number) => { const h = hint.current; if (h) { h.textContent = text; h.style.display = 'block'; put(h, x + 22, y - 36); } };
    const hide = () => { for (const r of [cur, ghost, hint]) if (r.current) r.current.style.display = 'none'; };
    const press = async () => { cur.current?.classList.add('dn'); await sleep(140); cur.current?.classList.remove('dn'); };
    const run = async () => {
      await sleep(500);
      while (alive) {
        const all = rows(); const a = all[1] ?? all[0]; const b = all[3] ?? all[2] ?? (all[1] ? all[0] : undefined); if (!a) return;
        const picked = [a, b].filter((e): e is HTMLElement => !!e && e !== undefined).filter((e, k, arr) => arr.indexOf(e) === k);
        clear(); const c = cur.current; if (!c) return; c.style.display = 'block'; c.style.transition = 'none'; put(c, ...at(a, 20)); await sleep(60); c.style.transition = '';
        if (step.demo === 'pick') {
          let [x, y] = at(a); put(c, x, y); await sleep(950); if (!alive) return; await press(); mark(true, [a]); say(t('Click picks one'), x, y); await sleep(1300); if (!alive) return;
          if (b && b !== a) { [x, y] = at(b); put(c, x, y); say(t('Ctrl + click adds another'), x, y); await sleep(1100); if (!alive) return; await press(); mark(true, [b]); await sleep(800); if (!alive) return; }
          say(picked.length === 1 ? t('1 sentence picked') : t('{n} sentences picked', { n: picked.length }), x, y); await sleep(2300);
        } else {
          mark(true, picked); const last = picked[picked.length - 1]; let [x, y] = at(last); put(c, x, y); await sleep(900); if (!alive) return; await press();
          say(t('Drag a picked sentence'), x, y); await sleep(900); if (!alive) return;
          const g = ghost.current; const pair = document.querySelector<HTMLElement>('[data-testid="pair"]') ?? document.querySelector<HTMLElement>('.newp');
          if (!g || !pair) { await sleep(1500); continue; }
          g.textContent = picked.length === 1 ? t('1 sentence') : t('{n} sentences', { n: picked.length }); g.style.display = 'block'; g.style.transition = 'none'; put(g, x, y - 10); await sleep(40); g.style.transition = '';
          const pr = pair.getBoundingClientRect(); const tx = pr.left + Math.min(120, pr.width / 3), ty = pr.top + Math.min(70, pr.height / 2); put(c, tx, ty); put(g, tx, ty - 10); if (hint.current) hint.current.style.display = 'none'; await sleep(1300); if (!alive) return;
          g.style.display = 'none'; await press(); say(t('Dropped. They go into the pair ✓'), tx, ty - 20); await sleep(2600);
        }
        if (!alive) return;
      }
    };
    void run().then(() => undefined);
    return () => { alive = false; clear(); hide(); };
  }, [i]); // eslint-disable-line react-hooks/exhaustive-deps

  // Where the small box goes: beside the lit part when there is room, else below it; in a corner for the animated steps.
  const TW = 340, TH = 200; let tx = vw.w / 2 - TW / 2, ty = vw.h / 2 - TH / 2;
  if (box) {
    if (step.corner) { tx = vw.w - TW - 18; ty = vw.h - TH - 18; }
    else if (box.l + box.w + 18 + TW <= vw.w) { tx = box.l + box.w + 18; ty = Math.min(Math.max(10, box.t), vw.h - TH - 10); }
    else if (box.l - 18 - TW >= 10) { tx = box.l - 18 - TW; ty = Math.min(Math.max(10, box.t), vw.h - TH - 10); }
    else { tx = Math.min(Math.max(10, box.l), vw.w - TW - 10); ty = box.t + box.h + 16 + TH > vw.h ? Math.max(10, box.t - TH - 16) : box.t + box.h + 16; }
  }

  return createPortal(
    <div className="tour" role="dialog" aria-modal="true" aria-label={t('Guided tour')}>
      <div className="tour-shade" onClick={(e) => e.stopPropagation()} />
      {box ? <div className="tour-hole" style={{ left: box.l - 6, top: box.t - 6, width: box.w + 12, height: box.h + 12 }} /> : <div className="tour-dim" />}
      <div className="tour-cur" ref={cur} aria-hidden="true"><svg viewBox="0 0 24 24" width="24" height="24"><path d="M4 2l15 9-6.5 1.6L9.6 19z" fill="#fff" stroke="#16233a" strokeWidth="1.6" strokeLinejoin="round" /></svg></div>
      <div className="tour-ghost" ref={ghost} aria-hidden="true" /><div className="tour-hint" ref={hint} aria-hidden="true" />
      <div className="tour-tip" style={{ left: tx, top: ty, width: TW }}>
        <div className="tour-step">{t('Step {n} of {m}', { n: i + 1, m: steps.length })}</div>
        <h3>{t(step.title)}</h3><p>{t(step.text)}</p>
        <div className="tour-foot">
          <div className="tour-dots" aria-hidden="true">{steps.map((_, k) => <i key={k} className={k === i ? 'on' : ''} />)}</div>
          <button type="button" className="tour-skip" onClick={onClose}>{t('Skip')}</button>
          <button type="button" className="btn sm" style={{ visibility: i ? 'visible' : 'hidden' }} onClick={() => go(i - 1)}>{t('Back')}</button>
          <button type="button" className="btn sm pri" ref={next} onClick={() => (last ? onClose() : go(i + 1))}>{last ? t('Done') : t('Next')}</button>
        </div>
      </div>
    </div>, document.body);
}
