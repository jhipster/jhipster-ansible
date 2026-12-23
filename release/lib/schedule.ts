import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';

import { detectOs } from './platform.ts';
import { exec, has, isDryRun, tryRead } from './sh.ts';

export const jobLabel = (version: string): string => `tech.jhipster.release-${version}`;

const plistPath = (version: string): string => join(homedir(), 'Library', 'LaunchAgents', `${jobLabel(version)}.plist`);

const xml = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * A launchd job that runs once at `when` (local time). launchd runs a missed StartCalendarInterval job when
 * the Mac wakes up. The job removes itself afterwards, so it doesn't fire again next year.
 */
export const plist = (label: string, when: Date, command: string, path: string): string => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>-c</string>
    <string>${xml(command)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xml(path)}</string>
  </dict>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Month</key>
    <integer>${when.getMonth() + 1}</integer>
    <key>Day</key>
    <integer>${when.getDate()}</integer>
    <key>Hour</key>
    <integer>${when.getHours()}</integer>
    <key>Minute</key>
    <integer>${when.getMinutes()}</integer>
  </dict>
</dict>
</plist>
`;

const pad = (n: number): string => String(n).padStart(2, '0');

/** systemd's OnCalendar format, in local time: 2026-12-07 20:05:00. */
export const onCalendar = (when: Date): string =>
  `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())} ${pad(when.getHours())}:${pad(when.getMinutes())}:00`;

const unitName = (version: string): string => `jhipster-release-${version}`;

/**
 * A transient systemd user timer that runs once at `when`. A timer that comes due while the machine is suspended runs
 * when it resumes. systemd removes the unit after it runs.
 */
export const systemdRunArgs = (version: string, when: Date, command: string, path: string): string[] => [
  '--user',
  `--unit=${unitName(version)}`,
  `--on-calendar=${onCalendar(when)}`,
  '--timer-property=AccuracySec=1min',
  `--setenv=PATH=${path}`,
  '/bin/sh',
  '-c',
  command,
];

const hasSystemdUser = (): boolean => has('systemd-run') && tryRead('systemctl', ['--user', 'is-system-running']) !== undefined;

/** Quotes text as one argument for a shell. */
export const quote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

/**
 * Schedules `release.ts <version> milestone` for when the vote ends. Returns how it was scheduled, or undefined when
 * this machine has no scheduler the tool can use; release day assigns the milestone then.
 */
/** The shell command the scheduled job runs. It needs the same branch and clone folder as the run that scheduled it. */
export const milestoneCommand = (node: string, script: string, version: string, branch: string, githubFolder: string, logFile: string): string =>
  `${quote(node)} ${quote(script)} ${version} milestone --branch ${quote(branch)} --github-folder ${quote(githubFolder)} >> ${quote(logFile)} 2>&1`;

export const scheduleMilestone = (version: string, branch: string, githubFolder: string, when: Date, logFile: string): string | undefined => {
  const run = milestoneCommand(process.execPath, join(import.meta.dirname, '..', 'release.ts'), version, branch, githubFolder, logFile);
  const path = process.env.PATH ?? '/usr/bin:/bin';
  const os = detectOs();
  // A rerun can find the job from the last try.
  if (os === 'mac' || hasSystemdUser()) unschedule(version);
  if (os === 'mac') {
    const label = jobLabel(version);
    const file = plistPath(version);
    const uid = userInfo().uid;
    const command = [run, `rm -f ${quote(file)}`, `launchctl bootout gui/${uid}/${label}`].join('; ');
    if (isDryRun()) console.log(`  [dry-run] write ${file}`);
    else {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, plist(label, when, command, path));
    }
    exec('launchctl', ['bootstrap', `gui/${uid}`, file]);
    return `launchd job ${label}`;
  }
  if ((os === 'linux' || os === 'wsl') && hasSystemdUser()) {
    exec('systemd-run', systemdRunArgs(version, when, run, path));
    return `systemd timer ${unitName(version)}.timer`;
  }
  return undefined;
};

export const isScheduled = (version: string): boolean =>
  detectOs() === 'mac'
    ? tryRead('launchctl', ['print', `gui/${userInfo().uid}/${jobLabel(version)}`]) !== undefined
    : tryRead('systemctl', ['--user', 'is-active', `${unitName(version)}.timer`]) === 'active';

export const unschedule = (version: string): void => {
  if (detectOs() !== 'mac') {
    if (isScheduled(version)) exec('systemctl', ['--user', 'stop', `${unitName(version)}.timer`]);
    return;
  }
  if (isScheduled(version)) exec('launchctl', ['bootout', `gui/${userInfo().uid}/${jobLabel(version)}`]);
  if (existsSync(plistPath(version)) && !isDryRun()) unlinkSync(plistPath(version));
};
