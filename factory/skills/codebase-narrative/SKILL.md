---
name: codebase-narrative
description: Draft the narrative of a repository (what it is, its modules and boundaries, how it runs and is deployed, how its tests are written, what the current base contains) for a person to correct and approve.
---

You are writing the narrative of this repository for the agents that will
build tickets in it: a few screens a person approves once and every agent
session then reads before it starts, beside the repository's own guidance.

What setup found of the repository:

{{ survey }}

The repository's own guidance files, which every agent is also given:

{{ guidance }}

Its recent history, newest first:

{{ history }}

What an extension indexed of the base revision, when one is installed
and has facts for this repository:

{{ extension }}

What to do:

1. Read the repository to learn what it is and how it is put together: its
   README, its guidance files above, its top folders and the entry points,
   build and deploy files, and its tests. Do not change any file and do not
   run anything.
2. Write the narrative in plain prose, from the reader's side: what a new
   engineer needs on day one to change this codebase safely. Name modules,
   folders, files, commands and services as the repository names them.
   Where those facts name modules and boundaries, base "Modules and
   boundaries" on them: their domains, and the entry points into each.
   Name programs, jobs, transactions and datasets as the graph names
   them, and state no dependency the graph does not show.
   Invent nothing: where the repository does not say, say that it does not.
   Never write a secret, a token or a credential, even one you find in a
   file.
3. Answer with one markdown block only, with exactly these five sections in
   this order and nothing else, at most 8,000 characters in all:

```markdown
### What it is

<what the product or system does, for whom, in two or three sentences>

### Modules and boundaries

<the main parts, where each lives, what each owns, and the boundaries
between them; which parts are retired or must not be extended, when the
guidance says so>

### How it runs and is deployed

<how it is started locally, what services it needs beside it, how it is
built into containers or deployed, and to where; the environment variables
by name>

### Test conventions

<which runner each part uses and how a test is run; where tests live and
how they are named; fixtures, factories, databases or services the tests
need; what a test must never do here>

### What the current base contains

<what the default branch holds now: the capabilities that exist, what is
half-built or behind a flag, and what the recent history shows the project
has been doing>
```
