import { existsSync, readFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';

/**
 * Where the release tool runs. Ansible can't run on Windows, so Windows means WSL: a Linux shell that can still
 * use the Windows browser and clipboard.
 */
export type Os = 'mac' | 'linux' | 'wsl' | 'windows';

export const detectOs = (platform: NodeJS.Platform = process.platform, procVersion?: string): Os => {
  if (platform === 'darwin') return 'mac';
  if (platform === 'win32') return 'windows';
  const version = procVersion ?? (existsSync('/proc/version') ? readFileSync('/proc/version', 'utf8') : '');
  return /microsoft/i.test(version) ? 'wsl' : 'linux';
};

/** Why the tool can't run here, or undefined when it can. */
export const unsupported = (os: Os): string | undefined =>
  os === 'windows'
    ? 'The release tool uses Ansible, which runs on macOS and Linux but not on Windows. Run it in WSL instead: install it with wsl --install, then clone the jhipster repositories inside WSL.'
    : undefined;

/** Finds a command on PATH without a shell, so it works the same everywhere. */
export const findOnPath = (
  cmd: string,
  pathEnv = process.env.PATH ?? '',
  exists: (file: string) => boolean = existsSync,
  extensions: string[] = [''],
): string | undefined => {
  for (const dir of pathEnv.split(delimiter).filter(Boolean)) {
    for (const ext of extensions) {
      const file = join(dir, cmd + ext);
      if (exists(file)) return file;
    }
  }
  return undefined;
};

export type Command = [cmd: string, args: string[]];
type Has = (cmd: string) => boolean;

const isUrl = (target: string): boolean => /^https?:\/\//.test(target);

/** Opens a URL or a file in the default app. In WSL, `toWindowsPath` converts a Linux path for Windows. */
export const openCommand = (os: Os, target: string, has: Has, toWindowsPath: (path: string) => string = p => p): Command | undefined => {
  if (os === 'mac') return ['open', [target]];
  if (os === 'wsl') {
    if (has('wslview')) return ['wslview', [target]];
    return ['explorer.exe', [isUrl(target) ? target : toWindowsPath(target)]];
  }
  if (os === 'windows') return ['explorer.exe', [target]];
  return has('xdg-open') ? ['xdg-open', [target]] : undefined;
};

/**
 * Sets the Windows clipboard through PowerShell, with the text in base64. clip.exe reads the console code page and
 * would turn the 🤓 in the announcements into question marks.
 */
const powershellClipboard = (text: string): Command => [
  'powershell.exe',
  ['-NoProfile', '-NonInteractive', '-Command', `Set-Clipboard -Value ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(text, 'utf8').toString('base64')}')))`],
];

/** The command that copies `text` to the clipboard. On Linux and macOS the text goes in on stdin. */
export const clipboardCommand = (os: Os, text: string, has: Has, env: NodeJS.ProcessEnv = process.env): Command | undefined => {
  if (os === 'mac') return ['pbcopy', []];
  if (os === 'wsl' || os === 'windows') return powershellClipboard(text);
  if (env.WAYLAND_DISPLAY && has('wl-copy')) return ['wl-copy', []];
  if (has('xclip')) return ['xclip', ['-selection', 'clipboard']];
  if (has('xsel')) return ['xsel', ['--clipboard', '--input']];
  return undefined;
};

export const clipboardHint = (os: Os): string =>
  os === 'linux' ? 'Install wl-clipboard (Wayland) or xclip (X11) to have it copied for you.' : '';
