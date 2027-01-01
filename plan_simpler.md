# Simpler plan: fewer steps between commenting and reading the LLM's answer

Written 31 December 2026. Replaces `PLAN.md` for now; `PLAN.md` stays as the long-term idea list.

## Goal

Review an HTML report with an LLM in a normal chat (claude.ai, ChatGPT) or in Claude Code, without:

- giving the LLM this tool's code every session,
- downloading a feedback file and attaching it,
- asking for a whole new HTML file just to read the LLM's replies.

No server, no install. `index.html` still opens with a double-click.

## The round after this plan

1. Open the report, highlight, comment.
2. **Copy for LLM** → paste into the chat. The copied text explains itself, including how to reply.
3. The LLM answers with one JSON block of replies.
4. **Paste reply** → paste the LLM's whole answer. Replies appear in their threads, labelled "LLM".
5. Reply again, or ask for a revised report. When a revised HTML arrives, open it: the tool offers to carry the threads over.

Threads are saved in the browser (`localStorage`), so closing the tab loses nothing.

## Step 1: copy and paste both ways, and keep threads

- **Copy for LLM:** the Markdown export plus reply instructions, to the clipboard.
- **Reply format:** a fenced `json` block, `{"replies": [{"thread": 3, "text": "..."}]}`. Thread numbers are stable ids, not positions, so deleting a thread never renumbers the others.
- **Paste reply:** a box that finds the JSON block in the pasted answer and adds each reply to its thread with author `llm`. Unknown thread numbers and exact duplicates are skipped and reported.
- **Authors:** every comment has `author` (`user` or `llm`). LLM comments look different.
- **Saving:** after every change, the review is saved under a hash of the file's text. Opening the same file again restores its threads and puts the highlights back (`findQuote`, from `PLAN.md` Appendix A, also scoring the text after the quote).
- **Fix:** documents whose tabs call `history.replaceState` threw a `SecurityError` inside the tool. A small guard is injected into the displayed copy only.

**Done when:** a full round works with no file download, and a refresh keeps every thread and highlight.

**Gate:** if pasting replies feels fine after a few real rounds, go to step 2. If the copy/paste itself is the annoyance, reconsider the local-server idea in `PLAN.md` instead.

## Step 1b: a skill

`skill/html-review/SKILL.md` holds the same rules as the copied instructions, plus how to revise a report. Install it in claude.ai (upload the folder as a skill), Claude Code (`~/.claude/skills/html-review/`), or paste it into a ChatGPT Project or Custom GPT. The copied text keeps its own instructions, so the skill is optional.

## Step 2: carry threads onto a new version

- **Trigger:** opening a file that has no saved review while other saved reviews exist. The tool asks which review to continue (same file name listed first), or to start fresh. Nothing moves without that choice.
- Each thread is placed by finding its quote again; image/chart threads by element id, then selector. Placed threads get updated context and selector.
- Threads that cannot be placed are kept, marked "not found in this version", and still exported.
- The old review stays saved under the old file.

**Done when:** opening a revised report and choosing the old review shows every thread, placed or marked.

## Explicitly not now

Server, files on disk, turn locking, editing the report's text, change view, history and restore, resolve/filters, deleting old saved reviews from the UI. See `PLAN.md`.
