import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

import type { Check } from './credentials.ts';
import { tryRead } from './sh.ts';

/** The version from `java --version`, like 21.0.13.1 from "openjdk 21.0.13.1 2026-11-17 LTS". */
export const parseJavaVersion = (output: string): string | undefined => /^\S+ (\d+(?:\.\d+)*)/.exec(output.trim())?.[1];

/** Compares dotted versions numerically, so 21.0.13.1 is newer than 21.0.13 and 21.0.9. */
export const compareJavaVersions = (a: string, b: string): number => {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const diff = (x[i] ?? 0) - (y[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
};

export const major = (version: string): string => version.split('.')[0];

const versionOf = (java: string): string | undefined => {
  const output = tryRead(java, ['--version']);
  return output ? parseJavaVersion(output) : undefined;
};

/** The Java the release would use: mvnw takes JAVA_HOME's when it's set and other tools the PATH's, so the one that isn't `wanted` if they differ. */
export const currentJava = (wanted: string, read = versionOf): string | undefined => {
  const path = read('java');
  const home = process.env.JAVA_HOME;
  return !home || path === undefined || major(path) !== wanted ? path : read(join(home, 'bin', 'java'));
};

/** The latest GA release of a Java version from Adoptium, which includes the latest security fixes, like 21.0.13.1. */
export const latestJava = async (javaMajor: string): Promise<string | undefined> => {
  try {
    const url = `https://api.adoptium.net/v3/info/release_names?version=%5B${javaMajor},${Number(javaMajor) + 1})&release_type=ga&sort_order=DESC&page_size=1&vendor=eclipse&image_type=jdk`;
    const response = await fetch(url);
    if (!response.ok) return undefined;
    const name = ((await response.json()) as { releases: string[] }).releases[0];
    return name ? /^jdk-([\d.]+)/.exec(name)?.[1] : undefined;
  } catch {
    return undefined;
  }
};

/** The newest installed JDK of a Java version: SDKMAN's first, then macOS's java_home. */
export const findJdk = (javaMajor: string, sdkmanDir = join(homedir(), '.sdkman', 'candidates', 'java')): string | undefined => {
  if (existsSync(sdkmanDir)) {
    const installed = readdirSync(sdkmanDir)
      .filter(name => name.startsWith(`${javaMajor}.`) || name.startsWith(`${javaMajor}-`))
      .map(name => ({ name, version: /^[\d.]+/.exec(name)?.[0] ?? '' }))
      // Temurin first, like the Docker images and CI, then the newest.
      .sort((a, b) => Number(b.name.endsWith('-tem')) - Number(a.name.endsWith('-tem')) || compareJavaVersions(b.version, a.version));
    if (installed[0]) return join(sdkmanDir, installed[0].name);
  }
  return tryRead('/usr/libexec/java_home', ['-v', javaMajor]);
};

/** Points this process and the playbooks it runs at a JDK, as `sdk use java` would. */
export const useJdk = (home: string): void => {
  process.env.JAVA_HOME = home;
  process.env.PATH = `${join(home, 'bin')}${delimiter}${process.env.PATH ?? ''}`;
};

/** How to get a newer JDK, in the words of the tool that's installed. */
export const javaUpdateHint = (version: string, sdkman = existsSync(join(homedir(), '.sdkman'))): string =>
  sdkman ? `With SDKMAN: sdk list java | grep ${version}, then sdk install java <that identifier> and sdk default java <that identifier>` : `Download it from https://adoptium.net/temurin/releases/`;

/** Java has to be the version generator-jhipster recommends, which jhipster-bom's build and the samples use. */
export const checkJava = (version: string | undefined, wanted: string): Check => {
  if (!version) return { name: 'Java', ok: false, message: `java doesn't run from your PATH or JAVA_HOME. Install Java ${wanted}, for example from https://adoptium.net/temurin/releases/` };
  return major(version) === wanted
    ? { name: 'Java', ok: true, message: version }
    : { name: 'Java', ok: false, message: `${version} is installed, but the release needs Java ${wanted}, and none was found in SDKMAN or java_home. Install Java ${wanted}, for example from https://adoptium.net/temurin/releases/` };
};
