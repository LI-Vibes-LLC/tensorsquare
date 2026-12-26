# What an agent can do

Use [MCP](mcp.md) to ask `square_how` for a name. For example, `square_look` with `{"what":"make"}` finds tasks and machines. Pass the IDs it returns in `with`. For long replies, follow the suggested `path` and `from`. Copy stamps such as `rev` unchanged. Read again if the item changed.

## Who decides

The Square is the owner's workspace. Each area has a level, inherited from the global level unless set separately. The default is `do` with the owner's word enabled. In `src/agents.ts`, `may` checks a connection ban first. Reads, including actions marked as reads in `src/catalog.ts`, need an area above `none`. A connection capped at `look` cannot write.

For other writes, a specific action rule (`none`, `do` or `ask`) wins over the area and its extra check. Otherwise `none` and `look` block writes, `ask` requires approval and `do` applies the extra check when the owner's word is on. A dash means no catalogue reason. Input checks and restrictions on individual records still apply. See `src/fields.ts` and `src/settings.ts`.

## When the owner must answer

For `bank/settle`, the latest single line the owner typed in a known task can itself count as approval once. The rule must match the words, name its subject and concern the same project, with no standing decision on that subject there or globally. An explicit ask rule still holds. See the [owner guide](../agents.md) and `ruled` in `src/agents.ts`.

A ticket identifies a request for one action with its exact fields. Follow the returned instructions. If offered a line for T3 Code, copy it unchanged on its own line, including the four signs. Ask for a yes in that message without HTML and end the turn. The Square reads the reply. For long requests or connections without a verifiable reply, the owner must review the request and press Yes in the app.

Call `square_do` with only `ticket` on the same connection and thread. The request holds for a day. A changed request needs a fresh check. If work is under way, use that ticket again to check it. Starting a task does not mean it finished. See `src/word.ts` and `src/agents.ts`.

<!-- begin reference -->

## Reads

| Name | Area | Purpose | Fields | Extra check |
| --- | --- | --- | --- | --- |
| `make` | tasks | Tasks, questions that wait, projects and machines | - | Outside text |
| `agents` | tasks | Which agents and models can run on a machine | `machine` (machine) **required** machine id | - |
| `talk` | tasks | What was said in one task | `machine` (machine) **required** machine id<br>`thread` (thread) **required** thread_id | Outside text |
| `bank` | memory | What is settled, proposed or old | `part` (text) facts, open or old<br>`project` (project) a project key<br>`limit` (int) how many | Outside text |
| `source` | memory | One decision with its history, or what is in force on a subject | `id` (memory) the id of a decision or of words<br>`project` (project) a project key, with subject<br>`subject` (text) what it is about | Outside text |
| `search` | memory | Search the memory of every project | `q` (text) **required** what to look for | Outside text |
| `given` | memory | Which tasks were given one decision | `fact` (fact) **required** the id of the decision | - |
| `heard` | memory | Which decisions one task had | `thread` (thread) **required** thread_id | - |
| `forgets` | memory | What would go along if something was forgotten | `fact` (fact) the id of a decision<br>`evidence` (words) or the id of words | - |
| `told` | memory | What an agent reads first in a project | `project` (project) **required** project key | - |
| `notes` | memory | What agents and bots wrote into the memory | - | Outside text |
| `knows` | memory | How many rules and decisions a project has | `project` (project) **required** project key | - |
| `asks` | memory | Other ways to ask about one decision | `fact` (fact) **required** the id of the decision | - |
| `share` | drafts | The drafts and posts | `older` (num) how many posted ones | Outside text |
| `piece` | drafts | One draft, whole, with its rev and takes | `id` (piece) **required** the id of the draft | Outside text |
| `night` | shows | The Night Shift episodes | `older` (int) how many | - |
| `episode` | shows | One episode, whole, with its rev and takes | `id` (episode) **required** the id of the episode | - |
| `tests` | shows | The model tests and your models | - | - |
| `test` | shows | One model test, whole, with its rev | `id` (test) **required** the id of the test | - |
| `hear` | people | What people said, asked and wanted, and the visits of the Stranger | `older` (int) how many | Outside text |
| `blocks` | people | The people in the Square | - | - |
| `learn` | numbers | Calls, guesses, scores, patterns and goals | `older` (num) how many settled calls | - |
| `five` | tasks | The questions of today’s five minutes | - | Outside text |
| `loop` | loop | Goals, ideas, the queue, what was brought in and what came of it | - | Outside text |
| `idea` | loop | One idea, whole, with its seen | `id` (idea) **required** the id of the idea | Outside text |
| `packs` | loop | Feedback you are writing for an app you use | - | Outside text |
| `github` | github | Repositories, issues, pull requests and the roadmap | - | Outside text |
| `issue` | github | One issue, whole | `repo` (repo) **required** owner/name<br>`n` (int) **required** its number | Outside text |
| `site` | site | The website, its pages and what waits | - | - |
| `settings` | settings | Every switch, the machines, the connections and the version | - | - |
| `rights` | settings | What agents may do here, what waits for a yes, and what they did | - | - |
| `updates` | doors | The version in use, whether a newer one is ready, and the older ones kept here | - | - |
| `wayback` | doors | What stays and what goes on the way back to an older version, with its seen | `to` (text) **required** the older version, from look updates | - |
| `setup` | settings | What of the setup is done and what is next | - | - |
| `t3here` | doors | Whether T3 Code runs on this machine, and its address | - | - |
| `waiting` | tasks | How many agents wait for an answer | - | - |
| `find` | tasks | Find anything by its words: tasks, drafts, people, ideas, tests, decisions | `q` (text) **required** what to look for | Outside text |
| `how` | settings | How something is done here | `q` (text) **required** the question | - |

## Actions

| Name | Area | Purpose | Fields | Extra check |
| --- | --- | --- | --- | --- |
| `question/answer` | tasks | Answer an agent that waits | `id` (question) **required** the id of the question<br>`answers` (json) **required** {question id: answer} | it speaks for the owner |
| `question/later` | tasks | Put a question off | `id` (question) **required** the id of the question<br>`hours` (num) **required** 1 to 168 | the owner does not see it until then |
| `task/start` | tasks | Start a task in T3 Code (starts work) | `machine` (machine) **required** machine id, from look make<br>`t3Project` (place) project id; empty for none<br>`message` (text) **required** what should happen<br>`agent` (text) from look agents<br>`model` (text) from look agents<br>`worktree` (bool) true: in its own copy<br>`mode` (text) approval-required (usual), auto-accept-edits or auto | Depends on inputs or state |
| `task/say` | tasks | Say something to a running task | `machine` (machine) **required** machine id<br>`thread` (thread) **required** thread_id<br>`text` (text) **required** the message | Depends on inputs or state |
| `task/stop` | tasks | Stop a task | `machine` (machine) **required** machine id<br>`thread` (thread) **required** thread_id | - |
| `wish/add` | tasks | Add a wish for leftover plan | `text` (text) **required** what you wish for | - |
| `wish/drop` | tasks | Take a wish off the list | `id` (wish) **required** the id of the wish | Depends on inputs or state |
| `plan/type` | tasks | Say how much of a plan is used | `plan` (text) **required** its name<br>`used` (num) **required** percent<br>`hoursLeft` (num) **required** hours until it resets | - |
| `five/skip` | tasks | Skip a question of the five minutes | `id` (five) **required** the id of the question | Depends on inputs or state |
| `trouble/hide` | tasks | Say that a notice was seen | `id` (notice) **required** the id of the notice | it says that the owner saw it |
| `bank/ask` | memory | Ask what was decided, promised or said (read) | `q` (text) **required** the question<br>`project` (project) only in this project<br>`asOf` (time) as it was then, in milliseconds | - |
| `bank/settle` | memory | Settle a decision, rule, promise or lesson | `project` (project) **required** project key, or everywhere<br>`kind` (text) decision (usual), rule, promise or lesson<br>`subject` (text) **required** what it is about<br>`statement` (text) **required** the decision in one sentence<br>`value` (text) the amount, name or path<br>`exception` (text) what it does not cover<br>`because` (text) why<br>`due` (time) for a promise, in milliseconds<br>`replaces` (fact) the id of the proposal or decision it replaces | it speaks for the owner |
| `bank/learn` | memory | Say which decision answers a question | `q` (text) **required** the question<br>`id` (fact) **required** the id of the decision<br>`head` (stamp) its newest version, from bank/ask | it speaks for the owner |
| `bank/unmiss` | memory | Let go of a question the memory could not answer | `ids` (json) **required** list of ids, from look bank | - |
| `bank/retire` | memory | Take a decision out of force | `id` (fact) **required** the id of the decision<br>`why` (text) **required** why | it speaks for the owner |
| `bank/undo` | memory | Undo a change in the memory | `id` (change) **required** the id of the change, from look bank | it speaks for the owner |
| `bank/forget` | memory | Forget words everywhere, for good | `fact` (fact) the id of a decision<br>`evidence` (words) or the id of words<br>`seen` (stamp) **required** seen, from look forgets | it cannot be taken back |
| `bank/project` | memory | Rename a project, open it to drafts, or pause saving | `key` (project) **required** project key<br>`name` (text) its name<br>`shareable` (bool) true: drafts may be made from it<br>`savingPaused` (bool) true or false | Depends on inputs or state |
| `bank/link` | memory | Let two projects read each other’s memory, or not | `a` (project) **required** project key<br>`b` (project) **required** project key<br>`on` (bool) **required** true or false | Depends on inputs or state |
| `ripple/tell` | memory | Tell tasks that a decision they had has changed | `id` (fact) **required** the id of the decision | - |
| `ripple/done` | memory | Say that a changed decision needs nobody told | `id` (fact) **required** the id of the decision | - |
| `share/make` | drafts | Have a draft made from real work (starts work) | `kind` (text) **required** post, article, graphic or video<br>`about` (text) the direction. It steers and proves nothing<br>`count` (num) 1 to 3 posts | - |
| `share/retry` | drafts | Try again after an empty draft (starts work) | `id` (piece) **required** the id of the draft | - |
| `share/edit` | drafts | Change the words of a draft | `id` (piece) **required** the id of the draft<br>`patch` (json) **required** any of title, text, headline, markdown, script, alt, beats<br>`rev` (stamp) **required** rev, as look showed it | Depends on inputs or state |
| `share/revise` | drafts | Have a draft changed (starts work) | `id` (piece) **required** the id of the draft<br>`change` (value) **required** what to change, or the number of a suggestion<br>`rev` (stamp) **required** rev, as look showed it | Depends on inputs or state |
| `share/pick` | drafts | Pick a draft to post by hand | `id` (piece) **required** the id of the draft<br>`rev` (stamp) **required** rev, as look showed it<br>`takes` (stamp) **required** takes, as look showed it | - |
| `share/open` | drafts | Let bots read a picked draft and guess on it | `id` (piece) **required** the id of the draft<br>`on` (bool) **required** true or false<br>`rev` (stamp) **required** rev, as look showed it | Depends on inputs or state |
| `share/posted` | drafts | Say that a post is out, with its link | `id` (piece) **required** the id of the draft<br>`url` (text) **required** the link<br>`rev` (stamp) **required** rev, as look showed it<br>`takes` (stamp) **required** takes, as look showed it | - |
| `share/link` | drafts | Correct the link of a post | `id` (piece) **required** the id of the draft<br>`url` (text) **required** the link | - |
| `share/bin` | drafts | Throw a draft away | `id` (piece) **required** the id of the draft<br>`rev` (stamp) **required** rev, as look showed it<br>`takes` (stamp) **required** takes, as look showed it | it cannot be taken back |
| `share/guess` | drafts | Guess how many views a draft will get | `id` (piece) **required** the id of the draft<br>`views` (num) **required** a number<br>`because` (text) why<br>`rev` (stamp) **required** rev, as look showed it | - |
| `share/number` | drafts | Write down a number of a post | `id` (piece) **required** the id of the draft<br>`name` (text) **required** views, likes, replies or reposts<br>`value` (num) **required** the number | - |
| `night/make` | shows | Have a Night Shift episode made (starts work) | - | - |
| `night/blank` | shows | Begin an empty episode | - | - |
| `night/edit` | shows | Change an episode | `id` (episode) **required** the id of the episode<br>`patch` (json) **required** any of title, beats, options<br>`rev` (stamp) **required** rev, as look showed it | Depends on inputs or state |
| `night/approve` | shows | Approve an episode | `id` (episode) **required** the id of the episode<br>`rev` (stamp) **required** rev, as look showed it | - |
| `night/reopen` | shows | Open an approved episode again | `id` (episode) **required** the id of the episode<br>`rev` (stamp) **required** rev, as look showed it<br>`takes` (stamp) **required** takes, as look showed it | it takes back what the owner decided |
| `night/posted` | shows | Say that an episode is out, with its link | `id` (episode) **required** the id of the episode<br>`url` (text) **required** the link<br>`rev` (stamp) **required** rev, as look showed it<br>`takes` (stamp) **required** takes, as look showed it | - |
| `night/votes` | shows | Write down the votes so far | `id` (episode) **required** the id of the episode<br>`a` (num) **required** votes for A<br>`b` (num) **required** votes for B | - |
| `night/close` | shows | Close a vote and say who won | `id` (episode) **required** the id of the episode<br>`pick` (text) a or b, for a tie | it cannot be taken back |
| `night/start` | shows | Start the task that won (starts work) | `id` (episode) **required** the id of the episode<br>`machine` (machine) **required** machine id, from look make<br>`t3Project` (place) **required** project id, from look make | - |
| `night/site` | shows | Make a page of an episode for the website | `id` (episode) **required** the id of the episode<br>`rev` (stamp) **required** rev, as look showed it | - |
| `night/tellsite` | shows | Tell the website how a vote ended (starts work) | `id` (episode) **required** the id of the episode | the world sees it |
| `night/bin` | shows | Throw an episode away | `id` (episode) **required** the id of the episode<br>`rev` (stamp) **required** rev, as look showed it<br>`takes` (stamp) **required** takes, as look showed it | it cannot be taken back |
| `tests/make` | shows | Begin a model test | `title` (text) its name<br>`heard` (heard) the id of the wish it came from | - |
| `tests/edit` | shows | Set up a model test, or change what is said about it | `id` (test) **required** the id of the test<br>`title` (text) its name<br>`question` (text) what people vote on<br>`prompt` (text) what both are told<br>`minutes` (num) 5 to 240<br>`models` (json) one or two of {name, agent, model}<br>`machine` (machine) machine id<br>`t3Project` (place) project id<br>`words` (json) afterwards {A, B}: {summary, wrong}<br>`notes` (json) afterwards, a list of lines<br>`rev` (stamp) **required** rev, as look showed it | - |
| `tests/start` | shows | Run a model test (starts work) | `id` (test) **required** the id of the test<br>`rev` (stamp) **required** rev, as look showed it | it starts an agent that does not ask before each step |
| `tests/resume` | shows | Go on with a model test that stopped (starts work) | `id` (test) **required** the id of the test<br>`rev` (stamp) **required** rev, as look showed it | it starts an agent that does not ask before each step |
| `tests/end` | shows | End the turn of one model | `id` (test) **required** the id of the test<br>`letter` (text) **required** A or B<br>`rev` (stamp) **required** rev, as look showed it | - |
| `tests/again` | shows | Run a model test once more | `id` (test) **required** the id of the test<br>`rev` (stamp) **required** rev, as look showed it | it starts an agent that does not ask before each step |
| `tests/write` | shows | Have the result of a model test described (starts work) | `id` (test) **required** the id of the test<br>`rev` (stamp) **required** rev, as look showed it | - |
| `tests/show` | shows | Add a link, a film or words to what a model made | `id` (test) **required** the id of the test<br>`on` (bool) **required** A, B or both<br>`value` (text) **required** the link or the words<br>`alt` (text) **required** what it shows<br>`rev` (stamp) **required** rev, as look showed it | - |
| `tests/unshow` | shows | Take something out of what a model made | `id` (test) **required** the id of the test<br>`n` (int) **required** which one, from 0<br>`rev` (stamp) **required** rev, as look showed it | Depends on inputs or state |
| `tests/site` | shows | Make a page of a model test for the website | `id` (test) **required** the id of the test<br>`rev` (stamp) **required** rev, as look showed it | - |
| `tests/reveal` | shows | Say on the website which model was which (starts work) | `id` (test) **required** the id of the test<br>`rev` (stamp) **required** rev, as look showed it | the world sees it |
| `tests/close` | shows | Close the vote on the website (starts work) | `id` (test) **required** the id of the test<br>`rev` (stamp) **required** rev, as look showed it | the world sees it |
| `tests/bin` | shows | Throw a model test away | `id` (test) **required** the id of the test<br>`rev` (stamp) **required** rev, as look showed it | it cannot be taken back |
| `hear/add` | people | Write down what somebody said | `kind` (text) **required** reply, request, question, conversation or mention<br>`text` (text) **required** their exact words<br>`handle` (text) who<br>`url` (text) the link<br>`platform` (text) x, youtube or other<br>`topic` (text) two words for the wish<br>`at` (value) when | - |
| `hear/task` | people | Turn a request into a task (starts work) | `id` (heard) **required** the id of the request<br>`machine` (machine) **required** machine id, from look make<br>`t3Project` (place) **required** project id, from look make<br>`note` (text) what to build | - |
| `hear/shipped` | people | Say that a request is out | `id` (heard) **required** the id of the request<br>`what` (text) **required** what came out | - |
| `hear/reply` | people | Have a reply drafted. You send it by hand (starts work) | `id` (heard) **required** the id of the message | - |
| `hear/done` | people | Put a message away | `id` (heard) **required** the id of the message | - |
| `hear/old` | people | Put all old messages away | - | - |
| `hear/back` | people | Bring messages back that were put away | `were` (json) **required** what putting them away gave back | - |
| `stranger/visit` | people | Send the Stranger to your public page (starts work) | - | it starts an agent that does not ask before each step |
| `stranger/fix` | people | Start a task for a problem the Stranger had (starts work) | `id` (visit) **required** the id of the visit<br>`i` (int) **required** which problem, from 0<br>`machine` (machine) **required** machine id, from look make<br>`t3Project` (place) **required** project id, from look make<br>`note` (text) what to do about it | - |
| `blocks/add` | people | Give somebody a block in the Square | `handle` (text) **required** their handle<br>`why` (text) **required** what they did<br>`consent` (text) **required** where they said yes<br>`platform` (text) x, youtube or other<br>`heard` (heard) the id of their request | it names a person |
| `blocks/remove` | people | Take somebody out of the Square | `n` (int) **required** the number of the block<br>`id` (block) **required** the id of the block | it cannot be taken back |
| `learn/call` | numbers | Make a call: guess how something will turn out | `what` (text) **required** what is called<br>`unit` (text) **required** views, sign-ups, likes, replies, days, dollars, hours, date or other<br>`closesAt` (time) **required** when it is settled, in milliseconds<br>`family` (text) kind<br>`mine` (value) a first guess, kept as the agent’s<br>`because` (text) why<br>`shown` (bool) true: on the board<br>`market` (text) a market on Polymarket | - |
| `learn/ask` | numbers | Have your models guess on a call (starts work) | `id` (call) **required** the id of the call | - |
| `learn/show` | numbers | Put a call on the board, or take it off | `id` (call) **required** the id of the call<br>`shown` (bool) true or false<br>`market` (text) the market | - |
| `learn/site` | numbers | Make a page of the board for the website | `seen` (stamp) **required** board, from look learn | - |
| `learn/guess` | numbers | Guess on a call, in the agent’s own name | `id` (call) **required** the id of the call<br>`value` (value) **required** the guess<br>`because` (text) why | - |
| `learn/close` | numbers | Say how a call turned out | `id` (call) **required** the id of the call<br>`result` (value) **required** the result | it cannot be taken back |
| `learn/drop` | numbers | Let a call go that is past its day | `id` (call) **required** the id of the call | it cannot be taken back |
| `learn/account` | numbers | Write down followers and other totals | `name` (text) **required** followers, verified_followers, home_views or subscribers<br>`value` (num) **required** the number | - |
| `loop/aim` | loop | Set or change a goal | `id` (aim) to change one<br>`kind` (text) **required** build, reach or saved<br>`title` (text) **required** what you are after<br>`look` (text) what to look for<br>`proof` (text) how it is measured<br>`machine` (machine) for build<br>`t3Project` (place) for build<br>`repo` (text) owner/name<br>`auto` (bool) true: tests without asking<br>`open` (bool) true: bots may see it<br>`rev` (stamp) its rev, to change one | Depends on inputs or state |
| `loop/active` | loop | Rest a goal, or wake it | `id` (aim) **required** the id of the goal<br>`on` (bool) **required** true or false | Depends on inputs or state |
| `loop/open` | loop | Let bots see a goal, or not | `id` (aim) **required** the id of the goal<br>`on` (bool) **required** true or false | Depends on inputs or state |
| `loop/dropaim` | loop | Take a goal away | `id` (aim) **required** the id of the goal | it cannot be taken back |
| `loop/unmove` | loop | Take back that something was put elsewhere | `id` (move) **required** the id of the move | Depends on inputs or state |
| `loop/bring` | loop | Bring in bookmarks, links or lines to learn from | `text` (text) **required** what to keep, one or many<br>`aim` (aim) the id of a goal<br>`one` (bool) true: it is one thing | - |
| `loop/fill` | loop | Add the words of something that was only a link | `id` (find) **required** the id of the thing<br>`text` (text) **required** its words | - |
| `loop/dropfind` | loop | Throw away something that was brought in | `id` (find) **required** the id of the thing | it cannot be taken back |
| `loop/look` | loop | Have an agent look for ideas now (starts work) | `aim` (aim) the id of a goal | it starts an agent that does not ask before each step |
| `loop/sort` | loop | Have what was brought in read and sorted now (starts work) | - | it starts an agent that does not ask before each step |
| `loop/remember` | loop | Save a finding to TensorBank, not confirmed | `id` (finding) **required** the id of the look<br>`n` (int) **required** which finding, from 0<br>`seen` (stamp) **required** seen, as look showed it | - |
| `loop/skip` | loop | Say that a finding is not worth keeping | `id` (finding) **required** the id of the look<br>`n` (int) **required** which finding, from 0<br>`on` (bool) false takes it back<br>`seen` (stamp) **required** seen, as look showed it | Depends on inputs or state |
| `loop/place` | loop | Put something where it belongs: a test, a post or TensorBank | `what` (text) **required** find, finding or idea<br>`id` (placed) **required** its id<br>`n` (int) which finding<br>`go` (text) **required** test, post or save<br>`aim` (aim) the id of a goal<br>`aimRev` (stamp) its rev<br>`seen` (stamp) its seen | Depends on inputs or state |
| `loop/queue` | loop | Say yes to an idea: it is tested, or written | `id` (idea) **required** the id of the idea<br>`seen` (stamp) **required** seen, as look showed it | Depends on inputs or state |
| `loop/unqueue` | loop | Take an idea out of the queue | `id` (idea) **required** the id of the idea<br>`seen` (stamp) **required** seen, as look showed it | Depends on inputs or state |
| `loop/order` | loop | Move an idea in the queue | `id` (idea) **required** the id of the idea<br>`up` (bool) **required** true: earlier | - |
| `loop/now` | loop | Test what is in the queue now (starts work) | `queue` (stamp) **required** queueSeen, from look loop | it starts an agent that does not ask before each step |
| `loop/try` | loop | Test one idea now (starts work) | `id` (idea) **required** the id of the idea<br>`machine` (machine) machine id<br>`t3Project` (place) project id<br>`about` (text) what to watch for<br>`seen` (stamp) **required** seen, as look showed it | Depends on inputs or state |
| `loop/again` | loop | Test an idea once more (starts work) | `id` (idea) **required** the id of the idea<br>`machine` (machine) machine id<br>`t3Project` (place) project id<br>`seen` (stamp) **required** seen, as look showed it | it starts an agent that does not ask before each step |
| `loop/keep` | loop | Say yes to a tested idea: it is built (starts work) | `id` (idea) **required** the id of the idea<br>`note` (text) what to mind<br>`seen` (stamp) **required** seen, as look showed it | - |
| `loop/later` | loop | Put an idea off | `id` (idea) **required** the id of the idea<br>`seen` (stamp) **required** seen, as look showed it | Depends on inputs or state |
| `loop/no` | loop | Say no to an idea | `id` (idea) **required** the id of the idea<br>`why` (text) in a few words<br>`seen` (stamp) **required** seen, as look showed it | Depends on inputs or state |
| `loop/back` | loop | Take back a no or a not now | `id` (idea) **required** the id of the idea<br>`seen` (stamp) **required** seen, as look showed it | Depends on inputs or state |
| `loop/shipped` | loop | Say that an idea is out | `id` (idea) **required** the id of the idea<br>`seen` (stamp) **required** seen, as look showed it | - |
| `loop/stop` | loop | Stop something that is being built | `id` (idea) **required** the id of the idea<br>`why` (text) in a few words<br>`seen` (stamp) **required** seen, as look showed it | Depends on inputs or state |
| `loop/link` | loop | Say which pull request belongs to an idea | `id` (idea) **required** the id of the idea<br>`pr` (value) **required** its link or number | Depends on inputs or state |
| `loop/tell` | loop | Have a post written about what came out (starts work) | `id` (idea) **required** the id of the idea<br>`seen` (stamp) **required** seen, as look showed it | - |
| `loop/picture` | loop | Make a picture of a number that moved | `id` (idea) **required** the id of the idea | - |
| `loop/quiet` | loop | Say that nobody needs to be told | `id` (idea) **required** the id of the idea | - |
| `loop/end` | loop | Say whether an idea was worth it | `id` (idea) **required** the id of the idea<br>`worth` (bool) **required** true or false<br>`seen` (stamp) **required** seen, as look showed it | Depends on inputs or state |
| `loop/public` | loop | Show an idea on the public roadmap, or not | `id` (idea) **required** the id of the idea<br>`on` (bool) **required** true or false | Depends on inputs or state |
| `loop/heard` | loop | Put a request into the Loop: tested first (starts work) | `id` (heard) **required** the id of the request<br>`machine` (machine) **required** machine id, from look make<br>`t3Project` (place) **required** project id, from look make | it starts an agent that does not ask before each step |
| `loop/issue` | loop | Put an issue into the Loop: tested first (starts work) | `repo` (repo) **required** owner/name<br>`n` (issue) **required** its number<br>`machine` (machine) **required** machine id, from look make<br>`t3Project` (place) **required** project id, from look make | it starts an agent that does not ask before each step |
| `packs/make` | loop | Begin feedback for an app you use | `app` (text) **required** the app<br>`repo` (text) owner/name | - |
| `packs/edit` | loop | Change the first and last words of feedback | `id` (pack) **required** the id of the feedback<br>`app` (text) **required** the app<br>`repo` (text) owner/name<br>`who` (text) who it is for<br>`intro` (text) **required** first line<br>`ask` (text) **required** last line<br>`rev` (stamp) **required** rev, as look showed it | - |
| `packs/add` | loop | Add an idea to feedback | `id` (pack) **required** the id of the feedback<br>`line` (text) **required** what bothers you<br>`bug` (bool) true: it is a fault<br>`rev` (stamp) **required** rev, as look showed it | - |
| `packs/idea` | loop | Change one idea of feedback | `id` (pack) **required** the id of the feedback<br>`idea` (packidea) **required** the id of the idea<br>`line` (text) **required** one line<br>`name` (text) short name<br>`title` (text) title<br>`title2` (text) second line<br>`refs` (text) #1234, #5678<br>`beats` (json) **required** its scenes, as look shows them<br>`bug` (bool) true or false<br>`rev` (stamp) **required** rev, as look showed it | Depends on inputs or state |
| `packs/drop` | loop | Take an idea out of feedback | `id` (pack) **required** the id of the feedback<br>`idea` (packidea) **required** the id of the idea<br>`rev` (stamp) **required** rev, as look showed it | it cannot be taken back |
| `packs/look` | loop | Ask GitHub whether somebody said it already | `id` (pack) **required** the id of the feedback<br>`idea` (packidea) **required** the id of the idea<br>`words` (json) **required** what to look for. GitHub sees it<br>`rev` (stamp) **required** rev, as look showed it | - |
| `packs/none` | loop | Say that nothing like it is there | `id` (pack) **required** the id of the feedback<br>`idea` (packidea) **required** the id of the idea<br>`on` (bool) **required** true or false<br>`rev` (stamp) **required** rev, as look showed it | - |
| `packs/out` | loop | Say that feedback is posted, with its link | `id` (pack) **required** the id of the feedback<br>`url` (text) **required** the link<br>`rev` (stamp) **required** rev, as look showed it | - |
| `packs/came` | loop | Say what came of an idea | `id` (pack) **required** the id of the feedback<br>`idea` (packidea) **required** the id of the idea<br>`came` (text) **required** what came of it<br>`pr` (int) pull request<br>`rev` (stamp) **required** rev, as look showed it | - |
| `packs/bin` | loop | Throw feedback away | `id` (pack) **required** the id of the feedback<br>`rev` (stamp) **required** rev, as look showed it | it cannot be taken back |
| `github/add` | github | Follow a repository | `repo` (text) **required** owner/name | - |
| `github/remove` | github | Stop following a repository | `id` (repo) **required** owner/name | its numbers and what stands on the roadmap here would go |
| `github/read` | github | Read a repository now | `id` (repo) **required** owner/name | - |
| `github/seen` | github | Say that the news of a repository was seen | `id` (repo) **required** owner/name | it says that the owner saw it |
| `github/lane` | github | Put an issue on the roadmap: now, next or later | `repo` (repo) **required** owner/name<br>`n` (issue) **required** its number<br>`lane` (text) now, next, later or empty | - |
| `site/page` | site | Make a page from a picked draft. Nothing is public yet | `piece` (piece) **required** the id of the draft<br>`rev` (stamp) **required** rev, as look showed it | - |
| `site/edit` | site | Change the title, address or summary of a page | `id` (page) **required** the id of the page<br>`title` (text) title<br>`slug` (text) the end of its address<br>`summary` (text) the sentence under it<br>`section` (text) where<br>`rev` (stamp) **required** rev, as look showed it | - |
| `site/send` | site | Put a page on its preview (starts work) | `id` (page) **required** the id of the page<br>`rev` (stamp) **required** rev, as look showed it | it leaves this machine for GitHub |
| `site/publish` | site | Publish a page that was looked at in its preview (starts work) | `id` (page) **required** the id of the page<br>`rev` (stamp) **required** rev, as look showed it | the world sees it |
| `site/back` | site | Take a page back from the website (starts work) | `id` (page) **required** the id of the page<br>`rev` (stamp) **required** rev, as look showed it | the world sees it |
| `site/drop` | site | Throw away a page that is not on the site | `id` (page) **required** the id of the page<br>`rev` (stamp) **required** rev, as look showed it | it cannot be taken back |
| `site/collect` | site | Fetch what people wrote on the website now | - | - |
| `site/disconnect` | site | Disconnect the website | - | its key would have to be typed in again |
| `settings/set` | settings | Change settings | `patch` (json) **required** {name: value}, the names as look settings shows them | Depends on inputs or state |
| `t3/connect` | doors | Connect T3 Code: gives a link the owner opens | `address` (text) **required** where T3 Code opens in the browser | - |
| `t3/memory` | doors | Give the agents in a T3 Code the memory, or take it out | `machine` (machine) **required** machine id<br>`on` (bool) false takes it out | - |
| `t3/disconnect` | doors | Disconnect a T3 Code | `id` (machine) **required** machine id | it signs this Square out there |
| `connections/line` | doors | Make the one line that connects agents on another computer | `name` (text) **required** what that computer is called<br>`allow` (bool) true: lookups ask nobody | it opens something |
| `connections/revoke` | doors | Remove an agent or a bot | `id` (connection) **required** the id of the connection | it cannot be taken back |
| `sessions/end` | doors | Sign a browser out | `id` (session) **required** the id of the browser | it signs somebody out |
| `copy/make` | doors | Make a backup now | - | - |
| `updates/look` | doors | Look for a new version now | - | - |
| `updates/install` | doors | Install the version that is ready (starts work) | `version` (text) **required** its number, from look updates | the app goes away for a moment and comes back as another version |
| `updates/quiet` | doors | Mention this new version no more | `version` (text) **required** its number, from look updates<br>`on` (bool) true: agents may mention it again | - |
| `updates/back` | doors | Go back to an older version that is kept here (starts work) | `version` (text) **required** the older version, from look updates<br>`seen` (stamp) **required** seen, from look wayback | the app goes away for a moment and comes back as an older version |
| `report/make` | settings | Write a report about a problem with TensorSquare, for the owner to read and send | `what` (text) **required** what was done, what was expected, and what happened instead<br>`steps` (text) **required** the shortest steps that show it, numbered, with made-up data<br>`area` (text) screens, memory, connecting, agents, install, docs or unsure<br>`logs` (text) the lines that matter of what was printed<br>`title` (text) a short title | - |
| `setup/skip` | settings | Leave out one step of the setup | `step` (text) **required** its name, from look setup | - |
| `setup/again` | settings | Show the steps of the setup again that were left out | - | - |

## Owner only

| Operation | Reason |
| --- | --- |
| pushkey | It is about the very device the owner holds. |
| report | What was taken out of it says what is private here. The owner reads it at #report. |
| report/drop | The owner reads it and says what becomes of it. |
| question/undo | It takes back an answer within four seconds, while the owner looks at it. |
| rights/set | What agents may do is for the owner to say. |
| rights/answer | This yes is the owner’s own press. |
| rights/undo | The owner takes back what an agent did. |
| copy/key | It is a key. Keys never go through a chat. |
| github/key | It is a key. Keys never go through a chat. |
| site/connect | It takes a key. Keys never go through a chat. |
| site/mailkey | It gives out a key. Keys never go through a chat. |
| connections/add | It gives out a token. Tokens never go through a chat. For agents on another computer there is connections/line. |
| t3/finish | It is the last step of a sign-in, in the owner’s browser. |
| push/on | It is about the very device the owner holds. |
| push/off | It is about the very device the owner holds. |
| look/here | It says that the owner is looking. |
| share/vouch | It says “I checked these numbers myself”. |
| night/vouch | It says “I checked these numbers myself”. |
| tests/vouch | It says “I checked these numbers myself”. |
| share/keepvoice | It is about the owner’s own voice. |
| night/keepvoice | It is about the owner’s own voice. |
| five/answer | The five minutes are the owner’s own words, and drafts are made from them as such. |
| five/words | It is about the owner’s own voice. |
| five/unrecord | It is about the owner’s own voice. |
| tests/loop | The browser cuts it out of a film on the owner’s own screen. |

<!-- end reference -->
