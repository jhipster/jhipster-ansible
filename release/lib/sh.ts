import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';

import { type Command, clipboardCommand, clipboardHint, detectOs, findOnPath, openCommand } from './platform.ts';

export type RunOptions = { cwd?: string; env?: NodeJS.ProcessEnv; input?: string };

let dryRun = false;
export const setDryRun = (value: boolean): void => {
  dryRun = value;
};
export const isDryRun = (): boolean => dryRun;

const show = (cmd: string, args: string[]): string => [cmd, ...args.map(arg => (/^[\w./:=@+-]+$/.test(arg) ? arg : JSON.stringify(arg)))].join(' ');

/** Runs a command that only reads, even in dry-run mode. Returns trimmed stdout, or throws with stderr. */
export const read = (cmd: string, args: string[], options: RunOptions = {}): string => {
  const result = spawnSync(cmd, args, { cwd: options.cwd, env: options.env ?? process.env, input: options.input, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${show(cmd, args)} failed (exit ${result.status}): ${(result.stderr || result.stdout).trim()}`);
  }
  return result.stdout.trim();
};

/** Like read, but returns undefined instead of throwing. */
export const tryRead = (cmd: string, args: string[], options: RunOptions = {}): string | undefined => {
  try {
    return read(cmd, args, options);
  } catch {
    return undefined;
  }
};

/** Runs a command that changes something. In dry-run mode it only prints the command. */
export const exec = (cmd: string, args: string[], options: RunOptions = {}): string => {
  if (dryRun) {
    console.log(`  [dry-run] ${options.cwd ? `(in ${options.cwd}) ` : ''}${show(cmd, args)}`);
    return '';
  }
  return read(cmd, args, options);
};

/** Runs a changing command with its output streamed to the terminal (for playbooks and builds). */
export const execInteractive = (cmd: string, args: string[], options: RunOptions = {}): void => {
  if (dryRun) {
    console.log(`  [dry-run] ${options.cwd ? `(in ${options.cwd}) ` : ''}${show(cmd, args)}`);
    return;
  }
  const result = spawnSync(cmd, args, { cwd: options.cwd, env: options.env ?? process.env, stdio: 'inherit' });
  if (result.status !== 0) throw new Error(`${show(cmd, args)} failed (exit ${result.status})`);
};

/** Runs a changing command in the background, writing its output to a log file. Resolves when it exits successfully. */
export const execToLog = (cmd: string, args: string[], logFile: string, options: RunOptions = {}): Promise<void> => {
  if (dryRun) {
    console.log(`  [dry-run] ${options.cwd ? `(in ${options.cwd}) ` : ''}${show(cmd, args)} > ${logFile}`);
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const out = createWriteStream(logFile, { flags: 'a' });
    const child = spawn(cmd, args, { cwd: options.cwd, env: options.env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    if (options.input) child.stdin.write(options.input);
    child.stdin.end();
    child.stdout.pipe(out);
    child.stderr.pipe(out);
    child.on('error', reject);
    child.on('close', code => {
      out.end();
      if (code === 0) resolve();
      else reject(new Error(`${show(cmd, args)} failed (exit ${code}), see ${logFile}`));
    });
  });
};

const os = detectOs();

export const has = (cmd: string): boolean => findOnPath(cmd) !== undefined;

const run = (command: Command | undefined, input?: string): boolean => {
  if (!command) return false;
  const result = spawnSync(command[0], command[1], { input, stdio: [input === undefined ? 'ignore' : 'pipe', 'ignore', 'ignore'] });
  return !result.error && result.status === 0;
};

/** Opens a URL or file in the default app. A dry run only prints it, so it doesn't fill your browser with tabs. */
export const open = (target: string): void => {
  const shown = target.length > 120 ? `${target.slice(0, 120)}…` : target;
  if (dryRun) {
    console.log(`  [dry-run] open ${shown}`);
    return;
  }
  const toWindowsPath = (path: string): string => tryRead('wslpath', ['-w', path]) ?? path;
  if (!run(openCommand(os, target, has, toWindowsPath))) console.log(`  Open this yourself: ${target}`);
};

/** Copies text to the clipboard. When there's no clipboard tool, it says so, and the caller's file is the fallback. */
export const copyToClipboard = (text: string): void => {
  if (dryRun) {
    console.log(`  [dry-run] copy ${text.length} characters to the clipboard`);
    return;
  }
  const command = clipboardCommand(os, text, has);
  const viaStdin = command !== undefined && command[0] !== 'powershell.exe';
  if (!run(command, viaStdin ? text : undefined)) console.log(`  Couldn't copy it to the clipboard, so copy it from the file. ${clipboardHint(os)}`.trimEnd());
};
