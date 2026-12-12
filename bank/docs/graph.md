# The graph: relations, provenance and health

TensorBank's records are linked to each other. This page covers the rules every link keeps, how each link records who
asserted it, and the Graph health checks in Operations.

## Relation registry

Every kind of link is declared once, in `apps/server/src/relations.ts` (`RELATIONS`). Each new link is checked against
it (`records.ts addEdge`); a link it refuses is never stored, and the change that asked for it is rolled back.

| Relation       | Reads as                     | Direction | May loop back | Bounds who may read | Starts from     |
| -------------- | ---------------------------- | --------- | ------------- | ------------------- | --------------- |
| `derived_from` | derived from / summarized in | one way   | no            | yes                 | a result only   |
| `cites`        | cites / cited by             | one way   | yes           | yes                 | any record      |
| `relates_to`   | related to                   | symmetric | yes           | no                  | any record      |
| `supersedes`   | supersedes / superseded by   | one way   | no            | no                  | any record      |
| `contradicts`  | contradicts                  | symmetric | yes           | no                  | any record      |

Also: a record never links to itself; both records must exist; a symmetric link is stored once (A–B and B–A are the
same link); a link that bounds nothing is refused to or from a record being deleted. Links that bound who may read a
record (`derived_from`, `cites`) are never dropped for a record's state, since that would widen who may read it. The
database refuses an unknown relation or a self-link on its own (trigger `edges_registry`), so nothing gets around the
check.

The registry is served to the admin GUI at `GET /api/graph/relations`.

## Provenance

Each link records who asserted it (`edges.origin`):

| Origin   | Meaning                                                         | Basis given to apps |
| -------- | --------------------------------------------------------------- | ------------------- |
| `owner`  | You made it, or accepted a bot's or app's proposal               | confirmed           |
| `system` | TensorBank's own record (a result's inputs, a digest replacing the last) | confirmed  |
| `source` | The record's own text names the other record                     | stated              |
| `ai`     | TensorBank's AI work, or an owner app saving a memory, inferred it | inferred          |
| `agent`  | A bot inferred it                                                | inferred            |

Links also keep the app or bot that stated or proposed them (`principal_id`), how sure it said it was (`confidence`,
0 to 1, if it said) and why (`evidence`, its words, at most 500 characters, refused if it holds a credential). Bots can
give both when they propose a related record (`tensorbank_propose_metadata`, per related record: `confidence`, `why`).

Apps and bots see each link's `asserted_by`, `basis` and `confidence` in a fetch's `links`, and context packs list a
few links per record (the weightiest first: contradicts, supersedes, related, derived, cites) with the same basis, for
example `contradicts [rec_…] (confirmed)` or `related to [rec_…] (inferred by a bot, not confirmed)`. Why a link was
asserted is shown to you only (it is in the asserter's words, which may draw on records a reader can't see).

In the record panel each link carries a small badge (you, TensorBank, in text, AI, or the bot's name); hover it for how
sure and why.

Links from before provenance (schema 147) were given their likeliest origin: a result's inputs and TensorBank's own
replacements are `system`; a proposal you accepted is `owner`; a saved memory's links are its app's or bot's; a
result's citations are its writer's; other citations are `source`.

When a record is deleted, links to it that bound nothing go, and why any link to it was asserted is forgotten.

## Seeing the graph

The Graph screen draws records as stars and links as threads. As the bank grows it stays readable:

- **Fine threads.** Threads are hairlines that barely thicken as you zoom in, with a faint, tight glow. Where many
  pile up (zoomed out over a dense constellation) each one fades, as the stars' glow does.
- **Threads appear with zoom.** At the fitted zoom about 1,600 threads show, the most important first: confirmed links,
  then links a record's text states, then inferred ones (a contradiction or replacement ahead of other links), then the
  strongest similarity; a thread between constellations or important records a little ahead of its peers. More appear
  as you zoom in (the count grows with the square of the zoom). The threads of the record under the pointer or selected
  always show.
- **How each link was asserted.** Confirmed links (yours or TensorBank's own) are solid; links a record's text states
  are solid and a little fainter; links AI work or a bot inferred are dotted and fainter; replacements are dashed;
  contradictions are warm whatever the records' colours. The legend shows each.
- **Labels by zoom.** From afar, project names and topics; titles come in as you zoom in, faint at first; topic labels
  give way to titles once you are in close.
- **Neighbourhood.** With a record selected, the card's All / 1 step / 2 steps (or N) shows only that record and what
  it connects to, one or two steps out, along the kinds of connection shown; everything else becomes a faint speck. Esc
  goes back to everything.
- **Kinds of connection.** Similar toggles similarity threads; Links opens a menu of each relation (derived from, cites,
  related, supersedes, contradicts) and whether links inferred by AI or a bot show. The choice is kept in this browser.
- **Saved views.** Views keeps named views (up to 24, on the server, so every browser you sign in from has them): the
  project and fixture filter, the kinds of connection, a neighbourhood and the camera. Pick one to return to it.

## Graph health

Operations → Graph health checks the graph each time you open it (`GET /api/graph/health`; demo records only with
"Include demo records"). Each finding has a fix in one click, or Dismiss (it's fine as it is; Show them again brings
every dismissed finding back).

- **Contradictions**: records linked as contradicting, both still current. Keep first or Keep second (the other is
  marked superseded by it), or Both stand. AI conflict reports waiting in Review are counted with a link there.
- **Likely duplicate names**: people and organizations whose names differ by little (an initial or short form of the first
  name with the same last name, one letter, spacing) and projects whose names differ only in spacing or punctuation, or
  by one letter. Merge folds the second into the first (more mentions or records); a project merge is refused, with the
  reason, where a source rule, an app's limits or a bot's policy treats the two differently. Records that say the same
  thing are another check (**Review → Duplicates**): the section counts them, with a link, so the two numbers aren't
  read as disagreeing.
- **Stale topics**: a topic whose summary has been out of date for a week (Write a new summary queues one from its
  current records ChatGPT may read), or one left with fewer than two current records (Remove topic; its records and
  any summary stay).
- **Circles**: replacements or derivations that lead back to where they started (from before the registry). A
  replacement circle hides every record in it: Remove newest link breaks it, and the record that link replaced is
  current again if nothing else replaces it. A derivation circle stays (who may read depends on it).
- **Links the registry doesn't allow**: from before it (a self-link, an unknown relation, a derivation from a source).
  Remove where the link bounds nothing; otherwise it stays.
- **Unlinked records**: current records over a day old with no links, no neighbours in meaning and no topic. Archive,
  or dismiss.

Every fix is recorded in Activity (`graph.health_fix`).
