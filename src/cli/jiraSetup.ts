import { ConfigError, loadConfig, loadDotEnv } from '../config.js';
import { createJiraClient } from '../jira/jiraClient.js';
import { UpstreamError } from '../radar/upstream.js';

/**
 * npm run jira:setup: checks the Jira token, makes the test project if it is not there, and checks that the
 * project has what the delivery link needs. Safe to run again: a project that exists is left as it is.
 */

/** Jira's own team-managed Kanban: Epic, Task and Subtask, and a board with To Do, In Progress and Done. */
const TEMPLATE = 'com.pyxis.greenhopper.jira:gh-simplified-agility-kanban';
const NAME = 'FlightDeck Test';
const ABOUT = 'Requests from FlightDeck’s delivery pipeline: each is an epic with its BRD, architecture and stories. Changes here and in FlightDeck follow each other.';

const say = (line: string): void => void process.stdout.write(`${line}\n`);

async function main(): Promise<void> {
  loadDotEnv();
  const { jira: cfg, jiraMissing } = loadConfig(process.env);
  if (!cfg) throw new ConfigError(`Set ${(jiraMissing.length ? jiraMissing : ['JIRA_BASE_URL', 'JIRA_EMAIL', 'JIRA_API_TOKEN']).join(', ')} in .env first.`);
  const jira = createJiraClient(cfg);
  const me = await jira.myself();
  say(`Jira: ${new URL(cfg.base).host}, as ${me.name}`);

  let project = await jira.project();
  if (project) {
    say(`Project ${project.key} “${project.name}” is already there.`);
  } else {
    try {
      await jira.createProject({ name: NAME, template: TEMPLATE, leadAccountId: me.accountId, description: ABOUT });
    } catch (e) {
      if (!(e instanceof UpstreamError)) throw e;
      throw new ConfigError(`${e.message}\nMake it by hand instead: Jira → Projects → Create project → Kanban → team-managed, name “${NAME}”, key ${cfg.projectKey}. Then run this again.`);
    }
    project = await jira.project();
    say(`Made project ${cfg.projectKey} “${NAME}”.`);
  }
  if (!project) throw new ConfigError('Jira says the project was made, but does not show it. Run this again in a minute.');

  const at = (level: number): string => project?.types.filter((t) => t.level === level).map((t) => t.name).join(', ') || 'none';
  say(`Epics: ${at(1)} · items: ${at(0)} · sub-tasks: ${at(-1)}`);
  if (at(0) === 'none') throw new ConfigError('The project has no ordinary item type (Task or Story): add one in its settings.');
  say(`People on it: ${(await jira.people()).length}`);
  say(`Open it: ${jira.browse(project.key)}`);
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
