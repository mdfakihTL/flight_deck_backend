import {
  type Commit, CodeCommitClient, CreateBranchCommand, CreateCommitCommand, CreatePullRequestCommand, CreateRepositoryCommand, GetBranchCommand, GetCommitCommand, GetDifferencesCommand, GetFileCommand,
  GetMergeConflictsCommand, GetPullRequestCommand, GetRepositoryCommand, ListPullRequestsCommand, MergePullRequestByThreeWayCommand,
} from '@aws-sdk/client-codecommit';
import { UpstreamError } from '../radar/upstream.js';
import { asText, assertFree, assertOurs, isSigned, MAX_CHANGED_FILES, MAX_FILE_BYTES, nameTaken, PACK_FOLDER, readable, signed, sortChanges, type CodeHome, type CodeHost, type NewRepository } from './codeHost.js';

/**
 * TLE's in-house AWS as a home for code: CodeCommit in India. The login is AWS's own chain (a role on the server,
 * or the usual AWS settings), so no key passes through FlightDeck. A new repository gets TLE's three branches,
 * dev, uat and master, and work starts from dev. CodeCommit has no draft pull requests: where it matters the title says so.
 */

export interface CodeCommitAccount {
  region: string;
}
/** Only what is used, so a test can stand in for AWS. */
export type AwsSend = Pick<CodeCommitClient, 'send'>;

const FIRST_BRANCH = 'master';
export const AWS_BASE_BRANCH = 'dev';
const OTHER_BRANCHES = ['uat', AWS_BASE_BRANCH] as const;
const MAX_PAGES = 100;
const MAX_OPEN_PULLS = 200;
const MAX_OWN_COMMITS = 50;
/** What CodeCommit takes. The commit has room for the whole text. */
const MAX_TITLE = 100;
const MAX_DESCRIPTION = 1_000;
const MORE = '\n\n[The rest is in FlightDeck.]';
/** Git's mode for a symbolic link. */
const LINK = '120000';

const nameOf = (e: unknown): string => (e instanceof Error ? e.name : '');
const LOGIN = /UnrecognizedClient|InvalidClientTokenId|InvalidSignature|ExpiredToken|CredentialsProvider|TokenRefreshRequired|IncompleteSignature/;

function explained(e: unknown): Error {
  if (e instanceof UpstreamError) return e;
  const name = nameOf(e);
  if (LOGIN.test(name)) return new UpstreamError('codecommit', 'AWS refused FlightDeck’s login: it is wrong, missing or has run out. Sign in to AWS again on the server, then try once more.', 401);
  if (/^TipOfSourceReferenceIsDifferent/.test(name)) return new UpstreamError('codecommit', 'The branch changed after it was reviewed.', 409);
  if (/^(ManualMergeRequired|PullRequestApprovalRulesNotSatisfied|ConcurrentReferenceUpdate)/.test(name)) return new UpstreamError('codecommit', 'CodeCommit would not merge it: a conflict, or an approval rule of the repository.', 405);
  if (/AccessDenied/.test(name)) return new UpstreamError('codecommit', 'FlightDeck’s AWS login may not do this in CodeCommit. docs/code-homes.md lists the rights it needs.', 403);
  if (/DoesNotExist/.test(name)) return new UpstreamError('codecommit', 'CodeCommit has no such repository, branch or file.', 404);
  if (/Timeout|Networking|ECONN|ENOTFOUND/i.test(`${name} ${e instanceof Error ? e.message : ''}`)) return new UpstreamError('codecommit', 'AWS CodeCommit could not be reached.');
  return new UpstreamError('codecommit', `AWS CodeCommit answered with an error (${name.replace(/Exception$/, '') || 'unknown'}).`, 502);
}

const asked = async <T>(work: Promise<T>): Promise<T> =>
  work.catch((e: unknown) => {
    throw explained(e);
  });
/** The answer, or null when AWS says it does not exist (or, for a branch, that it is there already). */
const unless = async <T>(names: RegExp, work: Promise<T>): Promise<T | null> =>
  work.catch((e: unknown) => {
    if (names.test(nameOf(e))) return null;
    throw explained(e);
  });

const consoleUrl = (region: string, repo: string, rest: string): string => `https://${region}.console.aws.amazon.com/codesuite/codecommit/repositories/${encodeURIComponent(repo)}/${rest}?region=${region}`;

export function createCodeCommitHost(cfg: { repo: string; baseBranch: string; region: string }, aws: AwsSend): CodeHost {
  const repositoryName = cfg.repo;
  const headOf = async (branchName: string): Promise<string | null> => (await unless(/^BranchDoesNotExist/, aws.send(new GetBranchCommand({ repositoryName, branchName }))))?.branch?.commitId ?? null;
  const fileAt = (filePath: string, commitSpecifier: string) => unless(/^(FileDoesNotExist|FileTooLarge|FolderDoesNotExist)/, aws.send(new GetFileCommand({ repositoryName, filePath, commitSpecifier })));

  /** Compared with nothing, every file is a difference: that is the list of files. */
  async function differencesOf(between: { beforeCommitSpecifier?: string | undefined; afterCommitSpecifier: string }): Promise<{ path: string; link: boolean; added: boolean }[]> {
    const paths: { path: string; link: boolean; added: boolean }[] = [];
    let NextToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const got = await asked(aws.send(new GetDifferencesCommand({ repositoryName, ...between, ...(NextToken ? { NextToken } : {}) })));
      paths.push(...(got.differences ?? []).flatMap((d) => (d.afterBlob?.path ? [{ path: d.afterBlob.path, link: d.afterBlob.mode === LINK, added: d.changeType === 'A' }] : [])));
      NextToken = got.NextToken;
      if (!NextToken) return paths;
    }
    return paths;
  }

  async function openPullOf(branch: string): Promise<string | null> {
    const { pullRequestIds = [] } = await asked(aws.send(new ListPullRequestsCommand({ repositoryName, pullRequestStatus: 'OPEN' })));
    for (const pullRequestId of pullRequestIds.slice(0, MAX_OPEN_PULLS)) {
      const { pullRequest } = await asked(aws.send(new GetPullRequestCommand({ pullRequestId })));
      if (pullRequest?.pullRequestTargets?.some((t) => t.sourceReference === `refs/heads/${branch}`)) return pullRequestId;
    }
    return null;
  }

  const read: CodeHost['read'] = async (path, commit) => {
    if (readable([path]).length === 0) return null;
    const f = await fileAt(path, commit);
    return !f?.fileContent || f.fileContent.length > MAX_FILE_BYTES ? null : asText(path, f.fileContent);
  };

  /** The newest commit that this one shares with the base branch. */
  const baseOf = async (head: string): Promise<string> =>
    (await asked(aws.send(new GetMergeConflictsCommand({ repositoryName, destinationCommitSpecifier: cfg.baseBranch, sourceCommitSpecifier: head, mergeOption: 'THREE_WAY_MERGE' })))).baseCommitId ?? '';

  /** The branch was made, and then nothing came on it: a push that broke halfway. All it has is in the base branch too. */
  const isOnlyBase = async (head: string): Promise<boolean> => (await baseOf(head)) === head;

  return {
    home: 'aws',
    repo: cfg.repo,
    async tree() {
      const commit = await headOf(cfg.baseBranch);
      if (!commit) throw new UpstreamError('codecommit', `There is no branch “${cfg.baseBranch}” in the repository.`, 404);
      const all = await differencesOf({ afterCommitSpecifier: commit });
      // A link could point at a file that stays closed, so it is taken but never read.
      return { commit, taken: all.map((f) => f.path), paths: readable(all.filter((f) => !f.link).map((f) => f.path)) };
    },
    read,
    async commit(c) {
      if (c.branch === cfg.baseBranch) throw new UpstreamError('codecommit', 'FlightDeck never writes to the base branch.', 400);
      const there = await headOf(c.branch);
      if (there && there !== c.from && !(await isOnlyBase(there))) assertOurs(there, (await asked(aws.send(new GetCommitCommand({ repositoryName, commitId: there })))).commit?.message ?? '', c);
      await assertFree(c.files, async (path) => (await fileAt(path, c.from)) !== null);
      if (!there) await asked(aws.send(new CreateBranchCommand({ repositoryName, branchName: c.branch, commitId: c.from })));
      const parent = there ?? c.from;
      const gone = (await Promise.all((c.remove ?? []).map(async (path) => ((await fileAt(path, parent)) === null ? null : path)))).filter((p) => p !== null);
      if (c.files.length === 0 && gone.length === 0) return parent;
      // The same files again change nothing, and that is fine.
      const made = await unless(/^NoChange/, aws.send(new CreateCommitCommand({
        repositoryName, branchName: c.branch, parentCommitId: parent, authorName: 'FlightDeck', commitMessage: signed(c.message),
        putFiles: c.files.map((f) => ({ filePath: f.path, fileMode: 'NORMAL', fileContent: Buffer.from(f.content, 'utf8') })),
        ...(gone.length ? { deleteFiles: gone.map((filePath) => ({ filePath })) } : {}),
      })));
      return made?.commitId ?? parent;
    },
    async changes(branch) {
      const head = await headOf(branch);
      if (!head) return null;
      const { baseCommitId: beforeCommitSpecifier } = await asked(aws.send(new GetMergeConflictsCommand({ repositoryName, destinationCommitSpecifier: cfg.baseBranch, sourceCommitSpecifier: head, mergeOption: 'THREE_WAY_MERGE' })));
      const files = (await differencesOf({ beforeCommitSpecifier, afterCommitSpecifier: head })).filter((f) => !f.path.startsWith(PACK_FOLDER));
      return sortChanges(head, await Promise.all(files.map(async (f, n) => ({ path: f.path, added: f.added, bytes: n < MAX_CHANGED_FILES ? ((await fileAt(f.path, head))?.fileContent ?? null) : null }))));
    },
    // CodeCommit has no checks of its own on a commit.
    build: async () => null,
    async origin(branch) {
      const head = await headOf(branch);
      if (!head) return null;
      const from = await baseOf(head);
      let at: string | undefined = head;
      for (let n = 0; at && at !== from; n += 1) {
        const commit: Commit | undefined = n < MAX_OWN_COMMITS ? (await asked(aws.send(new GetCommitCommand({ repositoryName, commitId: at })))).commit : undefined;
        // Somebody's commit or merge, or more commits than FlightDeck makes on a branch.
        if (!commit || !isSigned(commit.message ?? '') || commit.parents?.length !== 1) return { from, ours: false };
        [at] = commit.parents;
      }
      return { from, ours: true };
    },
    async openPull(p) {
      const id = (await openPullOf(p.branch)) ?? (await asked(aws.send(new CreatePullRequestCommand({
        title: `${p.draft ? 'Draft: ' : ''}${p.title}`.slice(0, MAX_TITLE), description: p.body.length > MAX_DESCRIPTION ? `${p.body.slice(0, MAX_DESCRIPTION - MORE.length)}${MORE}` : p.body, targets: [{ repositoryName, sourceReference: p.branch, destinationReference: cfg.baseBranch }],
      })))).pullRequest?.pullRequestId;
      if (!id) throw new UpstreamError('codecommit', 'CodeCommit took the branch but opened no pull request.', 502);
      return consoleUrl(cfg.region, cfg.repo, `pull-requests/${id}/details`);
    },
    async merge(branch, head, commitMessage) {
      // Merged before, by us just before something broke, or by people: all of it is in the base branch.
      if (await isOnlyBase(head)) return;
      if ((await headOf(branch)) !== head) throw new UpstreamError('codecommit', 'The branch changed after it was reviewed.', 409);
      const pullRequestId = await openPullOf(branch);
      if (!pullRequestId) throw new UpstreamError('codecommit', 'The pull request was closed without a merge.', 405);
      await asked(aws.send(new MergePullRequestByThreeWayCommand({ repositoryName, pullRequestId, sourceCommitId: head, commitMessage, authorName: 'FlightDeck' })));
    },
  };
}

export function createCodeCommitHome(cfg: CodeCommitAccount, aws: AwsSend = new CodeCommitClient({ region: cfg.region, maxAttempts: 3 })): CodeHome {
  const { region } = cfg;

  async function repositoryFor(r: NewRepository): Promise<void> {
    const repositoryDescription = `${r.about.replace(/\s+/g, ' ').slice(0, 700)} (${r.mark})`;
    const made = await unless(/^RepositoryNameExists/, aws.send(new CreateRepositoryCommand({ repositoryName: r.name, repositoryDescription, tags: { 'made-by': 'flightdeck' } })));
    if (made) return;
    const { repositoryMetadata: there } = await asked(aws.send(new GetRepositoryCommand({ repositoryName: r.name })));
    if (!there?.repositoryDescription?.endsWith(`(${r.mark})`)) throw nameTaken(r.name, 'in CodeCommit');
  }

  return {
    id: 'aws',
    open: (repo, baseBranch) => createCodeCommitHost({ repo, baseBranch, region }, aws),
    async make(r) {
      await repositoryFor(r);
      const at = async (branchName: string): Promise<string | undefined> => (await unless(/^BranchDoesNotExist/, aws.send(new GetBranchCommand({ repositoryName: r.name, branchName }))))?.branch?.commitId;
      const first =
        (await at(FIRST_BRANCH)) ??
        (await asked(aws.send(new CreateCommitCommand({
          repositoryName: r.name, branchName: FIRST_BRANCH, authorName: 'FlightDeck', commitMessage: `chore: start ${r.name} (${r.mark})`,
          putFiles: [{ filePath: 'README.md', fileMode: 'NORMAL', fileContent: Buffer.from(`# ${r.name}\n\n${r.about}\n`, 'utf8') }],
        })))).commitId;
      if (!first) throw new UpstreamError('codecommit', 'CodeCommit took no first commit.', 502);
      for (const branchName of OTHER_BRANCHES) await unless(/^BranchNameExists/, aws.send(new CreateBranchCommand({ repositoryName: r.name, branchName, commitId: first })));
      return { repo: r.name, url: consoleUrl(region, r.name, 'browse'), baseBranch: AWS_BASE_BRANCH };
    },
  };
}
