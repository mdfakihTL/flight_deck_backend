/** Shared by the clients that call outside services: capped reads and one error type. */

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** A failure calling an outside service, worded for the person on the Radar page. */
export class UpstreamError extends Error {
  override name = 'UpstreamError';
  constructor(
    readonly service: 'openwebui' | 'project_memory' | 'jira' | 'github' | 'codecommit' | 'npm',
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

function joinBytes(chunks: readonly Uint8Array[]): string {
  const all = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  chunks.reduce((at, c) => {
    all.set(c, at);
    return at + c.length;
  }, 0);
  return new TextDecoder().decode(all);
}

/** A reply as text, or null once it passes max bytes (the rest is not read). */
export async function readCapped(r: Response, max: number): Promise<string | null> {
  const reader = r.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return joinBytes(chunks);
    size += value.length;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
}

export const isTimeout = (e: unknown): boolean => e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
