import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { BUILD_MATRIX_CONSTANTS, GENERATOR_CONSTANTS, readBomBuild, readDependenciesVersion, setBomBuild, setDependenciesVersion } from '../lib/constants.ts';
import { type Ctx, type Options, type Step, markDone } from '../lib/context.ts';
import { Stopped, ask, gate } from '../lib/gate.ts';
import { REPO, type Item, type Milestone, type WorkflowRun, dispatchedRun, findMilestone, findRelease, findReleaseIssue, ghGet, ghTryGet, ghWrite, jhipsterRemote } from '../lib/gh.ts';
import { localDate, log } from '../lib/log.ts';
import { saveState } from '../lib/state.ts';
import { exec, execInteractive, execToLog, isDryRun, open, read, tryRead } from '../lib/sh.ts';
import { fill } from '../lib/text.ts';
import { distTagFor, nextVersion } from '../lib/version.ts';
import { isPrepareCommit } from '../lib/workspace.ts';
import { editFile, pushCommit, remoteFile, updateBuildMatrixSnapshot } from '../lib/worktree.ts';
import { assignMilestone } from './milestone.ts';
import { NOTES_FILES, bomOnCentral, bomVersion, notesValues, siteFile, voteOver } from './vote.ts';

const hash = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex');

export const releaseDate = (ctx: Ctx): string => localDate(ctx.state.done['summary'] ? new Date(ctx.state.done['summary']) : new Date());

/** The values the notes are filled in with on release day: the milestone's real count. */
export const finalValues = (ctx: Ctx): Record<string, string> => {
  const items = JSON.parse(readFileSync(join(ctx.dir, 'items.json'), 'utf8')) as Item[];
  const values = notesValues(ctx, items, releaseDate(ctx));
  const milestone = findMilestone(ctx.version);
  if (milestone) values.COUNT = (milestone.open_issues + milestone.closed_issues).toLocaleString('en-US');
  return values;
};

export const distTag = (ctx: Ctx): string => {
  const latest = tryRead('npm', ['view', 'generator-jhipster', 'dist-tags.latest']);
  const tag = ctx.options.distTag ?? distTagFor(ctx.version, latest);
  if (!tag) throw new Error(`${ctx.version} is lower than ${latest}, the latest on npm. Choose a dist-tag with --dist-tag, for example --dist-tag v${ctx.version.split('.')[0]}-lts.`);
  return tag;
};

export const releaseUrl = (ctx: Ctx): string => `https://github.com/${REPO}/releases/tag/${ctx.tag}`;
export const siteUrl = (ctx: Ctx): string => `https://www.jhipster.tech/${releaseDate(ctx).replaceAll('-', '/')}/jhipster-release-${ctx.version}.html`;

/** Whether a ref already uses the released jhipster-bom, with no source build in CI. */
const usesReleasedBom = (ctx: Ctx, ref: string): boolean => {
  const constants = tryRead('git', ['show', `${ref}:${GENERATOR_CONSTANTS}`], { cwd: ctx.generatorDir });
  const matrix = tryRead('git', ['show', `${ref}:${BUILD_MATRIX_CONSTANTS}`], { cwd: ctx.generatorDir });
  return constants !== undefined && matrix !== undefined && !readDependenciesVersion(constants).endsWith('-SNAPSHOT') && !readBomBuild(matrix).force;
};

/** Everything that has to be true before anything is published. */
export const releasePreflight = async (ctx: Ctx, force: boolean): Promise<void> => {
  const problems: string[] = [];
  if (!voteOver(ctx) && !force) {
    throw new Stopped(`The vote ends ${ctx.state.vote ? new Date(ctx.state.vote.deadline).toLocaleString() : '72 hours after the VOTE email'}. Run the same command after that to release.`);
  }
  for (const [file, sha] of Object.entries(ctx.state.notesApproved ?? {})) {
    if (existsSync(file) && hash(file) !== sha) problems.push(`${file} changed after you approved it. It's used as it is now.`);
  }
  const { version: bom } = bomVersion(ctx);
  if (!(await bomOnCentral(bom))) problems.push(`jhipster-bom ${bom} isn't on Maven Central yet, so apps generated with ${ctx.version} can't build.`);
  const milestone = findMilestone(ctx.version);
  const issue = findReleaseIssue(ctx.version);
  if (milestone) {
    const open = ghGet<{ number: number; title: string }[]>(`repos/${REPO}/issues`, { milestone: milestone.number, state: 'open', per_page: 100 }).filter(i => i.number !== issue?.number);
    if (open.length > 0) problems.push(`The milestone has ${open.length} open items besides the release issue: ${open.map(i => `#${i.number}`).join(', ')}.`);
  }
  const head = read('git', ['rev-parse', `${ctx.remote}/${ctx.branch}`], { cwd: ctx.generatorDir });
  const runs = ghGet<{ check_runs: { conclusion: string | null; name: string }[] }>(`repos/${REPO}/commits/${head}/check-runs`, { per_page: 100 }).check_runs;
  const failed = runs.filter(r => r.conclusion === 'failure');
  if (failed.length > 0) problems.push(`${failed.length} checks failed on ${ctx.branch} (${head.slice(0, 8)}): ${failed.slice(0, 5).map(r => r.name).join(', ')}.`);
  if (problems.length > 0) {
    log(ctx.version, 'blocker', `Release preflight: ${problems.join(' ')}`);
    if (!(await gate(`Before releasing:\n${problems.map(p => `  ! ${p}`).join('\n')}\nRelease anyway?`))) throw new Stopped('Not released. Fix the problems above, then run the same command again.');
  }
};

/** Steps that run as separate processes while publishing waits, each with its own log file. */
export const backgroundTasks: Record<string, Step> = {
  site: {
    id: 'site',
    title: 'Merge the jhipster.tech release notes and tag the site',
    done: ctx => tryRead('git', ['ls-remote', '--exit-code', '--tags', 'git@github.com:jhipster/jhipster.github.io.git', `refs/tags/${ctx.tag}`]) !== undefined,
    run: ctx => {
      const main = join(ctx.githubFolder, 'jhipster.github.io');
      const remote = jhipsterRemote(main, 'jhipster.github.io');
      const dir = join(ctx.githubFolder, `jhgio-${ctx.version}`);
      const branch = `release-${ctx.version}`;
      const target = siteFile(ctx, releaseDate(ctx));
      if (!existsSync(dir)) {
        if (isDryRun()) {
          console.log(`  [dry-run] would re-date ${ctx.version}'s notes to ${target} in ${dir}, merge #${ctx.state.sitePr} and tag the site ${ctx.tag}`);
          return;
        }
        throw new Error(`${dir} doesn't exist. It's made when the site PR is opened at vote time.`);
      }
      // Re-date the notes to today and fill in the final count, so the PR never needs a manual rename.
      for (const old of readdirSync(join(dir, 'docs/releases')).filter(f => f.endsWith(`-jhipster-release-${ctx.version}.mdx`))) {
        if (`docs/releases/${old}` !== target) exec('git', ['rm', '--quiet', `docs/releases/${old}`], { cwd: dir });
      }
      if (!isDryRun()) writeFileSync(join(dir, target), fill(readFileSync(join(ctx.dir, 'site-release.mdx'), 'utf8'), finalValues(ctx)));
      exec('npx', ['--yes', 'prettier@3.6.2', '--write', target], { cwd: dir });
      exec('git', ['add', '--all', 'docs/releases'], { cwd: dir });
      if (tryRead('git', ['diff', '--cached', '--quiet'], { cwd: dir }) === undefined) {
        exec('git', ['commit', '--quiet', '--message', `Date the v${ctx.version} release notes`], { cwd: dir });
        exec('git', ['push', '--quiet', '--force-with-lease', remote, `HEAD:refs/heads/${branch}`], { cwd: dir });
      }
      const pr = String(ctx.state.sitePr);
      exec('gh', ['pr', 'ready', pr, '--repo', 'jhipster/jhipster.github.io']);
      // Only the Netlify preview is required; "Test deployment" can wait in the Actions queue for a long time.
      exec('gh', ['pr', 'checks', pr, '--repo', 'jhipster/jhipster.github.io', '--watch', '--required', '--interval', '20']);
      try {
        exec('gh', ['pr', 'merge', pr, '--repo', 'jhipster/jhipster.github.io', '--squash']);
      } catch {
        // PRs in a GitHub stack refuse `gh pr merge`.
        exec('gh', ['stack', 'merge', pr, '--squash', '--yes'], { cwd: dir });
      }
      exec('git', ['fetch', '--quiet', remote, 'main'], { cwd: main });
      exec('git', ['tag', '--force', ctx.tag, `${remote}/main`], { cwd: main });
      exec('git', ['push', '--quiet', remote, ctx.tag], { cwd: main });
      tryRead('git', ['worktree', 'remove', '--force', dir], { cwd: main });
    },
  },
  archive: {
    id: 'archive',
    title: 'Build and push the documentation archive',
    done: ctx => {
      const dir = join(ctx.githubFolder, 'documentation-archive');
      tryRead('git', ['fetch', '--quiet', jhipsterRemote(dir, 'documentation-archive'), 'gh-pages'], { cwd: dir });
      return (tryRead('git', ['log', '-20', '--format=%s', `${jhipsterRemote(dir, 'documentation-archive')}/gh-pages`], { cwd: dir }) ?? '').includes(`Release ${ctx.tag}`);
    },
    run: async ctx => {
      const site = join(ctx.githubFolder, 'jhipster.github.io');
      // The archive is built from the site's release tag, which the site task creates.
      for (let i = 0; tryRead('git', ['fetch', '--quiet', '--tags', jhipsterRemote(site, 'jhipster.github.io')], { cwd: site }) === undefined || !tryRead('git', ['rev-parse', '--verify', '--quiet', `refs/tags/${ctx.tag}`], { cwd: site }); i++) {
        if (isDryRun()) break;
        if (i > 90) throw new Error(`jhipster.github.io has no ${ctx.tag} tag after 15 minutes. Did the site task fail?`);
        await sleep(10_000);
      }
      const vars = `github_folder=${ctx.githubFolder} release_version=${ctx.version}`;
      execInteractive('ansible-playbook', ['-v', 'playbooks/documentation-archive-prepare.yml', '-e', vars], { cwd: ctx.ansibleDir });
      execInteractive('ansible-playbook', ['-v', 'playbooks/documentation-archive-release.yml', '-e', vars], { cwd: ctx.ansibleDir });
    },
  },
  samples: {
    id: 'samples',
    title: 'Regenerate and tag the sample apps',
    done: ctx => ghTryGet(`repos/jhipster/jhipster-sample-app/git/ref/tags/${ctx.tag}`) !== undefined,
    run: ctx => {
      // Generate with the tagged checkout instead of the npm package, which npm keeps "Validating" for about 12 minutes.
      const bin = join(ctx.dir, 'bin');
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, 'jhipster'), `#!/bin/sh\nexec node '${join(ctx.generatorDir, 'bin', 'jhipster.cjs')}' "$@"\n`, { mode: 0o755 });
      const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
      const automated = join(ctx.githubFolder, 'jhipster-automated-samples');
      const samples = join(ctx.githubFolder, 'samples');
      if (existsSync(samples) && !isDryRun()) rmSync(samples, { recursive: true, force: true });
      execInteractive('bash', ['clone_samples.sh'], { cwd: automated, env });
      exec('bash', ['generate_projects.sh'], { cwd: automated, env, input: `${ctx.tag}\n` });
    },
  },
  docker: {
    id: 'docker',
    title: 'Remove unused Docker images',
    run: () => {
      exec('docker', ['image', 'prune', '--all', '--force']);
    },
  },
};

const running = new Map<string, Promise<void>>();

/** The options a child release.ts process needs to work out the same dist-tag and publish mode. */
export const optionArgs = (options: Pick<Options, 'publish' | 'distTag'>): string[] => [
  '--publish',
  options.publish,
  ...(options.distTag ? ['--dist-tag', options.distTag] : []),
];

/** Starts a background task as `release.ts <version> task <id>`, logging to <id>.log in the release folder. */
export const startTask = async (ctx: Ctx, id: string): Promise<void> => {
  const task = backgroundTasks[id];
  if (ctx.state.done[id] || (task.done && (await task.done(ctx)))) {
    markDone(ctx, id);
    console.log(`✔ ${task.title}`);
    return;
  }
  const logFile = join(ctx.dir, `${id}.log`);
  console.log(`  ⧗ ${task.title} (log: ${logFile})`);
  const args = [join(import.meta.dirname, '..', 'release.ts'), ctx.version, 'task', id, '--branch', ctx.branch, '--github-folder', ctx.githubFolder];
  args.push(...optionArgs(ctx.options));
  if (isDryRun()) args.push('--dry-run');
  const start = Date.now();
  ctx.active.add(id);
  ctx.report?.();
  const result = execToLog(process.execPath, args, logFile).then(() => {
    markDone(ctx, id);
    log(ctx.version, 'step', `${task.title} (${Math.round((Date.now() - start) / 1000)}s, in the background)`);
    console.log(`  ✔ ${task.title}`);
  });
  // A failure is reported by "Wait for the background tasks"; without this handler, Node exits on the unhandled rejection.
  result.catch(() => {
    ctx.active.delete(id);
    ctx.report?.();
  });
  running.set(id, result);
};

export const releaseSteps: Step[] = [
  {
    id: 'summary',
    title: 'Confirm what gets released',
    run: async ctx => {
      const values = finalValues(ctx);
      const ok = await gate(
        [
          `Release ${ctx.tag} from ${ctx.branch}:`,
          `  npm dist-tag:  ${distTag(ctx)} (published by ${ctx.options.publish === 'actions' ? 'GitHub Actions with trusted publishing' : 'this machine, with your OTP'})`,
          `  jhipster-bom:  ${bomVersion(ctx).version}`,
          `  since:         ${ctx.previousTag} (${ctx.previousDate})`,
          `  closed items:  ${values.COUNT}, from ${values.CONTRIBUTORS} contributors`,
          `  GitHub release: ${ctx.prerelease ? 'pre-release, not marked latest' : 'latest'}`,
        ].join('\n'),
        NOTES_FILES.map(name => join(ctx.dir, name)),
      );
      if (!ok) throw new Stopped('Skipped the release.');
    },
  },
  {
    id: 'milestone-update',
    title: 'Add anything merged since the milestone job ran',
    run: async ctx => {
      await assignMilestone(ctx, true);
    },
  },
  {
    id: 'prepare-commit',
    title: 'Commit the switch to the released jhipster-bom',
    done: ctx => [`refs/heads/${ctx.branch}`, `${ctx.remote}/${ctx.branch}`].some(ref => usesReleasedBom(ctx, ref)),
    run: async ctx => {
      const { version } = bomVersion(ctx);
      const dir = ctx.generatorDir;
      if (read('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: dir })) {
        throw new Stopped(`${dir} has uncommitted changes. Commit or stash them, then run the same command again.`);
      }
      if (!(await gate(`Commit "Prepare for ${ctx.version} release" on ${ctx.branch}: jhipster-bom ${version}, and no source build of it in CI. It goes out with the release commit.`))) return;
      // The same update as the prepare playbook's first task, so the commit is on top of what gets released.
      exec('git', ['fetch', '--quiet', ctx.remote], { cwd: dir });
      const local = tryRead('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${ctx.branch}`], { cwd: dir }) !== undefined;
      exec('git', ['checkout', '--quiet', ...(local ? [ctx.branch] : ['-b', ctx.branch, '--track', `${ctx.remote}/${ctx.branch}`])], { cwd: dir });
      exec('git', ['rebase', '--quiet', `${ctx.remote}/${ctx.branch}`], { cwd: dir });
      const files = [
        editFile(dir, GENERATOR_CONSTANTS, text => setDependenciesVersion(text, version)),
        editFile(dir, BUILD_MATRIX_CONSTANTS, text => setBomBuild(text, false, version)),
      ];
      updateBuildMatrixSnapshot(dir);
      exec('git', ['add', '--', ...files, '.blueprint/github-build-matrix'], { cwd: dir });
      exec('git', ['commit', '--quiet', '--message', `Prepare for ${ctx.version} release`], { cwd: dir });
    },
  },
  {
    id: 'prepare',
    title: `Commit and tag the release`,
    done: ctx => tryRead('git', ['rev-parse', '--verify', '--quiet', `refs/tags/${ctx.tag}`], { cwd: ctx.generatorDir }) !== undefined,
    run: async ctx => {
      execInteractive('ansible-playbook', ['-v', 'playbooks/generator-jhipster-prepare.yml', '-e', `github_folder=${ctx.githubFolder} branch=${ctx.branch} release_type=${ctx.version}`], {
        cwd: ctx.ansibleDir,
      });
      const show = isDryRun() ? '' : read('git', ['show', '--stat', '--format=%h %s%n%D', 'HEAD'], { cwd: ctx.generatorDir });
      // Only the release commit and the tool's prepare commit should be new. More means local commits would be released without review.
      const extra = isDryRun() ? [] : read('git', ['log', '--format=%h %s', `${ctx.remote}/${ctx.branch}..HEAD~1`], { cwd: ctx.generatorDir }).split('\n').filter(Boolean).filter(commit => !isPrepareCommit(ctx.generatorDir, commit, ctx.version));
      const warning = extra.length > 0 ? `\n! These commits aren't on ${ctx.remote}/${ctx.branch} and would be released too:\n  ${extra.join('\n  ')}\n` : '';
      if (!(await gate(`${show}${warning}\nPush ${ctx.tag} and publish it?`))) throw new Stopped('Not pushed. Delete the tag and commit to start over, or rerun to push them.');
    },
  },
  {
    id: 'push-tag',
    title: 'Push the tag',
    done: ctx => tryRead('git', ['ls-remote', '--exit-code', '--tags', ctx.remote, `refs/tags/${ctx.tag}`], { cwd: ctx.generatorDir }) !== undefined,
    // Only the tag: the branch push starts the big CI matrices, which would queue ahead of the publish job.
    run: ctx => {
      exec('git', ['push', '--quiet', ctx.remote, ctx.tag], { cwd: ctx.generatorDir });
    },
  },
  {
    id: 'start-background',
    title: 'Start the site, archive, samples and Docker tasks',
    run: async ctx => {
      for (const id of ['site', 'archive', 'samples']) await startTask(ctx, id);
      if (await gate('Also remove the Docker images that no container uses?')) await startTask(ctx, 'docker');
    },
  },
  {
    id: 'publish',
    title: 'Publish to npm',
    done: ctx => tryRead('npm', ['view', `generator-jhipster@${ctx.version}`, 'version']) === ctx.version,
    run: async ctx => {
      if (ctx.options.publish === 'local') {
        const otp = await ask('npm one-time password:', '123456', answer => (/^\d{6}$/.test(answer) ? undefined : 'Enter the 6 digits from your authenticator app.'));
        execInteractive('ansible-playbook', ['-v', 'playbooks/generator-jhipster-release.yml', '-e', `github_folder=${ctx.githubFolder} release_version=${ctx.tag} npm_tag=${distTag(ctx)} npm_otp=${otp}`], {
          cwd: ctx.ansibleDir,
        });
        return;
      }
      const dispatched = Date.now();
      exec('gh', ['workflow', 'run', 'publish.yml', '--repo', REPO, '--ref', ctx.branch, '-f', `tag=${ctx.tag}`, '-f', `dist-tag=${distTag(ctx)}`]);
      if (isDryRun()) return;
      let run: WorkflowRun | undefined;
      for (let i = 0; !run; i++) {
        if (i > 24) throw new Error(`The publish.yml run for ${ctx.tag} didn't start within 2 minutes. Check https://github.com/${REPO}/actions/workflows/publish.yml`);
        await sleep(5000);
        const runs = JSON.parse(
          read('gh', ['run', 'list', '--repo', REPO, '--workflow', 'publish.yml', '--event', 'workflow_dispatch', '--limit', '5', '--json', 'databaseId,url,createdAt']),
        ) as WorkflowRun[];
        run = dispatchedRun(runs, dispatched);
      }
      open(run.url);
      console.log(`  Approve the "npm" deployment in GitHub: ${run.url}`);
      execInteractive('gh', ['run', 'watch', String(run.databaseId), '--repo', REPO, '--exit-status', '--interval', '10']);
    },
  },
  {
    id: 'push-branch',
    title: 'Push the release branch',
    run: ctx => {
      exec('git', ['push', '--quiet', ctx.remote, `HEAD:refs/heads/${ctx.branch}`], { cwd: ctx.generatorDir });
    },
  },
  {
    id: 'github-release',
    title: 'Publish the GitHub release',
    done: ctx => findRelease(ctx.tag)?.draft === false,
    run: ctx => {
      const body = fill(readFileSync(join(ctx.dir, 'github-release.md'), 'utf8'), finalValues(ctx));
      const release = findRelease(ctx.tag);
      const fields = { tag_name: ctx.tag, name: ctx.tag, body, draft: false, prerelease: ctx.prerelease, make_latest: String(!ctx.prerelease && distTag(ctx) === 'latest') };
      if (release) ghWrite('PATCH', `repos/${REPO}/releases/${release.id}`, fields);
      else ghWrite('POST', `repos/${REPO}/releases`, fields);
    },
  },
  {
    id: 'close-issue',
    title: 'Close the release issue',
    run: ctx => {
      // The progress comment says it's published, since the GitHub release step finished.
      const issue = findReleaseIssue(ctx.version);
      if (!issue || issue.state === 'closed') return;
      exec('gh', ['issue', 'close', String(issue.number), '--repo', REPO]);
    },
  },
  {
    id: 'milestones',
    title: 'Close the milestone and create the next one',
    run: ctx => {
      const milestone = findMilestone(ctx.version);
      if (milestone && milestone.state === 'open') ghWrite('PATCH', `repos/${REPO}/milestones/${milestone.number}`, { state: 'closed' });
      const next = nextVersion(ctx.version);
      if (!findMilestone(next)) ghWrite<Milestone>('POST', `repos/${REPO}/milestones`, { title: next });
    },
  },
  {
    id: 'next-release',
    title: 'Push "Prepare for next release"',
    done: ctx => readBomBuild(remoteFile(ctx, BUILD_MATRIX_CONSTANTS)).force,
    run: async ctx => {
      if (!(await gate(`Push "Prepare for next release" to ${ctx.branch}, so CI builds jhipster-bom from source again and ${ctx.branch} is open for contributions.`))) return;
      ctx.state.nextReleaseCommit = pushCommit(ctx, {
        name: 'next',
        base: ctx.branch,
        commitMessage: 'Prepare for next release',
        edit: dir => [editFile(dir, BUILD_MATRIX_CONSTANTS, text => setBomBuild(text, true, 'main'))],
        after: updateBuildMatrixSnapshot,
      });
      saveState(ctx.state);
    },
  },
  {
    id: 'wait-background',
    title: 'Wait for the background tasks',
    run: async ctx => {
      // After a failure or an interrupted run, restart the tasks that haven't finished.
      for (const id of ['site', 'archive', 'samples']) {
        if (!running.has(id)) await startTask(ctx, id);
      }
      const results = await Promise.allSettled(running.values());
      const failed = [...running.keys()].filter((_, i) => results[i].status === 'rejected');
      if (failed.length > 0) {
        log(ctx.version, 'blocker', `Background tasks failed: ${failed.join(', ')}. See their logs in ${ctx.dir}.`);
        throw new Error(`These tasks failed: ${failed.join(', ')}. Read their logs in ${ctx.dir}, fix the cause, and run the same command to retry them.`);
      }
    },
  },
];

