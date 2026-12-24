import type { Queryable } from '../../db/db.js';
import knowledge from '../architectureKnowledge.json' with { type: 'json' };
import { clearStories, insertStory, patchRequest, supersedeDocs, type RequestRow } from '../deliveryRepo.js';
import { MAX_QUESTIONS } from '../deliveryRules.js';
import { answerWords } from '../gather.js';
import { lookFor, screenList } from '../looks.js';
import { ask, enter, isDone, withDone } from '../moves.js';
import { homeWords } from '../projects.js';
import { agentSays, FREE, plural } from '../say.js';
import { acceptanceText, brdText, buildOrder, checkReadiness, missingIn, POINTS_NEEDED, specText, storyDetail, testPlanText, writeBrd, writeTechSpec, type TechSpec } from '../specs.js';
import { testPlanText as hiddenText, writeTestPlan } from '../tester.js';
import { designScreens, drawMockup } from '../uxui.js';
import { makeDoc, newest, nextVersion, previousBody, type Apply, type Job, type JobInput } from './job.js';

/** The spec step: BRD, mockup, tech spec with its stories, and the hidden tests. One after the other, then gate H2. */

const STANDARDS: ReadonlySet<string> = new Set(knowledge.standards.map((s) => s.id));
/** What people asked to be different, when this is not the first version. */
const feedbackOf = (r: RequestRow): string => (r.facts.feedback ?? []).at(-1) ?? '';

async function brd(i: JobInput): Promise<Apply> {
  const { request: r, got, chat } = i;
  const asked = got.questions.filter((q) => q.stage === 'spec');
  const answered = got.questions.filter((q) => q.answered_at !== null);
  const known = await i.looks();
  const inputs = {
    title: r.title, source: r.source_text, research: r.facts.research ?? null, answers: answered.map(answerWords).filter(Boolean).join('\n'), got, screens: screenList(known),
    feedback: feedbackOf(r), previous: previousBody(got.docs, 'brd'), mayAsk: asked.length < MAX_QUESTIONS,
  };
  const version = nextVersion(got.docs, 'brd');
  const about = { id: r.id, title: r.title, askedBy: r.asked_by_name, version, answers: answered.map((q) => `**${q.question}** ${answerWords(q)} (${q.answered_by ?? 'a person'})`), feedback: r.facts.feedback ?? [], code: i.project ? homeWords(i.project) : '' };
  let { value } = await writeBrd(chat, inputs);
  const first = value.question;
  if (first) return (tx, now) => ask(tx, now, { question: first.text, why: first.why, options: first.options, toRole: 'product_owner', from: 'specs' });
  let { value: ready } = await checkReadiness(chat, brdText(value, { ...about, readiness: null }));
  // Not ready: one more go with what is missing. What still is not there after that is for the people at H2 to see.
  if (ready.score < POINTS_NEEDED) {
    value = (await writeBrd(chat, { ...inputs, mayAsk: false, previous: brdText(value, { ...about, readiness: null }), feedback: [inputs.feedback, 'The readiness check found this missing:', ...missingIn(ready)].filter(Boolean).join('\n') })).value;
    ready = (await checkReadiness(chat, brdText(value, { ...about, readiness: null }))).value;
  }
  const { question: _, ...analysis } = value;
  return async (tx, now) => {
    await makeDoc(tx, now, 'brd', 'specs', brdText(analysis, { ...about, readiness: ready }), `${analysis.summary} Readiness check ${ready.score}/10 (${POINTS_NEEDED} needed).`, { meta: { readiness: ready.score } });
    await makeDoc(tx, now, 'acceptance', 'specs', acceptanceText(analysis, now.title), `Given / When / Then for ${plural(analysis.requirements.length, 'need')}. Visible to everyone.`);
    const noScreens = analysis.screens.length === 0;
    if (noScreens) await supersedeDocs(tx, now.id, ['mockup']);
    await patchRequest(tx, now.id, { ...FREE, analysis, facts: { ...withDone(now, 'brd', ...(noScreens ? ['mockup'] : [])), readiness: ready } });
    await agentSays(tx, now, 'specs', 'DONE', `Wrote the BRD, version ${version}: ${plural(analysis.requirements.length, 'need')}, readiness ${ready.score} of 10.${ready.score < POINTS_NEEDED ? ` Still missing: ${missingIn(ready).join('; ')}` : ''}${noScreens ? ' No screen changes, so there is no mockup.' : ''}`, { kind: 'wrote', tellJira: true, feed: { tone: 'agent', text: `The BRD of ${now.id} is written (${ready.score}/10 ready).` } });
  };
}

async function mockup(i: JobInput): Promise<Apply> {
  const { request: r, got, chat } = i;
  if (!r.analysis) throw new Error('There is no BRD to draw from.');
  const analysis = r.analysis;
  const feedback = feedbackOf(r);
  const { value: design } = await designScreens(chat, { analysis, title: r.title, feedback, got });
  const chosen = lookFor(await i.looks(), analysis);
  const { value: page } = await drawMockup(chat, { analysis, title: r.title, design, feedback, chosen });
  const how = chosen?.changed.length ? `on the ${chosen.look.app} screen as it is today` : chosen ? `in the look of ${chosen.look.app}` : 'as a plain sketch, not in the application’s own look';
  return async (tx, now) => {
    const names = analysis.screens.map((s) => s.name);
    await makeDoc(tx, now, 'mockup', 'uxui', page, `${plural(names.length, 'screen')}: ${names.join(', ')}. Drawn ${how}, with empty and error states.`, { format: 'html', meta: { screens: names } });
    await patchRequest(tx, now.id, { ...FREE, facts: withDone(now, 'mockup') });
    await agentSays(tx, now, 'uxui', 'DONE', `Drew a mockup of ${plural(names.length, 'screen')} ${how}.${design.notes.length ? ` ${design.notes.join(' ')}` : ''}`, { kind: 'wrote', tellJira: true });
  };
}

/** The stories of the new spec take the place of the old ones, and the numbers go on. */
async function replaceStories(tx: Queryable, id: string, spec: TechSpec): Promise<void> {
  const last = await clearStories(tx, id);
  const order = buildOrder(spec.stories) ?? spec.stories.map((s) => s.id);
  const ref = (storyId: string): string => `S${last + order.indexOf(storyId) + 1}`;
  for (const storyId of order) {
    const s = spec.stories.find((x) => x.id === storyId);
    if (!s) continue;
    const detail = storyDetail(s);
    await insertStory(tx, id, { ref: ref(storyId), title: s.title, origin: 'flightdeck', detail: { ...detail, dependsOn: (detail.dependsOn ?? []).map(ref) } });
  }
}

async function techSpec(i: JobInput): Promise<Apply> {
  const { request: r, got, chat } = i;
  const brdDoc = newest(got.docs, 'brd');
  if (!r.analysis || !brdDoc) throw new Error('There is no BRD to specify.');
  const { value: spec } = await writeTechSpec(chat, { analysis: r.analysis, brd: brdDoc.body, feedback: feedbackOf(r), previous: previousBody(got.docs, 'spec'), standards: STANDARDS, got });
  const version = nextVersion(got.docs, 'spec');
  return async (tx, now) => {
    await makeDoc(tx, now, 'spec', 'specs', specText(spec, { id: now.id, title: now.title, version, brdVersion: brdDoc.version, standardsKnown: STANDARDS.size, standardsAgreed: knowledge.agreedTotal }), spec.approach, { meta: { stories: spec.stories.length } });
    await makeDoc(tx, now, 'test_plan', 'specs', testPlanText(spec, now.title), 'What runs in dev and in UAT, and how load and security are checked.');
    await replaceStories(tx, now.id, spec);
    await patchRequest(tx, now.id, { ...FREE, facts: { ...withDone(now, 'spec'), spec } });
    await agentSays(tx, now, 'specs', 'DONE', `Wrote the tech spec, version ${version}: ${plural(spec.stories.length, 'story', 'stories')}, unit tests to write first, and the test plan.`, { kind: 'wrote', tellJira: true });
  };
}

async function hiddenTests(i: JobInput): Promise<Apply> {
  const { request: r, got, chat } = i;
  const brdDoc = newest(got.docs, 'brd');
  if (!r.analysis || !brdDoc) throw new Error('There is no BRD to test against.');
  const stories = got.stories.filter((s) => s.status !== 'removed');
  const { value: plan } = await writeTestPlan(chat, { brd: brdDoc.body, analysis: r.analysis, stories, shared: got });
  return async (tx, now) => {
    const version = nextVersion(got.docs, 'hidden_tests');
    await makeDoc(tx, now, 'hidden_tests', 'testing', hiddenText(plan, { id: now.id, title: now.title, version, brdVersion: brdDoc.version, stories }), `${plural(plan.tests.length, 'test')} written from the BRD before any code. QA owns them.`, { data: plan });
    await agentSays(tx, now, 'testing', 'DONE', `Wrote ${plural(plan.tests.length, 'hidden acceptance test')} from the BRD, before any code. Only QA sees them.`, { kind: 'wrote', tellJira: true, feed: { tone: 'agent', text: `${now.id}: BRD, tech spec and tests are ready to approve.` } });
    await enter(tx, now, 'h2');
  };
}

const JOBS: readonly Job[] = [
  { name: 'brd', agent: 'specs', starts: 'Writing the BRD.', run: brd },
  { name: 'mockup', agent: 'uxui', starts: 'Designing the screens and drawing the mockup.', run: mockup },
  { name: 'spec', agent: 'specs', starts: 'Writing the tech spec, the stories and the test plan.', run: techSpec },
  { name: 'hidden', agent: 'testing', starts: 'Writing the hidden acceptance tests from the BRD, before any code.', run: hiddenTests },
];
export const specJob = (r: RequestRow): Job | null => JOBS.find((j) => !isDone(r, j.name)) ?? null;
