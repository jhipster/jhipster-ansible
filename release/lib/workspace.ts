import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { BUILD_MATRIX_CONSTANTS, GENERATOR_CONSTANTS, REACT_PACKAGE } from './constants.ts';
import type { Check } from './credentials.ts';
import type { Os } from './platform.ts';
import { read, tryRead } from './sh.ts';

const installHints: Record<string, Partial<Record<Os, string>> & { all?: string }> = {
  'ansible-playbook': { mac: 'brew install ansible', linux: 'sudo apt-get install -y ansible', wsl: 'sudo apt-get install -y ansible' },
  gh: { all: 'see https://cli.github.com' },
  git: { mac: 'xcode-select --install', linux: 'sudo apt-get install -y git', wsl: 'sudo apt-get install -y git' },
  npm: { all: 'install Node.js LTS with nvm: https://github.com/nvm-sh/nvm' },
  bash: { mac: 'it ships with macOS', linux: 'sudo apt-get install -y bash', wsl: 'sudo apt-get install -y bash' },
};

/** The commands the release runs. Missing ones are reported together, with how to install each. */
export const checkTools = (os: Os, has: (cmd: string) => boolean): Check => {
  const missing = Object.keys(installHints).filter(cmd => !has(cmd));
  return missing.length === 0
    ? { name: 'Tools', ok: true, message: Object.keys(installHints).join(', ') }
    : { name: 'Tools', ok: false, message: `missing ${missing.map(cmd => `${cmd} (${installHints[cmd][os] ?? installHints[cmd].all})`).join(', ')}` };
};

/**
 * In WSL, files on the Windows drive (/mnt/c) lose their Unix permissions, so a release published from there has
 * a bin/jhipster.cjs that isn't executable. That's what kept releases from being done on Windows.
 */
export const checkFolder = (os: Os, githubFolder: string): Check =>
  os === 'wsl' && /^\/mnt\/[a-z]\//i.test(`${githubFolder}/`)
    ? {
        name: 'Clone folder',
        ok: false,
        message: `${githubFolder} is on the Windows drive, where files lose their executable bit, so the published jhipster command wouldn't run. Clone the repositories inside WSL, like ~/dev, and use --github-folder.`,
      }
    : { name: 'Clone folder', ok: true, message: githubFolder };

/** The jhipster command must be executable in the checkout, or npm publishes it that way. */
export const checkExecutable = (generatorDir: string, mode = (file: string): number => statSync(file).mode): Check => {
  const file = join(generatorDir, 'bin', 'jhipster.cjs');
  let executable: boolean;
  try {
    executable = (mode(file) & 0o111) !== 0;
  } catch {
    return { name: 'jhipster command', ok: false, message: `${file} doesn't exist. Is ${generatorDir} a generator-jhipster clone?` };
  }
  return executable
    ? { name: 'jhipster command', ok: true, message: 'bin/jhipster.cjs is executable' }
    : { name: 'jhipster command', ok: false, message: `${file} isn't executable, so the published package would be broken. Run: git -C ${generatorDir} checkout -- bin/jhipster.cjs, and check that git's core.fileMode is true.` };
};

/**
 * Commits on the local release branch that aren't on GitHub. The prepare playbook rebases the local branch, so
 * these would be released without review, which is how 7.9.1 shipped an unmerged change.
 */
/**
 * The "Prepare for X release" commit the release tool makes on release day, which only switches to the released
 * jhipster-bom and react-jhipster. It goes out with the release commit, so it's the one local commit allowed.
 */
export const isPrepareCommit = (dir: string, commit: string, version: string): boolean => {
  const [sha, ...subject] = commit.split(' ');
  if (subject.join(' ') !== `Prepare for ${version} release`) return false;
  const files = read('git', ['show', '--name-only', '--format=', sha], { cwd: dir }).split('\n').filter(Boolean);
  const snapshots = /^\.blueprint\/github-build-matrix\/.*__snapshots__\//;
  // Outside the snapshots, only the versions it switches can change, or an amended commit would go out without review.
  const edited = files.filter(file => !snapshots.test(file));
  if (!edited.every(file => [GENERATOR_CONSTANTS, REACT_PACKAGE, BUILD_MATRIX_CONSTANTS].includes(file))) return false;
  if (edited.length === 0) return true;
  const changed = read('git', ['show', '--format=', '--unified=0', sha, '--', ...edited], { cwd: dir }).split('\n').filter(line => /^[-+](?![-+]{2} )/.test(line));
  return changed.every(line => /^.\s*(export )?const (JHIPSTER_DEPENDENCIES_VERSION|FORCE_BUILD_JHIPSTER_BOM|JHIPSTER_BOM_BRANCH) = [^;]*;$|^.\s*"react-jhipster": "[^"]*",?$/.test(line));
};

/**
 * The local commits on a branch that aren't on the remote, besides the tool's own "Prepare for X release" commit. Once
 * the release tag exists, the release commit under it is expected to be unpushed, and the prepare step already showed
 * anything else under it, so only commits after it count.
 */
export const unpushedCommits = (dir: string, remote: string, branch: string, tag: string): string[] => {
  const local = `refs/heads/${branch}`;
  if (tryRead('git', ['rev-parse', '--verify', '--quiet', local], { cwd: dir }) === undefined) return [];
  const tagged = tryRead('git', ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`], { cwd: dir }) !== undefined;
  return read('git', ['log', '--format=%h %s', `${remote}/${branch}..${local}`, ...(tagged ? [`^${tag}`] : [])], { cwd: dir })
    .split('\n')
    .filter(Boolean)
    .filter(commit => !isPrepareCommit(dir, commit, tag.replace(/^v/, '')));
};

export const checkUnpushed = (branch: string, remote: string, commits: string[]): Check =>
  commits.length === 0
    ? { name: `Local ${branch}`, ok: true, message: `nothing that isn't on ${remote}/${branch}` }
    : {
        name: `Local ${branch}`,
        ok: false,
        message: `has ${commits.length} commit${commits.length === 1 ? '' : 's'} that ${commits.length === 1 ? "isn't" : "aren't"} on ${remote}/${branch}, which would be released: ${commits.slice(0, 5).join('; ')}. Push them in a PR, or reset with: git switch ${branch} && git reset --hard ${remote}/${branch}`,
      };

/** A clone release day needs. upstream means its playbook pushes to a remote called upstream; otherwise any name works. */
export type Clone = { repo: string; upstream?: boolean };

/** Checks the other clones when the vote starts, since the first use of some is after the tag is pushed. */
export const checkClones = (githubFolder: string, clones: Clone[]): Check => {
  const problems = clones.flatMap(({ repo, upstream }) => {
    const dir = join(githubFolder, repo);
    const url = `git@github.com:jhipster/${repo}.git`;
    const remotes = existsSync(dir) ? tryRead('git', ['remote', '-v'], { cwd: dir }) : undefined;
    if (remotes === undefined) return [`${dir} isn't a clone yet. Run: git clone -o upstream ${url} ${dir}`];
    const wanted = new RegExp(`^${upstream ? 'upstream' : '\\S+'}\\s+\\S*[:/]jhipster/${repo}(\\.git)?\\s+\\(push\\)`, 'm');
    return wanted.test(remotes) ? [] : [`${dir} has no upstream remote. Run: git -C ${dir} remote add upstream ${url}`];
  });
  return { name: 'Other clones', ok: problems.length === 0, message: problems.join(' ') || clones.map(c => c.repo).join(', ') };
};

/** The playbooks push to a remote called upstream. */
export const checkUpstream = (remotes: string): Check =>
  /^upstream\s+\S*[:/]jhipster\/generator-jhipster(\.git)?\s+\(push\)/m.test(remotes)
    ? { name: 'upstream remote', ok: true, message: 'points at jhipster/generator-jhipster' }
    : { name: 'upstream remote', ok: false, message: "the playbooks push to a remote called upstream. Add it with: git remote add upstream git@github.com:jhipster/generator-jhipster.git" };
