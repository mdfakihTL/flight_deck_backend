/**
 * Written by FlightDeck. It installs, migrates, tests, builds and starts this project on a throwaway machine of GitHub
 * Actions, with a throwaway Postgres. FlightDeck reads the result. Please do not change it here: FlightDeck puts its own
 * version back. It needs nothing but Node, and there is no real secret anywhere near it.
 *
 *   node .github/flightdeck/run.mjs apart | install | database | types | tests | build | start | helpers | acceptance
 *
 * What the project prints is shown behind "| ", so a line that starts with FD- is always from this file.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';

const ROOT = process.cwd();
const WINDOWS = process.platform === 'win32';
/** The database of the workflow, which is gone when the run ends. */
const THROWAWAY = 'postgres';
const DB = process.env.FD_DATABASE_URL ?? `postgres://${THROWAWAY}:${THROWAWAY}@127.0.0.1:5432/${THROWAWAY}`;
const PORT = process.env.FD_PORT ?? '3000';
const SITE = `http://127.0.0.1:${PORT}`;
/** The project runs as somebody else, who can change neither this program nor Node, and cannot read the hidden tests. */
const OTHER = process.env.FD_USER ?? '';
const MINUTE = 60_000;
const MOST_TEXT = 6_000;
const START_WAIT_MS = 90_000;
const TEST_WAIT_MS = 45_000;

const say = (line) => process.stdout.write(`${line}\n`);
// eslint-disable-next-line no-control-regex
const plain = (text) => text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '').replaceAll(`${ROOT}${sep}`, '');
const readText = (path) => (existsSync(join(ROOT, path)) ? readFileSync(join(ROOT, path), 'utf8') : null);
const list = JSON.parse(readText('package.json') ?? 'null');
const scripts = list?.scripts ?? {};
const uses = (name) => Boolean(list?.dependencies?.[name] ?? list?.devDependencies?.[name]);

/** One line for FlightDeck: what is wrong, short enough to be read by a person and by the Coding agent. */
const problem = (step, text) => say(`FD-PROBLEM ${JSON.stringify({ step, text: plain(text).trim().slice(0, MOST_TEXT) })}`);
const note = (step, text) => say(`FD-NOTE ${JSON.stringify({ step, text })}`);
/** The project has nothing of the kind, so nobody may say later that it went well. */
const nothing = (step, text) => {
  say(`FD-NOTHING ${JSON.stringify({ step, text })}`);
  return true;
};

// ------------------------------------------------------------------ settings

const SKIP = new Set(['node_modules', '.git', '.next', 'dist', 'build', 'out', 'coverage', '.pipeline', '.github']);
/** A folder that the project closed to others has nothing for us. */
const listed = (dir) => {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
};
function* filesIn(dir = ROOT) {
  for (const e of listed(dir)) {
    if (e.isDirectory() && !SKIP.has(e.name)) yield* filesIn(join(dir, e.name));
    else if (e.isFile()) yield relative(ROOT, join(dir, e.name)).split(sep).join('/');
  }
}
const isTest = (path) => /(^|\/)(tests?|__tests__|e2e)\/|\.(test|spec)\.[a-z]+$/i.test(path);

/** Set by the machine or by the framework, never by whoever runs the project. */
const NOT_OURS = /^(NODE_ENV|NODE_OPTIONS|CI|PORT|HOST|HOSTNAME|PATH|HOME|USER|TZ|NEXT_RUNTIME|NEXT_PHASE|VERCEL(_.*)?|npm_.*|GITHUB_.*|RUNNER_.*|JEST_WORKER_ID|VITEST(_.*)?)$/;
const IN_CODE = /process\.env(?:\.([A-Za-z_][A-Za-z0-9_]*)|\[['"]([A-Za-z_][A-Za-z0-9_]*)['"]\])(\s*(?:\?\?|\|\|)\s*(?:['"`\d]|true|false))?/g;
const IN_PRISMA = /\benv\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\)/g;
/** Its own for every run, and the same in every step of it. */
const madeUp = (name) => createHash('sha256').update(`${name} ${process.env.GITHUB_RUN_ID ?? 'here'} ${process.env.GITHUB_SHA ?? ''}`).digest('hex');

export function valueFor(name) {
  if (/(DATABASE|POSTGRES|PG|DB|DIRECT|SHADOW)[A-Z_]*_?(URL|URI|DSN)|^(DATABASE|POSTGRES|PG)_?(URL|URI)/.test(name)) return DB;
  const { hostname, port, username, password, pathname } = new URL(DB);
  if (/^(PG|DB|DATABASE|POSTGRES)_?HOST$/.test(name)) return hostname;
  if (/^(PG|DB|DATABASE|POSTGRES)_?PORT$/.test(name)) return port;
  if (/^(PG|DB|DATABASE|POSTGRES)_?USER(NAME)?$/.test(name)) return username;
  if (/^(PG|DB|DATABASE|POSTGRES)_?PASS(WORD)?$/.test(name)) return password;
  if (/^(PG|DB|DATABASE|POSTGRES)_?(DATABASE|NAME|DB)$/.test(name)) return pathname.slice(1);
  if (/(URL|URI|ORIGIN|ORIGINS)$/.test(name)) return SITE;
  if (/(EMAIL|MAIL_FROM)$/.test(name)) return 'someone@example.com';
  if (/^(IS|USE|HAS|ENABLE|ALLOW|DISABLE)_|(SECURE|ENABLED|DISABLED|DEBUG|SSL|VERBOSE)$/.test(name)) return 'false';
  if (/(HOURS|MINUTES|SECONDS|DAYS|MS|TTL|LIMIT|MAX|MIN|SIZE|COUNT|ROUNDS|PORT)$/.test(name)) return '10';
  // Long enough for a signing key, and with every kind of sign a password rule asks for.
  return `Fd1-${madeUp(name)}`;
}

/** Every setting the project reads and that has no value of its own, with a made-up one. */
export function settings() {
  const example = readText('.env.example') ?? '';
  const given = Object.fromEntries([...example.matchAll(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/gm)].map(([, name, v]) => [name, v.replace(/^(['"])(.*)\1$/, '$2').replace(/\s+#.*$/, '')]));
  const names = new Set(Object.keys(given));
  for (const path of filesIn()) {
    if (isTest(path) || !/\.(ts|tsx|js|jsx|mjs|cjs|prisma)$/.test(path)) continue;
    const text = readText(path) ?? '';
    for (const [, a, b, fallback] of text.matchAll(IN_CODE)) if (!fallback) names.add(a ?? b);
    if (path.endsWith('.prisma')) for (const [, name] of text.matchAll(IN_PRISMA)) names.add(name);
  }
  const wanted = [...names].filter((n) => !NOT_OURS.test(n) && process.env[n] === undefined).sort();
  // An example is only taken when it can be meant: "change-me" is as good as nothing, and an address there is not ours.
  const isOurs = (n) => /(SECRET|PASSWORD|PASS|TOKEN|KEY)|^(PG|DB|DATABASE|POSTGRES|DIRECT|SHADOW)/.test(n);
  const plainValue = (n) => (/^[\w.,-]{1,40}$/.test(given[n] ?? '') && !isOurs(n) ? given[n] : valueFor(n));
  return { ...Object.fromEntries(wanted.map((n) => [n, plainValue(n)])) };
}

// ------------------------------------------------------------------ running things

const stopTree = (child) => {
  if (child.exitCode !== null) return;
  try {
    if (OTHER) spawnSync('sudo', ['-n', 'pkill', '-KILL', '-u', OTHER], { stdio: 'ignore' });
    else if (WINDOWS) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-child.pid, 'SIGKILL');
  } catch {
    // It ended by itself meanwhile.
  }
};

/** Nothing of this program's surroundings goes along, only what the project needs. */
const asOther = (command, args, own) => {
  const env = { PATH: process.env.PATH, HOME: `/home/${OTHER}`, LANG: 'C.UTF-8', CI: 'true', ...own };
  return ['sudo', ['-n', '-u', OTHER, '--', 'env', '-i', ...Object.entries(env).map(([k, v]) => `${k}=${v}`), command, ...args]];
};
/** `quiet`: what it prints goes nowhere but to whoever asked for it. */
function start(command, args, env = {}, quiet = false) {
  say(`$ ${command} ${args.join(' ')}`);
  const own = { ...settings(), PORT, NO_COLOR: '1', FORCE_COLOR: '0', ...env };
  const [program, words] = OTHER ? asOther(command, args, own) : [command, args];
  const child = spawn(program, words, { cwd: ROOT, shell: WINDOWS, detached: !WINDOWS, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...own } });
  let out = '';
  const take = (stream) => {
    let open = '';
    stream.setEncoding('utf8');
    stream.on('data', (part) => {
      out = (out + part).slice(-400_000);
      const lines = (open + part).split('\n');
      open = lines.pop() ?? '';
      if (!quiet) lines.forEach((l) => say(`| ${l}`));
    });
    stream.on('end', () => open && !quiet && say(`| ${open}`));
  };
  take(child.stdout);
  take(child.stderr);
  const ended = new Promise((done) => {
    child.on('error', (e) => {
      out += `\n${e.message}`;
      done(127);
    });
    child.on('close', (code) => done(code ?? 1));
  });
  return { child, ended, text: () => plain(out) };
}
/** Stopped, and really gone: the next one needs its port. */
const stopped = (p) => {
  stopTree(p.child);
  return Promise.race([p.ended, new Promise((done) => setTimeout(done, 10_000).unref())]);
};
async function run(command, args, { minutes = 10, env } = {}) {
  const p = start(command, args, env);
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    stopTree(p.child);
  }, minutes * MINUTE);
  const code = await p.ended;
  clearTimeout(timer);
  return { ok: code === 0 && !late, text: late ? `${p.text()}\nIt did not end within ${minutes} minutes and was stopped.` : p.text() };
}
const npm = (args, o) => run('npm', args, o);
const npx = (args, o) => run('npx', ['--no-install', ...args], o);

const lastLines = (text, n) => text.trimEnd().split('\n').slice(-n).join('\n');
const typeLines = (types, most) => (types.length ? [`${types.length} type error${types.length > 1 ? 's' : ''}:`, ...types.slice(0, most)] : []);
/** Where the framework itself was at that moment, and who imported whom, helps nobody. */
const NOISE = /^\s+at .*(?:node_modules|node:internal)|^\s*Import traces?:|^\s*(?:Client|Server) Component(?: \w+)?:\s*$|^\s+\.\/\S+ \[(?:Client|Server) Component/;
const once = (items) => [...new Set(items)];
/** Each failing test of Jest, the same failure once. What the compiler said stands above them already. */
function failingTests(text, types) {
  const suites = once([...text.matchAll(/^\s*FAIL\s+(\S+)/gm)].map((m) => m[1]));
  // Jest explains at length what may be wrong before it says what is.
  const short = (p) => p.replace(/(Jest encountered an unexpected token\n)[\s\S]*?\n\s*Details:\s*\n/, '$1');
  const parts = once(text.slice(text.search(/^\s*●/m)).split(/^(?=\s*●)/m).map(short).filter((p) => !(types.length && /●.*suite failed to run/i.test(p) && /error TS\d+/.test(p))).map((p) => p.trimEnd().split('\n').filter((l) => l.trim()).slice(0, 22).join('\n'))).slice(0, 12);
  const room = Math.max(300, Math.floor((MOST_TEXT - 2_500) / Math.max(1, parts.length)));
  return [/^Tests:.*$/m.exec(text)?.[0] ?? '', suites.length ? `Failing files: ${suites.join(', ')}` : '', ...typeLines(types, 15), ...parts.map((p) => p.slice(0, room))].filter(Boolean).join('\n');
}
/** What matters in a long output: the failing tests, the errors of the compiler, or the end. */
export function gist(whole) {
  const text = whole.split('\n').filter((l) => !NOISE.test(l)).join('\n');
  const types = once(text.split('\n').filter((l) => /error TS\d+/.test(l)).map((l) => l.trim()));
  if (/^\s*●/m.test(text)) return failingTests(text, types);
  // Vitest and Node's own test runner repeat what failed at the end.
  const failed = text.search(/^.*(?:⎯ Failed (?:Tests|Suites)|✖ failing tests:)/m);
  if (failed >= 0) return text.slice(failed).trim();
  return types.length ? typeLines(types, 40).join('\n') : lastLines(text.replace(/\n{3,}/g, '\n\n'), 60);
}
/** True when it went well. Everything else is written down for FlightDeck. */
const went = (step, r, what = '') => {
  if (!r.ok) problem(step, `${what}${gist(r.text)}`);
  return r.ok;
};

// ------------------------------------------------------------------ the steps

/**
 * From here on the project is somebody else on this machine. Seen on GitHub: the call that brings the hidden tests also lies
 * in the machine's own log, open to all, and everybody may write where Node lies. So every folder but the project's is closed,
 * the programs of the later steps can only be changed by the machine, and nothing goes on when one of that is not so.
 */
const APART = `set -euo pipefail
WORK="$(dirname "$(dirname "$GITHUB_WORKSPACE")")"
PLACE="$(dirname "$GITHUB_WORKSPACE")"
NODE="$(dirname "$(command -v node)")"
case "$NODE" in "$RUNNER_TOOL_CACHE"/node/*) ;; *) echo "Node is not where it should be: $NODE"; exit 1 ;; esac
cp .github/flightdeck/run.mjs "$RUNNER_TEMP/run.mjs"
sudo useradd --create-home --skel "$(mktemp -d)" project
sudo find "$HOME" "$WORK" -mindepth 1 -maxdepth 1 ! -type l -exec chmod o-rwx {} +
sudo chmod o=x "$HOME" "$WORK" "$PLACE"
sudo chmod -R go-w "$RUNNER_TOOL_CACHE/node" /usr/local/bin /usr/local/sbin
sudo chmod go-w /opt "$RUNNER_TOOL_CACHE" /usr/local /usr/local/lib /usr/share
sudo chown -R project "$GITHUB_WORKSPACE"
sudo chmod -R o+rwX "$GITHUB_WORKSPACE"
test -z "$(sudo find "$HOME" "$WORK" -mindepth 1 -maxdepth 1 ! -type l -perm /o=rwx ! -path "$WORK" ! -path "$PLACE")"
sudo -u project test ! -r "$GITHUB_EVENT_PATH"
test -z "$(sudo -u project find "$RUNNER_TOOL_CACHE/node" /usr/local/bin /usr/local/sbin /usr/bin /usr/sbin -writable ! -type l)"
test -z "$(sudo -u project find / /opt "$RUNNER_TOOL_CACHE" /usr /usr/local /usr/local/lib -maxdepth 0 -writable)"
echo "FD_USER=project" >> "$GITHUB_ENV"
echo "PATH=$NODE:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" >> "$GITHUB_ENV"
`;
const apart = async () => {
  const { status } = spawnSync('bash', ['-c', APART], { cwd: ROOT, stdio: 'inherit' });
  if (status !== 0) say('The project could not be kept apart from this program, so nothing of it is run.');
  return status === 0;
};

/** The registry or the way there is down: nothing in the project can change that. */
export const lineIsDown = (text) => /npm error (?:code )?(?:E?429|E?50[0-4]|ECONN\w+|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ERR_SOCKET_TIMEOUT)\b|npm error network /.test(text);
/** Asked once more when the registry does not answer. */
async function fetched(args) {
  const r = await npm(args);
  if (r.ok || !lineIsDown(r.text)) return r;
  await new Promise((done) => setTimeout(done, 15_000));
  return npm(args);
}
/** Without a problem for the Coding agent when it was not the project. */
const installed = (r) => {
  if (r.ok || !lineIsDown(r.text)) return went('install', r);
  note('install', 'The package registry did not answer, so nothing could be installed. Start this run again later.');
  return false;
};
async function install() {
  const locked = existsSync(join(ROOT, 'package-lock.json'));
  const common = ['--no-audit', '--no-fund', '--loglevel=error'];
  const r = await fetched([locked ? 'ci' : 'install', ...common]);
  if (locked && !r.ok && !lineIsDown(r.text)) {
    // The list went on and its lock did not. Only npm can write that file, and hosts such as Vercel install all the same.
    note('install', 'package-lock.json does not fit package.json. Somebody has to run npm install and commit the lock file.');
    return installed(await fetched(['install', ...common]));
  }
  return installed(r);
}

const SQL_FOLDERS = ['migrations', 'db/migrations', 'database/migrations', 'sql/migrations', 'src/db/migrations', 'drizzle'];
/** In order. A file that takes a change back is not a change. */
export const sqlIn = (folder) => readdirSync(join(ROOT, folder)).filter((x) => x.endsWith('.sql') && !/(^|[._-])(down|undo|rollback|revert)([._-]|\.sql$)/i.test(x)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
const firstScript = (...names) => names.find((n) => typeof scripts[n] === 'string');

/** Everything the project itself says about its tables, on an empty database, and then its first data. */
async function database() {
  const done = [];
  const schema = list?.prisma?.schema ?? ['prisma/schema.prisma', 'schema.prisma'].find((p) => existsSync(join(ROOT, p)));
  if (schema) {
    if (!went('database', await npx(['prisma', 'generate', '--schema', schema]), 'prisma generate failed.\n')) return false;
    const migrations = join(ROOT, 'prisma/migrations');
    const has = existsSync(migrations) && readdirSync(migrations, { withFileTypes: true }).some((e) => e.isDirectory());
    const r = await npx(has ? ['prisma', 'migrate', 'deploy', '--schema', schema] : ['prisma', 'db', 'push', '--schema', schema]);
    if (!went('database', r, 'The migrations do not run on an empty database.\n')) return false;
    done.push(has ? 'Prisma migrations' : 'the Prisma schema');
  }
  const own = firstScript('db:migrate', 'migrate', 'migrate:up', 'migrate:deploy', 'db:push');
  if (own && !(schema && /prisma/.test(scripts[own]))) {
    if (!went('database', await npm(['run', own]), `npm run ${own} failed on an empty database.\n`)) return false;
    done.push(`npm run ${own}`);
  } else if (!own && !schema) {
    const folder = SQL_FOLDERS.find((f) => existsSync(join(ROOT, f)) && sqlIn(f).length > 0);
    for (const f of folder ? sqlIn(folder) : []) {
      if (!went('database', await run('psql', [DB, '-v', 'ON_ERROR_STOP=1', '-q', '-f', `${folder}/${f}`]), `${folder}/${f} does not run.\n`)) return false;
    }
    if (folder) done.push(`the SQL files in ${folder}/`);
  }
  const seed = firstScript('db:seed', 'seed');
  if (seed || (schema && list?.prisma?.seed)) {
    if (!went('database', seed ? await npm(['run', seed]) : await npx(['prisma', 'db', 'seed']), 'The first data could not be written.\n')) return false;
    done.push('the first data');
  }
  if (done.length === 0) return nothing('database', 'This project names no way to set up a database: no Prisma schema, no migrate script, no folder with SQL files.');
  note('database', `Ran ${done.join(', ')} on an empty Postgres.`);
  return true;
}

/** Which lists of settings tsc has to look at. One that only points at others makes it say yes without reading a file. */
function typeLists() {
  const text = (readText('tsconfig.json') ?? '').replace(/("(?:[^"\\\n]|\\.)*")|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (_, words) => words ?? '');
  const others = [...(/"references"\s*:\s*\[([^\]]*)\]/.exec(text)?.[1] ?? '').matchAll(/"path"\s*:\s*"([^"]+)"/g)].map((m) => m[1]);
  const pointsOnly = others.length > 0 && /"files"\s*:\s*\[\s*\]/.test(text) && !/"include"\s*:/.test(text);
  return [...(pointsOnly ? [] : ['tsconfig.json']), ...others];
}
async function types() {
  if (!existsSync(join(ROOT, 'tsconfig.json')) || !uses('typescript')) {
    return nothing('types', 'No TypeScript here.');
  }
  // Next.js writes this file itself when it starts, and many projects keep it out of git.
  if (uses('next') && !existsSync(join(ROOT, 'next-env.d.ts'))) writeFileSync(join(ROOT, 'next-env.d.ts'), '/// <reference types="next" />\n/// <reference types="next/image-types/global" />\n');
  const wrong = [];
  for (const one of typeLists()) {
    const r = await npx(['tsc', '--noEmit', '-p', one]);
    if (!r.ok) wrong.push(r.text);
  }
  return went('types', { ok: wrong.length === 0, text: wrong.join('\n') });
}

async function tests() {
  if (!scripts.test || /no test specified/.test(scripts.test)) {
    problem('tests', 'package.json has no script “test”, so the unit tests cannot be run.');
    return false;
  }
  const r = await npm(['test'], { minutes: 8, env: { CI: 'true', NODE_ENV: 'test' } });
  const total = /^\s*Tests:?\s+.*$/m.exec(r.text)?.[0].trim();
  if (total) note('tests', total);
  return went('tests', r);
}

const build = async () => (scripts.build ? went('build', await npm(['run', 'build'], { env: { NODE_ENV: 'production' } })) : nothing('build', 'No build script here.'));

/** Addresses the project surely has: the pages and routes of a Next.js app that need nothing in their path. */
export function addresses() {
  const all = [...filesIn()].flatMap((path) => {
    const m = /^(?:src\/)?app\/(?:(.*)\/)?(page|route)\.(?:tsx?|jsx?)$/.exec(path);
    if (!m) return [];
    const parts = (m[1] ?? '').split('/').filter((p) => p && !/^\(.*\)$/.test(p));
    if (parts.some((p) => /^[[@_]/.test(p) || p.startsWith('('))) return [];
    if (m[2] === 'route' && !/export\s+(?:async\s+)?(?:function|const)\s+GET\b|export\s*\{[^}]*\bGET\b/.test(readText(path) ?? '')) return [];
    return [{ path: `/${parts.join('/')}`, page: m[2] === 'page', file: path }];
  });
  return [{ path: '/', page: false, file: '' }, ...all.filter((a) => a.path !== '/')].slice(0, 40);
}
const knock = async (path) => {
  const res = await fetch(`${SITE}${path}`, { redirect: 'manual', signal: AbortSignal.timeout(20_000) });
  return { status: res.status, text: await res.text() };
};

/** These listen where their own words say, not where the setting PORT says. */
export const startArgs = (script) => (/(?:^|\s)(?:vite|astro|ng\s+serve)(?=\s|$)/.test(script.split(/&&|;/).at(-1) ?? '') ? ['--', '--port', PORT, '--host', '127.0.0.1'] : []);
const elsewhere = (text) => [...text.matchAll(/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{4,5})\b/g)].map((m) => m[1]).find((port) => port !== PORT);
/** The project as it runs for people. Null, with the reason written down, when it does not start. */
async function up(step, quiet = false) {
  const script = firstScript('start', 'preview', 'dev');
  if (!script) {
    problem(step, 'package.json has no script “start”, so nobody can start it.');
    return null;
  }
  const p = start('npm', ['run', script, ...startArgs(scripts[script])], { NODE_ENV: script === 'dev' ? 'development' : 'production' }, quiet);
  let over = false;
  void p.ended.then(() => { over = true; });
  const until = Date.now() + START_WAIT_MS;
  while (!over && Date.now() < until) {
    if (await knock('/').then(() => true, () => false)) return p;
    await new Promise((done) => setTimeout(done, 500));
  }
  const port = over ? undefined : elsewhere(p.text());
  problem(step, `npm run ${script} ${over ? 'ended by itself' : `did not answer on port ${PORT} within ${START_WAIT_MS / 1000} seconds`}.${port ? ` It listens on port ${port}: it has to use the one in the setting PORT.` : ''}\n${lastLines(p.text(), 40)}`);
  await stopped(p);
  return null;
}

async function open() {
  const p = await up('start');
  if (!p) return false;
  const wrong = [];
  const seen = [];
  for (const a of addresses()) {
    const got = await knock(a.path).catch((e) => ({ status: 0, text: e.message }));
    seen.push(`${a.path} ${got.status}`);
    if (got.status === 0 || got.status >= 500 || (a.file && a.page && got.status === 404)) wrong.push(`GET ${a.path} answers ${got.status || 'nothing'}${a.file ? ` (${a.file})` : ''}`);
  }
  note('start', `It starts. ${seen.join(', ')}`);
  if (wrong.length) problem('start', `It starts, but these do not work:\n${wrong.join('\n')}\n\nWhat the server said:\n${lastLines(p.text(), 40)}`);
  await stopped(p);
  return wrong.length === 0;
}

// ------------------------------------------------------------------ the acceptance tests of the Testing agent

/** The tests come with the call that starts this run and are never shown: whoever builds must not know them. */
function theTests() {
  const { inputs = {} } = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH ?? '', 'utf8'));
  return { code: gunzipSync(Buffer.from(inputs.tests ?? '', 'base64')).toString('utf8'), key: Buffer.from(inputs.key ?? '', 'hex') };
}
/** Only FlightDeck has the key, so what went wrong is not in the open log either. */
function sealed(value, key) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(JSON.stringify(value), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}
const HELPERS = { pg: '8.23.1', playwright: '1.66.1' };

/** What a test may use. */
async function kit(folder, needsPage) {
  const from = (name) => import(pathToFileURL(join(folder, 'node_modules', name, name === 'pg' ? 'lib/index.js' : 'index.mjs')).href);
  const pg = (await from('pg')).default;
  const pool = new pg.Pool({ connectionString: DB, max: 3 });
  const browser = needsPage ? await (await from('playwright')).chromium.launch() : null;
  const api = async (method, path, { json, body, headers = {}, cookies = '' } = {}) => {
    const res = await fetch(new URL(path, SITE), {
      method, redirect: 'manual', signal: AbortSignal.timeout(20_000),
      headers: { ...(json === undefined ? {} : { 'content-type': 'application/json' }), ...(cookies ? { cookie: cookies } : {}), ...headers },
      ...(json === undefined ? (body === undefined ? {} : { body }) : { body: JSON.stringify(json) }),
    });
    const text = await res.text();
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Not every answer is JSON.
    }
    return { status: res.status, headers: Object.fromEntries(res.headers), text, json: parsed, cookies: res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; '), setCookie: res.headers.getSetCookie() };
  };
  return {
    api,
    db: async (sql, params = []) => (await pool.query(sql, params)).rows,
    page: async () => {
      if (!browser) throw new Error('page() is not available');
      const p = await (await browser.newContext({ baseURL: SITE })).newPage();
      p.setDefaultTimeout(10_000);
      return p;
    },
    close: async () => {
      await browser?.close();
      await pool.end();
    },
  };
}

const FOLDER = join(process.env.RUNNER_TEMP ?? tmpdir(), 'flightdeck-tests');
const usesPage = (code) => /\bpage\s*\(/.test(code);
/** What the tests need, fetched before anything of the project runs and in a folder the project cannot open. */
async function helpers() {
  const needsPage = usesPage(theTests().code);
  mkdirSync(FOLDER, { recursive: true, mode: 0o700 });
  writeFileSync(join(FOLDER, 'package.json'), '{"private":true,"type":"module"}');
  const helper = (command, args) => new Promise((done) => {
    const child = spawn(command, args, { cwd: FOLDER, shell: WINDOWS, stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (d) => { text = (text + d).slice(-20_000); });
    child.on('error', (e) => done({ ok: false, text: e.message }));
    child.on('close', (exit) => done({ ok: exit === 0, text: plain(text) }));
  });
  // In a folder of its own: the project's .npmrc has no say in where these come from.
  const got = await helper('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error', `pg@${HELPERS.pg}`, ...(needsPage ? [`playwright@${HELPERS.playwright}`] : [])]);
  if (!went('acceptance', got)) return false;
  return !needsPage || went('acceptance', await helper('node', [join(FOLDER, 'node_modules/playwright/cli.js'), 'install', ...(WINDOWS ? [] : ['--with-deps']), 'chromium']));
}

async function acceptance() {
  const { code, key } = theTests();
  if (!existsSync(join(FOLDER, 'node_modules')) && !(await helpers())) return false;
  writeFileSync(join(FOLDER, 'tests.mjs'), code);
  // What the project prints while it is tested could give the tests away.
  const p = await up('acceptance', true);
  if (!p) return false;
  const env = settings();
  const all = [];
  const results = [];
  let k = null;
  // Node prints the line of a mistake nobody caught, and a test may print what it expects. Neither may be read here.
  let loose = '';
  for (const event of ['uncaughtException', 'unhandledRejection']) process.on(event, (e) => { loose ||= e instanceof Error ? e.message : String(e); });
  for (const name of ['log', 'info', 'warn', 'error', 'debug', 'table', 'dir', 'trace']) console[name] = () => undefined;
  try {
    k = await kit(FOLDER, usesPage(code));
    const { default: assert } = await import('node:assert/strict');
    (await import(pathToFileURL(join(FOLDER, 'tests.mjs')).href)).default({ test: (id, fn) => all.push({ id, fn }), api: k.api, db: k.db, page: k.page, settings: { ...process.env, ...env }, assert });
    for (const t of all) {
      let timer;
      const late = new Promise((_, no) => { timer = setTimeout(() => no(new Error(`It did not end within ${TEST_WAIT_MS / 1000} seconds`)), TEST_WAIT_MS); });
      const error = await Promise.race([Promise.resolve().then(t.fn), late]).then(() => null, (e) => (e instanceof Error ? e.message : String(e)));
      clearTimeout(timer);
      const wrong = error ?? (loose || null);
      loose = '';
      results.push({ id: t.id, passed: wrong === null, ...(wrong === null ? {} : { error: plain(wrong).slice(0, 700) }) });
    }
  } catch (e) {
    results.push({ id: 'all', passed: false, error: `The tests could not be started: ${e instanceof Error ? e.message : String(e)}`.slice(0, 700) });
  } finally {
    await k?.close().catch(() => undefined);
    await stopped(p);
  }
  say(`FD-SEALED ${sealed({ results, server: lastLines(p.text(), 40).slice(-4_000) }, key)}`);
  // What the tests found stands in the sealed answer. A red cross here would say that the project does not build.
  return true;
}

// ------------------------------------------------------------------ which step

const STEPS = { apart, install, database, types, tests, build, start: open, helpers, acceptance };
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const step = STEPS[process.argv[2] ?? ''];
  if (!step || !list) {
    say(list ? `Say which step: ${Object.keys(STEPS).join(', ')}` : 'There is no package.json here.');
    process.exit(2);
  }
  const ok = await step().catch((e) => {
    problem(process.argv[2], `FlightDeck’s runner stopped: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  });
  process.exitCode = ok ? 0 : 1;
  // Whatever is still open must not keep the machine waiting.
  setTimeout(() => process.exit(), 2_000).unref();
}
