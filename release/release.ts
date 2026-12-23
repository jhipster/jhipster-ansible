#!/usr/bin/env node
// One command for a JHipster release. Run it when the vote starts, and again on release day.
// See README.md for what each run does.
import { cpSync, existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { type Ctx, createContext, runSteps } from './lib/context.ts';
import { Stopped } from './lib/gate.ts';
import { log, releasePath } from './lib/log.ts';
import { issueComments, postProgress, progressLinks, progressSections, releaseTimeZone, renderProgress } from './lib/progress.ts';
import { detectOs, unsupported } from './lib/platform.ts';
import { setDryRun } from './lib/sh.ts';
import { lockState } from './lib/state.ts';
import { formatVersion, parseVersion } from './lib/version.ts';
import { announceSteps } from './steps/announce.ts';
import { milestoneSteps } from './steps/milestone.ts';
import { skipsOnline } from './steps/online.ts';
import { backgroundTasks, finishBackground, releasePreflight, releaseSteps, releaseUrl, siteUrl } from './steps/release.ts';
import { verifyLive } from './steps/verify.ts';
import { bomOnCentral, bomVersion, preflight, voteOver, voteSteps } from './steps/vote.ts';

const usage = `Usage: pnpm release <version> [status | milestone | verify] [options]

  <version>              the version to release, like 10.0.0-beta.1 or 9.5.1
  status                 show what's done and what's next
  milestone              assign the release's issues and PRs to its milestone (runs on its own when the vote ends)
  verify                 check npm, the site, the archive and the samples (the release run does this at the end)

  --branch <name>        the branch to release from (default: main)
  --github-folder <dir>  where your jhipster clones are (default: ~/dev)
  --publish <how>        actions (default: GitHub Actions trusted publishing) or local (npm publish with your OTP)
  --dist-tag <tag>       the npm dist-tag, when it can't be worked out from the version
  --force-vote           release before the vote deadline
  --dry-run              show every command and API call without changing anything`;

const notHere = unsupported(detectOs());
if (notHere) {
  console.error(notHere);
  process.exit(1);
}

const [major] = process.versions.node.split('.').map(Number);
if (major < 24) {
  console.error(`The release tool needs a Node.js LTS release (24 or 26), and this is ${process.version}. Switch with: nvm install --lts`);
  process.exit(1);
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    branch: { type: 'string', default: 'main' },
    'github-folder': { type: 'string', default: '~/dev' },
    publish: { type: 'string', default: 'actions' },
    'dist-tag': { type: 'string' },
    'force-vote': { type: 'boolean', default: false },
    'dry-run': { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

const [versionArg, command, taskId] = positionals;
if (values.help || !versionArg) {
  console.log(usage);
  process.exit(values.help ? 0 : 1);
}
// Without the v that parseVersion allows, since the tag, the issue and the state file add their own.
const version = formatVersion(parseVersion(versionArg));
if (values.publish !== 'actions' && values.publish !== 'local') {
  console.error('--publish must be actions or local.');
  process.exit(1);
}
if (values['dry-run']) {
  setDryRun(true);
  // A dry run writes its drafts to a temporary folder, not your Desktop. It starts from the drafts you already have.
  const drafts = releasePath(version);
  const temporary = mkdtempSync(join(tmpdir(), `jhipster-release-${version}-`));
  if (existsSync(drafts)) cpSync(drafts, temporary, { recursive: true });
  process.env.JHIPSTER_RELEASE_DIR = temporary;
}

/** Every step, in the order a release runs them. */
const sections = [
  { title: 'When the vote starts', steps: voteSteps },
  { title: 'When the vote ends', steps: milestoneSteps },
  { title: 'Release day', steps: [...releaseSteps, ...announceSteps] },
  { title: 'In the background on release day', steps: Object.values(backgroundTasks) },
];

/** Keeps the progress comment on the release issue up to date. A failed update is reported once and doesn't stop the release. */
const reportProgress = (ctx: Ctx): (() => void) => {
  const comments = issueComments(ctx);
  const timeZone = releaseTimeZone();
  let warned = false;
  return () => {
    const body = renderProgress({
      version: ctx.version,
      sections: progressSections,
      links: progressLinks({ version: ctx.version, tag: ctx.tag, state: ctx.state, siteUrl: siteUrl(ctx) }),
      done: ctx.state.done,
      // Pushed straight to the branch, it's there already. A PR for it still has to merge.
      live: { ...(ctx.state.nextReleasePr ? {} : { 'next-release': 'pushed' }), ...ctx.state.live },
      skipped: [...(skipsOnline(ctx) ? ['online-release'] : []), ...(ctx.state.nextReleaseSkipped ? ['next-release'] : [])],
      active: ctx.active,
      releaseUrl: ctx.state.done['github-release'] ? releaseUrl(ctx) : undefined,
      now: new Date(),
      timeZone,
    });
    try {
      postProgress(ctx, body, comments);
    } catch (error) {
      if (!warned) console.warn(`  Couldn't update the progress comment on the release issue, so it may be behind: ${(error as Error).message}`);
      warned = true;
    }
  };
};

const startReporting = (ctx: Ctx): void => {
  ctx.report = reportProgress(ctx);
  // Catches up when the last run's updates failed.
  if (ctx.state.progressComment) ctx.report();
};

const status = async (ctx: Ctx): Promise<void> => {
  const line = (id: string, title: string): string => `  ${ctx.state.done[id] ? '✔' : '·'} ${title}`;
  console.log(`JHipster ${ctx.version} from ${ctx.branch} (previous: ${ctx.previousTag}, ${ctx.previousDate})`);
  if (ctx.state.vote) {
    console.log(`Vote: ${ctx.state.vote.url}, ${voteOver(ctx) ? 'ended' : 'ends'} ${new Date(ctx.state.vote.deadline).toLocaleString()}`);
  }
  const bom = bomVersion(ctx);
  console.log(`jhipster-bom ${bom.version}: ${(await bomOnCentral(bom.version)) ? 'on Maven Central' : 'not on Maven Central yet'}`);
  for (const section of sections) {
    console.log(`\n${section.title}:`);
    for (const step of section.steps) console.log(line(step.id, step.title));
  }
  console.log(`\nDrafts and the run log: ${ctx.dir}`);
};

const main = async (): Promise<void> => {
  if (command === undefined || command === 'milestone' || command === 'verify') await lockState(version);
  const ctx = createContext(version, {
    branch: values.branch,
    githubFolder: values['github-folder'],
    publish: values.publish as 'actions' | 'local',
    distTag: values['dist-tag'],
  });
  switch (command) {
    case 'status':
      return status(ctx);
    case 'milestone':
      startReporting(ctx);
      return runSteps(ctx, milestoneSteps);
    case 'verify':
      if (ctx.state.progressComment) startReporting(ctx);
      return verifyLive(ctx);
    case 'task': {
      // A background task started by the release run; the parent records it as done.
      const task = backgroundTasks[taskId];
      if (!task) throw new Error(`There's no task called ${taskId}.`);
      await task.run(ctx);
      return;
    }
    case undefined:
      break;
    default:
      throw new Error(`Unknown command ${command}.\n\n${usage}`);
  }
  startReporting(ctx);
  const bom = bomVersion(ctx);
  await preflight(ctx, { central: bom.needsRelease && !(await bomOnCentral(bom.version)) });
  await runSteps(ctx, voteSteps);
  if (!voteOver(ctx) && !values['force-vote']) {
    console.log(`\nThe vote ends ${ctx.state.vote ? new Date(ctx.state.vote.deadline).toLocaleString() : 'after the VOTE email'}. Run the same command after that to release.`);
    return;
  }
  if (!ctx.state.done['milestone']) await runSteps(ctx, milestoneSteps);
  await releasePreflight(ctx, values['force-vote']);
  await runSteps(ctx, releaseSteps);
  await runSteps(ctx, announceSteps);
  log(ctx.version, 'done', 'Release day finished.');
  console.log(`\n${ctx.version} is released and live. The log is in ${join(ctx.dir, 'log.md')}.`);
};

main().catch(async error => {
  const stopped = error instanceof Stopped;
  if (stopped) console.log(`\n${error.message}`);
  else console.error(`\n${(error as Error).message}`);
  await finishBackground();
  process.exit(stopped ? 0 : 1);
});
