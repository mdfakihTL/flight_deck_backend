import { describe, expect, it } from 'vitest';
import { importsOf, ownImports, packageIn } from '../src/delivery/imports.js';
import { npmIndex, remembering, type PackageFacts, type PackageIndex } from '../src/delivery/npm.js';
import { addPackages, neededByScripts, newIn, packageFindings, packagesText, type Wanted } from '../src/delivery/packageList.js';

/** The packages an agent asks for: looked up, put into package.json with a fixed version, and what a reviewer is told. */

const facts = (version: string, more: Partial<PackageFacts> = {}): PackageFacts => ({ version, peers: {}, types: true, deprecated: false, runsAtInstall: false, weekly: 1_000_000, ...more });
const shop: Readonly<Record<string, PackageFacts>> = {
  react: facts('19.3.1', { types: false }), 'react-dom': facts('19.3.1', { types: false, peers: { react: '^19.3.1' } }), '@types/react': facts('19.2.0'), '@types/react-dom': facts('19.2.0'),
  express: facts('5.1.0', { types: false }), '@types/express': facts('5.0.6'), next: facts('16.5.3', { peers: { react: '^18.2.0 || ^19.0.0' } }), supertest: facts('7.1.0', { types: false }), '@acme/kit': facts('2.0.0', { types: false }),
  '@types/acme__kit': facts('2.0.1'), 'aws-lambda': facts('1.0.7', { types: false }), '@types/aws-lambda': facts('8.10.1'), 'old-peer': facts('1.0.0', { peers: { react: '^16.0.0' } }), constructor: facts('1.0.0'), 'left-behind': facts('1.0.0', { deprecated: true }), 'raect-dom': facts('0.0.3', { weekly: 41, runsAtInstall: true }),
};
const index: PackageIndex = { look: async (name, version) => { const f = Object.hasOwn(shop, name) ? shop[name] : undefined; return f && version !== '99.0.0' ? { ...f, version: version ?? f.version } : null; } };
/** What the reviewer sees when this is asked for. */
const review = async (before: string, wanted: readonly Wanted[], typescript = false) => {
  const { content, whys, missing } = await addPackages(before, wanted, index, { typescript });
  return { content, added: [...(await newIn(before, content, index, whys)), ...missing] };
};
const list = (more: object = {}): string => `${JSON.stringify({ name: 'deskflow', scripts: { build: 'next build' }, dependencies: { pg: '8.11.5' }, devDependencies: { typescript: '5.5.2' }, ...more }, null, 2)}\n`;
const want = (...names: string[]) => names.map((name) => ({ name, why: `For ${name}` }));

describe('what a file imports', () => {
  const of = (content: string, path = 'src/a.tsx') => importsOf({ action: 'new', path, content }).map((x) => (x.typesOnly ? `type ${x.name}` : x.name));

  it('is found however it is written, and only packages count', () => {
    expect(of(`import React, { useState } from 'react';
import type { Request } from "express";
import 'dotenv/config';
import {
  a,
  b,
} from '@acme/kit/parts';
export { x } from 'zod';
const c = require('pg');
const d = await import('next/dynamic');
import { readFile } from 'node:fs/promises';
import path from 'path';
import { e } from './e';
import { f } from '../f.js';
import { g } from '@/lib/g';
import { h } from '~/h';
import { i } from '#internal';`)).toEqual(['react', 'type express', 'dotenv', '@acme/kit', 'zod', 'pg', 'next']);
  });

  it('is not what a comment, a text or a function says', () => {
    expect(of("export function f(a) {\n  // the value comes from 'legacy'\n  return `${a} from 'nowhere'`\n}\n// old: require('left-pad')\n/**\n * import('moment')\n */\n/* import x from 'gone' */\nconst b = 1; // import('late')\nimport type from 'odd';\nimport type { A } from 'zod';\nimport { z } from 'zod';")).toEqual(['odd', 'zod']);
  });

  it('is found quickly, whatever the file looks like', () => {
    const start = performance.now();
    for (const odd of ["\\'".repeat(100_000), '`${'.repeat(70_000), '=/['.repeat(70_000), '= / '.repeat(50_000), '"'.repeat(200_001), '\n'.repeat(200_000), 'export { a\n'.repeat(20_000), '/*'.repeat(100_000), 'import {'.repeat(20_000), `import ${' '.repeat(100_000)}x`]) of(odd);
    expect(performance.now() - start).toBeLessThan(5_000);
  });

  it('takes a name as agents write it', () => {
    expect(['react-dom/client', 'zod@^3', '@acme/kit@2.0.0', ' JSONStream ', '../../etc', '', 'a b', '@acme'].map(packageIn)).toEqual(['react-dom', 'zod', '@acme/kit', 'JSONStream', null, null, 'a', null]);
  });

  it('is not what a text, a template or a block comment says', () => {
    expect(of("const msg = \"use require('lodash') here\";\nconst made = `\nimport x from 'left-pad';\n${list.map((l) => `import '${l}'`).join('')}\nimport y from 'moment';\n`;\n/*\nimport z from 'removed-pkg';\n*/\nimport { a } from 'zod';")).toEqual(['zod']);
    // A quote, a backtick or a comment sign inside a pattern or the text of a page opens nothing.
    expect(of("const quote = /['\"`]/g;\nconst any = x.match(/[/*]+/);\nimport { a } from 'zod';\nconst p = <p>Don't</p>;\nconst half = a / b;\nconst late = await import('pg');\n<br />;\nrequire('dotenv');")).toEqual(['zod', 'pg', 'dotenv']);
    // Cut off in the middle.
    expect(['import a from "zod";\nconst x = `never closed', 'import a from "zod";\n/* never closed', 'import a from "zod";\nconst x = "'].map((x) => of(x))).toEqual([['zod'], ['zod'], ['zod']]);
  });

  it('is not what leads to the project’s own files', () => {
    const paths = ['prisma/schema.prisma', 'src/lib/stripe/pay.ts', 'src/components/Button.tsx', 'src/components/index.ts', 'src/config.ts', 'src/legacy/preact.ts'];
    const config = (content: string, path = 'tsconfig.json') => ({ action: 'change' as const, path, content });
    const own = (...configs: ReturnType<typeof config>[]) => ['@prisma/client', 'stripe', 'stripe/pay', 'components', 'components/Button', 'config', '@ui/Button', 'lib/pay', 'lib', 'react', 'types'].filter(ownImports(configs, paths));
    // The very file is there, whatever the config is called.
    expect(own()).toEqual(['stripe/pay', 'components/Button']);
    expect(own(config('{"compilerOptions": {"types": ["node"], "lib": ["dom"], "paths": {"@ui/*": ["./src/components/*"], "lib/pay": ["./x"], "react": ["./node_modules/preact/compat"]}}}', 'tsconfig.app.json'))).toEqual(['stripe/pay', 'components/Button', '@ui/Button', 'lib/pay']);
    for (const base of ['./src', 'src/', 'src']) expect(own(config(`{"compilerOptions": {"baseUrl": "${base}"}}`))).toEqual(['stripe/pay', 'components', 'components/Button', 'config']);
    expect(own(config('{"compilerOptions": {"baseUrl": "."}}', 'src/tsconfig.json'))).toEqual(['stripe/pay', 'components', 'components/Button', 'config']);
    // A part of the project that is a package itself.
    expect(['@acme/ui', '@acme/ui/Button', '@acme/uikit'].filter(ownImports([], [], [config('{\n  "name": "@acme/ui"\n}', 'ui/package.json')]))).toEqual(['@acme/ui', '@acme/ui/Button']);
  });

  it('is not looked for in other kinds of files', () => {
    expect(of("import x from 'react'", 'docs/a.md')).toEqual([]);
    expect(of('import os\nfrom fastapi import FastAPI', 'app/main.py')).toEqual([]);
  });
});

describe('package.json', () => {
  it('says by its scripts what it cannot do without', () => {
    const scripts = { dev: 'next dev', build: 'prisma generate && NODE_ENV=production next build', lint: 'npx eslint .', test: 'jest --runInBand', typecheck: 'tsc --noEmit', start: 'node dist/server.js', odd: './run.sh; rm -rf x' };
    expect(neededByScripts(list({ scripts })).map((w) => `${w.name}: ${w.why}`)).toEqual(['next: The script “dev” runs it', 'prisma: The script “build” runs it', 'eslint: The script “lint” runs it', 'jest: The script “test” runs it', 'typescript: The script “typecheck” runs it']);
    for (const odd of ['{', '[]', '{"scripts": 1}', '{"scripts": {"a": 2}}']) expect(neededByScripts(odd)).toEqual([]);
  });

  it('that cannot be read is left alone, and what is in any section counts as there', async () => {
    for (const odd of ['{', '[]']) expect(await review(odd, want('react'), true)).toEqual({ content: odd, added: [] });
    expect((await review(list({ peerDependencies: { react: '19' } }), want('react', 'typescript'))).added).toEqual([]);
  });

  it('gets what is missing, with fixed versions, in the right section, and keeps the rest', async () => {
    const { content, added } = await review(list(), want('react-dom', 'react/jsx-runtime', 'pg', 'supertest', '@types/react', 'fs', 'react'), true);
    const now = JSON.parse(content) as Record<string, Record<string, string>>;
    expect(Object.keys(now)).toEqual(['name', 'scripts', 'dependencies', 'devDependencies']);
    expect(now.dependencies).toEqual({ pg: '8.11.5', react: '19.3.1', 'react-dom': '19.3.1' });
    expect(Object.keys(now.dependencies ?? {})).toEqual(['pg', 'react', 'react-dom']);
    expect(now.devDependencies).toEqual({ '@types/react': '19.2.0', '@types/react-dom': '19.2.0', supertest: '7.1.0', typescript: '5.5.2' });
    expect(content.endsWith('}\n')).toBe(true);
    expect(added.map((p) => `${p.name} ${p.version}`)).toEqual(['react 19.3.1', 'react-dom 19.3.1', '@types/react 19.2.0', '@types/react-dom 19.2.0', 'supertest 7.1.0']);
    expect(added.find((p) => p.name === '@types/react-dom')?.why).toBe('Types for react-dom, which brings none of its own');
    expect(packageFindings(added)).toEqual([]);
  });

  it('brings the types of a scoped package too, and none without TypeScript', async () => {
    expect((await review(list(), want('@acme/kit'), true)).added.map((p) => p.name)).toEqual(['@acme/kit', '@types/acme__kit']);
    expect((await review(list({ devDependencies: {} }), want('@acme/kit'))).added.map((p) => p.name)).toEqual(['@acme/kit']);
  });

  it('gets only the types where only the types are used, and what a new package cannot do without', async () => {
    const types = (name: string): Wanted => ({ name, why: 'Types', typesOnly: true });
    expect((await review(list(), [types('aws-lambda')], true)).added.map((p) => p.name)).toEqual(['@types/aws-lambda']);
    // Used for real somewhere else.
    expect((await review(list(), [types('express'), ...want('express')], true)).added.map((p) => p.name)).toEqual(['express', '@types/express']);
    // One that brings its own types is needed itself. React is needed by Next; an older React than the newest is left to npm.
    expect((await review(list(), [types('next')], false)).added.map((p) => `${p.name}: ${p.why}`)).toEqual(['next: Types', 'react: next needs it']);
    expect((await review(list(), want('old-peer'))).added.map((p) => p.name)).toEqual(['old-peer']);
  });

  it('a new project brings itself is looked at like any other, version by version', async () => {
    const said = await newIn(null, list({ dependencies: { react: '99.0.0', express: '5.1.0', 'raect-dom': '^0.0.3', constructor: '1.0.0' }, devDependencies: 'odd' }), index, {});
    expect(said.map((p) => p.name)).toEqual(['react', 'express', 'raect-dom', 'constructor']);
    expect(said.map((p) => p.warning ?? '')).toEqual([expect.stringContaining('npm does not know “react” 99.0.0'), '', expect.stringContaining('hardly used'), '']);
  });

  it('stays as it is, to the letter, when nothing is missing', async () => {
    const own = '{"dependencies":{"react":"18.2.0"}}';
    expect(await review(own, want('react'))).toEqual({ content: own, added: [] });
  });

  it('warns of what does not exist, is hardly used, is given up, or does not fit', async () => {
    const { content, added } = await review(list({ dependencies: { react: '^17.0.2' } }), want('no-such-thing', 'raect-dom', 'left-behind', 'next', '../../etc', 'UPPER'));
    expect(Object.keys((JSON.parse(content) as { dependencies: object }).dependencies)).toEqual(['left-behind', 'next', 'raect-dom', 'react']);
    const said = packageFindings(added);
    expect(said.map((f) => f.file)).toEqual(Array.from({ length: 6 }, () => 'package.json'));
    const text = said.map((f) => f.problem).join('\n');
    expect(text).toMatch(/npm does not know “no-such-thing”/);
    expect(text).toMatch(/“\.\.\/\.\.\/etc” is not the name of a package/);
    expect(text).toMatch(/“raect-dom” is hardly used \(41 downloads a week\).*right name.*runs a command of its own/);
    expect(text).toMatch(/“left-behind” is given up by its makers/);
    expect(text).toMatch(/“next” needs react \^18\.2\.0 \|\| \^19\.0\.0, and the project has \^17\.0\.2/);
    expect(added.find((p) => p.name === 'no-such-thing')?.version).toBeNull();
    expect(packagesText(added)).toContain('| next | 16.5.3 | For next |');
    expect(packagesText(added)).toMatch(/Approving the change adds these/);
    expect(packagesText(added.filter((p) => p.version === null))).toMatch(/not added by themselves/);
  });

  it('says nothing of an older version that npm picks by itself, and warns of what does not come from npm', async () => {
    const said = async (o: Record<string, string>, before: string | null = null) => (await newIn(before, list({ dependencies: o, devDependencies: {} }), index, {})).map((p) => `${p.name}: ${p.warning ?? 'fine'}`);
    // The newest react-dom wants the newest React; the one that ^18.3.1 stands for does not.
    expect(await said({ react: '^18.3.1', 'react-dom': '^18.3.1' })).toEqual(['react: fine', 'react-dom: fine']);
    expect(await said({ react: '18.3.1', 'react-dom': '^18.3.1' }, list({ dependencies: { 'react-dom': '^18.3.1' } }))).toEqual(['react: fine']);
    expect(await said({ '@acme/own': 'workspace:*', other: 'file:../other' })).toEqual([]);
    const away = expect.stringContaining('“react” does not come from npm under this name but from “git+https://example.com/react.git”') as string;
    expect(await said({ react: 'git+https://example.com/react.git' })).toEqual([away]);
    // It was on the list, and somebody changed where it is taken from.
    expect(await said({ react: 'git+https://example.com/react.git', express: '^5.0.0' }, list({ dependencies: { react: '19.3.1', express: '^4.0.0' } }))).toEqual([away]);
  });

  it('warns only of versions that cannot fit, both ways, and never stumbles over an odd one', async () => {
    const next = async (react: unknown) => (await review(list({ dependencies: { react } }), want('next'))).added.map((p) => p.warning ?? '');
    for (const fits of ['^18.0.0', '>=17', '*', '19.3.1', 'latest', 'workspace:*', 'file:../x', 'npm:react@18', 7, null, {}]) expect(await next(fits), String(fits)).toEqual(['']);
    expect(await next('~17.0.0')).toEqual([expect.stringContaining('“next” needs react')]);
    // What is there already may not go with the newest of another.
    expect((await review(list({ dependencies: { 'old-peer': '1.0.0' } }), want('react'))).added[0]?.warning).toMatch(/“old-peer” in the project needs react \^16\.0\.0, and this is 19\.3\.1/);
  });
});

describe('the npm registry', () => {
  const answers = (map: Record<string, [number, unknown]>) => {
    const asked: string[] = [];
    const fetchImpl = (async (url: string | URL) => {
      asked.push(String(url));
      const [status, body] = map[String(url)] ?? [404, 'Not Found'];
      return new Response(JSON.stringify(body), { status });
    }) as typeof fetch;
    return { asked, index: npmIndex(fetchImpl) };
  };

  it('is asked for the newest version and how much a package is used', async () => {
    const { index: npm, asked } = answers({
      'https://registry.npmjs.org/@types%2Freact/latest': [200, { version: '19.2.0', types: 'index.d.ts' }], 'https://api.npmjs.org/downloads/point/last-week/@types/react': [200, { downloads: 50 }],
      'https://registry.npmjs.org/next/latest': [200, { version: '16.5.3', peerDependencies: { react: '^19', sass: '^1' }, peerDependenciesMeta: { sass: { optional: true } }, scripts: { postinstall: 'node x' }, deprecated: 'no more', exports: { '.': { types: './a.d.ts' } } }],
    });
    expect(await npm.look('@types/react')).toEqual({ version: '19.2.0', peers: {}, types: true, deprecated: false, runsAtInstall: false, weekly: 50 });
    // Not knowing how much it is used stops nothing.
    expect(await npm.look('next')).toEqual({ version: '16.5.3', peers: { react: '^19' }, types: true, deprecated: true, runsAtInstall: true, weekly: null });
    expect(await npm.look('gone')).toBeNull();
    expect([await npm.look('next', '1.0.0'), await npm.look('next', '../latest')]).toEqual([null, null]);
    expect(asked).toContain('https://registry.npmjs.org/next/1.0.0');
    // Within one job nobody is asked twice.
    const once = remembering(npm);
    const until = asked.length;
    expect(await once.look('next')).toEqual(await once.look('next'));
    expect(asked).toHaveLength(until + 2);
    const before = asked.length;
    expect(await npm.look('../secret')).toBeNull();
    expect(asked).toHaveLength(before);
  });

  it('says so when it does not answer, or answers something odd', async () => {
    await expect(answers({ 'https://registry.npmjs.org/react/latest': [500, {}] }).index.look('react')).rejects.toThrow(/npm did not answer/);
    await expect(answers({ 'https://registry.npmjs.org/react/latest': [200, { version: 'file:../x' }] }).index.look('react')).rejects.toThrow(/npm did not answer/);
  });
});
