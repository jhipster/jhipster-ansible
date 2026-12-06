import { readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import type { Ctx } from './context.ts';
import { REPO } from './gh.ts';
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
  /** The PR's title and description, if pushing to the branch is refused. */
  title: string;
  body: string;
  /** How that PR is merged: squash (the default) or a merge commit. */
  merge?: 'squash' | 'merge';
};

/** A local clone to push from: its folder, the remote that points at jhipster, and the repository on GitHub. */
export type Repo = { dir: string; remote: string; slug: string };

const generator = (ctx: Ctx): Repo => ({ dir: ctx.generatorDir, remote: ctx.remote, slug: REPO });

/** What a push produced: the commit on the branch, or the PR opened when the branch refused it. */
export type Pushed = { commit?: string; pr?: number };

/**
 * Pushes HEAD straight to the branch. If the branch refuses it, for example once it only takes PRs, pushes HEAD to
 * release-<version>-<name> instead and opens a PR with auto-merge. merge keeps HEAD's commit, which the release tag needs.
 */
export const pushOrOpenPr = (
  ctx: Ctx,
  { dir, base, name, title, body, merge = 'squash' }: { dir: string; base: string; name: string; title: string; body: string; merge?: 'squash' | 'merge' },
  repo: Repo = generator(ctx),
): Pushed => {
  try {
    exec('git', ['push', '--quiet', repo.remote, `HEAD:refs/heads/${base}`], { cwd: dir });
    return { commit: isDryRun() ? undefined : read('git', ['rev-parse', 'HEAD'], { cwd: dir }) };
  } catch (error) {
    console.log(`  ${base} refused the push, so opening a PR instead: ${(error as Error).message.split('\n')[0]}`);
  }
  const branch = `release-${ctx.version}-${name}`;
  exec('git', ['push', '--quiet', '--force', repo.remote, `HEAD:refs/heads/${branch}`], { cwd: dir });
  // A rerun after a failure finds the PR from the last try, and `gh pr create` refuses to open a second one.
  const existing = read('gh', ['pr', 'list', '--repo', repo.slug, '--head', branch, '--state', 'open', '--json', 'url', '--jq', '.[0].url']);
  const url = existing || exec('gh', ['pr', 'create', '--repo', repo.slug, '--base', base, '--head', branch, '--title', title, '--body', body]);
  const pr = Number(url.split('/').pop());
  exec('gh', ['pr', 'merge', String(pr), '--repo', repo.slug, '--auto', `--${merge}`]);
  console.log(`  Opened ${url} with auto-merge.`);
  return { pr };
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
 * Makes a change in a separate worktree, so your checkout isn't touched, commits it and pushes it straight to the
 * branch on GitHub, or opens a PR if the branch refuses it. Returns nothing when the branch already has the change.
 * The worktree folder keeps the clone's name because generator-jhipster's tests find the generator by its folder name.
 */
export const pushCommit = (ctx: Ctx, change: Change, repo: Repo = generator(ctx)): Pushed => {
  const dir = join(ctx.githubFolder, `release-${ctx.version}-${change.name}`, basename(repo.dir));
  if (isDryRun()) {
    console.log(`  [dry-run] would edit a worktree of ${repo.remote}/${change.base} in ${dir}, commit "${change.commitMessage}" and push it to ${change.base}, or open "${change.title}" if ${change.base} refuses it`);
    return {};
  }
  tryRead('git', ['worktree', 'remove', '--force', dir], { cwd: repo.dir });
  read('git', ['fetch', '--quiet', repo.remote, change.base], { cwd: repo.dir });
  read('git', ['worktree', 'add', '--quiet', '--detach', dir, `${repo.remote}/${change.base}`], { cwd: repo.dir });
  try {
    change.edit(dir);
    if (change.after) change.after(dir);
    if (!read('git', ['status', '--porcelain'], { cwd: dir })) {
      console.log(`  ${change.base} already has these changes, so there's nothing to push.`);
      return {};
    }
    exec('git', ['commit', '--quiet', '--all', '--message', change.commitMessage], { cwd: dir });
    return pushOrOpenPr(ctx, { dir, base: change.base, name: change.name, title: change.title, body: change.body, merge: change.merge }, repo);
  } finally {
    tryRead('git', ['worktree', 'remove', '--force', dir], { cwd: repo.dir });
  }
};

/** Regenerates the github-build-matrix snapshot after the bom constants change. */
export const updateBuildMatrixSnapshot = (dir: string): void => {
  execInteractive('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: dir });
  execInteractive('npm', ['run', 'update-snapshot', '--', '.blueprint/github-build-matrix/generator.spec.ts'], { cwd: dir });
};
