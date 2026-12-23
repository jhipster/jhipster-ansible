import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type Tag = 'step' | 'gate' | 'slow' | 'blocker' | 'flaky' | 'manual' | 'idea' | 'done';

/** The folder with the drafts and the run log for one release: on the Desktop, or in your home folder when there's no Desktop (Linux servers, WSL). */
export const releasePath = (version: string): string => {
  const desktop = join(homedir(), 'Desktop');
  return process.env.JHIPSTER_RELEASE_DIR ?? join(existsSync(desktop) ? desktop : homedir(), `jhipster-release-${version}`);
};

/** The same folder, created if it doesn't exist yet. */
export const releaseDir = (version: string): string => {
  const dir = releasePath(version);
  mkdirSync(dir, { recursive: true });
  return dir;
};

/** YYYY-MM-DD in local time. Releases happen in the evening in Denver, when it's already tomorrow in UTC. */
export const localDate = (date = new Date()): string => {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};

const stamp = (date = new Date()): string => {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

export const formatDuration = (ms: number): string => {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`;
};

export const log = (version: string, tag: Tag, message: string): void => {
  const file = join(releaseDir(version), 'log.md');
  if (!existsSync(file)) {
    writeFileSync(file, `# JHipster ${version} release log\n\nWritten by \`npm run release\`. Each line has a time, a tag and, for steps, how long the step took.\n\n`);
  }
  appendFileSync(file, `- ${stamp()} [${tag}] ${message}\n`);
};
