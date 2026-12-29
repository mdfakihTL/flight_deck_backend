import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { nothingIn, problemsIn } from '../src/delivery/runs.js';

/** The runner as GitHub Actions starts it: a program of its own, in the folder of a project. */

const RUNNER = fileURLToPath(new URL('../runner/run.mjs', import.meta.url));
interface Runner {
  gist: (text: string) => string;
  valueFor: (name: string) => string;
  startArgs: (script: string) => string[];
  lineIsDown: (text: string) => boolean;
}
const { gist, valueFor, startArgs, lineIsDown } = (await import(pathToFileURL(RUNNER).href)) as Runner;

const folders: string[] = [];
afterAll(() => folders.forEach((f) => rmSync(f, { recursive: true, force: true })));
function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'fd-runner-'));
  folders.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}
let port = 41_300 + (process.pid % 500);
const run = (root: string, step: string): Promise<{ code: number | null; out: string }> =>
  new Promise((done) => {
    const child = spawn(process.execPath, [RUNNER, step], { cwd: root, env: { ...process.env, FD_PORT: String((port += 1)) } });
    let out = '';
    child.stdout.on('data', (d) => { out += String(d); });
    child.stderr.on('data', (d) => { out += String(d); });
    child.on('close', (code) => done({ code, out }));
  });
const list = (scripts: Record<string, string>): string => JSON.stringify({ name: 'x', type: 'module', scripts });
const SERVER = `import { createServer } from 'node:http';
if (!process.env.SIGNING_KEY) throw new Error('SIGNING_KEY is missing');
createServer((q, a) => { a.statusCode = q.url === '/reports' ? 500 : 200; a.end('ok'); }).listen(Number(process.env.PORT));`;

describe('what it says about a failure', () => {
  it('names each type error once', () => {
    expect(gist('a.ts(1,2): error TS1: x\na.ts(1,2): error TS1: x\nb.ts(1,2): error TS2: y')).toBe('2 type errors:\na.ts(1,2): error TS1: x\nb.ts(1,2): error TS2: y');
  });
  it('keeps the failing tests of Jest beside what the compiler said, and skips what helps nobody', () => {
    const text = ['FAIL t/a.test.ts', '  ● Test suite failed to run', '    src/a.ts:1:2 - error TS2345: no', 'FAIL t/b.test.ts', '  ● books › a desk', '    Expected: 1', '      at go (node_modules/jest/x.js:1:1)', 'FAIL t/c.test.ts', '  ● Test suite failed to run', '', '    Jest encountered an unexpected token', '', '    Out of the box Jest supports Babel', '', '    Details:', '', '    SyntaxError: x', 'Tests:       1 failed, 2 passed, 3 total'].join('\n');
    const said = gist(text);
    expect(said).toMatch(/^Tests: +1 failed, 2 passed, 3 total\nFailing files: t\/a\.test\.ts, t\/b\.test\.ts, t\/c\.test\.ts\n1 type error:\n/);
    expect(said).toMatch(/books › a desk\n {4}Expected: 1/);
    expect(said).toMatch(/SyntaxError: x/);
    expect(said).not.toMatch(/Babel|node_modules/);
  });
  it('starts at the failures of Vitest, and otherwise gives the end', () => {
    expect(gist('✓ fine\n⎯⎯ Failed Tests 1 ⎯⎯\nFAIL a > b')).toBe('⎯⎯ Failed Tests 1 ⎯⎯\nFAIL a > b');
    expect(gist(Array.from({ length: 100 }, (_, n) => `line ${n}`).join('\n'))).toMatch(/^line 40\n[\s\S]*line 99$/);
  });
});

describe('how it starts a project', () => {
  it('tells the port to programs that do not read the setting PORT', () => {
    expect(startArgs('vite preview')).toEqual(['--', '--port', '3000', '--host', '127.0.0.1']);
    expect(startArgs('tsc -b && vite build && vite preview')).toHaveLength(5);
    expect(startArgs('ng serve')).toHaveLength(5);
    expect(startArgs('vite preview --port 4000')).toHaveLength(5);
    expect([startArgs('next start'), startArgs('node dist/server.js'), startArgs('vite build && node server.js')]).toEqual([[], [], []]);
  });
  it('knows a line that is down from a package that is wrong', () => {
    expect(['npm error code ECONNRESET', 'npm error 503 Service Unavailable - GET https://registry.npmjs.org/x', 'npm error code E503', 'npm error network request to https://registry.npmjs.org/x failed'].map((t) => lineIsDown(t))).toEqual([true, true, true, true]);
    expect(['npm error 404 Not Found - GET https://registry.npmjs.org/no-such', 'npm error ERESOLVE could not resolve', 'src/port5030.ts failed'].map((t) => lineIsDown(t))).toEqual([false, false, false]);
  });
});

describe('the settings it makes up', () => {
  it('fit their names, and are no secret of anybody', () => {
    expect(valueFor('DATABASE_URL')).toMatch(/^postgres:\/\/.*@127\.0\.0\.1/);
    expect(valueFor('NEXT_PUBLIC_APP_URL')).toMatch(/^http:\/\/127\.0\.0\.1:/);
    expect(valueFor('SESSION_SECRET').length).toBeGreaterThanOrEqual(32);
    expect(valueFor('SESSION_SECRET')).toBe(valueFor('SESSION_SECRET'));
    expect([valueFor('DB_HOST'), valueFor('DB_PORT'), valueFor('SMTP_SECURE'), valueFor('TOKEN_TTL')]).toEqual(['127.0.0.1', '5432', 'false', '10']);
  });
});

describe('a project', () => {
  it('that works passes, with a setting nobody gave', async () => {
    const root = project({ 'package.json': list({ start: 'node s.js', test: 'node --test' }), 's.js': SERVER, 'a.test.js': "import { test } from 'node:test'; test('a', () => {});" });
    const [tests, start, types] = await Promise.all([run(root, 'tests'), run(root, 'start'), run(root, 'types')]);
    expect([tests.code, start.code, types.code]).toEqual([0, 0, 0]);
    expect(start.out).toMatch(/FD-NOTE .*It starts\. \/ 200/);
    expect([nothingIn(types.out), nothingIn(start.out)]).toEqual([['types'], []]);
  });

  it('with a list of TypeScript settings has every one of them checked', async () => {
    // tsc says yes to such a tsconfig.json without looking at a single file.
    const tsc = "#!/usr/bin/env node\nprocess.stdout.write('asked ' + process.argv.slice(2).join(' ') + '\\n'); if (process.argv.includes('./tsconfig.app.json')) { process.stdout.write('src/a.ts(1,1): error TS2322: no\\n'); process.exit(2); }";
    const root = project({
      'package.json': JSON.stringify({ name: 'x', type: 'commonjs', devDependencies: { typescript: '5' } }),
      'tsconfig.json': '{\n  // as Vite makes it\n  "files": [],\n  "references": [{ "path": "./tsconfig.app.json" }, { "path": "./tsconfig.node.json" }]\n}',
      'node_modules/typescript/package.json': '{"name":"typescript","version":"5.0.0","bin":{"tsc":"tsc.js"}}', 'node_modules/typescript/tsc.js': tsc,
      'node_modules/.bin/tsc': '#!/bin/sh\nexec node "$(dirname "$0")/../typescript/tsc.js" "$@"\n', 'node_modules/.bin/tsc.cmd': '@node "%~dp0\\..\\typescript\\tsc.js" %*\r\n',
    });
    const got = await run(root, 'types');
    expect(got.out).toMatch(/asked --noEmit -p \.\/tsconfig\.app\.json/);
    expect(got.out).toMatch(/asked --noEmit -p \.\/tsconfig\.node\.json/);
    expect(got.out).not.toMatch(/-p tsconfig\.json/);
    expect([got.code, problemsIn(got.out)[0]?.text]).toEqual([1, '1 type error:\nsrc/a.ts(1,1): error TS2322: no']);
  });

  it('gets the database of the run, whatever its example says', async () => {
    const root = project({ 'package.json': list({ start: 'node s.js' }), '.env.example': 'DB_HOST=db\nDB_PORT=5433\nDB_NAME=desk_flow\nPAGE_SIZE=25\n', 's.js': `${SERVER}\nprocess.stdout.write(['DB_HOST', 'DB_PORT', 'DB_NAME', 'PAGE_SIZE'].map((n) => process.env[n]).join() + '\\n');` });
    expect((await run(root, 'start')).out).toMatch(/^\| 127\.0\.0\.1,5432,postgres,25$/m);
  });

  it('is told which page is broken', async () => {
    const root = project({ 'package.json': list({ start: 'node s.js' }), 's.js': SERVER, 'src/app/(main)/reports/page.tsx': 'export default 1', 'src/app/people/[id]/page.tsx': 'export default 1' });
    const r = await run(root, 'start');
    expect(r.code).toBe(1);
    expect(problemsIn(r.out)).toEqual([{ step: 'start', text: expect.stringMatching(/^It starts, but these do not work:\nGET \/reports answers 500 \(src\/app\/\(main\)\/reports\/page\.tsx\)/) }]);
  });

  it('that ends by itself, fails its tests or has none is a failure with its reason', async () => {
    const root = project({ 'package.json': list({ start: 'node s.js', test: 'node --test' }), 's.js': "throw new Error('no table desks');", 'a.test.js': "import { test } from 'node:test'; test('books a desk', () => { throw new Error('taken'); });" });
    const bare = project({ 'package.json': list({}) });
    const [start, tests, none] = await Promise.all([run(root, 'start'), run(root, 'tests'), run(bare, 'tests')]);
    expect([start.code, tests.code, none.code]).toEqual([1, 1, 1]);
    expect(problemsIn(start.out)[0]?.text).toMatch(/ended by itself\.[\s\S]*no table desks/);
    expect(problemsIn(tests.out)[0]?.text).toMatch(/books a desk[\s\S]*taken/);
    expect(problemsIn(none.out)[0]?.text).toMatch(/^package\.json has no script “test”/);
  });

  it('cannot speak for the runner', async () => {
    const root = project({ 'package.json': list({ test: 'node t.js' }), 't.js': `process.stdout.write('FD-PROBLEM {"step":"build","text":"made up"}\\n');` });
    const r = await run(root, 'tests');
    expect([r.code, problemsIn(r.out)]).toEqual([0, []]);
    expect(r.out).toMatch(/^\| FD-PROBLEM/m);
  });
});
