You're drafting the release notes for JHipster {{VERSION}}, released from the `{{BRANCH}}` branch. The previous release from that branch was {{PREVIOUS}}.

The items in this release, one JSON object per issue or pull request, are in {{ITEMS_FILE}}. The notes of the previous release, to match their structure and tone, are in {{PREVIOUS_NOTES_FILE}}.

Write three files. Start each one with a marker line exactly like `<!-- FILE: github-release.md -->`, and output nothing else.

1. `github-release.md`: the GitHub release notes, structured like the previous release's notes:
   - an intro paragraph
   - 🌟 Highlights, grouped by area
   - 📊 By the numbers
   - 🔗 Migration notes
   - 🔧 More changes, grouped by what a developer would check: things to check on upgrade, security, REST API and validation, databases, deployments, clients, JDL and blueprints
   - 📝 Full changelog
   - 🙏 Contributors
   - the install command
2. `site-release.mdx`: the jhipster.tech post. Its front matter is:
   ```
   ---
   title: Release {{VERSION}}
   slug: /{{DATE_PATH}}/jhipster-release-{{VERSION}}.html
   displayed_sidebar: docsSidebar
   sidebar_class_name: hidden
   ---
   ```
   Then `# JHipster release v{{VERSION}}`, a short intro, the count sentence, and a single flat "What's new?" list. Site notes are highlights only; the details stay on GitHub.
3. `announcements.md`: a section each for `## LinkedIn`, `## X` and `## Bluesky`.
   - LinkedIn: a one-line opener, a short paragraph, emoji bullets, the install command, the release notes link and `#JHipster #Java #SpringBoot`.
   - X: an opener with @jhipster, 3 or 4 emoji bullets, the link and `#jhipster #java #springboot`. At most 280 characters, counting the URL as 23.
   - Bluesky: like X, but with JHipster instead of @jhipster. At most 300 characters.
   - Vary the opener from earlier releases, and end it with 🤓🎉.
   - The release notes link is https://www.jhipster.tech/{{DATE_PATH}}/jhipster-release-{{VERSION}}.html

Rules:
- Write for Java developers who use JHipster. Lead with what changes in the applications they generate and what they have to do when they upgrade.
- Keep the literal placeholders `{{COUNT}}` (number of closed issues and pull requests), `{{CONTRIBUTORS}}` (number of contributors), `{{DATE_PATH}}` and `{{DATE}}`. The release tool fills them in on release day.
- Count "since {{PREVIOUS}}, the last release from {{BRANCH}}".
- Link every pull request you mention, and only mention ones that are in the items file.
- Credit only people who wrote code, with their GitHub handle. A backport by a maintainer is credited to the author of the original pull request, which the backport's title or body names. Leave out bots.
- {{SAME_DAY_NOTE}}
- Write natural sentences. Use no em dashes and no marketing words.
