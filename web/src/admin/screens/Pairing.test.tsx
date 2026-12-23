// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider } from '../i18n';

const calls: { path: string; body?: unknown }[] = [];
let page: Record<string, unknown>;
vi.mock('../../lib/api', () => ({
  api: vi.fn(async (path: string, body?: unknown) => {
    calls.push({ path, body });
    if (path.startsWith('/api/admin/pairing?')) return page;
    if (path === '/api/admin/pairing/pairs') { const pairs = (body as { pairs: unknown[] }).pairs; return { pairs, coverage: { deposit: { matched: 4, total: 13 } }, changed: true }; }
    if (path === '/api/admin/pairing/publish') { page = { ...page, changed: false, livePairs: 1 }; return { live: 1 }; }
    if (path === '/api/admin/pairing/test') return { draft: { name: 'How to deposit', keyword: 'deposit', words: ['how'], answer: 'Pick a bank.' }, live: null };
    return {};
  }),
}));
const toast = vi.fn();
vi.mock('../store', () => ({ usePanel: () => ({ merchant: 'A', M: { name: 'EU9 SG' }, isAdmin: true, toast }) }));
import Pairing from './Pairing';

const PAGE = (over = {}) => ({
  connection: { configured: true, baseUrl: 'https://x.test', last4: 'abcd' }, syncedAt: new Date().toISOString(), publishedAt: null, livePairs: 0, changed: false,
  keywords: [{ keyword: 'deposit', spellings: ['depo'], sentences: 13, chats: 7, customers: 6 }, { keyword: 'withdraw', spellings: [], sentences: 9, chats: 5, customers: 5 }],
  words: { deposit: [{ word: 'how', n: 8 }, { word: 'how long', n: 3 }, { word: '[amount]', n: 5 }], withdraw: [] }, pairs: [], coverage: { deposit: { matched: 0, total: 13 } }, ...over,
});
const dt = (w: string) => ({ dataTransfer: { getData: () => w, setData: () => undefined, effectAllowed: '' } });
const view = () => render(<I18nProvider><Pairing /></I18nProvider>);

beforeEach(() => { calls.length = 0; page = PAGE(); toast.mockClear(); });
afterEach(cleanup);

describe('Keyword pairing page', () => {
  it('shows the keywords from LiveChat and the words found with the chosen one', async () => {
    view();
    expect(((await screen.findByRole('combobox', { name: 'Main keyword' })) as HTMLSelectElement).value).toBe('deposit');
    expect(screen.getByRole('button', { name: 'how long' })).toBeTruthy();
    fireEvent.change(screen.getByRole('combobox', { name: 'Main keyword' }), { target: { value: 'withdraw' } });
    expect(await screen.findByText(/No words yet/)).toBeTruthy();
  });

  it('dropping a word on "New pair" makes a pair with the main keyword locked in; dropping another word on it adds to it; × takes it out', async () => {
    view(); await screen.findByRole('button', { name: 'how' });
    fireEvent.drop(screen.getByText(/New pair: drop a word here/).closest('.newp')!, dt('how'));
    const card = (await screen.findByTestId('pair'));
    expect(card.textContent).toContain('deposit'); expect(card.textContent).toContain('how');
    expect((screen.getByLabelText('Pair name') as HTMLInputElement).value).toBe('Deposit how');
    fireEvent.drop(card, dt('[amount]'));
    expect(card.textContent).toContain('[amount]');
    fireEvent.click(screen.getByRole('button', { name: 'Remove [amount]' }));
    expect(card.textContent).not.toContain('[amount]');
    await waitFor(() => expect(calls.some((c) => c.path === '/api/admin/pairing/pairs')).toBe(true), { timeout: 2000 });
    const saved = calls.filter((c) => c.path === '/api/admin/pairing/pairs').pop()!.body as { pairs: { keyword: string; words: string[] }[] };
    expect(saved.pairs[0]).toMatchObject({ keyword: 'deposit', words: ['how'] });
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

  it('"Try a sentence" says which pair fits', async () => {
    view(); const input = await screen.findByLabelText('Try a sentence');
    fireEvent.change(input, { target: { value: 'depo how' } }); fireEvent.click(screen.getByRole('button', { name: 'Check' }));
    expect(await screen.findByText('How to deposit')).toBeTruthy();
  });
});
