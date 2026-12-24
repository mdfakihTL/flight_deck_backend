import { z } from 'zod';
import type { OpenWebUIClient } from '../radar/openWebUI.js';
import { askJson, fence, joinPrompt, type Asked } from './askAgent.js';
import { modelOf } from './deliveryRules.js';
import type { Gathered } from './gather.js';
import { sharedBlocks } from './shared.js';
import { bullets, line, lines, maybe } from './words.js';

/** The Bug Reproducer. It has no running site to click through, so it traces the bug in the code and says so. */

const BugSchema = z.object({
  title: line(120),
  project: maybe(100),
  steps: z.array(line(300)).min(1).max(10),
  expected: line(500),
  actual: line(500),
  traced: z.enum(['found', 'likely', 'not_found']),
  cause: line(700),
  evidence: lines(8, 300),
  acceptance: z.array(line(500)).min(1).max(6),
});
export type BugReport = z.output<typeof BugSchema>;

export function traceBug(chat: OpenWebUIClient, title: string, text: string, got: Gathered): Promise<Asked<BugReport>> {
  const prompt = joinPrompt([
    'REAL RUN. Job: write the bug report, and trace the bug in the code.',
    'Reply with one JSON object only, no code fence: {"title": "...", "project": "the application it is in, by its name in <memory> or <projects>, or empty", "steps": ["one step to see it"], "expected": "...", "actual": "...", "traced": "found | likely | not_found", "cause": "in plain words, where it goes wrong and why; or what you could not find out", "evidence": ["what a tool or <memory> showed: a route, a function, a table"], "acceptance": ["Given ... When ... Then ... it works again"]}',
    'You cannot open the application. Work out the steps from what the person wrote and use your tools to follow them through the code. "found" only when you saw the code that causes it; "likely" when it fits and you could not see all of it.',
    fence('request', `${title}\n\n${text}`, 30_000),
    ...sharedBlocks(got, 6_000),
  ]);
  return askJson(chat, modelOf('bug-repro'), prompt, BugSchema, (b) => (b.traced === 'found' && b.evidence.length === 0 ? ['evidence: "found" needs what you saw. Else say "likely"'] : []));
}

const TRACED = { found: 'Traced to its cause in the code', likely: 'A likely cause was found in the code', not_found: 'The cause was not found in the code' } as const;
export const tracedWords = (b: BugReport): string => `${TRACED[b.traced]}. It was read, not run.`;
export const bugText = (b: BugReport): string =>
  [
    `# Bug: ${b.title}`, `**${tracedWords(b)}**`, '## Steps', b.steps.map((s, i) => `${i + 1}. ${s}`).join('\n'), '## Expected', b.expected, '## What happens', b.actual, '## Cause', b.cause,
    '## Evidence', bullets(b.evidence, 'None: the project’s code could not be read for this.'), '## It is fixed when', bullets(b.acceptance),
  ].join('\n\n');
