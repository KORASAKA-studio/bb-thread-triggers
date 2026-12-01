# Changelog

## Unreleased

- Add `match` for case-insensitive literal matching against the full latest assistant message and `when.threads` for exact triggering-thread IDs.
- Deliver idle actions when a clean checkout's resolved turn ID differs from the pending turn saved before a restart.
- Correlate a pending interaction with the next idle evaluation by full diff when either turn ID is unavailable. Repeated notifications share one delivery, and the correlation expires across turns so a later restoration can trigger again.

- Correlate completed top-level turns with their own start events. Baseline-mode claims use the turn ID and per-path delta for both pending and idle notifications.
- Prefer the failed request's rejection message for pre-turn failures. Keep raw validation details in CLI diagnostics and use fixed reasons in plugin logs.
- Document installation from the checkout root and add a marketplace overview.

- Removed the message admission hook. Capture first-turn baselines asynchronously on thread creation and roll them forward after idle or failure, even when no rule fires.
- Compare capture times with turn start times. Logs and dry runs report either a per-path delta or the reason for full-diff fallback.
- Use one path-and-revision fingerprint across idle and pending events. Look up pre-turn rejection messages by failed request ID.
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
