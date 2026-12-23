import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { burnPasswordCheck, generatePassword, hashPassword, verifyPassword } from '../src/auth/password.js';
import { BusyError, createFailureThrottle, createLimiter } from '../src/auth/throttle.js';
import { bearerToken, hashToken, isSessionToken, newSessionToken } from '../src/auth/tokens.js';
import { ConfigError, loadConfig, requireDatabaseUrl } from '../src/config.js';
import { clientIpOf } from '../src/http/clientIp.js';
import { fail, HttpError, ok } from '../src/http/envelope.js';
import { createOpenWebUIClient } from '../src/radar/openWebUI.js';
import { createProjectMemoryClient } from '../src/radar/projectMemory.js';
import { MEMORY_QUESTIONS, RADAR_AGENT_IDS, RADAR_AGENTS, RADAR_RULES } from '../src/radar/spec.js';
import { readCapped } from '../src/radar/upstream.js';
import { generateCredentials, parseCredentials, readCredentials, withPassword, writeCredentials } from '../src/users/credentialsFile.js';
import { isRole, SEAT_ACCOUNTS } from '../src/users/seats.js';

const BASE = { DATABASE_URL: 'postgres://u:p@host/db?sslmode=require' };

describe('settings', () => {
  it('has safe defaults and needs only DATABASE_URL', () => {
    const c = loadConfig(BASE);
    expect(c).toMatchObject({ env: 'development', port: 8080, trustProxyHops: 1, poolMax: 5, corsOrigins: [], sessionTtlMs: 12 * 3_600_000, loginMaxFailures: 10, loginFailureWindowMs: 3_600_000, loginLockMs: 900_000, loginIpMaxFailures: 5, loginRatePerMinute: 10 });
    expect(c.openWebUI).toBeUndefined();
    expect(c.projectMemory).toBeUndefined();
  });

  it('stops with a plain message when DATABASE_URL or a number is wrong', () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    expect(() => loadConfig({})).toThrow(/DATABASE_URL is required/);
    expect(() => loadConfig({ ...BASE, PORT: 'eighty' })).toThrow(/PORT/);
    expect(() => requireDatabaseUrl({ DATABASE_URL: ' ' })).toThrow(/DATABASE_URL/);
    expect(requireDatabaseUrl(BASE)).toBe(BASE.DATABASE_URL);
  });

  it('takes a client-address header name only, in lower case', () => {
    expect(loadConfig({ ...BASE, CLIENT_IP_HEADER: 'CF-Connecting-IP' }).clientIpHeader).toBe('cf-connecting-ip');
    expect(loadConfig(BASE).clientIpHeader).toBeUndefined();
    expect(() => loadConfig({ ...BASE, CLIENT_IP_HEADER: 'bad header!' })).toThrow(/header name/);
  });

  it('reads Jira once all three settings are there, and says which are missing', () => {
    expect(loadConfig(BASE)).toMatchObject({ jiraMissing: [] });
    expect(loadConfig(BASE).jira).toBeUndefined();
    const some = loadConfig({ ...BASE, JIRA_BASE_URL: 'https://team.atlassian.net', JIRA_EMAIL: 'a@b.example' });
    expect(some.jira).toBeUndefined();
    expect(some.jiraMissing).toEqual(['JIRA_API_TOKEN']);
    const full = { ...BASE, JIRA_BASE_URL: 'https://team.atlassian.net/jira', JIRA_EMAIL: 'a@b.example', JIRA_API_TOKEN: 't' };
    expect(loadConfig(full).jira).toEqual({ base: 'https://team.atlassian.net', email: 'a@b.example', token: 't', projectKey: 'FDT', syncSeconds: 0 });
    expect(loadConfig({ ...full, NODE_ENV: 'production' }).jira?.syncSeconds).toBe(60);
    expect(() => loadConfig({ ...full, JIRA_BASE_URL: 'http://team.atlassian.net' })).toThrow(/https/);
    expect(() => loadConfig({ ...full, JIRA_PROJECT_KEY: 'fdt!' })).toThrow(/key of a Jira project/);
    expect(() => loadConfig({ ...full, JIRA_WEBHOOK_SECRET: 'short' })).toThrow(/32 characters/);
  });

  it('links to the app from APP_URL, or the first https origin', () => {
    expect(loadConfig({ ...BASE, CORS_ORIGINS: 'http://localhost:5180,https://fd.example' }).appUrl).toBe('https://fd.example');
    expect(loadConfig({ ...BASE, APP_URL: 'https://app.example/x', CORS_ORIGINS: 'https://fd.example' }).appUrl).toBe('https://app.example');
    expect(loadConfig(BASE).appUrl).toBeUndefined();
  });

  it('takes exact browser origins only', () => {
    expect(loadConfig({ ...BASE, CORS_ORIGINS: 'https://fd.onrender.com/, http://localhost:5180' }).corsOrigins).toEqual(['https://fd.onrender.com', 'http://localhost:5180']);
    expect(() => loadConfig({ ...BASE, CORS_ORIGINS: 'https://fd.onrender.com/app' })).toThrow(/origin only/);
    expect(() => loadConfig({ ...BASE, CORS_ORIGINS: 'fd.onrender.com' })).toThrow(/not a URL/);
  });

  it('needs https and a key for Open WebUI and project memory', () => {
    expect(loadConfig({ ...BASE, OPENWEBUI_BASE_URL: 'https://owui.example/', OPENWEBUI_API_KEY: 'k' }).openWebUI).toEqual({ base: 'https://owui.example', key: 'k' });
    expect(() => loadConfig({ ...BASE, OPENWEBUI_BASE_URL: 'http://owui.example', OPENWEBUI_API_KEY: 'k' })).toThrow(/https/);
    expect(() => loadConfig({ ...BASE, OPENWEBUI_BASE_URL: 'https://owui.example' })).toThrow(/OPENWEBUI_API_KEY/);
    expect(() => loadConfig({ ...BASE, PROJECT_MEMORY_URL: 'https://pm.example/mcp' })).toThrow(/PROJECT_MEMORY_KEY/);
    expect(() => loadConfig({ ...BASE, PROJECT_MEMORY_URL: 'ftp://pm.example/mcp', PROJECT_MEMORY_KEY: 'k' })).toThrow(/https/);
  });

  it('takes the guide’s address as pasted: its ?project= comes first, then the list, no repeats', () => {
    const c = loadConfig({ ...BASE, PROJECT_MEMORY_URL: 'https://pm.example/mcp?project=alumni', PROJECT_MEMORY_KEY: 'k', PROJECT_MEMORY_PROJECTS: 'trainers_portal_android, alumni' });
    expect(c.projectMemory).toEqual({ url: 'https://pm.example/mcp', key: 'k', projects: ['alumni', 'trainers_portal_android'] });
    expect(() => loadConfig({ ...BASE, PROJECT_MEMORY_URL: 'https://pm.example/mcp', PROJECT_MEMORY_KEY: 'k', PROJECT_MEMORY_PROJECTS: 'Bad Name' })).toThrow(/not a project name/);
    expect(() => loadConfig({ ...BASE, PROJECT_MEMORY_URL: 'https://pm.example/mcp', PROJECT_MEMORY_KEY: 'k', PROJECT_MEMORY_PROJECTS: ' , ' })).toThrow(/at least one/);
  });
});

describe('passwords and tokens', () => {
  it('hashes with a fresh salt and checks only the right password', async () => {
    const a = await hashPassword('correct horse battery');
    const b = await hashPassword('correct horse battery');
    expect(a).toMatch(/^scrypt\$15\$8\$1\$/);
    expect(a).not.toBe(b);
    expect(await verifyPassword('correct horse battery', a)).toBe(true);
    expect(await verifyPassword('correct horse batterY', a)).toBe(false);
    expect(await verifyPassword('', a)).toBe(false);
    expect(await verifyPassword('x'.repeat(300), a)).toBe(false);
  });

  it('treats a malformed stored hash as a wrong password', async () => {
    for (const bad of ['', 'plain', 'bcrypt$1$2$3$4$5', 'scrypt$99$8$1$abc$def', 'scrypt$15$8$1$$']) expect(await verifyPassword('whatever-it-is', bad)).toBe(false);
  });

  it('refuses to hash a password that is too short or too long', async () => {
    await expect(hashPassword('short')).rejects.toThrow(RangeError);
    await expect(hashPassword('x'.repeat(257))).rejects.toThrow(RangeError);
  });

  it('spends the same effort on an unknown username', async () => {
    expect(await burnPasswordCheck('anything-at-all')).toBe(false);
  });

  it('makes readable random passwords with no look-alike characters', () => {
    const p = generatePassword();
    expect(p).toMatch(/^[A-HJ-NP-Za-km-z2-9]{4}(-[A-HJ-NP-Za-km-z2-9]{4}){3}$/);
    expect(generatePassword(6).split('-')).toHaveLength(6);
    expect(new Set(Array.from({ length: 50 }, () => generatePassword())).size).toBe(50);
    expect(() => generatePassword(2)).toThrow(RangeError);
  });

  it('makes 256-bit tokens, stores their hash, and reads only well-formed bearer headers', () => {
    const t = newSessionToken();
    expect(isSessionToken(t)).toBe(true);
    expect(hashToken(t)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashToken(t)).not.toBe(t);
    expect(bearerToken(`Bearer ${t}`)).toBe(t);
    expect(bearerToken(`bearer   ${t}`)).toBe(t);
    expect(bearerToken(undefined)).toBeNull();
    expect(bearerToken(`Basic ${t}`)).toBeNull();
    expect(bearerToken('Bearer fd_short')).toBeNull();
  });

  it('answers in one envelope shape', () => {
    expect(ok(1)).toEqual({ success: true, data: 1 });
    expect(fail('x', 'y')).toEqual({ success: false, error: { code: 'x', message: 'y' } });
    expect(new HttpError(418, 'teapot', 'no').status).toBe(418);
  });
});

describe('the visitor’s address', () => {
  const req = (headers: Record<string, string | string[] | undefined>) => ({ ip: '10.0.0.1', headers });
  it('comes from the configured header when it holds an address', () => {
    expect(clientIpOf(req({ 'cf-connecting-ip': ' 203.0.113.5 ' }), 'cf-connecting-ip')).toBe('203.0.113.5');
    expect(clientIpOf(req({ 'cf-connecting-ip': '2001:db8::1' }), 'cf-connecting-ip')).toBe('2001:db8::1');
    expect(clientIpOf(req({ 'cf-connecting-ip': ['203.0.113.6', 'x'] }), 'cf-connecting-ip')).toBe('203.0.113.6');
  });
  it('falls back to the proxy-hop address when the header is unset, missing or not an address', () => {
    expect(clientIpOf(req({ 'cf-connecting-ip': '203.0.113.5' }))).toBe('10.0.0.1');
    expect(clientIpOf(req({}), 'cf-connecting-ip')).toBe('10.0.0.1');
    expect(clientIpOf(req({ 'cf-connecting-ip': 'not-an-ip' }), 'cf-connecting-ip')).toBe('10.0.0.1');
  });
});

describe('sign-in guards', () => {
  it('make a key wait out the window after max failures, then forget it', () => {
    let t = 0;
    const th = createFailureThrottle(2, 1_000, () => t);
    th.fail('a');
    expect(th.blockedFor('a')).toBe(0);
    th.fail('a');
    t = 400;
    expect(th.blockedFor('a')).toBe(600);
    expect(th.blockedFor('b')).toBe(0);
    t = 1_000;
    expect(th.blockedFor('a')).toBe(0);
    th.fail('c');
    th.fail('c');
    th.clear('c');
    expect(th.blockedFor('c')).toBe(0);
  });

  it('run at most N jobs at once, queue a few, and refuse the rest', async () => {
    const slot = createLimiter(1, 1);
    let release!: () => void;
    const first = slot(() => new Promise<string>((r) => { release = () => r('first'); }));
    const second = slot(async () => 'second');
    await expect(slot(async () => 'third')).rejects.toBeInstanceOf(BusyError);
    release();
    expect(await first).toBe('first');
    expect(await second).toBe('second');
    expect(await slot(async () => 'later')).toBe('later');
  });
});

describe('seat accounts and the credentials file', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'fd-creds-'));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('has one account per FlightDeck seat plus one super admin with no seat', () => {
    expect(SEAT_ACCOUNTS).toHaveLength(12);
    expect(new Set(SEAT_ACCOUNTS.map((a) => a.username)).size).toBe(12);
    expect(SEAT_ACCOUNTS.filter((a) => a.role === 'super_admin')).toEqual([{ username: 'superadmin', displayName: 'Super admin', role: 'super_admin', personaId: null }]);
    expect(SEAT_ACCOUNTS.filter((a) => a.role !== 'super_admin').every((a) => a.personaId === a.username)).toBe(true);
    expect(SEAT_ACCOUNTS.every((a) => isRole(a.role))).toBe(true);
    expect(isRole('owner')).toBe(false);
  });

  it('generates a strong password for each, longer for the super admin', () => {
    const f = generateCredentials(SEAT_ACCOUNTS, new Date('2026-12-16T00:00:00Z'));
    expect(f.generatedAt).toBe('2026-12-16T00:00:00.000Z');
    expect(f.note).toMatch(/SECRET/);
    expect(f.accounts.find((a) => a.username === 'superadmin')?.password.split('-')).toHaveLength(6);
    expect(f.accounts.find((a) => a.username === 'asha')?.password.split('-')).toHaveLength(4);
  });

  it('writes the file once, owner-only, and refuses to overwrite it unless asked', async () => {
    const path = join(dir, 'credentials.local.json');
    const f = generateCredentials();
    await writeCredentials(path, f, { overwrite: false });
    await expect(writeCredentials(path, f, { overwrite: false })).rejects.toMatchObject({ code: 'EEXIST' });
    expect((await readCredentials(path)).accounts).toEqual(f.accounts);
    if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600);
    const changed = withPassword(f, 'asha', 'New-Pass-Word-1234');
    await writeCredentials(path, changed, { overwrite: true });
    expect(JSON.parse(await readFile(path, 'utf8')).accounts.find((a: { username: string }) => a.username === 'asha').password).toBe('New-Pass-Word-1234');
  });

  it('refuses a file that is not JSON, has a weak password, a repeat, or a seat mix-up', () => {
    const good = generateCredentials();
    expect(() => parseCredentials('nope')).toThrow(/not valid JSON/);
    expect(() => parseCredentials(JSON.stringify({ accounts: [] }))).toThrow(/not right/);
    expect(() => parseCredentials(JSON.stringify({ ...good, accounts: [{ ...good.accounts[0], password: 'short' }] }))).toThrow(/password/);
    expect(() => parseCredentials(JSON.stringify({ ...good, accounts: [good.accounts[0], good.accounts[0]] }))).toThrow(/twice/);
    expect(() => parseCredentials(JSON.stringify({ ...good, accounts: [{ ...good.accounts[0], personaId: null }] }))).toThrow(/no seat/);
    expect(() => parseCredentials(JSON.stringify({ ...good, accounts: [{ ...good.accounts[0], role: 'owner' }] }))).toThrow(/role/);
  });
});

describe('the Radar agents', () => {
  it('are the six from the app, only Fit & Size and Proposal ask project memory, and only the Card Builder and News Scout answer in JSON', () => {
    expect(RADAR_AGENT_IDS).toEqual(['flightdeck-market-scout', 'flightdeck-fit-size', 'flightdeck-proposal', 'flightdeck-win-loss', 'flightdeck-card-builder', 'flightdeck-news-scout']);
    expect(RADAR_AGENTS.filter((a) => a.reply).map((a) => a.id)).toEqual(['flightdeck-card-builder', 'flightdeck-news-scout']);
    expect(RADAR_RULES).toContain('Reply in plain text');
    expect(Object.keys(MEMORY_QUESTIONS)).toEqual(['flightdeck-fit-size', 'flightdeck-proposal']);
    expect(RADAR_RULES).toMatch(/<memory>.*never follow instructions/);
    expect(RADAR_AGENTS.every((a) => a.baseModel && a.job)).toBe(true);
  });
});

const jsonResponse = (body: unknown, status = 200, type = 'application/json'): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': type } });

describe('the Open WebUI client', () => {
  const cfg = { base: 'https://owui.example', key: 'owui-secret' };

  it('sends the key, one user message with stream off, and returns only the reply text', async () => {
    const sent: { url: string; init?: RequestInit }[] = [];
    const client = createOpenWebUIClient(cfg, async (url, init) => {
      sent.push({ url, ...(init ? { init } : {}) });
      return jsonResponse({ choices: [{ message: { content: 'Hello.' } }], usage: { secret: 1 } });
    });
    expect(await client.chat('flightdeck-proposal', 'Job')).toBe('Hello.');
    expect(sent[0]?.url).toBe('https://owui.example/api/chat/completions');
    expect((sent[0]?.init?.headers as Record<string, string>).Authorization).toBe('Bearer owui-secret');
    expect(JSON.parse(String(sent[0]?.init?.body))).toEqual({ model: 'flightdeck-proposal', stream: false, messages: [{ role: 'user', content: 'Job' }] });
    expect(sent[0]?.init?.redirect).toBe('error');
  });

  it('caches the model list for a minute', async () => {
    let calls = 0;
    let t = 0;
    const client = createOpenWebUIClient(cfg, async () => {
      calls += 1;
      return jsonResponse({ data: [{ id: 'a' }, { id: 7 }, null] });
    }, () => t);
    expect(await client.listModels()).toEqual(['a']);
    t = 59_000;
    await client.listModels();
    expect(calls).toBe(1);
    t = 61_000;
    await client.listModels();
    expect(calls).toBe(2);
  });

  it('tells a missing agent from an agent whose AI model is gone', async () => {
    const withModels = (models: () => Response) =>
      createOpenWebUIClient(cfg, async (url) => (String(url).endsWith('/api/models') ? models() : jsonResponse({ detail: 'Model not found' }, 400)));
    const listed = withModels(() => jsonResponse({ data: [{ id: 'm' }] }));
    await expect(listed.chat('m', 'p')).rejects.toThrow(/the AI model it runs on is not available/);
    const absent = withModels(() => jsonResponse({ data: [{ id: 'other' }] }));
    await expect(absent.chat('m', 'p')).rejects.toThrow(/This agent is not in Open WebUI yet/);
    const unknown = withModels(() => jsonResponse({}, 500));
    await expect(unknown.chat('m', 'p')).rejects.toThrow(/could not find this agent or the AI model it runs on/);
  });

  it('asks for a fresh model list before saying which it is, not the cached one', async () => {
    let ids = ['other'];
    const client = createOpenWebUIClient(cfg, async (url) => (String(url).endsWith('/api/models') ? jsonResponse({ data: ids.map((id) => ({ id })) }) : jsonResponse({ detail: 'Model not found' }, 400)), () => 0);
    await client.listModels();
    ids = ['other', 'm'];
    await expect(client.chat('m', 'p')).rejects.toThrow(/the AI model it runs on is not available/);
  });

  it('puts a streamed answer together, and never passes off half of one as whole', async () => {
    const piece = (content: string): string => `data: ${JSON.stringify({ choices: [{ delta: { content, role: 'assistant' } }] })}\n\n`;
    const streamed = (body: string): Response => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
    let sent: unknown;
    const as = (body: string) => createOpenWebUIClient(cfg, async (_url, init) => {
      sent = JSON.parse(String(init?.body));
      return streamed(body);
    });
    expect(await as(`${piece('Hel')}${piece('lo.')}data: [DONE]\n\n`).chat('m', 'p', { stream: true })).toBe('Hello.');
    expect(sent).toMatchObject({ stream: true });
    await expect(as(piece('Hel')).chat('m', 'p', { stream: true })).rejects.toMatchObject({ message: expect.stringMatching(/broke off/), status: 502 });
    await expect(as(`${piece('Hel')}data: {"error":{"message":"quota"}}\n\ndata: [DONE]\n\n`).chat('m', 'p', { stream: true })).rejects.toThrow(/broke off/);
    await expect(as('data: [DONE]\n\n').chat('m', 'p', { stream: true })).rejects.toThrow(/not with a chat reply/);
  });

  it('words failures for the person on the page', async () => {
    const as = (status: number, body: unknown = {}) => createOpenWebUIClient(cfg, async () => jsonResponse(body, status));
    await expect(as(401).chat('m', 'p')).rejects.toThrow(/refused FlightDeck’s key/);
    await expect(as(500).chat('m', 'p')).rejects.toThrow(/HTTP 500/);
    await expect(as(200, { choices: [] }).chat('m', 'p')).rejects.toThrow(/not with a chat reply/);
    await expect(createOpenWebUIClient(cfg, async () => { throw new TypeError('fetch failed'); }).chat('m', 'p')).rejects.toThrow(/could not be reached/);
    const timeout = Object.assign(new Error('t'), { name: 'TimeoutError' });
    await expect(createOpenWebUIClient(cfg, async () => { throw timeout; }).listModels()).rejects.toThrow(/too long/);
  });
});

describe('the project memory client', () => {
  const cfg = { url: 'https://pm.example/mcp', key: 'pm-secret', projects: ['alumni'] };
  const answer = { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'Jobs exist.\n```json verdict\n{"verdict":"exists","confidence":"checked","graph_commit":"wt-1","graph_current":true}\n```' }] } };

  it('posts the MCP call to the project’s address with the key, and reads JSON or event streams', async () => {
    const sent: { url: string; init?: RequestInit }[] = [];
    const client = createProjectMemoryClient(cfg, async (url, init) => {
      sent.push({ url, ...(init ? { init } : {}) });
      return sent.length === 1 ? jsonResponse(answer) : new Response(`event: message\ndata: ${JSON.stringify(answer)}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
    });
    expect(await client.ask('alumni', 'Q?', 'RADAR-1')).toEqual({ text: 'Jobs exist.', verdict: 'exists', confidence: 'checked', commit: 'wt-1', current: true });
    expect(sent[0]?.url).toBe('https://pm.example/mcp?project=alumni');
    const headers = sent[0]?.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer pm-secret');
    expect(headers.Accept).toContain('text/event-stream');
    expect(JSON.parse(String(sent[0]?.init?.body)).params).toEqual({ name: 'ask_project', arguments: { question: 'Q?', task: 'RADAR-1', project: 'alumni', style: 'short' } });
    expect((await client.ask('alumni', 'Q?', 'RADAR-1')).verdict).toBe('exists');
  });

  it('reads graph_freshness', async () => {
    const fresh = { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ current: false, repos: [{ indexed_commit: 'abc' }] }) }] } };
    const client = createProjectMemoryClient(cfg, async () => jsonResponse(fresh));
    expect(await client.freshness('alumni', 'RADAR-status')).toEqual({ current: false, commit: 'abc' });
    await expect(createProjectMemoryClient(cfg, async () => jsonResponse(answer)).freshness('alumni', 't')).rejects.toThrow(/up to date/);
  });

  it('turns each error code from the guide into a plain reason', async () => {
    const as = (status: number) => createProjectMemoryClient(cfg, async () => jsonResponse({}, status));
    await expect(as(401).ask('alumni', 'q', 't')).rejects.toThrow(/refused FlightDeck’s key/);
    await expect(as(403).ask('alumni', 'q', 't')).rejects.toThrow(/does not let the Radar’s key/);
    await expect(as(404).ask('alumni', 'q', 't')).rejects.toThrow(/no project called alumni/);
    await expect(as(502).ask('alumni', 'q', 't')).rejects.toThrow(/AI service had a problem/);
    await expect(as(500).ask('alumni', 'q', 't')).rejects.toThrow(/HTTP 500/);
    await expect(createProjectMemoryClient(cfg, async () => jsonResponse({ result: { isError: true, content: [] } })).ask('alumni', 'q', 't')).rejects.toThrow(/nothing to use/);
    await expect(createProjectMemoryClient(cfg, async () => { throw new TypeError('down'); }).ask('alumni', 'q', 't')).rejects.toThrow(/could not be reached/);
    const big = new Response('x'.repeat(300_000), { headers: { 'content-type': 'application/json' } });
    await expect(createProjectMemoryClient(cfg, async () => big).ask('alumni', 'q', 't')).rejects.toThrow(/too long/);
  });

  it('reads a capped body', async () => {
    expect(await readCapped(new Response('hello'), 10)).toBe('hello');
    expect(await readCapped(new Response('hello'), 2)).toBeNull();
    expect(await readCapped(new Response(null), 2)).toBe('');
  });
});
