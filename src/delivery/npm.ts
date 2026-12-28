import semver from 'semver';
import { readCapped, UpstreamError, type Fetch } from '../radar/upstream.js';

/** What the public npm registry says about a package. Only the package's name is sent there. */

export interface PackageFacts {
  /** The one that was asked about, or else the newest its makers published for everybody. */
  version: string;
  /** What has to be there next to it, and in which versions. */
  peers: Readonly<Record<string, string>>;
  /** It brings its own TypeScript types. */
  types: boolean;
  deprecated: boolean;
  /** It runs a command of its own on the computer that installs it. */
  runsAtInstall: boolean;
  /** Downloads in the last week. Null: not known. */
  weekly: number | null;
}
export interface PackageIndex {
  /** Null when npm has no such package, or not in this version. */
  look: (name: string, version?: string) => Promise<PackageFacts | null>;
}

/** Asks about each package once. For one job: tomorrow there may be a newer version. */
export function remembering(index: PackageIndex): PackageIndex {
  const known = new Map<string, Promise<PackageFacts | null>>();
  return {
    look: (name, version) => {
      const key = `${name}@${version ?? ''}`;
      const asked = known.get(key) ?? index.look(name, version);
      known.set(key, asked);
      return asked;
    },
  };
}

/** Old packages have capitals in their names. */
const NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/i;
const MAX_NAME = 214;
export const isPackageName = (name: string): boolean => name.length <= MAX_NAME && NAME.test(name);

const MAX_BYTES = 1_000_000;
const TIMEOUT_MS = 15_000;
const obj = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

export function npmIndex(fetchImpl: Fetch = fetch): PackageIndex {
  const ask = async (url: string): Promise<Record<string, unknown> | null> => {
    const silent = (why: string): UpstreamError => new UpstreamError('npm', `npm did not answer (${why}), so the versions of new packages are not known yet.`);
    const res = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) }).catch(() => {
      throw silent('no connection');
    });
    if (res.status === 404) return null;
    if (!res.ok) throw silent(String(res.status));
    const text = await readCapped(res, MAX_BYTES);
    try {
      return obj(JSON.parse(text ?? ''));
    } catch {
      throw silent('not readable');
    }
  };
  /** Nice to know: without it the package is looked at all the same. */
  const weekly = async (name: string): Promise<number | null> => {
    const n = (await ask(`https://api.npmjs.org/downloads/point/last-week/${name}`).catch(() => null))?.downloads;
    return typeof n === 'number' ? n : null;
  };
  return {
    look: async (name, wanted) => {
      if (!isPackageName(name) || (wanted !== undefined && !semver.valid(wanted))) return null;
      const [m, downloads] = await Promise.all([ask(`https://registry.npmjs.org/${name.replace('/', '%2F')}/${wanted ?? 'latest'}`), weekly(name)]);
      if (!m) return null;
      const version = semver.valid(typeof m.version === 'string' ? m.version : null);
      if (!version) throw new UpstreamError('npm', `npm did not answer with a version of ${name}.`);
      const optional = obj(m.peerDependenciesMeta);
      const peers = Object.entries(obj(m.peerDependencies)).flatMap(([peer, range]) => (typeof range === 'string' && obj(optional[peer]).optional !== true ? [[peer, range] as const] : []));
      const scripts = obj(m.scripts);
      return {
        version, peers: Object.fromEntries(peers), weekly: downloads, deprecated: Boolean(m.deprecated),
        types: Boolean(m.types ?? m.typings) || JSON.stringify(m.exports ?? '').includes('"types"'),
        runsAtInstall: ['preinstall', 'install', 'postinstall'].some((s) => typeof scripts[s] === 'string'),
      };
    },
  };
}
