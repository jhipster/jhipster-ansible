import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const template = (name: string): string => readFileSync(join(import.meta.dirname, '..', 'templates', name), 'utf8');

/** Replaces {{NAME}} placeholders. Unknown placeholders are left alone, so a later fill can set them. */
export const fill = (text: string, values: Record<string, string | number | undefined>): string =>
  text.replace(/\{\{([A-Z_]+)\}\}/g, (whole, key: string) => (values[key] === undefined ? whole : String(values[key])));

export const placeholdersLeft = (text: string): string[] => [...new Set([...text.matchAll(/\{\{([A-Z_]+)\}\}/g)].map(m => m[1]))];

/** Removes the lines with a placeholder that has no value, like the link of a network you didn't post to. */
export const dropUnfilled = (text: string): string =>
  text
    .split('\n')
    .filter(line => placeholdersLeft(line).length === 0)
    .join('\n');

/** Splits Claude's output into files at `<!-- FILE: name -->` markers. */
export const splitFiles = (output: string): Record<string, string> => {
  const files: Record<string, string> = {};
  const parts = output.split(/^<!-- FILE: (.+?) -->\s*$/m);
  for (let i = 1; i < parts.length; i += 2) files[parts[i].trim()] = `${parts[i + 1].trim()}\n`;
  return files;
};

/** The text under each `## Heading` of the announcements file, without a trailing "Published:" line. */
export const sections = (markdown: string): Record<string, string> => {
  const result: Record<string, string> = {};
  const parts = markdown.split(/^## (.+)$/m);
  for (let i = 1; i < parts.length; i += 2) {
    const key = parts[i].trim().split(/\s/)[0].toLowerCase();
    result[key] = parts[i + 1].replace(/^Published:.*$/m, '').trim();
  }
  return result;
};

const split = (text: string): string[] => [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(text)].map(part => part.segment);

export const graphemes = (text: string): number => split(text).length;

/** The characters X counts as 1, from twitter-text's config/v3.json: Latin and other alphabets, dashes and quotes. */
const single = [[0, 4351], [8192, 8205], [8208, 8223], [8242, 8247]];
const emoji = new RegExp('^\\p{RGI_Emoji}$', 'v');

/** X counts every URL as 23 characters, every emoji as 2, and other characters as 1 or 2. */
export const xLength = (text: string): number =>
  split(text.normalize('NFC').replace(/https?:\/\/\S+/g, 'x'.repeat(23))).reduce((n, part) => {
    if (emoji.test(part)) return n + 2;
    return n + [...part].reduce((sum, ch) => sum + (single.some(([from, to]) => ch.codePointAt(0)! >= from && ch.codePointAt(0)! <= to) ? 1 : 2), 0);
  }, 0);

export const composeUrls = (posts: Record<string, string>): Record<string, string> => ({
  x: `https://x.com/intent/post?text=${encodeURIComponent(posts.x ?? '')}`,
  bluesky: `https://bsky.app/intent/compose?text=${encodeURIComponent(posts.bluesky ?? '')}`,
  linkedin: `https://www.linkedin.com/feed/?shareActive=true&text=${encodeURIComponent(posts.linkedin ?? '')}`,
});

const hosts: Record<string, RegExp> = {
  linkedin: /^https:\/\/(lnkd\.in|www\.linkedin\.com)\//,
  x: /^https:\/\/(x|twitter)\.com\/[^/]+\/status\/\d+/,
  bluesky: /^https:\/\/bsky\.app\/profile\/[^/]+\/post\/\w+/,
};

/** Returns a problem with a pasted post link, or undefined when it looks right. */
export const linkProblem = (network: string, url: string, posted: Record<string, string>): string | undefined => {
  if (!hosts[network].test(url)) return `That doesn't look like a ${network} post link.`;
  if (posted[url]) return `That link is the ${posted[url]} post. Copy the link of the post you just made.`;
  return undefined;
};
