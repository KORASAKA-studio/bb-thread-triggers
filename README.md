# Thread Triggers

Thread Triggers by Korasaka starts a visible child thread, sends a webhook, or does both when a bb thread finishes, fails or waits for input. Use a different model to review the author's changes, route migrations to a database reviewer, or send a failure notification to a service. Each matching rule acts independently.

## Install

From the root of the local checkout, run:

```powershell
npm ci
bb plugin install .
```

Or install from GitHub:

```text
bb plugin install git:https://github.com/KORASAKA-studio/bb-thread-triggers.git@main --yes
```

This checkout supports bb 0.50.1 through 0.51.x and uses SDK 0.6.216 for type checking. The plugin reads files on their bb host and uses the built-in Git plugin for diffs. Its runtime requires no shell or Git command-line scripts.

## First rule

Save this as `.bb/thread-triggers.yml` in the project's registered source directory. Choose a provider and model available in your bb installation.

```yaml
version: 1
rules:
  - name: migration-review
    on: thread.idle
    when:
      changed: ["**/migrations/**", "**/*.sql"]
      codeChanged: true
    run:
      title: "Migration review: {{thread.title}}"
      prompt: |
        Do not modify files or commit. Check these changes for data loss,
        missing indexes and rollback safety. Report findings with file and line.
        {{changedFiles}}
      provider: codex
      model: gpt-6.2-sol
      reasoning: medium
      skipIfSameModel: true
```

Run `bb thread-triggers validate --project <id>` and preview the result with `bb thread-triggers check <threadId>`. After a matching event, the child appears under the parent and reuses its environment. Parent notifications are off.

For the full example, copy the example rules file and its adjacent `skills/` directory together into your project's `.bb/`. The three rules cover general code changes outside docs, database changes, and UI changes. A migration can trigger both the general and database reviewers. Each prompt requests read-only review and a list of findings followed by “Checked / Not checked”. [Example rules](examples/thread-triggers.yml) · [Reviewer prompts](examples/skills)

## Rule files

The plugin reads `globalRulesPath` from plugin settings. The default is `~/.bb/thread-triggers.yml`, with `~` resolved on the environment host. Use an absolute path or a home-relative path. The project file is the first existing `.bb/thread-triggers.yml`, `.yaml` or `.json` (same basename, in that order). Project lookups first match the environment's host and directory to a registered source. Otherwise they prefer a source on that host, then the default project source. Prompts and rules use UTF-8.

Both scopes apply. A valid project rule replaces the entire global rule with the same name. To opt out locally, override the global rule with a valid disabled rule. Each file must contain `version: 1` and a `rules` array. A malformed document produces a file error. A malformed rule produces a diagnostic with its source and position while other valid rules remain effective. Within a file, the first valid occurrence of a name wins.

| Field | Meaning |
| --- | --- |
| `name` | Required unique rule ID within the file. Used for overrides, history and dedupe. |
| `enabled` | Defaults to true. False disables all actions for this rule. |
| `on` | Required event or nonempty event list. Use `thread.idle`, `thread.failed` or `interaction.pending`. |
| `match` | Optional nonempty string or nonempty list of nonempty strings. Any case-insensitive literal substring match in the full latest assistant message of the triggering thread passes. A missing message fails this filter. Omit `match` to allow any assistant output. |
| `topLevelOnly` | Defaults to true. Set false to include threads with parents. This plugin's own children are always skipped, by origin or plugin metadata. |
| `when` | Optional filters. All specified conditions must pass along with `match`, if present. |
| `when.projects` | List of project IDs or names. An exact match with any entry passes. |
| `when.threads` | Nonempty list of exact, case-sensitive IDs of threads that may trigger the rule. Use the ID of the thread being evaluated, which becomes the parent of any reviewer it spawns. |
| `when.title` | JavaScript regular expression string for the parent title, including its fallback title. |
| `when.providers` | List of allowed parent provider IDs. |
| `when.changed` | List of picomatch globs over repository-relative paths. At least one file must match an inclusion and survive every exclusion (`!pattern`). With exclusions alone, inclusion defaults to all files. Use slash-separated patterns. Dotfiles participate. The loader compiles each pattern and reports invalid or empty patterns, including a bare `!`. |
| `when.codeChanged` | True requires a nonempty file list after filtering. On idle, this list comes from the turn delta when available. |
| `when.base` | Merge-base branch override. Defaults to the workspace's default branch from the Git plugin. |
| `run` | Child thread action. Specify this, `webhook`, or both. |
| `run.title` | Title template. Default is `{{rule.name}}: {{thread.title}}`. |
| `run.prompt` | Inline prompt template. Supply exactly one of `prompt` and `promptFile`. |
| `run.promptFile` | Prompt template file, absolute or relative to the directory of the defining rule file. |
| `run.provider`, `run.model` | Required provider ID and model ID for the child. |
| `run.section` | Optional sidebar section ID or exact name. By default the child inherits the parent's section, including an unsectioned parent. IDs take precedence. An unknown or ambiguous name skips the child and leaves any webhook eligible. |
| `run.reasoning` | Optional provider-supported reasoning level, such as `medium`. |
| `run.permissionMode` | Optional bb mode, one of `auto`, `accept-edits` or `full`. Omitted options use bb defaults. |
| `run.skipIfSameModel` | Defaults to false. True skips the whole rule when both provider and model match the parent's execution options. An unavailable model counts as different. The log and dry run explain that decision. |
| `webhook.url` | HTTP(S) endpoint for a JSON POST with the template variables as flat string fields. |
| `webhook.secretSetting` | Optional. Set to `webhookSecret` to send the plugin secret setting as a Bearer token. Requires HTTPS, with HTTP allowed only for localhost, 127.0.0.1 or [::1]. Validation rejects insecure destinations. A missing requested token fails delivery. |

A webhook-only failure rule fits in a few lines:

```yaml
version: 1
rules:
  - name: report-failure
    on: thread.failed
    webhook:
      url: https://example.org/events
      secretSetting: webhookSecret
```

## Template variables

Use `{{name}}` in prompts and titles. Spaces inside the braces are optional. Unknown names expand to an empty string. Substitution happens once.

| Variable | Value |
| --- | --- |
| `thread.id`, `thread.title` | Parent ID and display title. |
| `thread.provider`, `thread.model` | Parent provider ID and resolved model. |
| `project.id`, `project.name` | Parent project ID and name. |
| `event`, `rule.name` | Triggering event and effective rule name. |
| `changedFiles` | Matching paths from the correlated turn delta for idle and pending events, or from the full comparison for failures and fallback mode. Each path appears on one line as `path (+a -d)`. |
| `changedCount` | Number of matching files. |
| `diffStat` | Git's short summary for the full comparison. |
| `baseRef` | Resolved merge-base reference or selected branch. |
| `outputTail` | Last 4,000 UTF-16 code units of the parent's last assistant output, empty if the output read fails. |
| `error` | For a failure, the provider error classification, code and HTTP status when supplied, or an error message scoped to the failed provider turn. For a rejection before the provider turn starts, the matching request's rejection message takes precedence. The provider classification supplies the fallback. Empty when correlation is unavailable. |

When a prompt uses neither `changedFiles` nor `outputTail`, a footer supplies the parent ID and up to 20 matching paths. Use `{{changedFiles}}` explicitly for the complete list.

## CLI

| Command | Result |
| --- | --- |
| `bb thread-triggers rules [--project <id>] [--json]` | Effective rule names, source paths and enabled flags. JSON also includes events. |
| `bb thread-triggers validate [--project <id>]` | Parses both scopes, reports detailed rule errors and returns a nonzero exit code on invalid configuration. Plugin validation logs use the rule index, field and a fixed reason. |
| `bb thread-triggers check <threadId> [--event thread.idle]` | Evaluates current rules against the thread and current diff, explains decisions and prints the prompt for each eligible child. Reads history to explain duplicates. No actions or history writes. |
| `bb thread-triggers history [--limit N] [--json]` | Newest attempts first, with UTC time, rule, parent ID, child ID, spawn status and webhook status. Default limit is 30. |

Without `--project`, rules and validate use the CLI's project context when available. Outside a project they inspect global rules on the primary host.

## Delivery and limitations

- Git's `all` comparison includes committed branch changes since the merge base, uncommitted changes and untracked files. It describes the shared environment at evaluation time. Other threads can change that environment.
- Thread Triggers subscribes to lifecycle notifications. Message admission runs independently of the plugin. For projects with an enabled changed-file condition, `thread.created` starts an asynchronous first-turn capture. Idle and failure evaluations save the observed per-path revisions and change kinds for the next turn, including when every rule skips. SQLite keeps the two most recent captures per thread, environment and comparison base.
- The capture time is when the Git read returns. At idle, the plugin pairs the newest top-level `turn/completed` with its own `turn/started` by provider turn ID. Pending interactions use the start for their supplied turn ID. Only a capture strictly before that start qualifies. A missing or late capture, an unknown start time, or a restart without a qualifying capture uses the full current diff. Both the log and `check` explain the selected mode.
- With a timely baseline, globs and prompts use paths that entered or left the diff, changed revision, or changed kind. An existing SQL change and a new CSS edit therefore trigger only the CSS reviewer when each reviewer filters its own file type. Line counts describe the current Git comparison. A path restored to its base state appears with `(+0 -0)`.
- Edits made by a user or another thread in the same checkout between turns are attributed to the next turn. Concurrent edits can also appear in its delta. Use separate Git worktrees for isolation.
- Git-dependent filters skip non-Git environments, unavailable comparisons and truncated file lists. The log and dry run explain the skip. Rules without those filters can act with empty diff context.
- SQLite reserves each rule, parent ID and fingerprint before taking action. With a qualifying baseline, idle and pending events key the claim by the provider turn ID and the sorted paths and revisions in its delta. An unchanged delta fires once within a turn. Restoring a path in a later turn can fire again. Full-diff fallback fingerprints the full comparison. Empty comparisons use the interaction turn ID or latest recorded turn. Failure rules consume the single `turn.failed` notification and deduplicate by its request ID even on dirty trees. Separate failed requests can each trigger the same rule.
- A claim covers both actions and all subscribed event types. A later edit can produce another review. Repeated events, failed deliveries and process restarts preserve the claim. An interrupted dispatch may leave a pending history entry. There is no automatic retry. A webhook times out after ten seconds and redirects are never followed.
- Model IDs, reasoning levels and permissions depend on the selected provider. A child requires a reusable parent environment. A dry run previews the current state and cannot reconstruct a historical diff.

## Security

Reviewers run with the same permissions as any bb thread using that provider and permission mode. The example prompts instruct reviewers to leave files and commits untouched. Enforce read-only access in the execution environment when a hard boundary is required.

Treat project rules, global rules and prompt files as trusted automation. Anyone who can edit them can select a model, read a prompt file accessible on that host, and direct webhook traffic. An endpoint receives thread output, changed paths and failure details. A rule that names `webhookSecret` can send that token to its chosen URL. Only configure a token when you trust every participating project and its rule authors. Use HTTPS and a dedicated, narrowly scoped token. Store the token in plugin settings. History records delivery status and IDs. The plugin does not log tokens, request headers, webhook URLs or response bodies.

## Development

Use Node.js 24 and the matching bb installation. From the checkout, run:

```text
npm ci
bb plugin types .
npm test
npm run typecheck
bb plugin build .
```

The pure rule, match and template tests run without bb. Integration tests exercise the registered event and CLI handlers with a mocked SDK and an in-memory SQLite database.

## Credits

- The Hooks plugin informed event payloads, variable substitution and CLI registration. [bb-plugin-hooks](https://github.com/MacHatter1/bb-plugin-hooks)
- The marketplace review template inspired visible follow-up reviews that reuse the parent's environment and guard against loops. [bb-hooks-marketplace](https://github.com/MacHatter1/bb-hooks-marketplace)
- SlopCop inspired prompt-and-path review rules and the explanatory dry-run command. [SlopCop](https://github.com/SawyerHood/sawyer-plugins/tree/main/plugins/slopcop)

## Name and trademarks

“Korasaka” and “Thread Triggers” are names of Korasaka. You may fork and use the code under the MIT License. Forks and modified versions must use a different name and must not present themselves as official, made by Korasaka, or endorsed by Korasaka. Mentioning the original is fine, for example “based on Thread Triggers by Korasaka”. [Name and trademarks](TRADEMARKS.md) · [MIT License](LICENSE)
