import { exec, read, tryRead } from './sh.ts';

export const REPO = 'jhipster/generator-jhipster';

export type WorkflowRun = { databaseId: number; url: string; createdAt: string };

/**
 * The workflow run started by a dispatch at `dispatched` (ms). A new run takes a few seconds to show up, and until then
 * the newest run is an earlier one, so only runs created after the dispatch count. The 30 seconds allow for clock skew.
 */
export const dispatchedRun = (runs: WorkflowRun[], dispatched: number): WorkflowRun | undefined =>
  runs.find(r => Date.parse(r.createdAt) >= dispatched - 30_000);

/** GET a GitHub API path and parse the JSON. Always runs, even in dry-run mode. */
export const ghGet = <T>(path: string, params: Record<string, string | number> = {}): T => {
  const args = ['api', '-X', 'GET', path];
  for (const [key, value] of Object.entries(params)) args.push('-f', `${key}=${value}`);
  return JSON.parse(read('gh', args, { env: { ...process.env, GH_NO_EVENT_HINT: '1' } })) as T;
};

export const ghTryGet = <T>(path: string): T | undefined => {
  const out = tryRead('gh', ['api', '-X', 'GET', path], { env: { ...process.env, GH_NO_EVENT_HINT: '1' } });
  return out ? (JSON.parse(out) as T) : undefined;
};

/** POST, PATCH or PUT with a JSON body. Prints instead in dry-run mode. */
export const ghWrite = <T>(method: 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, body: unknown): T | undefined => {
  const out = exec('gh', ['api', '-X', method, path, '--input', '-'], { input: JSON.stringify(body), env: { ...process.env, GH_NO_EVENT_HINT: '1' } });
  return out ? (JSON.parse(out) as T) : undefined;
};

export type Item = { number: number; title: string; url: string; author: string; isPr: boolean; closedAt: string; labels: string[]; milestone?: string };

type SearchItem = {
  number: number;
  title: string;
  html_url: string;
  user: { login: string };
  pull_request?: unknown;
  closed_at: string;
  labels: { name: string }[];
  milestone?: { title: string } | null;
};

const toItem = (i: SearchItem): Item => ({
  number: i.number,
  title: i.title,
  url: i.html_url,
  author: i.user.login,
  isPr: i.pull_request !== undefined,
  closedAt: i.closed_at,
  labels: i.labels.map(l => l.name),
  milestone: i.milestone?.title,
});

export type Searcher = (query: string) => { total: number; items: Item[] };

/** One page-set of the search API, which returns at most 1,000 results per query. */
export const ghSearch: Searcher = query => {
  const total = ghGet<{ total_count: number }>('search/issues', { q: query, per_page: 1 }).total_count;
  if (total >= 1000) return { total, items: [] };
  const items: Item[] = [];
  for (let page = 1; items.length < total; page++) {
    const result = ghGet<{ items: SearchItem[] }>('search/issues', { q: query, per_page: 100, page });
    if (result.items.length === 0) break;
    items.push(...result.items.map(toItem));
  }
  return { total, items };
};

const day = 24 * 60 * 60 * 1000;
const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/**
 * Searches a date range, splitting it in halves until each part has under 1,000 results.
 * `query` must contain `{range}`, which becomes `from..to` (inclusive days).
 */
export const searchRange = (query: string, from: string, to: string, search: Searcher = ghSearch): Item[] => {
  const result = search(query.replace('{range}', `${from}..${to}`));
  if (result.total < 1000) return result.items;
  const start = Date.parse(from);
  const end = Date.parse(to);
  if (end <= start) throw new Error(`More than 1,000 results on ${from} alone for: ${query}`);
  const middle = start + Math.floor((end - start) / day / 2) * day;
  return [...searchRange(query, from, isoDay(middle), search), ...searchRange(query, isoDay(middle + day), to, search)];
};

/**
 * What a release contains: PRs merged into the release branch since the previous release from it, plus,
 * for main, issues closed as completed in that time. Issues have no branch, so a maintenance release
 * only counts PRs.
 */
export const releaseItems = (branch: string, since: string, until: string, search: Searcher = ghSearch): Item[] => {
  const prs = searchRange(`repo:${REPO} is:pr is:merged base:${branch} merged:{range}`, since, until, search);
  const issues = branch === 'main' ? searchRange(`repo:${REPO} is:issue is:closed reason:completed closed:{range}`, since, until, search) : [];
  const seen = new Set<number>();
  return [...prs, ...issues].filter(item => !seen.has(item.number) && seen.add(item.number)).sort((a, b) => a.number - b.number);
};

export type Milestone = { number: number; title: string; state: string; open_issues: number; closed_issues: number };

export const findMilestone = (title: string): Milestone | undefined =>
  ghGet<Milestone[]>(`repos/${REPO}/milestones`, { state: 'all', per_page: 100 }).find(m => m.title === title);

export const findReleaseIssue = (version: string): { number: number; title: string; state: string } | undefined => {
  const result = ghGet<{ items: { number: number; title: string; state: string }[] }>('search/issues', {
    q: `repo:${REPO} is:issue in:title "Release JHipster v${version}"`,
  });
  return result.items.find(i => i.title.includes(`v${version} `) || i.title.endsWith(`v${version}`));
};

export type Release = { id: number; tag_name: string; draft: boolean; prerelease: boolean; html_url: string; body: string; name: string };

export const findRelease = (tag: string): Release | undefined =>
  ghGet<Release[]>(`repos/${REPO}/releases`, { per_page: 30 }).find(r => r.tag_name === tag || r.name === tag);

/** The GitHub remote of a local clone that points at jhipster/<repo>, whatever it's called. */
export const jhipsterRemote = (cwd: string, repo: string): string => {
  const remotes = read('git', ['remote', '-v'], { cwd }).split('\n');
  const matching = remotes.filter(r => new RegExp(`[:/]jhipster/${repo}(\\.git)? \\(push\\)`).test(r)).map(r => r.split(/\s/)[0]);
  // The playbooks push to "upstream", so prefer it when several remotes point at jhipster.
  if (matching.includes('upstream')) return 'upstream';
  const line = matching[0];
  if (!line) throw new Error(`${cwd} has no remote for jhipster/${repo}. Add one with: git remote add upstream git@github.com:jhipster/${repo}.git`);
  return line;
};
