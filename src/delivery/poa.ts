import { z } from 'zod';
import { cleanText } from '../radar/contextRules.js';
import type { OpenWebUIClient } from '../radar/openWebUI.js';
import { askJson, askText, dataBlock, fence, joinPrompt, MAX_PROMPT, type Asked } from './askAgent.js';
import { dressMockup } from './lookPage.js';
import { lookProblems, lookText, MAX_MARKUP, screenKeys, type ChosenLook } from './looks.js';
import { cleanHtml } from './mockupHtml.js';
import { sharedBlocks, type Shared } from './shared.js';

/**
 * The POA agent's three jobs: read a request into checked requirements, sketch its screens, and split
 * approved documents into stories. The model proposes; the checks here decide. The BRD itself is written
 * by code from the checked answer (brd.ts), so it always has every section.
 */

export const POA = 'flightdeck-poa';

const line = (max: number) => z.string().trim().min(1).max(max * 2).transform((s) => cleanText(s).text.slice(0, max));
const lines = (maxItems: number, max = 400) => z.array(line(max)).max(maxItems).default([]);

export const RequirementSchema = z.object({
  id: z.string().regex(/^R\d{1,2}$/, 'must look like R1'),
  text: line(500),
  /** The exact words of the request it comes from; empty when the agent worked it out. */
  quote: z.string().max(1200).default(''),
  priority: z.enum(['must', 'should', 'could']),
  acceptance: z.array(line(500)).min(1, 'needs at least one acceptance criterion').max(8),
  exists: z.enum(['exists', 'partial', 'new', 'unknown']).default('unknown'),
  evidence: z.string().max(600).default(''),
});

export const AnalysisSchema = z.object({
  summary: line(700),
  kind: z.enum(['change', 'bug', 'new_app', 'question']),
  problem: line(1200),
  users: lines(8, 200),
  requirements: z.array(RequirementSchema).min(1, 'needs at least one requirement').max(20),
  rules: lines(15),
  edge_cases: lines(15),
  out_of_scope: lines(12),
  assumptions: lines(12),
  risks: lines(12),
  projects: z.array(z.object({ name: line(100), why: line(300) })).max(8).default([]),
  fence: z.object({ new_table: z.boolean(), new_column: z.boolean(), new_repository: z.boolean(), new_project: z.boolean(), why: z.string().max(600).default('') }),
  /** Only for a new project: short, small letters and dashes. */
  new_project_name: z.string().max(80).default(''),
  /** `today`: the screen TLE already has that this changes, as <screens> names it. Empty for a new one, and then `like` is the one to take its look from. */
  screens: z.array(z.object({ name: line(100), purpose: line(300), today: z.string().trim().max(270).default(''), like: z.string().trim().max(270).default('') })).max(6).default([]),
  size: z.enum(['small', 'medium', 'large']),
  same_as: z.array(z.string().regex(/^REQ-\d{1,9}$/)).max(4).default([]),
  questions: z.array(z.object({ question: line(500), why: line(400), options: z.array(line(160)).max(5).default([]), blocking: z.boolean() })).max(6).default([]),
});

type RawAnalysis = z.infer<typeof AnalysisSchema>;
export type Requirement = RawAnalysis['requirements'][number] & {
  /** stated: its quote is in the person's own words. inferred: the agent worked it out. */
  source: 'stated' | 'inferred';
};
export type Analysis = Omit<RawAnalysis, 'requirements'> & { requirements: Requirement[]; memoryChecked: boolean };

const ANALYSIS_SHAPE = `{
 "summary": "one or two sentences",
 "kind": "change | bug | new_app | question",
 "problem": "what is wrong today and what good looks like",
 "users": ["who it is for"],
 "requirements": [{"id": "R1", "text": "one need", "quote": "the exact words from <request> or an answer, copied character for character, or empty if you worked it out", "priority": "must | should | could", "acceptance": ["Given ... When ... Then ..."], "exists": "exists | partial | new | unknown", "evidence": "what <memory> says, or empty"}],
 "rules": ["business rule"], "edge_cases": [], "out_of_scope": [], "assumptions": [], "risks": [],
 "projects": [{"name": "project it touches", "why": "reason"}],
 "fence": {"new_table": false, "new_column": false, "new_repository": false, "new_project": false, "why": "reason"},
 "new_project_name": "only when this needs an application or a repository of its own: a short name like visitor-log, else empty",
 "screens": [{"name": "screen that is new or changes", "purpose": "what it is for", "today": "library /books if <screens> has the screen this changes: its application and path, copied; else empty", "like": "only for a new screen: the one in <screens> for the same people that is most like it, copied; else empty"}],
 "size": "small | medium | large",
 "same_as": ["REQ-1001 if a past request already asked for this"],
 "questions": [{"question": "...", "why": "what changes with the answer", "options": ["likely answer"], "blocking": true}]
}`;

/** Letters and digits only, so line breaks, quotes and look-alike brackets never decide whether words match. */
const bare = (s: string): string => s.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** The quote is really in the text. Shorter than 3 words proves nothing. */
export function isQuoted(quote: string, source: string): boolean {
  const q = bare(quote);
  return q.split(' ').length >= 3 && ` ${bare(source)} `.includes(` ${q} `);
}

export function analysisProblems(a: RawAnalysis, source: string, lastRound: boolean, screens = ''): string[] {
  const ids = a.requirements.map((r) => r.id);
  const known = screenKeys(screens);
  return [
    ...a.screens.flatMap((s) => [s.today, s.like]).filter((x) => x && !known.has(x)).map((x) => `screens: "${x}" is not in <screens>. Copy the application and path from there, or leave it empty`),
    ...(new Set(ids).size !== ids.length ? ['requirements: every id must be different'] : []),
    ...a.requirements.filter((r) => r.quote.trim() && !isQuoted(r.quote, source)).map((r) => `${r.id}: its quote is not in the request. Copy the exact words, or leave the quote empty`),
    ...(a.requirements.every((r) => !r.quote.trim()) ? ['requirements: at least one must quote the request'] : []),
    ...a.requirements.flatMap((r) => r.acceptance.filter((c) => !/\bgiven\b[\s\S]*\bwhen\b[\s\S]*\bthen\b/i.test(c)).slice(0, 1).map(() => `${r.id}: write each acceptance criterion as Given ... When ... Then ...`)),
    ...(lastRound && a.questions.some((q) => q.blocking) ? ['questions: no more blocking questions; record what is still unknown as assumptions'] : []),
  ];
}

export interface ReadInputs {
  title: string;
  /** The person's words. */
  source: string;
  /** What the person who asked, or a reviewer, answered since: their words too. */
  answers: string;
  /** Questions already answered, decisions and comments: the case file. */
  caseFile: string;
  memory: string | null;
  context: string | null;
  past: string | null;
  /** The projects FlightDeck knows, and where the code of each lives. */
  projects: string;
  /** The screens of the applications whose look FlightDeck has (looks.ts). */
  screens?: string;
  /** What a reviewer asked to change, with the last BRD. */
  feedback?: string;
  previous?: string;
  lastRound: boolean;
}

export async function readRequest(chat: OpenWebUIClient, i: ReadInputs): Promise<Asked<Analysis>> {
  const prompt = joinPrompt([
    `REAL RUN. Job (1): read this request${i.feedback ? ' again and fix what the reviewer asked for' : ''}.`,
    `Reply with one JSON object only, no code fence, in this shape:\n${ANALYSIS_SHAPE}`,
    [
      'Ask a question only if its answer changes what gets built, and mark it blocking only if a BRD cannot be written without it. At most 4 questions. Never ask what the request, the case file or the context already answers.',
      i.memory ? 'Judge "exists" from <memory> alone and quote it in "evidence". An unconfirmed line there is a lead, not a fact: use "partial" or "unknown" for it.' : 'There is no project memory for this request: set "exists" to "unknown" and leave "evidence" empty.',
      'List a screen only if a person will see something new or changed.',
      i.screens ? 'When that is a screen in <screens>, or a part of one, name it in "today": the mockup starts from it. Pick the screen the person who asked would open. For a new screen in one of those applications leave "today" empty and name in "like" the screen it should resemble: same menu, same kind of page.' : '',
      'Set new_project (and kind "new_app") only when this is an application of its own, not a part of one TLE has. When it is about a project in <projects>, put that exact name in "projects". Do not ask where the code of a new project should live: FlightDeck asks that itself.',
      i.lastRound ? 'You have asked enough: no blocking questions now. Record what is still open as assumptions.' : '',
    ].filter(Boolean).join(' '),
    fence('request', `${i.title}\n\n${i.source}`, 45_000),
    fence('case_file', i.caseFile, 12_000),
    fence('projects', i.projects, 4_000),
    fence('screens', i.screens ?? '', 9_000),
    fence('memory', i.memory ?? '', 6_000),
    fence('context', i.context ?? '', 6_000),
    fence('past_requests', i.past ?? '', 5_000),
    i.feedback ? fence('documents', i.previous ?? '', 12_000) : '',
    fence('feedback', i.feedback ?? '', 6_000),
  ]);
  // A comment is read, but it is not the request: only what was asked, answered or sent back can be quoted as "stated".
  const source = `${i.title}\n${i.source}\n${i.answers}\n${i.feedback ?? ''}`;
  const got = await askJson(chat, POA, prompt, AnalysisSchema, (a) => analysisProblems(a, source, i.lastRound, i.screens));
  const requirements: Requirement[] = got.value.requirements.map((r) => ({
    ...r,
    source: r.quote.trim() ? 'stated' : 'inferred',
    // Without project memory there is nothing to back "it already exists".
    ...(i.memory ? {} : { exists: 'unknown' as const, evidence: '' }),
  }));
  return { ...got, value: { ...got.value, requirements, memoryChecked: i.memory !== null } };
}

/** Breaking the fence, or a big change, needs an architecture before anyone builds. */
export const needsDesign = (a: Pick<Analysis, 'fence' | 'size' | 'kind'>): boolean =>
  a.fence.new_table || a.fence.new_column || a.fence.new_repository || a.fence.new_project || a.size === 'large' || a.kind === 'new_app';

// ------------------------------------------------------------------ mockup

const SAMPLES = 'Use only fields the requirements name or the screen already shows; made-up sample rows must be obvious examples, never like a real person or company: Sample Person A, Sample Company B.';
const PLAIN = `Inline CSS in one <style>. No script, no links, no images, no outside fonts. Show each screen one under the other with its name above it, with its normal state, and its empty and error state as small panels. It must read well on a phone. ${SAMPLES} Under 14,000 characters.`;

/** How to draw on a real screen: its own markup and classes, and only what is asked made different. */
const onScreen = (c: ChosenLook): string => [
  c.changed.length
    ? `This changes a screen TLE already has: ${c.look.app} ${c.changed.join(' and ')}. The block screen_today is its markup as it is now. Draw that screen as people know it, with its menu, header, tabs, cards, labels and buttons in their places, and change only what the requirements ask.`
    : `This is a new screen in an application TLE already has: ${c.look.app}. The block screen_today is the markup of another of its screens (${c.screens.map((s) => s.path).join(', ')}). Keep its menu, header, cards and buttons, so the new screen looks like it belongs there.`,
  'The markup is JSX without its logic. Write what a browser would show: plain HTML with class (not className) and the exact class names from it, components written out, conditions decided, lists repeated 3 or 4 times, a name in braces replaced by sample text. Where a component adds classes to its own with cn(), the later class wins: leave out the one it replaces. An icon <Star className="w-4 h-4" /> becomes <i data-icon="Star" class="w-4 h-4"></i>. For a picture of a person write their initials.',
  'Write no <style>, script, link or image: FlightDeck adds the application\'s own stylesheet, so a class that is not in the markup has no effect.',
  'Around the screens use these: <h2 class="fd-name"> for a screen\'s name, <p class="fd-note"> for a line of explanation, <section class="fd-screen"> around each whole screen, <div class="fd-states"> around two small panels that show only the changed part when it is empty and when it fails, each in a <div class="fd-state"> that starts with an fd-note saying which of the two it is. New labels are short enough to fit where they stand, also on a phone. Add fd-new to the new or changed part itself, not to the row around it, and say once in an fd-note that a dashed line marks what is new. The reader is not technical: never write a class name or a path in the text. Add fd-desktop to a side menu, so a phone does not show it.',
  `${SAMPLES} Under 26,000 characters: shorten what does not change, for example a long menu, but never the part that does.`,
].join('\n');

/** With a look, on the real screen and checked against its stylesheet. Without one, a plain sketch. */
export function drawMockup(chat: OpenWebUIClient, a: Analysis, title: string, feedback: string, chosen: ChosenLook | null): Promise<Asked<string>> {
  const asked = joinPrompt([
    'REAL RUN. Job (2): draw a rough mockup of the screens below, so a business reader sees the thing before it is built.',
    `Reply with one complete HTML page only, starting with <!DOCTYPE html>, no code fence. ${chosen ? onScreen(chosen) : PLAIN}`,
    fence('request', [title, a.summary, ...a.screens.map((s) => `Screen: ${s.name}. ${s.purpose}`)].join('\n')),
    fence('documents', a.requirements.map((r) => `${r.id} (${r.priority}): ${r.text}\n${r.acceptance.map((c) => `  - ${c}`).join('\n')}`).join('\n')),
    fence('feedback', feedback, 6_000),
  ]);
  // The markup gets what a long BRD leaves, so it never ends in the middle of a file.
  const room = Math.min(MAX_MARKUP, MAX_PROMPT - asked.length - 1_500);
  const prompt = joinPrompt([asked, chosen ? dataBlock('screen_today', lookText(chosen, room)) : '']);
  if (chosen) return askText(chat, POA, prompt, (reply) => dressMockup(reply, chosen.look), (page) => lookProblems(page, chosen.look));
  return askText(chat, POA, prompt, cleanHtml, (html) => (html === '' ? ['It was not a complete HTML page from <!DOCTYPE html> to </html>.'] : []));
}

// ------------------------------------------------------------------ stories

const StorySchema = z.object({
  id: z.string().regex(/^S\d{1,2}$/, 'must look like S1'),
  title: line(160),
  project: z.string().max(100).default(''),
  description: line(1500),
  requirements: z.array(z.string()).min(1, 'must trace to at least one requirement').max(12),
  acceptance: z.array(line(500)).min(1).max(8),
  tests: lines(10, 300),
  depends_on: z.array(z.string()).max(8).default([]),
  size: z.enum(['small', 'medium', 'large']),
});
export const PlanSchema = z.object({ stories: z.array(StorySchema).min(1).max(15) });
export type Plan = z.infer<typeof PlanSchema>;

/** Stories in an order that respects what each waits for; null when they wait for each other in a circle. */
export function buildOrder(stories: readonly { id: string; depends_on: readonly string[] }[]): string[] | null {
  const done: string[] = [];
  let left = [...stories];
  while (left.length > 0) {
    const ready = left.filter((s) => s.depends_on.every((d) => done.includes(d)));
    if (ready.length === 0) return null;
    done.push(...ready.map((s) => s.id));
    left = left.filter((s) => !ready.includes(s));
  }
  return done;
}

export function planProblems(p: Plan, a: Analysis): string[] {
  const ids = new Set(p.stories.map((s) => s.id));
  const known = new Set(a.requirements.map((r) => r.id));
  const covered = new Set(p.stories.flatMap((s) => s.requirements));
  const unknownDeps = p.stories.flatMap((s) => s.depends_on.filter((d) => !ids.has(d) || d === s.id).map((d) => `${s.id}: depends on ${d}, which is not another story here`));
  return [
    ...(ids.size !== p.stories.length ? ['stories: every id must be different'] : []),
    ...p.stories.flatMap((s) => s.requirements.filter((r) => !known.has(r)).map((r) => `${s.id}: ${r} is not a requirement in the BRD`)),
    ...unknownDeps,
    ...(unknownDeps.length === 0 && buildOrder(p.stories) === null ? ['stories: some wait for each other in a circle'] : []),
    ...a.requirements.filter((r) => r.priority !== 'could' && r.exists !== 'exists' && !covered.has(r.id)).map((r) => `${r.id} (${r.priority}) has no story`),
  ];
}

export function splitIntoStories(chat: OpenWebUIClient, a: Analysis, docs: { brd: string; architecture: string | null }, shared: Shared): Promise<Asked<Plan>> {
  const prompt = joinPrompt([
    'REAL RUN. Job (3): split the approved documents into stories.',
    'Reply with one JSON object only, no code fence: {"stories": [{"id": "S1", "title": "starts with a verb", "project": "which project", "description": "what to build and how it fits the design", "requirements": ["R1"], "acceptance": ["Given ... When ... Then ..."], "tests": ["test to write first"], "depends_on": ["S2"], "size": "small | medium | large"}]}',
    'Each story is finished by one developer in at most three days and belongs to one project. Cover every must and should requirement that does not already exist. Use as few stories as the work needs: a small change is one story. depends_on only when a story truly cannot start before another ends.',
    fence('documents', docs.brd, 26_000),
    fence('documents', docs.architecture ?? '', 40_000),
    ...sharedBlocks(shared, 5_000),
  ]);
  return askJson(chat, POA, prompt, PlanSchema, (p) => planProblems(p, a));
}
