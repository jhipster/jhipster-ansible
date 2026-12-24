import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import type { Ctx, Step } from '../lib/context.ts';
import { Stopped, ask, gate } from '../lib/gate.ts';
import { draftFor, ghGet, ghWrite, jhipsterRemote } from '../lib/gh.ts';
import { exec, isDryRun, read } from '../lib/sh.ts';
import { saveState } from '../lib/state.ts';
import { compareVersions } from '../lib/version.ts';
import { type Repo, editFile, pushCommit } from '../lib/worktree.ts';
import { releaseUrl } from './release.ts';

/** JHipster Online (start.jhipster.tech) generates apps from the jhipster/jhipster Docker image of a release. */
export const ONLINE = 'jhipster/jhipster-online';
export const ONLINE_URL = 'https://start.jhipster.tech';

const replaceOnce = (text: string, pattern: RegExp, replacement: string, what: string): string => {
  if (!pattern.test(text)) throw new Error(`Couldn't find ${what} in jhipster-online. Has the file changed?`);
  return text.replace(pattern, replacement);
};

export const setBaseImage = (dockerfile: string, version: string): string =>
  replaceOnce(dockerfile, /^FROM jhipster\/jhipster:\S+$/m, `FROM jhipster/jhipster:v${version}`, 'the FROM jhipster/jhipster line in Dockerfile');

export const usesImage = (dockerfile: string, version: string): boolean => new RegExp(`^FROM jhipster/jhipster:v${version.replaceAll('.', '\\.')}$`, 'm').test(dockerfile);

export const readPackageVersion = (packageJson: string): string => (JSON.parse(packageJson) as { version: string }).version;

export const setPackageVersion = (packageJson: string, version: string): string =>
  replaceOnce(packageJson, /^ {2}"version": "[^"]+"/m, `  "version": "${version}"`, 'the version in package.json');

export const setPomVersion = (pom: string, version: string): string =>
  replaceOnce(pom, /(<artifactId>jhonline<\/artifactId>\s*<version>)[^<]+(<\/version>)/, `$1${version}$2`, 'the jhonline version in pom.xml');

/** JHipster Online's next version: a minor bump, like 2.44.0 to 2.45.0 for JHipster 9.5.0. */
export const nextOnlineVersion = (current: string): string => {
  const [major, minor] = current.split('.').map(Number);
  return `${major}.${minor + 1}.0`;
};

/** Whether this release leaves JHipster Online alone: it generates apps with the latest final release, unless you skipped it. */
export const skipsOnline = (ctx: Pick<Ctx, 'prerelease' | 'options' | 'state'>): boolean =>
  ctx.prerelease || ctx.state.onlineSkipped === true || (ctx.options.distTag ?? ctx.state.distTag ?? 'latest') !== 'latest';

const skipOnline = (ctx: Ctx): void => {
  ctx.state.onlineSkipped = true;
  saveState(ctx.state);
};

const onlineRepo = (ctx: Ctx): Repo => {
  const dir = join(ctx.githubFolder, 'jhipster-online');
  if (!existsSync(dir)) throw new Error(`JHipster Online isn't cloned in ${dir}. Clone it with: git clone git@github.com:${ONLINE}.git ${dir}`);
  return { dir, remote: jhipsterRemote(dir, 'jhipster-online'), slug: ONLINE };
};

/** The commit jhipster-online's main is at on GitHub. Reading and tagging that one commit stays right when main moves meanwhile. */
const fetchMain = (repo: Repo): string => {
  read('git', ['fetch', '--quiet', repo.remote, 'main'], { cwd: repo.dir });
  return read('git', ['rev-parse', `${repo.remote}/main`], { cwd: repo.dir });
};

const fileAt = (repo: Repo, commit: string, path: string): string => read('git', ['show', `${commit}:${path}`], { cwd: repo.dir });

/** Reads a file from jhipster-online's main on GitHub, after fetching it. */
const mainFile = (repo: Repo, path: string): string => fileAt(repo, fetchMain(repo), path);

export const imageOnDockerHub = async (version: string): Promise<boolean> => {
  try {
    return (await fetch(`https://hub.docker.com/v2/repositories/jhipster/jhipster/tags/v${version}`)).ok;
  } catch {
    return false;
  }
};

/** JHipster Online's version for this release: the one it published, or main's if that generates apps with this version. */
export const onlineVersionOf = (ctx: Ctx): string | undefined => {
  if (ctx.state.onlineVersion) return ctx.state.onlineVersion;
  const repo = onlineRepo(ctx);
  const main = fetchMain(repo);
  return usesImage(fileAt(repo, main, 'Dockerfile'), ctx.version) ? readPackageVersion(fileAt(repo, main, 'package.json')) : undefined;
};

/** The version start.jhipster.tech is running. */
export const liveOnlineVersion = async (): Promise<string | undefined> => {
  try {
    const response = await fetch(`${ONLINE_URL}/management/info`);
    return response.ok ? ((await response.json()) as { build?: { version?: string } }).build?.version : undefined;
  } catch {
    return undefined;
  }
};

/** Checks every minute until the image is there. False once the time is up, however long each check took. */
export const waitForImage = async (published: () => Promise<boolean>, { minutes = 90, pause = sleep, now = Date.now }: { minutes?: number; pause?: (ms: number) => Promise<unknown>; now?: () => number } = {}): Promise<boolean> => {
  const deadline = now() + minutes * 60_000;
  for (;;) {
    if (await published()) return true;
    const left = deadline - now();
    if (left <= 0) return false;
    await pause(Math.min(60_000, left));
  }
};

/** The commit a tag is on in the remote, which for an annotated tag is on its ^{} line. */
export const remoteTagCommit = (repo: Pick<Repo, 'dir' | 'remote'>, tag: string): string | undefined => {
  const lines = read('git', ['ls-remote', '--tags', repo.remote, `refs/tags/${tag}`, `refs/tags/${tag}^{}`], { cwd: repo.dir }).split('\n').filter(Boolean);
  return (lines.find(line => line.endsWith('^{}')) ?? lines[0])?.split('\t')[0];
};

/** The version has to go up: main's was released already, and its release is what deploys. */
export const onlineVersionProblem = (answer: string, current: string): string | undefined => {
  if (!/^\d+\.\d+\.\d+$/.test(answer)) return 'Enter a version like 2.46.0.';
  return compareVersions(answer, current) > 0 ? undefined : `JHipster Online is at ${current} already. Enter a higher version.`;
};

type Release = { id: number; tag_name: string; draft: boolean; body: string | null; html_url: string; author: { login: string } };

/**
 * After the announcements, since generator-jhipster's CI takes about half an hour to publish the jhipster/jhipster
 * image. Pre-releases and releases of an older major version leave JHipster Online alone.
 */
export const onlineSteps: Step[] = [
  {
    id: 'online-image',
    title: 'Wait for the jhipster/jhipster Docker image',
    done: async ctx => skipsOnline(ctx) || (await imageOnDockerHub(ctx.version)),
    run: async ctx => {
      if (!(await gate(`Once the jhipster/jhipster:v${ctx.version} image is on Docker Hub, which takes about half an hour, release JHipster Online with it? Skip to leave JHipster Online as it is.`, [], { skip: true }))) return skipOnline(ctx);
      if (isDryRun()) {
        console.log(`  [dry-run] would wait for jhipster/jhipster:v${ctx.version} on Docker Hub`);
        return;
      }
      console.log(`  Checking Docker Hub every minute for jhipster/jhipster:v${ctx.version}, for up to 90 minutes.`);
      if (await waitForImage(() => imageOnDockerHub(ctx.version))) return;
      throw new Error(`jhipster/jhipster:v${ctx.version} isn't on Docker Hub after 90 minutes. Check generator-jhipster's Docker workflow for ${ctx.tag}, then run the same command to check again.`);
    },
  },
  {
    id: 'online-upgrade',
    title: 'Upgrade JHipster Online',
    // From main, not the state file, so a rerun after the push doesn't bump the version again.
    done: ctx => skipsOnline(ctx) || usesImage(mainFile(onlineRepo(ctx), 'Dockerfile'), ctx.version),
    run: async ctx => {
      const repo = onlineRepo(ctx);
      const current = readPackageVersion(mainFile(repo, 'package.json'));
      const suggested = nextOnlineVersion(current);
      const next =
        (await ask(`JHipster Online's version for JHipster ${ctx.version}? (Enter for ${suggested})`, suggested, answer =>
          answer === '' ? undefined : onlineVersionProblem(answer, current),
        )) || suggested;
      if (!(await gate(`Push "Upgrade to JHipster ${ctx.version}" to jhipster-online's main: the jhipster/jhipster:v${ctx.version} image, and version ${next} in package.json and pom.xml.`, [], { skip: true }))) return skipOnline(ctx);
      const { pr } = pushCommit(
        ctx,
        {
          name: 'online',
          base: 'main',
          title: `Upgrade to JHipster ${ctx.version}`,
          body: `Bumps the base Docker image to jhipster/jhipster:v${ctx.version} and the project version to ${next} in package.json and pom.xml.`,
          commitMessage: `Upgrade to JHipster ${ctx.version}`,
          merge: 'merge',
          edit: dir => [
            editFile(dir, 'Dockerfile', text => setBaseImage(text, ctx.version)),
            editFile(dir, 'package.json', text => {
              // main can have moved since you chose the version.
              const problem = onlineVersionProblem(next, readPackageVersion(text));
              if (problem) throw new Error(`${problem} Run the same command again to choose one.`);
              return setPackageVersion(text, next);
            }),
            editFile(dir, 'pom.xml', text => setPomVersion(text, next)),
          ],
        },
        repo,
      );
      ctx.state.onlinePr = pr;
      saveState(ctx.state);
    },
  },
  {
    id: 'online-release',
    title: 'Tag JHipster Online and publish its release, which deploys start.jhipster.tech',
    // From GitHub, so a rerun after publishing doesn't try to publish again.
    done: ctx => {
      if (skipsOnline(ctx)) return true;
      const repo = onlineRepo(ctx);
      const main = fetchMain(repo);
      if (!usesImage(fileAt(repo, main, 'Dockerfile'), ctx.version)) return false;
      const version = readPackageVersion(fileAt(repo, main, 'package.json'));
      const published = ghGet<Release[]>(`repos/${ONLINE}/releases`, { per_page: 10 }).some(r => r.tag_name === `v${version}` && !r.draft);
      if (published) ctx.state.onlineVersion = version;
      return published;
    },
    run: async ctx => {
      const repo = onlineRepo(ctx);
      const main = fetchMain(repo);
      if (!isDryRun() && !usesImage(fileAt(repo, main, 'Dockerfile'), ctx.version)) {
        const pr = ctx.state.onlinePr ? ` (https://github.com/${ONLINE}/pull/${ctx.state.onlinePr})` : '';
        throw new Stopped(`jhipster-online's main doesn't use jhipster/jhipster:v${ctx.version} yet. Merge the upgrade${pr}, then run the same command.`);
      }
      const version = isDryRun() ? 'x.y.z' : readPackageVersion(fileAt(repo, main, 'package.json'));
      const tag = `v${version}`;
      const tagged = remoteTagCommit(repo, tag);
      if (tagged && tagged !== main) {
        throw new Stopped(`${tag} is already on jhipster-online at ${tagged.slice(0, 7)}, but main is at ${main.slice(0, 7)}. Publish ${tag}'s release on GitHub yourself, or delete the tag to release main, then run the same command.`);
      }
      const draft = isDryRun() ? undefined : draftFor(ghGet<Release[]>(`repos/${ONLINE}/releases`, { per_page: 10 }), tag);
      const body = [
        `### JHipster ${ctx.version}`,
        '',
        `JHipster Online now generates applications with JHipster ${ctx.version}. See the [JHipster ${ctx.version} release notes](${releaseUrl(ctx)}) for what's new in the generator.`,
        ...(draft?.body ? ['', draft.body] : []),
      ].join('\n');
      if (!(await gate(`Tag ${tag} on jhipster-online's main and publish its GitHub release, which deploys ${ONLINE_URL}:\n\n${body}`, [], { skip: true }))) return skipOnline(ctx);
      if (!tagged) {
        // --force replaces a tag whose push failed.
        exec('git', ['tag', '--force', tag, main], { cwd: repo.dir });
        exec('git', ['push', '--quiet', repo.remote, tag], { cwd: repo.dir });
      }
      const fields = { tag_name: tag, name: tag, body, draft: false, make_latest: 'true' };
      // Release Drafter keeps a draft of the merged PRs; publish that one rather than leave it behind.
      if (draft) ghWrite('PATCH', `repos/${ONLINE}/releases/${draft.id}`, fields);
      else ghWrite('POST', `repos/${ONLINE}/releases`, fields);
      ctx.state.onlineVersion = version;
      saveState(ctx.state);
    },
  },
];
