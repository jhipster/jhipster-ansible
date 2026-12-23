import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Step } from '../lib/context.ts';
import { ask, gate, waitFor } from '../lib/gate.ts';
import { REPO, findReleaseIssue } from '../lib/gh.ts';
import { log } from '../lib/log.ts';
import { copyToClipboard, exec, isDryRun, open, tryRead } from '../lib/sh.ts';
import { postedLinks, recordLinks, saveState } from '../lib/state.ts';
import { composeUrls, dropUnfilled, fill, graphemes, linkProblem, sections, template, xLength } from '../lib/text.ts';
import { finalValues, releaseUrl, siteUrl } from './release.ts';
import { onlineSteps } from './online.ts';
import { probes, verify } from './verify.ts';

const firstName = (): string => (tryRead('git', ['config', 'user.name']) ?? '').split(' ')[0];

export const lengthProblems = (posts: Record<string, string>): string[] => {
  const problems: string[] = [];
  if (posts.x && xLength(posts.x) > 280) problems.push(`The X post is ${xLength(posts.x)} characters; X allows 280.`);
  if (posts.bluesky && graphemes(posts.bluesky) > 300) problems.push(`The Bluesky post is ${graphemes(posts.bluesky)} characters; Bluesky allows 300.`);
  return problems;
};

export const announceSteps: Step[] = [
  {
    id: 'announce',
    title: 'Open the announcements for you to post',
    done: ctx => ctx.state.links !== undefined,
    run: async ctx => {
      const file = join(ctx.dir, 'announcements-final.md');
      writeFileSync(file, fill(readFileSync(join(ctx.dir, 'announcements.md'), 'utf8'), finalValues(ctx)));
      for (;;) {
        const problems = lengthProblems(sections(readFileSync(file, 'utf8')));
        if (problems.length === 0) break;
        await gate(`${problems.join('\n')}\nEdit ${file} to shorten it.`, [file]);
      }
      await gate(`Next, X, Bluesky and LinkedIn open with the posts from ${file} filled in. The LinkedIn text is also on your clipboard, in case LinkedIn drops it.`, [file]);
      const posts = sections(readFileSync(file, 'utf8'));
      copyToClipboard(posts.linkedin ?? '');
      for (const url of Object.values(composeUrls(posts))) open(url);
      const posted = postedLinks();
      const links: Record<string, string> = {};
      for (const network of ['linkedin', 'x', 'bluesky']) {
        const link = await ask(`Link to your ${network === 'x' ? 'X' : network === 'linkedin' ? 'LinkedIn' : 'Bluesky'} post (Enter if you didn't post there):`, `https://example.com/${network}`, answer =>
          isDryRun() || answer === '' ? undefined : linkProblem(network, answer, posted),
        );
        if (link) links[network] = link;
      }
      ctx.state.links = links;
      saveState(ctx.state);
      recordLinks(ctx.version, Object.values(links));
      log(ctx.version, 'manual', `Posted: ${Object.values(links).join(', ') || 'nowhere'}`);
    },
  },
  {
    id: 'followup-email',
    title: 'Draft the VOTE thread reply for you to send',
    run: async ctx => {
      const file = join(ctx.dir, 'followup-email.md');
      writeFileSync(
        file,
        dropUnfilled(fill(template('followup-email.md'), {
          VERSION: ctx.version,
          RELEASE_URL: releaseUrl(ctx),
          SITE_URL: siteUrl(ctx),
          LINKEDIN: ctx.state.links?.linkedin,
          X: ctx.state.links?.x,
          BLUESKY: ctx.state.links?.bluesky,
          NAME: firstName(),
        })),
      );
      await gate(`The reply is in ${file}. Next, it's copied to your clipboard and the VOTE thread opens.`, [file]);
      copyToClipboard(readFileSync(file, 'utf8'));
      if (ctx.state.vote) open(ctx.state.vote.url);
      await waitFor('Reply in the thread and send it.');
    },
  },
  {
    id: 'invoice',
    title: 'Open the Open Collective invoice for you to submit, then label the issue',
    run: async ctx => {
      open('https://opencollective.com/generator-jhipster/expenses/new');
      const amount = await ask('Submit the invoice for the release. Amount in dollars (Enter for 500):', '500', answer =>
        answer === '' || /^\d+$/.test(answer) ? undefined : 'Enter a whole number, like 500.',
      );
      ctx.state.invoiceAmount = amount || '500';
      saveState(ctx.state);
      // The bounty labels go on after the issue is closed: on an open issue they attract drive-by PRs.
      const issue = findReleaseIssue(ctx.version, ctx.state.issue);
      if (issue) {
        exec('gh', ['issue', 'edit', String(issue.number), '--repo', REPO, '--add-label', '$$ bug-bounty $$', '--add-label', `$${ctx.state.invoiceAmount}`]);
      }
    },
  },
  ...onlineSteps,
  {
    id: 'verify',
    title: 'Wait until npm, the GitHub release, the site, the archive, the samples and JHipster Online are live',
    run: async ctx => {
      if (isDryRun()) {
        console.log('  [dry-run] would check npm, the GitHub release, the site, the archive, the samples and JHipster Online every minute for up to 2 hours');
        return;
      }
      await verify(ctx, probes(ctx), {
        // Checks off its item in the progress comment.
        passed: probe => {
          if (!probe.id) return;
          ctx.state.live = { ...ctx.state.live, [probe.id]: new Date().toISOString() };
          saveState(ctx.state);
          ctx.report?.();
        },
      });
    },
  },
];
