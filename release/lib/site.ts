import { setTimeout as sleep } from 'node:timers/promises';

import { read, tryRead } from './sh.ts';

export const SITE = 'jhipster/jhipster.github.io';

export type SitePr = { state: string; headRefOid: string; statusCheckRollup: { context?: string; state?: string }[] };

const readPr = (pr: number): SitePr => JSON.parse(read('gh', ['pr', 'view', String(pr), '--repo', SITE, '--json', 'state,headRefOid,statusCheckRollup'])) as SitePr;

export const sitePr = readPr;

export const closedMessage = (pr: number): string => `https://github.com/${SITE}/pull/${pr} was closed without merging it. Reopen it, then run the same command again.`;

/** Netlify's deploy preview, which builds the site: pending until it's reported for the commit that was just pushed. */
export const previewResult = (pr: SitePr, head: string): 'pending' | 'passed' | 'failed' => {
  const preview = pr.headRefOid === head ? pr.statusCheckRollup.find(check => check.context?.endsWith('/deploy-preview')) : undefined;
  if (preview?.state === 'SUCCESS') return 'passed';
  return preview?.state === 'FAILURE' || preview?.state === 'ERROR' ? 'failed' : 'pending';
};

/**
 * Waits up to 30 minutes for the deploy preview. The branch has no required checks, which `gh pr checks --required`
 * treats as a failure, and "Test deployment" can wait in the Actions queue for a long time. Returns false when someone
 * merged the PR in the meantime.
 */
export const waitForPreview = async (pr: number, head: string, get = readPr, pause: () => Promise<unknown> = () => sleep(20_000)): Promise<boolean> => {
  for (let i = 0; i < 90; i++) {
    const current = get(pr);
    if (current.state === 'MERGED') return false;
    if (current.state === 'CLOSED') throw new Error(closedMessage(pr));
    const result = previewResult(current, head);
    if (result === 'passed') return true;
    if (result === 'failed') throw new Error(`The Netlify preview of https://github.com/${SITE}/pull/${pr} failed. Fix the post, then run the same command again.`);
    await pause();
  }
  throw new Error(`The Netlify preview of https://github.com/${SITE}/pull/${pr} isn't done after 30 minutes. Check it, then run the same command again.`);
};

/** A release's post on a branch, whatever date it has, or undefined when it's not there. */
export const postOn = (dir: string, ref: string, version: string): string | undefined => {
  const path = read('git', ['ls-tree', '--name-only', ref, 'docs/releases/'], { cwd: dir })
    .split('\n')
    .find(name => name.endsWith(`-jhipster-release-${version}.mdx`));
  return path && tryRead('git', ['show', `${ref}:${path}`], { cwd: dir });
};
