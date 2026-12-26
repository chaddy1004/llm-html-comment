# llm-html-comment

Annotate an HTML report (e.g. one an LLM generated) and export the feedback in a form the LLM can match back to the content.

## Use

Open `index.html` in a browser (double-click; no server or install needed), then:

1. **Open HTML…**: choose the report.
2. **Comment on text**: select text, click the **Add comment** popup, type, then **Save** (⌘/Ctrl+Enter).
3. **Comment on an image or chart**: press **Pick image**, then click an `img`/`svg`/`canvas`/`figure` (Esc cancels).
4. **Threads**: **Reply** on a card adds another comment to the same highlight; every comment has its own **Edit** / **Delete**. Deleting the last comment of a thread removes the highlight. Clicking a card scrolls to its highlight; clicking a highlight selects its card.
5. **Export .md** (paste into the LLM) or **Export .json**, plus **Download original HTML** to send the untouched report alongside.

Each exported thread has the exact `quote`, the text just `before`/`after` it, a CSS `selector`, the heading trail (`section`) and its comments in order, plus instructions telling the LLM how to use them.

Notes: comments live only in the open page (export before closing; the page warns you). The report's own scripts run inside the annotator, so only open reports you trust.
