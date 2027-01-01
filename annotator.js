/*
annotator.js: annotate an HTML report, swap comments and replies with an LLM by copy/paste.

Reads:  one .html file chosen by the user (read locally in the browser, never uploaded);
        replies pasted from an LLM chat (a ```json block: {"replies": [{"thread": 3, "text": "..."}]}).
Shows:  the report inside an iframe (#report), comment threads in the sidebar (#list).
Saves:  localStorage "llmc:review:<hash of the file's text>" = {fileName, fileHash, savedAt, nextId,
        nextCommentId, annotations}, after every change. Reopening the same file restores it;
        opening a new version offers to carry an older review over.
Writes: clipboard: Markdown feedback plus reply instructions ("Copy for LLM").
        downloads: <report>.feedback.md, <report>.feedback.json ({source, exported, how_to_match, threads}),
        <report>.html (the original file exactly as opened).

An annotation (one thread on one highlight) is a plain object:
  id         integer, stable: the "thread" number shown to the user and the LLM
  kind       "text" (a highlighted text range) or "element" (an image, svg, canvas, ...)
  quote      the exact highlighted text (whitespace collapsed), or a description of the element
  before     up to CONTEXT_CHARS of report text right before the quote ("" for elements)
  after      up to CONTEXT_CHARS of report text right after the quote ("" for elements)
  selector   CSS selector of the enclosing element in the rendered report DOM
  elementId  the picked element's own id, or "" (elements only; used to find it again)
  section    heading trail to the location, e.g. "Results > Ablations"
  comments   [{id, author: "user" | "llm", text, created}] in the order written
  placed     false when the quote could not be found in the open file (runtime, recomputed on load)
*/

const CONTEXT_CHARS = 60;
const MARK_CLASS = "llmc-mark";
const PICKED_CLASS = "llmc-picked";
const FLASH_CLASS = "llmc-flash";
const PICKMODE_CLASS = "llmc-pickmode";
const ID_ATTR = "data-llmc-id";
const PICKABLE = "img, svg, canvas, video, picture, figure";
const SKIP_TEXT_IN = "script, style, noscript, template";
const BLOCKS = "p, li, td, th, dt, dd, div, section, article, header, footer, nav, aside, main, " +
  "h1, h2, h3, h4, h5, h6, blockquote, pre, figure, figcaption, caption, summary, details, " +
  "table, tr, ul, ol, dl, form, label, button, svg text, svg title, svg desc";
const XHTML_NS = "http://www.w3.org/1999/xhtml";
const STORAGE_PREFIX = "llmc:review:";
const AUTHOR_NAMES = {user: "You", llm: "LLM"};

// Injected at the top of the displayed copy only: documents shown through srcdoc cannot call
// history.replaceState / pushState (SecurityError), which breaks tabs in some reports.
const HISTORY_GUARD =
  "<script data-llmc>(function(){var h=window.history;['pushState','replaceState'].forEach(function(k){" +
  "var f=h[k];h[k]=function(){try{return f.apply(h,arguments);}catch(e){}};});})();</script>";

const HOW_TO_MATCH =
  "Each thread refers to one spot in the HTML report and holds the comments on it in the order written " +
  "(by 'You', the reviewer, and 'LLM', earlier replies from an assistant); " +
  "later comments add to or refine earlier ones, so address the thread as a whole. " +
  "'quote' is the exact text the reviewer highlighted (whitespace collapsed to single spaces); " +
  "search for it in the page's visible text. If it occurs more than once, use 'before' and 'after' " +
  "(the text immediately around it) to pick the right occurrence. " +
  "For images and charts (kind = element) the quote describes the element instead: tag, alt, title, caption, labels. " +
  "'selector' is a CSS selector for the enclosing element in the rendered page (after the page's own scripts ran), " +
  "and 'section' is the trail of headings leading to it.";

const REPLY_INSTRUCTIONS = [
  "## How to reply",
  "",
  "Reply to every thread whose status is **needs reply**. Keep each reply short: say what you would change and how, " +
    "or why not, or ask a question if the comment is unclear. You do not need the annotation tool's code.",
  "",
  "Put all replies in **one** fenced code block tagged `json`, in exactly this shape, so the reviewer can paste your " +
    "whole answer back into their tool (it finds the block by itself):",
  "",
  "```json",
  "{\"replies\": [",
  "  {\"thread\": 3, \"text\": \"Your reply to thread 3.\"},",
  "  {\"thread\": 5, \"text\": \"Your reply to thread 5.\"}",
  "]}",
  "```",
  "",
  "Use the thread numbers shown above. Reply text is plain text; use \\n for line breaks inside the JSON string. " +
    "Anything outside the block (a short summary, for example) is fine. " +
    "Only if the reviewer asks for a revised report: give back the complete HTML file, changing only what the " +
    "comments ask for, and keep the JSON replies block as well.",
  "",
].join("\n");

const ANNOTATOR_CSS =
  "mark." + MARK_CLASS + "{background:#ffe066;color:#111;border-radius:2px;cursor:pointer}" +
  "." + PICKED_CLASS + "{outline:3px solid #f5a623!important;outline-offset:2px;cursor:pointer}" +
  "mark." + MARK_CLASS + "." + FLASH_CLASS + "{background:#ff9f1c}" +
  "." + PICKED_CLASS + "." + FLASH_CLASS + "{outline-color:#e8590c!important;outline-width:5px!important}" +
  "body." + PICKMODE_CLASS + " :is(" + PICKABLE + "):hover{outline:3px dashed #1c7ed6!important;outline-offset:2px;cursor:crosshair}";

const state = {
  fileName: "",
  fileHash: "",           // hashText of the file: its saved review lives under STORAGE_PREFIX + fileHash
  originalHtml: "",       // the file's text exactly as opened
  sessionStarted: false,  // true once the saved review (if any) was applied to the loaded report
  annotations: [],
  nextId: 1,              // next annotation (thread) id
  nextCommentId: 1,       // next comment id, unique across threads
  pendingRange: null,     // selected text the "Add comment" popup is offered for
  draft: null,            // {info, range} or {info, element}: composed but not saved yet
  editingCommentId: null, // id of the comment being edited
  replyingId: null,       // id of the thread with an open reply box
  activeId: null,         // id of the thread last focused
  pickMode: false,        // true while "Pick image" is on: clicks select an element
};

function byId(id) {
  return document.getElementById(id);
}

function reportDoc() {
  return byId("report").contentDocument;
}

function collapseSpace(text) {
  return text.replace(/\s+/g, " ");
}

function showNotice(text) {
  // One status line at the top of the sidebar ("Restored 5 threads", "Added 3 replies", ...).
  byId("notice").textContent = text;
  byId("notice").hidden = false;
}

// ---------- loading ----------

function init() {
  // Bind toolbar, composer, dialog and list events. Called once on page load.
  byId("file").addEventListener("change", onFileChosen);
  byId("pick").addEventListener("click", onTogglePick);
  byId("copy-llm").addEventListener("click", onCopyForLlm);
  byId("paste-reply").addEventListener("click", onOpenPaste);
  byId("paste-apply").addEventListener("click", onApplyPaste);
  byId("paste-cancel").addEventListener("click", onClosePaste);
  byId("carry-list").addEventListener("click", onCarryClick);
  byId("carry-fresh").addEventListener("click", onStartFresh);
  byId("export-md").addEventListener("click", onExportMarkdown);
  byId("export-json").addEventListener("click", onExportJson);
  byId("download-html").addEventListener("click", onDownloadOriginal);
  byId("add-comment").addEventListener("mousedown", onPopupMouseDown);
  byId("add-comment").addEventListener("click", onAddCommentClick);
  byId("composer-save").addEventListener("click", saveDraft);
  byId("composer-cancel").addEventListener("click", closeComposer);
  byId("composer-text").addEventListener("keydown", onComposerKeyDown);
  byId("list").addEventListener("click", onListClick);
  byId("list").addEventListener("keydown", onListKeyDown);
  byId("report").addEventListener("load", onReportLoaded);
  document.addEventListener("keydown", onKeyDown);
  renderList();
}

async function onFileChosen(event) {
  // Read the chosen file as text and hand it to loadReport. The current review is already saved.
  const input = event.target;
  const file = input.files[0];
  if (!file) {
    return;
  }
  const html = await file.text();
  loadReport(file.name, html);
  input.value = "";
}

function loadReport(fileName, html) {
  // Reset the in-memory review and render html in the iframe via srcdoc.
  // The saved review for this file (if any) is applied in onReportLoaded, once the DOM exists.
  state.fileName = fileName;
  state.fileHash = hashText(html);
  state.originalHtml = html;
  state.sessionStarted = false;
  state.annotations = [];
  state.nextId = 1;
  state.nextCommentId = 1;
  state.draft = null;
  state.editingCommentId = null;
  state.replyingId = null;
  state.activeId = null;
  hidePopup();
  closeComposer();
  setPickMode(false);
  byId("notice").hidden = true;
  byId("filename").textContent = fileName;
  byId("empty").hidden = true;
  byId("report").hidden = false;
  byId("report").srcdoc = guardedHtml(html);
  renderList();
}

function guardedHtml(html) {
  // Return html with HISTORY_GUARD inserted right after <head> (or <html>, or at the very start).
  const head = html.match(/<head[^>]*>/i);
  if (head) {
    const at = head.index + head[0].length;
    return html.slice(0, at) + HISTORY_GUARD + html.slice(at);
  }
  const root = html.match(/<html[^>]*>/i);
  if (root) {
    const at = root.index + root[0].length;
    return html.slice(0, at) + HISTORY_GUARD + html.slice(at);
  }
  return HISTORY_GUARD + html;
}

function onReportLoaded() {
  // Iframe finished loading: inject styles, listen for selections and clicks, then restore or offer a review.
  const doc = reportDoc();
  if (!doc || !doc.body || !state.fileName) {
    return;
  }
  injectAnnotatorStyles(doc);
  doc.addEventListener("mouseup", onReportMouseUp);
  doc.addEventListener("click", onReportClick, true);
  doc.addEventListener("keydown", onKeyDown);
  doc.addEventListener("mousedown", onReportMouseDown);
  byId("report").contentWindow.addEventListener("scroll", positionPopup);
  if (!state.sessionStarted) {
    state.sessionStarted = true;
    startSession();
  }
}

function injectAnnotatorStyles(doc) {
  // Add a <style> with the highlight and picked-element looks to the report document.
  const style = doc.createElement("style");
  style.setAttribute("data-llmc", "");
  style.textContent = ANNOTATOR_CSS;
  doc.head.appendChild(style);
}

// ---------- saved reviews (localStorage) ----------

function hashText(text) {
  // 53-bit string hash (cyrb53) as hex: identifies a file's exact contents. Not cryptographic.
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i = i + 1) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
}

function readSession(key) {
  // Return the saved review stored under key, or null.
  const text = localStorage.getItem(key);
  if (!text) {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    return null;
  }
}

function saveSession() {
  // Save the open file's review. Called after every change; also saves an empty review
  // (so "Start fresh" is remembered and the carry-over question is not asked again).
  if (!state.fileHash) {
    return;
  }
  const session = {
    fileName: state.fileName,
    fileHash: state.fileHash,
    savedAt: new Date().toISOString(),
    nextId: state.nextId,
    nextCommentId: state.nextCommentId,
    annotations: state.annotations,
  };
  try {
    localStorage.setItem(STORAGE_PREFIX + state.fileHash, JSON.stringify(session));
  } catch (error) {
    showNotice("Could not save in the browser (" + error.name + "). Use Export .json to keep your comments.");
  }
}

function startSession() {
  // Restore this file's saved review; otherwise offer to carry over another saved review.
  const saved = readSession(STORAGE_PREFIX + state.fileHash);
  if (saved) {
    const counts = applySession(saved);
    if (counts.total > 0) {
      showNotice("Restored " + counts.total + " thread(s) saved " + formatDateTime(saved.savedAt) + "." + missingNote(counts));
    }
    return;
  }
  const others = listOtherSessions();
  if (others.length > 0) {
    openCarryDialog(others);
  }
}

function applySession(session) {
  // Load a saved review's threads into state and put their highlights on the open report.
  // Returns {total, placed, missing}.
  state.annotations = session.annotations;
  let maxThread = 0;
  let maxComment = 0;
  for (const annotation of state.annotations) {
    maxThread = Math.max(maxThread, annotation.id);
    if (!annotation.elementId) {
      annotation.elementId = "";
    }
    for (const comment of annotation.comments) {
      maxComment = Math.max(maxComment, comment.id);
      if (!comment.author) {
        comment.author = "user";
      }
    }
  }
  state.nextId = Math.max(session.nextId || 1, maxThread + 1);
  state.nextCommentId = Math.max(session.nextCommentId || 1, maxComment + 1);
  const counts = placeAll();
  renderList();
  return counts;
}

function listOtherSessions() {
  // Saved reviews with at least one thread, other than the open file's. Same file name first, then newest.
  const found = [];
  for (let i = 0; i < localStorage.length; i = i + 1) {
    const key = localStorage.key(i);
    if (key.startsWith(STORAGE_PREFIX) && key !== STORAGE_PREFIX + state.fileHash) {
      const session = readSession(key);
      if (session && session.annotations && session.annotations.length > 0) {
        found.push({key: key, session: session});
      }
    }
  }
  found.sort(compareSessions);
  return found;
}

function compareSessions(a, b) {
  // Sort order for listOtherSessions.
  const aSame = a.session.fileName === state.fileName;
  const bSame = b.session.fileName === state.fileName;
  if (aSame !== bSame) {
    if (aSame) {
      return -1;
    }
    return 1;
  }
  if (a.session.savedAt < b.session.savedAt) {
    return 1;
  }
  if (a.session.savedAt > b.session.savedAt) {
    return -1;
  }
  return 0;
}

function missingNote(counts) {
  if (counts.missing === 0) {
    return "";
  }
  return " " + counts.missing + " could not be found in this file and " + plural(counts.missing, "is", "are") + " marked.";
}

// ---------- carrying a review onto a new version ----------

function openCarryDialog(others) {
  // Ask which saved review to continue on this file, or to start fresh.
  const list = byId("carry-list");
  list.textContent = "";
  for (const entry of others) {
    const session = entry.session;
    const item = document.createElement("li");
    const label = document.createElement("div");
    label.className = "carry-label";
    label.textContent = session.fileName + " · " + session.annotations.length + " thread(s) · saved " + formatDateTime(session.savedAt);
    const button = document.createElement("button");
    button.type = "button";
    button.className = "primary";
    button.textContent = "Continue this review";
    button.dataset.key = entry.key;
    item.appendChild(label);
    item.appendChild(button);
    list.appendChild(item);
  }
  byId("carry-dialog").showModal();
}

function onCarryClick(event) {
  const button = event.target.closest("button[data-key]");
  if (!button) {
    return;
  }
  carryFrom(button.dataset.key);
}

function carryFrom(key) {
  // Copy a saved review's threads onto the open file and save them under the open file. The old review stays.
  const session = readSession(key);
  byId("carry-dialog").close();
  if (!session) {
    return;
  }
  const counts = applySession(session);
  saveSession();
  showNotice("Moved " + counts.total + " thread(s) from " + session.fileName + ": " + counts.placed + " placed." + missingNote(counts));
}

function onStartFresh() {
  byId("carry-dialog").close();
  saveSession();
}

// ---------- putting saved threads back on the report ----------

function placeAll() {
  // Highlight every thread in the open report; set annotation.placed. Returns {total, placed, missing}.
  const doc = reportDoc();
  let placed = 0;
  for (const annotation of state.annotations) {
    annotation.placed = placeThread(doc, annotation);
    if (annotation.placed) {
      placed = placed + 1;
    }
  }
  const total = state.annotations.length;
  return {total: total, placed: placed, missing: total - placed};
}

function placeThread(doc, annotation) {
  // Find the thread's text (or element) in doc, refresh its context and selector, and highlight it.
  // Returns false if it cannot be found; the thread is kept either way.
  if (annotation.kind === "element") {
    const el = findElement(doc, annotation);
    if (!el) {
      return false;
    }
    annotation.selector = cssPath(el);
    annotation.section = sectionTrail(el);
    markElement(el, annotation.id);
    return true;
  }
  const range = findQuote(doc, annotation);
  if (!range) {
    return false;
  }
  const info = describeRange(range);
  annotation.before = info.before;
  annotation.after = info.after;
  annotation.selector = info.selector;
  annotation.section = info.section;
  wrapRange(range, annotation.id);
  return true;
}

function findElement(doc, annotation) {
  // The picked element again: by its own id first, then by selector if that lands on an image-like element.
  if (annotation.elementId) {
    const byElementId = doc.getElementById(annotation.elementId);
    if (byElementId) {
      return byElementId;
    }
  }
  let el = null;
  try {
    el = doc.querySelector(annotation.selector);
  } catch (error) {
    return null;
  }
  if (el && el.matches(PICKABLE)) {
    return el;
  }
  return null;
}

function findQuote(doc, annotation) {
  // Return a Range for annotation.quote in doc, or null if the text is gone.
  // Whitespace is ignored on both sides; among repeats, the one whose surrounding text best
  // matches annotation.before / annotation.after wins. Adapted from PLAN.md Appendix A.
  const places = [];
  const chars = [];
  for (const piece of textPieces(doc.body)) {
    const data = piece.node.data;
    for (let i = 0; i < data.length; i = i + 1) {
      if (!/\s/.test(data[i])) {
        places.push([piece.node, i]);
        chars.push(data[i]);
      }
    }
  }
  const text = chars.join("");
  const quote = annotation.quote.replace(/\s+/g, "");
  const before = annotation.before.replace(/\s+/g, "");
  const after = annotation.after.replace(/\s+/g, "");
  if (quote === "") {
    return null;
  }
  let best = -1;
  let bestScore = -1;
  let at = text.indexOf(quote);
  while (at >= 0) {
    let score = 0;
    while (score < before.length && text[at - 1 - score] === before[before.length - 1 - score]) {
      score = score + 1;
    }
    const end = at + quote.length;
    let afterScore = 0;
    while (afterScore < after.length && text[end + afterScore] === after[afterScore]) {
      afterScore = afterScore + 1;
    }
    score = score + afterScore;
    if (score > bestScore) {
      best = at;
      bestScore = score;
    }
    at = text.indexOf(quote, at + 1);
  }
  if (best < 0) {
    return null;
  }
  const range = doc.createRange();
  const last = places[best + quote.length - 1];
  range.setStart(places[best][0], places[best][1]);
  range.setEnd(last[0], last[1] + 1);
  return range;
}

// ---------- capturing a highlight ----------

function onReportMouseUp(event) {
  // If the user just selected non-empty text (and pick mode is off), offer the "Add comment" popup.
  if (state.pickMode) {
    return;
  }
  const selection = reportDoc().getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
    hidePopup();
    return;
  }
  const range = selection.getRangeAt(0).cloneRange();
  if (range.toString().trim() === "") {
    hidePopup();
    return;
  }
  showPopup(range);
}

function onReportMouseDown(event) {
  // A new click in the report starts a new selection (or none): drop the old popup.
  hidePopup();
}

function showPopup(range) {
  // Remember range and show the floating "Add comment" button just below the selection.
  state.pendingRange = range;
  byId("add-comment").hidden = false;
  positionPopup();
}

function positionPopup() {
  // Place the popup under the end of the pending selection, in the stage's coordinates.
  // Hide it while the selection is scrolled out of view.
  const popup = byId("add-comment");
  const range = state.pendingRange;
  if (!range) {
    return;
  }
  const rects = range.getClientRects();
  let rect = range.getBoundingClientRect();
  if (rects.length > 0) {
    rect = rects[rects.length - 1];
  }
  const frame = byId("report");
  const visible = rect.bottom > 0 && rect.top < frame.clientHeight;
  popup.hidden = !visible;
  const left = Math.max(4, Math.min(rect.right - popup.offsetWidth / 2, frame.clientWidth - popup.offsetWidth - 4));
  popup.style.left = left + "px";
  popup.style.top = (rect.bottom + 8) + "px";
}

function hidePopup() {
  state.pendingRange = null;
  byId("add-comment").hidden = true;
}

function onPopupMouseDown(event) {
  // Keep the report's selection alive while the popup button is pressed.
  event.preventDefault();
}

function onAddCommentClick() {
  // Open the composer for the selection the popup was offered for.
  const range = state.pendingRange;
  hidePopup();
  if (!range) {
    return;
  }
  openComposer({info: describeRange(range), range: range});
}

function onReportClick(event) {
  // Pick mode: select the clicked image-like element and open the composer.
  // Otherwise: clicking an existing highlight focuses its comment in the sidebar.
  const target = event.target;
  if (!target.closest) {
    return;
  }
  if (state.pickMode) {
    event.preventDefault();
    event.stopPropagation();
    const el = target.closest(PICKABLE);
    if (!el) {
      return;
    }
    setPickMode(false);
    openComposer({info: describeElement(el), element: el});
    return;
  }
  const marked = target.closest("[" + ID_ATTR + "]");
  if (marked) {
    const selection = reportDoc().getSelection();
    if (selection && !selection.isCollapsed) {
      return;
    }
    focusAnnotation(Number(marked.getAttribute(ID_ATTR)), {scrollReport: false});
  }
}

function describeRange(range) {
  // Return {kind: "text", quote, before, after, selector, section} for a text Range.
  let el = range.commonAncestorContainer;
  if (el.nodeType !== Node.ELEMENT_NODE) {
    el = el.parentElement;
  }
  while (el.classList.contains(MARK_CLASS) && el.parentElement) {
    el = el.parentElement;
  }
  const around = textAround(range, CONTEXT_CHARS);
  return {
    kind: "text",
    quote: around.quote,
    before: around.before,
    after: around.after,
    selector: cssPath(el),
    elementId: "",
    section: sectionTrail(el),
  };
}

function describeElement(el) {
  // Return {kind: "element", quote, before: "", after: "", selector, section}.
  // quote names the element: tag plus alt / aria-label / <title> / caption / visible text.
  const parts = [];
  const alt = el.getAttribute("alt");
  if (alt) {
    parts.push("alt: " + alt);
  }
  const label = el.getAttribute("aria-label");
  if (label) {
    parts.push("aria-label: " + label);
  }
  const titleAttr = el.getAttribute("title");
  if (titleAttr) {
    parts.push("title: " + titleAttr);
  }
  const titleEl = el.querySelector(":scope > title");
  if (titleEl && titleEl.textContent.trim()) {
    parts.push("title: " + collapseSpace(titleEl.textContent).trim());
  }
  const src = el.getAttribute("src");
  if (src && !src.startsWith("data:")) {
    parts.push("src: " + src);
  }
  const figure = el.closest("figure");
  if (figure) {
    const caption = figure.querySelector("figcaption");
    if (caption && caption.textContent.trim()) {
      parts.push("caption: " + collapseSpace(caption.textContent).trim().slice(0, 200));
    }
  }
  const text = elementText(el);
  if (text) {
    parts.push("text: " + text.slice(0, 160));
  }
  let quote = "<" + el.localName + ">";
  if (parts.length > 0) {
    quote = quote + " " + parts.join(" | ");
  }
  return {
    kind: "element",
    quote: quote,
    before: "",
    after: "",
    selector: cssPath(el),
    elementId: el.id,
    section: sectionTrail(el),
  };
}

function blockOf(node) {
  // The nearest block-like ancestor of a text node; text from different blocks gets a space between.
  return node.parentElement.closest(BLOCKS);
}

function textPieces(root) {
  // Return [{node, sep}] for the text nodes under root in document order, skipping script/style text.
  // sep is " " when the node starts a new block (paragraph, cell, svg label...), else "".
  const pieces = [];
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let lastBlock = null;
  let node = walker.nextNode();
  while (node) {
    if (!node.parentElement.closest(SKIP_TEXT_IN)) {
      const block = blockOf(node);
      let sep = "";
      if (lastBlock !== null && block !== lastBlock) {
        sep = " ";
      }
      pieces.push({node: node, sep: sep});
      lastBlock = block;
    }
    node = walker.nextNode();
  }
  return pieces;
}

function elementText(el) {
  // Visible-ish text of an element with spaces between blocks, whitespace collapsed.
  const parts = [];
  for (const piece of textPieces(el)) {
    parts.push(piece.sep + piece.node.data);
  }
  return collapseSpace(parts.join("")).trim();
}

function textAround(range, maxChars) {
  // Return {quote, before, after}: the range's text and the report text adjacent to it,
  // skipping script/style text and putting a space between blocks.
  const doc = range.startContainer.ownerDocument;
  const beforeParts = [];
  const quoteParts = [];
  const afterParts = [];
  for (const piece of textPieces(doc.body)) {
    const node = piece.node;
    const isStart = node === range.startContainer;
    const isEnd = node === range.endContainer;
    if (isStart) {
      beforeParts.push(piece.sep + node.data.slice(0, range.startOffset));
    }
    if (isEnd) {
      afterParts.push(node.data.slice(range.endOffset));
    }
    if (isStart && isEnd) {
      quoteParts.push(node.data.slice(range.startOffset, range.endOffset));
    } else if (isStart) {
      quoteParts.push(node.data.slice(range.startOffset));
    } else if (isEnd) {
      quoteParts.push(piece.sep + node.data.slice(0, range.endOffset));
    } else if (range.comparePoint(node, 0) < 0) {
      beforeParts.push(piece.sep + node.data);
    } else if (range.comparePoint(node, 0) > 0) {
      afterParts.push(piece.sep + node.data);
    } else {
      quoteParts.push(piece.sep + node.data);
    }
  }
  const before = collapseSpace(beforeParts.join("")).trimStart();
  const quote = collapseSpace(quoteParts.join("")).trim();
  const after = collapseSpace(afterParts.join("")).trimEnd();
  return {quote: quote, before: before.slice(-maxChars), after: after.slice(0, maxChars)};
}

function cssPath(el) {
  // Return a selector for el: nearest ancestor with an id, then tag:nth-of-type steps.
  // Our own <mark> wrappers are skipped so the path matches the report's own DOM.
  const steps = [];
  let current = el;
  while (current && current.nodeType === Node.ELEMENT_NODE && current.localName !== "html") {
    if (current.classList.contains(MARK_CLASS)) {
      current = current.parentElement;
      continue;
    }
    if (current.id) {
      steps.unshift("#" + CSS.escape(current.id));
      break;
    }
    const tag = current.localName;
    if (tag === "body") {
      steps.unshift("body");
      break;
    }
    let index = 0;
    let total = 0;
    for (const sibling of current.parentElement.children) {
      if (sibling.localName === tag && !sibling.classList.contains(MARK_CLASS)) {
        total = total + 1;
        if (sibling === current) {
          index = total;
        }
      }
    }
    if (total > 1) {
      steps.unshift(tag + ":nth-of-type(" + index + ")");
    } else {
      steps.unshift(tag);
    }
    current = current.parentElement;
  }
  return steps.join(" > ");
}

function sectionTrail(el) {
  // Return headings leading to el, e.g. "AnyCut results > Ablations", from h1-h4 before it.
  const trail = [];
  for (const heading of el.ownerDocument.querySelectorAll("h1, h2, h3, h4")) {
    const position = heading.compareDocumentPosition(el);
    const precedes = (position & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    const contains = (position & Node.DOCUMENT_POSITION_CONTAINED_BY) !== 0;
    if (!precedes && !contains && heading !== el) {
      break;
    }
    const level = Number(heading.localName[1]);
    trail.length = Math.min(trail.length, level - 1);
    trail[level - 1] = collapseSpace(heading.textContent).trim().slice(0, 80);
  }
  const names = [];
  for (const name of trail) {
    if (name) {
      names.push(name);
    }
  }
  return names.join(" > ");
}

// ---------- applying / removing highlights in the report ----------

function wrapRange(range, id) {
  // Wrap every text node piece inside range in <mark class=MARK_CLASS data-llmc-id=id>.
  // Whitespace-only nodes, script/style text and SVG text are left alone (wrapping them breaks layout).
  const doc = range.startContainer.ownerDocument;
  const pieces = [];
  const root = range.commonAncestorContainer;
  if (root.nodeType === Node.TEXT_NODE) {
    pieces.push({node: root, start: range.startOffset, end: range.endOffset});
  } else {
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      if (range.intersectsNode(node)) {
        let start = 0;
        let end = node.length;
        if (node === range.startContainer) {
          start = range.startOffset;
        }
        if (node === range.endContainer) {
          end = range.endOffset;
        }
        pieces.push({node: node, start: start, end: end});
      }
      node = walker.nextNode();
    }
  }
  for (const piece of pieces) {
    let node = piece.node;
    const parent = node.parentElement;
    if (piece.start >= piece.end || node.data.slice(piece.start, piece.end).trim() === "") {
      continue;
    }
    if (parent.closest(SKIP_TEXT_IN) || parent.namespaceURI !== XHTML_NS) {
      continue;
    }
    if (piece.end < node.length) {
      node.splitText(piece.end);
    }
    if (piece.start > 0) {
      node = node.splitText(piece.start);
    }
    const mark = doc.createElement("mark");
    mark.className = MARK_CLASS;
    mark.setAttribute(ID_ATTR, String(id));
    node.parentNode.insertBefore(mark, node);
    mark.appendChild(node);
  }
}

function markElement(el, id) {
  // Tag a picked element with PICKED_CLASS and data-llmc-id=id.
  el.classList.add(PICKED_CLASS);
  el.setAttribute(ID_ATTR, String(id));
}

function removeHighlight(id) {
  // Unwrap the <mark>s of annotation id (restoring the text) or untag its element.
  const doc = reportDoc();
  if (!doc) {
    return;
  }
  for (const mark of doc.querySelectorAll("mark." + MARK_CLASS + "[" + ID_ATTR + '="' + id + '"]')) {
    const parent = mark.parentNode;
    while (mark.firstChild) {
      parent.insertBefore(mark.firstChild, mark);
    }
    parent.removeChild(mark);
    parent.normalize();
  }
  for (const el of doc.querySelectorAll("." + PICKED_CLASS + "[" + ID_ATTR + '="' + id + '"]')) {
    el.classList.remove(PICKED_CLASS);
    el.removeAttribute(ID_ATTR);
  }
}

// ---------- composer and sidebar ----------

function openComposer(draft) {
  // Show the draft's quote and an empty comment box in the sidebar.
  state.draft = draft;
  byId("composer-quote").textContent = shorten(draft.info.quote, 300);
  byId("composer-section").textContent = draft.info.section;
  byId("composer-text").value = "";
  byId("composer").hidden = false;
  byId("composer-text").focus();
}

function closeComposer() {
  // Hide the composer, drop the draft, clear the report selection.
  state.draft = null;
  byId("composer").hidden = true;
  byId("composer-text").value = "";
  const doc = reportDoc();
  if (doc && doc.getSelection()) {
    doc.getSelection().removeAllRanges();
  }
}

function makeComment(text, author) {
  // Return a new comment {id, author, text, created} with a fresh id. author is "user" or "llm".
  const comment = {id: state.nextCommentId, author: author, text: text, created: new Date().toISOString()};
  state.nextCommentId = state.nextCommentId + 1;
  return comment;
}

function findThread(id) {
  for (const annotation of state.annotations) {
    if (annotation.id === id) {
      return annotation;
    }
  }
  return null;
}

function findCommentThread(commentId) {
  // Return the annotation (thread) that holds comment commentId, or null.
  for (const annotation of state.annotations) {
    for (const comment of annotation.comments) {
      if (comment.id === commentId) {
        return annotation;
      }
    }
  }
  return null;
}

function saveDraft() {
  // Turn the draft plus typed comment into a new thread, highlight it, re-render the list.
  const draft = state.draft;
  const text = byId("composer-text").value.trim();
  if (!draft) {
    return;
  }
  if (text === "") {
    byId("composer-text").focus();
    return;
  }
  const info = draft.info;
  const annotation = {
    id: state.nextId,
    kind: info.kind,
    quote: info.quote,
    before: info.before,
    after: info.after,
    selector: info.selector,
    elementId: info.elementId,
    section: info.section,
    comments: [makeComment(text, "user")],
    placed: true,
  };
  state.nextId = state.nextId + 1;
  if (draft.range) {
    wrapRange(draft.range, annotation.id);
  } else {
    markElement(draft.element, annotation.id);
  }
  state.annotations.push(annotation);
  state.activeId = annotation.id;
  closeComposer();
  saveSession();
  renderList();
}

function shorten(text, maxChars) {
  if (text.length <= maxChars) {
    return text;
  }
  return text.slice(0, maxChars - 1) + "…";
}

function makeButton(label, action, id) {
  // A small button handled by onListClick; id is a thread id or a comment id depending on action.
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.dataset.action = action;
  button.dataset.id = String(id);
  return button;
}

function formatDateTime(iso) {
  const date = new Date(iso);
  return date.toLocaleString([], {month: "short", day: "numeric", hour: "2-digit", minute: "2-digit"});
}

function renderComment(comment) {
  // One comment inside a thread card: author and date, text (or an edit box), Edit and Delete.
  const id = comment.id;
  const item = document.createElement("li");
  item.className = "comment-item";
  if (comment.author === "llm") {
    item.classList.add("by-llm");
  }
  item.dataset.commentId = String(id);

  const meta = document.createElement("div");
  meta.className = "comment-meta";
  meta.textContent = AUTHOR_NAMES[comment.author] + " · " + formatDateTime(comment.created);
  item.appendChild(meta);

  const actions = document.createElement("div");
  actions.className = "card-actions";
  if (id === state.editingCommentId) {
    const box = document.createElement("textarea");
    box.className = "edit-box";
    box.rows = 3;
    box.value = comment.text;
    item.appendChild(box);
    actions.appendChild(makeButton("Save", "save-edit", id));
    actions.appendChild(makeButton("Cancel", "cancel-edit", id));
  } else {
    const text = document.createElement("p");
    text.className = "comment";
    text.textContent = comment.text;
    item.appendChild(text);
    actions.appendChild(makeButton("Edit", "edit", id));
    actions.appendChild(makeButton("Delete", "delete", id));
  }
  item.appendChild(actions);
  return item;
}

function renderCard(annotation) {
  // One thread card: thread number, kind, section, quote, its comments, then a Reply button or box.
  const id = annotation.id;
  const card = document.createElement("li");
  card.className = "card";
  if (id === state.activeId) {
    card.classList.add("active");
  }
  card.dataset.id = String(id);

  const head = document.createElement("div");
  head.className = "card-head";
  head.dataset.action = "focus";
  head.dataset.id = String(id);
  let kindLabel = "text";
  if (annotation.kind === "element") {
    kindLabel = "image";
  }
  head.textContent = "#" + id + " · " + kindLabel;
  if (annotation.section) {
    head.textContent = head.textContent + " · " + annotation.section;
  }
  card.appendChild(head);

  if (annotation.placed === false) {
    const missing = document.createElement("p");
    missing.className = "missing";
    missing.textContent = "Not found in this version of the report.";
    card.appendChild(missing);
  }

  const quote = document.createElement("blockquote");
  quote.textContent = shorten(annotation.quote, 220);
  quote.dataset.action = "focus";
  quote.dataset.id = String(id);
  card.appendChild(quote);

  const thread = document.createElement("ol");
  thread.className = "thread";
  for (const comment of annotation.comments) {
    thread.appendChild(renderComment(comment));
  }
  card.appendChild(thread);

  const footer = document.createElement("div");
  footer.className = "card-actions reply-row";
  if (id === state.replyingId) {
    const box = document.createElement("textarea");
    box.className = "reply-box";
    box.rows = 3;
    box.placeholder = "Reply… (⌘/Ctrl+Enter to send)";
    card.appendChild(box);
    footer.appendChild(makeButton("Reply", "save-reply", id));
    footer.appendChild(makeButton("Cancel", "cancel-reply", id));
  } else {
    footer.appendChild(makeButton("Reply", "reply", id));
  }
  card.appendChild(footer);
  return card;
}

function renderList() {
  // Rebuild the sidebar thread cards and the toolbar's enabled states.
  const list = byId("list");
  const count = state.annotations.length;
  list.textContent = "";
  for (const annotation of state.annotations) {
    list.appendChild(renderCard(annotation));
  }
  byId("count").textContent = String(count);
  byId("list-empty").hidden = count > 0;
  byId("export-md").disabled = count === 0;
  byId("export-json").disabled = count === 0;
  byId("copy-llm").disabled = count === 0;
  byId("paste-reply").disabled = count === 0;
  byId("pick").disabled = !state.fileName;
  byId("download-html").disabled = !state.fileName;
  const box = list.querySelector(".edit-box, .reply-box");
  if (box) {
    box.focus();
  }
}

function onListClick(event) {
  // Dispatch card buttons by data-action. Comment actions carry a comment id, the rest a thread id.
  const target = event.target.closest("[data-action]");
  if (!target) {
    return;
  }
  const action = target.dataset.action;
  const id = Number(target.dataset.id);
  if (action === "edit") {
    startEdit(id);
  } else if (action === "save-edit") {
    const box = target.closest(".comment-item").querySelector(".edit-box");
    saveEdit(id, box.value);
  } else if (action === "cancel-edit") {
    state.editingCommentId = null;
    renderList();
  } else if (action === "delete") {
    deleteComment(id);
  } else if (action === "reply") {
    startReply(id);
  } else if (action === "save-reply") {
    const box = target.closest(".card").querySelector(".reply-box");
    saveReply(id, box.value);
  } else if (action === "cancel-reply") {
    state.replyingId = null;
    renderList();
  } else if (action === "focus") {
    focusAnnotation(id, {scrollReport: true});
  }
}

function onListKeyDown(event) {
  // In an edit or reply box: Cmd/Ctrl+Enter saves, Escape cancels.
  const box = event.target;
  const isEdit = box.classList.contains("edit-box");
  const isReply = box.classList.contains("reply-box");
  if (!isEdit && !isReply) {
    return;
  }
  const save = event.key === "Enter" && (event.metaKey || event.ctrlKey);
  if (save) {
    event.preventDefault();
  }
  if (event.key === "Escape") {
    event.stopPropagation();
  }
  if (isEdit && save) {
    saveEdit(Number(box.closest(".comment-item").dataset.commentId), box.value);
  } else if (isReply && save) {
    saveReply(Number(box.closest(".card").dataset.id), box.value);
  } else if (event.key === "Escape") {
    state.editingCommentId = null;
    state.replyingId = null;
    renderList();
  }
}

function startEdit(commentId) {
  // Turn comment commentId into a textarea prefilled with its text (closes any reply box).
  const thread = findCommentThread(commentId);
  state.editingCommentId = commentId;
  state.replyingId = null;
  if (thread) {
    state.activeId = thread.id;
  }
  renderList();
}

function saveEdit(commentId, text) {
  // Store the new text for comment commentId and re-render. Empty text is ignored.
  const trimmed = text.trim();
  const thread = findCommentThread(commentId);
  if (trimmed === "" || !thread) {
    return;
  }
  for (const comment of thread.comments) {
    if (comment.id === commentId) {
      comment.text = trimmed;
    }
  }
  state.editingCommentId = null;
  saveSession();
  renderList();
}

function startReply(threadId) {
  // Open the reply box at the bottom of thread threadId (closes any edit box).
  state.replyingId = threadId;
  state.editingCommentId = null;
  state.activeId = threadId;
  renderList();
}

function saveReply(threadId, text) {
  // Append a new comment to thread threadId. Empty text is ignored.
  const trimmed = text.trim();
  const thread = findThread(threadId);
  if (trimmed === "" || !thread) {
    return;
  }
  thread.comments.push(makeComment(trimmed, "user"));
  state.replyingId = null;
  saveSession();
  renderList();
}

function deleteComment(commentId) {
  // Remove one comment; removing the last one deletes the thread and its highlight too.
  const thread = findCommentThread(commentId);
  if (!thread) {
    return;
  }
  const isLast = thread.comments.length === 1;
  let message = "Delete this comment?";
  if (isLast) {
    message = "Delete this comment? It is the only one in the thread, so the highlight is removed too.";
  }
  if (!window.confirm(message)) {
    return;
  }
  if (state.editingCommentId === commentId) {
    state.editingCommentId = null;
  }
  if (isLast) {
    removeHighlight(thread.id);
    const kept = [];
    for (const annotation of state.annotations) {
      if (annotation.id !== thread.id) {
        kept.push(annotation);
      }
    }
    state.annotations = kept;
    if (state.replyingId === thread.id) {
      state.replyingId = null;
    }
  } else {
    const keptComments = [];
    for (const comment of thread.comments) {
      if (comment.id !== commentId) {
        keptComments.push(comment);
      }
    }
    thread.comments = keptComments;
  }
  saveSession();
  renderList();
}

function focusAnnotation(id, options) {
  // Scroll the report to annotation id (if options.scrollReport), flash it, and mark its card active.
  state.activeId = id;
  renderList();
  const card = byId("list").querySelector('.card[data-id="' + id + '"]');
  if (card) {
    card.scrollIntoView({block: "nearest", behavior: "smooth"});
  }
  const doc = reportDoc();
  const targets = doc.querySelectorAll("[" + ID_ATTR + '="' + id + '"]');
  if (targets.length === 0) {
    return;
  }
  let details = targets[0].closest("details");
  while (details) {
    details.open = true;
    details = details.parentElement.closest("details");
  }
  if (options.scrollReport) {
    targets[0].scrollIntoView({block: "center", behavior: "smooth"});
  }
  for (const el of targets) {
    el.classList.add(FLASH_CLASS);
  }
  setTimeout(clearFlash, 1200, targets);
}

function clearFlash(elements) {
  for (const el of elements) {
    el.classList.remove(FLASH_CLASS);
  }
}

// ---------- pick mode and keys ----------

function onTogglePick() {
  setPickMode(!state.pickMode);
}

function setPickMode(on) {
  // Turn "Pick image" mode on/off: the report shows hover outlines and clicks pick an element.
  state.pickMode = on;
  if (on) {
    hidePopup();
  }
  byId("pick").setAttribute("aria-pressed", String(on));
  const doc = reportDoc();
  if (doc && doc.body) {
    doc.body.classList.toggle(PICKMODE_CLASS, on);
  }
}

function onComposerKeyDown(event) {
  // Cmd/Ctrl+Enter saves the new comment.
  if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
    event.preventDefault();
    saveDraft();
  }
}

function onKeyDown(event) {
  // Escape leaves pick mode, hides the popup, or closes the composer.
  if (event.key !== "Escape") {
    return;
  }
  if (state.pickMode) {
    setPickMode(false);
  } else if (state.pendingRange) {
    hidePopup();
  } else if (state.draft) {
    closeComposer();
  }
}

// ---------- copy for LLM / paste reply ----------

async function onCopyForLlm() {
  // Copy the feedback plus reply instructions to the clipboard, ready to paste into any LLM chat.
  const text = toMarkdown(buildExport()) + "\n" + REPLY_INSTRUCTIONS;
  const ok = await copyText(text);
  if (ok) {
    showNotice("Copied " + state.annotations.length + " thread(s). Paste them into your LLM chat, then use Paste reply with its answer.");
  } else {
    showNotice("Could not copy to the clipboard. Use Export .md instead.");
  }
}

async function copyText(text) {
  // Write text to the clipboard; falls back to a hidden textarea where the Clipboard API is unavailable.
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (error) {
      // fall through to the fallback below
    }
  }
  const box = document.createElement("textarea");
  box.value = text;
  box.style.position = "fixed";
  box.style.opacity = "0";
  document.body.appendChild(box);
  box.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch (error) {
    ok = false;
  }
  box.remove();
  return ok;
}

function onOpenPaste() {
  byId("paste-text").value = "";
  byId("paste-error").hidden = true;
  byId("paste-dialog").showModal();
  byId("paste-text").focus();
}

function onClosePaste() {
  byId("paste-dialog").close();
}

function onApplyPaste() {
  // Read the replies out of the pasted answer and add them to their threads.
  const parsed = parseReplies(byId("paste-text").value);
  if (parsed.error) {
    byId("paste-error").textContent = parsed.error;
    byId("paste-error").hidden = false;
    return;
  }
  const result = applyReplies(parsed.replies);
  byId("paste-dialog").close();
  saveSession();
  renderList();
  let message = "Added " + result.added + " repl" + plural(result.added, "y", "ies") + ".";
  if (result.unknown.length > 0) {
    message = message + " Skipped unknown thread(s): " + result.unknown.join(", ") + ".";
  }
  if (result.duplicates > 0) {
    message = message + " Ignored " + result.duplicates + " already added.";
  }
  showNotice(message);
}

function plural(count, one, many) {
  if (count === 1) {
    return one;
  }
  return many;
}

function parseReplies(text) {
  // Find the replies in an LLM answer. Tries each ```json block, then the whole text, then the
  // outermost {...}. Returns {replies: [...]} or {error: "..."}.
  const candidates = [];
  const fence = /```[a-zA-Z]*\s*\n([\s\S]*?)```/g;
  let match = fence.exec(text);
  while (match) {
    candidates.push(match[1]);
    match = fence.exec(text);
  }
  candidates.push(text);
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first >= 0 && last > first) {
    candidates.push(text.slice(first, last + 1));
  }
  for (const candidate of candidates) {
    const replies = repliesFrom(candidate);
    if (replies) {
      return {replies: replies};
    }
  }
  return {error: "Could not find a JSON block with \"replies\" in the pasted text. Paste the LLM's whole answer."};
}

function repliesFrom(candidate) {
  // The replies array in one candidate JSON text, or null.
  let data = null;
  try {
    data = JSON.parse(candidate);
  } catch (error) {
    return null;
  }
  if (Array.isArray(data)) {
    return data;
  }
  if (data && Array.isArray(data.replies)) {
    return data.replies;
  }
  return null;
}

function applyReplies(replies) {
  // Append each {thread, text} as an LLM comment. Returns {added, duplicates, unknown: [thread labels]}.
  let added = 0;
  let duplicates = 0;
  const unknown = [];
  for (const reply of replies) {
    const label = String(reply.thread);
    const thread = findThread(Number(label.replace("#", "").trim()));
    let text = "";
    if (typeof reply.text === "string") {
      text = reply.text.trim();
    }
    if (!thread || text === "") {
      unknown.push(label);
      continue;
    }
    if (hasComment(thread, "llm", text)) {
      duplicates = duplicates + 1;
      continue;
    }
    thread.comments.push(makeComment(text, "llm"));
    added = added + 1;
  }
  return {added: added, duplicates: duplicates, unknown: unknown};
}

function hasComment(thread, author, text) {
  for (const comment of thread.comments) {
    if (comment.author === author && comment.text === text) {
      return true;
    }
  }
  return false;
}

// ---------- export ----------

function threadStatus(annotation) {
  // "needs reply" when the reviewer spoke last, else "answered".
  const comments = annotation.comments;
  if (comments.length > 0 && comments[comments.length - 1].author === "llm") {
    return "answered";
  }
  return "needs reply";
}

function buildExport() {
  // Return {source, exported, how_to_match, threads} with only the plain fields.
  // thread = the stable thread number the LLM uses in its replies.
  const threads = [];
  for (const a of state.annotations) {
    const comments = [];
    for (const comment of a.comments) {
      comments.push({author: AUTHOR_NAMES[comment.author], text: comment.text, created: comment.created});
    }
    threads.push({
      thread: a.id,
      status: threadStatus(a),
      found_in_this_version: a.placed !== false,
      kind: a.kind,
      section: a.section,
      selector: a.selector,
      quote: a.quote,
      before: a.before,
      after: a.after,
      comments: comments,
    });
  }
  return {
    source: state.fileName,
    exported: new Date().toISOString(),
    how_to_match: HOW_TO_MATCH,
    threads: threads,
  };
}

function quoteBlock(text) {
  // Prefix every line with "> " so multi-line text stays inside one Markdown blockquote.
  return "> " + text.split("\n").join("\n> ");
}

function toMarkdown(data) {
  // Render buildExport() output as Markdown with matching instructions for the LLM.
  const threads = data.threads;
  let commentCount = 0;
  let waiting = 0;
  for (const t of threads) {
    commentCount = commentCount + t.comments.length;
    if (t.status === "needs reply") {
      waiting = waiting + 1;
    }
  }
  const lines = [];
  lines.push("# Feedback on `" + data.source + "`");
  lines.push("");
  lines.push("Exported " + data.exported + " · " + threads.length + " thread(s), " + commentCount +
    " comment(s), " + waiting + " " + plural(waiting, "needs", "need") + " a reply");
  lines.push("");
  lines.push("**How to match comments to the HTML:** " + data.how_to_match +
    " In 'Context' below, the quoted part is marked as ⟦…⟧.");
  for (const t of threads) {
    lines.push("");
    lines.push("---");
    lines.push("");
    lines.push("## Thread " + t.thread);
    lines.push("");
    lines.push("- **Status:** " + t.status);
    lines.push("- **Kind:** " + t.kind);
    let section = t.section;
    if (!section) {
      section = "(before first heading)";
    }
    lines.push("- **Section:** " + section);
    lines.push("- **Selector:** `" + t.selector + "`");
    if (!t.found_in_this_version) {
      lines.push("- **Note:** this text was not found in the current version of the report; it may have been rewritten.");
    }
    lines.push("");
    lines.push("**Quote:**");
    lines.push("");
    lines.push(quoteBlock(t.quote));
    if (t.kind === "text") {
      lines.push("");
      lines.push("**Context:**");
      lines.push("");
      lines.push(quoteBlock("…" + t.before + "⟦" + t.quote + "⟧" + t.after + "…"));
    }
    lines.push("");
    lines.push("**Comments (oldest first):**");
    for (let i = 0; i < t.comments.length; i = i + 1) {
      const comment = t.comments[i];
      lines.push("");
      lines.push("**[" + (i + 1) + "] " + comment.author + ":** " + comment.text);
    }
  }
  lines.push("");
  return lines.join("\n");
}

function downloadText(fileName, text, mimeType) {
  // Trigger a browser download of text.
  const blob = new Blob([text], {type: mimeType});
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(revokeUrl, 1000, url);
}

function revokeUrl(url) {
  URL.revokeObjectURL(url);
}

function exportBaseName() {
  return state.fileName.replace(/\.[^.]+$/, "");
}

function onExportMarkdown() {
  // Download <report>.feedback.md.
  downloadText(exportBaseName() + ".feedback.md", toMarkdown(buildExport()), "text/markdown");
}

function onDownloadOriginal() {
  // Download the report exactly as it was opened, under its own file name.
  downloadText(state.fileName, state.originalHtml, "text/html");
}

function onExportJson() {
  // Download <report>.feedback.json.
  downloadText(exportBaseName() + ".feedback.json", JSON.stringify(buildExport(), null, 2), "application/json");
}

document.addEventListener("DOMContentLoaded", init);
