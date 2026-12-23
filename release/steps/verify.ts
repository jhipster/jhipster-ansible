import { setTimeout as sleep } from 'node:timers/promises';

import type { Ctx } from '../lib/context.ts';
import { REPO, ghGet } from '../lib/gh.ts';
import { log } from '../lib/log.ts';
import { untaggedApps } from '../lib/samples.ts';
import { tryRead } from '../lib/sh.ts';
import { saveState } from '../lib/state.ts';
import { liveOnlineVersion, onlineVersionOf, skipsOnline } from './online.ts';
import { distTag, siteUrl } from './release.ts';

/** A check that something is live. id names it in the progress comment, whose item stays pending until it passes. */
export type Probe = { name: string; id?: string; check: () => Promise<boolean> | boolean };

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
    id: 'npm',
    check: () => tryRead('npm', ['view', 'generator-jhipster', `dist-tags.${distTag(ctx)}`]) === ctx.version,
  },
  { name: 'GitHub release', id: 'github-release', check: () => ok(`https://github.com/${REPO}/releases/tag/${ctx.tag}`) },
  { name: 'jhipster.tech release notes', id: 'site', check: () => ok(siteUrl(ctx)) },
  {
    name: 'documentation archive',
    id: 'archive',
    check: async () => {
      if (await ok(`https://www.jhipster.tech/documentation-archive/${ctx.tag}/`)) return true;
      rerunArchiveDeploy(ctx);
      return false;
    },
  },
  { name: 'sample apps tagged', id: 'samples', check: () => untaggedApps(ctx.githubFolder, ctx.tag).length === 0 },
  ...(ctx.state.nextReleaseSkipped ? [] : [{
    name: `"Prepare for next release" on ${ctx.branch}`,
    id: 'next-release',
    check: () => !ctx.state.nextReleasePr || tryRead('gh', ['pr', 'view', String(ctx.state.nextReleasePr), '--repo', REPO, '--json', 'state', '--jq', '.state']) === 'MERGED',
  }]),
  // JHipster Online's deploy runs when its release is published, and takes a few minutes.
  ...(skipsOnline(ctx) ? [] : [{ name: 'start.jhipster.tech', id: 'online', check: async () => {
    const expected = onlineVersionOf(ctx);
    return expected !== undefined && (await liveOnlineVersion()) === expected;
  } }]),
];

/**
 * Checks the slow, asynchronous parts of a release every minute for up to 2 hours. It throws when something still isn't
 * live, so the step isn't marked done and running the same command checks again, even after a reboot.
 */
export const verify = async (
  ctx: Pick<Ctx, 'version' | 'prerelease'>,
  checks: Probe[],
  { minutes = 120, pause = () => sleep(60_000), passed = () => undefined }: { minutes?: number; pause?: () => Promise<unknown>; passed?: (probe: Probe) => void } = {},
): Promise<void> => {
  const pending = new Map(checks.map(p => [p.name, p]));
  log(ctx.version, 'step', `Checks started: ${[...pending.keys()].join(', ')}.`);
  console.log(`  Checking every minute for up to ${minutes / 60} hours. If you stop or your computer restarts, run the same command to keep checking.`);
  for (let minute = 0; minute < minutes && pending.size > 0; minute++) {
    for (const [name, probe] of pending) {
      try {
        if (await probe.check()) {
          pending.delete(name);
          passed(probe);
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
};

/** Runs the final checks, and checks off their items in the progress comment. */
export const verifyLive = (ctx: Ctx, checks = probes(ctx), options: { minutes?: number; pause?: () => Promise<unknown> } = {}): Promise<void> =>
  verify(ctx, checks, {
    ...options,
    passed: probe => {
      if (!probe.id) return;
      ctx.state.live = { ...ctx.state.live, [probe.id]: new Date().toISOString() };
      saveState(ctx.state);
      ctx.report?.();
    },
  });
