/** LiveChat's keyword feed (the "open API"): the keywords customers wrote and the sentences that contain them. Customer messages only, personal details already masked. */
type Fetch = typeof fetch;
export class FeedError extends Error { constructor(public status: number, public code: string, message: string) { super(message); } }

export interface FeedKeyword { keyword: string; spellings: string[]; occurrences: number; sentences: number; chats: number; customers: number }
export interface FeedSentence { message_id: number; conversation_id: string | number; conversation_status: string; customer_id: string | null; text: string; sent_at: string }
export interface SentencePage { sentences: FeedSentence[]; next_after_id: number; has_more: boolean }

const MESSAGES: Record<string, string> = {
  invalid_token: 'LiveChat did not accept the token. Check it on the merchant page.',
  merchant_inactive: 'This merchant is not active in LiveChat.',
  rate_limited: 'LiveChat asked us to slow down. Try again in a moment.',
};

export class FeedClient {
  /** `token` may be empty: some setups add the token on the way out (the cloud test does), then no Authorization header is sent. */
  constructor(private base: string, private token: string | null, private fetchFn: Fetch = fetch, private timeoutMs = 20000) {}

  private async get<T>(path: string, params: Record<string, string | number | undefined>, retried = false): Promise<T> {
    const qs = new URLSearchParams(); for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') qs.set(k, String(v));
    const url = this.base.replace(/\/+$/, '') + '/api/v1' + path + (qs.size ? '?' + qs : '');
    const r = await this.fetchFn(url, { headers: { accept: 'application/json', ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) }, signal: AbortSignal.timeout(this.timeoutMs) });
    if (r.status === 429 && !retried) {                                        // wait as long as LiveChat says, then ask once more
      const wait = Math.min(20, Math.max(1, Number(r.headers.get('retry-after')) || 2));
      await new Promise((ok) => setTimeout(ok, wait * 1000)); return this.get<T>(path, params, true);
    }
    const body = (await r.json().catch(() => ({}))) as { error?: string; message?: string; errors?: Record<string, string> };
    if (!r.ok) {
      const code = body.error ?? 'error', extra = body.errors ? ' (' + Object.entries(body.errors).map(([k, v]) => `${k}: ${v}`).join(', ') + ')' : '';
      throw new FeedError(r.status, code, (MESSAGES[code] ?? body.message ?? `LiveChat answered ${r.status}.`) + extra);
    }
    return body as T;
  }

  async keywords(range = 'last_30_days', limit = 30): Promise<{ timezone: string; keywords: FeedKeyword[] }> {
    return this.get('/keywords', { range, limit });
  }
  async sentences(keyword: string, opts: { range?: string; afterId?: number; limit?: number } = {}): Promise<SentencePage> {
    return this.get(`/keywords/${encodeURIComponent(keyword)}/sentences`, { range: opts.range ?? 'last_30_days', status: 'all', after_id: opts.afterId || undefined, limit: opts.limit ?? 200 });
  }
}
