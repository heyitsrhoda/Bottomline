// Turns web search results about a client into cited risk signals. Keyword rules, no AI,
// so the Assessor stays plain code. Signals feed the risk score only; the agent never mentions them.
import type { NewsSignal } from './types.ts';
import { DAY_MS } from './money.ts';

export interface SearchResult { title: string; url: string; description?: string; publishedAt?: string }

const NEGATIVE: [string, RegExp][] = [
  ['bankruptcy', /\b(bankrupt\w*|insolven\w*|chapter (7|11)|receivership|liquidat\w*)\b/i],
  ['layoffs', /\b(lay-?offs?|laid off|job cuts|downsiz\w*|furlough\w*)\b/i],
  ['closure', /\b(clos(es|ed|ing|ure) (its|their|all|the)?\s?(doors|stores?|locations?|business|shop)|shut(s|ting)? down|going out of business|ceas\w+ operations)\b/i],
  ['legal trouble', /\b(lawsuit|sued|fraud|indict\w*|unpaid (bills|wages|rent|taxes)|evict\w*|default(s|ed)? on)\b/i],
];
const POSITIVE: [string, RegExp][] = [
  ['funding', /\b(raises?|raised|secures?|secured|closes?) \$?[\d.,]+ ?(k|m|million|billion)?\b.*\b(funding|round|investment|seed|series [a-e])\b|\b(funding round|series [a-e])\b/i],
  ['expansion', /\b(opens? (a |its )?(new|second|third)|new (location|store|office)|expand(s|ing|ed)|record (revenue|sales|quarter))\b/i],
];

/** "Harbor Coffee Co." → "harbor coffee": the words a headline must contain to be about this client. */
export function nameKey(name: string): string {
  return name.toLowerCase().replace(/[.,]/g, '').replace(/\b(co|inc|llc|ltd|corp|company|the)\b/g, '').replace(/\s+/g, ' ').trim();
}

export function classifyNews(results: SearchResult[], clientName: string, now: Date, maxAgeDays = 365): NewsSignal[] {
  const key = nameKey(clientName);
  const out: NewsSignal[] = [];
  for (const r of results) {
    if (!r.url || !/^https?:\/\//.test(r.url)) continue;
    const text = `${r.title} ${r.description ?? ''}`;
    if (!key || !text.toLowerCase().replace(/[.,]/g, '').includes(key)) continue; // not clearly about this client
    if (r.publishedAt && now.getTime() - Date.parse(r.publishedAt) > maxAgeDays * DAY_MS) continue;
    const neg = NEGATIVE.find(([, re]) => re.test(text));
    const pos = neg ? undefined : POSITIVE.find(([, re]) => re.test(text));
    const hit = neg ?? pos;
    if (hit) out.push({ kind: neg ? 'negative' : 'positive', label: hit[0], title: r.title, url: r.url, publishedAt: r.publishedAt });
  }
  return out.slice(0, 5);
}
