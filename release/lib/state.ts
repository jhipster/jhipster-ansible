import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, linkSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { isDryRun } from './sh.ts';

export type State = {
  version: string;
  branch: string;
  /** Step ids that finished, with the time they finished. */
  done: Record<string, string>;
  vote?: { url: string; deadline: string };
  /** The release issue's number. */
  issue?: number;
  /** sha256 of the reviewed notes sources, recorded at the notes gate. */
  notesApproved?: Record<string, string>;
  /** Issue and PR numbers already put in the milestone, so an interrupted run resumes. */
  milestoneAssigned?: number[];
  bomVersion?: string;
  sitePr?: number;
  /** What the tool last put on GitHub for review: sha256 of the draft release's body, and the site PR's commit. */
  draftNotes?: string;
  siteHead?: string;
  /** The npm dist-tag shown at the summary. */
  distTag?: string;
  /** The documentation archive deployment the final checks reran, which they do once. */
  archiveRerun?: number;
  /** You chose to remove unused Docker images. */
  docker?: boolean;
  /** The tagged commit you approved for pushing and publishing. */
  approved?: string;
  /** The "Prepare for next release" commit pushed after the release, or its PR when the branch only takes PRs. */
  nextReleaseCommit?: string;
  /** You chose to push "Prepare for next release" yourself. */
  nextReleaseSkipped?: boolean;
  nextReleasePr?: number;
  /** The PR with the release commits, when the branch refused the push. */
  releasePr?: number;
  links?: { linkedin?: string; x?: string; bluesky?: string };
  invoiceAmount?: string;
  /** The react-jhipster version released with this release, and the GitHub reference the generator used before, to restore. */
  reactJhipsterVersion?: string;
  /** react-jhipster's release PR, which publishes that version. */
  reactJhipsterPr?: number;
  reactJhipsterRef?: string;
  /** JHipster Online's version for this release, once it's published, and its upgrade PR if main refused the push. */
  onlineVersion?: string;
  /** You chose to leave JHipster Online alone. */
  onlineSkipped?: boolean;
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

const isRunning = (pid: number): boolean => {
  try {
    return pid > 0 && process.kill(pid, 0);
  } catch {
    return false;
  }
};

/** Creates `path` as another name for a file, unless it exists. */
const link = (file: string, path: string): boolean => {
  try {
    linkSync(file, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return false;
  }
};

/**
 * Lets one process at a time work on a release. Each one keeps the state in memory and saves all of it, so the
 * milestone job would overwrite what a release run saved in the meantime. Take the lock before loading the state.
 */
export const lockState = async (version: string, pause: () => Promise<unknown> = () => sleep(5000)): Promise<void> => {
  if (isDryRun()) return;
  const path = `${statePath(version)}.lock`;
  mkdirSync(dirname(path), { recursive: true });
  const mine = `${path}.${process.pid}`;
  const owner = (file: string): number | undefined => {
    try {
      return Number(readFileSync(file, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return undefined;
    }
  };
  for (let told = false; ; ) {
    // Linking a finished file takes the lock with its process id already in it, so nobody reads an empty one.
    writeFileSync(mine, String(process.pid));
    if (link(mine, path)) {
      rmSync(mine);
      process.on('exit', () => owner(path) === process.pid && rmSync(path, { force: true }));
      return;
    }
    rmSync(mine);
    const pid = owner(path);
    if (pid === undefined) continue;
    if (!isRunning(pid)) {
      // Left behind by a run that was killed. One run at a time replaces it, after checking that no other already did.
      const replacing = `${path}.replacing`;
      writeFileSync(mine, String(process.pid));
      const first = link(mine, replacing);
      rmSync(mine);
      if (first) {
        if (owner(path) === pid) rmSync(path);
        rmSync(replacing);
      } else {
        const other = owner(replacing);
        if (other !== undefined && !isRunning(other)) throw new Error(`A run was stopped while it replaced ${path}. Delete ${replacing}, then run the same command again.`);
        await sleep(20);
      }
      continue;
    }
    if (!told) console.log(`Another run for ${version} is still working (process ${pid}), such as the background milestone job. Waiting for it to finish.`);
    told = true;
    await pause();
  }
};

/** Writes the whole file or none of it, so a crash or power loss mid-write leaves the previous version to resume from. */
export const writeAtomically = (path: string, text: string): void => {
  const temp = `${path}.${process.pid}.tmp`;
  const fd = openSync(temp, 'w');
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
  // The rename itself can be lost too, until its folder is synced.
  const folder = openSync(dirname(path), 'r');
  try {
    fsyncSync(folder);
  } finally {
    closeSync(folder);
  }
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
