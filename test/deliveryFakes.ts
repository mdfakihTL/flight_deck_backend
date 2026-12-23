import type { Db } from '../src/db/db.js';
import type { OpenWebUIClient } from '../src/radar/openWebUI.js';
import { DECISIONS, STANDARDS } from '../src/delivery/architect.js';
import { PARTS } from '../src/delivery/architectureDoc.js';

/** Stand-ins for the agents: good answers by default, any of them replaceable per test. */

export const ASKED = {
  title: 'Fee reminder on WhatsApp',
  text: 'Learners forget to pay their fees on time. Send a WhatsApp reminder three days before the due date, and show the team who was reminded.',
};

export const analysis = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  summary: 'Remind learners about fees on WhatsApp.',
  kind: 'change',
  problem: 'Learners forget to pay on time. Good looks like fewer late fees.',
  users: ['Learners', 'Fee team'],
  requirements: [
    { id: 'R1', text: 'Send a reminder', quote: 'Send a WhatsApp reminder three days before the due date', priority: 'must', acceptance: ['Given a fee due in 3 days When the job runs Then a reminder is sent'], exists: 'new', evidence: '' },
    { id: 'R2', text: 'Show who was reminded', quote: '', priority: 'should', acceptance: ['Given reminders were sent When I open the list Then I see who got one'], exists: 'new', evidence: '' },
  ],
  rules: ['One reminder a fee'], edge_cases: ['No phone number'], out_of_scope: ['SMS'], assumptions: ['WhatsApp is already set up'], risks: [],
  projects: [{ name: 'alumni', why: 'It holds the fees' }],
  fence: { new_table: true, new_column: false, new_repository: false, new_project: false, why: 'Reminders are stored.' },
  screens: [{ name: 'Reminders', purpose: 'See who was reminded' }],
  size: 'medium',
  same_as: [],
  questions: [],
  ...over,
});

export const blockingQuestion = { question: 'Which branches is it for?', why: 'It changes who gets one', options: ['All branches', 'Pune only'], blocking: true };

const settledAll = DECISIONS.map((d) => ({ decision: d.id, choice: 'Not relevant', why: 'A small change', by: 'default' }));
export const askOne = {
  digest: ['Learners get a message [stated]'],
  settled: settledAll.filter((s) => s.decision !== 'database'),
  round_title: 'Data',
  ask: [{ decision: 'database', question: 'Where are reminders kept?', multi: false, options: [{ label: 'Same database', description: 'It is there already', recommended: true }, { label: 'New database', description: 'More to run', recommended: false }] }],
  assumptions: ['Reminders are kept for a year'],
  open_questions: [],
};
export const askNothing = { ...askOne, settled: [], ask: [], round_title: '' };

export const facts = {
  summary: 'A daily job sends reminders.',
  components: [{ name: 'Reminder job', does: 'Sends reminders', technology: 'BullMQ' }],
  entities: [{ name: 'reminders', holds: 'Who was reminded', personal_data: true, keep_for: '1 year' }],
  apis: [{ method: 'GET', path: '/reminders', who: 'Fee team', does: 'Lists reminders' }],
  integrations: [],
  trace: ['R1', 'R2'].map((requirement) => ({ requirement, components: ['Reminder job'], apis: [], entities: ['reminders'] })),
  standards: STANDARDS.map((s, i) => ({ id: s.id, status: i === 0 ? 'exception' : 'met', how: 'As the design says' })),
  risks: [],
};

const DIAGRAM = ['flowchart LR\n  a --> b', 'flowchart TD\n  c --> d', 'erDiagram\n  FEE ||--o{ REMINDER : has', 'sequenceDiagram\n  a->>b: hi'];
/** Any part of the document, with every heading and diagram a part can ask for. */
function partReply(prompt: string): string {
  const part = PARTS.find((p) => prompt.includes(`"## ${p.headings[0]?.[0]}. `));
  const filler = 'This section says what is built and why, in enough words to be useful to the reader. '.repeat(5);
  return [...(part?.headings ?? []).map(([n, name]) => `## ${n}. ${name}\n\n${filler}`), ...DIAGRAM.map((d) => `\`\`\`mermaid\n${d}\n\`\`\``)].join('\n\n');
}

export const plan = {
  stories: [
    { id: 'S1', title: 'Send the reminder', project: 'alumni', description: 'A daily job', requirements: ['R1'], acceptance: ['Given a fee When due Then remind'], tests: ['sends one'], depends_on: [], size: 'medium' },
    { id: 'S2', title: 'Show the list', project: 'alumni', description: 'A screen', requirements: ['R2'], acceptance: ['Given reminders When opened Then listed'], tests: ['lists them'], depends_on: ['S1'], size: 'small' },
  ],
};

export const testPlan = {
  tests: [
    { id: 'T1', story: 'S1', requirement: 'R1', kind: 'acceptance', title: 'A reminder goes out', given: 'a fee due in 3 days', when: 'the job runs', then: 'one reminder is sent' },
    { id: 'T2', story: 'S1', requirement: 'R1', kind: 'negative', title: 'Paid fees stay quiet', given: 'the hidden case of a paid fee', when: 'the job runs', then: 'no reminder is sent' },
    { id: 'T3', story: 'S2', requirement: 'R2', kind: 'acceptance', title: 'The list shows them', given: 'reminders were sent', when: 'the team opens the list', then: 'each learner is there' },
    { id: 'T4', story: 'S2', requirement: 'R2', kind: 'permission', title: 'Learners cannot open it', given: 'a learner', when: 'they open the list', then: 'they are refused' },
  ],
  smoke: [{ name: 'The site answers', path: '/healthz', expect_status: 200, expect_text: 'ok' }],
  load: { paths: ['/healthz'], users: 2, seconds: 5, p95_ms: 800, max_error_rate: 0.01, why: 'A small team uses it.' },
  uat: ['Open the reminder list and check one learner'],
  not_testable: [],
};

export const releasePlan = {
  summary: 'The job goes out with the next API release.',
  changes: [{ service: 'ECS service', what: 'A new daily task', kind: 'change', why: 'It sends the reminders' }],
  settings: [{ name: 'REMINDER_DAYS', secret: false, why: 'How many days before' }],
  database: [{ step: 'Add the reminders table', undo: 'Drop it: nothing reads it yet' }],
  steps: (['dev', 'uat', 'prod'] as const).map((env) => ({ env, what: `Deploy to ${env}`, who: 'DevOps', check: 'The task runs once', undo: 'Deploy the last version' })),
  rollback: { when: ['More than 1% of reminders fail'], how: ['Deploy the last version'] },
  watch: [{ what: 'Failed reminders', limit: 'More than 1% in an hour', tell: 'The fee team' }],
  cost: 'About ₹200 a month, assumed.',
  risks: [], assumptions: [],
};

const storyIn = (prompt: string): string => /^(S\d+|[A-Z]+-\d+): /m.exec(prompt)?.[1] ?? 'S1';
/** Good code for whatever story is asked. `line` goes into the source file, so a test can put something there. */
export const codeReply = (prompt: string, line = 'return true;'): string => {
  const ref = storyIn(prompt).toLowerCase();
  return `${JSON.stringify({ summary: `Builds ${ref}.`, notes: ['Set REMINDER_DAYS'], covers: [{ criterion: 1, test: `${ref} works` }], packages: [] })}
=== FILE new src/${ref}/work.ts ===
export function work(): boolean {
  ${line}
}
=== END FILE ===
=== FILE new src/${ref}/work.test.ts ===
it('${ref} works', () => expect(work()).toBe(true));
=== END FILE ===`;
};

/** A verdict on every test in the prompt. `bad` names the ones that are not met. */
export const checkReply = (prompt: string, bad: readonly string[] = [], over: Record<string, unknown> = {}): object => ({
  results: [...prompt.matchAll(/^(T\d+) \(/gm)].map((m) => ({ test: m[1], verdict: bad.includes(m[1] ?? '') ? 'not_met' : 'met', file: `src/${storyIn(prompt).toLowerCase()}/work.ts`, quote: 'export function work(): boolean {', why: bad.includes(m[1] ?? '') ? 'A paid fee still gets a message.' : 'The code does it.' })),
  security: [], unasked: [], summary: 'Read in full.', ...over,
});

export type JobName = 'read' | 'mockup' | 'plan' | 'interview' | 'facts' | 'part' | 'testPlan' | 'releasePlan' | 'pick' | 'code' | 'check';
const NEW_JOBS: readonly [string, JobName][] = [['write the test plan', 'testPlan'], ['write the release plan', 'releasePlan'], ['choose the files to read', 'pick'], ['write the code and the unit tests', 'code'], ['check this code change', 'check']];
const jobOf = (p: string): JobName =>
  NEW_JOBS.find(([words]) => p.includes(words))?.[1] ?? oldJobOf(p);
const oldJobOf = (p: string): JobName =>
  p.includes('read this request') ? 'read' : p.includes('draw a rough mockup') ? 'mockup' : p.includes('split the approved') ? 'plan' : p.includes('design interview') ? 'interview' : p.includes('the design facts.') || p.includes('the design facts,') ? 'facts' : 'part';

export type Reply = string | object | ((prompt: string, n: number) => string | object | Promise<string | object>);

export interface FakeChat extends OpenWebUIClient {
  prompts: { job: JobName; model: string; prompt: string }[];
  /** Replaces one job's answer from now on. */
  set: (job: JobName, reply: Reply) => void;
}

export function fakeChat(over: Partial<Record<JobName, Reply>> = {}): FakeChat {
  const replies: Record<JobName, Reply> = {
    read: analysis(),
    mockup: `<!DOCTYPE html><html><head><title>x</title></head><body><script>alert(1)</script><h1>Reminders</h1>${'<p onclick="x()">Row</p>'.repeat(30)}</body></html>`,
    plan,
    interview: (_p, n) => (n === 1 ? askOne : askNothing),
    facts,
    part: partReply,
    testPlan,
    // As the real one does: it corrects itself when Flight Control says the BRD needs no database change.
    releasePlan: (p) => (p.includes('Leave it empty') ? { ...releasePlan, database: [] } : releasePlan),
    pick: { files: [] },
    code: (p) => codeReply(p),
    check: (p) => checkReply(p),
    ...over,
  };
  const prompts: FakeChat['prompts'] = [];
  return {
    prompts,
    set: (job, reply) => {
      replies[job] = reply;
    },
    listModels: async () => ['flightdeck-poa', 'flightdeck-architect', 'flightdeck-tester', 'flightdeck-devops'],
    chat: async (model, prompt) => {
      const job = jobOf(prompt);
      prompts.push({ job, model, prompt });
      const r = replies[job];
      const out = typeof r === 'function' ? await r(prompt, prompts.filter((x) => x.job === job).length) : r;
      return typeof out === 'string' ? out : JSON.stringify(out);
    },
  };
}

/** No requests, no Jira links, and the next request is REQ-1001 again. */
export const clearRequests = (db: Db): Promise<void> =>
  db.exec('TRUNCATE delivery_requests, jira_people, jira_sync CASCADE; ALTER SEQUENCE delivery_request_no RESTART WITH 1001;');
