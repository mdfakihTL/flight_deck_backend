import type { PastRequest } from './deliveryRepo.js';
import { STAGE_INFO } from './deliveryRules.js';

/** `whole`: with what each was about and what was decided. Otherwise only that it exists, enough to spot the same request twice. */
export const pastLines = (past: readonly PastRequest[], whole: boolean): string =>
  past
    .map((p) => {
      const head = `${p.id} “${p.title}” (${STAGE_INFO[p.stage].label})`;
      return whole || p.own ? [`${head}: ${p.summary || 'not read yet'}`, ...p.decisions.map((d) => `  Decision: ${d}`)].join('\n') : head;
    })
    .join('\n');
