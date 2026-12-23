import { LOAD_LIMITS, loadWords, runLoad, runSmoke, type LoadResult, type StepResult } from '../checks/run.js';
import { ConfigError } from '../config.js';
import type { LoadGoal, SmokeStep } from '../delivery/tester.js';
import { DEFAULT_CREDENTIALS_FILE, readCredentials } from '../users/credentialsFile.js';

/**
 * npm run smoke [-- api-address [app-address]]   is FlightDeck itself up, and closed to people who are not signed in?
 * npm run load  [-- api-address --test-site]     how fast does it answer 10 people at once?
 *
 * Both only read. Signed in as CHECK_USERNAME / CHECK_PASSWORD, or on this computer as a manager from
 * credentials.local.json. The load test refuses any other address without --test-site: never point it at the
 * live server, which people are working on.
 */

const say = (line = ''): void => void process.stdout.write(`${line}\n`);
const LOCAL = new Set(['localhost', '127.0.0.1']);
const LOCAL_SEAT = 'vikram';

const step = (name: string, path: string, expect_status: number, expect_text = ''): SmokeStep => ({ name, path, expect_status, expect_text });
const API_STEPS: readonly SmokeStep[] = [
  step('The API and its database answer', '/healthz', 200, '"db":"up"'),
  step('It is FlightDeck’s API', '/', 200, 'flight-deck-backend'),
  step('Requests are closed without a sign-in', '/api/delivery/requests', 401),
  step('One request is closed without a sign-in', '/api/delivery/requests/REQ-1001', 401),
  step('The orchestrator is closed without a sign-in', '/api/delivery/crew', 401),
  step('The Radar is closed without a sign-in', '/api/radar/board', 401),
  step('The Jira link is closed without a sign-in', '/api/delivery/jira', 401),
  step('An address that is not there says so', '/api/nothing-here', 404),
];
const APP_STEPS: readonly SmokeStep[] = [step('The app’s page opens', '/', 200, '<title>FlightDeck')];
const SIGNED_IN: readonly string[] = ['/api/auth/me', '/api/delivery/requests', '/api/delivery/crew'];
const GOAL: LoadGoal = { paths: ['/healthz', '/api/delivery/requests', '/api/delivery/crew', '/api/auth/me'], users: 10, seconds: 20, p95_ms: 800, max_error_rate: 0.01, why: 'The whole team at once, on the pages they open most.' };

const originOf = (s: string): string => {
  const url = URL.parse(s);
  if (!url || !/^https?:$/.test(url.protocol)) throw new ConfigError(`"${s}" is not an address, eg http://localhost:8080.`);
  return url.origin;
};
const isHere = (origin: string): boolean => LOCAL.has(new URL(origin).hostname);

async function seat(origin: string): Promise<{ username: string; password: string } | null> {
  const { CHECK_USERNAME: username, CHECK_PASSWORD: password } = process.env;
  if (username && password) return { username, password };
  if (!isHere(origin)) return null;
  const file = await readCredentials(DEFAULT_CREDENTIALS_FILE).catch(() => null);
  return file?.accounts.find((a) => a.username === LOCAL_SEAT) ?? null;
}

async function signIn(origin: string): Promise<string | null> {
  const who = await seat(origin);
  if (!who) return null;
  const res = await fetch(`${origin}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: who.username, password: who.password }) });
  const body = (await res.json().catch(() => null)) as { data?: { token?: string } } | null;
  if (!res.ok || !body?.data?.token) throw new ConfigError(`Could not sign in to ${origin} as ${who.username} (HTTP ${res.status}).`);
  return body.data.token;
}

const line = (s: StepResult): string => `${s.passed ? 'ok    ' : 'FAILED'} ${s.name} (${s.path}, ${s.ms} ms)${s.problem ? `: ${s.problem}` : ''}`;

async function smoke(api: string, page: string | undefined): Promise<boolean> {
  say(`Smoke test of ${api}${page ? ` and ${page}` : ''}`);
  const steps = [...(await runSmoke(fetch, api, API_STEPS)).steps, ...(page ? (await runSmoke(fetch, page, APP_STEPS)).steps : [])];
  steps.forEach((s) => say(line(s)));
  const token = await signIn(api);
  if (!token) say('skipped the signed-in pages: set CHECK_USERNAME and CHECK_PASSWORD to include them');
  const signedIn = await Promise.all((token ? SIGNED_IN : []).map(async (path) => ({ path, status: (await fetch(`${api}${path}`, { headers: { Authorization: `Bearer ${token ?? ''}` } })).status })));
  signedIn.forEach((s) => say(`${s.status === 200 ? 'ok    ' : 'FAILED'} Signed in: ${s.path}${s.status === 200 ? '' : ` answered ${s.status}`}`));
  return steps.every((s) => s.passed) && signedIn.every((s) => s.status === 200);
}

async function load(api: string, allowed: boolean): Promise<boolean> {
  if (!isHere(api) && !allowed) throw new ConfigError(`${api} is not this computer. If it is a test site, add --test-site. Never load-test the live server.`);
  const token = await signIn(api);
  const goal = token ? GOAL : { ...GOAL, paths: ['/healthz'] };
  say(`Load test of ${api}: ${goal.users} people for ${goal.seconds} seconds, a pause of ${LOAD_LIMITS.pauseMs} ms between pages, on ${goal.paths.join(', ')}`);
  const r: LoadResult = await runLoad(fetch, api, goal, { ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}), good: (status) => status === 200 });
  say(loadWords(api, r));
  say(`half within ${r.p50} ms, 95 of 100 within ${r.p95} ms, slowest ${r.max} ms, ${r.perSecond} requests a second`);
  return r.passed;
}

async function main(): Promise<void> {
  const [kind, ...rest] = process.argv.slice(2);
  const [api = 'http://localhost:8080', page] = rest.filter((a) => !a.startsWith('--'));
  const passed = kind === 'load' ? await load(originOf(api), rest.includes('--test-site')) : await smoke(originOf(api), page ? originOf(page) : undefined);
  say(passed ? 'PASSED' : 'FAILED');
  process.exitCode = passed ? 0 : 1;
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof ConfigError ? err.message : err instanceof Error ? `${err.message}. Is the server running?` : String(err)}\n`);
  process.exit(1);
});
