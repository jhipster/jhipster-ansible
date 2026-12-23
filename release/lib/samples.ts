import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { ghTryGet } from './gh.ts';
import { tryRead } from './sh.ts';

const list = /^folders=\((.*)\)$/m;

/** The sample apps generate_projects.sh regenerates and tags, in its order. */
export const sampleApps = (script: string): string[] => {
  const apps = [...(list.exec(script)?.[1] ?? '').matchAll(/"([^"]+)"/g)].map(match => match[1]);
  if (apps.length === 0) throw new Error("Couldn't find the folders list in generate_projects.sh. Has the file changed?");
  return apps;
};

/** generate_projects.sh for only some of the apps, since it stops at one that's already done. */
export const onlyApps = (script: string, apps: string[]): string => script.replace(list, () => `folders=(${apps.map(app => `"${app}"`).join(' ')})`);

export const readSampleScript = (githubFolder: string): string => readFileSync(join(githubFolder, 'jhipster-automated-samples', 'generate_projects.sh'), 'utf8');

/** The sample apps that don't have the release tag yet. The script tags them one at a time, so some can be missing after a failure. */
export const untaggedApps = (githubFolder: string, tag: string, hasTag = (app: string): boolean => ghTryGet(`repos/jhipster/${app}/git/ref/tags/${tag}`) !== undefined): string[] =>
  sampleApps(readSampleScript(githubFolder)).filter(app => !hasTag(app));

const marker = '.jhipster-release';

/** What would be lost if the samples folder were deleted: anything but the sample apps, and work in them that isn't on GitHub. */
export const unsavedSamples = (samples: string, apps: string[], version: string): string[] => {
  if (!existsSync(samples)) return [];
  // The clones this release made have half-generated files after a failure.
  const ours = tryRead('cat', [join(samples, marker)]) === version;
  return readdirSync(samples)
    .filter(name => name !== '.DS_Store' && name !== marker)
    .filter(name => {
      if (!apps.includes(name)) return true;
      if (ours) return false;
      const cwd = join(samples, name);
      const reads = [['status', '--porcelain'], ['log', 'HEAD', '--branches', '--not', '--remotes', '--format=%h'], ['stash', 'list']];
      return reads.some(args => tryRead('git', args, { cwd }) !== '');
    });
};

export const samplesFolder = (githubFolder: string): string => join(githubFolder, 'samples');

/** Deletes the samples folder, which clone_samples.sh makes again, unless something in it would be lost. */
export const removeSamples = (samples: string, apps: string[], version: string): void => {
  const unsaved = unsavedSamples(samples, apps, version);
  if (unsaved.length > 0) throw new Error(unsavedMessage(samples, unsaved));
  rmSync(samples, { recursive: true, force: true });
};

export const unsavedMessage = (samples: string, unsaved: string[]): string =>
  `The release deletes ${samples} and clones the sample apps there again, but these aren't on GitHub: ${unsaved.join(', ')}. Move them somewhere else, or push them.`;

/** Marks the sample app clones as this release's, so a retry can delete them. */
export const markSamples = (samples: string, version: string): void => writeFileSync(join(samples, marker), version);
