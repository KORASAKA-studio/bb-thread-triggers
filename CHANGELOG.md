# Changelog

## Unreleased

- Capture per-path idle baselines before provider dispatch with a two-second budget. Idle globs and prompts use the path delta, including restored files. Dry runs and logs explain full-diff fallback.
- Inherit the parent's sidebar section or select a section by ID or name with `run.section`.
- Require HTTPS for authenticated webhooks outside loopback. Validate and compile changed-file globs when loading rules.
- Evaluate each failed request from the turn failure event and correlate error details to that failure. Continue evaluating rules when model or output reads fail.
- Prefer the exact environment directory when selecting a project source. Recognize both Windows UNC path spellings and report invalid glob ranges during validation. Stop history writes after disposal.
- Install locked dependencies before installing a local checkout.

## 0.1.0

- Added project and global rules for idle, failed and waiting threads.
- Added changed-file matching, templated reviewer prompts, visible child threads and webhooks.
- Added SQLite delivery history, revision-based deduplication and loop protection.
- Added rule inspection, validation and dry runs, an authoring skill and three review examples.
