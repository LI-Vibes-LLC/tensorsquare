---
description: Answer a question from what TensorBank holds, with citations
argument-hint: "<question>"
allowed-tools: mcp__plugin_tensorbank_tensorbank
---

Answer from TensorBank: $ARGUMENTS

Search with `search` (try the key terms and, if few results come back, a rephrasing), fetch the
most relevant records with `fetch`, and answer only from what they say. Cite each claim inline as
`[rec_…]`. Say plainly what TensorBank doesn't hold rather than filling gaps.