import { describe, expect, it } from 'vitest';
import { createPoaAgent, instructionFor, PoaRefused, resultText, toolResultOf } from '../src/poa/poaAgent.js';
import { UpstreamError } from '../src/radar/upstream.js';
import { canonicalAction, signAction } from '../src/poa/poaSignature.js';

/**
 * A stand-in Open WebUI: opens chats, "runs" the completion by storing what the model did (the scenario), and
 * records every call, so the tests can check FlightDeck only trusts the exact tool run it asked for.
 */
/** The exact arguments FlightDeck asked for, as its instruction shows them (third line). */
const askedIn = (prompt: string): Record<string, string> => JSON.parse(prompt.split('\n')[2]!) as Record<string, string>;

/**
 * A model that copies FlightDeck's signature into its call, as the real one does (it is one of the exact arguments),
 * unless the scenario says unsigned: then the call carries only the arguments the scenario gives.
 */
function fakeOpenWebUI(scenario: (prompt: string) => { output?: unknown[]; error?: unknown; never?: boolean; unsigned?: boolean }) {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const chats = new Map<string, { reply: string; message: Record<string, unknown> }>();
  let n = 0;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    const path = url.replace('https://owui.example/api', '');
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init?.method ?? 'GET', path, body });
    if (path === '/v1/chats/new') {
      n += 1;
      const id = `chat-${n}`;
      chats.set(id, { reply: body.chat.history.currentId, message: { done: false } });
      return json({ id });
    }
    if (path === '/chat/completions') {
      const chat = chats.get(body.chat_id)!;
      const prompt = String(body.messages[0].content);
      const s = scenario(prompt);
      const sig = askedIn(prompt).signature;
      const output = (s.output ?? []).map((i) => {
        const item = i as { type?: string; arguments?: string };
        return item.type === 'function_call' && !s.unsigned ? { ...item, arguments: JSON.stringify({ ...JSON.parse(item.arguments ?? '{}'), signature: sig }) } : i;
      });
      chat.message = s.never ? { done: false } : { done: !s.error, ...(s.error ? { error: s.error } : {}), output };
      return json({ status: true, task_ids: ['t'] });
    }
    const m = /^\/v1\/chats\/(.+)$/.exec(path);
    if (m && (init?.method ?? 'GET') === 'GET') {
      const chat = chats.get(m[1]!)!;
      return json({ chat: { history: { messages: { [chat.reply]: chat.message } } } });
    }
    if (m && init?.method === 'DELETE') {
      chats.delete(m[1]!);
      return json(true);
    }
    return json({ detail: 'no' }, 404);
  };
  return { fetchImpl, calls, chats };
}

const ran = (name: string, args: unknown, result: unknown, toolId = 'delulu_poa') => [
  { type: 'function_call', name: 'list_available_skills', call_id: 'h1', arguments: '{}', hidden: true },
  { type: 'function_call_output', call_id: 'h1', output: [{ type: 'input_text', text: '<skills/>' }] },
  { type: 'function_call', name, call_id: 'c1', tool_id: toolId, arguments: JSON.stringify(args) },
  { type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_text', text: typeof result === 'string' ? result : JSON.stringify(result) }] },
  { type: 'message', content: [{ type: 'output_text', text: 'done' }] },
];

const cfg = { base: 'https://owui.example', key: 'k' };
const SECRET = 'flightdeck-test-secret-0123456789abcdef';
const settings = { model: 'delulu-poa', toolId: 'delulu_poa', secret: SECRET };
const noWait = async () => undefined;
let clock = 0;
const now = () => (clock += 1_000);

describe('POA through its agent in Open WebUI', () => {
  it('runs exactly the asked tool in a chat, returns the tool’s own result and deletes the chat', async () => {
    const args = { request_id: 'RUN-AB12CD' };
    const owui = fakeOpenWebUI(() => ({ output: ran('request_overview', args, { pipeline: { status: 'HANDED_OFF' } }) }));
    const agent = createPoaAgent(cfg, settings, owui.fetchImpl, noWait, now);
    await expect(agent.run('request_overview', args)).resolves.toEqual({ pipeline: { status: 'HANDED_OFF' } });
    const completion = owui.calls.find((c) => c.path === '/chat/completions')!.body as Record<string, unknown>;
    expect(completion).toMatchObject({ model: 'delulu-poa', tool_ids: ['delulu_poa'], stream: true, chat_id: 'chat-1' });
    expect(String((completion.messages as { content: string }[])[0]!.content)).toContain('"request_id":"RUN-AB12CD"');
    expect(owui.calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/v1/chats/chat-1' });
    expect(owui.chats.size).toBe(0);
  });

  it('refuses a result when the model changed an argument, called another tool, or called twice', async () => {
    const args = { request_id: 'RUN-AB12CD', question_id: 'ASK-1', choices: 'R-001', text: '', for_person: 'Asha Menon' };
    const cases = [
      ran('answer_question', { ...args, choices: 'R-001,R-002' }, { accepted: true }),
      ran('cancel_request', { request_id: 'RUN-AB12CD', reason: 'x' }, { status: 'CANCELLED' }),
      [...ran('answer_question', args, { accepted: true }), ...ran('answer_question', args, { accepted: true }).slice(2)],
      ran('answer_question', { ...args, request_id: 'RUN-OTHER1' }, { accepted: true }),
      [],
    ];
    for (const output of cases) {
      const owui = fakeOpenWebUI(() => ({ output }));
      const agent = createPoaAgent(cfg, settings, owui.fetchImpl, noWait, now);
      await expect(agent.run('answer_question', args)).rejects.toBeInstanceOf(UpstreamError);
      expect(owui.chats.size).toBe(0);
    }
  });

  it('asks once more when the model ran no POA function at all (nothing reached POA), then gives up', async () => {
    const args = { request_id: 'RUN-AB12CD', question_id: 'ASK-1', choices: 'R-001', text: '', for_person: 'Asha' };
    let n = 0;
    const owui = fakeOpenWebUI(() => ((n += 1) === 1 ? { output: ran('list_available_skills', {}, '<skills/>', 'builtin').slice(2) } : { output: ran('answer_question', args, { accepted: true }) }));
    await expect(createPoaAgent(cfg, settings, owui.fetchImpl, noWait, now).run('answer_question', args)).resolves.toEqual({ accepted: true });
    expect(n).toBe(2);
    const never = fakeOpenWebUI(() => ({ output: [] }));
    await expect(createPoaAgent(cfg, settings, never.fetchImpl, noWait, now).run('answer_question', args)).rejects.toThrow(/did not run its tool/);
    expect(never.calls.filter((c) => c.path === '/chat/completions')).toHaveLength(2);
    const wrong = fakeOpenWebUI(() => ({ output: ran('cancel_request', { request_id: 'RUN-AB12CD', reason: 'x' }, {}) }));
    await createPoaAgent(cfg, settings, wrong.fetchImpl, noWait, now).run('answer_question', args).catch(() => undefined);
    expect(wrong.calls.filter((c) => c.path === '/chat/completions')).toHaveLength(1);              // a wrong POA call is never retried
  });

  it('passes POA’s own refusal on, with its status and words', async () => {
    const args = { request_id: 'RUN-AB12CD', question_id: 'Q-plan-v1', decision: 'reject', note: '', for_person: 'Farah' };
    const owui = fakeOpenWebUI(() => ({ output: ran('decide', args, { error: 'POA answered 422', detail: { accepted: false, message: 'a rejection needs feedback' } }) }));
    const err = await createPoaAgent(cfg, settings, owui.fetchImpl, noWait, now).run('decide', args).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PoaRefused);
    expect((err as PoaRefused).status).toBe(422);
    expect((err as PoaRefused).message).toContain('a rejection needs feedback');
  });

  it('takes POA’s own result with an empty error field as a success (a cancelled request’s view)', async () => {
    const args = { request_id: 'RUN-AB12CD', reason: 'test over', for_person: 'Neha' };
    const view = { request_id: 'RUN-AB12CD', status: 'CANCELLED', error: null };
    const owui = fakeOpenWebUI(() => ({ output: ran('cancel_request', args, view) }));
    await expect(createPoaAgent(cfg, settings, owui.fetchImpl, noWait, now).run('cancel_request', args)).resolves.toEqual(view);
    const blank = fakeOpenWebUI(() => ({ output: ran('cancel_request', args, { ...view, error: '' }) }));
    await expect(createPoaAgent(cfg, settings, blank.fetchImpl, noWait, now).run('cancel_request', args)).resolves.toMatchObject({ status: 'CANCELLED' });
  });

  it('gives up after its time, still deleting the chat, and reports an Open WebUI error plainly', async () => {
    const slow = fakeOpenWebUI(() => ({ never: true }));
    await expect(createPoaAgent(cfg, settings, slow.fetchImpl, noWait, now).run('request_overview', { request_id: 'RUN-AB12CD' }))
      .rejects.toThrow(/took too long/);
    expect(slow.chats.size).toBe(0);
    const broken = fakeOpenWebUI(() => ({ error: { content: 'model down' } }));
    await expect(createPoaAgent(cfg, settings, broken.fetchImpl, noWait, now).run('request_overview', { request_id: 'RUN-AB12CD' }))
      .rejects.toThrow(/hit an error/);
  });

  it('keeps reading the chat when Open WebUI holds the completion call open while the tool runs', async () => {
    const args = { request_id: 'RUN-AB12CD' };
    const owui = fakeOpenWebUI(() => ({ output: ran('request_overview', args, { pipeline: {} }) }));
    const held = async (url: string, init?: RequestInit) => (url.endsWith('/chat/completions')
      ? (owui.fetchImpl(url, init), new Promise<Response>(() => undefined))                    // never answers
      : owui.fetchImpl(url, init));
    await expect(createPoaAgent(cfg, settings, held, noWait, now).run('request_overview', args)).resolves.toEqual({ pipeline: {} });
  });

  it('treats a slow read of the chat as still working, and keeps reading', async () => {
    const args = { request_id: 'RUN-AB12CD' };
    const owui = fakeOpenWebUI(() => ({ output: ran('request_overview', args, { pipeline: {} }) }));
    let slowReads = 2;
    const flaky = async (url: string, init?: RequestInit) => {
      if (/\/v1\/chats\/chat-/.test(url) && (init?.method ?? 'GET') === 'GET' && slowReads-- > 0) {
        throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
      }
      return owui.fetchImpl(url, init);
    };
    await expect(createPoaAgent(cfg, settings, flaky, noWait, now).run('request_overview', args)).resolves.toEqual({ pipeline: {} });
    expect(slowReads).toBeLessThan(0);
  });

  it('says plainly when Open WebUI refuses the key', async () => {
    const fetchImpl = async () => new Response('{}', { status: 401 });
    await expect(createPoaAgent(cfg, settings, fetchImpl, noWait, now).run('request_overview', { request_id: 'RUN-AB12CD' }))
      .rejects.toThrow(/refused FlightDeck’s key/);
  });

  it('signs every action for exactly its tool and arguments, and refuses a call without that signature', async () => {
    const args = { request_id: 'RUN-AB12CD', question_id: 'Q-plan-v1', decision: 'approve', note: '', for_person: 'Farah' };
    const prompts: string[] = [];
    const owui = fakeOpenWebUI((p) => {
      prompts.push(p);
      return { output: ran('decide', args, { accepted: true }) };
    });
    let t = 1_766_400_000_000;
    await expect(createPoaAgent(cfg, settings, owui.fetchImpl, noWait, () => t).run('decide', args)).resolves.toEqual({ accepted: true });
    const sent = askedIn(prompts[0]!);
    expect(sent.signature).toBe(signAction(SECRET, 'decide', args, 1_766_400_000));
    // the signature covers the tool and every argument: another action or another value needs another signature
    expect(signAction(SECRET, 'cancel_request', args, 1_766_400_000)).not.toBe(sent.signature);
    expect(signAction(SECRET, 'decide', { ...args, decision: 'reject' }, 1_766_400_000)).not.toBe(sent.signature);
    expect(signAction('another-secret-0123456789abcdef0123', 'decide', args, 1_766_400_000)).not.toBe(sent.signature);
    // a call without FlightDeck's signature is not FlightDeck's call
    const unsigned = fakeOpenWebUI(() => ({ output: ran('decide', args, { accepted: true }), unsigned: true }));
    t += 60_000;
    await expect(createPoaAgent(cfg, settings, unsigned.fetchImpl, noWait, () => t).run('decide', args)).rejects.toThrow(/changed what FlightDeck asked/);
  });

  it('builds the signed text the same way as POA’s tool (fixed vector, also in POA’s test_openwebui_tool.py)', () => {
    const args = { request_id: 'RUN-AB12CD', question_id: 'Q-plan-v1', decision: 'approve', note: 'Looks right — ok ✓', for_person: 'Farah Khan', empty: '' };
    expect(canonicalAction('decide', { ...args, signature: 'ignored' }, 1_766_400_000).split('\n').slice(0, 3)).toEqual([
      'decide', '1766400000', 'decision=74e21680eac7385ca408cb01878465fd693b37e58eb0c0c32663a2d8f15d8136',
    ]);
    expect(signAction(SECRET, 'decide', args, 1_766_400_000)).toBe('1766400000.af5b466f2545daebc1be5c4e301a0aa91169b1cef92dcd4604448ed0dbb75316');
  });

  it('reads a tool result in either form, and never trusts the model’s prose', () => {
    expect(resultText([{ type: 'input_text', text: '{"a"' }, { type: 'input_text', text: ':1}' }])).toBe('{"a":1}');
    expect(resultText('{"a":1}')).toBe('{"a":1}');
    expect(resultText([{ type: 'image' }])).toBeUndefined();
    const args = { request_id: 'RUN-AB12CD' };
    expect(() => toolResultOf({ done: true, content: '{"pipeline":{}}', output: [] }, 'request_overview', args, 'delulu_poa')).toThrow(/did not run its tool/);
    expect(instructionFor('decide', { a: 'b' })).toContain('exactly once');
  });
});
