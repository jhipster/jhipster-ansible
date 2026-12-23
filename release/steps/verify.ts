import { setTimeout as sleep } from 'node:timers/promises';

import type { Ctx } from '../lib/context.ts';
import { REPO, ghGet } from '../lib/gh.ts';
import { log } from '../lib/log.ts';
import { untaggedApps } from '../lib/samples.ts';
import { exec, tryRead } from '../lib/sh.ts';
import { saveState } from '../lib/state.ts';
import { distTag, siteUrl } from './release.ts';

export type Probe = { name: string; check: () => Promise<boolean> | boolean };

const ok = async (url: string): Promise<boolean> => {
  try {
    return (await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(30_000) })).ok;
  } catch {
    return false;
  }
};

type ArchiveRun = { id: number; name: string; conclusion: string | null; status: string; head_commit?: { message: string } };

/** The Pages deployment of this release's archive, when it failed. */
export const failedArchiveDeploy = (runs: ArchiveRun[], tag: string): ArchiveRun | undefined => {
  const run = runs.find(r => r.name === 'pages build and deployment' && r.head_commit?.message.split('\n')[0] === `Release ${tag}`);
  return run?.status === 'completed' && run.conclusion === 'failure' ? run : undefined;
};

/** The documentation archive is about 4 GB, and its Pages deploy sometimes times out. Rerun it once. */
const rerunArchiveDeploy = (ctx: Ctx): void => {
  if (ctx.state.archiveRerun) return;
  const run = failedArchiveDeploy(ghGet<{ workflow_runs: ArchiveRun[] }>('repos/jhipster/documentation-archive/actions/runs', { per_page: 20 }).workflow_runs, ctx.tag);
  if (!run) return;
  exec('gh', ['run', 'rerun', String(run.id), '--repo', 'jhipster/documentation-archive', '--failed']);
  ctx.state.archiveRerun = run.id;
  saveState(ctx.state);
  log(ctx.version, 'flaky', `The documentation archive Pages deploy failed (run ${run.id}), so it was rerun.`);
};

export const probes = (ctx: Ctx): Probe[] => [
  {
    name: `npm dist-tag for ${ctx.version}`,
    check: () => tryRead('npm', ['view', 'generator-jhipster', `dist-tags.${distTag(ctx)}`]) === ctx.version,
  },
  { name: 'GitHub release', check: () => ok(`https://github.com/${REPO}/releases/tag/${ctx.tag}`) },
  { name: 'jhipster.tech release notes', check: () => ok(siteUrl(ctx)) },
  {
    name: 'documentation archive',
    check: async () => {
      if (await ok(`https://www.jhipster.tech/documentation-archive/${ctx.tag}/`)) return true;
      rerunArchiveDeploy(ctx);
      return false;
    },
  },
  { name: 'sample apps tagged', check: () => untaggedApps(ctx.githubFolder, ctx.tag).length === 0 },
  {
    name: '"Prepare for next release" merged',
    check: () => {
      const prs = ghGet<{ items: unknown[] }>('search/issues', { q: `repo:${REPO} is:pr is:merged head:release-${ctx.version}-next` }).items;
      return prs.length > 0;
    },
  },
];

/**
 * Checks the slow, asynchronous parts of a release every minute for up to 2 hours. It throws when something still isn't
 * live, so the step isn't marked done and running the same command checks again, even after a reboot.
 */
export const verify = async (
  ctx: Pick<Ctx, 'version' | 'prerelease'>,
  checks: Probe[],
  { minutes = 120, pause = () => sleep(60_000), now = Date.now }: { minutes?: number; pause?: () => Promise<unknown>; now?: () => number } = {},
): Promise<void> => {
  const pending = new Map(checks.map(p => [p.name, p]));
  log(ctx.version, 'step', `Checks started: ${[...pending.keys()].join(', ')}.`);
  console.log(`  Checking every minute for up to ${minutes / 60} hours. If you stop or your computer restarts, run the same command to keep checking.`);
  const start = now();
  while (pending.size > 0) {
    for (const [name, probe] of pending) {
      try {
        if (await probe.check()) {
          pending.delete(name);
          log(ctx.version, 'done', `${name} (after ${Math.round((now() - start) / 60_000)} minutes)`);
          console.log(`  ✔ ${name}`);
        }
      } catch (error) {
        console.error(`${name}: ${(error as Error).message}`);
      }
    }
    if (pending.size === 0 || now() - start >= minutes * 60_000) break;
    await pause();
  }
  if (pending.size > 0) {
    log(ctx.version, 'blocker', `After ${minutes} minutes, still not done: ${[...pending.keys()].join(', ')}.`);
    throw new Error(`After ${minutes} minutes, these still aren't done: ${[...pending.keys()].join(', ')}. Look into them, then run the same command to check again.`);
  }
  log(ctx.version, 'done', `Every check passed. ${ctx.version} is released.`);
  if (!ctx.prerelease) {
    const next = `Open the JHipster Online "Upgrade to JHipster ${ctx.version}" PR (empty description), then release JHipster Online after it merges.`;
    log(ctx.version, 'manual', next);
    console.log(`\nOne thing left: ${next}`);
  }
};
