import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { REPO, findReleaseIssue, ghWrite } from './gh.ts';
import { isDryRun } from './sh.ts';
import { type State, saveState } from './state.ts';

/**
 * A line of the comment, checked when all its steps are done. {version} in the title becomes the version. An item can
 * also wait for a step shown elsewhere, checkedBy, and then read doneTitle.
 */
export type Item = { title: string; steps: string[]; checkedBy?: string; doneTitle?: string };

export type Section = { title: string; items: Item[] };

/**
 * What the comment shows: the outcomes people following the release care about, each made of one or more of the
 * tool's steps. `pnpm release <version> status` lists every step. Removing Docker images is left out, since it's
 * housekeeping on the release manager's machine.
 */
export const progressSections: Section[] = [
  {
    title: 'Vote',
    items: [
      // The tool doesn't count votes: the vote has passed when the release manager confirms the release on release day.
      { title: 'Release vote pending', steps: ['issue', 'vote-email', 'schedule-milestone'], checkedBy: 'summary', doneTitle: 'Release vote passed' },
      { title: 'Release notes PR', steps: ['notes', 'draft-release', 'site-pr'] },
      // The "Prepare for release" PR switches the release branch to the jhipster-bom just released.
      { title: 'jhipster-bom released', steps: ['bom', 'prepare-release-pr'] },
      { title: 'Release items added to {version} milestone', steps: ['milestone'] },
    ],
  },
  {
    title: 'Release day',
    items: [
      // The prepare and release playbooks, which are one step to the release manager.
      { title: 'Tagged and published to npm', steps: ['summary', 'milestone-update', 'prepare', 'push-tag', 'start-background', 'publish', 'push-branch'] },
      { title: 'GitHub release published, issue and milestone closed', steps: ['github-release', 'close-issue', 'milestones'] },
      // Opened right after the release, in the background, so contributions can start again as soon as possible.
      { title: 'Prepare for next release PR', steps: ['start-next-release-pr', 'next-release-pr'] },
      // These three run in parallel in the background, from when the tag is pushed.
      { title: 'Website updated', steps: ['site'] },
      { title: 'Documentation Archive updated', steps: ['archive'] },
      { title: 'Sample apps updated', steps: ['samples'] },
      { title: 'Announced', steps: ['announce', 'followup-email', 'invoice'] },
      { title: 'Live everywhere', steps: ['wait-background', 'verify'] },
    ],
  },
];

export type Link = { label: string; url: string };

/** Where to see what each step produced, so anyone can check it. A step's links show once it's done. */
export const progressLinks = ({ version, tag, state, siteUrl }: { version: string; tag: string; state: State; siteUrl: string }): Record<string, Link[]> => {
  const repo = `https://github.com/${REPO}`;
  const links: Record<string, Link[]> = {
    milestone: [{ label: 'issues and PRs', url: `${repo}/issues?q=milestone:${version}` }],
    'push-tag': [{ label: tag, url: `${repo}/tree/${tag}` }],
    publish: [{ label: `generator-jhipster@${version}`, url: `https://www.npmjs.com/package/generator-jhipster/v/${version}` }],
    'github-release': [{ label: tag, url: `${repo}/releases/tag/${tag}` }],
    site: [{ label: 'jhipster.tech', url: siteUrl }],
    archive: [{ label: `jhipster.tech/documentation-archive/${tag}`, url: `https://www.jhipster.tech/documentation-archive/${tag}/` }],
    samples: [{ label: 'jhipster-sample-app', url: `https://github.com/jhipster/jhipster-sample-app/tree/${tag}` }],
  };
  if (state.vote) links['vote-email'] = [{ label: 'VOTE thread', url: state.vote.url }];
  if (state.sitePr) links['site-pr'] = [{ label: `jhipster.github.io#${state.sitePr}`, url: `https://github.com/jhipster/jhipster.github.io/pull/${state.sitePr}` }];
  if (state.bomVersion) links.bom = [{ label: state.bomVersion, url: `https://central.sonatype.com/artifact/tech.jhipster/jhipster-framework/${state.bomVersion}` }];
  if (state.prepareReleasePr) links['prepare-release-pr'] = [{ label: `generator-jhipster#${state.prepareReleasePr}`, url: `${repo}/pull/${state.prepareReleasePr}` }];
  if (state.nextReleasePr) links['next-release-pr'] = [{ label: `generator-jhipster#${state.nextReleasePr}`, url: `${repo}/pull/${state.nextReleasePr}` }];
  if (state.links) {
    const posts: [string, string | undefined][] = [['X', state.links.x], ['Bluesky', state.links.bluesky], ['LinkedIn', state.links.linkedin]];
    links.announce = posts.filter((post): post is [string, string] => post[1] !== undefined).map(([label, url]) => ({ label, url }));
  }
  return links;
};

export type Progress = {
  version: string;
  sections: Section[];
  /** Links by step id, from progressLinks. */
  links?: Record<string, Link[]>;
  /** Step ids that finished. */
  done: Record<string, string>;
  /** Step ids running now. */
  active: Iterable<string>;
  /** The GitHub release, once it's published. */
  releaseUrl?: string;
  now: Date;
  /** The release manager's time zone, shown with UTC in the last-updated note. */
  timeZone?: string;
};

/** Where the release manager is, for the comment's timestamp: JHIPSTER_RELEASE_TIMEZONE, an IANA name, or Mountain time. */
export const releaseTimeZone = (): string => {
  const zone = process.env.JHIPSTER_RELEASE_TIMEZONE ?? 'America/Denver';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
  } catch {
    throw new Error(`JHIPSTER_RELEASE_TIMEZONE is "${zone}", which isn't a time zone. Use a name like America/Denver or Europe/Paris.`);
  }
  return zone;
};

const clock = (date: Date, timeZone: string): { day: string; time: string; zone: string } => {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short' })
      .formatToParts(date)
      .map(part => [part.type, part.value]),
  );
  return { day: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}`, zone: parts.timeZoneName };
};

/** 2026-12-05 14:07 MST (21:07 UTC), with the UTC date too when it's a different day. */
export const formatTime = (date: Date, timeZone: string): string => {
  const utc = clock(date, 'UTC');
  const local = clock(date, timeZone);
  if (local.zone === 'UTC') return `${utc.day} ${utc.time} UTC`;
  return `${local.day} ${local.time} ${local.zone} (${local.day === utc.day ? '' : `${utc.day} `}${utc.time} UTC)`;
};

/**
 * The release issue comment: every step as a task list item, checked off as it finishes, with "Published!" at the
 * bottom once the GitHub release is out. The last-updated note goes away when everything is checked, since GitHub
 * shows when the comment was last edited.
 */
export const renderProgress = ({ version, sections, links = {}, done, active, releaseUrl, now, timeZone = 'UTC' }: Progress): string => {
  const running = new Set(active);
  const finished = sections.every(section => section.items.every(item => item.steps.every(id => done[id]) && (!item.checkedBy || done[item.checkedBy])));
  const lines = [`## JHipster v${version} release progress`, ''];
  if (!finished) lines.push('> [!NOTE]', `> Last updated ${formatTime(now, timeZone)}. The release tool edits this comment as each step finishes.`, '');
  for (const section of sections) {
    lines.push(`### ${section.title}`, '');
    for (const item of section.items) {
      const checked = item.steps.every(id => done[id]) && (!item.checkedBy || done[item.checkedBy]);
      const title = ((checked && item.doneTitle) || item.title).replaceAll('{version}', version);
      const shown = item.steps.filter(id => done[id]).flatMap(id => links[id] ?? []);
      const suffix = shown.length > 0 ? `: ${shown.map(link => `[${link.label}](${link.url})`).join(', ')}` : '';
      if (checked) lines.push(`- [x] ${title}${suffix}`);
      else if (item.steps.some(id => running.has(id))) lines.push(`- [ ] **${title}** (in progress)${suffix}`);
      else lines.push(`- [ ] ${title}${suffix}`);
    }
    lines.push('');
  }
  if (releaseUrl) lines.push(`**Published!** ${releaseUrl}`, '');
  return lines.join('\n');
};

export type Comments = {
  findIssue: () => number | undefined;
  create: (issue: number, body: string) => number;
  update: (id: number, body: string) => void;
};

export const issueComments = (version: string): Comments => ({
  findIssue: () => findReleaseIssue(version)?.number,
  create: (issue, body) => ghWrite<{ id: number }>('POST', `repos/${REPO}/issues/${issue}/comments`, { body })!.id,
  update: (id, body) => {
    ghWrite('PATCH', `repos/${REPO}/issues/comments/${id}`, { body });
  },
});

/**
 * Writes progress.md in the release folder, and posts it as a comment on the release issue once there is one. Later
 * calls, from this run or the next, edit that same comment, whose id is kept in the state file. A dry run only writes the file.
 */
export const postProgress = (ctx: { state: State; dir: string }, body: string, comments: Comments): void => {
  writeFileSync(join(ctx.dir, 'progress.md'), body);
  if (isDryRun()) return;
  if (ctx.state.progressComment) {
    comments.update(ctx.state.progressComment, body);
    return;
  }
  if (!ctx.state.done['issue']) return;
  const issue = comments.findIssue();
  if (!issue) return;
  ctx.state.progressComment = comments.create(issue, body);
  saveState(ctx.state);
};
