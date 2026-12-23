import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  BUILD_MATRIX_CONSTANTS,
  GENERATOR_CONSTANTS,
  REACT_PACKAGE,
  readBomBuild,
  readDependenciesVersion,
  readReactJhipster,
  setBomBuild,
  setDependenciesVersion,
  setReactJhipster,
} from '../lib/constants.ts';
import { type Ctx, type Options, type Step, markDone } from '../lib/context.ts';
import { Stopped, ask, confirm, gate } from '../lib/gate.ts';
import { REPO, type Item, type Milestone, type WorkflowRun, checkProblems, checkRuns, dispatchedRun, draftFor, findMilestone, findRelease, findReleaseIssue, ghGet, ghTryGet, ghWrite, jhipsterRemote } from '../lib/gh.ts';
import { localDate, log } from '../lib/log.ts';
import { exec, execInteractive, execToLog, isDryRun, open, read, tryRead } from '../lib/sh.ts';
import { markSamples, onlyApps, readSampleScript, removeSamples, sampleApps, samplesFolder, unsavedMessage, unsavedSamples, untaggedApps } from '../lib/samples.ts';
import { quote } from '../lib/schedule.ts';
import { SITE, closedMessage, postOn, sitePr, waitForPreview } from '../lib/site.ts';
import { saveState } from '../lib/state.ts';
import { fill } from '../lib/text.ts';
import { distTagFor, isLatest, isPrerelease, nextVersion } from '../lib/version.ts';
import { isPrepareCommit } from '../lib/workspace.ts';
import { editFile, isIn, onTopOf, pushCommit, pushOrOpenPr, remoteFile, updateBuildMatrixSnapshot } from '../lib/worktree.ts';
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

const BOM = 'jhipster/jhipster-bom';
const REACT = 'jhipster/react-jhipster';
type BomRelease = { id: number; tag_name: string; draft: boolean; body: string | null; author: { login: string } };

const mergeReactPr = (pr: number): void => {
  exec('gh', ['pr', 'merge', String(pr), '--repo', REACT, '--squash']);
};

/** The version in the title of release-please's PR, like "chore(main): release 1.2.0". */
export const releasePrVersion = (title: string): string | undefined => /release (\d+\.\d+\.\d+)$/.exec(title)?.[1];

/**
 * The react-jhipster the release should use: the version released with it, or the latest on npm when the generator
 * points at GitHub, since a published package can't depend on a GitHub branch. Otherwise what it already uses, if any.
 */
const reactJhipsterFor = (ctx: Ctx, current: string | undefined): string | undefined => {
  if (!current) return undefined;
  if (ctx.state.reactJhipsterVersion) return ctx.state.reactJhipsterVersion;
  if (!current.startsWith('github:')) return current;
  const latest = tryRead('npm', ['view', 'react-jhipster', 'version']);
  if (!latest) throw new Error("Couldn't read react-jhipster's version from npm. Check your network, then run the same command again.");
  return latest;
};

/** Whether a ref has the "Prepare for X release" changes: the released jhipster-bom, and react-jhipster from npm. */
const prepared = (ctx: Ctx, ref: string): boolean => {
  const show = (path: string): string => tryRead('git', ['show', `${ref}:${path}`], { cwd: ctx.generatorDir }) ?? '';
  const [constants, matrix, reactJhipster] = [show(GENERATOR_CONSTANTS), show(BUILD_MATRIX_CONSTANTS), readReactJhipster(show(REACT_PACKAGE))];
  if (!constants || !matrix) return false;
  return readDependenciesVersion(constants) === bomVersion(ctx).version && !readBomBuild(matrix).force && reactJhipster === reactJhipsterFor(ctx, reactJhipster);
};

/** Whether what gets released is prepared. The local branch only counts when it's on top of GitHub's: after a release it still has that one's changes. */
const isPrepared = (ctx: Ctx): boolean => {
  const [local, remote] = [`refs/heads/${ctx.branch}`, `${ctx.remote}/${ctx.branch}`];
  return prepared(ctx, remote) || (isIn(ctx.generatorDir, remote, local) && prepared(ctx, local));
};

/** Makes the "Prepare for X release" commit on the local release branch, after updating it like the prepare playbook does. */
const commitPreparation = (ctx: Ctx): void => {
  const { version } = bomVersion(ctx);
  const dir = ctx.generatorDir;
  exec('git', ['fetch', '--quiet', ctx.remote], { cwd: dir });
  const local = tryRead('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${ctx.branch}`], { cwd: dir }) !== undefined;
  exec('git', ['checkout', '--quiet', ...(local ? [ctx.branch] : ['-b', ctx.branch, '--track', `${ctx.remote}/${ctx.branch}`])], { cwd: dir });
  exec('git', ['rebase', '--quiet', `${ctx.remote}/${ctx.branch}`], { cwd: dir });
  // An earlier commit can still be there, under the changes the rebase brought in.
  if (!isDryRun() && isPrepared(ctx)) return;
  try {
    const files = [
      editFile(dir, GENERATOR_CONSTANTS, text => setDependenciesVersion(text, version)),
      editFile(dir, BUILD_MATRIX_CONSTANTS, text => setBomBuild(text, false, version)),
    ];
    const react = readReactJhipster(readFileSync(join(dir, REACT_PACKAGE), 'utf8'));
    const reactJhipster = reactJhipsterFor(ctx, react);
    if (react && reactJhipster && reactJhipster !== react) {
      // "Prepare for next release" puts the GitHub reference back.
      if (react.startsWith('github:')) {
        ctx.state.reactJhipsterRef = react;
        saveState(ctx.state);
      }
      files.push(editFile(dir, REACT_PACKAGE, text => setReactJhipster(text, reactJhipster)));
    }
    updateBuildMatrixSnapshot(dir);
    exec('git', ['add', '--update', '--', ...files, '.blueprint/github-build-matrix'], { cwd: dir });
    exec('git', ['commit', '--quiet', '--message', `Prepare for ${ctx.version} release`], { cwd: dir });
  } catch (error) {
    // The checkout was clean, so undo the edits. Otherwise the next run refuses the uncommitted changes.
    exec('git', ['checkout', '--quiet', 'HEAD', '--', '.'], { cwd: dir });
    throw error;
  }
};

const bomDir = (ctx: Ctx): string => join(ctx.githubFolder, 'jhipster-bom');

/** Whether jhipster-bom's tag is in main on GitHub. The playbook pushes both after deploying, so that can fail on its own. GitHub knows even if someone else released it. */
export const bomPushed = (version: string): boolean =>
  ['ahead', 'identical'].includes(ghTryGet<{ status: string }>(`repos/${BOM}/compare/${version}...main`)?.status ?? '');

/** Pushes jhipster-bom's tag and main after a deploy whose push failed. */
export const pushBom = (ctx: Ctx, version: string): void => {
  const dir = bomDir(ctx);
  if (tryRead('git', ['rev-parse', '--verify', '--quiet', `refs/tags/${version}`], { cwd: dir }) === undefined) {
    throw new Error(`jhipster-bom ${version} is on Maven Central, but ${dir} doesn't have its tag. Push the tag and main from the machine that released it, then run the same command again.`);
  }
  exec('git', ['fetch', '--quiet', 'upstream', 'main'], { cwd: dir });
  const main = onTopOf(dir, 'upstream/main', 'refs/heads/main');
  if (!isIn(dir, version, main)) throw new Error(`${dir}'s main doesn't have the commit tagged ${version}. Merge the tag into main there, then run the same command again.`);
  exec('git', ['push', '--quiet', 'upstream', `refs/tags/${version}`], { cwd: dir });
  exec('git', ['push', '--quiet', 'upstream', `${main}:refs/heads/main`], { cwd: dir });
};

/** Refuses a release whose apps couldn't build, because its jhipster-bom isn't on Maven Central. */
export const checkBom = async (ctx: Ctx, onCentral = bomOnCentral): Promise<void> => {
  const bom = readDependenciesVersion(read('git', ['show', `${ctx.tag}:${GENERATOR_CONSTANTS}`], { cwd: ctx.generatorDir }));
  if (!bom.endsWith('-SNAPSHOT') && (await onCentral(bom))) return;
  throw new Error(`${ctx.tag} uses jhipster-bom ${bom}, which isn't on Maven Central, so apps generated with it wouldn't build. Once ${bom.replace('-SNAPSHOT', '')} is there, start over with: git tag -d ${ctx.tag} && git reset --hard ${ctx.remote}/${ctx.branch}, then run the same command again.`);
};

/** Whether the release branch on GitHub has the release tag's commit. */
const branchPushed = (ctx: Ctx): boolean => {
  read('git', ['fetch', '--quiet', ctx.remote, ctx.branch], { cwd: ctx.generatorDir });
  return tagCommit(ctx) !== undefined && isIn(ctx.generatorDir, tagCommit(ctx)!, `${ctx.remote}/${ctx.branch}`);
};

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
      // Preflight asks for the clone, but status and a dry run can get here without one.
      if (!existsSync(dir)) return false;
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
  ctx.active.add(id);
  ctx.report?.();
  const result = execToLog(process.execPath, args, logFile).then(() => {
    settled.add(id);
    markDone(ctx, id);
    log(ctx.version, 'step', `${task.title} (${Math.round((Date.now() - start) / 1000)}s, in the background)`);
    console.log(`  ✔ ${task.title}`);
  });
  // A failure is reported by "Wait for the background tasks"; without this handler, Node exits on the unhandled rejection.
  result.catch(() => {
    settled.add(id);
    ctx.active.delete(id);
    ctx.report?.();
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
  // jhipster-bom is released once the vote passes, and the release commit needs it on Maven Central.
  {
    id: 'bom',
    title: 'Release jhipster-bom',
    done: async ctx => {
      const { version, needsRelease } = bomVersion(ctx);
      if (!needsRelease) return true;
      if (!(await bomOnCentral(version)) || !bomPushed(version)) return false;
      // The progress comment links to it, even if someone else released it.
      ctx.state.bomVersion = version;
      return true;
    },
    run: async ctx => {
      const { version } = bomVersion(ctx);
      if (await bomOnCentral(version)) {
        await gate(`jhipster-bom ${version} is on Maven Central, but its tag or main isn't on GitHub. Push them?`);
        pushBom(ctx, version);
        ctx.state.bomVersion = version;
        saveState(ctx.state);
        return;
      }
      const vars = `github_folder=${ctx.githubFolder} release_version=${version}`;
      // After a failed deploy, the release commit and tag already exist, and preparing again stops with "already tagged".
      const prepared = tryRead('git', ['rev-parse', '-q', '--verify', `refs/tags/${version}`], { cwd: bomDir(ctx) }) !== undefined;
      if (prepared) {
        await gate(`jhipster-bom ${version} is already tagged, so only the deploy runs again. If the last deploy finished and only its push failed, answer no, and run the same command once it's on Maven Central. Deploy it to Maven Central with your Central token and GPG key.`);
      } else {
        const snapshot = `${version.replace(/\d+$/, n => String(+n + 1))}-SNAPSHOT`;
        const next = (await ask(`jhipster-bom's next development version after ${version}? (Enter for ${snapshot})`, snapshot, answer =>
          answer === '' || /^\d+\.\d+\.\d+(-[a-z]+\.\d+)?-SNAPSHOT$/.test(answer) ? undefined : `Enter a version like ${snapshot}.`,
        )) || snapshot;
        await gate(`Prepare and deploy jhipster-bom ${version} to Maven Central with your Central token and GPG key.`);
        execInteractive('ansible-playbook', ['-v', 'playbooks/jhipster-bom-prepare.yml', '-e', `${vars} next_version=${next}`], { cwd: ctx.ansibleDir });
      }
      execInteractive('ansible-playbook', ['-v', 'playbooks/jhipster-bom-release.yml', '-e', vars], { cwd: ctx.ansibleDir });
      ctx.state.bomVersion = version;
      saveState(ctx.state);
    },
  },
  {
    id: 'bom-central',
    title: 'Wait for jhipster-bom on Maven Central',
    done: async ctx => !bomVersion(ctx).needsRelease || (await bomOnCentral(bomVersion(ctx).version)),
    run: async ctx => {
      const { version } = bomVersion(ctx);
      if (isDryRun()) {
        console.log(`  [dry-run] would wait for jhipster-bom ${version} on Maven Central`);
        return;
      }
      console.log(`  Checking Maven Central every 30 seconds for jhipster-bom ${version}, for up to an hour.`);
      for (let i = 0; i < 120; i++) {
        // A network error here shouldn't end the wait.
        if (await bomOnCentral(version).catch(() => false)) return;
        await sleep(30_000);
      }
      throw new Error(`jhipster-bom ${version} isn't on Maven Central after an hour. Check the deployment at https://central.sonatype.com/publishing/deployments, then run the same command to check again.`);
    },
  },
  {
    id: 'bom-github-release',
    title: 'Publish the jhipster-bom GitHub release',
    done: ctx => {
      const { version, needsRelease } = bomVersion(ctx);
      return !needsRelease || ghGet<BomRelease[]>(`repos/${BOM}/releases`, { per_page: 10 }).some(r => r.tag_name === version && !r.draft);
    },
    run: async ctx => {
      const { version } = bomVersion(ctx);
      const releases = isDryRun() ? [] : ghGet<BomRelease[]>(`repos/${BOM}/releases`, { per_page: 30 });
      const draft = draftFor(releases, version);
      // Release Drafter keeps a draft of the merged PRs. Without one, GitHub writes the notes from the PRs since the last release.
      const file = join(ctx.dir, 'jhipster-bom-release.md');
      // A rerun keeps your edits.
      if (!existsSync(file)) {
        const body = draft?.body || (isDryRun() ? '' : (ghWrite<{ body: string }>('POST', `repos/${BOM}/releases/generate-notes`, { tag_name: version })?.body ?? ''));
        writeFileSync(file, body);
      }
      await gate(`Publish the jhipster-bom ${version} GitHub release, with the notes in ${file}.`, [file]);
      const latest = isLatest(version, releases.filter(r => !r.draft).map(r => r.tag_name));
      const fields = { tag_name: version, name: version, body: readFileSync(file, 'utf8'), draft: false, prerelease: isPrerelease(version), make_latest: String(latest) };
      if (draft) ghWrite('PATCH', `repos/${BOM}/releases/${draft.id}`, fields);
      else ghWrite('POST', `repos/${BOM}/releases`, fields);
    },
  },
  {
    id: 'react-jhipster',
    title: 'Release react-jhipster, if it has changes to release',
    run: async ctx => {
      if (!readReactJhipster(remoteFile(ctx, REACT_PACKAGE))) {
        console.log(`  ${ctx.branch} doesn't use react-jhipster, so there's nothing to release.`);
        return;
      }
      if (!ctx.state.reactJhipsterVersion) {
        // react-jhipster releases itself: merging release-please's PR tags the version and publishes it from GitHub Actions.
        const prs = JSON.parse(read('gh', ['pr', 'list', '--repo', REACT, '--state', 'open', '--base', 'main', '--json', 'number,title,url,headRefName'])) as { number: number; title: string; url: string; headRefName: string }[];
        const pr = prs.find(p => p.headRefName.startsWith('release-please--'));
        const version = pr && releasePrVersion(pr.title);
        if (!pr || !version) {
          console.log('  react-jhipster has no release PR open, so there\'s nothing to release.');
          return;
        }
        // It's usually released on its own, outside JHipster releases, but generated apps may need what's on main.
        if (!(await gate(`react-jhipster ${version} is ready to release: ${pr.url}\nMerge that PR, which publishes it to npm, so ${ctx.version} uses it? Skip if it doesn't need a release.`, [], { skip: true }))) return;
        if (isDryRun()) {
          mergeReactPr(pr.number);
          return;
        }
        // Saved before merging, so a rerun waits for this version whatever happens in between.
        ctx.state.reactJhipsterVersion = version;
        ctx.state.reactJhipsterPr = pr.number;
        saveState(ctx.state);
      }
      const { reactJhipsterPr } = ctx.state;
      if (reactJhipsterPr && read('gh', ['pr', 'view', String(reactJhipsterPr), '--repo', REACT, '--json', 'state', '--jq', '.state']) === 'OPEN') mergeReactPr(reactJhipsterPr);
      const version = ctx.state.reactJhipsterVersion;
      console.log(`  Checking npm every 30 seconds for react-jhipster ${version}, for up to 30 minutes.`);
      for (let i = 0; i < 60; i++) {
        if (tryRead('npm', ['view', `react-jhipster@${version}`, 'version']) === version) return;
        await sleep(30_000);
      }
      throw new Error(`react-jhipster ${version} isn't on npm after 30 minutes. Check https://github.com/${REACT}/actions, then run the same command to check again.`);
    },
  },
  {
    id: 'prepare-commit',
    title: 'Commit the switch to the released jhipster-bom and react-jhipster',
    done: isPrepared,
    run: async ctx => {
      const { version } = bomVersion(ctx);
      if (read('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: ctx.generatorDir })) {
        throw new Stopped(`${ctx.generatorDir} has uncommitted changes. Commit or stash them, then run the same command again.`);
      }
      await gate(`Commit "Prepare for ${ctx.version} release" on ${ctx.branch}: jhipster-bom ${version}, no source build of it in CI, and react-jhipster from npm if it's used. It goes out with the release commit.`);
      commitPreparation(ctx);
    },
  },
  {
    id: 'prepare',
    title: `Commit and tag the release`,
    // The tag alone isn't enough: it exists before you're asked, so a rerun after a no or a Ctrl+C asks again.
    done: ctx => tagCommit(ctx) !== undefined && tagCommit(ctx) === ctx.state.approved,
    run: async ctx => {
      if (tagCommit(ctx) === undefined) {
        // The prepare commit is gone after starting over, and new commits on GitHub can undo what it switched.
        if (!isDryRun() && !isPrepared(ctx)) commitPreparation(ctx);
        execInteractive('ansible-playbook', ['-v', 'playbooks/generator-jhipster-prepare.yml', '-e', `github_folder=${ctx.githubFolder} branch=${ctx.branch} release_type=${ctx.version}`], { cwd: ctx.ansibleDir });
      }
      const show = isDryRun() ? '' : read('git', ['show', '--stat', '--format=%h %s%n%D', `${ctx.tag}^{commit}`], { cwd: ctx.generatorDir });
      // Only the release commit and the tool's prepare commit should be new. More means local commits would be released without review.
      const extra = isDryRun() ? [] : read('git', ['log', '--format=%h %s', `${ctx.remote}/${ctx.branch}..${ctx.tag}~1`], { cwd: ctx.generatorDir }).split('\n').filter(Boolean).filter(commit => !isPrepareCommit(ctx.generatorDir, commit, ctx.version));
      const warning = extra.length > 0 ? `\n! These commits aren't on ${ctx.remote}/${ctx.branch} and would be released too:\n  ${extra.join('\n  ')}\n` : '';
      if (!isDryRun()) await checkBom(ctx);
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
    done: branchPushed,
    run: ctx => {
      const { pr } = pushOrOpenPr(ctx, {
        dir: ctx.generatorDir,
        commit: isDryRun() ? `${ctx.tag}^{commit}` : onTopOf(ctx.generatorDir, `${ctx.remote}/${ctx.branch}`, ctx.tag),
        base: ctx.branch,
        name: 'release',
        title: `Release ${ctx.tag}`,
        body: `The commits under the ${ctx.tag} tag, which is already published. Merge it with a merge commit, so the tagged commit stays in ${ctx.branch}'s history.`,
        merge: 'merge',
      });
      if (pr) {
        ctx.state.releasePr = pr;
        saveState(ctx.state);
      }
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
      const issue = findReleaseIssue(ctx.version, ctx.state.issue);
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
    // Before the release commits are on the branch, it still builds from source, but the release turns that off.
    done: ctx => branchPushed(ctx) && readBomBuild(remoteFile(ctx, BUILD_MATRIX_CONSTANTS)).force,
    run: async ctx => {
      if (!isDryRun() && !branchPushed(ctx)) {
        throw new Stopped(`The release commits aren't on ${ctx.branch} yet. Once https://github.com/${REPO}/pull/${ctx.state.releasePr} is merged, run the same command again.`);
      }
      if (!(await gate(`Push "Prepare for next release" to ${ctx.branch}, so CI builds jhipster-bom from source again and ${ctx.branch} is open for contributions.`, [], { skip: true }))) {
        ctx.state.nextReleaseSkipped = true;
        saveState(ctx.state);
        return;
      }
      const { commit, pr } = pushCommit(ctx, {
        name: 'next',
        base: ctx.branch,
        title: 'Prepare for next release',
        body: `Builds jhipster-bom from source again after the ${ctx.version} release.`,
        commitMessage: 'Prepare for next release',
        edit: dir => [
          editFile(dir, BUILD_MATRIX_CONSTANTS, text => setBomBuild(text, true, 'main')),
          ...(ctx.state.reactJhipsterRef && readReactJhipster(readFileSync(join(dir, REACT_PACKAGE), 'utf8')) ? [editFile(dir, REACT_PACKAGE, text => setReactJhipster(text, ctx.state.reactJhipsterRef!))] : []),
        ],
        after: updateBuildMatrixSnapshot,
      });
      ctx.state.nextReleaseCommit = commit;
      ctx.state.nextReleasePr = pr;
      saveState(ctx.state);
    },
  },
  {
    id: 'wait-background',
    title: 'Wait for the background tasks',
    run: async ctx => {
      // After a failure or an interrupted run, restart the tasks that haven't finished.
      for (const id of ['site', 'archive', 'samples', ...(ctx.state.docker ? ['docker'] : [])]) {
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

