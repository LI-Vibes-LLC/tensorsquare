# Known problems

What we know does not work yet, or works in another way than one expects. An agent looks here first when you ask it to report something. As of 0.2.0-alpha.8.

## Codex does not know your rules

Codex runs the hooks of a program only after you trusted them once. In a terminal on that machine: start `codex`, type `/hooks`, and trust the two lines with `tensorbank.mjs`. Start a new task afterwards. An agent that ran before it was connected to the memory does not have it either: start a new one.

## The command tensorsquare is not found

The installer puts it at `~/.local/bin/tensorsquare`. A terminal that was open before does not know that folder: open a new one, or write the whole path. It is there for the user who installed it, and for nobody else on that machine.

## Two answers on one thing

You answered an agent and chose “Holds from now on”, and something older is settled on the same thing. The older one is not replaced by that, so TensorBank finds two answers and says so. Open TensorBank, find the older one, and press Change or end it there.

## A promise keeps its old day

When you change the sentence of a promise and it names another day, the box “Due” keeps the day it had. Change the day there as well. A price or another value does follow the sentence.

## Going back right after an update

A press on Go back in the very second in which an update ends can get lost. Settings then says “It was asked for” for up to 20 minutes, and nothing happens. Press it again after that, or run `tensorsquare go-back` on the machine.

## The time to undo an answer

The bar beside Undo can begin again from the start when the page draws itself anew. The answer still goes out after four seconds.

## TS_HOST does nothing

`config.env` has a line `TS_HOST`. It is not read: TensorSquare always listens on `127.0.0.1` only. Your other devices come in through Tailscale, or an address of your own in `TS_PUBLIC_ORIGIN`.
