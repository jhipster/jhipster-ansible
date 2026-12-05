import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Ctx } from './context.ts';
import { REPO } from './gh.ts';
import { exec, execInteractive, isDryRun, read, tryRead } from './sh.ts';

export type PrChange = {
  /** Short name for the worktree folder and branch, like "prepare" or "next". */
  name: string;
  base: string;
  title: string;
  body: string;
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
 * Makes a change in a separate worktree, so your generator-jhipster checkout isn't touched, then pushes a
 * branch to jhipster/generator-jhipster and opens a PR with auto-merge. The worktree folder is named
 * generator-jhipster because the tests find the generator by its folder name.
 */
export const openPr = (ctx: Ctx, change: PrChange): number | undefined => {
  const branch = `release-${ctx.version}-${change.name}`;
  const dir = join(ctx.githubFolder, `release-${ctx.version}-${change.name}`, 'generator-jhipster');
  if (isDryRun()) {
    console.log(`  [dry-run] would edit a worktree of ${ctx.remote}/${change.base} in ${dir}, commit "${change.commitMessage}", push ${branch} and open "${change.title}" with auto-merge`);
    return undefined;
  }
  tryRead('git', ['worktree', 'remove', '--force', dir], { cwd: ctx.generatorDir });
  read('git', ['fetch', '--quiet', ctx.remote, change.base], { cwd: ctx.generatorDir });
  read('git', ['worktree', 'add', '--quiet', '-B', branch, dir, `${ctx.remote}/${change.base}`], { cwd: ctx.generatorDir });
  try {
    change.edit(dir);
    if (change.after) change.after(dir);
    if (!read('git', ['status', '--porcelain'], { cwd: dir })) {
      console.log(`  ${change.base} already has these changes, so there's no PR to open.`);
      return undefined;
    }
    exec('git', ['commit', '--quiet', '--all', '--message', change.commitMessage], { cwd: dir });
    exec('git', ['push', '--quiet', '--force-with-lease', ctx.remote, `HEAD:refs/heads/${branch}`], { cwd: dir });
    // A rerun after a failure finds the PR from the last try, and `gh pr create` refuses to open a second one.
    const existing = read('gh', ['pr', 'list', '--repo', REPO, '--head', branch, '--state', 'open', '--json', 'url', '--jq', '.[0].url']);
    const url = existing || exec('gh', ['pr', 'create', '--repo', REPO, '--base', change.base, '--head', branch, '--title', change.title, '--body', change.body]);
    const number = Number(url.split('/').pop());
    exec('gh', ['pr', 'merge', String(number), '--repo', REPO, '--auto', '--squash']);
    console.log(`  Opened ${url} with auto-merge.`);
    return number;
  } finally {
    tryRead('git', ['worktree', 'remove', '--force', dir], { cwd: ctx.generatorDir });
  }
};

/** Regenerates the github-build-matrix snapshot after the bom constants change. */
export const updateBuildMatrixSnapshot = (dir: string): void => {
  execInteractive('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: dir });
  execInteractive('npm', ['run', 'update-snapshot', '--', '.blueprint/github-build-matrix/generator.spec.ts'], { cwd: dir });
};
