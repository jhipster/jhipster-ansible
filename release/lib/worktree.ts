import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Ctx } from './context.ts';
import { exec, execInteractive, isDryRun, read, tryRead } from './sh.ts';

export type Change = {
  /** Short name for the worktree folder, like "next". */
  name: string;
  /** The branch to commit to and push. */
  base: string;
  commitMessage: string;
  /** Edits files in the worktree. Returns the paths it changed. */
  edit: (dir: string) => string[];
  /** Runs after the edits, for example to regenerate snapshots. */
  after?: (dir: string) => void;
};

/** Reads a file from the release branch on GitHub's remote, without checking it out. */
export const remoteFile = (ctx: Ctx, path: string, ref = `${ctx.remote}/${ctx.branch}`): string =>
  read('git', ['show', `${ref}:${path}`], { cwd: ctx.generatorDir });

export const editFile = (dir: string, path: string, change: (text: string) => string): string => {
  const file = join(dir, path);
  const text = readFileSync(file, 'utf8');
  const updated = change(text);
  if (!isDryRun()) writeFileSync(file, updated);
  return path;
};

/**
 * Makes a change in a separate worktree, so your generator-jhipster checkout isn't touched, then commits it and pushes
 * it straight to the branch on jhipster/generator-jhipster. Returns the commit, or undefined when the branch already
 * has the change. The worktree folder is named generator-jhipster because the tests find the generator by its folder name.
 */
export const pushCommit = (ctx: Ctx, change: Change): string | undefined => {
  const dir = join(ctx.githubFolder, `release-${ctx.version}-${change.name}`, 'generator-jhipster');
  if (isDryRun()) {
    console.log(`  [dry-run] would edit a worktree of ${ctx.remote}/${change.base} in ${dir}, commit "${change.commitMessage}" and push it to ${change.base}`);
    return undefined;
  }
  tryRead('git', ['worktree', 'remove', '--force', dir], { cwd: ctx.generatorDir });
  read('git', ['fetch', '--quiet', ctx.remote, change.base], { cwd: ctx.generatorDir });
  read('git', ['worktree', 'add', '--quiet', '--detach', dir, `${ctx.remote}/${change.base}`], { cwd: ctx.generatorDir });
  try {
    change.edit(dir);
    if (change.after) change.after(dir);
    if (!read('git', ['status', '--porcelain'], { cwd: dir })) {
      console.log(`  ${change.base} already has these changes, so there's nothing to push.`);
      return undefined;
    }
    exec('git', ['commit', '--quiet', '--all', '--message', change.commitMessage], { cwd: dir });
    exec('git', ['push', '--quiet', ctx.remote, `HEAD:refs/heads/${change.base}`], { cwd: dir });
    const sha = read('git', ['rev-parse', 'HEAD'], { cwd: dir });
    console.log(`  Pushed ${sha.slice(0, 7)} to ${change.base}.`);
    return sha;
  } finally {
    tryRead('git', ['worktree', 'remove', '--force', dir], { cwd: ctx.generatorDir });
  }
};

/** Regenerates the github-build-matrix snapshot after the bom constants change. */
export const updateBuildMatrixSnapshot = (dir: string): void => {
  execInteractive('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: dir });
  execInteractive('npm', ['run', 'update-snapshot', '--', '.blueprint/github-build-matrix/generator.spec.ts'], { cwd: dir });
};
