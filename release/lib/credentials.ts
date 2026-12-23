import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { REPO, ghTryGet } from './gh.ts';
import { tryRead } from './sh.ts';

export type Check = { name: string; ok: boolean; message: string };

/**
 * Reads one <server> from a Maven settings file. The values stay in memory: no message built from
 * this ever contains them.
 */
export const readServer = (settingsXml: string, id: string): { username: string; password: string } | undefined => {
  for (const server of settingsXml.match(/<server>[\s\S]*?<\/server>/g) ?? []) {
    const field = (name: string): string | undefined => new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`).exec(server)?.[1];
    if (field('id') === id) {
      const username = field('username');
      const password = field('password');
      return username && password ? { username, password } : undefined;
    }
  }
  return undefined;
};

export type HttpGet = (url: string, headers: Record<string, string>) => Promise<number>;

const httpStatus: HttpGet = async (url, headers) => (await fetch(url, { headers })).status;

/**
 * Checks the Sonatype Central Portal token with a read-only call. A 401 or 403 means the token
 * expired or was revoked; jhipster-bom-release.yml would fail at "Deploy to Maven Central".
 */
export const checkCentral = async (
  previousBom: string,
  settingsPath = join(homedir(), '.m2', 'jhipster.settings.xml'),
  get: HttpGet = httpStatus,
): Promise<Check> => {
  const name = 'Sonatype Central token';
  const renew = 'Generate a new one at https://central.sonatype.com/usertoken and put it in the "central" server of ~/.m2/jhipster.settings.xml.';
  if (!existsSync(settingsPath)) return { name, ok: false, message: `${settingsPath} doesn't exist. ${renew}` };
  const server = readServer(readFileSync(settingsPath, 'utf8'), 'central');
  if (!server) return { name, ok: false, message: `${settingsPath} has no "central" server with a username and password. ${renew}` };
  const bearer = Buffer.from(`${server.username}:${server.password}`).toString('base64');
  const url = `https://central.sonatype.com/api/v1/publisher/published?namespace=tech.jhipster&name=jhipster-framework&version=${previousBom}`;
  let status: number;
  try {
    status = await get(url, { Authorization: `Bearer ${bearer}` });
  } catch (error) {
    return { name, ok: false, message: `couldn't reach central.sonatype.com (${(error as Error).message}). Check your network and rerun.` };
  }
  if (status === 401 || status === 403) return { name, ok: false, message: `rejected by Central (HTTP ${status}), so it has expired or been revoked. ${renew}` };
  if (status >= 200 && status < 300) return { name, ok: true, message: 'accepted by Central' };
  return { name, ok: false, message: `Central answered HTTP ${status}, so the token couldn't be checked. Try again later.` };
};

/** Parses `gpg --list-secret-keys --with-colons`: the first usable secret key and when it expires. */
export const checkGpgOutput = (colons: string, now = Date.now()): Check => {
  const name = 'GPG signing key';
  const keys = colons
    .split('\n')
    .filter(line => line.startsWith('sec:'))
    .map(line => line.split(':'))
    .map(fields => ({ validity: fields[1], expires: fields[6] ? Number(fields[6]) * 1000 : undefined }));
  const usable = keys.filter(k => k.validity !== 'e' && k.validity !== 'r' && (k.expires === undefined || k.expires > now));
  if (keys.length === 0) return { name, ok: false, message: 'no secret key found, so the jhipster-bom build can\'t sign its artifacts. Import the release key with gpg --import.' };
  if (usable.length === 0) return { name, ok: false, message: 'every secret key has expired or been revoked. Extend it with gpg --quick-set-expire, then upload the public key again.' };
  const latest = Math.max(...usable.map(k => k.expires ?? Number.POSITIVE_INFINITY));
  if (latest !== Number.POSITIVE_INFINITY && latest - now < 30 * 24 * 60 * 60 * 1000) {
    return { name, ok: true, message: `expires on ${new Date(latest).toISOString().slice(0, 10)}, in under 30 days. Extend it soon with gpg --quick-set-expire.` };
  }
  return { name, ok: true, message: 'found and not expired' };
};

export const checkGpg = (): Check =>
  checkGpgOutput(tryRead('gpg', ['--list-secret-keys', '--with-colons']) ?? '');

/**
 * Being logged in isn't enough to publish: 9.1.0 failed at npm publish with a 403 because the release manager's npm user
 * had no write access to generator-jhipster. Collaborators are listed as { user: 'read-write' | 'read-only' }.
 */
export const checkNpmAccess = (user: string, collaborators: string | undefined): Check => {
  const name = 'npm publish access';
  const fix = `Ask someone listed by npm owner ls generator-jhipster to run: npm owner add ${user} generator-jhipster`;
  if (collaborators === undefined) return { name, ok: false, message: `couldn't list who can publish generator-jhipster, so it's unknown whether ${user} can. ${fix}` };
  const access = (JSON.parse(collaborators) as Record<string, string>)[user];
  return access === 'read-write'
    ? { name, ok: true, message: `${user} can publish generator-jhipster` }
    : { name, ok: false, message: `${user} ${access ? `only has ${access} access to` : "isn't a collaborator on"} generator-jhipster, so npm publish would fail with a 403. ${fix}` };
};

/** With trusted publishing there's no npm token: check the workflow and its environment exist instead. */
export const checkNpm = (mode: 'actions' | 'local', branch: string): Check => {
  if (mode === 'local') {
    const user = tryRead('npm', ['whoami']);
    if (!user) return { name: 'npm login', ok: false, message: 'npm whoami failed, so your token has expired. Run npm login, then rerun.' };
    return checkNpmAccess(user, tryRead('npm', ['access', 'list', 'collaborators', 'generator-jhipster', '--json']));
  }
  const name = 'npm trusted publishing';
  if (!ghTryGet(`repos/${REPO}/contents/.github/workflows/publish.yml?ref=${branch}`)) {
    return { name, ok: false, message: `.github/workflows/publish.yml isn't on ${branch} yet. Merge it, or run with --publish=local.` };
  }
  if (!ghTryGet(`repos/${REPO}/environments/npm`)) {
    return { name, ok: false, message: 'the "npm" environment doesn\'t exist. Create it in the repository settings with you as a required reviewer.' };
  }
  return { name, ok: true, message: 'publish.yml and the npm environment are set up' };
};

export const checkGitHub = (): Check[] => {
  const gh = tryRead('gh', ['auth', 'status']) !== undefined;
  // ssh -T exits 1 even on success and answers on stderr, so look at what it says.
  const result = spawnSync('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', 'git@github.com'], { encoding: 'utf8' });
  const ssh = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  return [
    { name: 'GitHub CLI', ok: gh, message: gh ? 'logged in' : 'not logged in. Run gh auth login.' },
    {
      name: 'GitHub SSH',
      ok: ssh.includes('successfully authenticated'),
      message: ssh.includes('successfully authenticated') ? 'can push over SSH' : 'SSH to github.com failed, so pushes to the sample repos will too. Check ssh-add -l.',
    },
  ];
};

export const formatChecks = (checks: Check[]): string => checks.map(c => `  ${c.ok ? '✔' : '✘'} ${c.name}: ${c.message}`).join('\n');
