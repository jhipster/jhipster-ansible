export type Version = { major: number; minor: number; patch: number; pre?: { id: string; num: number } };

export const parseVersion = (text: string): Version => {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([a-z]+)\.(\d+))?$/.exec(text.trim());
  if (!match) throw new Error(`${text} isn't a version like 10.0.0 or 10.0.0-beta.1.`);
  const [, major, minor, patch, id, num] = match;
  return { major: +major, minor: +minor, patch: +patch, pre: id ? { id, num: +num } : undefined };
};

export const formatVersion = (v: Version): string => `${v.major}.${v.minor}.${v.patch}${v.pre ? `-${v.pre.id}.${v.pre.num}` : ''}`;

export const compareVersions = (a: string, b: string): number => {
  const x = parseVersion(a);
  const y = parseVersion(b);
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (x[key] !== y[key]) return x[key] - y[key];
  }
  if (!x.pre && !y.pre) return 0;
  if (!x.pre) return 1; // 10.0.0 > 10.0.0-beta.1
  if (!y.pre) return -1;
  if (x.pre.id !== y.pre.id) return x.pre.id < y.pre.id ? -1 : 1; // beta < rc
  return x.pre.num - y.pre.num;
};

export const isPrerelease = (version: string): boolean => parseVersion(version).pre !== undefined;

/**
 * The npm dist-tag to publish to. Prereleases go to their identifier (beta, rc), never latest.
 * A final release goes to latest only when it's the highest version (or already is latest, after publishing);
 * otherwise, or when npm's latest is unknown, the caller must choose.
 */
export const distTagFor = (version: string, currentLatest: string | undefined): string | undefined => {
  const v = parseVersion(version);
  if (v.pre) return v.pre.id;
  if (currentLatest && compareVersions(version, currentLatest) >= 0) return 'latest';
  return undefined;
};

/** Whether a version should get GitHub's Latest label: a final release that isn't lower than the others. */
export const isLatest = (version: string, others: string[]): boolean =>
  !isPrerelease(version) && others.every(other => !/^v?\d+\.\d+\.\d+$/.test(other) || compareVersions(version, other) >= 0);

/** The version the next milestone is named after. */
export const nextVersion = (version: string): string => {
  const v = parseVersion(version);
  if (v.pre) return formatVersion({ ...v, pre: { id: v.pre.id, num: v.pre.num + 1 } });
  return formatVersion({ major: v.major, minor: v.minor, patch: v.patch + 1 });
};
