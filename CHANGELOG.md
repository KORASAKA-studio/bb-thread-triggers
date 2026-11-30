# Changelog

## Unreleased

- Compare idle reviews with a SQLite snapshot taken when the parent becomes active. Dry runs explain unchanged work and missing snapshots.
- Inherit the parent's sidebar section or select a section by ID or name with `run.section`.
- Require HTTPS for authenticated webhooks outside loopback. Validate and compile changed-file globs when loading rules.
- Deduplicate failures without a diff by failed request ID. Continue evaluating rules when model or output reads fail.
- Prefer the exact environment directory when selecting a project source. Stop history writes after disposal.
- Install locked dependencies before installing a local checkout.

## 0.1.0

- Added project and global rules for idle, failed and waiting threads.
- Added changed-file matching, templated reviewer prompts, visible child threads and webhooks.
- Added SQLite delivery history, revision-based deduplication and loop protection.
- Added rule inspection, validation and dry runs, an authoring skill and three review examples.
