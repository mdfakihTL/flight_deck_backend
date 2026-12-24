import type { PastRequest } from './deliveryRepo.js';
import { labelOf } from './deliveryRules.js';

/** `whole`: with what each was about. Otherwise only that it exists, enough to spot the same request twice. */
export const pastLines = (past: readonly PastRequest[], whole: boolean): string =>
  past
    .map((p) => {
      const head = `${p.id} “${p.title}” (${labelOf(p.stage)})`;
      return whole || p.own ? `${head}: ${p.summary || 'not read yet'}` : head;
    })
    .join('\n');
