import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { isDryRun } from './sh.ts';

export type State = {
  version: string;
  branch: string;
  /** Step ids that finished, with the time they finished. */
  done: Record<string, string>;
  vote?: { url: string; deadline: string };
  /** sha256 of the reviewed notes sources, recorded at the notes gate. */
  notesApproved?: Record<string, string>;
  /** Issue and PR numbers already put in the milestone, so an interrupted run resumes. */
  milestoneAssigned?: number[];
  bomVersion?: string;
  sitePr?: number;
  /** The "Prepare for next release" commit pushed after the release, or its PR when the branch only takes PRs. */
  nextReleaseCommit?: string;
  nextReleasePr?: number;
  /** The PR with the release commits, when the branch refused the push. */
  releasePr?: number;
  links?: { linkedin?: string; x?: string; bluesky?: string };
  invoiceAmount?: string;
  /** The react-jhipster version released with this release, and the GitHub reference the generator used before, to restore. */
  reactJhipsterVersion?: string;
  reactJhipsterRef?: string;
  /** JHipster Online's version for this release, once it's published, and its upgrade PR if main refused the push. */
  onlineVersion?: string;
  onlinePr?: number;
  /** The final checks that passed, by probe id, with when they passed. */
  live?: Record<string, string>;
  /** The release issue comment that shows the progress, which every run edits. */
  progressComment?: number;
};

export const stateDir = (): string => process.env.JHIPSTER_RELEASE_STATE_DIR ?? join(homedir(), '.jhipster-release');

export const statePath = (version: string): string => join(stateDir(), `${version}.json`);

export const loadState = (version: string, branch: string): State => {
  const path = statePath(version);
  if (!existsSync(path)) return { version, branch, done: {} };
  const state = JSON.parse(readFileSync(path, 'utf8')) as State;
  if (state.branch !== branch) {
    throw new Error(`${version} was started from ${state.branch}, not ${branch}. Pass --branch ${state.branch}, or delete ${path} to start over.`);
  }
  return state;
};

export const saveState = (state: State): void => {
  if (isDryRun()) return;
  const path = statePath(state.version);
  mkdirSync(dirname(path), { recursive: true });
  writeAtomically(path, `${JSON.stringify(state, null, 2)}\n`);
};

/** Writes the whole file or none of it, so a crash or power loss mid-write leaves the previous version to resume from. */
export const writeAtomically = (path: string, text: string): void => {
  const temp = `${path}.${process.pid}.tmp`;
  const fd = openSync(temp, 'w');
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
};

/** Links already posted for earlier releases, so a copied link from the last release is caught. */
const linksPath = (): string => join(stateDir(), 'posted-links.json');

export const postedLinks = (): Record<string, string> => (existsSync(linksPath()) ? JSON.parse(readFileSync(linksPath(), 'utf8')) : {});

export const recordLinks = (version: string, links: string[]): void => {
  if (isDryRun()) return;
  const all = postedLinks();
  for (const link of links) all[link] = version;
  mkdirSync(stateDir(), { recursive: true });
  writeAtomically(linksPath(), `${JSON.stringify(all, null, 2)}\n`);
};
