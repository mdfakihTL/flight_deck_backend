import { decodeEntities } from './markup.js';
import { readCapped, type Fetch } from './upstream.js';

/**
 * Public news for the Radar's nine outside watches (M1–M9), read from Google News RSS (Bing News RSS if
 * Google does not answer). Only addresses built here from fixed queries are fetched: no page and no agent
 * can make the server fetch anything else. Items' own links are stored and shown, never fetched.
 */

export const WATCH_QUERIES: Readonly<Record<string, string>> = {
  M1: 'India hiring skills shortage GCC freshers report',
  M2: 'UGC notification online degree OR apprenticeship degree',
  M3: 'online degree launch India upGrad OR Unacademy OR Scaler OR "College Vidya"',
  M4: 'skill development tender OR RFP India NSDC OR "skill mission"',
  M5: 'company upskilling employees university partnership India',
  M6: 'university online programmes approval UGC OR AEDP OR NAAC',
  M7: 'online degree students reviews complaints India',
  M8: 'PhysicsWallah OR "PW Digital University" OR "TeamLease EdTech"',
  M9: 'work integrated degree demand India',
};

export const FEED_HOSTS: readonly string[] = ['news.google.com', 'www.bing.com'];
export const MAX_ITEMS_PER_QUERY = 10;
export const MAX_AGE_DAYS = 21;
const FEED_TIMEOUT_MS = 15_000;
const MAX_FEED_BYTES = 2_000_000;
const DAY_MS = 86_400_000;

export interface NewsItem {
  watch: string;
  title: string;
  link: string;
  source: string;
  /** ISO time. */
  publishedAt: string;
}

export const googleNewsUrl = (q: string): string => `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-IN&gl=IN&ceid=IN:en`;
export const bingNewsUrl = (q: string): string => `https://www.bing.com/news/search?q=${encodeURIComponent(q)}&format=rss&setlang=en-IN`;

const tag = (xml: string, name: string): string => decodeEntities((xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`))?.[1] ?? '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')).trim();

const isHttps = (s: string): boolean => {
  try {
    const u = new URL(s);
    return u.protocol === 'https:' && !u.username && !u.password;
  } catch {
    return false;
  }
};

/** The items of an RSS feed: title (without Google's " - Source" tail), https link, source, date. */
export function parseRss(xml: string, watch: string): NewsItem[] {
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].flatMap((m) => {
    const item = m[1] ?? '';
    const source = tag(item, 'source') || tag(item, 'News:Source') || '';
    let title = tag(item, 'title').replace(/\s+/g, ' ');
    if (source && title.endsWith(` - ${source}`)) title = title.slice(0, -(source.length + 3)).trim();
    const link = tag(item, 'link');
    const published = Date.parse(tag(item, 'pubDate'));
    if (!title || !isHttps(link) || Number.isNaN(published)) return [];
    return [{ watch, title: title.slice(0, 200), link: link.slice(0, 500), source: (source || new URL(link).hostname).slice(0, 80), publishedAt: new Date(published).toISOString() }];
  });
}

/** One feed, from an allowed host only, size- and time-capped. Null if it did not answer. */
async function fetchFeed(url: string, fetchImpl: Fetch): Promise<string | null> {
  if (!FEED_HOSTS.includes(new URL(url).hostname)) return null;
  try {
    const res = await fetchImpl(url, { headers: { 'User-Agent': 'FlightDeck-Radar/1.0 (+news watch)', Accept: 'application/rss+xml, application/xml' }, redirect: 'error', signal: AbortSignal.timeout(FEED_TIMEOUT_MS) });
    if (!res.ok) return null;
    return await readCapped(res, MAX_FEED_BYTES);
  } catch {
    return null;
  }
}

/** A key for "the same story": Google's links differ per fetch, so the title decides. */
export const storyKey = (title: string): string => title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 300);

export interface Gathered {
  items: NewsItem[];
  /** Watches whose feeds did not answer at all. */
  quiet: string[];
}

/**
 * Recent items for every watch: Google News first, Bing if Google does not answer. Items older than
 * MAX_AGE_DAYS and repeats of one story are dropped. Newest first.
 */
export async function gatherNews(now: number, fetchImpl: Fetch = fetch, queries: Readonly<Record<string, string>> = WATCH_QUERIES): Promise<Gathered> {
  const entries = Object.entries(queries);
  const results = await Promise.all(
    entries.map(async ([watch, q]) => {
      const xml = (await fetchFeed(googleNewsUrl(q), fetchImpl)) ?? (await fetchFeed(bingNewsUrl(q), fetchImpl));
      return { watch, items: xml === null ? null : parseRss(xml, watch).slice(0, MAX_ITEMS_PER_QUERY) };
    }),
  );
  const seen = new Set<string>();
  const items = results
    .flatMap((r) => r.items ?? [])
    .filter((i) => now - Date.parse(i.publishedAt) <= MAX_AGE_DAYS * DAY_MS)
    .sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt))
    .filter((i) => {
      const k = storyKey(i.title);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  return { items, quiet: results.filter((r) => r.items === null).map((r) => r.watch) };
}
