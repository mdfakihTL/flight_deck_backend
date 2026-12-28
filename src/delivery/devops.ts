import { z } from 'zod';
import type { OpenWebUIClient } from '../radar/openWebUI.js';
import { askJson, askText, dataBlock, fence, joinPrompt, type Asked } from './askAgent.js';
import type { OnBranch } from './codeHost.js';
import type { CodeFile } from './coder.js';
import { copiedFrom } from './copiedCode.js';
import type { StoryRow } from './deliveryRepo.js';
import { modelOf } from './deliveryRules.js';
import type { Serious } from './facts.js';
import type { Gathered } from './gather.js';
import { holdsSecret } from './repoRules.js';
import { RELEASE_PLACE, VERCEL_ABROAD, type RunsOn } from './runsOn.js';
import { SECURITY_LIST, sharedBlocks, type Shared } from './shared.js';
import type { Analysis } from './specs.js';
import { codeText, isInFile, publicPlanText, type TestPlan } from './tester.js';
import { bullets, line, lines, table } from './words.js';

/**
 * The AWS DevOps agent and its helpers: context.md for the branch, the security reading before review, the release
 * plan and the release notes. FlightDeck holds no AWS account, so people carry the release out; the plan's job is that
 * every step can be checked and undone. The documents are put together by code.
 */

const DEVOPS = modelOf('devops');

const ENVS = ['dev', 'uat', 'prod'] as const;

export const ReleasePlanSchema = z.object({
  summary: line(700),
  changes: z.array(z.object({ service: line(120), what: line(400), kind: z.enum(['new', 'change', 'none']), why: line(300) })).min(1, 'say what changes where it runs, or one line with kind "none"').max(20),
  settings: z.array(z.object({ name: z.string().trim().regex(/^[A-Z][A-Z0-9_]{1,80}$/, 'must be a setting name like REMINDER_DAYS'), secret: z.boolean(), why: line(300) })).max(20).default([]),
  database: z.array(z.object({ step: line(400), undo: line(400) })).max(12).default([]),
  steps: z.array(z.object({ env: z.enum(ENVS), what: line(400), who: line(120), check: line(300), undo: line(300) })).min(2).max(24),
  rollback: z.object({ when: z.array(line(300)).min(1, 'say when to roll back').max(8), how: z.array(line(300)).min(1, 'say how to roll back').max(10) }),
  watch: z.array(z.object({ what: line(200), limit: line(160), tell: line(160) })).min(1, 'needs at least one alarm').max(10),
  cost: line(600),
  risks: z.array(line(300)).max(10).default([]),
  assumptions: z.array(line(300)).max(12).default([]),
});
export type ReleasePlan = z.infer<typeof ReleasePlanSchema>;

const shapeFor = (place: RunsOn): string => `{
 "summary": "how this goes live, in two or three sentences",
 "changes": [{"service": "${RELEASE_PLACE[place].services}", "what": "...", "kind": "new | change | none", "why": "..."}],
 "settings": [{"name": "SETTING_NAME", "secret": false, "why": "what it decides"}],
 "database": [{"step": "one change that the running version survives", "undo": "how to take it back"}],
 "steps": [{"env": "${RELEASE_PLACE[place].envs}", "what": "...", "who": "role that does it", "check": "how to see that it worked", "undo": "how to take it back"}],
 "rollback": {"when": ["what must happen before you roll back, with a number"], "how": ["..."]},
 "watch": [{"what": "metric or log", "limit": "when it is too much", "tell": "who hears"}],
 "cost": "what it adds a month and why; label what you assume",
 "risks": [], "assumptions": []
}`;

const REGION = /\b(?:us|eu|ap|sa|ca|me|af|il|mx)-(?:north|south|east|west|central|northeast|northwest|southeast|southwest)-\d\b/gi;
const IN_INDIA = new Set(['ap-south-1', 'ap-south-2']);
/** "is deployed", "has been created": it has no access, so it cannot know. */
const CLAIMS = /\b(?:has|have) been (?:deployed|created|released|provisioned|applied)\b|\bI (?:have )?(?:deployed|created|ran|checked)\b/i;

export function releasePlanProblems(p: ReleasePlan, a: Pick<Analysis, 'fence'> | null, place: RunsOn = 'aws'): string[] {
  const all = JSON.stringify(p);
  const order = p.steps.map((s) => ENVS.indexOf(s.env));
  const abroad = [...new Set((all.match(REGION) ?? []).map((r) => r.toLowerCase()).filter((r) => !IN_INDIA.has(r)))];
  const { needs, strangers } = RELEASE_PLACE[place];
  const elsewhere = [...new Set(strangers ? (all.match(strangers) ?? []) : [])];
  const farAway = [...new Set(place === 'vercel' ? (all.match(VERCEL_ABROAD) ?? []) : [])];
  const touchesData = a !== null && (a.fence.new_table || a.fence.new_column);
  return [
    ...needs.filter((e) => !p.steps.some((s) => s.env === e)).map((e) => `steps: there is no step for ${e}`),
    ...(order.some((n, i) => i > 0 && n < (order[i - 1] ?? 0)) ? ['steps: they must go dev, then uat, then prod'] : []),
    ...(abroad.length ? [`${abroad.join(', ')}: TLE keeps its data in India. Use ap-south-1 or ap-south-2`] : []),
    ...(farAway.length ? [`${farAway.join(', ')}: name only Mumbai, bom1`] : []),
    ...(elsewhere.length ? [`It runs on Vercel, not on AWS: leave out ${elsewhere.join(', ')}`] : []),
    ...(p.database.length > 0 && !touchesData ? ['database: the BRD says there is no new table or column. Leave it empty'] : []),
    ...(p.database.length === 0 && touchesData ? ['database: the BRD adds a table or a column. Say how it is changed and how that is undone'] : []),
    ...(CLAIMS.test(all) ? ['It says something was done. You have no access to what runs: write what people have to do'] : []),
  ];
}

export function writeReleasePlan(
  chat: OpenWebUIClient,
  i: { analysis: Analysis | null; brd: string; architecture: string | null; stories: readonly StoryRow[]; tests: TestPlan | null; place?: RunsOn | null; shared: Shared },
): Promise<Asked<ReleasePlan>> {
  const place = i.place ?? 'aws';
  const prompt = joinPrompt([
    'REAL RUN. Job (2): write the release plan for this approved work.',
    `Reply with one JSON object only, no code fence, in this shape:\n${shapeFor(place)}`,
    RELEASE_PLACE[place].facts,
    'Use the services the project already runs on: anything new needs a reason from the architecture. Every step has a check and an undo. Production comes last, after QA accepted it on UAT. A plan for a small change is short: three to six steps.',
    fence('documents', i.stories.map((s) => `${s.ref}: ${s.title}. ${s.detail.description ?? ''}`).join('\n'), 10_000),
    fence('documents', i.architecture ?? '', 30_000),
    fence('documents', i.brd, 16_000),
    fence('documents', i.tests ? publicPlanText(i.tests) : '', 5_000),
    ...sharedBlocks(i.shared),
  ]);
  return askJson(chat, DEVOPS, prompt, ReleasePlanSchema, (p) => releasePlanProblems(p, i.analysis, place));
}

// ------------------------------------------------------------------ the document

const ENV_WORDS = { dev: 'Dev', uat: 'UAT', prod: 'Production' } as const;
const KIND = { new: 'New', change: 'Changes', none: 'Stays as it is' } as const;

/** `code`: where the approved code is, eg "tle/fees-api on GitHub". */
export function releasePlanText(p: ReleasePlan, about: { tests: TestPlan | null; code?: string; place?: RunsOn | null }): string {
  const secrets = p.settings.some((s) => s.secret);
  return [
    p.summary,
    `> ${about.code ? `The code is in ${about.code}. ` : ''}FlightDeck does not put it on a server. People carry out these steps; nothing here has been done yet.`,
    `## ${RELEASE_PLACE[about.place ?? 'aws'].heading}`,
    table(['Service', 'What', 'Kind', 'Why'], p.changes.map((c) => [c.service, c.what, KIND[c.kind], c.why])),
    '## Settings',
    p.settings.length ? table(['Name', 'Secret', 'Why'], p.settings.map((s) => [`\`${s.name}\``, s.secret ? 'Yes' : 'No', s.why])) : 'None.',
    ...(secrets ? ['Secrets go into the secret store by the person who holds them. Never into this document, Jira or the code.'] : []),
    '## Database',
    p.database.length ? table(['Change', 'Undo'], p.database.map((d) => [d.step, d.undo])) : 'No change.',
    '## Steps',
    table(['#', 'Where', 'What', 'Who', 'How to check', 'Undo'], p.steps.map((s, i) => [String(i + 1), ENV_WORDS[s.env], s.what, s.who, s.check, s.undo])),
    '## Roll back',
    `When:\n${bullets(p.rollback.when)}`,
    `How:\n${p.rollback.how.map((h, i) => `${i + 1}. ${h}`).join('\n')}`,
    ...(about.tests ? [publicPlanText(about.tests)] : []),
    '## What to watch',
    table(['What', 'Too much', 'Who hears'], p.watch.map((w) => [w.what, w.limit, w.tell])),
    '## Cost',
    p.cost,
    ...(p.risks.length ? ['## Risks', bullets(p.risks)] : []),
    ...(p.assumptions.length ? ['## Assumptions', bullets(p.assumptions)] : []),
  ].join('\n\n');
}

// ------------------------------------------------------------------ context.md, before anybody builds

const PackSchema = z.object({
  edit: z.array(z.object({ file: line(240), why: line(300) })).max(20).default([]),
  conventions: lines(10, 300),
  tables: lines(10, 300),
  others: lines(10, 300),
  keep_green: lines(10, 300),
  unknown: lines(8, 300),
});
export type ContextPack = z.output<typeof PackSchema>;

export function writeContextPack(chat: OpenWebUIClient, i: { stories: readonly StoryRow[]; spec: string; schematic: string; hasRepo: boolean; got: Gathered }): Promise<Asked<ContextPack>> {
  return askJson(chat, DEVOPS, joinPrompt([
    'REAL RUN. Job (1): write context.md for this branch: what whoever builds this must know about the code.',
    'Reply with one JSON object only, no code fence: {"edit": [{"file": "path", "why": "what changes there"}], "conventions": ["how this project does it"], "tables": ["table: the columns that matter"], "others": ["what else reads or writes the same things"], "keep_green": ["tests or behaviour that must not break"], "unknown": ["what you could not see"]}',
    i.hasRepo ? 'Look in the repository: name real paths. For a new file name the folder where such files live.' : 'No repository is connected. Name only what <memory> or your tools show, and put the rest in "unknown". Never invent a path.',
    fence('documents', i.stories.map((s) => `${s.ref}: ${s.title}. ${s.detail.description ?? ''}`).join('\n'), 8_000),
    fence('documents', i.spec, 20_000),
    fence('documents', i.schematic, 8_000),
    ...sharedBlocks(i.got),
  ]), PackSchema);
}
export const packText = (p: ContextPack, about: { id: string; repo: string | null; commit: string; fence: string }): string =>
  [
    `# context.md for ${about.id}`,
    about.repo ? `From ${about.repo} at ${about.commit.slice(0, 10)}.` : 'No repository is connected: this comes from project memory and the spec alone.',
    '## Edit', bullets(p.edit.map((e) => `\`${e.file}\`: ${e.why}`), 'Not known.'), '## Conventions', bullets(p.conventions, 'Not known.'), '## Tables', bullets(p.tables, 'None.'),
    '## Who else uses this', bullets(p.others, 'Nothing was found.'), '## Keep green', bullets(p.keep_green, 'Nothing was found.'), '## The fence', about.fence, '## Not known', bullets(p.unknown, 'Nothing.'),
  ].join('\n\n');

/** The Schematic Writer of the Context Agent: one repository on one page. */
export const writeSchematic = (chat: OpenWebUIClient, repo: string, paths: readonly string[], read: readonly CodeFile[]): Promise<Asked<string>> =>
  askText(chat, modelOf('ctx-schematic'), joinPrompt([
    'REAL RUN. Job: write repo-context.md, the one page an agent reads before it writes code here.',
    'Reply with the page in markdown only, no code fence. Sections: What it is, How it is built, Folders, Conventions, Tests, Gotchas. Only what the files show; what you could not see you leave out. Under 5,000 characters. Say in words what code does: never copy more than a name.',
    fence('documents', `Repository: ${repo}`),
    dataBlock('every file', paths.join('\n').slice(0, 30_000)),
    dataBlock('the files that say most', read.map((f) => `--- ${f.path} ---\n${f.content}`).join('\n').slice(0, 40_000)),
  ]), (reply) => reply.replace(/^```\w*\n|\n```\s*$/g, '').trim(), (s) => [...(s.length < 200 ? ['It is nearly empty.'] : []), ...(s.length > 8_000 ? ['Keep it under 5,000 characters.'] : [])]);

// ------------------------------------------------------------------ the security reading, before a person reviews

const ScanSchema = z.object({
  findings: z.array(z.object({ severity: z.enum(['critical', 'high', 'medium', 'low']), file: z.string().max(300), quote: z.string().max(1_500).default(''), problem: line(400), fix: line(400) })).max(20).default([]),
  summary: line(500),
});
export type Scan = z.output<typeof ScanSchema> & { secrets: string[]; unread: string[] };

const NOT_SHOWN = '(It could not show the exact line, so check this one yourself.)';

/** Secrets are found by plain rules, the rest by the Scan Explainer reading the change. */
export async function scanChange(chat: OpenWebUIClient, files: readonly CodeFile[], unread: OnBranch['unread'] = []): Promise<Scan> {
  const secrets = [...files.filter(holdsSecret), ...unread.filter((u) => u.secret)].map((f) => f.path);
  const closed = { secrets, unread: unread.map((u) => u.path) };
  if (files.length === 0) return { findings: [], summary: 'There was no file that could be read.', ...closed };
  const copied = (s: z.output<typeof ScanSchema>): string[] =>
    copiedFrom([s.summary, ...s.findings.flatMap((f) => [f.problem, f.fix])].join('\n'), files) ? ['summary, problem and fix are read by people who may not see the code: say it in words, without copying lines'] : [];
  const shown = (f: { quote: string; file: string }): boolean => isInFile(f.quote, f.file, files);
  const { value } = await askJson(chat, modelOf('scan-explainer'), joinPrompt([
    'REAL RUN. Job: read this change for security problems and explain them in plain words, the worst first.',
    'Reply with one JSON object only, no code fence: {"findings": [{"severity": "critical | high | medium | low", "file": "path", "quote": "the exact code, copied", "problem": "what somebody could do with it", "fix": "..."}], "summary": "one or two sentences for the reviewer"}',
    `Only what this code does or fails to do. Nothing found is a good answer. ${SECURITY_LIST}`,
    dataBlock('the change', codeText(files, 60_000)),
  ]), ScanSchema, (s) => [...s.findings.filter((f) => !shown(f)).map((f) => `${f.file.slice(0, 100)}: quote the exact code that is unsafe`), ...copied(s)],
  // Still not shown after every try: the reviewer hears of it all the same, and that nobody could point to it.
  (s) => (copied(s).length ? null : { ...s, findings: s.findings.map((f) => (shown(f) ? f : { ...f, quote: '', problem: `${f.problem} ${NOT_SHOWN}` })) }));
  return { ...value, ...closed };
}
/** What nobody should merge without a thought: serious findings, and anything that looks like a password. */
export const seriousOf = (s: Pick<Scan, 'findings' | 'secrets'>): Serious[] => [
  ...s.secrets.map((file): Serious => ({ severity: 'critical', file, problem: 'It holds something that looks like a password or a key.' })),
  ...s.findings.flatMap(({ severity, file, problem }) => (severity === 'critical' || severity === 'high' ? [{ severity, file, problem }] : [])),
];
export const scanWords = (s: Scan): string => {
  const bad = seriousOf({ ...s, secrets: [] }).length;
  return `Secrets: ${s.secrets.length ? `found in ${s.secrets.length}` : 'none'}. Security reading: ${s.findings.length === 0 ? 'nothing found' : `${bad} serious, ${s.findings.length - bad} smaller`}.${s.unread.length ? ` ${s.unread.length} changed file${s.unread.length > 1 ? 's' : ''} could not be read.` : ''}`;
};
export const scanText = (s: Scan, title: string): string =>
  [
    `# Scan summary: ${title}`, `**${scanWords(s)}**`, s.summary,
    ...(s.secrets.length ? ['## Secrets', bullets(s.secrets.map((f) => `\`${f}\` holds something that looks like a password or a key.`))] : []),
    ...(s.unread.length ? ['## Not read', `These changed too, and FlightDeck cannot show them: a key or password in them, not text, too big, or too many. **Look at them in the repository before you approve.** FlightDeck does not merge while there are any.\n\n${bullets(s.unread.map((f) => `\`${f}\``))}`] : []),
    '## Findings', s.findings.length ? table(['Severity', 'File', 'Problem', 'Fix'], s.findings.map((f) => [f.severity.toUpperCase(), `\`${f.file}\``, f.problem, f.fix])) : 'None.',
    '> Checked by FlightDeck’s own secret rules and by the Scan Explainer reading the change. Gitleaks, Semgrep and Trivy run in the project’s own pipeline, not here.',
  ].join('\n\n');

// ------------------------------------------------------------------ release notes

const NotesSchema = z.object({ headline: line(140), what: z.array(line(240)).min(1).max(6), who: line(240), how_to_start: line(300) });
export type ReleaseNotes = z.output<typeof NotesSchema>;
export const writeNotes = (chat: OpenWebUIClient, i: { title: string; needs: string }): Promise<Asked<ReleaseNotes>> =>
  askJson(chat, modelOf('release-scribe'), joinPrompt([
    'REAL RUN. Job: write the release notes for the people who will use this.',
    'Reply with one JSON object only, no code fence: {"headline": "what is new, in one line", "what": ["one thing they can do now"], "who": "who it helps", "how_to_start": "where to find it"}',
    'Plain words, no codes. Only what the needs below say.',
    fence('documents', `${i.title}\n\n${i.needs}`, 14_000),
  ]), NotesSchema);
export const notesText = (n: ReleaseNotes, plan: string): string => [`# ${n.headline}`, bullets(n.what), `**Who it helps:** ${n.who}`, `**Where to start:** ${n.how_to_start}`, '---', '# How to put it live', plan].join('\n\n');
