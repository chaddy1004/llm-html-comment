# llm-html-comment

Annotate an HTML report (e.g. one an LLM generated), swap comments and replies with any LLM chat by copy and paste, and keep the threads across versions of the report.

## Use

Open `index.html` in a browser (double-click; no server or install needed), then:

1. **Open HTML…**: choose the report.
2. **Comment on text**: select text, click the **Add comment** popup, type, then **Save** (⌘/Ctrl+Enter).
3. **Comment on an image or chart**: press **Pick image**, then click an `img`/`svg`/`canvas`/`figure` (Esc cancels).
4. **Copy for LLM**: copies every thread plus instructions on how to reply. Paste it into any LLM chat (claude.ai, ChatGPT, Claude Code). The LLM doesn't need this tool's code.
5. **Paste reply**: paste the LLM's whole answer. The tool finds its `json` block of replies and adds each one to its thread, labelled **LLM**.
6. Reply again on a card, or ask the LLM for a revised report. Opening the revised file offers **Continue this review**: threads are moved onto it by finding their text again. Ones that can't be found are kept and marked "Not found in this version".

Each comment has its own **Edit** / **Delete**; deleting the last comment of a thread removes the highlight. Clicking a card scrolls to its highlight; clicking a highlight selects its card.

**Export .md / .json** and **Download original HTML** are still there if you'd rather send files.

## Where reviews are kept

In this browser's `localStorage`, saved after every change, one review per exact file content. Reopening the same file restores its threads. Clearing the browser's site data deletes them, and another browser or machine won't see them: use **Export .json** for a copy.

## Optional: install the skill

`skill/html-review/SKILL.md` holds the same reply rules as the copied text, plus how to revise a report. The copied text works without it; the skill just makes replies more consistent.

- **claude.ai:** zip the folder (`cd skill && zip -r html-review.zip html-review`) and upload it as a skill in Settings (Capabilities). Or paste the file's text into a Project's instructions.
- **Claude Code:** `cp -r skill/html-review ~/.claude/skills/`
- **ChatGPT:** paste the file's text (without the `---` header) into a Project's instructions or a Custom GPT's instructions.

## Notes

The report's own scripts run inside the annotator, so only open reports you trust.
