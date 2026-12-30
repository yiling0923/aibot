// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { I18nProvider } from '../i18n';

const calls: { path: string; body?: unknown }[] = [];
let page: Record<string, unknown>;
vi.mock('../../lib/api', () => ({
  api: vi.fn(async (path: string, body?: unknown) => {
    calls.push({ path, body });
    if (path.startsWith('/api/admin/pairing?')) return page;
    if (path.startsWith('/api/admin/pairing/sentences')) return { sentences: SENTS, total: 13 };
    if (path === '/api/admin/pairing/pairs') { const pairs = (body as { pairs: unknown[] }).pairs; return { pairs, coverage: { deposit: { matched: 4, total: 13 } }, changed: true }; }
    if (path.endsWith('/mode')) { page = { ...page, botMode: 'answering' }; return { ok: true }; }
    if (path === '/api/admin/pairing/publish') { page = { ...page, changed: false, livePairs: 1 }; return { live: 1 }; }
    if (path === '/api/admin/pairing/chat') return { answer: 'Pick a bank.', decision: 'answer' };
    if (path === '/api/admin/pairing/test') return { draft: { name: 'How to deposit', keyword: 'deposit', words: ['how'], answer: 'Pick a bank.' }, live: null };
    return {};
  }),
}));
const SENTS = [{ id: 3, text: 'how to deposit 100 sgd?' }, { id: 2, text: 'deposit not in since morning' }, { id: 1, text: 'depo how long' }];
const toast = vi.fn();
const KB = [
  { id: 1, merchant: 'A', intent_key: 'dep_how', status: 'live', translations: { en: { answer_text: 'Go to Wallet and pick a bank.', question_examples: [] } } },
  { id: 2, merchant: 'A', intent_key: 'dep_off', status: 'draft', translations: { en: { answer_text: 'Switched off text.', question_examples: [] } } },
];
vi.mock('../store', () => ({ usePanel: () => ({ merchant: 'A', M: { name: 'EU9 SG' }, isAdmin: true, toast, draft: { kb: KB } }) }));
import Pairing from './Pairing';

const PAGE = (over = {}) => ({
  connection: { configured: true, baseUrl: 'https://x.test', last4: 'abcd' }, syncedAt: new Date().toISOString(), publishedAt: null, livePairs: 0, changed: false,
  keywords: [{ keyword: 'deposit', spellings: ['depo'], sentences: 13, chats: 7, customers: 6 }, { keyword: 'withdraw', spellings: [], sentences: 9, chats: 5, customers: 5 }],
  words: { deposit: [{ word: 'how', n: 8 }, { word: 'how long', n: 3 }, { word: '[amount]', n: 5 }], withdraw: [] }, pairs: [], coverage: { deposit: { matched: 0, total: 13 } }, ...over,
});
const dt = (w: string) => ({ dataTransfer: { getData: () => w, setData: () => undefined, effectAllowed: '' } });
const view = () => render(<MemoryRouter><I18nProvider><Pairing /></I18nProvider></MemoryRouter>);

beforeEach(() => { calls.length = 0; page = PAGE(); toast.mockClear(); localStorage.setItem('tourPairSeen', '1'); });
afterEach(cleanup);

describe('Keyword pairing page', () => {
  it('shows the keywords in a drop-down and the customer sentences of the chosen one, with the main keyword in bold', async () => {
    view();
    expect(((await screen.findByRole('combobox', { name: 'Main keyword' })) as HTMLSelectElement).value).toBe('deposit');
    expect((await screen.findAllByTestId('sentence')).length).toBe(3);
    expect(screen.getByLabelText('how to deposit 100 sgd?').querySelector('em.hl')!.textContent).toBe('deposit');
    expect(screen.getByLabelText('depo how long').querySelector('em.hl')!.textContent).toBe('depo');            // a spelling of the main keyword too
    fireEvent.change(screen.getByLabelText('Search sentences'), { target: { value: 'not in' } });
    await waitFor(() => expect(calls.some((c) => c.path.includes('q=not%20in'))).toBe(true));
  });

  it('dropping a sentence on "New pair" makes a pair with the main keyword locked in and the sentence gone from the list; sub keywords are typed; a sentence can be dragged into a second pair; × takes it out', async () => {
    view(); await screen.findAllByTestId('sentence');
    fireEvent.drop(screen.getByText(/New pair: drop a sentence here/).closest('.newp')!, dt('how to deposit 100 sgd?'));
    const card = (await screen.findByTestId('pair'));
    expect(card.textContent).toContain('deposit'); expect(card.textContent).toContain('how to deposit 100 sgd?');
    expect(screen.getAllByTestId('sentence').length).toBe(2);                                                     // paired sentences leave the list
    fireEvent.click(screen.getByRole('button', { name: '+ Sub keyword' }));
    const input = screen.getByLabelText('Sub keyword'); fireEvent.change(input, { target: { value: 'How' } }); fireEvent.keyDown(input, { key: 'Enter' });
    expect(card.textContent).toContain('how');
    const chipHow = card.querySelector('.chip.subc')!; const main = card.querySelector('.chip.kwmain')!;                                                  // drag the sub keyword to the front of the main keyword: no drop-down
    expect(screen.queryByLabelText('Where is how')).toBeNull();
    fireEvent.dragStart(chipHow, { dataTransfer: { setData() {} } }); fireEvent.dragOver(main, { clientX: -1 }); fireEvent.drop(main, { clientX: -1 }); fireEvent.dragEnd(chipHow);
    await waitFor(() => expect(card.textContent).toMatch(/how.*deposit/i));
    fireEvent.drop(screen.getByText(/New pair: drop a sentence here/).closest('.newp')!, dt('how to deposit 100 sgd?'));     // the same sentence in a second pair
    expect((await screen.findAllByTestId('pair')).length).toBe(2);
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove sentence' })[0]);
    expect(screen.getAllByTestId('sentence').length).toBe(2);                                                     // still in the other pair
    await waitFor(() => expect(calls.some((c) => c.path === '/api/admin/pairing/pairs')).toBe(true), { timeout: 2000 });
    const saved = calls.filter((c) => c.path === '/api/admin/pairing/pairs').pop()!.body as { pairs: { keyword: string; words: string[]; sentences: string[] }[] };
    expect(saved.pairs[0]).toMatchObject({ keyword: 'deposit', words: ['<how'], sentences: [] }); expect(saved.pairs[1]).toMatchObject({ words: [], sentences: ['how to deposit 100 sgd?'] });
  });

  it('Save makes the pairs live; staff then see it live', async () => {
    page = PAGE({ pairs: [{ id: 1, keyword: 'deposit', name: 'How to deposit', words: ['how'], answer: 'Pick a bank.' }], livePairs: 0, changed: true });
    view();
    const btn = await screen.findByRole('button', { name: 'Save' });
    fireEvent.click(btn);
    await waitFor(() => expect(calls.some((c) => c.path === '/api/admin/pairing/publish')).toBe(true));
    expect(calls.findIndex((c) => c.path === '/api/admin/pairing/pairs')).toBeLessThan(calls.findIndex((c) => c.path === '/api/admin/pairing/publish'));
    expect(await screen.findByRole('button', { name: 'Saved' })).toBeTruthy();
  });

  it('asks an admin to connect LiveChat first when there is no connection', async () => {
    page = PAGE({ connection: { configured: false, baseUrl: null, last4: null }, keywords: [] });
    view(); expect(await screen.findByText('Connect to LiveChat')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('LiveChat address'), { target: { value: 'https://livechat.test' } });
    fireEvent.change(screen.getByLabelText('Open API token'), { target: { value: 'lci_x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.find((c) => c.path === '/api/admin/pairing/connection')?.body).toEqual({ merchant: 'A', baseUrl: 'https://livechat.test', token: 'lci_x' }));
  });

  it('Ctrl-click and Shift-click pick many sentences; dragging one of them drops all on a pair or on "New pair"; Esc or a plain click clears the pick', async () => {
    view(); const rows = await screen.findAllByTestId('sentence');
    fireEvent.click(rows[0], { ctrlKey: true }); fireEvent.click(rows[2], { shiftKey: true });
    expect(screen.getAllByTestId('sentence').filter((r) => r.classList.contains('picked')).length).toBe(3); expect(screen.getByText('3 selected')).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' }); expect(screen.queryByText('3 selected')).toBeNull();
    fireEvent.click(rows[0], { ctrlKey: true }); fireEvent.click(rows[1], { ctrlKey: true });
    fireEvent.click(rows[2]);                                                          // a plain click only clears the pick, it does not start a pair
    expect(screen.queryByText('2 selected')).toBeNull(); expect(screen.queryAllByTestId('pair').length).toBe(0);
    fireEvent.click(rows[0], { ctrlKey: true }); fireEvent.click(rows[1], { ctrlKey: true });
    const store: Record<string, string> = {};
    fireEvent.dragStart(rows[0], { dataTransfer: { setData: (k: string, v: string) => { store[k] = v; }, setDragImage: () => undefined, effectAllowed: '' } });
    expect(JSON.parse(store['application/x-sentences']).length).toBe(2);
    fireEvent.drop(screen.getByText(/New pair: drop a sentence here/).closest('.newp')!, { dataTransfer: { getData: (k: string) => store[k] ?? '', setData: () => undefined, effectAllowed: '' } });
    expect(screen.getAllByTestId('pair').length).toBe(1); expect(screen.getAllByTestId('sentence').length).toBe(1);   // one new pair holds both; they left the list
  });
  it('"Try a sentence" says which pair fits', async () => {
    view(); const input = await screen.findByLabelText('Try a sentence');
    fireEvent.change(input, { target: { value: 'depo how' } }); fireEvent.click(screen.getByRole('button', { name: 'Check' }));
    expect(await screen.findByText('How to deposit')).toBeTruthy();
    expect(await screen.findByText('Pick a bank.')).toBeTruthy();                                              // and what the bot really answers
  });
  it('tells an admin the bot is silent (listening) and turns answering on with one button', async () => {
    page = PAGE({ botMode: 'listening' });
    view(); expect(await screen.findByText(/The bot is silent for this merchant/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Turn on answering' }));
    await waitFor(() => expect(calls.some((c) => c.path === '/api/admin/merchants/A/mode' && (c.body as { mode: string }).mode === 'answering')).toBe(true));
    await waitFor(() => expect(screen.queryByText(/The bot is silent for this merchant/)).toBeNull());
  });

  it('the answer is typed by hand as text rows: + Add row adds a row, × removes it, and the rows are saved as one answer; an old pair that used an entry gets the entry text as rows', async () => {
    page = PAGE({ pairs: [{ id: 5, keyword: 'deposit', name: 'Deposit how', words: ['how'], answer: 'First line.', sentences: ['how to deposit'], entry: null }, { id: 6, keyword: 'deposit', name: 'Deposit off', words: ['off'], answer: '', sentences: [], entry: 'dep_how' }] });
    view();
    expect(await screen.findByLabelText('Answer for Deposit how')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: '+ Add row' })[0]);
    const second = await screen.findByLabelText('Answer row 2 for Deposit how');
    fireEvent.change(second, { target: { value: 'Second line.' } });
    await waitFor(() => expect(calls.some((c) => c.path === '/api/admin/pairing/pairs' && (c.body as { pairs: { answer: string }[] }).pairs[0].answer === 'First line.\n\nSecond line.')).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: 'Remove row 2' }));
    await waitFor(() => expect(screen.queryByLabelText('Answer row 2 for Deposit how')).toBeNull());
    expect(((await screen.findByLabelText('Answer for Deposit off')) as HTMLTextAreaElement).value).toBe('Go to Wallet and pick a bank.');     // an old pair that used an entry gets the entry's text as its own row
    expect(screen.queryByText(/Knowledge base entry/)).toBeNull();
  });

  it('the guided tour opens from its button, Next and Back move between steps, Skip closes it, and the first visit opens it by itself once', async () => {
    page = PAGE({ pairs: [{ id: 5, keyword: 'deposit', name: 'Deposit how', words: ['how'], answer: 'First line.', sentences: ['how to deposit'], entry: null }] });
    view();
    fireEvent.click(await screen.findByRole('button', { name: /Help\?/ }));
    const dlg = await screen.findByRole('dialog', { name: 'Guided tour' });
    expect(dlg.textContent).toContain('Step 1 of 10'); expect(dlg.textContent).toContain('Welcome To Keyword Pairing');
    fireEvent.click(screen.getByRole('button', { name: 'Next' })); expect(dlg.textContent).toContain('1 · Choose A Main Keyword');
    fireEvent.click(screen.getByRole('button', { name: 'Next' })); fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(dlg.textContent).toContain('3 · Pick Several Sentences');
    fireEvent.click(screen.getByRole('button', { name: 'Back' })); expect(dlg.textContent).toContain('2 · Look At What Customers Say');
    fireEvent.click(screen.getByRole('button', { name: 'Skip' })); expect(screen.queryByRole('dialog', { name: 'Guided tour' })).toBeNull();
    expect(localStorage.getItem('tourPairSeen')).toBe('1');
    cleanup(); localStorage.removeItem('tourPairSeen'); view();                                        // a first visit: it opens by itself
    expect(await screen.findByRole('dialog', { name: 'Guided tour' }, { timeout: 3000 })).toBeTruthy();
  });
});
