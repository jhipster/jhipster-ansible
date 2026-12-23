import { setTimeout as sleep } from 'node:timers/promises';

import type { Ctx, Step } from '../lib/context.ts';
import { REPO, type Milestone, findMilestone, ghWrite } from '../lib/gh.ts';
import { log } from '../lib/log.ts';
import { isDryRun } from '../lib/sh.ts';
import { saveState } from '../lib/state.ts';
import { collectItems } from './vote.ts';

const ensureMilestone = (title: string): Milestone | undefined => findMilestone(title) ?? ghWrite<Milestone>('POST', `repos/${REPO}/milestones`, { title });

/**
 * Puts everything in the release into its milestone. GitHub limits how fast issues can be edited, so this
 * goes one item a second and saves its progress, which makes a large release take 20 minutes or more.
 * It runs in the background when the vote ends, and again on release day for anything merged since.
 */
export const assignMilestone = async (ctx: Ctx, quiet = false): Promise<number> => {
  const milestone = ensureMilestone(ctx.version);
  const items = collectItems(ctx);
  const assigned = new Set(ctx.state.milestoneAssigned ?? []);
  // Leave items another milestone already claims, like backports a maintenance release counted.
  const todo = items.filter(item => !assigned.has(item.number) && item.milestone !== ctx.version && item.milestone === undefined);
  if (!quiet) console.log(`  ${items.length} items since ${ctx.previousTag}, ${todo.length} to put in the ${ctx.version} milestone.`);
  for (const [index, item] of todo.entries()) {
    ghWrite('PATCH', `repos/${REPO}/issues/${item.number}`, { milestone: milestone?.number ?? 0 });
    assigned.add(item.number);
    if (index % 20 === 19 || index === todo.length - 1) {
      ctx.state.milestoneAssigned = [...assigned];
      saveState(ctx.state);
      if (!quiet) console.log(`  ${index + 1}/${todo.length}`);
    }
    if (!isDryRun()) await sleep(1000);
  }
  return todo.length;
};

export const milestoneSteps: Step[] = [
  {
    id: 'milestone',
    title: 'Create the milestone and assign the release items',
    run: async ctx => {
      const start = Date.now();
      const count = await assignMilestone(ctx);
      const minutes = Math.round((Date.now() - start) / 60000);
      log(ctx.version, 'step', `Assigned ${count} items to the ${ctx.version} milestone in ${minutes} minutes.`);
    },
  },
];
