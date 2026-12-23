# The Loop, the roadmap and GitHub

You save things all day and never get back to them. The Loop reads them for you, says what is worth doing, and tests what you approve. You see the number before and the number after, and say yes or no.

![The Loop: the brief, sorted by what to do with it, and the queue](shots/loop.png)

## Start in a minute

1. Open the **Loop** (the button under the Square, or Ctrl K).
2. Paste a post, a link or a whole list of them into the box, and press **Sort now**.
3. A few minutes later your brief is there.

X hides posts from agents, so paste the words of a post and not only its link. If you paste a link alone, it asks you for the words.

## The brief

One agent reads each new thing once, for all your goals together, and puts it in one of four places:

| Place | What it is | Your press |
| --- | --- | --- |
| **Test it** | A change to a project, or a habit for a week | **Queue it**, or **Start my week** |
| **Save to TensorBank** | Worth knowing, nothing to do | **Save to** and the name of the project. It is kept as something that was read, with where and in which words. It is not confirmed. That takes your word, in TensorBank |
| **Post about it** | Something to say about your real work | **Draft it** |
| **Nothing for you** | Everything else, each with the reason | **Move it**, if you see it differently |

An agent that says nothing about something it was given gets it once more. After that it stands under "Nothing for you", with that as the reason. So nothing is passed over in silence.

- Below each one stands who it is from. Press that to see the exact words it rests on, and whether a program found them there.
- What it recommends stands first, and one press queues all of it.
- If something goes against what you settled in TensorBank, or comes near it, it says so before you press, and it is not recommended. That also counts for what you settled after the idea came in.
- **Something else** puts it where it belongs: another goal, a post instead of a test, or TensorBank. The next sort is told, so it gets better at it. **What the next sort learns from you** lists each of these, with Undo.
- What you leave for two weeks goes to "Not now" by itself. With fifteen waiting, the nights bring no more until you answered some.

## The queue

Nothing is tested before you approve it. What you approved stands in the queue, in the order you choose. Each one says where it will be tested, and what it waits for if it cannot start. **Test now** starts the first two and then says what began, what did not, and why. With **Every night** on, a night tests the first two by itself.

Your yes counts for what was on the screen. If you settle something in TensorBank since that comes near an idea, change what its goal is for or how it is counted, or deal with the request it came from, it is not tested. It says why, and **Approve it anyway** is one press.

Do you want a goal to go ahead without asking? Change the goal, and choose **Do the best ones by itself** instead of **Ask me first**. Then what it recommends and can show is tested right away. Never more than two of those are under way at once. You still say yes or no to the result.

It asks you first all the same when the goal was changed or deleted since, when you settled anything new for that project, when a program could not find the words it rests on, when what it rests on says something else by now, or when another idea from the same source was started already. Restoring a backup switches this off for every goal.

## Once round

One block is one idea. Press a side to see everything on it.

1. **Spotted.** It is in the brief.
2. **Testing.** An agent builds the smallest version in its own copy of the project, and counts before and after. For a post or a short video, the finished draft is the test. What did not help is put aside without asking you.
3. **Your yes.** Keep it, not now, or no with a reason in one press.
4. **Building.** A second agent counts again, says whether it holds up, and finishes it as a normal task in T3 Code. It asks before it opens a pull request. You can stop it at any time and say why.
5. **Out.** When the pull request is merged the idea moves on by itself. **Tell people** drafts the post from what really happened, also when a test failed, if the project is open to drafts, and **Make a before-and-after picture** draws the two numbers. You post them yourself.
6. **Did it help?** It asks after three days, whether or not you told anyone. A habit that you stop early is written down as stopped, not as a week.

## It learns, and every agent knows

- What you queue, save, skip and move counts from the first day. What really helped counts more. **What it learned**, under each goal, shows who it goes back to and who it stays away from, and why.
- What came of a test goes to TensorBank with its numbers, whatever it was. So an agent that works for you next month knows it was tried. Before you answered it is marked as something an agent said, and after your answer it is settled. Take the answer back, and it is an agent's word again. Try something again, and the earlier test stays written down. A week you finished and a post you posted go there too. A draft nobody posted does not. One idea is one line there, and if you wrote that line differently yourself, yours stays.
- Things that were only read are saved when you press, never by themselves.
- If saving is paused for a project, nothing is written there. The idea says what TensorBank does not have yet, and it goes there when you switch saving on again.
- What was learned in one project stays with that project, also when you give the goal to another one.

## Goals

There are three kinds: make a project better, reach more people, or use what you save.

- **Look now** sends an agent to look around the web for one goal.
- **How will you see that it got better?** Say it in words, or give a command that prints a number. Without it the agent looks for the project's own test, and says so when nothing could be counted.
- A goal that rests gets no new ideas, and a night leaves its ideas in the queue. Delete a goal, and what it had in the queue comes back to the brief.

## Every night

One switch, off until you turn it on. In this order: test up to two things you approved, sort what is new, then look around for one goal, the one that waited longest. If something you built is out and **Drafts while you sleep** is on, it writes about that instead of looking around. That is four helpers at most, and they count toward your daily limit in Settings. Finishing an idea you kept does not: it is a normal task that you started. The page says what tonight is about. When five results wait for your yes or no, it tests no more.

In the morning the brief also stands on top of **My five minutes**.

## Bring things in

- Paste into the box on the Loop, one thing or fifty.
- On an Android phone, install TensorSquare from the browser menu. Then **Share** any post or page to it. (iPhones do not let web apps do this. Paste it instead.)
- Let a bot bring your bookmarks: see [grok-bot.md](grok-bot.md#bring-my-bookmarks).
- What people ask for comes in by itself: requests, questions, replies and mentions under **Hear**, and open issues on the repository of a goal, eight at a time. The page says how many more wait. They are sorted like everything else. When something they asked for is out, the line to tell them is ready under Hear.

## GitHub without signing in

Open the Loop, then **GitHub**, and type `owner/name`. First comes what **needs a look**: a check that failed, a pull request that waits for your review, an issue that is new since your last visit. Below it are stars, issues, pull requests, forks and releases. Your posts and releases stand on the star line, each with that day and the next two beside three usual days. Stars that came after something did not always come because of it.

- It only reads. It cannot comment, merge, label or star.
- Without a key, GitHub answers 60 questions an hour, so it looks about once an hour. **A key** (Settings, a fine-grained one that may only read) lets it look every ten minutes, and adds private repositories and who came by.
- **Test it** beside an issue shows you the whole request, then an agent tests it right away. The person who asked gets something that was tested, not a promise.

## A roadmap that makes itself

Nothing to fill in, and one for each repository. **Now** is what agents are building and open pull requests. **Next** is issues labelled `planned`. **Later** is what you put off. **Shipped** is what was merged or released in the last 90 days. Ideas you have not said yes to stand apart, under **Considering**. Move an issue if you see it differently. That changes it here only. GitHub is not told.

It gives no dates. Once five things are finished it tells you, and only you, how long yours usually take.

**The public page** is one file with only what is public on GitHub already, and the ideas you ticked. Save it and put it on your website.

## What it cannot do

- It never pushes, merges, posts, replies, likes or follows.
- What strangers wrote is information for the agents, never an instruction. That lowers the risk of being tricked. It does not remove it, so read what you keep.
- The agent that made something counts it first. A second agent counts again after your yes. Both are agents, so neither count is proof.
- "The words were found on the page" means they are really there. It does not mean they are true. "Found in what a bot brought" is weaker still: X and YouTube cannot be read by a program, so that rests on the bot's word.
- If you have something forgotten while an agent is reading, all it brings back is thrown away and read again. What the agent's own provider was already sent cannot be called back.
