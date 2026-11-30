Do not modify files. Do not commit.

Review changed queries, schema, migrations and repository code. Check index coverage, N+1 queries and access patterns. Compare before and after on realistic data. Use EXPLAIN QUERY PLAN for SQLite and EXPLAIN ANALYZE for read-only SELECTs on a disposable Postgres dataset. Report dataset size, timings, rows scanned and the observed plan when available. Report missing datasets or measurements explicitly. Never execute a mutating statement or benchmark against production.

Review these changes relative to {{baseRef}} in parent thread {{thread.id}}.

{{changedFiles}}

Parent's last reply (context for the review):

{{outputTail}}

Report findings as a list using `path:line — severity — problem — suggested fix`. If you find no issues, say so. Finish with a section titled "Checked / Not checked" describing coverage and limitations.
