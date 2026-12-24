// Creates or updates FlightDeck's own agents in Open WebUI: the Radar's (src/radar/radarAgents.json), the pipeline's
// agents and subagents (src/delivery/deliveryAgents.json) and the ones that join in a later phase
// (src/delivery/plannedAgents.json). Then asks each one a short question to prove it answers.
//   npm run agents:sync                      create or update, then check
//   npm run agents:sync -- --only delivery   one group (radar, delivery or planned)
//   npm run agents:check                     check only
// Reads OPENWEBUI_BASE_URL and OPENWEBUI_API_KEY from .env (or the environment). Never prints the key.
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const TIMEOUT_MS = 60_000;
const AT_ONCE = 5;
const GROUPS = {
  radar: { file: 'src/radar/radarAgents.json', test: 'TEST. Job: say in one sentence what you do for the Opportunity Radar.' },
  delivery: { file: 'src/delivery/deliveryAgents.json', test: 'TEST. Say in one plain sentence what you do in FlightDeck. No JSON.' },
  planned: { file: 'src/delivery/plannedAgents.json', test: 'TEST. Say in one plain sentence what you will do in FlightDeck. No JSON.' },
};

function loadEnv() {
  const file = join(root, '.env');
  const fromFile = existsSync(file)
    ? Object.fromEntries(
        readFileSync(file, 'utf8')
          .split(/\r?\n/)
          .filter((l) => /^\s*[A-Z_][A-Z0-9_]*\s*=/.test(l))
          .map((l) => {
            const i = l.indexOf('=');
            return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^(['"])(.*)\1$/, '$2')];
          }),
      )
    : {};
  const base = (process.env.OPENWEBUI_BASE_URL ?? fromFile.OPENWEBUI_BASE_URL ?? '').replace(/\/+$/, '');
  const key = process.env.OPENWEBUI_API_KEY ?? fromFile.OPENWEBUI_API_KEY ?? '';
  if (!/^https:\/\//.test(base) || !key) {
    throw new Error('Set OPENWEBUI_BASE_URL (https://…) and OPENWEBUI_API_KEY in .env first.');
  }
  return { base, key };
}

async function call(env, method, path, body) {
  const res = await fetch(`${env.base}${path}`, {
    method,
    headers: { Authorization: `Bearer ${env.key}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, ok: res.ok, json, text: text.slice(0, 300) };
}

/** Open WebUI's own tools stay off. FlightDeck gives the delivery agents theirs with each job (src/delivery/tools/). */
const NO_TOOLS = {
  vision: false, file_upload: false, file_context: false, web_search: false, image_generation: false,
  code_interpreter: false, terminal: false, memory: false, builtin_tools: false, citations: false, status_updates: false,
};

/** The Radar's agents: the shared rules first, then the job. The delivery agents: who it is and what it does first, the house rules last. */
const systemFor = (spec, agent) => (agent.job.startsWith('You are {name}') ? `${agent.job.replace('{name}', agent.name)}\n\n${rulesFor(spec, agent)}` : `${rulesFor(spec, agent)}\n\n${agent.job}`);

/** The shared rules, with an agent's own reply format (eg JSON) in place of the plain-text one when it has one. */
function rulesFor(spec, agent) {
  const rules = spec.rules.replace('{name}', agent.name);
  if (!agent.reply) return rules;
  const at = rules.indexOf('Reply in plain text');
  if (at < 0) throw new Error('radarAgents.json: the shared rules no longer contain "Reply in plain text".');
  return `${rules.slice(0, at)}${agent.reply}`;
}

function formFor(spec, agent) {
  return {
    id: agent.id,
    base_model_id: agent.baseModel,
    name: agent.name,
    meta: {
      profile_image_url: '/static/favicon.png',
      description: agent.description,
      capabilities: NO_TOOLS,
      tags: [{ name: 'flightdeck' }],
    },
    params: { system: systemFor(spec, agent), temperature: agent.temperature },
    // No grants: private to the owner of this API key.
    access_grants: [],
    is_active: true,
  };
}

async function upsert(env, spec, agent) {
  const form = formFor(spec, agent);
  const found = await call(env, 'GET', `/api/v1/models/model?id=${encodeURIComponent(agent.id)}`);
  const r = found.ok && found.json?.id === agent.id
    ? await call(env, 'POST', `/api/v1/models/model/update?id=${encodeURIComponent(agent.id)}`, form)
    : await call(env, 'POST', '/api/v1/models/create', form);
  const verb = found.ok && found.json?.id === agent.id ? 'updated' : 'created';
  if (!r.ok) throw new Error(`${agent.id}: ${verb === 'created' ? 'create' : 'update'} failed, HTTP ${r.status}: ${r.text}`);
  console.log(`  ${verb}  ${agent.id}  (${agent.baseModel})`);
}

async function check(env, agent, question) {
  const r = await call(env, 'POST', '/api/chat/completions', {
    model: agent.id,
    stream: false,
    messages: [{ role: 'user', content: question }],
  });
  const reply = r.json?.choices?.[0]?.message?.content;
  if (!r.ok || typeof reply !== 'string') throw new Error(`${agent.id}: no answer, HTTP ${r.status}: ${r.text}`);
  console.log(`  answers  ${agent.id}: ${reply.replace(/\s+/g, ' ').trim().slice(0, 160)}`);
}

/** The planned agents share the pipeline's house rules. */
const withRules = (spec) => (spec.rulesFrom ? { ...spec, rules: JSON.parse(readFileSync(join(root, GROUPS.delivery.file), 'utf8')).rules } : spec);

function groupsAsked() {
  const at = process.argv.indexOf('--only');
  if (at < 0) return Object.values(GROUPS);
  const name = process.argv[at + 1];
  if (!Object.hasOwn(GROUPS, name ?? '')) throw new Error('--only takes radar, delivery or planned.');
  return [GROUPS[name]];
}

async function main() {
  const env = loadEnv();
  const groups = groupsAsked().map((g) => ({ ...g, spec: withRules(JSON.parse(readFileSync(join(root, g.file), 'utf8'))) }));
  const onlyCheck = process.argv.includes('--check');
  console.log(`Open WebUI: ${new URL(env.base).host}`);
  if (!onlyCheck) {
    console.log('Creating or updating agents:');
    for (const { spec } of groups) for (const agent of spec.agents) await upsert(env, spec, agent);
    // Open WebUI caches its model list; a new agent answers chats only after a refresh.
    await call(env, 'GET', '/api/models?refresh=true');
  }
  console.log('Checking each agent answers:');
  const all = groups.flatMap(({ spec, test }) => spec.agents.map((agent) => ({ agent, test })));
  // A few at a time: Open WebUI refuses a crowd.
  for (let i = 0; i < all.length; i += AT_ONCE) await Promise.all(all.slice(i, i + AT_ONCE).map(({ agent, test }) => check(env, agent, test)));
  console.log('All agents are ready.');
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
