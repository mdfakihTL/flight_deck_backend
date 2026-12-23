import { z } from 'zod';
import { cleanText } from '../radar/contextRules.js';
import type { OpenWebUIClient } from '../radar/openWebUI.js';
import { AGREED_STANDARDS, ARCHITECT, STANDARDS, STANDARD_GROUPS, type DesignState } from './architect.js';
import { askJson, askText, fence, joinPrompt } from './askAgent.js';
import { cell } from './brd.js';
import type { Analysis } from './poa.js';

/**
 * The 19-section architecture document. The agent first writes the design facts as JSON (checked: every
 * requirement traced, every standard answered), then the prose sections in four parts from those facts.
 * The parts code can write exactly (summary, digest, decisions, traceability, compliance, next steps) are
 * written by code.
 */

const line = (max: number) => z.string().trim().min(1).max(max * 2).transform((s) => cleanText(s).text.slice(0, max));

export const FactsSchema = z.object({
  summary: line(1200),
  components: z.array(z.object({ name: line(80), does: line(300), technology: line(200) })).min(1).max(15),
  entities: z.array(z.object({ name: line(80), holds: line(300), personal_data: z.boolean(), keep_for: line(120) })).max(20).default([]),
  apis: z.array(z.object({ method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'EVENT', 'JOB']), path: line(160), who: line(120), does: line(250) })).max(30).default([]),
  integrations: z.array(z.object({ name: line(80), why: line(250) })).max(12).default([]),
  trace: z.array(z.object({ requirement: z.string(), components: z.array(z.string()).min(1), apis: z.array(z.string()).default([]), entities: z.array(z.string()).default([]) })),
  standards: z.array(z.object({ id: z.string(), status: z.enum(['met', 'exception']), how: line(400) })),
  risks: z.array(line(300)).max(12).default([]),
});
export type Facts = z.infer<typeof FactsSchema>;

export function factsProblems(f: Facts, a: Analysis): string[] {
  const names = new Set(f.components.map((c) => c.name));
  const traced = new Set(f.trace.map((t) => t.requirement));
  const answered = new Set(f.standards.map((s) => s.id));
  return [
    ...a.requirements.filter((r) => !traced.has(r.id)).map((r) => `trace: ${r.id} is not traced to a component`),
    ...f.trace.flatMap((t) => t.components.filter((c) => !names.has(c)).map((c) => `trace ${t.requirement}: "${c}" is not one of the components`)),
    ...STANDARDS.filter((s) => !answered.has(s.id)).map((s) => `standards: ${s.id} (${s.text}) has no answer`),
  ];
}

interface Part {
  headings: readonly [number, string][];
  /** Mermaid diagram types this part must hold. */
  diagrams: readonly RegExp[];
  ask: string;
}

/** Sections the agent writes, four at a time at most, each with the diagrams it owes. */
export const PARTS: readonly Part[] = [
  {
    headings: [[3, 'Overview'], [4, 'Components'], [5, 'Tech stack']],
    diagrams: [/^\s*(flowchart|graph|C4Context)/m, /^\s*(flowchart|graph|C4Container)/m],
    ask: 'Overview: the style, the module boundaries, and when to take a module out into its own service, with a context diagram and a container diagram (two separate Mermaid flowcharts). Components: a table with what each does. Tech stack: a table with every choice, the requirement or decision behind it, and the alternative considered.',
  },
  {
    headings: [[6, 'Data model'], [7, 'APIs'], [8, 'Integrations']],
    diagrams: [/^\s*erDiagram/m],
    ask: 'Data model: a Mermaid erDiagram, a table of entities with personal-data category and retention, an index table (index, columns, query it serves), and database roles. APIs: a table with method, path, who may call it, validation and rate limit. Integrations: a table with timeout, retry, circuit breaker and fallback.',
  },
  {
    headings: [[9, 'Key flows'], [10, 'Deployment'], [11, 'Security']],
    diagrams: [/^\s*sequenceDiagram/m, /^\s*(flowchart|graph)/m],
    ask: 'Key flows: two Mermaid sequenceDiagrams, each with a sentence before it. Deployment: a Mermaid flowchart of the environments and edge, the CI gates in order, RTO and RPO. Security: encryption, authorisation on every record, secrets, and how each OWASP API Top 10 risk is handled.',
  },
  {
    headings: [[12, 'DPDP Act 2023'], [13, 'Non-functional requirements'], [14, 'Operations'], [15, 'Risks']],
    diagrams: [],
    ask: 'DPDP: a personal-data inventory table (data, purpose, consent, retention), rights, residency, breach steps, and the line “This is a reading of the law, not legal advice: confirm with legal.” Non-functional requirements: a table with a number and its source for each (label any number not given as “assumption”), a load model and the path to 3 lakh concurrent users. Operations: alerts with an owner role, dashboards, runbooks. Risks: a table with likelihood, effect and what we do.',
  },
];

const FENCES = /```mermaid\s*\n([\s\S]*?)```/g;
export const mermaidBlocks = (md: string): string[] => [...md.matchAll(FENCES)].map((m) => m[1] ?? '');

/** What is missing from a part: a heading, a diagram, or a diagram that would not draw. */
export function partProblems(md: string, part: Part): string[] {
  const blocks = mermaidBlocks(md);
  const left = [...blocks];
  const missing = part.diagrams.filter((want) => {
    const at = left.findIndex((b) => want.test(b));
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  });
  return [
    ...part.headings.filter(([n, name]) => !new RegExp(`^## ${n}\\. ${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'm').test(md)).map(([n, name]) => `the heading "## ${n}. ${name}" is missing`),
    ...(missing.length ? [`${missing.length} of the ${part.diagrams.length} Mermaid diagrams are missing: put each in its own \`\`\`mermaid block`] : []),
    ...((md.match(/```/g)?.length ?? 0) % 2 === 1 ? ['a code block is not closed'] : []),
    ...(md.length < 800 ? ['it is too short to be these sections'] : []),
  ];
}

/** From the part's first heading, without a wrapping code fence or a goodbye. */
function cleanPart(reply: string, part: Part): string {
  const body = reply.replace(/^\s*```(?:markdown|md)\s*\n([\s\S]*)\n```\s*$/i, '$1');
  const start = body.search(new RegExp(`^## ${part.headings[0]?.[0]}\\.`, 'm'));
  return cleanText(start > 0 ? body.slice(start) : body).text.replace(/<\/?[a-z][^>\n]*>/gi, '');
}

export interface DocInputs {
  id: string;
  title: string;
  brd: string;
  brdVersion: number;
  version: number;
  analysis: Analysis;
  state: DesignState;
  memory: string | null;
  context: string | null;
  past: string | null;
  projects: string;
  /** What people answered, decided and commented so far. */
  caseFile: string;
  previous: string | null;
}

export interface Compliance {
  checked: number;
  met: number;
  exceptions: number;
  agreed: number;
}

export interface WrittenDoc {
  body: string;
  compliance: Compliance;
  facts: Facts;
  prompt: string;
  reply: string;
  tries: number;
}

const BY = { requirements: 'BRD or standards', default: 'House default', person: 'Interview' } as const;

const factLines = (f: Facts): string =>
  [
    f.summary,
    ...f.components.map((c) => `Component ${c.name}: ${c.does} (${c.technology})`),
    ...f.entities.map((e) => `Entity ${e.name}: ${e.holds}. Personal data: ${e.personal_data ? 'yes' : 'no'}. Kept for ${e.keep_for}`),
    ...f.apis.map((x) => `API ${x.method} ${x.path} (${x.who}): ${x.does}`),
    ...f.integrations.map((x) => `Integration ${x.name}: ${x.why}`),
    ...f.standards.map((s) => `Standard ${s.id}: ${s.status}. ${s.how}`),
    ...f.risks.map((r) => `Risk: ${r}`),
  ].join('\n');

const decisionLines = (s: DesignState): string => s.decisions.map((d) => `${d.name}: ${d.choice}. ${d.why}`).join('\n');

export function assemble(i: DocInputs, f: Facts, parts: readonly string[]): string {
  const bullet = (items: readonly string[], none: string): string => (items.length ? items.map((x) => `- ${x}`).join('\n') : none);
  const unchecked = AGREED_STANDARDS - STANDARDS.length;
  const row = new Map(f.standards.map((s) => [s.id, s]));
  return [
    `# Architecture: ${i.title}`,
    `**${i.id}** · version ${i.version} · from BRD version ${i.brdVersion} · written by the FlightDeck Architecture agent · draft until a tech lead approves it`,
    '## 1. Summary and key decisions',
    f.summary,
    bullet(i.state.decisions.filter((d) => d.choice !== 'Not relevant').map((d) => `**${d.name}:** ${d.choice} (${BY[d.by]})`), 'No decisions were needed.'),
    '## 2. Requirements digest',
    bullet([...i.state.digest, ...i.analysis.requirements.map((r) => `${r.id} (${r.priority}): ${r.text} [${r.source}]`)], ''),
    ...parts,
    '## 16. Decision log',
    '| Decision | Choice | Why | Settled by |\n|---|---|---|---|\n' + i.state.decisions.map((d) => `| ${cell(d.name)} | ${cell(d.choice)} | ${cell(d.why)} | ${d.by === 'person' ? cell(d.person ?? 'Interview') : BY[d.by]} |`).join('\n'),
    i.state.assumptions.length ? `**Assumptions**\n\n${bullet(i.state.assumptions, '')}` : '',
    '## 17. Traceability',
    '| Requirement | Components | APIs | Data |\n|---|---|---|---|\n' + f.trace.map((t) => `| ${cell(t.requirement)} | ${cell(t.components.join(', '))} | ${cell(t.apis.join(', '))} | ${cell(t.entities.join(', '))} |`).join('\n'),
    '## 18. Mandatory standards',
    `${STANDARDS.length} of TLE’s ${AGREED_STANDARDS} mandatory standards were checked. ${unchecked > 0 ? `The wording of the other ${unchecked} is not in FlightDeck yet, so this document does not say whether they are met: a tech lead must check them by hand.` : ''} “Met” means this design says how; the build still has to prove it. An exception counts only once the tech lead approves this document.`,
    ...STANDARD_GROUPS.map((g) => {
      const mine = STANDARDS.filter((s) => s.id.startsWith(`${g.id}-`));
      return `### ${g.name} (${mine.length} of ${g.agreed} checked)\n\n| Standard | Result | How, or why not |\n|---|---|---|\n${mine.map((s) => `| ${cell(s.text)} | ${row.get(s.id)?.status === 'met' ? 'Met' : 'Exception'} | ${cell(row.get(s.id)?.how ?? '')} |`).join('\n')}`;
    }),
    '## 19. Next steps',
    bullet(['A tech lead or the Head of Technology approves this version, or asks for changes.', 'FlightDeck POA splits the approved documents into stories.', ...i.state.openQuestions.map((q) => `Still open: ${q}`)], ''),
  ].filter(Boolean).join('\n\n');
}

/** Facts first, then the four parts two at a time, then the whole document. */
export async function writeArchitecture(chat: OpenWebUIClient, i: DocInputs): Promise<WrittenDoc> {
  const feedback = i.state.feedback.map((x, n) => `${n + 1}. ${x}`).join('\n');
  const inputs = [
    fence('documents', i.brd, 24_000),
    fence('case_file', `Confirmed decisions:\n${decisionLines(i.state)}\nAssumptions:\n${i.state.assumptions.join('\n')}\nWhat people said so far:\n${i.caseFile}`, 14_000),
    fence('projects', i.projects, 4_000),
    fence('memory', i.memory ?? '', 6_000),
    fence('context', i.context ?? '', 5_000),
    fence('past_requests', i.past ?? '', 4_000),
    fence('feedback', feedback, 6_000),
  ];
  const facts = await askJson(
    chat,
    ARCHITECT,
    joinPrompt([
      `REAL RUN. Job (2), step 1: the design facts${i.previous ? ', changed as <feedback> asks' : ''}.`,
      'Reply with one JSON object only, no code fence: {"summary": "...", "components": [{"name": "...", "does": "...", "technology": "..."}], "entities": [{"name": "...", "holds": "...", "personal_data": false, "keep_for": "..."}], "apis": [{"method": "GET | POST | PUT | PATCH | DELETE | EVENT | JOB", "path": "/...", "who": "role", "does": "..."}], "integrations": [{"name": "...", "why": "..."}], "trace": [{"requirement": "R1", "components": ["exact component name"], "apis": ["GET /..."], "entities": ["..."]}], "standards": [{"id": "SEC-a", "status": "met | exception", "how": "how the design meets it, or the reason it does not apply or cannot be met"}], "risks": ["..."]}',
      'Reuse what <memory> says exists. Trace every requirement. Answer every standard below, by its id; use "exception" with an honest reason when it does not fit a change this size.',
      STANDARDS.map((s) => `- ${s.id}: ${s.text}`).join('\n'),
      ...inputs,
      i.previous ? fence('documents', i.previous, 30_000) : '',
    ]),
    FactsSchema,
    (f) => factsProblems(f, i.analysis),
  );
  const writePart = (part: Part) =>
    askText(
      chat,
      ARCHITECT,
      joinPrompt([
        `REAL RUN. Job (2), step 2: write only these sections of the architecture document, in markdown, with exactly these headings: ${part.headings.map(([n, name]) => `"## ${n}. ${name}"`).join(', ')}.`,
        part.ask,
        'Use only the design facts and confirmed decisions. No other sections, no introduction, no closing words, no HTML. In Mermaid: put labels that contain punctuation in double quotes, use simple ids such as api or db, never use "end" as an id, and do not quote participant names. About 600 to 1,200 words.',
        fence('design_facts', factLines(facts.value), 24_000),
        ...inputs,
      ]),
      (reply) => cleanPart(reply, part),
      (md) => partProblems(md, part),
    );
  const [a, b] = await Promise.all([writePart(PARTS[0]!), writePart(PARTS[1]!)]);
  const [c, d] = await Promise.all([writePart(PARTS[2]!), writePart(PARTS[3]!)]);
  const answers = new Map(facts.value.standards.map((s) => [s.id, s.status]));
  const met = STANDARDS.filter((s) => answers.get(s.id) === 'met').length;
  return {
    body: assemble(i, facts.value, [a.value, b.value, c.value, d.value]),
    facts: facts.value,
    compliance: { checked: STANDARDS.length, met, exceptions: STANDARDS.length - met, agreed: AGREED_STANDARDS },
    prompt: facts.prompt,
    reply: facts.reply,
    tries: facts.tries + a.tries + b.tries + c.tries + d.tries,
  };
}
