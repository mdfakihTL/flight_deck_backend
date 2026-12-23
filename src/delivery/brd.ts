import type { QuestionRow } from './deliveryRepo.js';
import { needsDesign, type Analysis } from './poa.js';

/** The BRD, written by code from POA's checked answer: always the same sections, in the same order. Pure. */

const EXISTS_WORDS = { exists: 'Already there', partial: 'Partly there', new: 'New', unknown: 'Not checked' } as const;
const PRIORITY = { must: 'Must', should: 'Should', could: 'Could' } as const;
const KIND = { change: 'Change to an existing application', bug: 'Bug', new_app: 'New application', question: 'Question' } as const;

/** Safe inside a table cell. */
export const cell = (s: string): string => s.replace(/\s*\n\s*/g, ' ').replace(/\|/g, '/').trim() || '–';
const list = (items: readonly string[], none: string): string => (items.length ? items.map((i) => `- ${i}`).join('\n') : none);

export const answerWords = (q: Pick<QuestionRow, 'answer'>): string => {
  if (!q.answer) return '';
  return [...q.answer.selected, q.answer.other ?? ''].filter(Boolean).join('; ');
};

export interface BrdInput {
  id: string;
  title: string;
  askedBy: string;
  version: number;
  analysis: Analysis;
  answers: readonly QuestionRow[];
  feedback: readonly string[];
  /** Where the code lives, when this is about a project of FlightDeck's own. */
  code?: string;
}

export function writeBrd(i: BrdInput): string {
  const a = i.analysis;
  const fence = [a.fence.new_table && 'a new table', a.fence.new_column && 'a new column', a.fence.new_repository && 'a new repository', a.fence.new_project && 'a new project'].filter(Boolean).join(', ');
  const answered = i.answers.filter((q) => q.answer);
  return [
    `# BRD: ${i.title}`,
    `**${i.id}** · version ${i.version} · asked by ${i.askedBy} · written by FlightDeck POA · draft until a product owner approves it`,
    '## 1. Summary',
    a.summary,
    `- **Kind:** ${KIND[a.kind]}\n- **Size:** ${a.size}\n- **Needs an architecture:** ${needsDesign(a) ? 'yes' : 'no'}`,
    '## 2. Problem and goal',
    a.problem,
    '## 3. Who it is for',
    list(a.users, 'Not stated.'),
    '## 4. Requirements',
    '| ID | Requirement | Priority | From | In TLE today |\n|---|---|---|---|---|\n' +
      a.requirements.map((r) => `| ${r.id} | ${cell(r.text)} | ${PRIORITY[r.priority]} | ${r.source === 'stated' ? 'The request' : 'Worked out by POA'} | ${EXISTS_WORDS[r.exists]} |`).join('\n'),
    '## 5. Acceptance criteria',
    a.requirements.map((r) => `### ${r.id}: ${r.text}\n\n${r.source === 'stated' ? `> ${r.quote.replace(/\s+/g, ' ').trim()}\n\n` : ''}${list(r.acceptance, '')}`).join('\n\n'),
    '## 6. Business rules',
    list(a.rules, 'None stated.'),
    '## 7. Edge cases',
    list(a.edge_cases, 'None found.'),
    '## 8. Out of scope',
    list(a.out_of_scope, 'Nothing was ruled out.'),
    '## 9. What TLE already has',
    a.memoryChecked
      ? list(a.requirements.filter((r) => r.evidence.trim()).map((r) => `**${r.id}** ${EXISTS_WORDS[r.exists]}: ${r.evidence.trim()}`), 'Project memory found nothing that covers this.')
      : 'Not checked: the team’s project memory did not answer for this request.',
    '## 10. Projects it touches',
    list(a.projects.map((p) => `**${p.name}**: ${p.why}`), 'None named.'),
    ...(i.code ? [`**Where its code lives:** ${i.code}.`] : []),
    '## 11. Fence check',
    fence ? `This needs ${fence}, so it needs an architecture first. ${a.fence.why}` : `No new table, column, repository or project. ${a.fence.why}`.trim(),
    '## 12. Assumptions',
    list(a.assumptions, 'None.'),
    '## 13. Risks',
    list(a.risks, 'None found.'),
    '## 14. Questions and answers',
    list(
      [
        ...answered.map((q) => `**${q.question}** ${answerWords(q)} (${q.answered_by ?? 'a person'})`),
        ...a.questions.filter((q) => !q.blocking).map((q) => `Still open, does not block: ${q.question}`),
      ],
      'None.',
    ),
    ...(i.feedback.length ? ['## 15. Changes asked for on earlier versions', list(i.feedback, '')] : []),
  ].join('\n\n');
}
