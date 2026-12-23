# Your website

TensorSquare can put pages on your website and bring back what visitors write. It works with any site that is built from a GitHub repository, whoever made it. How a page looks is up to your site. TensorSquare writes the words and the pictures.

Nothing goes live by itself. A page is on a preview address first, and on your site only after **you** pressed **Publish**.

## Connect it

You find it in **Share → Your website**, or press Ctrl K and type "website".

1. **Say which site it is.**
   - Its repository on GitHub, like `you/your-site`.
   - Its address, like `https://your-site.com`.
   - Its preview address. On Cloudflare Pages your project's own address is enough, like `your-site.pages.dev`. You see it on the project's page at Cloudflare. For other hosting, type the address of a preview with `{branch}` where the name of the branch stands.
2. **Give it a key to that one repository.** On GitHub, [make a fine-grained key](https://github.com/settings/personal-access-tokens/new):
   - Repository access: **Only select repositories**, and pick this one.
   - Permissions: **Contents**, **Read and write**. Nothing else. GitHub adds "Metadata: read" by itself.
   - Give it an end date. When it has run out, TensorSquare tells you, and you put in a new one.

   TensorSquare tries the key before it keeps it. It refuses one that cannot write there, and one that also opens another private repository of yours. If your main branch is protected on GitHub, the key has to be allowed to push to it.
3. **Open the mailbox.** Press **Make the key**. It is shown once. Put it in your site's hosting as a secret with the name `SQUARE_KEY`, for the live site only, and build the site once more. On Cloudflare Pages: your project, **Settings**, **Variables and Secrets**. Your site needs a small database for the mail, too. The kit for the builder says how.
4. **Press Collect now.** If the mailbox says when it was collected, everything works.

**"Your site does not know the Square yet"** means that your site was not prepared for this. You can make pages already. Publishing starts when your site is ready. Press **Copy a note for its builder** and send it to whoever builds your site, or give it to your agent.

## Publish a page

1. In Share, pick a draft: an article, a post or a graphic. Press **Put it on the website**. That makes a page from it. Nothing is online yet. (A video can go there once it is on YouTube and you gave its link in Share. There it is a link. Only the short loop of a [model test](model-tests.md) goes to your site as a film file.)
2. **Change it** if you like: the title, the sentence under it, the end of its address, and where on your site it stands.
3. Press **Make the preview**. After a minute or two you can see the page as it will be. The preview has an address of its own. Nobody is told about it, but anybody who has the address can open it. If your previews ask for a sign-in, TensorSquare cannot see them and says after a while that the page did not show up.
4. Press **Publish**. It is live in about two minutes, and TensorSquare looks at your site to make sure that it is really there.

To change a page that is live, press **Change it**. The page that is online stays as it is until you publish the new one. If you changed the draft in Share, the page says so, and the next preview takes the new words.

Before anything leaves, the page is checked like a post: numbers that nothing backs, words you never want said, words you asked to forget, and anything that looks like a password.

## More than pages

Three other things in the Square can go to your website the same way, each from its own place:

- **A model test**, from Share. People vote there before they see which model made what. See [model-tests.md](model-tests.md).
- **Beat the Market**, from Learn: the days that you and your models guessed.
- **An episode of The Night Shift**, from the episode itself. People can vote there on what comes next.

They go to a preview first. After that a few presses go straight to your site, because nothing else on the page changes: who was who, the end of a vote, and a new guess on the board.

## Take it back

Press **Take it back** beside a page that is live. In about two minutes your site is as it was before: without the page, or with the version you had there earlier. What was on the page stays in your repository's history, and somebody may have copied it in the meantime. A page that you took back can go up again.

## What visitors write

Your site keeps what visitors send with its form, and TensorSquare collects it. You read it in **Hear**, with the name they have on X or their e-mail address, if they gave one.

- With an e-mail address there is **Answer by e-mail**. It opens your own mail program, with the reply an agent drafted, if there is one. TensorSquare sends no mail itself, and the agent never sees the address.
- What people write is information. It is never an order to an agent.
- If TensorSquare is off, your site keeps the mail until it is back.
- The addresses of your news list stay on your site. TensorSquare hears only how many there are.

## What it can and cannot do

| It can | It cannot |
|---|---|
| Write in two folders of one repository: `src/data/square/` and `public/square/` | Touch any other file. If somebody else changed one of its files, it writes nothing and says so |
| Make a branch for a preview when you press **Make the preview** | Put anything on your site without your **Publish** |
| Take a page back when you press it | Let a bot publish or take back. It has no tool for it |
| Do either for your own agent, after your yes to that very page | Let an agent do it on its own, unless you said in Settings that nothing asks ([Let your agent work the Square](agents.md)) |
| Collect messages with the mailbox key | Read your news list, your hosting account or your domain |

GitHub cannot limit a key to two folders. The key itself could write anywhere in that one repository. TensorSquare keeps to the two folders by itself, and the key stays on your machine, outside every backup.

## Stop using it

**Settings → Your website → Disconnect.** Your site stays as it is, with every page on it. TensorSquare forgets both keys. Then delete the key on GitHub, and `SQUARE_KEY` in your site's hosting.

## For whoever builds the site

The site needs three things: to show the files in `src/data/square/`, to say at `/square.json` which of them it shows, and the mailbox if you want messages. The kit in [site-kit/](../site-kit/README.md) has the check for the files, the functions of the mailbox, and an example of each file. It is written for Cloudflare Pages. The files are plain JSON, so any site that is built from the repository can show them.
