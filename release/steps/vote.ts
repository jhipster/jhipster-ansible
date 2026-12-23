import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { BUILD_MATRIX_CONSTANTS, GENERATOR_CONSTANTS, readBomBuild, readDependenciesVersion, setBomBuild, setDependenciesVersion } from '../lib/constants.ts';
import type { Ctx, Step } from '../lib/context.ts';
import { checkCentral, checkGitHub, checkGpg, checkNpm, formatChecks, type Check } from '../lib/credentials.ts';
import { ask, gate, openForReview } from '../lib/gate.ts';
import { REPO, type Item, findRelease, findReleaseIssue, ghGet, ghWrite, jhipsterRemote, releaseItems } from '../lib/gh.ts';
import { localDate, log } from '../lib/log.ts';
import { detectOs } from '../lib/platform.ts';
import { scheduleMilestone } from '../lib/schedule.ts';
import { type Clone, checkClones, checkExecutable, checkFolder, checkTools, checkUnpushed, checkUpstream, unpushedCommits } from '../lib/workspace.ts';
import { copyToClipboard, exec, execInteractive, has, isDryRun, open, read, tryRead } from '../lib/sh.ts';
import { saveState } from '../lib/state.ts';
import { fill, splitFiles, template } from '../lib/text.ts';
import { editFile, openPr, remoteFile, updateBuildMatrixSnapshot } from '../lib/worktree.ts';

export const NOTES_FILES = ['github-release.md', 'site-release.mdx', 'announcements.md'];

const today = (): string => localDate();
const hash = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex');
/** Identifies a draft release's body. GitHub can change its line endings and trailing whitespace. */
export const notesHash = (body: string | null | undefined): string => createHash('sha256').update((body ?? '').replaceAll('\r\n', '\n').trim()).digest('hex');
const firstName = (): string => (tryRead('git', ['config', 'user.name']) ?? '').split(' ')[0] || 'Thanks';

/** The bom this release uses: the generator's constant, without -SNAPSHOT. jhipster-bom publishes jhipster-parent and jhipster-framework. */
export const bomVersion = (ctx: Ctx): { version: string; needsRelease: boolean } => {
  const current = readDependenciesVersion(remoteFile(ctx, GENERATOR_CONSTANTS));
  return current.endsWith('-SNAPSHOT') ? { version: current.replace('-SNAPSHOT', ''), needsRelease: true } : { version: current, needsRelease: false };
};

export const bomOnCentral = async (version: string): Promise<boolean> =>
  (await fetch(`https://repo1.maven.org/maven2/tech/jhipster/jhipster-framework/${version}/jhipster-framework-${version}.pom`, { method: 'HEAD' })).ok;

const clones = (needsBom: boolean): Clone[] => [
  { repo: 'jhipster.github.io' },
  { repo: 'documentation-archive', upstream: true },
  { repo: 'jhipster-automated-samples' },
  ...(needsBom ? [{ repo: 'jhipster-bom', upstream: true }] : []),
];

/** Checks everything that's failed a release before: tokens, keys, logins and a clean checkout. */
export const preflight = async (ctx: Ctx, opts: { central: boolean }): Promise<void> => {
  const os = detectOs();
  const checks: Check[] = [
    checkTools(os, has),
    checkFolder(os, ctx.githubFolder),
    checkUpstream(read('git', ['remote', '-v'], { cwd: ctx.generatorDir })),
    checkUnpushed(ctx.branch, ctx.remote, unpushedCommits(ctx.generatorDir, ctx.remote, ctx.branch, ctx.tag)),
    checkExecutable(ctx.generatorDir),
    checkClones(ctx.githubFolder, clones(opts.central)),
    ...checkGitHub(),
    checkNpm(ctx.options.publish, ctx.branch),
  ];
  if (opts.central) {
    const latestBom = (await (await fetch('https://repo1.maven.org/maven2/tech/jhipster/jhipster-framework/maven-metadata.xml')).text()).match(/<release>([^<]+)<\/release>/)?.[1];
    checks.push(await checkCentral(latestBom ?? '9.5.0'), checkGpg());
  }
  const dirty = tryRead('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: ctx.generatorDir });
  checks.push({ name: 'generator-jhipster checkout', ok: !dirty, message: dirty ? `${ctx.generatorDir} has uncommitted changes. Commit or stash them.` : 'clean' });
  console.log(`\nPreflight for ${ctx.version} from ${ctx.branch} (previous release from ${ctx.branch}: ${ctx.previousTag}):\n${formatChecks(checks)}`);
  const failed = checks.filter(c => !c.ok);
  if (failed.length > 0) {
    log(ctx.version, 'blocker', `Preflight failed: ${failed.map(c => `${c.name}: ${c.message}`).join(' ')}`);
    throw new Error('Fix the checks marked ✘, then run the same command again.');
  }
};

const itemsFile = (ctx: Ctx): string => join(ctx.dir, 'items.json');

export const collectItems = (ctx: Ctx): Item[] => {
  const items = releaseItems(ctx.branch, ctx.previousTime, new Date().toISOString());
  writeFileSync(itemsFile(ctx), `${JSON.stringify(items, null, 2)}\n`);
  return items;
};

const isBot = (login: string): boolean => login.endsWith('[bot]') || ['dependabot', 'renovate'].includes(login);

/** Values for the notes placeholders. The count includes the release issue, like the milestone does. */
export const notesValues = (ctx: Ctx, items: Item[], date: string): Record<string, string> => ({
  VERSION: ctx.version,
  BRANCH: ctx.branch,
  PREVIOUS: ctx.previousTag.slice(1),
  COUNT: (items.length + 1).toLocaleString('en-US'),
  CONTRIBUTORS: String(new Set(items.filter(i => i.isPr && !isBot(i.author)).map(i => i.author)).size),
  DATE: date,
  DATE_PATH: date.replaceAll('-', '/'),
});

export const plannedDate = (ctx: Ctx): string => (ctx.state.vote ? localDate(new Date(ctx.state.vote.deadline)) : today());

const draftNotes = (ctx: Ctx, items: Item[]): void => {
  const previousNotes = join(ctx.dir, 'previous-release.md');
  writeFileSync(previousNotes, ghGet<{ body: string }>(`repos/${REPO}/releases/tags/${ctx.previousTag}`).body);
  if (has('claude') && !isDryRun()) {
    console.log('  Drafting the notes with Claude. This takes a few minutes.');
    const prompt = fill(template('notes-prompt.md'), {
      VERSION: ctx.version,
      BRANCH: ctx.branch,
      PREVIOUS: ctx.previousTag.slice(1),
      ITEMS_FILE: 'the ITEMS section at the end',
      PREVIOUS_NOTES_FILE: 'the PREVIOUS NOTES section at the end',
      SAME_DAY_NOTE: ctx.prerelease
        ? 'If a maintenance release ships the same day, its highlights are already announced: say "also in X.Y.Z" instead of presenting them as new.'
        : 'This is a final release.',
    });
    const input = `${prompt}\n\n## ITEMS\n\n${JSON.stringify(items)}\n\n## PREVIOUS NOTES\n\n${readFileSync(previousNotes, 'utf8')}\n`;
    const files = splitFiles(read('claude', ['-p', '--output-format', 'text'], { input }));
    for (const name of NOTES_FILES) {
      if (!files[name]) throw new Error(`Claude's draft has no ${name}. Rerun to try again.`);
      writeFileSync(join(ctx.dir, name), files[name]);
    }
    return;
  }
  // Without Claude: GitHub's generated list, and short site and social drafts to edit.
  const generated = read('gh', ['api', '-X', 'POST', `repos/${REPO}/releases/generate-notes`, '-f', `tag_name=${ctx.tag}`, '-f', `target_commitish=${ctx.branch}`, '-f', `previous_tag_name=${ctx.previousTag}`, '--jq', '.body']);
  writeFileSync(join(ctx.dir, 'github-release.md'), `${generated}\n`);
  writeFileSync(
    join(ctx.dir, 'site-release.mdx'),
    `---\ntitle: Release {{VERSION}}\nslug: /{{DATE_PATH}}/jhipster-release-{{VERSION}}.html\ndisplayed_sidebar: docsSidebar\nsidebar_class_name: hidden\n---\n\n# JHipster release v{{VERSION}}\n\nIt includes [{{COUNT}} closed issues and pull requests](https://github.com/jhipster/generator-jhipster/issues?q=is:closed+milestone:{{VERSION}}) since {{PREVIOUS}}.\n\n## What's new?\n\n- \n`,
  );
  writeFileSync(
    join(ctx.dir, 'announcements.md'),
    `# JHipster {{VERSION}} announcements\n\n## LinkedIn\n\n\n## X\n\n\nhttps://www.jhipster.tech/{{DATE_PATH}}/jhipster-release-{{VERSION}}.html\n\n#jhipster #java #springboot\n\n## Bluesky\n\n\nhttps://www.jhipster.tech/{{DATE_PATH}}/jhipster-release-{{VERSION}}.html\n\n#jhipster #java #springboot\n`,
  );
};

const siteDir = (ctx: Ctx): string => join(ctx.githubFolder, `jhgio-${ctx.version}`);
export const siteFile = (ctx: Ctx, date: string): string => `docs/releases/${date}-jhipster-release-${ctx.version}.mdx`;

export const voteSteps: Step[] = [
  {
    id: 'issue',
    title: 'Find the release issue',
    run: async ctx => {
      ctx.state.issue ??= findReleaseIssue(ctx.version)?.number;
      if (ctx.state.issue) return saveState(ctx.state);
      const title = `Release JHipster v${ctx.version} based on the current ${ctx.branch} branch`;
      if (!(await gate(`There's no open issue titled "Release JHipster v${ctx.version}". Create "${title}"?`))) return;
      const url = exec('gh', ['issue', 'create', '--repo', REPO, '--title', title, '--body', `Release JHipster v${ctx.version} from the current \`${ctx.branch}\` branch.`]);
      if (isDryRun()) return;
      ctx.state.issue = Number(url.split('/').pop());
      saveState(ctx.state);
    },
  },
  {
    id: 'vote-email',
    title: 'Draft the VOTE email for you to send',
    done: ctx => ctx.state.vote !== undefined,
    run: async ctx => {
      const issue = findReleaseIssue(ctx.version, ctx.state.issue);
      if (!issue && !isDryRun()) throw new Error(`There's no issue titled "Release JHipster v${ctx.version}" for the VOTE email to link to. Create it, then run the same command again.`);
      const in72Hours = (): Date => new Date(Date.now() + 72 * 60 * 60 * 1000);
      const file = join(ctx.dir, 'vote-email.md');
      writeFileSync(
        file,
        fill(template('vote-email.md'), {
          VERSION: ctx.version,
          BRANCH: ctx.branch,
          RELEASE_DAY: `${in72Hours().toLocaleDateString('en-US', { weekday: 'long' })} evening`,
          ISSUE_URL: issue ? `https://github.com/${REPO}/issues/${issue.number}` : '',
          NAME: firstName(),
        }),
      );
      await gate(`The VOTE email is in ${file}. Next, it's copied to your clipboard and the jhipster-dev group opens.`, [file]);
      const [subject, , ...body] = readFileSync(file, 'utf8').split('\n');
      copyToClipboard(body.join('\n'));
      open('https://groups.google.com/g/jhipster-dev');
      console.log(`  Start a conversation with the subject "${subject.replace('Subject: ', '')}" and paste the body.`);
      const url = await ask('Paste the link to the VOTE thread:', 'https://groups.google.com/g/jhipster-dev/c/example', answer =>
        answer.startsWith('https://groups.google.com/') ? undefined : 'That should be a groups.google.com link.',
      );
      // From now, since you've just sent it.
      const deadline = in72Hours();
      ctx.state.vote = { url, deadline: deadline.toISOString() };
      saveState(ctx.state);
      log(ctx.version, 'manual', `VOTE email sent, ${url}. The vote ends ${deadline.toLocaleString()}.`);
    },
  },
  {
    id: 'schedule-milestone',
    title: 'Schedule the milestone for when the vote ends',
    run: async ctx => {
      if (!ctx.state.vote) return;
      const when = new Date(ctx.state.vote.deadline);
      const ok = await gate(
        `At ${when.toLocaleString()}, a background job creates the ${ctx.version} milestone and assigns everything closed on ${ctx.branch} since ${ctx.previousTag}. If your computer is asleep then, it runs when it wakes.`,
        [],
        { skip: true },
      );
      if (!ok) return;
      const how = scheduleMilestone(ctx.version, ctx.branch, ctx.githubFolder, when, join(ctx.dir, 'milestone.log'));
      if (how) console.log(`  Scheduled with the ${how}.`);
      else {
        console.log(`  This machine has no launchd or systemd user session, so it can't be scheduled. After the vote ends, run: npm run release -- ${ctx.version} milestone. If you don't, the release run assigns it, which can take 20 minutes for a large release.`);
        log(ctx.version, 'manual', `Run npm run release -- ${ctx.version} milestone after the vote ends at ${when.toLocaleString()}.`);
      }
    },
  },
  {
    id: 'notes',
    title: 'Draft and review the release notes',
    run: async ctx => {
      const items = collectItems(ctx);
      console.log(`  ${items.length} issues and pull requests since ${ctx.previousTag}.`);
      if (!NOTES_FILES.every(name => existsSync(join(ctx.dir, name)))) draftNotes(ctx, items);
      const files = NOTES_FILES.map(name => join(ctx.dir, name));
      openForReview(files);
      await gate(
        `Review the drafts in ${ctx.dir}. Keep the {{COUNT}}, {{CONTRIBUTORS}}, {{DATE}} and {{DATE_PATH}} placeholders: they're filled in on release day.`,
        files,
      );
      ctx.state.notesApproved = Object.fromEntries(files.map(file => [file, hash(file)]));
      saveState(ctx.state);
    },
  },
  {
    id: 'draft-release',
    title: 'Put the notes in the GitHub draft release',
    run: ctx => {
      const items = JSON.parse(readFileSync(itemsFile(ctx), 'utf8')) as Item[];
      const body = fill(readFileSync(join(ctx.dir, 'github-release.md'), 'utf8'), notesValues(ctx, items, plannedDate(ctx)));
      const existing = findRelease(ctx.tag);
      // PATCH keeps the draft's URL; `gh release edit` changed it and broke links to it.
      if (existing) ghWrite('PATCH', `repos/${REPO}/releases/${existing.id}`, { body });
      else ghWrite('POST', `repos/${REPO}/releases`, { tag_name: ctx.tag, target_commitish: ctx.branch, name: ctx.tag, body, draft: true, prerelease: ctx.prerelease });
      ctx.state.draftNotes = notesHash(body);
      saveState(ctx.state);
    },
  },
  {
    id: 'site-pr',
    title: 'Open the jhipster.github.io release notes PR',
    done: ctx => ctx.state.sitePr !== undefined,
    run: ctx => {
      const items = JSON.parse(readFileSync(itemsFile(ctx), 'utf8')) as Item[];
      const date = plannedDate(ctx);
      const main = join(ctx.githubFolder, 'jhipster.github.io');
      const remote = jhipsterRemote(main, 'jhipster.github.io');
      const dir = siteDir(ctx);
      const branch = `release-${ctx.version}`;
      if (isDryRun()) {
        console.log(`  [dry-run] would write ${siteFile(ctx, date)} in ${dir}, push ${branch} and open a draft PR`);
        return;
      }
      read('git', ['fetch', '--quiet', remote, 'main'], { cwd: main });
      if (!existsSync(dir)) read('git', ['worktree', 'add', '--quiet', '-B', branch, dir, `${remote}/main`], { cwd: main });
      const file = siteFile(ctx, date);
      const text = fill(readFileSync(join(ctx.dir, 'site-release.mdx'), 'utf8'), notesValues(ctx, items, date));
      writeFileSync(join(dir, file), text);
      exec('npx', ['--yes', 'prettier@3.6.2', '--write', file], { cwd: dir });
      exec('git', ['add', file], { cwd: dir });
      // A rerun after a failed push or PR finds the commit already made.
      if (tryRead('git', ['diff', '--cached', '--quiet'], { cwd: dir }) === undefined) {
        exec('git', ['commit', '--quiet', '--message', `Add release notes for v${ctx.version}`], { cwd: dir });
      }
      exec('git', ['push', '--quiet', '--force-with-lease', remote, `HEAD:refs/heads/${branch}`], { cwd: dir });
      // A rerun after a failure finds the PR from the last try, and `gh pr create` refuses to open a second one.
      const existing = read('gh', ['pr', 'list', '--repo', 'jhipster/jhipster.github.io', '--head', branch, '--state', 'open', '--json', 'url', '--jq', '.[0].url']);
      const url = existing || exec('gh', ['pr', 'create', '--repo', 'jhipster/jhipster.github.io', '--base', 'main', '--head', branch, '--draft', '--title', `Release notes for JHipster ${ctx.version}`, '--body', '']);
      ctx.state.sitePr = Number(url.split('/').pop());
      ctx.state.siteHead = read('git', ['rev-parse', 'HEAD'], { cwd: dir });
      saveState(ctx.state);
      const issue = findReleaseIssue(ctx.version, ctx.state.issue);
      if (issue) {
        const preview = `https://deploy-preview-${ctx.state.sitePr}--jhipster-site.netlify.app/${date.replaceAll('-', '/')}/jhipster-release-${ctx.version}.html`;
        exec('gh', ['issue', 'comment', String(issue.number), '--repo', REPO, '--body', `The release notes are ready for review:\n\n- GitHub: https://github.com/${REPO}/releases (draft)\n- jhipster.tech: ${url} (preview: ${preview})`]);
      }
    },
  },
  {
    id: 'bom',
    title: 'Release jhipster-bom',
    done: async ctx => !bomVersion(ctx).needsRelease || (await bomOnCentral(bomVersion(ctx).version)),
    run: async ctx => {
      const { version } = bomVersion(ctx);
      const vars = `github_folder=${ctx.githubFolder} release_version=${version}`;
      // After a failed deploy, the release commit and tag already exist, and preparing again stops with "already tagged".
      const prepared = tryRead('git', ['rev-parse', '-q', '--verify', `refs/tags/${version}`], { cwd: join(ctx.githubFolder, 'jhipster-bom') }) !== undefined;
      if (prepared) {
        if (!(await gate(`jhipster-bom ${version} is already tagged, so only the deploy runs again. Deploy it to Maven Central with your Central token and GPG key.`))) return;
      } else {
        const next = await ask(`jhipster-bom's next development version after ${version}?`, `${version.replace(/\d+$/, n => String(+n + 1))}-SNAPSHOT`);
        if (!(await gate(`Prepare and deploy jhipster-bom ${version} to Maven Central with your Central token and GPG key.`))) return;
        execInteractive('ansible-playbook', ['-v', 'playbooks/jhipster-bom-prepare.yml', '-e', `${vars} next_version=${next}`], { cwd: ctx.ansibleDir });
      }
      execInteractive('ansible-playbook', ['-v', 'playbooks/jhipster-bom-release.yml', '-e', vars], { cwd: ctx.ansibleDir });
      ctx.state.bomVersion = version;
      saveState(ctx.state);
    },
  },
  {
    id: 'prepare-release-pr',
    title: 'Open the "Prepare for release" PR',
    done: ctx => !bomVersion(ctx).needsRelease && !readBomBuild(remoteFile(ctx, BUILD_MATRIX_CONSTANTS)).force,
    run: async ctx => {
      const { version } = bomVersion(ctx);
      if (!(await gate(`Open a PR on ${ctx.branch} that uses jhipster-bom ${version} (no source build, bom ref ${version}), with auto-merge.`, [], { skip: true }))) return;
      ctx.state.prepareReleasePr = openPr(ctx, {
        name: 'prepare',
        base: ctx.branch,
        title: `Prepare for ${ctx.version} release`,
        body: `Uses jhipster-bom ${version} from Maven Central for the ${ctx.version} release.`,
        commitMessage: `prepare for ${ctx.version} release`,
        edit: dir => [
          editFile(dir, GENERATOR_CONSTANTS, text => setDependenciesVersion(text, version)),
          editFile(dir, BUILD_MATRIX_CONSTANTS, text => setBomBuild(text, false, version)),
        ],
        after: updateBuildMatrixSnapshot,
      });
      saveState(ctx.state);
    },
  },
];

export const voteOver = (ctx: Ctx): boolean => ctx.state.vote !== undefined && Date.now() >= Date.parse(ctx.state.vote.deadline);
