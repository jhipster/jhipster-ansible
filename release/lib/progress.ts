import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { REPO, findReleaseIssue, ghGetAll, ghWrite } from './gh.ts';
import { isDryRun } from './sh.ts';
import { type State, saveState } from './state.ts';

/**
 * A line of the comment, checked when all its steps are done. {version} in the title becomes the version. An item can
 * also wait for a step shown elsewhere, checkedBy, and then read doneTitle. An item with live stays pending after its
 * steps until the final check with that id sees it live. doing is what it says while one of its steps runs. An
 * optional item is only shown while it runs or once it has links.
 */
export type Item = { title: string; steps: string[]; checkedBy?: string; doneTitle?: string; live?: string; doing?: string; optional?: boolean };

export type Section = { title: string; items: Item[] };

/**
 * What the comment shows: the outcomes people following the release care about, each made of one or more of the
 * tool's steps. `pnpm release <version> status` lists every step. Removing Docker images is left out, since it's
 * housekeeping on the release manager's machine, and so are waiting and the final checks, which check off the items
 * they confirm are live.
 */
export const progressSections: Section[] = [
  {
    title: 'Vote',
    items: [
      // The tool doesn't count votes: the vote has passed when the release manager confirms the release on release day.
      { title: 'Release vote pending', doing: 'Starting the release vote...', steps: ['issue', 'vote-email', 'schedule-milestone'], checkedBy: 'summary', doneTitle: 'Release vote passed' },
      { title: 'Release notes PR', doing: 'Drafting the release notes...', steps: ['notes', 'draft-release', 'site-pr'] },
      { title: 'Release items added to milestone', doing: 'Adding release items to milestone...', steps: ['milestone'] },
    ],
  },
  {
    title: 'Release day',
    items: [
      { title: 'jhipster-bom released', doing: 'Releasing jhipster-bom...', steps: ['bom', 'bom-central', 'bom-github-release'] },
      // Usually released on its own, so only shown when this release includes one.
      { title: 'react-jhipster released', doing: 'Releasing react-jhipster...', steps: ['react-jhipster'], optional: true },
      // The prepare and release playbooks, which are one step to the release manager.
      { title: 'Tagged and published to npm', doing: 'Tagging and publishing to npm...', steps: ['summary', 'milestone-update', 'prepare-commit', 'prepare', 'push-tag', 'start-background', 'publish', 'push-branch'], live: 'npm' },
      { title: 'GitHub release published and milestone closed', doing: 'Publishing the GitHub release and closing the milestone...', steps: ['github-release', 'close-issue', 'milestones'], live: 'github-release' },
      // Pushed right after the release, so contributions can start again as soon as possible.
      { title: 'Prepare for next release', doing: 'Preparing for next release...', steps: ['next-release'], live: 'next-release' },
      // These three run in parallel in the background, from when the tag is pushed.
      { title: 'Release notes PR merged', doing: 'Merging the release notes PR...', steps: ['site'], live: 'site' },
      { title: 'Documentation Archive updated', doing: 'Updating Documentation Archive...', steps: ['archive'], live: 'archive' },
      { title: 'Sample apps updated', doing: 'Updating sample apps...', steps: ['samples'], live: 'samples' },
      { title: 'Announced', doing: 'Announcing...', steps: ['announce', 'followup-email', 'invoice'] },
      // Left out when the release leaves JHipster Online alone, like a pre-release.
      { title: 'JHipster Online released', doing: 'Releasing JHipster Online...', steps: ['online-image', 'online-upgrade', 'online-release'], live: 'online' },
    ],
  },
];

export type Link = { label: string; url: string };

/** Where to see what each step produced, so anyone can check it. A step's links show once it's done. */
export const progressLinks = ({ version, tag, state, siteUrl }: { version: string; tag: string; state: State; siteUrl: string }): Record<string, Link[]> => {
  const repo = `https://github.com/${REPO}`;
  const links: Record<string, Link[]> = {
    milestone: [{ label: version, url: `${repo}/issues?q=milestone:${version}` }],
    'push-tag': [{ label: tag, url: `${repo}/tree/${tag}` }],
    publish: [{ label: `generator-jhipster@${version}`, url: `https://www.npmjs.com/package/generator-jhipster/v/${version}` }],
    'github-release': [{ label: tag, url: `${repo}/releases/tag/${tag}` }],
    site: [{ label: 'jhipster.tech', url: siteUrl }],
    archive: [{ label: `jhipster.tech/documentation-archive/${tag}`, url: `https://www.jhipster.tech/documentation-archive/${tag}/` }],
    samples: [{ label: 'jhipster-sample-app', url: `https://github.com/jhipster/jhipster-sample-app/tree/${tag}` }],
  };
  if (state.vote) links['vote-email'] = [{ label: 'VOTE thread', url: state.vote.url }];
  if (state.sitePr) links['site-pr'] = [{ label: `jhipster.github.io#${state.sitePr}`, url: `https://github.com/jhipster/jhipster.github.io/pull/${state.sitePr}` }];
  if (state.bomVersion) {
    links.bom = [{ label: state.bomVersion, url: `https://central.sonatype.com/artifact/tech.jhipster/jhipster-framework/${state.bomVersion}` }];
    links['bom-github-release'] = [{ label: 'release notes', url: `https://github.com/jhipster/jhipster-bom/releases/tag/${state.bomVersion}` }];
  }
  if (state.reactJhipsterVersion) {
    links['react-jhipster'] = [{ label: `react-jhipster@${state.reactJhipsterVersion}`, url: `https://www.npmjs.com/package/react-jhipster/v/${state.reactJhipsterVersion}` }];
  }
  if (state.nextReleaseCommit) links['next-release'] = [{ label: `generator-jhipster@${state.nextReleaseCommit.slice(0, 7)}`, url: `${repo}/commit/${state.nextReleaseCommit}` }];
  if (state.nextReleasePr) links['next-release'] = [{ label: `generator-jhipster#${state.nextReleasePr}`, url: `${repo}/pull/${state.nextReleasePr}` }];
  if (state.releasePr) links['push-branch'] = [{ label: `generator-jhipster#${state.releasePr}`, url: `${repo}/pull/${state.releasePr}` }];
  if (state.onlinePr) links['online-upgrade'] = [{ label: `jhipster-online#${state.onlinePr}`, url: `https://github.com/jhipster/jhipster-online/pull/${state.onlinePr}` }];
  if (state.onlineVersion) {
    links['online-release'] = [
      { label: `v${state.onlineVersion}`, url: `https://github.com/jhipster/jhipster-online/releases/tag/v${state.onlineVersion}` },
      { label: 'start.jhipster.tech', url: 'https://start.jhipster.tech' },
    ];
  }
  if (state.links) {
    const posts: [string, string | undefined][] = [['LinkedIn', state.links.linkedin], ['Twitter', state.links.x], ['Bluesky', state.links.bluesky]];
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
  /** Final checks that passed, by id. */
  live?: Record<string, string>;
  /** Step ids running now. */
  active: Iterable<string>;
  /** Step ids this release leaves out, whose items aren't shown. */
  skipped?: string[];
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
export const renderProgress = ({ version, sections: all, links = {}, done, live = {}, active, skipped = [], releaseUrl, now, timeZone = 'UTC' }: Progress): string => {
  const sections = all.map(section => ({ ...section, items: section.items.filter(item => !item.steps.some(id => skipped.includes(id))) }));
  const running = new Set(active);
  const stepsDone = (item: Item): boolean => item.steps.every(id => done[id]) && (!item.checkedBy || done[item.checkedBy] !== undefined);
  const isChecked = (item: Item): boolean => stepsDone(item) && (!item.live || live[item.live] !== undefined);
  const finished = sections.every(section => section.items.every(isChecked));
  const lines = [`## JHipster v${version} release progress`, ''];
  if (!finished) lines.push('> [!NOTE]', `> Last updated ${formatTime(now, timeZone)}. The release tool edits this comment as each step finishes.`, '');
  for (const section of sections) {
    lines.push(`### ${section.title}`, '');
    for (const item of section.items) {
      const checked = isChecked(item);
      const title = ((checked && item.doneTitle) || item.title).replaceAll('{version}', version);
      const shown = item.steps.filter(id => done[id]).flatMap(id => links[id] ?? []);
      if (item.optional && shown.length === 0 && !item.steps.some(id => running.has(id))) continue;
      const suffix = shown.length > 0 ? `: ${shown.map(link => `[${link.label}](${link.url})`).join(', ')}` : '';
      if (checked) lines.push(`- [x] ${title}${suffix}`);
      else if (item.steps.some(id => running.has(id))) {
        // "Updating website...", or "Tagging and publishing to npm: v1.2.3" once there are links.
        const doing = item.doing && (suffix ? item.doing.replace(/\.\.\.$/, '') : item.doing);
        lines.push(`- [ ] ${doing ? `**${doing}**` : `**${title}** (in progress)`}${suffix}`);
      }
      else if (stepsDone(item)) lines.push(`- [ ] ${title} (pending)${suffix}`);
      else lines.push(`- [ ] ${title}${suffix}`);
    }
    lines.push('');
  }
  if (releaseUrl) lines.push(`**Published!** ${releaseUrl}`, '');
  return lines.join('\n');
};

/** Marks the comment, so a run that stopped before saving its id finds it instead of posting another. */
const marker = '<!-- jhipster-release-progress -->';

export type Comments = {
  findIssue: () => number | undefined;
  /** The tool's comment on the issue, if there is one. */
  find: (issue: number) => number | undefined;
  create: (issue: number, body: string) => number;
  update: (id: number, body: string) => void;
};

export const issueComments = (ctx: { version: string; state: State }): Comments => ({
  findIssue: () => findReleaseIssue(ctx.version, ctx.state.issue)?.number,
  find: issue => ghGetAll<{ id: number; body: string }>(`repos/${REPO}/issues/${issue}/comments`).find(comment => comment.body.includes(marker))?.id,
  create: (issue, body) => ghWrite<{ id: number }>('POST', `repos/${REPO}/issues/${issue}/comments`, { body })!.id,
  update: (id, body) => {
    ghWrite('PATCH', `repos/${REPO}/issues/comments/${id}`, { body });
  },
});

/**
 * Writes progress.md in the release folder, and posts it as a comment on the release issue once there is one. Later
 * calls, from this run or the next, edit that same comment, whose id is kept in the state file. A dry run only writes the file.
 */
export const postProgress = (ctx: { state: State; dir: string }, text: string, comments: Comments): void => {
  const body = `${marker}\n${text}`;
  writeFileSync(join(ctx.dir, 'progress.md'), text);
  if (isDryRun()) return;
  if (ctx.state.progressComment) {
    comments.update(ctx.state.progressComment, body);
    return;
  }
  if (!ctx.state.done['issue']) return;
  const issue = comments.findIssue();
  if (!issue) return;
  const existing = comments.find(issue);
  if (existing) comments.update(existing, body);
  ctx.state.progressComment = existing ?? comments.create(issue, body);
  saveState(ctx.state);
};
