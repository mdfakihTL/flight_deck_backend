import type { AwsSend } from '../src/delivery/codeCommitHome.js';

/** AWS CodeCommit in memory: enough of it to make a repository, read it and propose a change, with its own errors. */

interface Commit {
  parent: string | undefined;
  message: string;
  files: ReadonlyMap<string, Uint8Array>;
}
interface Repo {
  description: string;
  branches: Map<string, string>;
  commits: Map<string, Commit>;
}
interface Pull {
  repo: string;
  source: string;
  target: string;
  title: string;
  description: string;
}
type Input = Record<string, unknown>;

const no = (name: string): Error => Object.assign(new Error(name), { name });

export interface FakeCodeCommit {
  aws: AwsSend;
  repos: Map<string, Repo>;
  pulls: Map<string, Pull>;
  calls: string[];
  /** Every call fails with this from now on. */
  break: (name: string | null, only?: string) => void;
  /** Somebody else's commit. */
  commit: (repo: string, branch: string, message: string, files: Record<string, string>) => void;
  textAt: (repo: string, branch: string, path: string) => string | undefined;
}

export function fakeCodeCommit(pageSize = 2): FakeCodeCommit {
  const repos = new Map<string, Repo>();
  const pulls = new Map<string, Pull>();
  const calls: string[] = [];
  let broken: { name: string; only: string | undefined } | null = null;
  let n = 0;
  const repoOf = (i: Input): Repo => {
    const r = repos.get(String(i.repositoryName));
    if (!r) throw no('RepositoryDoesNotExistException');
    return r;
  };
  const add = (r: Repo, branch: string, parent: string | undefined, message: string, files: readonly [string, Uint8Array][], gone: readonly string[] = []): string => {
    n += 1;
    const id = `c${n}`;
    r.commits.set(id, { parent, message, files: new Map([...(parent ? (r.commits.get(parent)?.files ?? []) : []), ...files].filter(([p]) => !gone.includes(p))) });
    r.branches.set(branch, id);
    return id;
  };
  const answers: Record<string, (i: Input) => unknown> = {
    CreateRepositoryCommand: (i) => {
      if (repos.has(String(i.repositoryName))) throw no('RepositoryNameExistsException');
      repos.set(String(i.repositoryName), { description: String(i.repositoryDescription), branches: new Map(), commits: new Map() });
      return { repositoryMetadata: {} };
    },
    GetRepositoryCommand: (i) => ({ repositoryMetadata: { repositoryDescription: repoOf(i).description } }),
    GetBranchCommand: (i) => {
      const commitId = repoOf(i).branches.get(String(i.branchName));
      if (!commitId) throw no('BranchDoesNotExistException');
      return { branch: { commitId } };
    },
    CreateBranchCommand: (i) => {
      const r = repoOf(i);
      if (r.branches.has(String(i.branchName))) throw no('BranchNameExistsException');
      r.branches.set(String(i.branchName), String(i.commitId));
      return {};
    },
    CreateCommitCommand: (i) => {
      const r = repoOf(i);
      const head = r.branches.get(String(i.branchName));
      if (head !== i.parentCommitId) throw no('ParentCommitIdOutdatedException');
      const files = (i.putFiles as { filePath: string; fileContent: Uint8Array }[]).map((f): [string, Uint8Array] => [f.filePath, f.fileContent]);
      const before = head ? r.commits.get(head)?.files : undefined;
      const gone = ((i.deleteFiles ?? []) as { filePath: string }[]).map((f) => f.filePath);
      if (before && gone.length === 0 && files.every(([p, c]) => Buffer.compare(before.get(p) ?? Buffer.alloc(0), c) === 0)) throw no('NoChangeException');
      return { commitId: add(r, String(i.branchName), head, String(i.commitMessage), files, gone) };
    },
    GetCommitCommand: (i) => {
      const c = repoOf(i).commits.get(String(i.commitId));
      return { commit: { message: c?.message, parents: c?.parent ? [c.parent] : [] } };
    },
    GetDifferencesCommand: (i) => {
      const before = repoOf(i).commits.get(String(i.beforeCommitSpecifier ?? ''))?.files;
      const all = [...(repoOf(i).commits.get(String(i.afterCommitSpecifier))?.files ?? [])].filter(([p, c]) => !before || Buffer.compare(before.get(p) ?? Buffer.alloc(0), c) !== 0).map(([p]) => p);
      const from = Number(i.NextToken ?? 0);
      return { differences: all.slice(from, from + pageSize).map((path) => ({ changeType: before?.has(path) ? 'M' : 'A', afterBlob: { path } })), ...(from + pageSize < all.length ? { NextToken: String(from + pageSize) } : {}) };
    },
    GetFileCommand: (i) => {
      const fileContent = repoOf(i).commits.get(String(i.commitSpecifier))?.files.get(String(i.filePath));
      if (!fileContent) throw no('FileDoesNotExistException');
      return { fileContent };
    },
    ListPullRequestsCommand: (i) => ({ pullRequestIds: [...pulls].filter(([, p]) => p.repo === i.repositoryName).map(([id]) => id) }),
    GetPullRequestCommand: (i) => ({ pullRequest: { pullRequestTargets: [{ sourceReference: pulls.get(String(i.pullRequestId))?.source }] } }),
    GetMergeConflictsCommand: (i) => {
      const r = repoOf(i);
      const line = (from: string | undefined): string[] => (from ? [from, ...line(r.commits.get(from)?.parent)] : []);
      const base = line(r.branches.get(String(i.destinationCommitSpecifier)));
      return { mergeable: true, baseCommitId: line(String(i.sourceCommitSpecifier)).find((c) => base.includes(c)) };
    },
    MergePullRequestByThreeWayCommand: (i) => {
      const p = pulls.get(String(i.pullRequestId));
      const r = repoOf(i);
      if (!p) throw no('PullRequestDoesNotExistException');
      const files = r.commits.get(r.branches.get(p.source.replace('refs/heads/', '')) ?? '')?.files ?? new Map();
      add(r, p.target, r.branches.get(p.target), String(i.commitMessage), [...files]);
      pulls.delete(String(i.pullRequestId));
      return {};
    },
    CreatePullRequestCommand: (i) => {
      // AWS's own limits.
      if (String(i.title).length > 100) throw no('InvalidTitleException');
      if (String(i.description).length > 1_000) throw no('InvalidDescriptionException');
      const t = (i.targets as { repositoryName: string; sourceReference: string; destinationReference: string }[])[0];
      const id = String(pulls.size + 1);
      if (t) pulls.set(id, { repo: t.repositoryName, source: `refs/heads/${t.sourceReference}`, target: t.destinationReference, title: String(i.title), description: String(i.description) });
      return { pullRequest: { pullRequestId: id } };
    },
  };
  const send = async (command: { constructor: { name: string }; input: Input }): Promise<unknown> => {
    calls.push(command.constructor.name);
    if (broken && (!broken.only || broken.only === command.constructor.name)) throw no(broken.name);
    const answer = answers[command.constructor.name];
    if (!answer) throw new Error(`the fake does not know ${command.constructor.name}`);
    return answer(command.input);
  };
  return {
    aws: { send } as unknown as AwsSend,
    repos, pulls, calls,
    break: (name, only) => {
      broken = name === null ? null : { name, only };
    },
    commit: (repo, branch, message, files) => {
      const r = repoOf({ repositoryName: repo });
      add(r, branch, r.branches.get(branch), message, Object.entries(files).map(([p, c]) => [p, Buffer.from(c)]));
    },
    textAt: (repo, branch, path) => {
      const r = repoOf({ repositoryName: repo });
      const f = r.commits.get(r.branches.get(branch) ?? '')?.files.get(path);
      return f ? Buffer.from(f).toString('utf8') : undefined;
    },
  };
}
