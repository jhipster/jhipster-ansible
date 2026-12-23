import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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

/** Whether a commit is in a branch's history. */
export const isIn = (dir: string, commit: string, branch: string): boolean => tryRead('git', ['merge-base', '--is-ancestor', commit, branch], { cwd: dir }) !== undefined;

/**
 * The commit to push so that `commit` ends up in `branch`, like upstream/main: the commit itself, or a merge of it with
 * the branch when others have pushed there since. It merges in a temporary worktree, and never rewrites the commit, since
 * it's already tagged.
 */
export const onTopOf = (dir: string, branch: string, commit: string): string => {
  if (isIn(dir, branch, commit)) return read('git', ['rev-parse', `${commit}^{commit}`], { cwd: dir });
  const worktree = join(mkdtempSync(join(tmpdir(), 'jhipster-release-merge-')), basename(dir));
  read('git', ['worktree', 'add', '--quiet', '--detach', worktree, `${commit}^{commit}`], { cwd: dir });
  try {
    read('git', ['merge', '--quiet', '--no-verify', '--message', `Merge ${branch}`, branch], { cwd: worktree });
    return read('git', ['rev-parse', 'HEAD'], { cwd: worktree });
  } finally {
    tryRead('git', ['worktree', 'remove', '--force', worktree], { cwd: dir });
  }
};

/** A rerun replaces the PR branch of the last try, but not when someone else pushed to it. */
export const checkOverwrite = (dir: string, remote: string, base: string, branch: string): void => {
  const fetched = tryRead('git', ['fetch', '--quiet', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`, base], { cwd: dir });
  if (fetched === undefined) {
    // Not there, or not anymore: forget where it was, or the lease on the push expects it.
    tryRead('git', ['update-ref', '-d', `refs/remotes/${remote}/${branch}`], { cwd: dir });
    return;
  }
  const me = read('git', ['config', 'user.email'], { cwd: dir });
  const others = read('git', ['log', '--format=%h %s%x09%ae', `${remote}/${branch}`, '--not', `${remote}/${base}`], { cwd: dir }).split('\n').filter(line => line && !line.endsWith(`\t${me}`));
  if (others.length > 0) throw new Error(`${branch} has commits by someone else: ${others.map(line => line.split('\t')[0]).join('; ')}. Merge its PR, or delete the branch, then run the same command again.`);
};

/** What a push produced: the commit on the branch, or the PR opened when the branch refused it. */
export type Pushed = { commit?: string; pr?: number };

/**
 * Pushes a commit, HEAD by default, straight to the branch. If the branch refuses it, for example once it only takes PRs,
 * pushes it to release-<version>-<name> instead and opens a PR with auto-merge. merge keeps the commit, which the release tag needs.
 */
export const pushOrOpenPr = (
  ctx: Ctx,
  { dir, commit = 'HEAD', base, name, title, body, merge = 'squash' }: { dir: string; commit?: string; base: string; name: string; title: string; body: string; merge?: 'squash' | 'merge' },
  repo: Repo = generator(ctx),
): Pushed => {
  try {
    exec('git', ['push', '--quiet', repo.remote, `${commit}:refs/heads/${base}`], { cwd: dir });
    return { commit: isDryRun() ? undefined : read('git', ['rev-parse', commit], { cwd: dir }) };
  } catch (error) {
    console.log(`  ${base} refused the push, so opening a PR instead: ${(error as Error).message.split('\n')[0]}`);
  }
  const branch = `release-${ctx.version}-${name}`;
  checkOverwrite(dir, repo.remote, base, branch);
  exec('git', ['push', '--quiet', '--force-with-lease', repo.remote, `${commit}:refs/heads/${branch}`], { cwd: dir });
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
