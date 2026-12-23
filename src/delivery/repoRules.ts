/**
 * What the Coding agent may write in a repository, and what it may never read there. Paths and shapes only: the
 * same rules hold when it writes, when files are read for it, and when a pull request is opened.
 */

export const isTestFile = (path: string): boolean => /(^|\/)(tests?|__tests__|spec)\/|[._-](test|spec)\.[a-z]+$|Test\.(php|java|kt)$|_test\.(dart|go|py)$|(^|\/)test_[^/]+\.py$/i.test(path);

/** Keys, passwords and settings that hold them. The agent never sees these, whatever a request asks for. */
const PRIVATE = /(^|\/)(\.env(?!\.(?:example|sample|template)$)[^/]*|[^/]+\.env(?:\.[^/]*)?|\.git-credentials|\.dockercfg|secrets?\.(?:ya?ml|json|toml|ini|properties|txt)|appsettings[^/]*\.json|application-[^/]*\.(properties|ya?ml)|wp-config[^/]*\.php|local\.properties|google-services\.json|GoogleService-Info\.plist|\.npmrc|\.netrc|\.pgpass|\.htpasswd|id_(rsa|dsa|ecdsa|ed25519)[^/]*|[^/]*(credential|service[-_]?account)[^/]*\.(json|ya?ml|csv|txt)|[^/]*\.local\.[^/]+|[^/]*\.tf(state|vars)[^/]*|auth\.json)$|(^|\/)(\.aws|\.ssh|secrets?)\/|\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk)$/i;
export const isPrivate = (path: string): boolean => PRIVATE.test(path);

/** Pipelines, hooks, and what an editor or an assistant runs by itself when somebody opens the folder. */
const FOLDERS = /(^|\/)(\.git|\.github|\.gitlab|\.circleci|\.buildkite|\.husky|\.vscode|\.idea|\.devcontainer|\.claude|\.cursor|\.yarn|node_modules|vendor)(\/|$)/i;
/** Pipelines, containers and hooks: they run with the pipeline's own rights. */
const PIPELINES = /(^|\/)(buildspec[^/]*\.ya?ml|appspec\.ya?ml|amplify\.ya?ml|cloudbuild\.ya?ml|\.gitlab-ci\.yml|\.travis\.yml|\.drone\.yml|azure-pipelines[^/]*\.ya?ml|bitbucket-pipelines\.yml|Jenkinsfile[^/]*|Dockerfile[^/]*|docker-compose[^/]*\.ya?ml|Makefile|Procfile|render\.ya?ml|vercel\.json|netlify\.toml|fly\.toml|serverless\.ya?ml|samconfig\.toml|\.pre-commit-config\.ya?ml|lefthook[^/]*\.ya?ml|\.mcp\.json|\.gitattributes|\.gitmodules)$/i;
/** What gets installed, and the commands that run by themselves around it. New packages go in "packages", for a person. */
const PACKAGES = /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|composer\.json|go\.sum|binding\.gyp|setup\.py|\.yarnrc[^/]*|\.pnpmfile\.[cm]?js|\.npmrc|[^/]+\.lock|[^/]+\.lockb?)$/i;
export const isForPeople = (path: string): boolean => FOLDERS.test(path) || PIPELINES.test(path) || PACKAGES.test(path) || isPrivate(path);

/** What a new project cannot start without. An existing one has it already, and people look after it. */
export const isPackageList = (path: string): boolean => /(^|\/)(package\.json|composer\.json)$/i.test(path);

/** Commands a person starts. Anything else in "scripts" could start by itself, eg after an install. */
const STARTED_BY_HAND = /^(?:start|dev|build|test|lint|format|typecheck|coverage|serve|preview|migrate|seed|e2e)(?::[a-z0-9:-]+)?$/;
/** A version from the registry. A web address, a folder or a repository brings code nobody chose. */
const A_VERSION = /^[\^~<>=v]*\s?\d[\w.+-]*(?:\s*(?:\|\||\s|,)\s*[\^~<>=v]*\d[\w.+-]*)*$|^\*$/;
const NEEDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'require', 'require-dev'] as const;
const record = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** What is wrong with the package list of a new project, for the agent; null when nothing is. */
export function packageListProblem(content: string): string | null {
  let list: Record<string, unknown>;
  try {
    list = record(JSON.parse(content));
  } catch {
    return 'it is not valid JSON';
  }
  const odd = Object.keys(record(list.scripts)).filter((k) => !STARTED_BY_HAND.test(k));
  if (odd.length) return `leave out the scripts ${odd.join(', ').slice(0, 200)}. Only what a person starts: start, dev, build, test, lint, format, typecheck, coverage, serve, preview, migrate, seed, e2e (also as test:unit)`;
  const from = NEEDS.flatMap((n) => Object.entries(record(list[n]))).filter(([name, v]) => !/^(?:php|ext-[\w-]+)$/.test(name) && !(typeof v === 'string' && v.length <= 60 && A_VERSION.test(v))).map(([name]) => name);
  if (from.length) return `give ${from.join(', ').slice(0, 200)} a plain version number from the registry`;
  const people = ['gypfile', 'repositories', 'workspaces', 'overrides', 'resolutions', 'pnpm', 'bundleDependencies'].filter((k) => k in list);
  if (people.length || 'allow-plugins' in record(list.config)) return `leave out ${[...people, ...('allow-plugins' in record(list.config) ? ['config.allow-plugins'] : [])].join(', ')}: that is for people`;
  return null;
}

const KEYS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /\bAKIA[0-9A-Z]{16}\b/, /\bgh[pousr]_[A-Za-z0-9]{30,}/, /\bgithub_pat_[A-Za-z0-9_]{30,}/, /\bsk-[A-Za-z0-9_-]{24,}/, /\bATATT[A-Za-z0-9_=-]{20,}/, /\bAIza[0-9A-Za-z_-]{30,}/,
  /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^\s:@/'"]+:[^\s@'"$]{4,}@/i,
];
const PASSWORD = /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token)\b["']?\s*[:=]\s*["'][^"'\s${}]{8,}["']/i;

/** A secret that falls back to a value in the code: everybody who reads the code knows it. */
const SECRET_NAME = '[A-Z0-9_]*(?:SECRET|PASSWORD|PASSWD|TOKEN|API_?KEY|PRIVATE_?KEY|SIGNING_?KEY|SECRET_?KEY)[A-Z0-9_]*';
const FALLBACKS: readonly RegExp[] = [
  new RegExp(`(?:getenv|environ\\.get|\\benv|config)\\(\\s*["']${SECRET_NAME}["']\\s*,\\s*(?:default\\s*=\\s*)?["'][^"']+["']`),
  new RegExp(`(?:process\\.env|import\\.meta\\.env)(?:\\.${SECRET_NAME}|\\[["']${SECRET_NAME}["']\\])\\s*(?:\\?\\?|\\|\\|)\\s*["'\`][^"'\`]+["'\`]`),
];

/** The shape of a real key. */
export const holdsKey = (content: string): boolean => KEYS.some((k) => k.test(content));
/** A database on the reader's own computer: nobody else gets anywhere with its password. */
const ON_THIS_COMPUTER = /\b(?:postgres(?:ql)?|mysql|mongodb|redis):\/\/[^\s:@/'"]+:[^\s@'"$]+@(?:localhost|127\.0\.0\.1)(?=[:/?'"`\s]|$)/gi;
const isExample = (path: string): boolean => /(^|\/)\.env\.example$/.test(path);
/** Test files hold made-up passwords. Only the shapes of real keys, and the way into a real database, count there. */
const holds = (path: string, content: string, writtenOut: readonly RegExp[]): boolean =>
  holdsKey(isTestFile(path) || isExample(path) ? content.replace(ON_THIS_COMPUTER, '') : content) || (!isTestFile(path) && writtenOut.some((p) => p.test(content)));
/** A file no agent is given: a real key in it, or a password written out. */
export const staysClosed = (path: string, content: string): boolean => holds(path, content, [PASSWORD]);
export const holdsSecret = (f: { path: string; content: string }): boolean => holds(f.path, f.content, [PASSWORD, ...FALLBACKS]);
