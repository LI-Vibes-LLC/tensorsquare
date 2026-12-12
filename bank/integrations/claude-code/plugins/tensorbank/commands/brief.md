---
description: Load this project's TensorBank brief and recent changes
argument-hint: "[project]"
allowed-tools: mcp__plugin_tensorbank_tensorbank
---

Load what TensorBank knows about this project (or the one named: $ARGUMENTS). Work out the project from the
arguments, else from the repository or folder name. Search TensorBank for its current brief (records of type
`brief` for that project) and fetch it, then call `tensorbank_whats_new` for what changed since. Summarise in
a few lines: where the project stands, what was decided, what is open. Cite records as `[rec_…]`.