import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { jhipsterRemote } from './gh.ts';
import { formatDuration, log, releaseDir } from './log.ts';
import { isDryRun, read, tryRead } from './sh.ts';
import { type State, loadState, saveState } from './state.ts';
import { isPrerelease } from './version.ts';

export type Options = { branch: string; githubFolder: string; publish: 'actions' | 'local'; distTag?: string };

export type Ctx = {
  version: string;
  tag: string;
  branch: string;
  prerelease: boolean;
  options: Options;
  githubFolder: string;
  generatorDir: string;
  /** The git remote of the generator clone that points at jhipster/generator-jhipster. */
  remote: string;
  /** Where drafts, logs and the run log go: ~/Desktop/jhipster-release-<version>, or ~/jhipster-release-<version> without a Desktop. */
  dir: string;
  ansibleDir: string;
  state: State;
  previousTag: string;
  previousDate: string;
  /** When the previous release was committed, for searching what came after it. */
  previousTime: string;
  /** Step ids running now, in the foreground or the background. */
  active: Set<string>;
  /** Called when a step starts, finishes or fails, to update the progress comment. */
  report?: () => void;
};

const expandHome = (path: string): string => path.replace(/^~(?=$|\/)/, homedir());

export const createContext = (version: string, options: Options): Ctx => {
  // Absolute, since git, the playbooks and the milestone job each run in another folder.
  const githubFolder = resolve(expandHome(options.githubFolder));
  const generatorDir = join(githubFolder, 'generator-jhipster');
  const remote = jhipsterRemote(generatorDir, 'generator-jhipster');
  const tag = `v${version}`;
  tryRead('git', ['fetch', '--quiet', '--tags', remote, options.branch], { cwd: generatorDir });
  // The last release tag reachable from the branch, which isn't this release.
  const previousTag = read('git', ['describe', '--tags', '--abbrev=0', '--match', 'v*', '--exclude', tag, `${remote}/${options.branch}`], { cwd: generatorDir });
  const previousDate = read('git', ['log', '-1', '--format=%cs', previousTag], { cwd: generatorDir });
  const previousTime = read('git', ['log', '-1', '--format=%cI', previousTag], { cwd: generatorDir });
  return {
    version,
    tag,
    branch: options.branch,
    prerelease: isPrerelease(version),
    options,
    githubFolder,
    generatorDir,
    remote,
    dir: releaseDir(version),
    ansibleDir: join(import.meta.dirname, '..', '..'),
    state: loadState(version, options.branch),
    previousTag,
    previousDate,
    previousTime,
    active: new Set(),
  };
};

export type Step = {
  id: string;
  title: string;
  /** Checks whether the step already happened, so a rerun skips it even if the state file doesn't say so. */
  done?: (ctx: Ctx) => boolean | Promise<boolean>;
  run: (ctx: Ctx) => void | Promise<void>;
};

export const markDone = (ctx: Ctx, id: string): void => {
  ctx.active.delete(id);
  if (!isDryRun()) {
    ctx.state.done[id] = new Date().toISOString();
    saveState(ctx.state);
  }
  ctx.report?.();
};

export const runSteps = async (ctx: Ctx, steps: Step[]): Promise<void> => {
  for (const step of steps) {
    if (ctx.state.done[step.id]) {
      console.log(`✔ ${step.title}`);
      continue;
    }
    if (step.done && (await step.done(ctx))) {
      console.log(`✔ ${step.title} (already done)`);
      markDone(ctx, step.id);
      continue;
    }
    console.log(`\n▶ ${step.title}`);
    const start = Date.now();
    ctx.active.add(step.id);
    ctx.report?.();
    try {
      await step.run(ctx);
    } catch (error) {
      ctx.active.delete(step.id);
      ctx.report?.();
      throw error;
    }
    markDone(ctx, step.id);
    if (!isDryRun()) log(ctx.version, 'step', `${step.title} (${formatDuration(Date.now() - start)})`);
  }
};

export const isDone = (ctx: Ctx, id: string): boolean => ctx.state.done[id] !== undefined;
