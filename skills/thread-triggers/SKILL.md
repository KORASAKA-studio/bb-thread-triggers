---
name: thread-triggers
description: Write and preview bb Thread Triggers rules for automatic review threads and webhooks.
---

# Write a trigger

Create `.bb/thread-triggers.yml` in the project's registered source directory. Keep reusable prompts alongside the file. Choose a unique name and one or more of `thread.idle`, `thread.failed`, and `interaction.pending`.

```yaml
version: 1
rules:
  - name: migration-review
    on: thread.idle
    when:
      changed: ["**/migrations/**", "!**/*.md"]
      codeChanged: true
    run:
      provider: codex
      model: gpt-6.2-sol
      reasoning: medium
      skipIfSameModel: true
      prompt: "Do not modify files or commit. Review these migrations for data loss and rollback safety. {{changedFiles}}"
```

Use `run.promptFile` in place of `run.prompt` for longer instructions. Paths resolve from the defining file. Add a `webhook` with an HTTP(S) `url` for a POST. Set `secretSetting: webhookSecret` only for a trusted endpoint and configure the token in plugin settings.

Run `bb thread-triggers validate --project <id>` and inspect `bb thread-triggers rules --project <id>`. Use `bb thread-triggers check <threadId> --event thread.idle` to preview matching and the actual prompt. Inspect previous delivery attempts with `bb thread-triggers history --limit 10`.

Project rules override same-name global rules. Set `enabled: false` for a project-specific opt-out. Children are skipped by default. Use `topLevelOnly: false` to include children of other agents. This plugin always ignores its own reviewers. See the README for all variables, fields and security considerations.
