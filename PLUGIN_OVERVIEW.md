Give a database migration a query review or a UI change an accessibility review as soon as the authoring thread finishes. Thread Triggers by Korasaka opens each reviewer as a visible child in the parent's environment. A rule can also send a webhook when a thread fails or needs input.

## Configure and preview a review

Choose the reviewer’s provider, model and prompt in a project or global rules file. Use path globs to select relevant changes. Run `bb thread-triggers validate` to check the file, `bb thread-triggers check <threadId>` to preview a decision and its prompt, and `bb thread-triggers history` to inspect deliveries.

## Requirements

Use bb 0.50.1 through 0.51.x. Change-based rules use the built-in Git plugin. Child threads use your configured provider account, permissions and model allowance. Webhooks require an endpoint you trust.

## Name and trademarks

The code is available under the MIT License. Korasaka and Thread Triggers are names of Korasaka. Forks and modified versions must use a different name and must not claim official status or Korasaka authorship or endorsement. Attribution such as “based on Thread Triggers by Korasaka” is welcome.
