import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import type { Ctx } from './lib/context.ts';

process.env.JHIPSTER_RELEASE_STATE_DIR = mkdtempSync(join(tmpdir(), 'release-state-'));
process.env.JHIPSTER_RELEASE_DIR = mkdtempSync(join(tmpdir(), 'release-dir-'));

const { compareVersions, distTagFor, isLatest, isPrerelease, nextVersion, parseVersion } = await import('./lib/version.ts');
const { dropUnfilled, fill, linkProblem, placeholdersLeft, sections, splitFiles, xLength, graphemes, composeUrls } = await import('./lib/text.ts');
const { readBomBuild, readDependenciesVersion, setBomBuild, setDependenciesVersion } = await import('./lib/constants.ts');
const { checkCentral, checkGpgOutput, checkNpmAccess, readServer } = await import('./lib/credentials.ts');
const { checkProblems, dispatchedRun, draftFor, findMilestone, searchRange, releaseItems } = await import('./lib/gh.ts');
const { execInteractive, execToLog } = await import('./lib/sh.ts');
const { onlyApps, removeSamples, sampleApps, unsavedSamples, untaggedApps, markSamples } = await import('./lib/samples.ts');
const { postOn, previewResult, waitForPreview } = await import('./lib/site.ts');
const { lockState, statePath, loadState, saveState, recordLinks, postedLinks, stateDir, writeAtomically } = await import('./lib/state.ts');
const { failedArchiveDeploy, probes, verify, verifyLive } = await import('./steps/verify.ts');
const { checkJava, compareJavaVersions, currentJava, findJdk, parseJavaVersion } = await import('./lib/java.ts');
const { readReactJhipster, readRecommendedJava, setReactJhipster } = await import('./lib/constants.ts');
const { nextOnlineVersion, onlineSteps, onlineVersionProblem, readPackageVersion, setBaseImage, setPackageVersion, remoteTagCommit, setPomVersion, skipsOnline, usesImage, waitForImage } = await import('./steps/online.ts');
const { lengthProblems } = await import('./steps/announce.ts');
const { clipboardCommand, detectOs, findOnPath, openCommand, unsupported } = await import('./lib/platform.ts');
const { checkClones, checkExecutable, checkFolder, checkTools, checkUnpushed, checkUpstream, unpushedCommits } = await import('./lib/workspace.ts');
const { milestoneCommand, onCalendar, plist, systemdRunArgs } = await import('./lib/schedule.ts');
const { formatTime, postProgress, progressLinks, progressSections, releaseTimeZone, renderProgress } = await import('./lib/progress.ts');
const { voteSteps } = await import('./steps/vote.ts');
const { milestoneSteps } = await import('./steps/milestone.ts');
const { announceSteps } = await import('./steps/announce.ts');
const { backgroundTasks, checkApproved, checkBom, optionArgs, pushBom, releasePrVersion, releaseSteps } = await import('./steps/release.ts');
const { runSteps } = await import('./lib/context.ts');
const { checkOverwrite, isIn, onTopOf } = await import('./lib/worktree.ts');

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: gitEnv, stdio: 'pipe' });
/** A clone in a temporary folder, with one commit pushed to a bare repository next to it, its upstream remote. */
const gitRepo = (name: string, branch = 'main'): string => {
  const root = mkdtempSync(join(tmpdir(), 'release-git-'));
  const dir = join(root, name);
  git(root, 'init', '--quiet', '--bare', `--initial-branch=${branch}`, 'remote.git');
  git(root, 'clone', '--quiet', '--origin', 'upstream', join(root, 'remote.git'), dir);
  // For the merges the tool makes, since CI has no Git identity.
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'commit', '--quiet', '--allow-empty', '--message', 'Initial commit');
  git(dir, 'push', '--quiet', 'upstream', branch);
  return dir;
};

describe('versions', () => {
  it('parses final and prerelease versions', () => {
    assert.deepEqual(parseVersion('10.0.0-beta.1'), { major: 10, minor: 0, patch: 0, pre: { id: 'beta', num: 1 } });
    assert.equal(isPrerelease('9.5.1'), false);
    assert.throws(() => parseVersion('10.0'), /isn't a version/);
  });
  it('orders prereleases before the final release', () => {
    assert.ok(compareVersions('10.0.0-beta.1', '10.0.0') < 0);
    assert.ok(compareVersions('10.0.0-beta.2', '10.0.0-beta.10') < 0);
    assert.ok(compareVersions('10.0.0-rc.1', '10.0.0-beta.9') > 0);
    assert.ok(compareVersions('9.5.1', '9.5.0') > 0);
  });
  it('never publishes a prerelease or an older version as latest', () => {
    assert.equal(distTagFor('10.0.0-beta.1', '9.5.0'), 'beta');
    assert.equal(distTagFor('10.0.0', '9.5.0'), 'latest');
    assert.equal(distTagFor('9.5.1', '9.5.0'), 'latest');
    assert.equal(distTagFor('9.5.1', '9.5.1'), 'latest');
    assert.equal(distTagFor('9.5.2', '10.0.0'), undefined);
    assert.equal(distTagFor('9.5.2', undefined), undefined, "npm's latest couldn't be read");
  });
  it("doesn't label a beta or an older version Latest", () => {
    assert.equal(isLatest('9.5.1', ['9.5.0', 'untagged-b1ae']), true);
    assert.equal(isLatest('10.0.0-beta.1', ['9.5.0']), false);
    assert.equal(isLatest('9.5.1', ['10.0.0', '9.5.0']), false);
  });
  it('names the next milestone', () => {
    assert.equal(nextVersion('10.0.0-beta.0'), '10.0.0-beta.1');
    assert.equal(nextVersion('9.5.0'), '9.5.1');
  });
});

describe('text', () => {
  it('fills known placeholders and keeps the rest for later', () => {
    const text = fill('{{COUNT}} items on {{DATE}}', { COUNT: '1,556' });
    assert.equal(text, '1,556 items on {{DATE}}');
    assert.deepEqual(placeholdersLeft(text), ['DATE']);
  });
  it("leaves out the link of a network you didn't post to", () => {
    assert.equal(dropUnfilled(fill('- LinkedIn: {{LINKEDIN}}\n- BlueSky: {{BLUESKY}}\nCheers', { LINKEDIN: 'https://lnkd.in/p/1' })), '- LinkedIn: https://lnkd.in/p/1\nCheers');
  });
  it('splits Claude output into files', () => {
    const files = splitFiles('<!-- FILE: a.md -->\n# A\n<!-- FILE: b.mdx -->\nB\n');
    assert.deepEqual(files, { 'a.md': '# A\n', 'b.mdx': 'B\n' });
  });
  it('reads the announcement sections without their Published lines', () => {
    const posts = sections('# T\n\n## LinkedIn\n\nHello\n\nPublished: https://lnkd.in/p/x\n\n## X (@jhipster)\n\nHi\n\n## Bluesky\n\nYo\n');
    assert.deepEqual(posts, { linkedin: 'Hello', x: 'Hi', bluesky: 'Yo' });
  });
  it('counts like X and Bluesky do', () => {
    assert.equal(xLength('see https://www.jhipster.tech/2026/12/04/jhipster-release-10.0.0-beta.0.html'), 4 + 23);
    assert.equal(xLength('🤓'), 2);
    assert.equal(xLength('👩‍💻 5️⃣ — “ok” © é'), 2 + 1 + 2 + 1 + 1 + 1 + 4 + 1 + 1 + 1 + 1);
    assert.equal(xLength('日本'), 4);
    assert.equal(graphemes('🅰️ ok'), 4);
    assert.deepEqual(lengthProblems({ x: 'a'.repeat(281), bluesky: 'b'.repeat(300) }), ['The X post is 281 characters; X allows 280.']);
  });
  it('builds compose links with the post text', () => {
    const urls = composeUrls({ x: 'JHipster 10 & more #java', bluesky: 'a b', linkedin: 'line 1\nline 2' });
    assert.equal(urls.x, 'https://x.com/intent/post?text=JHipster%2010%20%26%20more%20%23java');
    assert.equal(urls.bluesky, 'https://bsky.app/intent/compose?text=a%20b');
    assert.equal(urls.linkedin, 'https://www.linkedin.com/feed/?shareActive=true&text=line%201%0Aline%202');
  });
  it('rejects a link from an earlier release', () => {
    const posted = { 'https://lnkd.in/p/d-ir_D5y': '9.5.0' };
    assert.match(linkProblem('linkedin', 'https://lnkd.in/p/d-ir_D5y', posted) ?? '', /9\.5\.0 post/);
    assert.equal(linkProblem('linkedin', 'https://lnkd.in/p/eAPtvMqu', posted), undefined);
    assert.match(linkProblem('x', 'https://bsky.app/profile/a/post/b', posted) ?? '', /doesn't look like/);
  });
});

describe('bom constants', () => {
  const constants = "export const JHIPSTER_DEPENDENCIES_VERSION = '9.5.1-SNAPSHOT';\n";
  const matrix = "const FORCE_BUILD_JHIPSTER_BOM = true;\nexport const JHIPSTER_BOM_BRANCH = 'main';\n";
  it('sets the bom version for a release', () => {
    assert.equal(readDependenciesVersion(setDependenciesVersion(constants, '9.5.1')), '9.5.1');
  });
  it('points CI at the bom tag for a release and back at main afterwards', () => {
    const release = setBomBuild(matrix, false, '9.5.1');
    assert.deepEqual(readBomBuild(release), { force: false, ref: '9.5.1' });
    assert.deepEqual(readBomBuild(setBomBuild(release, true, 'main')), { force: true, ref: 'main' });
  });
  it('fails clearly when the file changed', () => {
    assert.throws(() => setBomBuild('nothing here', false, '1.0.0'), /Couldn't find FORCE_BUILD_JHIPSTER_BOM/);
  });
});

describe('credentials', () => {
  const settings = '<settings><servers><server><id>other</id><username>u0</username><password>p0</password></server><server><id>central</id><username>token-user</username><password>token-secret</password></server></servers></settings>';
  const file = join(mkdtempSync(join(tmpdir(), 'm2-')), 'jhipster.settings.xml');
  writeFileSync(file, settings);

  it('reads the central server', () => {
    assert.deepEqual(readServer(settings, 'central'), { username: 'token-user', password: 'token-secret' });
  });
  it('reports a rejected token without showing it', async () => {
    let sent = '';
    const check = await checkCentral('9.5.0', file, async (_url, headers) => {
      sent = headers.Authorization;
      return 401;
    });
    assert.equal(check.ok, false);
    assert.match(check.message, /expired or been revoked/);
    assert.equal(sent, `Bearer ${Buffer.from('token-user:token-secret').toString('base64')}`);
    for (const secret of ['token-user', 'token-secret', sent.slice(7)]) assert.ok(!JSON.stringify(check).includes(secret));
  });
  it('accepts a working token', async () => {
    const check = await checkCentral('9.5.0', file, async () => 200);
    assert.equal(check.ok, true);
  });
  it('explains a missing settings file', async () => {
    const check = await checkCentral('9.5.0', join(tmpdir(), 'missing.xml'), async () => 200);
    assert.equal(check.ok, false);
    assert.match(check.message, /doesn't exist/);
  });
  it('checks that your npm user can publish generator-jhipster, not just that you are logged in', () => {
    const collaborators = JSON.stringify({ jdubois: 'read-write', 'release-manager': 'read-write', helper: 'read-only' });
    assert.deepEqual(checkNpmAccess('release-manager', collaborators), { name: 'npm publish access', ok: true, message: 'release-manager can publish generator-jhipster' });
    const readOnly = checkNpmAccess('helper', collaborators);
    assert.equal(readOnly.ok, false);
    assert.match(readOnly.message, /only has read-only access.*403.*npm owner add helper generator-jhipster/);
    assert.match(checkNpmAccess('newcomer', collaborators).message, /isn't a collaborator on generator-jhipster/);
    assert.equal(checkNpmAccess('newcomer', undefined).ok, false);
  });
  it('finds expired and soon-expiring GPG keys', () => {
    const now = Date.parse('2026-12-04');
    const day = 86_400;
    const sec = (validity: string, expires: number | ''): string => `sec:${validity}:4096:1:ABC:1700000000:${expires}:::::scESC:::+:::23::0:`;
    assert.equal(checkGpgOutput('', now).ok, false);
    assert.equal(checkGpgOutput(sec('e', now / 1000 - day), now).ok, false);
    assert.match(checkGpgOutput(sec('u', now / 1000 + 10 * day), now).message, /under 30 days/);
    assert.deepEqual(checkGpgOutput(sec('u', ''), now), { name: 'GPG signing key', ok: true, message: 'found and not expired' });
  });
});

describe('release items', () => {
  const item = (number: number) => ({ number, title: `#${number}`, url: '', author: 'a', isPr: true, closedAt: '', labels: [] });
  it('splits a date range until each search has under 1,000 results', () => {
    const queries: string[] = [];
    const items = searchRange('q {range}', '2026-01-01', '2026-01-04', query => {
      queries.push(query);
      if (query.endsWith('T00:00:00Z..2026-01-04T00:00:00Z')) return { total: 1500, items: [] };
      return { total: 2, items: [item(queries.length)] };
    });
    assert.deepEqual(queries, ['q 2026-01-01T00:00:00Z..2026-01-04T00:00:00Z', 'q 2026-01-01T00:00:00Z..2026-01-02T12:00:00Z', 'q 2026-01-02T12:00:01Z..2026-01-04T00:00:00Z']);
    assert.equal(items.length, 2);
  });
  it('searches in UTC, so what merges on release evening in Denver counts', () => {
    const queries: string[] = [];
    releaseItems('v9.x_maintenance', '2026-12-04T18:00:00-07:00', '2026-12-07T20:00:00-07:00', query => (queries.push(query), { total: 0, items: [] }));
    assert.match(queries[0], /merged:2026-12-05T01:00:00Z\.\.2026-12-08T03:00:00Z$/);
  });
  it('finds a milestone past the first 100', () => {
    const titles = Array.from({ length: 238 }, (_, i) => ({ title: `${i}.0.0` }));
    const get = ((_path: string, { page }: { page: number }) => titles.slice((page - 1) * 100, page * 100)) as unknown as Parameters<typeof findMilestone>[1];
    assert.equal(findMilestone('237.0.0', get)?.title, '237.0.0');
    assert.equal(findMilestone('238.0.0', get), undefined);
  });
  it('reports checks that failed, were cancelled or are still running', () => {
    const run = (name: string, status: string, conclusion: string | null) => ({ name, status, conclusion });
    const runs = [run('a', 'completed', 'success'), run('b', 'completed', 'skipped'), run('c', 'completed', 'failure'), run('d', 'completed', 'cancelled'), run('e', 'queued', null)];
    assert.deepEqual(checkProblems(runs), { failed: ['c', 'd'], unfinished: ['e'] });
  });
  it('counts issues only for main, where they have no branch to filter on', () => {
    const asked: string[] = [];
    const search = (query: string) => {
      asked.push(query);
      return { total: 1, items: [item(query.includes('is:issue') ? 2 : 1)] };
    };
    assert.deepEqual(releaseItems('main', '2026-09-17', '2026-12-04', search).map(i => i.number), [1, 2]);
    assert.deepEqual(releaseItems('v9.x_maintenance', '2026-09-17', '2026-12-04', search).map(i => i.number), [1]);
    assert.ok(asked.some(q => q.includes('base:v9.x_maintenance')));
  });
});

describe('publishing', () => {
  it('watches the publish run just dispatched, not the previous release\'s', () => {
    const dispatched = Date.parse('2026-12-04T15:00:00Z');
    const previous = { databaseId: 1, url: 'https://github.com/jhipster/generator-jhipster/actions/runs/1', createdAt: '2026-11-20T10:00:00Z' };
    const current = { databaseId: 2, url: 'https://github.com/jhipster/generator-jhipster/actions/runs/2', createdAt: '2026-12-04T15:00:03Z' };
    assert.equal(dispatchedRun([previous], dispatched), undefined);
    assert.equal(dispatchedRun([current, previous], dispatched), current);
    assert.equal(dispatchedRun([{ ...current, createdAt: '2026-12-04T14:59:50Z' }], dispatched)?.databaseId, 2, 'allows for clock skew');
    assert.equal(dispatchedRun([{ ...previous, createdAt: '2026-12-04T14:59:50Z' }], dispatched, [1]), undefined, 'one from just before the dispatch');
  });
  it('gives the background processes the same publish mode and dist-tag', () => {
    assert.deepEqual(optionArgs({ publish: 'actions' }), ['--publish', 'actions']);
    assert.deepEqual(optionArgs({ publish: 'local', distTag: 'v9-lts' }), ['--publish', 'local', '--dist-tag', 'v9-lts']);
  });
});

describe('checking that the release is live', () => {
  const ctx = { version: '1.2.3', prerelease: true };
  it('waits until every check passes', async () => {
    let tries = 0;
    let pauses = 0;
    const checks = [
      { name: 'npm', check: () => true },
      { name: 'site', check: () => ++tries >= 3 },
    ];
    const passed: string[] = [];
    await verify(ctx, checks, { minutes: 5, pause: async () => pauses++, passed: probe => passed.push(probe.name) });
    assert.equal(tries, 3);
    assert.equal(pauses, 2);
    assert.deepEqual(passed, ['npm', 'site']);
  });
  it('fails with what is still missing, so the step stays undone and a rerun checks again', async () => {
    const checks = [
      { name: 'npm', check: () => true },
      { name: 'documentation archive', check: () => false },
      { name: 'samples', check: () => { throw new Error('rate limited'); } },
    ];
    let time = 0;
    await assert.rejects(verify(ctx, checks, { minutes: 2, pause: async () => (time += 90_000), now: () => time }), /these still aren't done: documentation archive, samples\. .*run the same command/);
    assert.equal(time, 180_000, 'counts the time the checks take too');
  });
  it("reruns only this release's archive deployment", () => {
    const run = (id: number, message: string, conclusion: string | null, name = 'pages build and deployment') => ({ id, name, status: conclusion ? 'completed' : 'in_progress', conclusion, head_commit: { message } });
    assert.equal(failedArchiveDeploy([run(3, 'Release v1.0.1', 'failure'), run(2, 'Release v1.0.0', 'failure')], 'v1.0.0')?.id, 2);
    assert.equal(failedArchiveDeploy([run(3, 'Release v1.0.0', null), run(2, 'Release v1.0.0', 'failure')], 'v1.0.0'), undefined);
    assert.equal(failedArchiveDeploy([run(3, 'Release v1.0.0', 'failure', 'CI')], 'v1.0.0'), undefined);
  });
});

describe('Java', () => {
  it('reads the version from java --version and compares patch releases', () => {
    assert.equal(parseJavaVersion('openjdk 21.0.13.1 2026-11-17 LTS\nOpenJDK Runtime Environment Temurin-21.0.13.1+2'), '21.0.13.1');
    assert.equal(parseJavaVersion('java 25 2025-09-16 LTS'), '25');
    assert.ok(compareJavaVersions('21.0.13', '21.0.13.1') < 0);
    assert.ok(compareJavaVersions('21.0.13.1', '21.0.9') > 0);
    assert.equal(compareJavaVersions('21.0.13.1', '21.0.13.1'), 0);
    assert.equal(readRecommendedJava("export const RECOMMENDED_JAVA_VERSION = '21';"), '21');
  });
  it('needs the Java version generator-jhipster recommends', () => {
    assert.equal(checkJava('21.0.13.1', '21').ok, true);
    assert.match(checkJava('17.0.17', '21').message, /17\.0\.17 is installed, but the release needs Java 21/);
    assert.match(checkJava(undefined, '21').message, /java doesn't run from your PATH or JAVA_HOME/);
  });
  it("checks JAVA_HOME's too, since mvnw uses it", () => {
    const saved = process.env.JAVA_HOME;
    const read = (java: string): string => (java === 'java' ? '21.0.13' : '17.0.17');
    try {
      process.env.JAVA_HOME = '/jdk-17';
      assert.equal(currentJava('21', read), '17.0.17');
      assert.equal(currentJava('17', read), '21.0.13');
      delete process.env.JAVA_HOME;
      assert.equal(currentJava('21', read), '21.0.13');
    } finally {
      if (saved !== undefined) process.env.JAVA_HOME = saved;
    }
  });
  it('switches to the newest Temurin of that version installed with SDKMAN', () => {
    const sdkman = mkdtempSync(join(tmpdir(), 'sdkman-'));
    for (const name of ['17.0.17-tem', '21.0.2-tem', '21.0.13.1+2-tem', '21.0.14-graalce', '25-tem']) mkdirSync(join(sdkman, name));
    assert.equal(findJdk('21', sdkman), join(sdkman, '21.0.13.1+2-tem'));
    assert.equal(findJdk('25', sdkman), join(sdkman, '25-tem'));
  });
});

describe('react-jhipster', () => {
  it('switches the generator between a GitHub reference and an npm version', () => {
    const pkg = '{\n  "dependencies": {\n    "react": "19.2.0",\n    "react-jhipster": "github:jhipster/react-jhipster#main"\n  }\n}\n';
    assert.equal(readReactJhipster(pkg), 'github:jhipster/react-jhipster#main');
    assert.equal(readReactJhipster(setReactJhipster(pkg, '1.2.0')), '1.2.0');
    assert.equal(setReactJhipster(pkg, '1.2.0').replace('1.2.0', 'github:jhipster/react-jhipster#main'), pkg);
  });
  it('only shows react-jhipster in the comment when this release includes one', () => {
    const sections = progressSections.filter(section => section.title === 'Release day');
    const render = (done: Record<string, string>, active: string[], reactJhipsterVersion?: string): string => {
      const links = progressLinks({ version: '1.2.3', tag: 'v1.2.3', state: { version: '1.2.3', branch: 'main', done: {}, reactJhipsterVersion }, siteUrl: 's' });
      return renderProgress({ version: '1.2.3', sections, links, done, active, now: new Date() });
    };
    assert.doesNotMatch(render({}, []), /react-jhipster/);
    assert.match(render({}, ['react-jhipster']), /\*\*Releasing react-jhipster\.\.\.\*\*/);
    assert.doesNotMatch(render({ 'react-jhipster': 'x' }, []), /react-jhipster/);
    assert.match(render({ 'react-jhipster': 'x' }, [], '1.2.0'), /^- \[x\] react-jhipster released: \[react-jhipster@1\.2\.0\]/m);
  });
});

describe('JHipster Online', () => {
  it('upgrades the Docker image and bumps the version, like the Upgrade to JHipster 9.5.0 commit', () => {
    const dockerfile = 'FROM jhipster/jhipster:v9.4.0\nUSER jhipster\n';
    assert.equal(usesImage(dockerfile, '9.4.0'), true);
    assert.equal(usesImage(dockerfile, '9.4.01'), false);
    assert.equal(setBaseImage(dockerfile, '9.5.0'), 'FROM jhipster/jhipster:v9.5.0\nUSER jhipster\n');
    const pkg = '{\n  "name": "jhonline",\n  "version": "2.44.0",\n  "devDependencies": {\n    "x": {\n      "version": "1.0.0"\n    }\n  }\n}\n';
    assert.equal(nextOnlineVersion(readPackageVersion(pkg)), '2.45.0');
    assert.equal(setPackageVersion(pkg, '2.45.0'), pkg.replace('"2.44.0"', '"2.45.0"'));
    const pom = '<parent>\n  <version>4.0.0</version>\n</parent>\n<artifactId>jhonline</artifactId>\n    <version>2.44.0</version>\n';
    assert.equal(setPomVersion(pom, '2.45.0'), pom.replace('2.44.0', '2.45.0'));
    assert.throws(() => setBaseImage('FROM node:24\n', '9.5.0'), /Couldn't find the FROM jhipster\/jhipster line/);
  });
  it('needs a version higher than the released one, since the release is what deploys', () => {
    assert.equal(onlineVersionProblem('2.45.0', '2.44.0'), undefined);
    assert.match(onlineVersionProblem('2.44.0', '2.44.0')!, /at 2\.44\.0 already/);
    assert.match(onlineVersionProblem('v2.45', '2.44.0')!, /like 2\.46\.0/);
  });
  it('leaves it alone for pre-releases, older major versions and when you skip it', () => {
    const skips = (distTag: string, state = {}, prerelease = false): boolean => skipsOnline({ prerelease, options: {}, state: { done: {}, distTag, ...state } } as unknown as Ctx);
    assert.equal(skips('latest'), false);
    assert.equal(skips('v9-lts'), true);
    assert.equal(skips('beta', {}, true), true);
    assert.equal(skips('latest', { onlineSkipped: true }), true);
    const ctx = { version: '9.5.1', tag: 'v9.5.1', prerelease: false, options: { distTag: 'v9-lts' }, state: { done: {} } } as unknown as Ctx;
    assert.ok(!probes(ctx).some(probe => probe.id === 'online'));
  });
  it('leaves JHipster Online out of the comment when the release does', () => {
    const body = (skipOnline: boolean): string => renderProgress({ version: '1.2.3', sections: progressSections, done: {}, active: [], skipped: skipOnline ? ['online-release'] : [], now: new Date() });
    assert.match(body(false), /JHipster Online released/);
    assert.doesNotMatch(body(true), /JHipster Online/);
  });
});

describe('background tasks', () => {
  it('keep working while the release waits for a command', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'background-'));
    const task = execToLog(process.execPath, ['-e', `process.stdout.write('x'.repeat(400_000)); require('node:fs').writeFileSync(${JSON.stringify(join(dir, 'finished'))}, '')`], join(dir, 'task.log'));
    execInteractive(process.execPath, ['-e', `const { existsSync } = require('node:fs'); const end = Date.now() + 10_000; const wait = () => existsSync(${JSON.stringify(join(dir, 'finished'))}) ? process.exit(0) : Date.now() > end ? process.exit(1) : setTimeout(wait, 50); wait();`]);
    await task;
    assert.equal(readFileSync(join(dir, 'task.log'), 'utf8').length, 400_000);
  });
});

describe('approving the tag', () => {
  it('asks again after a no, although the tag exists', async () => {
    const dir = gitRepo('generator-jhipster');
    git(dir, 'commit', '--quiet', '--allow-empty', '--message', 'Release v1.0.0');
    git(dir, 'tag', '--annotate', 'v1.0.0', '--message', 'v1.0.0');
    const prepare = releaseSteps.find(step => step.id === 'prepare')!;
    const ctx = { tag: 'v1.0.0', generatorDir: dir, state: { done: {} } } as unknown as Ctx;
    assert.equal(await prepare.done!(ctx), false);
    ctx.state.approved = git(dir, 'rev-parse', 'HEAD').toString().trim();
    assert.equal(await prepare.done!(ctx), true);
    git(dir, 'commit', '--quiet', '--allow-empty', '--message', 'another try');
    git(dir, 'tag', '--force', 'v1.0.0');
    assert.equal(await prepare.done!(ctx), false, 'the approval is for one commit');
    ctx.branch = 'main';
    assert.throws(() => checkApproved(ctx), /isn't the commit you approved anymore/);
    ctx.state.approved = git(dir, 'rev-parse', 'HEAD').toString().trim();
    checkApproved(ctx);
    git(dir, 'checkout', '--quiet', '-b', 'something-else', 'HEAD~1');
    assert.throws(() => checkApproved(ctx), /isn't at the release you approved/);
    Object.assign(ctx.state.done, { samples: 'x', publish: 'x', 'push-branch': 'x' });
    checkApproved(ctx);
  });
});

/** A generator-jhipster clone with the files a release changes, and a context for the steps. */
const generator = (bom: string, force: boolean, react?: string) => {
  const dir = gitRepo('generator-jhipster');
  const files = (version: string, build: boolean, dependency?: string): void => {
    for (const folder of ['generators/react/resources', '.blueprint/github-build-matrix/support']) mkdirSync(join(dir, folder), { recursive: true });
    writeFileSync(join(dir, 'generators/generator-constants.ts'), `export const JHIPSTER_DEPENDENCIES_VERSION = '${version}';\n`);
    writeFileSync(join(dir, '.blueprint/github-build-matrix/support/integration-test-constants.ts'), `const FORCE_BUILD_JHIPSTER_BOM = ${build};\nexport const JHIPSTER_BOM_BRANCH = 'main';\n`);
    writeFileSync(join(dir, 'generators/react/resources/package.json'), JSON.stringify({ dependencies: dependency ? { 'react-jhipster': dependency } : {} }, null, 2));
  };
  const commit = (message: string, ...args: Parameters<typeof files>): void => {
    files(...args);
    git(dir, 'add', '.');
    git(dir, 'commit', '--quiet', '--message', message);
  };
  commit('files', bom, force, react);
  git(dir, 'push', '--quiet', 'upstream', 'main');
  const ctx = { version: '2.0.0', tag: 'v2.0.0', branch: 'main', remote: 'upstream', generatorDir: dir, prerelease: false, options: {}, state: { done: {} } } as unknown as Ctx;
  return { dir, ctx, commit };
};
/** Commits something to the bare repository next to a clone, as if someone merged a PR. */
const mergeElsewhere = (dir: string): void => {
  const other = join(dir, '..', 'other');
  git(join(dir, '..'), 'clone', '--quiet', 'remote.git', other);
  writeFileSync(join(other, 'other.txt'), '');
  git(other, 'add', '.');
  git(other, 'commit', '--quiet', '--message', 'someone else');
  git(other, 'push', '--quiet');
};
const step = (id: string) => [...releaseSteps, ...onlineSteps].find(s => s.id === id)!;

describe('release commits', () => {
  it("doesn't take the last release's prepare commit on an old local branch for this one's", async () => {
    const { dir, ctx, commit } = generator('1.0.0', false);
    commit('Prepare for next release', '2.0.0-SNAPSHOT', true);
    git(dir, 'push', '--quiet', 'upstream', 'main');
    git(dir, 'reset', '--quiet', '--hard', 'HEAD~1');
    assert.equal(await step('prepare-commit').done!(ctx), false);
    git(dir, 'merge', '--quiet', 'upstream/main');
    commit('Prepare for 2.0.0 release', '2.0.0', false);
    assert.equal(await step('prepare-commit').done!(ctx), true);
  });
  it('works with and without react-jhipster', async () => {
    assert.equal(readReactJhipster('{ "dependencies": {} }'), undefined);
    assert.equal(await step('prepare-commit').done!(generator('2.0.0', false).ctx), true);
    assert.equal(await step('prepare-commit').done!(generator('2.0.0', false, '1.1.0').ctx), true);
    const pending = generator('2.0.0', false, '1.1.0').ctx;
    pending.state.reactJhipsterVersion = '1.2.0';
    assert.equal(await step('prepare-commit').done!(pending), false);
    assert.equal(releasePrVersion('chore(main): release 1.2.0'), '1.2.0');
  });
  it("refuses a tag whose jhipster-bom isn't on Maven Central", async () => {
    const { dir, ctx, commit } = generator('2.0.0-SNAPSHOT', true);
    git(dir, 'tag', 'v2.0.0');
    await assert.rejects(checkBom(ctx, async () => true), /uses jhipster-bom 2\.0\.0-SNAPSHOT, which isn't on Maven Central/);
    commit('Prepare for 2.0.0 release', '2.0.0', false);
    git(dir, 'tag', '--force', 'v2.0.0');
    await assert.rejects(checkBom(ctx, async () => false), /uses jhipster-bom 2\.0\.0, which/);
    await checkBom(ctx, async () => true);
  });
  it('pushes the release when someone merged to the branch while npm was publishing', async () => {
    const { dir, ctx, commit } = generator('2.0.0-SNAPSHOT', true);
    commit('Release v2.0.0', '2.0.0', false);
    git(dir, 'tag', 'v2.0.0');
    mergeElsewhere(dir);
    // The branch still builds from source, but the release isn't on it yet.
    assert.equal(await step('next-release').done!(ctx), false);
    assert.equal(await step('push-branch').done!(ctx), false);
    git(dir, 'checkout', '--quiet', '-b', 'something-else', 'HEAD~1');
    await step('push-branch').run(ctx);
    assert.equal(ctx.state.releasePr, undefined);
    assert.equal(await step('push-branch').done!(ctx), true);
    assert.ok(isIn(dir, 'v2.0.0', 'upstream/main'));
    assert.match(git(dir, 'show', 'upstream/main:other.txt').toString(), /^$/);
    assert.equal(await step('next-release').done!(ctx), false, 'now it uses the released bom');
    assert.equal(onTopOf(dir, 'upstream/main', 'upstream/main'), git(dir, 'rev-parse', 'upstream/main').toString().trim());
  });
  it("replaces the PR branch of an earlier try, but not someone else's commits", () => {
    const dir = gitRepo('generator-jhipster');
    const push = (): void => {
      checkOverwrite(dir, 'upstream', 'main', 'release-next');
      git(dir, 'push', '--quiet', '--force-with-lease', 'upstream', 'HEAD:refs/heads/release-next');
    };
    const commit = (message: string): void => void git(dir, 'commit', '--quiet', '--allow-empty', '--message', message);
    commit('first try');
    push();
    git(dir, 'reset', '--quiet', '--hard', 'HEAD~1');
    commit('second try');
    push();
    git(dir, 'push', '--quiet', 'upstream', '--delete', 'release-next');
    git(dir, 'update-ref', 'refs/remotes/upstream/release-next', 'HEAD~1');
    push();
    const other = join(dir, '..', 'reviewer');
    git(join(dir, '..'), 'clone', '--quiet', '--branch', 'release-next', 'remote.git', other);
    execFileSync('git', ['commit', '--quiet', '--allow-empty', '--message', 'review fix'], { cwd: other, env: { ...gitEnv, GIT_AUTHOR_EMAIL: 'reviewer@example.com' } });
    git(other, 'push', '--quiet');
    assert.throws(push, /release-next has commits by someone else: \w+ review fix/);
  });
  it('stops waiting for the image when the time is up, even with slow checks', async () => {
    let time = 0;
    let checks = 0;
    const slow = async (): Promise<boolean> => ((time += 30_000), checks++, false);
    const options = { minutes: 90, pause: async (ms: number) => void (time += ms), now: () => time };
    assert.equal(await waitForImage(slow, options), false);
    assert.equal(checks, 61);
    assert.ok(time <= 90 * 60_000 + 30_000, `${time / 60_000} minutes`);
    assert.equal(await waitForImage(async () => true, options), true);
  });
  it('finds the commit of a tag on the remote, annotated or not', () => {
    const dir = gitRepo('generator-jhipster');
    const repo = { dir, remote: 'upstream' };
    const head = git(dir, 'rev-parse', 'HEAD').toString().trim();
    assert.equal(remoteTagCommit(repo, 'v2.46.0'), undefined);
    git(dir, 'tag', 'v2.46.0');
    git(dir, 'tag', '--annotate', '--message', 'x', 'v2.47.0');
    git(dir, 'push', '--quiet', 'upstream', 'v2.46.0', 'v2.47.0');
    git(dir, 'commit', '--quiet', '--allow-empty', '--message', 'later');
    assert.equal(remoteTagCommit(repo, 'v2.46.0'), head);
    assert.equal(remoteTagCommit(repo, 'v2.47.0'), head);
  });
  it('publishes the draft for its tag or from Release Drafter, not another one', () => {
    const release = (tag_name: string, login: string, draft = true) => ({ tag_name, draft, author: { login } });
    const drafter = release('v2.45.3', 'github-actions[bot]');
    assert.equal(draftFor([release('v3.0.0', 'someone'), drafter], 'v2.46.0'), drafter);
    assert.equal(draftFor([drafter, release('v2.46.0', 'someone')], 'v2.46.0')?.author.login, 'someone');
    assert.equal(draftFor([release('v3.0.0', 'someone'), release('v2.45.2', 'github-actions[bot]', false)], 'v2.46.0'), undefined);
  });
  it("doesn't report the next version as prepared when its push failed", async () => {
    const { dir, ctx, commit } = generator('2.0.0-SNAPSHOT', true);
    commit('Release v2.0.0', '2.0.0', false);
    git(dir, 'tag', 'v2.0.0');
    git(dir, 'push', '--quiet', 'upstream', 'main');
    Object.assign(ctx.options, { distTag: 'beta' });
    const probe = probes(ctx).find(p => p.id === 'next-release')!;
    assert.equal(await probe.check(), false);
    commit('Prepare for next release', '2.0.0', true);
    git(dir, 'push', '--quiet', 'upstream', 'main');
    assert.equal(await probe.check(), true);
  });
  it('leaves "Prepare for next release" out of the comment and the final checks when you skip it', () => {
    const body = renderProgress({ version: '1.2.3', sections: progressSections, done: { 'next-release': 'x' }, active: [], skipped: ['next-release'], now: new Date() });
    assert.doesNotMatch(body, /Prepare for next release/);
    const ctx = { version: '1.2.3', tag: 'v1.2.3', branch: 'main', prerelease: true, options: { distTag: 'beta' }, state: { done: {}, nextReleaseSkipped: true } } as unknown as Ctx;
    assert.ok(!probes(ctx).some(probe => probe.id === 'next-release'));
  });
  it('checks off the comment from verify too', async () => {
    const reports: string[] = [];
    const ctx = { version: '1.2.8', state: { version: '1.2.8', branch: 'main', done: {} }, report: () => reports.push(Object.keys(ctx.state.live ?? {}).join()) } as unknown as Ctx;
    await verifyLive(ctx, [{ name: 'npm', id: 'npm', check: () => true }, { name: 'site', id: 'site', check: () => true }], { minutes: 1, pause: async () => undefined });
    assert.deepEqual(reports, ['npm', 'npm,site']);
    assert.ok(loadState('1.2.8', 'main').live?.site);
  });
  it("stops before the next version when the release PR hasn't merged", async () => {
    const { dir, ctx, commit } = generator('2.0.0-SNAPSHOT', true);
    commit('Release v2.0.0', '2.0.0', false);
    git(dir, 'tag', 'v2.0.0');
    ctx.state.releasePr = 7;
    await assert.rejects(async () => step('next-release').run(ctx), /pull\/7 is merged/);
  });
  it("pushes jhipster-bom's tag and main after a deploy whose push failed", () => {
    const dir = gitRepo('jhipster-bom');
    const ctx = { githubFolder: join(dir, '..') } as unknown as Ctx;
    assert.throws(() => pushBom(ctx, '1.0.0'), /doesn't have its tag/);
    git(dir, 'commit', '--quiet', '--allow-empty', '--message', 'Release 1.0.0');
    git(dir, 'tag', '1.0.0');
    git(dir, 'commit', '--quiet', '--allow-empty', '--message', 'Change version for development');
    const released = git(dir, 'rev-parse', 'HEAD').toString().trim();
    git(dir, 'checkout', '--quiet', '1.0.0');
    mergeElsewhere(dir);
    git(dir, 'update-ref', 'refs/heads/main', 'upstream/main');
    assert.throws(() => pushBom(ctx, '1.0.0'), /main doesn't have the commit tagged 1\.0\.0/);
    assert.equal(git(dir, 'ls-remote', '--tags', 'upstream').toString(), '');
    git(dir, 'update-ref', 'refs/heads/main', released);
    pushBom(ctx, '1.0.0');
    git(dir, 'fetch', '--quiet', 'upstream');
    assert.ok(isIn(dir, '1.0.0', 'upstream/main') && isIn(dir, 'main', 'upstream/main'));
    assert.match(git(dir, 'ls-remote', '--tags', 'upstream').toString(), /refs\/tags\/1\.0\.0/);
  });
});

describe('documentation archive', () => {
  it("doesn't take a beta's archive for the final release's", async () => {
    const dir = gitRepo('documentation-archive', 'gh-pages');
    git(dir, 'commit', '--quiet', '--allow-empty', '--message', 'Release v1.0.0-beta.0');
    git(dir, 'push', '--quiet', 'upstream', 'gh-pages');
    git(dir, 'remote', 'set-url', '--push', 'upstream', 'git@github.com:jhipster/documentation-archive.git');
    const done = (tag: string) => backgroundTasks.archive.done!({ tag, githubFolder: join(dir, '..') } as unknown as Ctx);
    assert.equal(await done('v1.0.0'), false);
    assert.equal(await done('v1.0.0-beta.0'), true);
  });
});

describe('sample apps', () => {
  const script = '#!/bin/sh\nfolders=("app" "app-react" "app-vuejs")\nread -p "tag: " TAG\nfor f in "${folders[@]}"; do echo "$f $TAG"; done\n';
  it('regenerates only the apps without the tag, since the script stops at one that has it', () => {
    const folder = mkdtempSync(join(tmpdir(), 'clones-'));
    mkdirSync(join(folder, 'jhipster-automated-samples'));
    writeFileSync(join(folder, 'jhipster-automated-samples', 'generate_projects.sh'), script);
    assert.deepEqual(sampleApps(script), ['app', 'app-react', 'app-vuejs']);
    const rest = untaggedApps(folder, 'v1.0.0', app => app === 'app');
    assert.equal(execFileSync('bash', ['-c', onlyApps(script, rest)], { input: 'v1.0.0\n', encoding: 'utf8' }), 'app-react v1.0.0\napp-vuejs v1.0.0\n');
    assert.throws(() => sampleApps('echo hi'), /Couldn't find the folders list/);
  });
  it("doesn't delete your own projects or unpushed work", () => {
    const app = gitRepo('app');
    const samples = join(app, '..');
    rmSync(join(samples, 'remote.git'), { recursive: true });
    assert.deepEqual(unsavedSamples(samples, ['app'], '1.0.0'), []);
    git(app, 'commit', '--quiet', '--allow-empty', '--message', 'unpushed');
    mkdirSync(join(samples, 'my-project'));
    assert.deepEqual(unsavedSamples(samples, ['app'], '1.0.0').sort(), ['app', 'my-project']);
    assert.throws(() => removeSamples(samples, ['app'], '1.0.0'), /these aren't on GitHub: .*my-project/);
    // The clones of an earlier try of the same release can go.
    markSamples(samples, '1.0.0');
    assert.deepEqual(unsavedSamples(samples, ['app'], '1.0.0'), ['my-project']);
    rmSync(join(samples, 'my-project'), { recursive: true });
    removeSamples(samples, ['app'], '1.0.0');
    assert.equal(existsSync(samples), false);
  });
  it('counts stashes and commits that are on no branch as unsaved', () => {
    const app = gitRepo('app');
    const samples = join(app, '..');
    rmSync(join(samples, 'remote.git'), { recursive: true });
    git(app, 'checkout', '--quiet', '--detach');
    git(app, 'commit', '--quiet', '--allow-empty', '--message', 'on no branch');
    assert.deepEqual(unsavedSamples(samples, ['app'], '1.0.0'), ['app']);
    git(app, 'checkout', '--quiet', 'main');
    assert.deepEqual(unsavedSamples(samples, ['app'], '1.0.0'), []);
    writeFileSync(join(app, 'file'), '');
    git(app, 'stash', '--include-untracked');
    assert.deepEqual(unsavedSamples(samples, ['app'], '1.0.0'), ['app']);
  });
});

describe('site PR', () => {
  const pr = (state?: string, headRefOid = 'abc') => ({ state: 'OPEN', headRefOid, statusCheckRollup: [{ context: 'CodeRabbit', state: 'SUCCESS' }, ...(state ? [{ context: 'netlify/jhipster-site/deploy-preview', state }] : [])] });
  it('waits for the preview of the commit it pushed', async () => {
    assert.equal(previewResult(pr('SUCCESS', 'old'), 'abc'), 'pending');
    const answers = [pr(), pr('PENDING'), pr('SUCCESS')];
    await waitForPreview(1, 'abc', () => answers.shift()!, async () => undefined);
    assert.equal(answers.length, 0);
    assert.equal(await waitForPreview(1, 'abc', () => ({ ...pr('PENDING'), state: 'MERGED' }), async () => undefined), false);
    await assert.rejects(waitForPreview(1, 'abc', () => ({ ...pr('PENDING'), state: 'CLOSED' }), async () => undefined), /was closed without merging/);
    await assert.rejects(waitForPreview(1, 'abc', () => pr('FAILURE'), async () => undefined), /preview of .*pull\/1 failed/);
  });
  it("finds the release's post whatever its date", () => {
    const dir = gitRepo('jhipster.github.io');
    mkdirSync(join(dir, 'docs', 'releases'), { recursive: true });
    writeFileSync(join(dir, 'docs', 'releases', '2026-12-07-jhipster-release-1.0.0.mdx'), 'edited');
    git(dir, 'add', '.');
    git(dir, 'commit', '--quiet', '--message', 'post');
    assert.equal(postOn(dir, 'HEAD', '1.0.0'), 'edited');
    assert.equal(postOn(dir, 'HEAD', '2.0.0'), undefined);
  });
});

describe('state', () => {
  it("waits for another run of the same release, but not for one that's gone", async () => {
    mkdirSync(stateDir(), { recursive: true });
    const lock = `${statePath('1.2.9')}.lock`;
    writeFileSync(lock, String(process.ppid));
    let waited = 0;
    await lockState('1.2.9', async () => (waited++, writeFileSync(lock, '999999999')));
    assert.equal(waited, 1);
    assert.deepEqual(readdirSync(stateDir()).filter(name => name.startsWith('1.2.9') && name !== '1.2.9.json.lock'), [], 'leaves no temporary files');
    assert.equal(readFileSync(lock, 'utf8'), String(process.pid));
  });
  it('resumes and refuses a different branch', () => {
    const state = loadState('1.2.3', 'main');
    state.done.prepare = '2026-12-04T00:00:00Z';
    saveState(state);
    assert.equal(loadState('1.2.3', 'main').done.prepare, '2026-12-04T00:00:00Z');
    assert.throws(() => loadState('1.2.3', 'v1.x'), /was started from main/);
  });
  it('replaces the progress file in one step and leaves no temp file behind', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'atomic-')), 'state.json');
    writeAtomically(file, '{"done":{}}\n');
    writeAtomically(file, '{"done":{"prepare":"2026-12-04T00:00:00Z"}}\n');
    assert.equal(readFileSync(file, 'utf8'), '{"done":{"prepare":"2026-12-04T00:00:00Z"}}\n');
    assert.deepEqual(readdirSync(join(file, '..')), ['state.json']);
    saveState(loadState('1.2.4', 'main'));
    assert.ok(!readdirSync(stateDir()).some(name => name.endsWith('.tmp')));
  });
  it('remembers posted links across releases', () => {
    recordLinks('9.5.0', ['https://lnkd.in/p/d-ir_D5y']);
    assert.equal(postedLinks()['https://lnkd.in/p/d-ir_D5y'], '9.5.0');
  });
});

describe('progress comment', () => {
  const sections = [
    { title: 'Vote', items: [{ title: 'Release issue', steps: ['issue'] }, { title: 'Release notes', doing: 'Drafting the release notes...', steps: ['notes', 'draft-release'] }] },
    { title: 'Release day', items: [{ title: 'Published to v{version}', steps: ['publish', 'push-branch'] }] },
  ];
  it('checks off an item when all its steps are done, and marks it while any of them runs', () => {
    const body = renderProgress({ version: '1.2.3', sections, done: { issue: 'x', notes: 'x', publish: 'x' }, active: ['draft-release'], now: new Date('2026-12-05T21:07:30Z'), timeZone: 'America/Denver' });
    assert.equal(
      body,
      [
        '## JHipster v1.2.3 release progress',
        '',
        '> [!NOTE]',
        '> Last updated 2026-12-05 14:07 MST (21:07 UTC). The release tool edits this comment as each step finishes.',
        '',
        '### Vote',
        '',
        '- [x] Release issue',
        '- [ ] **Drafting the release notes...**',
        '',
        '### Release day',
        '',
        '- [ ] Published to v1.2.3',
        '',
      ].join('\n'),
    );
  });
  it('shows every step exactly once, except Docker cleanup, waiting and the final checks', () => {
    const shown = progressSections.flatMap(section => section.items.flatMap(item => item.steps));
    const all = [...voteSteps, ...milestoneSteps, ...releaseSteps, ...announceSteps, ...Object.values(backgroundTasks)].map(step => step.id).filter(id => !['docker', 'wait-background', 'verify'].includes(id));
    assert.deepEqual([...shown].sort(), [...all].sort());
  });
  it('links to what each step produced once it is done', () => {
    const state = { version: '1.2.3', branch: 'main', done: {}, sitePr: 1201, links: { x: 'https://x.com/jhipster/status/1', bluesky: 'https://bsky.app/profile/jhipster.tech/post/2' } };
    const links = progressLinks({ version: '1.2.3', tag: 'v1.2.3', state, siteUrl: 'https://www.jhipster.tech/2026/12/08/jhipster-release-1.2.3.html' });
    const shown = [
      { title: 'Vote', items: [{ title: 'Release notes', steps: ['notes', 'site-pr'] }] },
      { title: 'Release day', items: [{ title: 'Published to npm', steps: ['publish'] }, { title: 'Announced', steps: ['announce', 'invoice'] }, { title: 'Samples', steps: ['samples'] }] },
    ];
    const body = renderProgress({ version: '1.2.3', sections: shown, links, done: { 'site-pr': 'x', publish: 'x', announce: 'x' }, active: [], now: new Date() });
    assert.match(body, /^- \[ \] Release notes: \[jhipster\.github\.io#1201\]\(https:\/\/github\.com\/jhipster\/jhipster\.github\.io\/pull\/1201\)$/m);
    assert.match(body, /^- \[x\] Published to npm: \[generator-jhipster@1\.2\.3\]\(https:\/\/www\.npmjs\.com\/package\/generator-jhipster\/v\/1\.2\.3\)$/m);
    assert.match(body, /^- \[ \] Announced: \[Twitter\]\(https:\/\/x\.com\/jhipster\/status\/1\), \[Bluesky\]\(https:\/\/bsky\.app\/profile\/jhipster\.tech\/post\/2\)$/m);
    assert.match(body, /^- \[ \] Samples$/m, 'no link before the step is done');
  });
  it('only links steps that are in the comment', () => {
    const shown = new Set(progressSections.flatMap(section => section.items.flatMap(item => item.steps)));
    const state = { version: '1.2.3', branch: 'main', done: {}, vote: { url: 'u', deadline: 'd' }, sitePr: 1, bomVersion: '9.5.0', nextReleaseCommit: 'a2f0fe950aa9', links: { x: 'x' } };
    const ids = Object.keys(progressLinks({ version: '1.2.3', tag: 'v1.2.3', state, siteUrl: 's' }));
    assert.deepEqual(ids.filter(id => !shown.has(id)), []);
    assert.equal(ids.length, 13);
  });
  it('shows the vote as pending until the release manager confirms the release', () => {
    const vote = [{ title: 'Vote', items: [{ title: 'Release vote pending', steps: ['vote-email'], checkedBy: 'summary', doneTitle: 'Release vote passed' }] }];
    const links = { 'vote-email': [{ label: 'VOTE thread', url: 'https://groups.google.com/g/jhipster-dev/c/example' }] };
    const render = (done: Record<string, string>): string => renderProgress({ version: '1.2.3', sections: vote, links, done, active: [], now: new Date() });
    assert.match(render({}), /^- \[ \] Release vote pending$/m);
    assert.match(render({ 'vote-email': 'x' }), /^- \[ \] Release vote pending: \[VOTE thread\]/m);
    assert.match(render({ 'vote-email': 'x', summary: 'x' }), /^- \[x\] Release vote passed: \[VOTE thread\]/m);
  });
  it('says what an item is doing while it runs, without the ellipsis once it has links', () => {
    const tagged = [{ title: 'Release day', items: [{ title: 'Tagged and published to npm', doing: 'Tagging and publishing to npm...', steps: ['push-tag', 'publish'] }] }];
    const links = { 'push-tag': [{ label: 'v1.2.3', url: 'https://github.com/jhipster/generator-jhipster/tree/v1.2.3' }] };
    const render = (done: Record<string, string>): string => renderProgress({ version: '1.2.3', sections: tagged, links, done, active: ['publish'], now: new Date() });
    assert.match(render({}), /^- \[ \] \*\*Tagging and publishing to npm\.\.\.\*\*$/m);
    assert.match(render({ 'push-tag': 'x' }), /^- \[ \] \*\*Tagging and publishing to npm\*\*: \[v1\.2\.3\]/m);
  });
  it('keeps an item pending until the final checks see it live', () => {
    const site = [{ title: 'Release day', items: [{ title: 'Release notes PR merged', steps: ['site'], live: 'site' }] }];
    const links = { site: [{ label: 'jhipster.tech', url: 'https://www.jhipster.tech/' }] };
    const render = (live: Record<string, string>): string => renderProgress({ version: '1.2.3', sections: site, links, done: { site: 'x' }, live, active: [], now: new Date() });
    assert.match(render({}), /^- \[ \] Release notes PR merged \(pending\): \[jhipster\.tech\]/m);
    assert.match(render({}), /Last updated/);
    assert.match(render({ site: 'x' }), /^- \[x\] Release notes PR merged: \[jhipster\.tech\]/m);
    assert.doesNotMatch(render({ site: 'x' }), /Last updated/);
  });
  it('has an item for every final check', () => {
    const ctx = { version: '1.2.3', tag: 'v1.2.3', prerelease: false, options: { publish: 'local', distTag: 'latest' }, state: { done: {} } } as unknown as Parameters<typeof probes>[0];
    const items = new Set(progressSections.flatMap(section => section.items.flatMap(item => (item.live ? [item.live] : []))));
    assert.deepEqual(probes(ctx).map(probe => probe.id).sort(), [...items].sort());
  });
  it('says published at the bottom, and drops the last-updated note once everything is checked', () => {
    const releaseUrl = 'https://github.com/jhipster/generator-jhipster/releases/tag/v1.2.3';
    const partly = renderProgress({ version: '1.2.3', sections, done: { issue: 'x' }, active: [], releaseUrl, now: new Date() });
    assert.match(partly, /> \[!NOTE\]/);
    assert.ok(partly.endsWith(`- [ ] Published to v1.2.3\n\n**Published!** ${releaseUrl}\n`));
    const done = Object.fromEntries(['issue', 'notes', 'draft-release', 'publish', 'push-branch'].map(id => [id, 'x']));
    const finished = renderProgress({ version: '1.2.3', sections, done, active: [], releaseUrl, now: new Date() });
    assert.doesNotMatch(finished, /NOTE|Last updated/);
    assert.ok(finished.startsWith('## JHipster v1.2.3 release progress\n\n### Vote\n'));
  });
  it("shows the time in the release manager's time zone and in UTC", () => {
    assert.equal(formatTime(new Date('2026-07-04T18:30:00Z'), 'America/Denver'), '2026-07-04 12:30 MDT (18:30 UTC)');
    assert.equal(formatTime(new Date('2026-12-06T03:15:00Z'), 'America/Denver'), '2026-12-05 20:15 MST (2026-12-06 03:15 UTC)');
    assert.equal(formatTime(new Date('2026-12-06T03:15:00Z'), 'UTC'), '2026-12-06 03:15 UTC');
  });
  it('uses Mountain time unless JHIPSTER_RELEASE_TIMEZONE says otherwise', () => {
    const saved = process.env.JHIPSTER_RELEASE_TIMEZONE;
    try {
      delete process.env.JHIPSTER_RELEASE_TIMEZONE;
      assert.equal(releaseTimeZone(), 'America/Denver');
      process.env.JHIPSTER_RELEASE_TIMEZONE = 'Europe/Paris';
      assert.equal(releaseTimeZone(), 'Europe/Paris');
      process.env.JHIPSTER_RELEASE_TIMEZONE = 'Mountain';
      assert.throws(() => releaseTimeZone(), /JHIPSTER_RELEASE_TIMEZONE is "Mountain", which isn't a time zone/);
    } finally {
      if (saved === undefined) delete process.env.JHIPSTER_RELEASE_TIMEZONE;
      else process.env.JHIPSTER_RELEASE_TIMEZONE = saved;
    }
  });
  it('posts one comment once the release issue exists, then edits it, even from the next run', () => {
    const calls: string[] = [];
    const found: { issue?: number; comment?: number } = {};
    const text = (body: string): string => body.replace('<!-- jhipster-release-progress -->\n', '');
    const comments = {
      findIssue: () => found.issue,
      find: () => found.comment,
      create: (n: number, body: string) => (calls.push(`create #${n} ${text(body)}`), 4242),
      update: (id: number, body: string) => void calls.push(`update ${id} ${text(body)}`),
    };
    const dir = mkdtempSync(join(tmpdir(), 'progress-'));
    const ctx = { state: loadState('1.2.5', 'main'), dir };
    postProgress(ctx, 'first', comments);
    assert.deepEqual(calls, [], 'nothing to comment on before the issue step');
    ctx.state.done.issue = 'x';
    postProgress(ctx, 'second', comments);
    assert.deepEqual(calls, [], 'no comment while the issue is missing');
    found.issue = 17;
    postProgress(ctx, 'third', comments);
    const next = { state: loadState('1.2.5', 'main'), dir };
    postProgress(next, 'fourth', comments);
    // A run that stopped after posting, but before saving the comment's id.
    found.comment = 77;
    const interrupted = { state: { ...loadState('1.2.5', 'main'), version: '1.2.4', progressComment: undefined }, dir };
    postProgress(interrupted, 'fifth', comments);
    assert.equal(calls.pop(), 'update 77 fifth');
    assert.equal(interrupted.state.progressComment, 77);
    assert.deepEqual(calls, ['create #17 third', 'update 4242 fourth']);
    assert.equal(readFileSync(join(dir, 'progress.md'), 'utf8'), 'fifth');
  });
  it('reports each step as it starts and finishes, and clears a failed one', async () => {
    const seen: string[] = [];
    const ctx = { version: '1.2.6', state: loadState('1.2.6', 'main'), active: new Set<string>() } as unknown as Parameters<typeof runSteps>[0];
    ctx.report = () => void seen.push(`${[...ctx.active].join(',') || '-'} done=${Object.keys(ctx.state.done).join(',') || '-'}`);
    const steps = [
      { id: 'a', title: 'A', run: () => undefined },
      { id: 'b', title: 'B', run: () => { throw new Error('boom'); } },
    ];
    await assert.rejects(runSteps(ctx, steps), /boom/);
    assert.deepEqual(seen, ['a done=-', '- done=a', 'b done=a', '- done=a']);
  });
});

describe('schedule', () => {
  it('runs once at the vote deadline, in local time', () => {
    const xml = plist('tech.jhipster.release-1.2.3', new Date(2026, 11, 7, 20, 5), "echo 'a & b'", '/usr/bin');
    assert.match(xml, /<key>Month<\/key>\s*<integer>12<\/integer>/);
    assert.match(xml, /<key>Hour<\/key>\s*<integer>20<\/integer>/);
    assert.match(xml, /echo 'a &amp; b'/);
  });
  it('schedules a one-time systemd timer in local time', () => {
    const when = new Date(2026, 11, 7, 20, 5);
    assert.equal(onCalendar(when), '2026-12-07 20:05:00');
    const args = systemdRunArgs('10.0.0-beta.1', when, 'node release.ts', '/usr/bin');
    assert.deepEqual(args.slice(0, 3), ['--user', '--unit=jhipster-release-10.0.0-beta.1', '--on-calendar=2026-12-07 20:05:00']);
    assert.deepEqual(args.slice(-3), ['/bin/sh', '-c', 'node release.ts']);
  });
  it('runs the milestone job with the same branch and clone folder', () => {
    // printf stands in for node, so the log shows each argument the job would get.
    const log = join(mkdtempSync(join(tmpdir(), 'milestone-')), "release's log.txt");
    const command = milestoneCommand('printf', '%s\\n', '9.4.1', 'v9.x_maintenance', "/home/me/team's src", log);
    execFileSync('/bin/sh', ['-c', command]);
    assert.deepEqual(readFileSync(log, 'utf8').split('\n').filter(Boolean), ['9.4.1', 'milestone', '--branch', 'v9.x_maintenance', '--github-folder', "/home/me/team's src"]);
  });
});

describe('platforms', () => {
  const none = () => false;
  const only = (...cmds: string[]) => (cmd: string) => cmds.includes(cmd);
  it('tells WSL from Linux', () => {
    assert.equal(detectOs('darwin'), 'mac');
    assert.equal(detectOs('linux', 'Linux version 6.6.87.2-microsoft-standard-WSL2'), 'wsl');
    assert.equal(detectOs('linux', 'Linux version 6.8.0-51-generic (buildd@lcy02-amd64-091)'), 'linux');
    assert.equal(detectOs('win32'), 'windows');
  });
  it('sends Windows users to WSL, since Ansible needs a Unix shell', () => {
    assert.match(unsupported('windows') ?? '', /wsl --install/);
    assert.equal(unsupported('linux'), undefined);
  });
  it('finds commands on PATH without a shell', () => {
    const files = new Set(['/usr/local/bin/gh', 'C:\\tools\\gh.exe']);
    assert.equal(findOnPath('gh', '/usr/bin:/usr/local/bin', f => files.has(f)), '/usr/local/bin/gh');
    assert.equal(findOnPath('xclip', '/usr/bin', f => files.has(f)), undefined);
  });
  it('opens URLs and files on each platform', () => {
    assert.deepEqual(openCommand('mac', 'https://x.com', none), ['open', ['https://x.com']]);
    assert.deepEqual(openCommand('linux', 'https://x.com', only('xdg-open')), ['xdg-open', ['https://x.com']]);
    assert.equal(openCommand('linux', 'https://x.com', none), undefined);
    assert.deepEqual(openCommand('wsl', 'https://x.com', only('wslview')), ['wslview', ['https://x.com']]);
    assert.deepEqual(openCommand('wsl', '/home/me/notes.md', none, () => '\\\\wsl$\\Ubuntu\\home\\me\\notes.md'), ['explorer.exe', ['\\\\wsl$\\Ubuntu\\home\\me\\notes.md']]);
  });
  it('copies with the right tool and keeps emoji on Windows', () => {
    assert.deepEqual(clipboardCommand('mac', 'x', none), ['pbcopy', []]);
    assert.deepEqual(clipboardCommand('linux', 'x', only('wl-copy', 'xclip'), { WAYLAND_DISPLAY: 'wayland-0' }), ['wl-copy', []]);
    assert.deepEqual(clipboardCommand('linux', 'x', only('wl-copy', 'xclip'), {}), ['xclip', ['-selection', 'clipboard']]);
    assert.equal(clipboardCommand('linux', 'x', none, {}), undefined);
    const [cmd, args] = clipboardCommand('wsl', 'JHipster 🤓', none) ?? ['', []];
    assert.equal(cmd, 'powershell.exe');
    const encoded = /FromBase64String\('([^']+)'\)/.exec(args.at(-1) ?? '')?.[1] ?? '';
    assert.equal(Buffer.from(encoded, 'base64').toString('utf8'), 'JHipster 🤓');
  });
});

describe('workspace checks', () => {
  it('says how to get the clones release day needs', () => {
    const dir = gitRepo('jhipster-bom');
    const folder = join(dir, '..');
    git(dir, 'remote', 'set-url', 'upstream', 'git@github.com:jhipster/jhipster-bom.git');
    assert.equal(checkClones(folder, [{ repo: 'jhipster-bom', upstream: true }]).ok, true);
    git(dir, 'remote', 'rename', 'upstream', 'origin');
    assert.equal(checkClones(folder, [{ repo: 'jhipster-bom' }]).ok, true);
    assert.match(checkClones(folder, [{ repo: 'jhipster-bom', upstream: true }]).message, /remote add upstream git@github\.com:jhipster\/jhipster-bom\.git/);
    assert.match(checkClones(folder, [{ repo: 'documentation-archive', upstream: true }]).message, /git clone -o upstream git@github\.com:jhipster\/documentation-archive\.git/);
  });
  it('lists every missing tool with how to install it', () => {
    const check = checkTools('linux', cmd => cmd !== 'ansible-playbook' && cmd !== 'gh');
    assert.equal(check.ok, false);
    assert.match(check.message, /ansible-playbook \(sudo apt-get install -y ansible\)/);
    assert.match(check.message, /gh \(see https:\/\/cli.github.com\)/);
    assert.equal(checkTools('mac', () => true).ok, true);
  });
  it('refuses clones on the Windows drive in WSL, where files lose their executable bit', () => {
    assert.equal(checkFolder('wsl', '/mnt/c/Users/me/dev').ok, false);
    assert.equal(checkFolder('wsl', '/home/me/dev').ok, true);
    assert.equal(checkFolder('linux', '/mnt/c/dev').ok, true);
  });
  it('requires an executable jhipster command', () => {
    assert.equal(checkExecutable('/g', () => 0o100755).ok, true);
    assert.match(checkExecutable('/g', () => 0o100644).message, /isn't executable/);
    assert.match(checkExecutable('/g', () => { throw new Error('ENOENT'); }).message, /doesn't exist/);
  });
  it('stops local commits from being released', () => {
    assert.equal(checkUnpushed('main', 'upstream', []).ok, true);
    const check = checkUnpushed('main', 'upstream', ['cf49603 update clients for consul support']);
    assert.equal(check.ok, false);
    assert.match(check.message, /1 commit that isn't on upstream\/main.*consul/);
  });
  it('lets a rerun through once the release commit is tagged, but not commits made after it', () => {
    const root = mkdtempSync(join(tmpdir(), 'release-git-'));
    const env = { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, stdio: 'pipe' });
    const remote = join(root, 'remote.git');
    const dir = join(root, 'generator-jhipster');
    git(root, 'init', '--quiet', '--bare', '--initial-branch=main', remote);
    git(root, 'clone', '--quiet', '--origin', 'upstream', remote, dir);
    git(dir, 'commit', '--quiet', '--allow-empty', '--message', 'Initial commit');
    git(dir, 'push', '--quiet', 'upstream', 'main');
    assert.deepEqual(unpushedCommits(dir, 'upstream', 'main', 'v1.0.0'), []);

    git(dir, 'commit', '--quiet', '--allow-empty', '--message', 'Release v1.0.0');
    assert.match(unpushedCommits(dir, 'upstream', 'main', 'v1.0.0').join('\n'), /Release v1\.0\.0/);
    git(dir, 'tag', 'v1.0.0');
    assert.deepEqual(unpushedCommits(dir, 'upstream', 'main', 'v1.0.0'), []);

    git(dir, 'commit', '--quiet', '--allow-empty', '--message', 'local change');
    const after = unpushedCommits(dir, 'upstream', 'main', 'v1.0.0');
    assert.equal(after.length, 1);
    assert.match(after[0], /local change/);
    assert.deepEqual(unpushedCommits(dir, 'upstream', 'no-such-branch', 'v1.0.0'), []);
  });
  it("lets the tool's own Prepare for release commit through, but not another commit with its name", () => {
    const root = mkdtempSync(join(tmpdir(), 'release-git-'));
    const env = { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, stdio: 'pipe' });
    const remote = join(root, 'remote.git');
    const dir = join(root, 'generator-jhipster');
    git(root, 'init', '--quiet', '--bare', '--initial-branch=main', remote);
    git(root, 'clone', '--quiet', '--origin', 'upstream', remote, dir);
    mkdirSync(join(dir, 'generators'));
    writeFileSync(join(dir, 'generators', 'generator-constants.ts'), "export const JHIPSTER_DEPENDENCIES_VERSION = '1.0.0-SNAPSHOT';\n");
    git(dir, 'add', '.');
    git(dir, 'commit', '--quiet', '--message', 'Initial commit');
    git(dir, 'push', '--quiet', 'upstream', 'main');

    writeFileSync(join(dir, 'generators', 'generator-constants.ts'), "export const JHIPSTER_DEPENDENCIES_VERSION = '1.0.0';\n");
    git(dir, 'commit', '--quiet', '--all', '--message', 'Prepare for 1.0.0 release');
    assert.deepEqual(unpushedCommits(dir, 'upstream', 'main', 'v1.0.0'), []);

    writeFileSync(join(dir, 'generators', 'generator-constants.ts'), "export const JHIPSTER_DEPENDENCIES_VERSION = '1.0.0';\nexport const OTHER = true;\n");
    git(dir, 'commit', '--quiet', '--all', '--amend', '--no-edit');
    assert.equal(unpushedCommits(dir, 'upstream', 'main', 'v1.0.0').length, 1, 'amended with something else');
    git(dir, 'reset', '--quiet', '--hard', 'HEAD~1');
    writeFileSync(join(dir, 'generators', 'generator-constants.ts'), "export const JHIPSTER_DEPENDENCIES_VERSION = '1.0.0';\n");
    git(dir, 'commit', '--quiet', '--all', '--message', 'Prepare for 1.0.0 release');

    writeFileSync(join(dir, 'README.md'), 'changed\n');
    git(dir, 'add', 'README.md');
    git(dir, 'commit', '--quiet', '--message', 'Prepare for 1.0.0 release');
    const after = unpushedCommits(dir, 'upstream', 'main', 'v1.0.0');
    assert.equal(after.length, 1);
    assert.match(after[0], /Prepare for 1\.0\.0 release/);
  });
  it('needs the upstream remote the playbooks push to', () => {
    assert.equal(checkUpstream('upstream\tgit@github.com:jhipster/generator-jhipster.git (push)\n').ok, true);
    assert.equal(checkUpstream('origin\tgit@github.com:jhipster/generator-jhipster.git (push)\n').ok, false);
  });
});
