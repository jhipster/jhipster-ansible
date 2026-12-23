import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { BUILD_MATRIX_CONSTANTS, setBomBuild } from '../lib/constants.ts';
import { type Ctx, type Options, type Step, markDone } from '../lib/context.ts';
import { Stopped, ask, confirm, gate } from '../lib/gate.ts';
import { REPO, type Item, type Milestone, type WorkflowRun, checkProblems, checkRuns, dispatchedRun, findMilestone, findRelease, findReleaseIssue, ghGet, ghWrite, jhipsterRemote } from '../lib/gh.ts';
import { localDate, log } from '../lib/log.ts';
import { exec, execInteractive, execToLog, isDryRun, open, read, tryRead } from '../lib/sh.ts';
import { markSamples, onlyApps, readSampleScript, removeSamples, sampleApps, samplesFolder, unsavedMessage, unsavedSamples, untaggedApps } from '../lib/samples.ts';
import { quote } from '../lib/schedule.ts';
import { SITE, closedMessage, postOn, sitePr, waitForPreview } from '../lib/site.ts';
import { saveState } from '../lib/state.ts';
import { fill } from '../lib/text.ts';
import { distTagFor, nextVersion } from '../lib/version.ts';
import { editFile, openPr, updateBuildMatrixSnapshot } from '../lib/worktree.ts';
import { assignMilestone } from './milestone.ts';
import { NOTES_FILES, bomOnCentral, bomVersion, notesHash, notesValues, siteFile, voteOver } from './vote.ts';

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
  // Once it's confirmed at the summary, it doesn't change.
  const chosen = ctx.options.distTag ?? ctx.state.distTag;
  if (chosen) return chosen;
  const latest = tryRead('npm', ['view', 'generator-jhipster', 'dist-tags.latest']);
  const tag = distTagFor(ctx.version, latest);
  if (!tag && !latest) throw new Error("Couldn't read generator-jhipster's latest version from npm. Check your network, then run the same command again.");
  if (!tag) throw new Error(`${ctx.version} is lower than ${latest}, the latest on npm. Choose a dist-tag with --dist-tag, for example --dist-tag v${ctx.version.split('.')[0]}-lts.`);
  return tag;
};

export const releaseUrl = (ctx: Ctx): string => `https://github.com/${REPO}/releases/tag/${ctx.tag}`;
export const siteUrl = (ctx: Ctx): string => `https://www.jhipster.tech/${releaseDate(ctx).replaceAll('-', '/')}/jhipster-release-${ctx.version}.html`;

/**
 * The VOTE email asks people to review the notes on GitHub, but the release publishes the local files. When someone
 * changed the draft release or pushed to the site PR, shows both versions so their changes aren't lost.
 */
const keepReviewEdits = async (ctx: Ctx): Promise<void> => {
  // Once the release is confirmed, the site task pushes to the PR itself.
  if (ctx.state.done['summary']) return;
  const files: string[] = [];
  const save = (name: string, edited: string, text: string): void => {
    writeFileSync(join(ctx.dir, edited), text);
    files.push(join(ctx.dir, name), join(ctx.dir, edited));
  };
  const release = findRelease(ctx.tag);
  const draftNotes = release?.draft ? notesHash(release.body) : ctx.state.draftNotes;
  if (ctx.state.draftNotes && draftNotes !== ctx.state.draftNotes) save('github-release.md', 'github-release.edited.md', release!.body);
  const pr = ctx.state.sitePr ? sitePr(ctx.state.sitePr) : undefined;
  const siteHead = pr?.state === 'OPEN' ? pr.headRefOid : ctx.state.siteHead;
  if (ctx.state.siteHead && siteHead !== ctx.state.siteHead) {
    const main = join(ctx.githubFolder, 'jhipster.github.io');
    read('git', ['fetch', '--quiet', jhipsterRemote(main, 'jhipster.github.io'), `release-${ctx.version}`], { cwd: main });
    save('site-release.mdx', 'site-release.edited.mdx', postOn(main, 'FETCH_HEAD', ctx.version) ?? '');
  }
  if (files.length === 0) return;
  await gate(`The release notes changed on GitHub since the tool put them there, and the release publishes your local files. Copy the changes to keep from the .edited files into the others, and leave the {{PLACEHOLDERS}} in:\n${files.map(file => `  ${file}`).join('\n')}`, files);
  Object.assign(ctx.state, { draftNotes, siteHead });
  ctx.state.notesApproved = Object.fromEntries(NOTES_FILES.map(name => join(ctx.dir, name)).map(file => [file, hash(file)]));
  saveState(ctx.state);
};

/** The commit under the local release tag. */
const tagCommit = (ctx: Ctx): string | undefined => tryRead('git', ['rev-parse', '--verify', '--quiet', `refs/tags/${ctx.tag}^{commit}`], { cwd: ctx.generatorDir });

/** The rest of the release publishes and generates from the generator-jhipster checkout, so when it resumes, that still has to be the commit you approved. */
export const checkApproved = (ctx: Ctx): void => {
  const { approved, done } = ctx.state;
  if (!approved || ['samples', 'publish', 'push-branch'].every(id => done[id])) return;
  if (tagCommit(ctx) !== approved) throw new Stopped(`${ctx.tag} isn't the commit you approved anymore (${approved.slice(0, 8)}). Put it back with: git -C ${ctx.generatorDir} tag -f ${ctx.tag} ${approved}`);
  if (read('git', ['rev-parse', 'HEAD'], { cwd: ctx.generatorDir }) !== approved) {
    throw new Stopped(`${ctx.generatorDir} isn't at the release you approved, ${ctx.tag}. Check out ${ctx.branch} there, at ${ctx.tag}, then run the same command again.`);
  }
};

/** Everything that has to be true before anything is published. */
export const releasePreflight = async (ctx: Ctx, force: boolean): Promise<void> => {
  const problems: string[] = [];
  if (!voteOver(ctx) && !force) {
    throw new Stopped(`The vote ends ${ctx.state.vote ? new Date(ctx.state.vote.deadline).toLocaleString() : '72 hours after the VOTE email'}. Run the same command after that to release.`);
  }
  checkApproved(ctx);
  await keepReviewEdits(ctx);
  if (!ctx.state.done['samples']) {
    const samples = samplesFolder(ctx.githubFolder);
    const unsaved = unsavedSamples(samples, sampleApps(readSampleScript(ctx.githubFolder)), ctx.version);
    if (unsaved.length > 0) throw new Stopped(`${unsavedMessage(samples, unsaved)} Then run the same command again.`);
  }
  for (const [file, sha] of Object.entries(ctx.state.notesApproved ?? {})) {
    if (existsSync(file) && hash(file) !== sha) problems.push(`${file} changed after you approved it. It's used as it is now.`);
  }
  const { version: bom } = bomVersion(ctx);
  if (!(await bomOnCentral(bom))) problems.push(`jhipster-bom ${bom} isn't on Maven Central yet, so apps generated with ${ctx.version} can't build.`);
  if (ctx.state.prepareReleasePr) {
    const state = read('gh', ['pr', 'view', String(ctx.state.prepareReleasePr), '--repo', REPO, '--json', 'state', '--jq', '.state']);
    if (state !== 'MERGED') problems.push(`"Prepare for ${ctx.version} release" (#${ctx.state.prepareReleasePr}) is ${state.toLowerCase()}, not merged.`);
  }
  const milestone = findMilestone(ctx.version);
  const issue = findReleaseIssue(ctx.version, ctx.state.issue);
  if (milestone) {
    const open = ghGet<{ number: number; title: string }[]>(`repos/${REPO}/issues`, { milestone: milestone.number, state: 'open', per_page: 100 }).filter(i => i.number !== issue?.number);
    if (open.length > 0) problems.push(`The milestone has ${open.length} open items besides the release issue: ${open.map(i => `#${i.number}`).join(', ')}.`);
  }
  // Fetch again, since assigning the milestone can take 20 minutes and the release takes whatever is on the branch.
  read('git', ['fetch', '--quiet', ctx.remote, ctx.branch], { cwd: ctx.generatorDir });
  const head = read('git', ['rev-parse', `${ctx.remote}/${ctx.branch}`], { cwd: ctx.generatorDir });
  const { failed, unfinished } = checkProblems(checkRuns(head));
  const some = (names: string[]): string => `${names.slice(0, 5).join(', ')}${names.length > 5 ? ', ...' : ''}`;
  if (failed.length > 0) problems.push(`${failed.length} checks didn't pass on ${ctx.branch} (${head.slice(0, 8)}): ${some(failed)}.`);
  if (unfinished.length > 0) problems.push(`${unfinished.length} checks haven't finished on ${ctx.branch} (${head.slice(0, 8)}): ${some(unfinished)}.`);
  if (problems.length > 0) {
    log(ctx.version, 'blocker', `Release preflight: ${problems.join(' ')}`);
    await gate(`Before releasing:\n${problems.map(p => `  ! ${p}`).join('\n')}\nRelease anyway?`);
  }
};

/** Dates the release notes today and merges their PR. */
const mergeSitePr = async (ctx: Ctx, { pr, dir, remote, target }: { pr: number; dir: string; remote: string; target: string }): Promise<void> => {
  const branch = `release-${ctx.version}`;
  if (!existsSync(dir)) throw new Error(`${dir} doesn't exist. It's made when the site PR is opened at vote time.`);
  // Start from the PR, which reviewers may have pushed to.
  exec('git', ['fetch', '--quiet', remote, branch], { cwd: dir });
  exec('git', ['reset', '--quiet', '--hard', 'FETCH_HEAD'], { cwd: dir });
  // Re-date the notes to today and fill in the final count, so the PR never needs a manual rename.
  for (const old of readdirSync(join(dir, 'docs/releases')).filter(f => f.endsWith(`-jhipster-release-${ctx.version}.mdx`))) {
    if (`docs/releases/${old}` !== target) exec('git', ['rm', '--quiet', `docs/releases/${old}`], { cwd: dir });
  }
  writeFileSync(join(dir, target), fill(readFileSync(join(ctx.dir, 'site-release.mdx'), 'utf8'), finalValues(ctx)));
  exec('npx', ['--yes', 'prettier@3.6.2', '--write', target], { cwd: dir });
  exec('git', ['add', '--all', 'docs/releases'], { cwd: dir });
  if (tryRead('git', ['diff', '--cached', '--quiet'], { cwd: dir }) === undefined) {
    exec('git', ['commit', '--quiet', '--message', `Date the v${ctx.version} release notes`], { cwd: dir });
    exec('git', ['push', '--quiet', remote, `HEAD:refs/heads/${branch}`], { cwd: dir });
  }
  exec('gh', ['pr', 'ready', String(pr), '--repo', SITE]);
  if (!(await waitForPreview(pr, read('git', ['rev-parse', 'HEAD'], { cwd: dir })))) return;
  try {
    exec('gh', ['pr', 'merge', String(pr), '--repo', SITE, '--squash']);
  } catch {
    // PRs in a GitHub stack refuse `gh pr merge`.
    exec('gh', ['stack', 'merge', String(pr), '--squash', '--yes'], { cwd: dir });
  }
};

/** Steps that run as separate processes while publishing waits, each with its own log file. */
export const backgroundTasks: Record<string, Step> = {
  site: {
    id: 'site',
    title: 'Merge the jhipster.tech release notes and tag the site',
    done: ctx => tryRead('git', ['ls-remote', '--exit-code', '--tags', 'git@github.com:jhipster/jhipster.github.io.git', `refs/tags/${ctx.tag}`]) !== undefined,
    run: async ctx => {
      const main = join(ctx.githubFolder, 'jhipster.github.io');
      const remote = jhipsterRemote(main, 'jhipster.github.io');
      const dir = join(ctx.githubFolder, `jhgio-${ctx.version}`);
      const target = siteFile(ctx, releaseDate(ctx));
      if (isDryRun()) {
        console.log(`  [dry-run] would re-date ${ctx.version}'s notes to ${target} in ${dir}, merge #${ctx.state.sitePr} and tag the site ${ctx.tag}`);
        return;
      }
      const pr = ctx.state.sitePr;
      if (!pr) throw new Error(`There's no jhipster.github.io PR for ${ctx.version}. It's opened at vote time.`);
      const { state } = sitePr(pr);
      if (state === 'CLOSED') throw new Error(closedMessage(pr));
      // After a failure past the merge, or a merge in the browser, only the tag is left.
      if (state === 'OPEN') await mergeSitePr(ctx, { pr, dir, remote, target });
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
      return (tryRead('git', ['log', '-20', '--format=%s', `${jhipsterRemote(dir, 'documentation-archive')}/gh-pages`], { cwd: dir }) ?? '').split('\n').includes(`Release ${ctx.tag}`);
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
    done: ctx => untaggedApps(ctx.githubFolder, ctx.tag).length === 0,
    run: ctx => {
      // Generate with the tagged checkout instead of the npm package, which npm keeps "Validating" for about 12 minutes.
      const bin = join(ctx.dir, 'bin');
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, 'jhipster'), `#!/bin/sh\nexec node ${quote(join(ctx.generatorDir, 'bin', 'jhipster.cjs'))} "$@"\n`, { mode: 0o755 });
      const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
      const automated = join(ctx.githubFolder, 'jhipster-automated-samples');
      const samples = samplesFolder(ctx.githubFolder);
      const script = readSampleScript(ctx.githubFolder);
      if (!isDryRun()) removeSamples(samples, sampleApps(script), ctx.version);
      execInteractive('bash', ['clone_samples.sh'], { cwd: automated, env });
      if (!isDryRun()) markSamples(samples, ctx.version);
      const rest = join(ctx.dir, 'generate_projects.sh');
      writeFileSync(rest, onlyApps(script, untaggedApps(ctx.githubFolder, ctx.tag)));
      exec('bash', [rest], { cwd: automated, env, input: `${ctx.tag}\n` });
    },
  },
  docker: {
    id: 'docker',
    title: 'Remove unused Docker images',
    run: () => {
      exec('docker', ['image', 'prune', '--all', '--force']);
    },
  },
  'next-release-pr': {
    id: 'next-release-pr',
    title: 'Open the "Prepare for next release" PR',
    run: ctx => {
      openPr(ctx, {
        name: 'next',
        base: ctx.branch,
        title: 'Prepare for next release',
        body: `Builds jhipster-bom from source again after the ${ctx.version} release.`,
        commitMessage: 'prepare for next release',
        edit: dir => [editFile(dir, BUILD_MATRIX_CONSTANTS, text => setBomBuild(text, true, 'main'))],
        after: updateBuildMatrixSnapshot,
      });
    },
  },
};

const running = new Map<string, Promise<void>>();
const settled = new Set<string>();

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
  const result = execToLog(process.execPath, args, logFile).then(() => {
    settled.add(id);
    markDone(ctx, id);
    log(ctx.version, 'step', `${task.title} (${Math.round((Date.now() - start) / 1000)}s, in the background)`);
    console.log(`  ✔ ${task.title}`);
  });
  // A failure is reported by "Wait for the background tasks"; without this handler, Node exits on the unhandled rejection.
  result.catch(() => {
    settled.add(id);
  });
  running.set(id, result);
};

/** Before stopping, lets the background tasks finish. A rerun would start them again in the same folders. */
export const finishBackground = async (): Promise<void> => {
  const names = [...running.keys()].filter(id => !settled.has(id));
  if (names.length === 0) return;
  console.log(`\nWaiting for the background tasks to finish before stopping: ${names.join(', ')}. Press Ctrl+C to stop them too.`);
  await Promise.allSettled(running.values());
};

export const releaseSteps: Step[] = [
  {
    id: 'summary',
    title: 'Confirm what gets released',
    run: async ctx => {
      const values = finalValues(ctx);
      ctx.state.distTag = distTag(ctx);
      await gate(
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
      saveState(ctx.state);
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
    id: 'prepare',
    title: `Commit and tag the release`,
    // The tag alone isn't enough: it exists before you're asked, so a rerun after a no or a Ctrl+C asks again.
    done: ctx => tagCommit(ctx) !== undefined && tagCommit(ctx) === ctx.state.approved,
    run: async ctx => {
      if (tagCommit(ctx) === undefined) execInteractive('ansible-playbook', ['-v', 'playbooks/generator-jhipster-prepare.yml', '-e', `github_folder=${ctx.githubFolder} branch=${ctx.branch} release_type=${ctx.version}`], {
        cwd: ctx.ansibleDir,
      });
      const show = isDryRun() ? '' : read('git', ['show', '--stat', '--format=%h %s%n%D', `${ctx.tag}^{commit}`], { cwd: ctx.generatorDir });
      // Only the release commit should be new. More means local commits would be released without review.
      const extra = isDryRun() ? [] : read('git', ['log', '--format=%h %s', `${ctx.remote}/${ctx.branch}..${ctx.tag}~1`], { cwd: ctx.generatorDir }).split('\n').filter(Boolean);
      const warning = extra.length > 0 ? `\n! These commits aren't on ${ctx.remote}/${ctx.branch} and would be released too:\n  ${extra.join('\n  ')}\n` : '';
      await gate(`${show}${warning}\nPush ${ctx.tag} and publish it? To start over instead, answer no, then run: git tag -d ${ctx.tag} && git reset --hard ${ctx.remote}/${ctx.branch}`);
      ctx.state.approved = tagCommit(ctx);
      saveState(ctx.state);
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
      const docker = await confirm('Also remove the Docker images that no container uses?');
      ctx.state.docker = docker;
      saveState(ctx.state);
      for (const id of ['site', 'archive', 'samples', ...(docker ? ['docker'] : [])]) await startTask(ctx, id);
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
      const runs = (): WorkflowRun[] =>
        JSON.parse(read('gh', ['run', 'list', '--repo', REPO, '--workflow', 'publish.yml', '--event', 'workflow_dispatch', '--limit', '5', '--json', 'databaseId,url,createdAt'])) as WorkflowRun[];
      const earlier = isDryRun() ? [] : runs().map(r => r.databaseId);
      const dispatched = Date.now();
      exec('gh', ['workflow', 'run', 'publish.yml', '--repo', REPO, '--ref', ctx.branch, '-f', `tag=${ctx.tag}`, '-f', `dist-tag=${distTag(ctx)}`]);
      if (isDryRun()) return;
      let run: WorkflowRun | undefined;
      for (let i = 0; !run; i++) {
        if (i > 24) throw new Error(`The publish.yml run for ${ctx.tag} didn't start within 2 minutes. Check https://github.com/${REPO}/actions/workflows/publish.yml`);
        await sleep(5000);
        run = dispatchedRun(runs(), dispatched, earlier);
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
    title: 'Comment on and close the release issue',
    run: ctx => {
      const issue = findReleaseIssue(ctx.version, ctx.state.issue);
      if (!issue || issue.state === 'closed') return;
      exec('gh', ['issue', 'comment', String(issue.number), '--repo', REPO, '--body', `Published! ${releaseUrl(ctx)}`]);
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
    id: 'start-next-release-pr',
    title: 'Start the "Prepare for next release" PR',
    run: async ctx => {
      await startTask(ctx, 'next-release-pr');
    },
  },
  {
    id: 'wait-background',
    title: 'Wait for the background tasks',
    run: async ctx => {
      // After a failure or an interrupted run, restart the tasks that haven't finished.
      for (const id of ['site', 'archive', 'samples', 'next-release-pr', ...(ctx.state.docker ? ['docker'] : [])]) {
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

