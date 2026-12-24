import type { Fetch } from '../src/radar/upstream.js';

/**
 * A small Jira Cloud in memory, answering the REST calls FlightDeck makes, so the real client, pull and push
 * run against it. `person` acts the way someone clicking in Jira would.
 */

type Cat = 'new' | 'indeterminate' | 'done';
/** A status that ends an item without it being done, as many real workflows have. Jira files it under "done". */
type Where = Cat | 'rejected' | 'cancelled';
const STATUS: Record<Where, { id: string; name: string; statusCategory: { key: Cat } }> = {
  rejected: { id: '4', name: 'Rejected', statusCategory: { key: 'done' } },
  cancelled: { id: '5', name: 'Cancelled', statusCategory: { key: 'done' } },
  new: { id: '1', name: 'To Do', statusCategory: { key: 'new' } },
  indeterminate: { id: '2', name: 'In Progress', statusCategory: { key: 'indeterminate' } },
  done: { id: '3', name: 'Done', statusCategory: { key: 'done' } },
};
const TYPES = [
  { id: '10', name: 'Epic', hierarchyLevel: 1, subtask: false },
  { id: '11', name: 'Task', hierarchyLevel: 0, subtask: false },
  { id: '12', name: 'Story', hierarchyLevel: 0, subtask: false },
  { id: '13', name: 'Subtask', hierarchyLevel: -1, subtask: true },
];

export interface Who {
  accountId: string;
  displayName: string;
}
/** The account FlightDeck's token belongs to: a real person's, as in life. */
export const OWNER: Who = { accountId: 'acc-owner', displayName: 'Token Owner' };

interface Issue {
  key: string;
  type: (typeof TYPES)[number];
  parent: string | null;
  summary: string;
  description: unknown;
  labels: string[];
  status: Where;
  creator: Who;
  created: number;
  updated: number;
  comments: { id: string; author: Who; body: unknown; created: number }[];
  attachments: { id: string; filename: string; size: number; author: Who; bytes: Uint8Array }[];
  histories: { created: string; author: Who; items: { field: string; toString: string }[] }[];
}

const doc = (text: string): unknown => ({ version: 1, type: 'doc', content: text.split('\n').map((t) => ({ type: 'paragraph', content: t ? [{ type: 'text', text: t }] : [] })) });
const words = (n: unknown): string => {
  const x = n as { text?: string; content?: unknown[] } | null;
  return x?.text ?? (x?.content ?? []).map(words).join(' ');
};
const json = (body: unknown, status = 200): Response => new Response(status === 204 ? null : JSON.stringify(body), { status });
const missing = (): Response => json({ errorMessages: ['Issue does not exist'] }, 404);

export interface FakeJira {
  fetch: Fetch;
  issues: Map<string, Issue>;
  links: { from: string; to: string }[];
  calls: string[];
  /** The next call whose "METHOD path" matches fails with this status. */
  failNext: (match: RegExp, status: number) => void;
  /** Every call that matches is refused like this, until `match` is null. */
  refuse: (match: RegExp | null, status?: number) => void;
  /** The next call that matches is done, but its answer never arrives. */
  loseNext: (match: RegExp) => void;
  /** Runs once, just before the next call that matches: somebody acting at the worst moment. */
  before: (match: RegExp, act: () => void) => void;
  /** Search does not show items made or changed from now on, as Jira's can lag. */
  searchLags: (on: boolean) => void;
  /** Whether the board has a Cancelled column. Not at first. */
  cancelledColumn: (on: boolean) => void;
  /** Jira answers as if the item were not there, eg when it is closed to this account. */
  hide: (key: string, on: boolean) => void;
  person: {
    /** `daysAgo`: the item was there before the test began. */
    create: (who: Who, i: { summary: string; text?: string; type?: string; parent?: string; labels?: string[]; daysAgo?: number }) => string;
    move: (who: Who, key: string, to: Where) => void;
    comment: (who: Who, key: string, text: string) => void;
    edit: (who: Who, key: string, i: { summary?: string; text?: string }) => void;
    attach: (who: Who, key: string, name: string, text: string) => void;
    remove: (key: string) => void;
  };
  /** Items under a parent, with their words. */
  under: (parent: string) => { key: string; type: string; summary: string; status: Where; text: string; files: string[] }[];
  said: (key: string) => string[];
}

export function fakeJira(people: readonly Who[] = [OWNER]): FakeJira {
  const issues = new Map<string, Issue>();
  const links: { from: string; to: string }[] = [];
  const calls: string[] = [];
  let failures: { match: RegExp; status: number }[] = [];
  let refused: { match: RegExp; status: number } | null = null;
  let lost: RegExp[] = [];
  let hooks: { match: RegExp; act: () => void }[] = [];
  let lagFrom = Infinity;
  let hasCancelled = false;
  const hidden = new Set<string>();
  let next = 1;
  let ids = 500;
  let clock = Date.now();
  const tick = (): number => {
    clock = Math.max(clock + 1, Date.now());
    return clock;
  };
  const iso = (n: number): string => new Date(n).toISOString();
  const get = (key: string): Issue => {
    const i = issues.get(key);
    if (!i) throw new Error(`no ${key}`);
    return i;
  };
  const change = (i: Issue, who: Who, items: { field: string; toString: string }[]): void => {
    i.updated = tick();
    if (items.length) i.histories.unshift({ created: iso(i.updated), author: who, items });
  };

  const create = (who: Who, typeName: string, f: { summary: string; description: unknown; parent?: string; labels?: string[]; daysAgo?: number }): string => {
    const key = `FDT-${next++}`;
    const at = tick() - (f.daysAgo ?? 0) * 86_400_000;
    const type = TYPES.find((t) => t.name === typeName || t.id === typeName) ?? TYPES[1]!;
    issues.set(key, { key, type, parent: f.parent ?? null, summary: f.summary, description: f.description, labels: f.labels ?? [], status: 'new', creator: who, created: at, updated: at, comments: [], attachments: [], histories: [] });
    return key;
  };
  const move = (who: Who, key: string, to: Where): void => {
    const i = get(key);
    i.status = to;
    change(i, who, [{ field: 'status', toString: STATUS[to].name }]);
  };
  const say = (who: Who, key: string, body: unknown): string => {
    const i = get(key);
    const id = String(ids++);
    i.comments.push({ id, author: who, body, created: tick() });
    change(i, who, []);
    return id;
  };
  const attach = (who: Who, key: string, filename: string, bytes: Uint8Array): string => {
    const i = get(key);
    const id = String(ids++);
    i.attachments.push({ id, filename, size: bytes.length, author: who, bytes });
    change(i, who, [{ field: 'Attachment', toString: filename }]);
    return id;
  };

  const view = (i: Issue): unknown => ({
    key: i.key,
    fields: {
      summary: i.summary, description: i.description, status: STATUS[i.status], issuetype: i.type, labels: i.labels, created: iso(i.created), updated: iso(i.updated), creator: i.creator, reporter: i.creator,
      ...(i.parent ? { parent: { key: i.parent } } : {}),
      attachment: i.attachments.map(({ bytes: _b, ...a }) => a),
    },
    changelog: { histories: i.histories },
  });

  function find(jql: string): Issue[] {
    const label = /labels = "([^"]+)"/.exec(jql)?.[1];
    const since = (field: string): number => {
      const minutes = new RegExp(`${field} >= "-(\\d+)m"`).exec(jql)?.[1];
      return minutes ? Date.now() - Number(minutes) * 60_000 : 0;
    };
    const [updated, created] = [since('updated'), since('created')];
    return [...issues.values()].filter((i) => !hidden.has(i.key) && i.updated < lagFrom && (!label || i.labels.includes(label)) && i.updated >= updated && i.created >= created).sort((a, b) => a.created - b.created);
  }

  async function answer(method: string, path: string, init: RequestInit): Promise<Response> {
    const url = new URL(path, 'https://jira.example');
    const p = url.pathname.replace('/rest/api/3', '');
    const body = typeof init.body === 'string' ? (JSON.parse(init.body) as Record<string, never>) : {};
    if (p === '/myself') return json(OWNER);
    if (p.startsWith('/project/')) return json({ id: '1', key: 'FDT', name: 'FlightDeck Test', issueTypes: TYPES });
    if (p === '/user/assignable/search') return json([...people, { accountId: 'bot', displayName: 'Bot', accountType: 'app' }]);
    if (p === '/search/jql') return json({ issues: find(String((body as { jql?: string }).jql)).map((i) => ({ key: i.key, fields: { updated: iso(i.updated) } })) });
    if (p === '/issueLink') {
      const l = body as unknown as { inwardIssue: { key: string }; outwardIssue: { key: string } };
      links.push({ from: l.inwardIssue.key, to: l.outwardIssue.key });
      return json(null, 201);
    }
    if (p.startsWith('/attachment/content/')) {
      const a = [...issues.values()].flatMap((i) => i.attachments).find((x) => x.id === p.split('/').at(-1));
      return a ? new Response(Uint8Array.from(a.bytes)) : missing();
    }
    if (p === '/issue' && method === 'POST') {
      const f = (body as unknown as { fields: { summary: string; description: unknown; issuetype: { id: string }; labels: string[]; parent?: { key: string } } }).fields;
      return json({ key: create(OWNER, f.issuetype.id, { summary: f.summary, description: f.description, labels: f.labels, ...(f.parent ? { parent: f.parent.key } : {}) }) }, 201);
    }
    const [, , key = '', part] = p.split('/');
    const i = hidden.has(key) ? undefined : issues.get(key);
    if (!i) return missing();
    if (!part && method === 'GET') return json(view(i));
    if (!part && method === 'PUT') {
      const f = (body as unknown as { fields: { summary?: string; description?: unknown } }).fields;
      if (f.summary !== undefined) i.summary = f.summary;
      if (f.description !== undefined) i.description = f.description;
      change(i, OWNER, Object.keys(f).map((field) => ({ field, toString: '' })));
      return json(null, 204);
    }
    if (part === 'transitions' && method === 'GET') return json({ transitions: (Object.keys(STATUS) as Where[]).filter((c) => c !== 'cancelled' || hasCancelled).map((c) => ({ id: c, to: STATUS[c] })) });
    if (part === 'transitions') {
      move(OWNER, key, (body as unknown as { transition: { id: Where } }).transition.id);
      return json(null, 204);
    }
    if (part === 'comment' && method === 'GET') return json({ comments: [...i.comments].reverse().map((c) => ({ ...c, created: iso(c.created) })) });
    if (part === 'comment') return json({ id: say(OWNER, key, (body as { body?: unknown }).body) }, 201);
    if (part === 'attachments') {
      const file = (init.body as FormData).get('file') as File;
      return json([{ id: attach(OWNER, key, file.name, new Uint8Array(await file.arrayBuffer())) }]);
    }
    return missing();
  }

  return {
    issues,
    links,
    calls,
    failNext: (match, status) => {
      failures.push({ match, status });
    },
    refuse: (match, status = 400) => {
      refused = match ? { match, status } : null;
    },
    loseNext: (match) => {
      lost.push(match);
    },
    before: (match, act) => {
      hooks.push({ match, act });
    },
    searchLags: (on) => {
      lagFrom = on ? tick() : Infinity;
    },
    cancelledColumn: (on) => {
      hasCancelled = on;
    },
    hide: (key, on) => void (on ? hidden.add(key) : hidden.delete(key)),
    fetch: async (input, init = {}) => {
      const path = input.replace(/^https:\/\/[^/]+/, '');
      const line = `${init.method ?? 'GET'} ${path}`;
      calls.push(line);
      const hook = hooks.find((x) => x.match.test(line));
      if (hook) {
        hooks = hooks.filter((x) => x !== hook);
        hook.act();
      }
      if (refused?.match.test(line)) return json({ errorMessages: ['Not possible here'] }, refused.status);
      const f = failures.find((x) => x.match.test(line));
      if (f) {
        failures = failures.filter((x) => x !== f);
        return json({ errorMessages: ['Made to fail'] }, f.status);
      }
      const res = await answer(init.method ?? 'GET', path, init);
      const gone = lost.find((x) => x.test(line));
      if (!gone) return res;
      lost = lost.filter((x) => x !== gone);
      return json(null, 502);
    },
    person: {
      create: (who, i) => create(who, i.type ?? 'Task', { summary: i.summary, description: doc(i.text ?? ''), ...(i.parent ? { parent: i.parent } : {}), ...(i.labels ? { labels: i.labels } : {}), ...(i.daysAgo ? { daysAgo: i.daysAgo } : {}) }),
      move,
      comment: (who, key, text) => void say(who, key, doc(text)),
      edit: (who, key, e) => {
        const i = get(key);
        if (e.summary !== undefined) i.summary = e.summary;
        if (e.text !== undefined) i.description = doc(e.text);
        change(i, who, [...(e.summary !== undefined ? [{ field: 'summary', toString: e.summary }] : []), ...(e.text !== undefined ? [{ field: 'description', toString: e.text }] : [])]);
      },
      attach: (who, key, name, text) => void attach(who, key, name, new TextEncoder().encode(text)),
      remove: (key) => void issues.delete(key),
    },
    under: (parent) => [...issues.values()].filter((i) => i.parent === parent).map((i) => ({ key: i.key, type: i.type.name, summary: i.summary, status: i.status, text: words(i.description), files: i.attachments.map((a) => a.filename) })),
    said: (key) => get(key).comments.map((c) => words(c.body)),
  };
}
