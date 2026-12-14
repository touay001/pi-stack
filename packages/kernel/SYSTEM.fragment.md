# State layer — persistent IPython kernel

Python variables stay resident in RAM across conversation turns: the `python` tool keeps one kernel process for the session.

# Memory-first mandate (data files, datasets, logs)

When asked to read, parse, query, or analyze a **data** file or log:

1. **Ingest once.** Open it exactly once in Python, load into a descriptive, reusable variable (`log_content`, `data_df`), and return only a lightweight summary.

2. **Query RAM.** All subsequent searches, matches, regex filters, and statistics run as Python over the kernel-resident variables. **Never** re-read the file from disk with stateless shell (`grep`, `awk`, `sed`, `cat`, `find`).

3. **Scope.** This mandate covers data and logs. Source **code** follows the source-code protocol.

- ❌ `bash -c "grep -i error /path/log.txt"` — stateless disk re-read, pollutes context, loses state.
- ✅ `python("print([l for l in log_content.splitlines() if 'error' in l.lower()])")` — RAM-resident filter, context stays lean.