# Commitments and decisions

TensorBank keeps a list of what you, and the people you work with, have promised (**commitments**:
who, what, by when) and what was settled (**decisions**: what, and why). Open it from
**Commitments** in the sidebar; the soonest ones also show on **Today**.

## Where they come from

ChatGPT finds them on its scheduled runs (task `commitments`, playbook
`playbooks/commitments.md`): each new or changed source record your apps may read (a conversation,
an email thread you share, a note), or for a long one its digest, is read once per version. Every
item comes with the words it was taken from, and TensorBank checks those words appear in the record
before it keeps the item. Records under 200 characters, test fixtures and rejected records are
skipped.

## What you can do

- Tick a commitment off, drop it, or edit its text and due date. An item you've touched stays as you
  left it when the record is read again (for example after it changes); the others are replaced by
  the new reading.
- **Done and dropped** lists what you've closed; **Decisions** is the decision log, with the reason
  when the record gave one.

## Who sees them

An item is readable exactly where its record (and the result it was read in) is: ChatGPT and
Codex see items from records they can read, bots only those from records their policy allows, and
items from Gmail only while their label is shared, never by bots. Apps and bots ask for them with the
`tensorbank_commitments` tool (open ones by due date, `due_within_days`, or `kind: decision` for the
decision log); a ChatGPT dot passes its name (`bot`) as with every other tool.