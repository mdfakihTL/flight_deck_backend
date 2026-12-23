import type { Queryable } from '../db/db.js';
import { afterStep, ARCHITECT, designOf, nextRound, READBACK, roundQuestions, sameDecisions, type DesignState } from './architect.js';
import { writeArchitecture } from './architectureDoc.js';
import { answerWords, writeBrd } from './brd.js';
import { insertDoc, insertRound, insertStory, latestDoc, listStories, patchRequest, type DocRow, type NewQuestion, type QuestionRow, type RequestRow } from './deliveryRepo.js';
import { MAX_CLARIFY_ROUNDS, type Stage } from './deliveryRules.js';
import { DEVOPS, releasePlanText, writeReleasePlan } from './devops.js';
import { FREE, newest, say, type Job, type JobInput, type JobOutput } from './jobTools.js';
import { lookFor, screenList, type ChosenLook } from './looks.js';
import { dropUnmade, findProject, knownProjects, type ProjectRow } from './projectRepo.js';
import { homeQuestion, homeWords, isNewProject, newProjectName, projectNamed } from './projects.js';
import { buildOrder, drawMockup, POA, readRequest, splitIntoStories, type Analysis } from './poa.js';
import { allThere, isStopQuestion, repeats, sameQuestion, thereQuestion } from './similar.js';
import { approvedArchitecture, storyJob, testPlanOf } from './storyJobs.js';
import { TESTER, testPlanText, writeTestPlan } from './tester.js';

/**
 * The agents' jobs, one per agent stage. A job asks the agent (slow, outside any transaction) and gives back
 * what to change. The runner applies that only if the request is still where the job left it (engine.ts).
 */

/** The words of the person's answers, for checking that a quote really was said. */
const answersOf = (questions: readonly QuestionRow[]): string => questions.map((q) => answerWords(q)).filter(Boolean).join('\n');
const brdNotes = (docs: readonly DocRow[]): string[] =>
  docs.filter((d) => d.kind === 'brd' && d.status === 'changes_requested' && d.note).sort((a, b) => a.version - b.version).map((d) => `Version ${d.version}, ${d.decided_by ?? 'a person'}: ${d.note}`);

// ------------------------------------------------------------------ analyse

/** Asked before, or there already: a person says whether to go on, once. */
function stopQuestion(id: string, a: Analysis, got: JobInput['got']): NewQuestion | null {
  if (got.questions.some((q) => isStopQuestion(q.decision))) return null;
  const earlier = repeats(id, a, got.pastRequests, got.alike);
  if (earlier) return sameQuestion(earlier);
  return allThere(a) ? thereQuestion(a) : null;
}

async function askWhetherToStop(tx: Queryable, r: RequestRow, a: Analysis, q: NewQuestion): Promise<void> {
  const round = await insertRound(tx, r.id, 'clarify', 'question', 'Before POA goes on', [q]);
  await patchRequest(tx, r.id, { ...FREE, analysis: a, stage: 'clarify' });
  await say(tx, r, POA, { kind: 'asked', from: 'analyse', to: 'clarify', data: { round, questions: [q.question], stop: q.decision }, text: `Stopped to ask: ${q.question}` });
}

/**
 * The project this request is about, as POA reads it now. What it had stays while that is still so: the one it
 * started, once made or while it is still a new project, or another one while POA still names it. `dropped` is the
 * project it had started and turned out not to need.
 */
async function projectOf(db: Queryable, r: RequestRow, a: Analysis): Promise<{ about: ProjectRow | null; dropped: ProjectRow | null }> {
  const had = await findProject(db, r.project_id);
  const started = had?.first_request === r.id;
  if (had && started && (had.repo !== null || isNewProject(a))) return { about: had, dropped: null };
  const named = projectNamed(a, (await knownProjects(db)).filter((p) => !(started && p.id === had?.id)));
  return { about: named, dropped: had && started ? had : null };
}

/** What the mockup was drawn from, so nobody takes a sketch for the application's own look. */
const mockupWords = (c: ChosenLook | null, a: Analysis): string => {
  if (c?.changed.length) return `mockup drawn on the ${c.look.app} screen as it is today (${c.changed.join(', ')})`;
  if (c) return `mockup in the look of ${c.look.app}`;
  return isNewProject(a) ? 'mockup' : 'rough mockup, not in the application’s own look: FlightDeck does not have that one';
};

async function analyse({ db, chat, request: r, got, homes, looks }: JobInput): Promise<JobOutput> {
  const last = newest(got.docs, 'brd');
  const feedback = last?.status === 'changes_requested' ? (last.note ?? '') : '';
  const known = await looks();
  const asked = await readRequest(chat, {
    title: r.title, source: r.source_text, answers: answersOf(got.questions), caseFile: got.caseFile, memory: got.memory, context: got.context, past: got.past, projects: got.projects, screens: screenList(known),
    ...(feedback ? { feedback, previous: last?.body ?? '' } : {}),
    lastRound: r.clarify_rounds >= MAX_CLARIFY_ROUNDS,
  });
  const a = asked.value;
  const stop = stopQuestion(r.id, a, got);
  if (stop) return { prompt: asked.prompt, reply: asked.reply, tries: asked.tries, apply: (tx) => askWhetherToStop(tx, r, a, stop) };
  const { about, dropped } = await projectOf(db, r, a);
  /** The request points at the project it is about before anything else changes, and an unneeded one goes. */
  const settleProject = async (tx: Queryable): Promise<void> => {
    await patchRequest(tx, r.id, { project_id: about?.id ?? null });
    if (dropped) await dropUnmade(tx, dropped.id, r.id);
  };
  const blocking = r.clarify_rounds < MAX_CLARIFY_ROUNDS ? a.questions.filter((q) => q.blocking) : [];
  const base = { prompt: asked.prompt, reply: asked.reply, tries: asked.tries };
  const ask: NewQuestion[] = [
    // A new project nobody chose a home for yet: that is asked, whatever else is clear.
    ...(isNewProject(a) && about === null ? [homeQuestion(newProjectName(a, r.title), homes)] : []),
    ...blocking.map((q) => ({ question: q.question, why: q.why, options: q.options.map((label) => ({ label, description: '', recommended: false })) })),
  ];
  if (ask.length) {
    return {
      ...base,
      apply: async (tx) => {
        await settleProject(tx);
        const round = await insertRound(tx, r.id, 'clarify', 'question', 'Questions from POA', ask);
        await patchRequest(tx, r.id, { ...FREE, analysis: a, clarify_rounds: r.clarify_rounds + (blocking.length ? 1 : 0), stage: 'clarify' });
        await say(tx, r, POA, { kind: 'asked', from: 'analyse', to: 'clarify', data: { round, questions: ask.map((q) => q.question) }, text: `Read the request and needs ${ask.length} answer${ask.length > 1 ? 's' : ''} before writing the BRD.` });
      },
    };
  }
  // The mockup helps a reader; without it the BRD still stands.
  let mockup: string | null = null;
  let mockupError = '';
  const chosen = lookFor(known, a);
  if (a.screens.length) {
    try {
      mockup = (await drawMockup(chat, a, r.title, feedback, chosen)).value;
    } catch (e) {
      mockupError = e instanceof Error ? e.message : 'It could not be drawn.';
    }
  }
  return {
    ...base,
    apply: async (tx) => {
      const version = ((await latestDoc(tx, r.id, 'brd'))?.version ?? 0) + 1;
      const body = writeBrd({ id: r.id, title: r.title, askedBy: r.asked_by_name, version, analysis: a, answers: got.questions.filter((q) => q.stage === 'clarify'), feedback: brdNotes(got.docs), ...(about ? { code: homeWords(about) } : {}) });
      await insertDoc(tx, { requestId: r.id, kind: 'brd', title: `BRD: ${r.title}`, format: 'markdown', body, meta: { requirements: a.requirements.length, memoryChecked: a.memoryChecked } });
      if (mockup) await insertDoc(tx, { requestId: r.id, kind: 'mockup', title: `Mockup: ${r.title}`, format: 'html', body: mockup, meta: { screens: a.screens.map((s) => s.name), brdVersion: version, ...(chosen ? { look: { app: chosen.look.app, commit: chosen.look.commit, screens: chosen.screens.map((s) => s.path), changed: chosen.changed.length > 0 } } : {}) } });
      await settleProject(tx);
      await patchRequest(tx, r.id, { ...FREE, analysis: a, stage: 'brd_review' });
      await say(tx, r, POA, {
        kind: 'wrote', from: 'analyse', to: 'brd_review', data: { doc: 'brd', version, requirements: a.requirements.length, ...(mockupError ? { mockupError } : {}) },
        text: `Wrote the BRD, version ${version}: ${a.requirements.length} requirement${a.requirements.length > 1 ? 's' : ''}${mockup ? `, with a ${mockupWords(chosen, a)}` : ''}.${a.same_as.length ? ` It looks like ${a.same_as.join(', ')}.` : ''}${mockupError ? ' The mockup could not be drawn this time.' : ''}`,
      });
    },
  };
}

// ------------------------------------------------------------------ interview

async function interview({ chat, request: r, got }: JobInput): Promise<JobOutput> {
  const state = designOf(r.design);
  const asked = got.questions.filter((q) => q.stage === 'interview' && q.kind === 'question');
  const step = await nextRound(chat, {
    title: r.title, brd: newest(got.docs, 'brd')?.body ?? '', caseFile: got.caseFile, state,
    rounds: new Set(asked.map((q) => q.round)).size, asked: asked.length, memory: got.memory, context: got.context, past: got.past, projects: got.projects,
  });
  const next = afterStep(state, step.value);
  return {
    prompt: step.prompt,
    reply: step.reply,
    tries: step.tries,
    apply: async (tx) => {
      if (step.value.ask.length) return askRound(tx, r, next, step.value.round_title, roundQuestions(step.value));
      // A reviewer's change that alters no decision goes straight to the writing.
      if (state.confirmed && sameDecisions(state, next)) {
        await patchRequest(tx, r.id, { ...FREE, design: next, stage: 'design' });
        return say(tx, r, ARCHITECT, { kind: 'settled', from: 'interview', to: 'design', text: 'Took in the change. No decision is different, so it writes the next version now.' });
      }
      await insertRound(tx, r.id, 'interview', 'readback', 'Readback', [READBACK]);
      await patchRequest(tx, r.id, { ...FREE, design: { ...next, confirmed: false } });
      return say(tx, r, ARCHITECT, { kind: 'asked', from: 'interview', to: 'interview', data: { readback: true, decisions: next.decisions.map((d) => `${d.name}: ${d.choice}`) }, text: `Read ${next.decisions.length} decisions back. It writes nothing until a person confirms them.` });
    },
  };
}

async function askRound(tx: Queryable, r: RequestRow, design: DesignState, title: string, questions: ReturnType<typeof roundQuestions>): Promise<void> {
  const round = await insertRound(tx, r.id, 'interview', 'question', title || 'Design questions', questions);
  await patchRequest(tx, r.id, { ...FREE, design: { ...design, confirmed: false } });
  await say(tx, r, ARCHITECT, { kind: 'asked', from: 'interview', to: 'interview', data: { round, questions: questions.map((q) => q.question) }, text: `Asked ${questions.length} design question${questions.length > 1 ? 's' : ''}${title ? `: ${title}` : ''}.` });
}

// ------------------------------------------------------------------ design

async function design({ chat, request: r, got }: JobInput): Promise<JobOutput> {
  const brd = newest(got.docs, 'brd');
  const last = newest(got.docs, 'architecture');
  if (!brd || !r.analysis) throw new Error('There is no BRD to design from.');
  const analysis = r.analysis;
  const version = (last?.version ?? 0) + 1;
  const doc = await writeArchitecture(chat, {
    id: r.id, title: r.title, brd: brd.body, brdVersion: brd.version, version, analysis, state: designOf(r.design), memory: got.memory, context: got.context, past: got.past, projects: got.projects, caseFile: got.caseFile,
    // Only a version somebody asked to change is a start. One that was set aside, or never written, is none.
    previous: last?.status === 'changes_requested' ? last.body : null,
  });
  return {
    prompt: doc.prompt,
    reply: doc.reply,
    tries: doc.tries,
    apply: async (tx) => {
      await insertDoc(tx, { requestId: r.id, kind: 'architecture', title: `Architecture: ${r.title}`, format: 'markdown', body: doc.body, meta: { compliance: doc.compliance, brdVersion: brd.version } });
      await patchRequest(tx, r.id, { ...FREE, stage: 'design_review' });
      const c = doc.compliance;
      await say(tx, r, ARCHITECT, {
        kind: 'wrote', from: 'design', to: 'design_review', data: { doc: 'architecture', version, compliance: c },
        text: `Wrote the architecture, version ${version}. Standards: ${c.met} met, ${c.exceptions} exception${c.exceptions === 1 ? '' : 's'}, ${c.agreed - c.checked} not checked (their wording is not in FlightDeck).`,
      });
    },
  };
}

// ------------------------------------------------------------------ plan

/** S1, S2 … as POA numbered them. After an approval was taken back those are used, here and in Jira, so the numbers go on from there. */
async function freshRefs(tx: Queryable, requestId: string, order: readonly string[]): Promise<(id: string) => string> {
  const used = (await listStories(tx, requestId)).map((s) => Number(/^S(\d+)$/.exec(s.ref)?.[1] ?? 0));
  const last = Math.max(0, ...used);
  return (id) => (last === 0 ? id : `S${last + order.indexOf(id) + 1}`);
}

async function plan({ chat, request: r, got }: JobInput): Promise<JobOutput> {
  const brd = newest(got.docs, 'brd');
  if (!brd || !r.analysis) throw new Error('There is no BRD to plan from.');
  const arch = newest(got.docs, 'architecture');
  const asked = await splitIntoStories(chat, r.analysis, { brd: brd.body, architecture: r.needs_design && arch?.status === 'approved' ? arch.body : null }, got);
  const byId = new Map(asked.value.stories.map((s) => [s.id, s]));
  const order = buildOrder(asked.value.stories) ?? [...byId.keys()];
  return {
    prompt: asked.prompt,
    reply: asked.reply,
    tries: asked.tries,
    apply: async (tx) => {
      const ref = await freshRefs(tx, r.id, order);
      for (const id of order) {
        const s = byId.get(id);
        if (!s) continue;
        await insertStory(tx, r.id, {
          ref: ref(id), title: s.title, origin: 'flightdeck',
          detail: { description: s.description, project: s.project, size: s.size, requirements: s.requirements, acceptance: s.acceptance, tests: s.tests, dependsOn: s.depends_on.map(ref) },
        });
      }
      await patchRequest(tx, r.id, { ...FREE, stage: 'test_plan' });
      await say(tx, r, POA, { kind: 'planned', from: 'plan', to: 'test_plan', data: { stories: order.length }, text: `Split the work into ${order.length} stor${order.length === 1 ? 'y' : 'ies'}, in build order.` });
    },
  };
}

// ------------------------------------------------------------------ the tests, then the release plan

async function testPlan({ chat, request: r, got }: JobInput): Promise<JobOutput> {
  const brd = newest(got.docs, 'brd');
  if (!brd || !r.analysis) throw new Error('There is no BRD to test against.');
  const stories = got.stories.filter((s) => s.status !== 'removed');
  const asked = await writeTestPlan(chat, { brd: brd.body, analysis: r.analysis, stories, shared: got });
  const { tests, ...open } = asked.value;
  const version = (newest(got.docs, 'test_plan')?.version ?? 0) + 1;
  return {
    prompt: asked.prompt, reply: asked.reply, tries: asked.tries,
    apply: async (tx) => {
      const body = testPlanText(asked.value, { id: r.id, title: r.title, version, brdVersion: brd.version, stories });
      await insertDoc(tx, { requestId: r.id, kind: 'test_plan', title: `Test plan: ${r.title}`, format: 'markdown', body, meta: { hiddenTests: tests.length, ...open }, data: asked.value });
      await patchRequest(tx, r.id, { ...FREE, stage: 'release_plan' });
      await say(tx, r, TESTER, { kind: 'wrote', from: 'test_plan', to: 'release_plan', data: { doc: 'test_plan', version, hiddenTests: tests.length }, text: `Wrote ${tests.length} hidden acceptance test${tests.length > 1 ? 's' : ''} from the BRD, a smoke test and a load test, before any code.` });
    },
  };
}

async function releasePlan({ chat, request: r, got }: JobInput): Promise<JobOutput> {
  const brd = newest(got.docs, 'brd');
  if (!brd || !r.analysis) throw new Error('There is no BRD to release.');
  const stories = got.stories.filter((s) => s.status !== 'removed');
  const tests = testPlanOf(got.docs);
  const asked = await writeReleasePlan(chat, { analysis: r.analysis, brd: brd.body, architecture: approvedArchitecture(r, got.docs), stories, tests, shared: got });
  const p = asked.value;
  const version = (newest(got.docs, 'release_plan')?.version ?? 0) + 1;
  return {
    prompt: asked.prompt, reply: asked.reply, tries: asked.tries,
    apply: async (tx) => {
      const body = releasePlanText(p, { id: r.id, title: r.title, version, stories, tests });
      await insertDoc(tx, { requestId: r.id, kind: 'release_plan', title: `Release plan: ${r.title}`, format: 'markdown', body, meta: { steps: p.steps.length, awsChanges: p.changes.filter((c) => c.kind !== 'none').length }, data: p });
      await patchRequest(tx, r.id, { ...FREE, stage: 'build' });
      await say(tx, r, DEVOPS, { kind: 'wrote', from: 'release_plan', to: 'build', data: { doc: 'release_plan', version, steps: p.steps.length }, text: `Wrote the release plan: ${p.steps.length} steps through dev, UAT and production, each with its undo. The build can start.` });
    },
  };
}

export const JOBS: Readonly<Partial<Record<Stage, Job>>> = {
  analyse: { agent: POA, name: 'analyse', starts: 'Reading the request and checking what TLE already has.', run: analyse },
  interview: { agent: ARCHITECT, name: 'interview', starts: 'Working out which design decisions are still open.', run: interview },
  design: { agent: ARCHITECT, name: 'design', starts: 'Writing the architecture from the confirmed decisions.', run: design },
  plan: { agent: POA, name: 'plan', starts: 'Splitting the approved documents into stories.', run: plan },
  test_plan: { agent: TESTER, name: 'test_plan', starts: 'Writing the acceptance tests from the BRD, before any code.', run: testPlan },
  release_plan: { agent: DEVOPS, name: 'release_plan', starts: 'Planning how this goes live, and how to take it back.', run: releasePlan },
};

/** The job an agent is due to do on this request, if any. In build that depends on what people asked of the stories. */
export const jobFor = async (db: Queryable, r: RequestRow): Promise<Job | null> => (r.stage === 'build' ? storyJob(db, r) : (JOBS[r.stage] ?? null));
