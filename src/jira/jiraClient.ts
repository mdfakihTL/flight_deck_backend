import type { JiraConfig } from '../config.js';
import { isTimeout, readCapped, UpstreamError, type Fetch } from '../radar/upstream.js';
import { adfText, type AdfDoc } from './adf.js';

/**
 * Jira Cloud's REST API v3, only the calls the delivery link needs, as one account (its API token stays on the
 * server). Everything Jira sends is read defensively into small plain shapes.
 */

export type Category = 'new' | 'indeterminate' | 'done';

export interface JiraPerson {
  accountId: string;
  name: string;
}

export interface JiraAttachment {
  id: string;
  name: string;
  size: number;
  author: JiraPerson | null;
}

/** One change to an issue: who, when, which fields. */
export interface JiraChange {
  at: string;
  author: JiraPerson | null;
  fields: string[];
  /** The status it moved to, if this change moved it. */
  toStatus?: string;
}

export interface JiraIssue {
  key: string;
  summary: string;
  description: string;
  statusName: string;
  category: Category;
  /** 1 epic, 0 ordinary, -1 sub-task. */
  level: number;
  parentKey: string | null;
  labels: string[];
  created: string;
  updated: string;
  creator: JiraPerson | null;
  attachments: JiraAttachment[];
  /** The name of its priority, eg High. Empty when the project has none. */
  priority: string;
  changes: JiraChange[];
}

export interface JiraComment {
  id: string;
  author: JiraPerson | null;
  text: string;
  created: string;
}

export interface JiraIssueType {
  id: string;
  name: string;
  level: number;
}

export interface JiraProject {
  id: string;
  key: string;
  name: string;
  types: JiraIssueType[];
}

export interface NewIssue {
  summary: string;
  typeId: string;
  description: AdfDoc;
  labels: string[];
  parentKey?: string;
}

export interface JiraClient {
  readonly projectKey: string;
  /** The address a person opens. */
  browse(key: string): string;
  myself(): Promise<JiraPerson>;
  project(): Promise<JiraProject | null>;
  createProject(p: { name: string; template: string; leadAccountId: string; description: string }): Promise<void>;
  /** Keys that match, with when each last changed. */
  search(jql: string): Promise<{ key: string; updated: string }[]>;
  issue(key: string): Promise<JiraIssue | null>;
  create(i: NewIssue): Promise<string>;
  update(key: string, fields: { summary?: string; description?: AdfDoc }): Promise<void>;
  /** Moves the issue to a status of this kind, or to the one called Cancelled, and says which. Null when its workflow has no such move from here. */
  move(key: string, to: Category | 'cancelled'): Promise<string | null>;
  comments(key: string): Promise<JiraComment[]>;
  comment(key: string, body: AdfDoc): Promise<string>;
  attach(key: string, name: string, type: string, bytes: Uint8Array): Promise<string>;
  download(attachmentId: string, maxBytes: number): Promise<Uint8Array | null>;
  /** "from" blocks "to". */
  linkBlocks(from: string, to: string): Promise<void>;
  people(): Promise<JiraPerson[]>;
}

/** Jira is down, busy or refuses the token: worth another try later, and the item is not to blame. */
export const isPassing = (e: unknown): boolean => e instanceof UpstreamError && (e.status === undefined || e.status >= 500 || e.status === 401 || e.status === 408 || e.status === 429);

/** A status that ends an item without it being done. Jira files it under "done", but it is nobody's yes. Goes by the English name: Jira itself keeps no such difference. */
export const isDropped = (statusName: string): boolean =>
  /\bnot?\b|\bden(y|ied)\b|won.?t|cancel|reject|refus|declin|disapprov|fail|duplicate|obsolete|abandon|invalid|withdr|dropped/i.test(statusName);

/** The one of those that FlightDeck itself uses, for what ends with a cancelled request. */
export const isCancelled = (statusName: string): boolean => /cancel/i.test(statusName);

const TIMEOUT_MS = 30_000;
const MAX_BYTES = 8_000_000;
const TRIES = 3;
const MAX_WAIT_MS = 15_000;
const PAGE = 100;
const MAX_PAGES = 30;

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Obj) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');

const personOf = (v: unknown): JiraPerson | null => {
  const p = obj(v);
  return str(p.accountId) ? { accountId: str(p.accountId), name: str(p.displayName) || 'Someone in Jira' } : null;
};
const categoryOf = (status: unknown): Category => {
  const key = str(obj(obj(status).statusCategory).key);
  return key === 'done' || key === 'indeterminate' ? key : 'new';
};

/** Who made it. Not the reporter: anyone may name somebody else there. An app made it for somebody: then the reporter is all there is. */
const makerOf = (f: Obj): JiraPerson | null => (str(obj(f.creator).accountType) === 'app' ? personOf(f.reporter) : null) ?? personOf(f.creator) ?? personOf(f.reporter);

export function readIssue(raw: unknown): JiraIssue {
  const o = obj(raw);
  const f = obj(o.fields);
  const type = obj(f.issuetype);
  return {
    key: str(o.key),
    summary: str(f.summary),
    description: adfText(f.description),
    statusName: str(obj(f.status).name),
    category: categoryOf(f.status),
    level: typeof type.hierarchyLevel === 'number' ? type.hierarchyLevel : type.subtask === true ? -1 : 0,
    parentKey: str(obj(f.parent).key) || null,
    labels: arr(f.labels).map(str),
    created: str(f.created),
    updated: str(f.updated),
    creator: makerOf(f),
    attachments: arr(f.attachment).map(obj).map((a) => ({ id: str(a.id), name: str(a.filename), size: Number(a.size) || 0, author: personOf(a.author) })),
    priority: str(obj(f.priority).name),
    changes: arr(obj(o.changelog).histories).map(obj).map((h) => {
      const items = arr(h.items).map(obj);
      const moved = items.find((i) => str(i.field) === 'status');
      return { at: str(h.created), author: personOf(h.author), fields: items.map((i) => str(i.field).toLowerCase()), ...(moved ? { toStatus: str(moved.toString) } : {}) };
    }),
  };
}

/** Jira's own words for a refusal, eg "Field 'parent' cannot be set". */
function refusal(status: number, body: unknown): string {
  const b = obj(body);
  const said = [...arr(b.errorMessages).map(str), ...Object.entries(obj(b.errors)).map(([k, v]) => `${k}: ${str(v)}`)].filter(Boolean).join('; ').slice(0, 300);
  if (status === 401) return 'Jira refused FlightDeck’s token. Check JIRA_EMAIL and JIRA_API_TOKEN on the server (tokens expire).';
  if (status === 403) return `FlightDeck’s Jira account is not allowed to do this${said ? `: ${said}` : '.'}`;
  return `Jira answered with an error (HTTP ${status})${said ? `: ${said}` : '.'}`;
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function createJiraClient(cfg: JiraConfig, fetchImpl: Fetch = fetch, sleep: (ms: number) => Promise<void> = wait): JiraClient {
  const auth = { Authorization: `Basic ${Buffer.from(`${cfg.email}:${cfg.token}`).toString('base64')}`, Accept: 'application/json' };

  /** One call. Waits and tries again when Jira says it is busy (429, 503); reads (GET) also after a dropped connection. */
  async function send(method: string, path: string, init: { json?: unknown; form?: FormData } = {}): Promise<Response> {
    for (let n = 1; ; n += 1) {
      let res: Response;
      try {
        res = await fetchImpl(`${cfg.base}${path}`, {
          method,
          headers: { ...auth, ...(init.json !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(init.form ? { 'X-Atlassian-Token': 'no-check' } : {}) },
          ...(init.json !== undefined ? { body: JSON.stringify(init.json) } : init.form ? { body: init.form } : {}),
          redirect: 'error',
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (e) {
        if (method === 'GET' && n < TRIES) {
          await sleep(500 * n);
          continue;
        }
        throw new UpstreamError('jira', isTimeout(e) ? 'Jira took too long to answer.' : 'Jira could not be reached.');
      }
      if ((res.status !== 429 && res.status !== 503) || n >= TRIES) return res;
      const asked = Number(res.headers.get('retry-after')) * 1000;
      await res.body?.cancel();
      await sleep(Math.min(Number.isFinite(asked) && asked > 0 ? asked : 1_000 * n, MAX_WAIT_MS));
    }
  }

  async function call(method: string, path: string, init: { json?: unknown; form?: FormData } = {}): Promise<unknown> {
    const res = await send(method, path, init);
    const text = await readCapped(res, MAX_BYTES);
    if (text === null) throw new UpstreamError('jira', 'Jira’s answer was too long.');
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (!res.ok) throw new UpstreamError('jira', refusal(res.status, body), res.status);
    return body;
  }

  const orNull = async (work: Promise<unknown>): Promise<unknown> =>
    work.catch((e: unknown) => {
      if (e instanceof UpstreamError && e.status === 404) return null;
      throw e;
    });
  const at = (key: string): string => `/rest/api/3/issue/${encodeURIComponent(key)}`;

  return {
    projectKey: cfg.projectKey,
    browse: (key) => `${cfg.base}/browse/${key}`,
    async myself() {
      const me = personOf(await call('GET', '/rest/api/3/myself'));
      if (!me) throw new UpstreamError('jira', 'Jira did not say whose token this is.');
      return me;
    },
    async project() {
      const p = await orNull(call('GET', `/rest/api/3/project/${cfg.projectKey}`));
      if (p === null) return null;
      const o = obj(p);
      const types = arr(o.issueTypes).map(obj).map((t) => ({ id: str(t.id), name: str(t.name), level: typeof t.hierarchyLevel === 'number' ? t.hierarchyLevel : t.subtask === true ? -1 : 0 }));
      return { id: str(o.id), key: str(o.key), name: str(o.name), types };
    },
    async createProject(p) {
      await call('POST', '/rest/api/3/project', {
        json: { key: cfg.projectKey, name: p.name, projectTypeKey: 'software', projectTemplateKey: p.template, leadAccountId: p.leadAccountId, description: p.description, assigneeType: 'UNASSIGNED' },
      });
    },
    async search(jql) {
      const found: { key: string; updated: string }[] = [];
      let nextPageToken: string | undefined;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const o = obj(await call('POST', '/rest/api/3/search/jql', { json: { jql, fields: ['updated'], maxResults: PAGE, ...(nextPageToken ? { nextPageToken } : {}) } }));
        found.push(...arr(o.issues).map(obj).map((i) => ({ key: str(i.key), updated: str(obj(i.fields).updated) })));
        nextPageToken = str(o.nextPageToken) || undefined;
        if (!nextPageToken) return found;
      }
      throw new UpstreamError('jira', `More than ${PAGE * MAX_PAGES} Jira items matched one search.`);
    },
    async issue(key) {
      const fields = 'summary,description,status,issuetype,parent,labels,created,updated,creator,reporter,attachment,priority';
      const raw = await orNull(call('GET', `${at(key)}?fields=${fields}&expand=changelog`));
      return raw === null ? null : readIssue(raw);
    },
    async create(i) {
      const o = obj(
        await call('POST', '/rest/api/3/issue', {
          json: {
            fields: {
              project: { key: cfg.projectKey }, summary: i.summary.slice(0, 250), issuetype: { id: i.typeId }, description: i.description, labels: i.labels,
              ...(i.parentKey ? { parent: { key: i.parentKey } } : {}),
            },
          },
        }),
      );
      if (!str(o.key)) throw new UpstreamError('jira', 'Jira made an item but did not say which.');
      return str(o.key);
    },
    async update(key, fields) {
      await call('PUT', at(key), { json: { fields: { ...(fields.summary !== undefined ? { summary: fields.summary.slice(0, 250) } : {}), ...(fields.description ? { description: fields.description } : {}) } } });
    },
    async move(key, to) {
      const all = arr(obj(await call('GET', `${at(key)}/transitions`)).transitions).map(obj);
      const fits = (kind: Category, name: string): boolean => (to === 'cancelled' ? kind === 'done' && isCancelled(name) : kind === to && !isDropped(name));
      const best = all.find((t) => fits(categoryOf(t.to), str(obj(t.to).name)));
      if (!best) return null;
      await call('POST', `${at(key)}/transitions`, { json: { transition: { id: str(best.id) } } });
      return str(obj(best.to).name);
    },
    async comments(key) {
      const o = obj(await call('GET', `${at(key)}/comment?orderBy=-created&maxResults=${PAGE}`));
      return arr(o.comments).map(obj).map((c) => ({ id: str(c.id), author: personOf(c.author), text: adfText(c.body), created: str(c.created) })).reverse();
    },
    async comment(key, body) {
      return str(obj(await call('POST', `${at(key)}/comment`, { json: { body } })).id);
    },
    async attach(key, name, type, bytes) {
      const form = new FormData();
      form.append('file', new Blob([Uint8Array.from(bytes)], { type }), name);
      return str(obj(arr(await call('POST', `${at(key)}/attachments`, { form }))[0]).id);
    },
    async download(attachmentId, maxBytes) {
      const res = await send('GET', `/rest/api/3/attachment/content/${encodeURIComponent(attachmentId)}?redirect=false`);
      if (!res.ok) throw new UpstreamError('jira', refusal(res.status, null), res.status);
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of res.body ?? []) {
        size += chunk.length;
        if (size > maxBytes) return null;
        chunks.push(chunk);
      }
      return new Uint8Array(Buffer.concat(chunks));
    },
    async linkBlocks(from, to) {
      await call('POST', '/rest/api/3/issueLink', { json: { type: { name: 'Blocks' }, inwardIssue: { key: from }, outwardIssue: { key: to } } });
    },
    async people() {
      const all = arr(await call('GET', `/rest/api/3/user/assignable/search?project=${cfg.projectKey}&maxResults=1000`)).map(obj);
      return all.filter((u) => u.active !== false && str(u.accountType) !== 'app').map(personOf).filter((p): p is JiraPerson => p !== null);
    },
  };
}
