# JHipster Ansible

## Prerequisites

### Ansible

You have to install Ansible:

```
sudo apt-add-repository -y ppa:ansible/ansible && \
sudo apt-get update && \
sudo apt-get install -y ansible
```

Or, if you prefer Homebrew:

```
brew install ansible
```

CI checks the playbooks with the ansible-core and ansible-lint versions locked in `uv.lock`. To use the same versions, install [uv](https://docs.astral.sh/uv/) and run the playbooks through it:

```
uv sync
uv run ansible-playbook -v playbooks/clone-fork.yml
uv run ansible-lint
```

### Projects

Before cloning a project, be sure you already forked it, under GitHub.
Then, all projects are cloned with:
- `origin`: your fork
- `upstream`: the original project


## Roles for cloning project

### Clone single repository

```
ansible-playbook -v playbooks/clone-fork.yml
```

### Clone JHipster projects

```
ansible-playbook -v playbooks/clone-jhipster-projects.yml
```


## Release JHipster with one command

`release/release.ts` runs a whole generator-jhipster release, using the playbooks below. It needs a Node.js LTS release (24 or 26), [pnpm](https://pnpm.io/installation), Ansible, the GitHub CLI, and your clones in one folder (`~/dev` by default). You run the same command twice: when the vote starts, and after it ends.

It runs on macOS and Linux. On Windows, run it in WSL with the repositories cloned inside WSL (like `~/dev`), not on the Windows drive: files under `/mnt/c` lose their executable bit, and a release published from there has a `jhipster` command that doesn't run. The tool stops if you try. Ansible doesn't run on Windows itself.

- Links and files open with `open` on macOS, `xdg-open` on Linux, and `wslview` or Explorer in WSL.
- Text is copied with `pbcopy`, `wl-copy`, `xclip` or `xsel`, or PowerShell in WSL. Without one, the tool tells you which file to copy from.
- The milestone job is scheduled with launchd on macOS and a systemd user timer on Linux. Without systemd (some WSL setups), run `pnpm release <version> milestone` after the vote ends; otherwise release day does it.

```
pnpm install
pnpm release 10.0.0-beta.1                   # from main
pnpm release 9.5.1 --branch v9.x_maintenance # from a maintenance branch
pnpm release 10.0.0-beta.1 status            # what's done and what's next
pnpm release 10.0.0-beta.1 --dry-run         # show every command without changing anything
```

**When the vote starts**, it:
- checks your tools, your GitHub login, SSH key, Sonatype Central token, GPG key and npm setup, so an expired one turns up three days early
- switches to the Java version generator-jhipster recommends (21 today) if you're on another one, using SDKMAN's or macOS's installed JDKs, and asks before continuing if it's behind the latest release of that version, which has the latest security fixes
- checks that you have the other clones release day needs (jhipster.github.io, documentation-archive, jhipster-automated-samples and, when they're part of the release, jhipster-bom and jhipster-online), and says how to get a missing one
- checks that your local branch has no commits that aren't on GitHub, since those would be released without review (the tool's own "Prepare for X release" commit is the exception)
- drafts the VOTE email and opens the jhipster-dev group, with the body on your clipboard; you send it and paste the thread link
- drafts the release notes, the jhipster.tech post and the announcements for you to review
- puts the notes in the GitHub draft release and opens the jhipster.github.io PR

**When the vote ends**, a background job assigns the release's issues and pull requests to its milestone. That can take 20 minutes for a large release.

**On release day**, it:
- shows you any changes reviewers made to the draft release or the jhipster.github.io PR, so you can copy them into your drafts before they're published
- releases jhipster-bom if it needs a new version, since the vote covers it too, waits until it's on Maven Central, and publishes its GitHub release from Release Drafter's draft or GitHub's generated notes, for you to edit first
- if the branch still uses react-jhipster and it has a release PR open, asks whether to merge that PR, which publishes it to npm; react-jhipster is usually released on its own, but generated apps may need what's on its main
- commits "Prepare for X release", which switches to the released jhipster-bom and to react-jhipster from npm, then tags the release and publishes it to npm; both commits go out with the tag
- builds the jhipster.tech post, the documentation archive and the sample apps in the background; it replaces the `samples` folder next to your clones, and stops before releasing if that has anything that isn't on GitHub
- publishes the GitHub release, then closes the release issue and the milestone
- pushes "Prepare for next release" straight to the branch, so CI builds jhipster-bom from source again and it's open for contributions
- opens X, Bluesky and LinkedIn with the posts filled in, for you to post
- drafts the reply to the VOTE thread for you to send, and opens Open Collective for your invoice
- for a final release that's npm's `latest`, waits for the jhipster/jhipster Docker image, then pushes "Upgrade to JHipster X" to JHipster Online (the image, plus its next version in package.json and pom.xml), tags it and publishes its GitHub release, which deploys start.jhipster.tech
- waits until npm, the GitHub release, the site, the archive, the samples and start.jhipster.tech are all live, checking every minute for up to 2 hours

Your part is meant to take about 10 minutes, plus the wait for npm's validation and the Pages deploys at the end.

Once the release issue exists, the tool posts a checklist on it of the release's milestones (tagged, published to npm, announced and so on), and edits that same comment as they start and finish, linking to what each one produced (the VOTE thread, the release notes PR, the tag, the npm version, the GitHub release, the "Prepare for next release" commit, the site, the archive, the samples and the posts) so anyone can check it, ending with "Published!" at the bottom. An item that has to go live, like the npm version or the site, shows as pending until the final checks see it live. Until every item is checked, a note shows the time of the last update in Mountain time and UTC; set `JHIPSTER_RELEASE_TIMEZONE` to an IANA time zone such as `Europe/Paris` if you release from somewhere else. A dry run writes it to `progress.md` in the drafts folder instead.

The tool stops before every change for your approval. It saves its progress in `~/.jhipster-release/<version>.json`, so after a failure, a Ctrl+C or a restart, you run the same command to continue. If a step stops or fails while background builds are running, the tool waits for them before it exits; press Ctrl+C to stop them too. Builds that hadn't finished start again, and the final checks pick up where they were. To run only the final checks, use `pnpm release <version> verify`, which also updates the checklist on the release issue. You can skip react-jhipster, "Prepare for next release" and JHipster Online, and the checklist leaves out the last two when you do. Drafts and a timed log of each run go in `~/Desktop/jhipster-release-<version>`, or `~/jhipster-release-<version>` when there's no Desktop folder.

Publishing to npm uses GitHub Actions trusted publishing (`.github/workflows/publish.yml` in generator-jhipster). Until that's set up, add `--publish local` to publish from your machine with a one-time password.

Run `pnpm install` once, then `pnpm test` for the tests, `pnpm typecheck` for TypeScript errors and `pnpm lint` for ESLint. CI runs all three. `pnpm-workspace.yaml` turns on pnpm's supply-chain protections: it won't install a version that's less than 48 hours old or that was published with weaker evidence than the one before, and it won't run dependencies' install scripts. Dependabot keeps the dependencies up to date, and Renovate updates the pnpm version in `package.json`, which Dependabot can't. Both wait 48 hours after a release.

## Roles for Releases

### jhipster-bom

To prepare locally the release:

```
ansible-playbook -v playbooks/jhipster-bom-prepare.yml
```

To publish the release:

```
ansible-playbook -v playbooks/jhipster-bom-release.yml
```


### react-jhipster

To prepare locally the release:

```
ansible-playbook -v playbooks/react-jhipster-prepare.yml
```

To publish the release:

```
ansible-playbook -v playbooks/react-jhipster-release.yml
```


### generator-jhipster

To prepare locally the release:

```
ansible-playbook -v playbooks/generator-jhipster-prepare.yml
```

To publish the release:

```
ansible-playbook -v playbooks/generator-jhipster-release.yml
```

The prepare playbook asks which branch to release from (`main` by default), checks it out and rebases it on `upstream`. The release playbook pushes the branch that is checked out, so run it right after the prepare playbook.

The release playbook also asks for the npm dist-tag to publish to. Leave it empty to publish as `latest`. npm 11 refuses to apply `latest` to a prerelease, or to a version lower than the highest one published, so:

- publish a beta to `beta`
- publish a maintenance release to a tag like `v9-lts` once a higher major version is out (until then, `latest` is fine)

To release 9.5.0 from the maintenance branch:

```
ansible-playbook -v playbooks/generator-jhipster-prepare.yml -e "release_type=9.5.0 branch=v9.x_maintenance"
ansible-playbook -v playbooks/generator-jhipster-release.yml -e "release_version=v9.5.0"
```

To release a beta:

```
ansible-playbook -v playbooks/generator-jhipster-prepare.yml -e "release_type=10.0.0-beta.1"
ansible-playbook -v playbooks/generator-jhipster-release.yml -e "release_version=v10.0.0-beta.1 npm_tag=beta"
```

### documentation-archive

To prepare locally the release:

```
ansible-playbook -v playbooks/documentation-archive-prepare.yml
```

To publish the release:

```
ansible-playbook -v playbooks/documentation-archive-release.yml
```


### jhipster-control-center

To prepare locally the release:

```
ansible-playbook -v playbooks/jhcc-prepare.yml
```

To publish the release:

```
ansible-playbook -v playbooks/jhcc-release.yml
```
