import { createHash, createHmac } from 'node:crypto';

/**
 * FlightDeck signs every action it asks POA's agent to run, and POA's tool in Open WebUI (delulu_poa) runs a call
 * from FlightDeck's Open WebUI account only with a valid signature for exactly that call. Text in a request is
 * shown to the agent, so a request could try to talk it into another action (approve, answer, cancel). Such a call
 * has no signature for its tool and arguments, so the tool refuses it before anything reaches POA.
 *
 * signature = "<unix seconds>.<hex HMAC-SHA256(secret, canonical)>", where canonical is the tool name, the time,
 * and one line "<argument>=<sha256 hex of its value>" per non-empty argument, sorted by name, joined by "\n".
 * Hashing each value keeps the two sides (TypeScript here, Python in the tool) free of JSON escaping differences.
 * The tool's copy of this is integrations/openwebui/delulu_poa_tool.py (_canonical, _check_signature).
 */

export const SIGNATURE_ARG = 'signature';

const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

export function canonicalAction(tool: string, args: Readonly<Record<string, string>>, ts: number): string {
  const lines = Object.keys(args)
    .filter((k) => k !== SIGNATURE_ARG && args[k] !== '')
    .sort()
    .map((k) => `${k}=${sha256(args[k]!)}`);
  return [tool, String(ts), ...lines].join('\n');
}

export function signAction(secret: string, tool: string, args: Readonly<Record<string, string>>, ts: number): string {
  return `${ts}.${createHmac('sha256', secret).update(canonicalAction(tool, args, ts), 'utf8').digest('hex')}`;
}
