import { z } from 'zod';
import type { OpenWebUIClient } from '../radar/openWebUI.js';
import { askJson, askText, dataBlock, fence, joinPrompt, MAX_PROMPT, type Asked } from './askAgent.js';
import { modelOf } from './deliveryRules.js';
import type { Gathered } from './gather.js';
import { dressMockup } from './lookPage.js';
import { lookProblems, lookText, MAX_MARKUP, type ChosenLook } from './looks.js';
import { cleanHtml } from './mockupHtml.js';
import { sharedBlocks } from './shared.js';
import type { Analysis } from './specs.js';
import { line, lines } from './words.js';

/** The UX/UI agent decides what each screen shows; its Mockup Maker draws them as one page people can open. */

const DesignSchema = z.object({
  screens: z.array(z.object({
    name: line(100), shows: z.array(line(200)).min(1).max(12), actions: lines(8, 160), empty: line(240), error: line(240), phone: line(240),
  })).min(1).max(6),
  notes: lines(6, 300),
});
export type ScreenDesign = z.output<typeof DesignSchema>;

const needsText = (a: Analysis): string => a.requirements.map((r) => `${r.id} (${r.priority}): ${r.text}\n${r.acceptance.map((c) => `  - ${c}`).join('\n')}`).join('\n');

export function designScreens(chat: OpenWebUIClient, i: { analysis: Analysis; title: string; feedback: string; got: Gathered }): Promise<Asked<ScreenDesign>> {
  const names = i.analysis.screens.map((s) => s.name);
  const prompt = joinPrompt([
    `REAL RUN. Job: decide what each screen of this BRD shows${i.feedback ? ', and take in the feedback' : ''}.`,
    'Reply with one JSON object only, no code fence: {"screens": [{"name": "as in the BRD", "shows": ["a part or a field"], "actions": ["what a person can do"], "empty": "what it says with nothing to show", "error": "what it says when it fails, and what to do then", "phone": "what changes on a phone"}], "notes": ["what the reader should know"]}',
    `One entry for each of these screens, with the same name: ${names.join('; ')}. Show only fields the BRD names. Fewer parts are better: what a person needs first comes first.`,
    fence('documents', `${i.title}\n${i.analysis.summary}\n${i.analysis.screens.map((s) => `Screen: ${s.name}. ${s.purpose}`).join('\n')}\n\n${needsText(i.analysis)}\n\nData:\n${i.analysis.data.join('\n')}`, 20_000),
    fence('feedback', i.feedback, 6_000),
    ...sharedBlocks(i.got, 3_000),
  ]);
  return askJson(chat, modelOf('uxui'), prompt, DesignSchema, (d) => names.filter((n) => !d.screens.some((s) => s.name.toLowerCase() === n.toLowerCase())).map((n) => `screens: “${n}” is missing`));
}

const SAMPLES = 'Use only fields the documents name or the screen already shows; made-up sample rows must be obvious examples, never like a real person or company: Sample Person A, Sample Company B.';
const PLAIN = `Inline CSS in one <style>. No script, no links, no images, no outside fonts. Show each screen one under the other with its name above it, with its normal state, and its empty and error state as small panels. It must read well on a phone. ${SAMPLES} Under 14,000 characters.`;

/** How to draw on a real screen: its own markup and classes, and only what is asked made different. */
const onScreen = (c: ChosenLook): string => [
  c.changed.length
    ? `This changes a screen TLE already has: ${c.look.app} ${c.changed.join(' and ')}. The block screen_today is its markup as it is now. Draw that screen as people know it, with its menu, header, tabs, cards, labels and buttons in their places, and change only what the documents ask.`
    : `This is a new screen in an application TLE already has: ${c.look.app}. The block screen_today is the markup of another of its screens (${c.screens.map((s) => s.path).join(', ')}). Keep its menu, header, cards and buttons, so the new screen looks like it belongs there.`,
  'The markup is JSX without its logic. Write what a browser would show: plain HTML with class (not className) and the exact class names from it, components written out, conditions decided, lists repeated 3 or 4 times, a name in braces replaced by sample text. Where a component adds classes to its own with cn(), the later class wins: leave out the one it replaces. An icon <Star className="w-4 h-4" /> becomes <i data-icon="Star" class="w-4 h-4"></i>. For a picture of a person write their initials.',
  'Write no <style>, script, link or image: FlightDeck adds the application\'s own stylesheet, so a class that is not in the markup has no effect.',
  'Around the screens use these: <h2 class="fd-name"> for a screen\'s name, <p class="fd-note"> for a line of explanation, <section class="fd-screen"> around each whole screen, <div class="fd-states"> around two small panels that show only the changed part when it is empty and when it fails, each in a <div class="fd-state"> that starts with an fd-note saying which of the two it is. New labels are short enough to fit where they stand, also on a phone. Add fd-new to the new or changed part itself, not to the row around it, and say once in an fd-note that a dashed line marks what is new. The reader is not technical: never write a class name or a path in the text. Add fd-desktop to a side menu, so a phone does not show it.',
  `${SAMPLES} Under 26,000 characters: shorten what does not change, for example a long menu, but never the part that does.`,
].join('\n');

/** With a look, on the real screen and checked against its stylesheet. Without one, a plain sketch. */
export function drawMockup(chat: OpenWebUIClient, i: { analysis: Analysis; title: string; design: ScreenDesign; feedback: string; chosen: ChosenLook | null }): Promise<Asked<string>> {
  const { chosen } = i;
  const model = modelOf('mockup-maker');
  const asked = joinPrompt([
    'REAL RUN. Job: draw a mockup of the screens below, so a business reader sees the thing before it is built.',
    `Reply with one complete HTML page only, starting with <!DOCTYPE html>, no code fence. ${chosen ? onScreen(chosen) : PLAIN}`,
    fence('documents', [i.title, i.analysis.summary, ...i.design.screens.map((s) => `Screen: ${s.name}\nShows: ${s.shows.join('; ')}\nActions: ${s.actions.join('; ') || 'none'}\nEmpty: ${s.empty}\nError: ${s.error}\nPhone: ${s.phone}`)].join('\n\n'), 12_000),
    fence('documents', needsText(i.analysis), 10_000),
    fence('feedback', i.feedback, 6_000),
  ]);
  // The markup gets what a long BRD leaves, so it never ends in the middle of a file.
  const room = Math.min(MAX_MARKUP, MAX_PROMPT - asked.length - 1_500);
  const prompt = joinPrompt([asked, chosen ? dataBlock('screen_today', lookText(chosen, room)) : '']);
  if (chosen) return askText(chat, model, prompt, (reply) => dressMockup(reply, chosen.look), (page) => lookProblems(page, chosen.look));
  return askText(chat, model, prompt, cleanHtml, (html) => (html === '' ? ['It was not a complete HTML page from <!DOCTYPE html> to </html>.'] : []));
}
