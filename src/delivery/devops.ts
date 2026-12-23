import { z } from 'zod';
import { cleanText } from '../radar/contextRules.js';
import type { OpenWebUIClient } from '../radar/openWebUI.js';
import { askJson, fence, joinPrompt, type Asked } from './askAgent.js';
import type { StoryRow } from './deliveryRepo.js';
import type { Analysis } from './poa.js';
import { sharedBlocks, type Shared } from './shared.js';
import { publicPlanText, type TestPlan } from './tester.js';

/**
 * The AWS DevOps agent. It plans how approved work goes live. FlightDeck holds no AWS account, so people carry
 * the steps out; the plan's job is that every step can be checked and undone. The document is written by code.
 */

export const DEVOPS = 'flightdeck-devops';

const line = (max: number) => z.string().trim().min(1).max(max * 2).transform((s) => cleanText(s).text.slice(0, max));
const ENVS = ['dev', 'uat', 'prod'] as const;

export const ReleasePlanSchema = z.object({
  summary: line(700),
  changes: z.array(z.object({ service: line(120), what: line(400), kind: z.enum(['new', 'change', 'none']), why: line(300) })).min(1, 'say what changes in AWS, or one line with kind "none"').max(20),
  settings: z.array(z.object({ name: z.string().trim().regex(/^[A-Z][A-Z0-9_]{1,80}$/, 'must be a setting name like REMINDER_DAYS'), secret: z.boolean(), why: line(300) })).max(20).default([]),
  database: z.array(z.object({ step: line(400), undo: line(400) })).max(12).default([]),
  steps: z.array(z.object({ env: z.enum(ENVS), what: line(400), who: line(120), check: line(300), undo: line(300) })).min(3).max(24),
  rollback: z.object({ when: z.array(line(300)).min(1, 'say when to roll back').max(8), how: z.array(line(300)).min(1, 'say how to roll back').max(10) }),
  watch: z.array(z.object({ what: line(200), limit: line(160), tell: line(160) })).min(1, 'needs at least one alarm').max(10),
  cost: line(600),
  risks: z.array(line(300)).max(10).default([]),
  assumptions: z.array(line(300)).max(12).default([]),
});
export type ReleasePlan = z.infer<typeof ReleasePlanSchema>;

const SHAPE = `{
 "summary": "how this goes live, in two or three sentences",
 "changes": [{"service": "ECS service, RDS, S3, SQS ...", "what": "...", "kind": "new | change | none", "why": "..."}],
 "settings": [{"name": "SETTING_NAME", "secret": false, "why": "what it decides"}],
 "database": [{"step": "one change that the running version survives", "undo": "how to take it back"}],
 "steps": [{"env": "dev | uat | prod", "what": "...", "who": "role that does it", "check": "how to see that it worked", "undo": "how to take it back"}],
 "rollback": {"when": ["what must happen before you roll back, with a number"], "how": ["..."]},
 "watch": [{"what": "metric or log", "limit": "when it is too much", "tell": "who hears"}],
 "cost": "what it adds a month and why; label what you assume",
 "risks": [], "assumptions": []
}`;

const REGION = /\b(?:us|eu|ap|sa|ca|me|af|il|mx)-(?:north|south|east|west|central|northeast|northwest|southeast|southwest)-\d\b/gi;
const IN_INDIA = new Set(['ap-south-1', 'ap-south-2']);
/** "is deployed", "has been created": it has no access, so it cannot know. */
const CLAIMS = /\b(?:has|have) been (?:deployed|created|released|provisioned|applied)\b|\bI (?:have )?(?:deployed|created|ran|checked)\b/i;

export function releasePlanProblems(p: ReleasePlan, a: Analysis): string[] {
  const all = JSON.stringify(p);
  const order = p.steps.map((s) => ENVS.indexOf(s.env));
  const abroad = [...new Set((all.match(REGION) ?? []).map((r) => r.toLowerCase()).filter((r) => !IN_INDIA.has(r)))];
  const touchesData = a.fence.new_table || a.fence.new_column;
  return [
    ...ENVS.filter((e) => !p.steps.some((s) => s.env === e)).map((e) => `steps: there is no step for ${e}`),
    ...(order.some((n, i) => i > 0 && n < (order[i - 1] ?? 0)) ? ['steps: they must go dev, then uat, then prod'] : []),
    ...(abroad.length ? [`${abroad.join(', ')}: TLE keeps its data in India. Use ap-south-1 or ap-south-2`] : []),
    ...(p.database.length > 0 && !touchesData ? ['database: the BRD says there is no new table or column. Leave it empty'] : []),
    ...(p.database.length === 0 && touchesData ? ['database: the BRD adds a table or a column. Say how it is changed and how that is undone'] : []),
    ...(CLAIMS.test(all) ? ['It says something was done. You have no access to AWS: write what people have to do'] : []),
  ];
}

export function writeReleasePlan(
  chat: OpenWebUIClient,
  i: { analysis: Analysis; brd: string; architecture: string | null; stories: readonly StoryRow[]; tests: TestPlan | null; shared: Shared },
): Promise<Asked<ReleasePlan>> {
  const prompt = joinPrompt([
    'REAL RUN. Job: write the release plan for this approved work.',
    `Reply with one JSON object only, no code fence, in this shape:\n${SHAPE}`,
    'Use the services the project already runs on: anything new needs a reason from the architecture. Every step has a check and an undo. Production comes last, after QA accepted it on UAT. A plan for a small change is short: three to six steps.',
    fence('documents', i.stories.map((s) => `${s.ref}: ${s.title}. ${s.detail.description ?? ''}`).join('\n'), 10_000),
    fence('documents', i.architecture ?? '', 30_000),
    fence('documents', i.brd, 16_000),
    fence('documents', i.tests ? publicPlanText(i.tests) : '', 5_000),
    ...sharedBlocks(i.shared),
  ]);
  return askJson(chat, DEVOPS, prompt, ReleasePlanSchema, (p) => releasePlanProblems(p, i.analysis));
}

// ------------------------------------------------------------------ the document

const cell = (s: string): string => s.replace(/\|/g, '/').replace(/\s*\n\s*/g, ' ');
const table = (head: readonly string[], rows: readonly (readonly string[])[]): string => [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`)].join('\n');
const list = (xs: readonly string[]): string => xs.map((x) => `- ${x}`).join('\n');
const ENV_WORDS = { dev: 'Dev', uat: 'UAT', prod: 'Production' } as const;
const KIND = { new: 'New', change: 'Changes', none: 'Stays as it is' } as const;

/** The branch a story is built on. By rule, so everybody and every agent uses the same one. */
export const branchOf = (requestId: string, ref: string): string => `feature/${requestId}-${ref}`;

export function releasePlanText(p: ReleasePlan, about: { id: string; title: string; version: number; stories: readonly StoryRow[]; tests: TestPlan | null }): string {
  const secrets = p.settings.some((s) => s.secret);
  return [
    `# Release plan: ${about.title}`,
    `${about.id}, version ${about.version}. ${p.summary}`,
    '> FlightDeck has no access to AWS. People carry out these steps; nothing here has been done yet.',
    '## What changes in AWS',
    table(['Service', 'What', 'Kind', 'Why'], p.changes.map((c) => [c.service, c.what, KIND[c.kind], c.why])),
    '## Branches',
    table(['Story', 'Branch'], about.stories.map((s) => [`${s.ref}: ${s.title}`, `\`${branchOf(about.id, s.ref)}\``])),
    '## Settings',
    p.settings.length ? table(['Name', 'Secret', 'Why'], p.settings.map((s) => [`\`${s.name}\``, s.secret ? 'Yes' : 'No', s.why])) : 'None.',
    ...(secrets ? ['Secrets go into the secret store by the person who holds them. Never into this document, Jira or the code.'] : []),
    '## Database',
    p.database.length ? table(['Change', 'Undo'], p.database.map((d) => [d.step, d.undo])) : 'No change.',
    '## Steps',
    table(['#', 'Where', 'What', 'Who', 'How to check', 'Undo'], p.steps.map((s, i) => [String(i + 1), ENV_WORDS[s.env], s.what, s.who, s.check, s.undo])),
    '## Roll back',
    `When:\n${list(p.rollback.when)}`,
    `How:\n${p.rollback.how.map((h, i) => `${i + 1}. ${h}`).join('\n')}`,
    ...(about.tests ? [publicPlanText(about.tests)] : []),
    '## What to watch',
    table(['What', 'Too much', 'Who hears'], p.watch.map((w) => [w.what, w.limit, w.tell])),
    '## Cost',
    p.cost,
    ...(p.risks.length ? ['## Risks', list(p.risks)] : []),
    ...(p.assumptions.length ? ['## Assumptions', list(p.assumptions)] : []),
  ].join('\n\n');
}
