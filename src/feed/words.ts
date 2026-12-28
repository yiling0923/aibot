/** Reading customer sentences: the words in them, the sub keywords found next to a main keyword, and whether a pair fits a sentence. */

const TOKEN = /\[(?:number|email|phone|amount)\]|[\p{L}\p{N}']+/gu;
// Only words that say nothing on their own. "how", "not", "when" are kept on purpose: they are what makes a question ("how to deposit").
const FILLER = new Set(['i', 'a', 'an', 'the', 'to', 'is', 'am', 'are', 'my', 'me', 'you', 'u', 'ur', 'it', 'of', 'and', 'in', 'on', 'for', 'ah', 'lah', 'lor', 'sir', 'pls', 'please', 'hi', 'hello', 'ok', 'can', 'do', 'at', 'this', 'that', 'there', 'have', 'has', 'was', 'be', 'with', 'so', 'just', 'got', 'dont', "don't", 'did', 'want', 'need', 'give', 'get', 'what', 'up', 'if', 'but', 'or', 'we', 'he', 'she', 'they', 'go']);

/** The words of a sentence, in order. A visible number (under 6 digits, so an amount) becomes [amount]; masked ones stay [number], [email], [phone]. */
export function tokens(text: string): string[] {
  const out: string[] = [];
  for (const m of text.normalize('NFKC').toLowerCase().matchAll(TOKEN)) {
    const w = m[0].replace(/^'+|'+$/g, ''); if (!w) continue;
    out.push(/^\p{N}+$/u.test(w) ? '[amount]' : w);
  }
  return out;
}
const phraseOf = (t: string[]) => ' ' + t.join(' ') + ' ';

/** Is this word or phrase ("how long", "[amount]") in the sentence? Whole words only. */
export const hasPhrase = (sentence: string, phrase: string) => { const p = tokens(phrase); return p.length > 0 && phraseOf(tokens(sentence)).includes(phraseOf(p)); };

/**
 * The sub keywords of a main keyword: single words and pairs of neighbouring words that customers wrote in the same sentence,
 * with the number of sentences. The main keyword and its spellings are left out, and so are words that say nothing alone.
 */
export function subWords(sentences: string[], main: string, spellings: string[], max = 30): { word: string; n: number }[] {
  const skip = new Set([...tokens(main), ...spellings.flatMap((s) => tokens(s))]);
  const count = new Map<string, number>();
  for (const s of sentences) {
    const t = tokens(s), seen = new Set<string>();
    for (let i = 0; i < t.length; i++) {
      const a = t[i];
      if (a.length < 2 || skip.has(a)) continue;
      if (!FILLER.has(a)) seen.add(a);
      const b = t[i + 1];
      if (b && b.length >= 2 && !skip.has(b) && !(FILLER.has(a) && FILLER.has(b))) seen.add(a + ' ' + b);
    }
    for (const w of seen) count.set(w, (count.get(w) ?? 0) + 1);
  }
  const rows = [...count].filter(([, n]) => n >= 2).sort((x, y) => y[1] - x[1] || y[0].length - x[0].length);
  // A pair of words that nearly always appears with just one word of it adds nothing: keep the longer one when the counts are close.
  const keep: { word: string; n: number }[] = [];
  for (const [word, n] of rows) {
    if (keep.some((k) => k.word.includes(word) && k.n >= n * 0.8)) continue;     // "how" hidden by "how to" when nearly every "how" is "how to"
    keep.push({ word, n });
    if (keep.length >= max) break;
  }
  return keep;
}

export interface Pair { id: number; keyword: string; name: string; words: string[]; answer: string | null; sentences?: string[]; entry?: string | null }

/** A sub keyword may say where it must stand: "<how to" is before the main keyword, ">how" after it, plain "how" anywhere. */
export function splitWord(w: string): { text: string; pos: 'before' | 'after' | 'any' } {
  const c = w[0]; return c === '<' || c === '>' ? { text: w.slice(1).trim(), pos: c === '<' ? 'before' : 'after' } : { text: w, pos: 'any' };
}
export const joinWord = (text: string, pos: 'before' | 'after' | 'any') => (pos === 'before' ? '<' : pos === 'after' ? '>' : '') + text;
const startsOf = (t: string[], p: string[]): number[] => { const r: number[] = []; for (let i = 0; i + p.length <= t.length; i++) if (p.every((x, j) => t[i + j] === x)) r.push(i); return r; };

/** Does the sentence fit the pair? The main keyword (or one of its spellings) and every word of the pair must be in it, each word on the side it asks for. */
export function fits(sentence: string, pair: Pair, spellings: string[]): boolean {
  const t = tokens(sentence);
  const mains = [pair.keyword, ...spellings].flatMap((k) => { const p = tokens(k); return p.length ? startsOf(t, p).map((i) => ({ from: i, to: i + p.length })) : []; });
  const ws = pair.words.map((w) => { const { text, pos } = splitWord(w), p = tokens(text); return { p, pos, at: p.length ? startsOf(t, p) : [] }; });
  return mains.some((m) => ws.every((w) => w.p.length > 0 && w.at.some((i) => (w.pos === 'before' ? i + w.p.length <= m.from : w.pos === 'after' ? i >= m.to : true))));
}

/** The pair that fits best: the one with the most keywords wins; on a tie the earlier one in the list. */
export function bestPair(sentence: string, pairs: Pair[], spellingsOf: (keyword: string) => string[]): Pair | null {
  const same = phraseOf(tokens(sentence));                                      // a sentence staff paired, word for word, goes to that pair first
  const exact = pairs.find((p) => same && (p.sentences ?? []).some((x) => phraseOf(tokens(x)) === same));
  if (exact) return exact;
  let best: Pair | null = null;
  for (const p of pairs) if (fits(sentence, p, spellingsOf(p.keyword)) && (!best || p.words.length > best.words.length)) best = p;
  return best;
}

/**
 * Every question in a message: one pair for each main keyword found (the one with the most words of that keyword), in the order the customer wrote them.
 * A message that is word for word a paired sentence goes to that one pair only. Up to 3 pairs.
 */
export function matchAll(sentence: string, pairs: Pair[], spellingsOf: (keyword: string) => string[]): Pair[] {
  const same = phraseOf(tokens(sentence)), exact = pairs.find((p) => same && (p.sentences ?? []).some((x) => phraseOf(tokens(x)) === same));
  if (exact) return [exact];
  const at = (p: Pair) => Math.min(...[p.keyword, ...spellingsOf(p.keyword)].map((k) => { const t = tokens(k); return t.length ? same.indexOf(phraseOf(t)) : -1; }).filter((i) => i >= 0));
  const best = new Map<string, Pair>();
  for (const p of pairs) if (fits(sentence, p, spellingsOf(p.keyword))) { const b = best.get(p.keyword); if (!b || p.words.length > b.words.length) best.set(p.keyword, p); }
  return [...best.values()].sort((a, b) => at(a) - at(b)).slice(0, 3);
}
