import { exec, read, tryRead } from './sh.ts';

export const REPO = 'jhipster/generator-jhipster';

export type WorkflowRun = { databaseId: number; url: string; createdAt: string };

/**
 * The workflow run started by a dispatch at `dispatched` (ms). A new run takes a few seconds to show up, and until then
 * the newest run is an earlier one, so only runs created after the dispatch count. The 30 seconds allow for clock skew,
 * and `earlier` has the ids of the runs from before the dispatch, since one of those can be that recent.
 */
export const dispatchedRun = (runs: WorkflowRun[], dispatched: number, earlier: number[] = []): WorkflowRun | undefined =>
  runs.find(r => !earlier.includes(r.databaseId) && Date.parse(r.createdAt) >= dispatched - 30_000);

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

/** Every page of an API path that returns a list. */
export const ghGetAll = <T>(path: string, params: Record<string, string | number> = {}, get: typeof ghGet = ghGet): T[] => {
  const all: T[] = [];
  for (let page = 1; ; page++) {
    const items = get<T[]>(path, { ...params, per_page: 100, page });
    all.push(...items);
    if (items.length < 100) return all;
  }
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

/** To the second and in UTC, since GitHub reads a date without a time as a UTC day. */
const timestamp = (ms: number): string => `${new Date(ms).toISOString().slice(0, 19)}Z`;

/**
 * Searches a time range, splitting it in halves until each part has under 1,000 results.
 * `query` must contain `{range}`, which becomes `from..to` (inclusive).
 */
export const searchRange = (query: string, from: string, to: string, search: Searcher = ghSearch): Item[] => {
  const start = Date.parse(from);
  const end = Date.parse(to);
  const result = search(query.replace('{range}', `${timestamp(start)}..${timestamp(end)}`));
  if (result.total < 1000) return result.items;
  if (end - start < 1000) throw new Error(`More than 1,000 results at ${from} alone for: ${query}`);
  const middle = Math.floor((start + end) / 2000) * 1000;
  return [...searchRange(query, from, timestamp(middle), search), ...searchRange(query, timestamp(middle + 1000), to, search)];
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

/** generator-jhipster has over 200 milestones, so the current ones aren't on the first page. */
export const findMilestone = (title: string, get: typeof ghGet = ghGet): Milestone | undefined =>
  ghGetAll<Milestone>(`repos/${REPO}/milestones`, { state: 'all' }, get).find(m => m.title === title);

type ReleaseIssue = { number: number; title: string; state: string };

/** The release issue: `known` is its number once the tool has it, since a new issue takes a while to show up in search. */
export const findReleaseIssue = (version: string, known?: number): ReleaseIssue | undefined => {
  if (known) return ghGet<ReleaseIssue>(`repos/${REPO}/issues/${known}`);
  const result = ghGet<{ items: ReleaseIssue[] }>('search/issues', {
    q: `repo:${REPO} is:issue in:title "Release JHipster v${version}"`,
  });
  return result.items.find(i => i.title.includes(`v${version} `) || i.title.endsWith(`v${version}`));
};

export type Release = { id: number; tag_name: string; draft: boolean; prerelease: boolean; html_url: string; body: string; name: string };

export const findRelease = (tag: string): Release | undefined =>
  ghGet<Release[]>(`repos/${REPO}/releases`, { per_page: 30 }).find(r => r.tag_name === tag || r.name === tag);

/** The draft to publish as `tag`: one made for that tag, or Release Drafter's, whose tag is a guess at the next version. Someone's draft of another version stays. */
export const draftFor = <T extends { tag_name: string; draft: boolean; author: { login: string } }>(releases: T[], tag: string): T | undefined => {
  const drafts = releases.filter(r => r.draft);
  return drafts.find(r => r.tag_name === tag) ?? drafts.find(r => r.author.login === 'github-actions[bot]');
};

export type CheckRun = { name: string; status: string; conclusion: string | null };

/** Every check run on a commit. */
export const checkRuns = (sha: string): CheckRun[] => {
  const all: CheckRun[] = [];
  for (let page = 1; ; page++) {
    const { total_count: total, check_runs: runs } = ghGet<{ total_count: number; check_runs: CheckRun[] }>(`repos/${REPO}/commits/${sha}/check-runs`, { per_page: 100, page });
    all.push(...runs);
    if (runs.length === 0 || all.length >= total) return all;
  }
};

/** Checks that didn't pass and checks that haven't finished. A cancelled or timed-out check didn't pass either. */
export const checkProblems = (runs: CheckRun[]): { failed: string[]; unfinished: string[] } => ({
  failed: runs.filter(r => r.status === 'completed' && !['success', 'skipped', 'neutral'].includes(r.conclusion ?? '')).map(r => r.name),
  unfinished: runs.filter(r => r.status !== 'completed').map(r => r.name),
});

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
