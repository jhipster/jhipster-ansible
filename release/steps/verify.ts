import { setTimeout as sleep } from 'node:timers/promises';

import type { Ctx } from '../lib/context.ts';
import { REPO, ghGet } from '../lib/gh.ts';
import { log } from '../lib/log.ts';
import { untaggedApps } from '../lib/samples.ts';
import { tryRead } from '../lib/sh.ts';
import { distTag, siteUrl } from './release.ts';

export type Probe = { name: string; check: () => Promise<boolean> | boolean };

const ok = async (url: string): Promise<boolean> => {
  try {
    return (await fetch(url, { method: 'HEAD' })).ok;
  } catch {
    return false;
  }
};

let archiveRerun = false;

/** The documentation archive is about 4 GB, and its Pages deploy sometimes times out. Rerun it once. */
const rerunArchiveDeploy = (ctx: Ctx): void => {
  if (archiveRerun) return;
  const runs = ghGet<{ workflow_runs: { id: number; conclusion: string | null; status: string }[] }>('repos/jhipster/documentation-archive/actions/runs', { per_page: 1 }).workflow_runs;
  if (runs[0]?.status === 'completed' && runs[0].conclusion === 'failure') {
    tryRead('gh', ['run', 'rerun', String(runs[0].id), '--repo', 'jhipster/documentation-archive', '--failed']);
    archiveRerun = true;
    log(ctx.version, 'flaky', `The documentation archive Pages deploy failed (run ${runs[0].id}), so it was rerun.`);
  }
};

export const probes = (ctx: Ctx): Probe[] => [
  {
    name: `npm ${distTag(ctx)} is ${ctx.version}`,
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
  { minutes = 120, pause = () => sleep(60_000) }: { minutes?: number; pause?: () => Promise<unknown> } = {},
): Promise<void> => {
  const pending = new Map(checks.map(p => [p.name, p]));
  log(ctx.version, 'step', `Checks started: ${[...pending.keys()].join(', ')}.`);
  console.log(`  Checking every minute for up to ${minutes / 60} hours. If you stop or your computer restarts, run the same command to keep checking.`);
  for (let minute = 0; minute < minutes && pending.size > 0; minute++) {
    for (const [name, probe] of pending) {
      try {
        if (await probe.check()) {
          pending.delete(name);
          log(ctx.version, 'done', `${name} (after ${minute} minutes)`);
          console.log(`  ✔ ${name}`);
        }
      } catch (error) {
        console.error(`${name}: ${(error as Error).message}`);
      }
    }
    if (pending.size > 0 && minute < minutes - 1) await pause();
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
