# Access: who read what

**Access** (sidebar) shows what every app and bot searched for and read over the last 7, 30 or 90
days, with anything unusual: refusals, spikes, sensitive reads.

## What was provided

**What was provided** on a connection lists its calls for the last 90 days, newest first. Each call
is a search, a fetch or a context pack, with its query or task (credentials redacted) and the records
it returned, in order. Each record shows its source, its review state and whether the connection may
still read it.

This is what TensorBank gave the agent, not what its answer used. TensorBank can't see what a model
did with what it read; a record listed here may have been ignored.

From each record:

- **Open it** (its title) to correct it. Summaries and briefs built on it are marked out of date.
- **Stop sharing** adds a deny rule for that record. For a bot it goes in its policy (Agents); for one
  of your apps it goes in its limits (Connections). The connection can't read the record again, or
  anything built on it. Remove the rule there to share it again.
- To narrow what a connection reads more broadly (a project, a tag, a source), change its policy under
  Agents or its limits under Connections.

A deleted record leaves the calls it was in without it, and a query that quoted it loses its words,
as in the audit log.
