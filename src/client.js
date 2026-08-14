/**
 * dsh-katex — browser half (client.js source).
 *
 * A page-level KaTeX post-processor for the DSH Web shell. The conversation
 * already renders `$...$` math through MarkdownText once a message settles,
 * but several text surfaces never reach that pipeline: user messages render
 * through the literal MessageText, tool results and other blocks carry plain
 * text, and the streaming arm of MarkdownText parses without math. This
 * plugin is a DOM-level KaTeX post-processor that covers those surfaces.
 *
 * Safety with the React host:
 * - Streaming messages are skipped: their containers carry `data-streaming`
 *   while a turn runs, and settled MarkdownText renders math itself.
 * - Code blocks (`pre`/`code`) and style/script content are never touched.
 * - The original text node is emptied but NOT removed, and rendered spans are
 *   inserted as siblings, so React can still update or delete the text node
 *   it owns. When React rewrites the text (e.g. a rerender restores the
 *   source), the observer detects the non-empty node under a processed
 *   parent, clears the stale rendered siblings, and re-applies.
 * - A parent marker (`data-dsh-katex`) prevents re-processing the same run;
 *   React rebuilding the subtree clears the marker and the observer starts
 *   over.
 */

import katex from 'katex'

/** Skip markers and containers: code, scripts, and in-flight streaming text. */
const SKIP_SELECTOR = 'pre, code, script, style, textarea, [data-streaming]'

/** Parent marker: any subtree under one is already processed. */
const PROCESSED_MARK = 'data-dsh-katex'

/** Marker on rendered sibling spans so stale copies can be removed. */
const RENDERED_MARK = 'data-dsh-katex-part'

/**
 * Scan one text value for TeX math runs. Order matters: display delimiters
 * (`$$…$$`, `\[…\]`) are tried before inline ones (`$…$`, `\(…\)`) so a
 * `$$` block is never split by the inline matcher, and a leading `\$` escape
 * is excluded via negative lookbehind.
 * @param {string} text - The raw text node value.
 * @returns {Array<{source: string, display: boolean}>|null} Matched runs, or
 *   null when the text holds none.
 */
function findMathRuns(text) {
  const runs = []
  const pattern = /(?<!\\)\$\$([\s\S]+?)\$\$|(?<!\\)\\\[([\s\S]+?)\\\]|(?<!\\)\$([^$\s][^$\n]*?[^$\s])\$|(?<!\\)\\\(([^()\n]+?)\\\)/g
  let match
  while ((match = pattern.exec(text)) !== null) {
    const [, displayDollar, displayBracket, inlineDollar, inlineParen] = match
    if (displayDollar !== undefined) runs.push({ source: displayDollar.trim(), display: true })
    else if (displayBracket !== undefined) runs.push({ source: displayBracket.trim(), display: true })
    else if (inlineDollar !== undefined) runs.push({ source: inlineDollar.trim(), display: false })
    else if (inlineParen !== undefined) runs.push({ source: inlineParen.trim(), display: false })
  }
  return runs.length > 0 ? runs : null
}

/**
 * Render one math run to KaTeX HTML. A parse failure keeps the original
 * source so the reader still sees what was written; the runtime never throws
 * out of this function.
 * @param {{source: string, display: boolean}} run - The math run to render.
 * @returns {string} The KaTeX HTML string, or the original source on failure.
 */
function renderRun(run) {
  try {
    return katex.renderToString(run.source, {
      displayMode: run.display,
      throwOnError: false,
      strict: 'ignore',
    })
  } catch {
    return run.source
  }
}

/**
 * Remove every rendered sibling this plugin inserted under `parent`. Used
 * when React has restored the source text under a still-marked parent, so a
 * stale rendered copy cannot sit next to the restored text.
 * @param {HTMLElement} parent - The marked parent element.
 */
function removeRenderedSiblings(parent) {
  for (const child of [...parent.children]) {
    if (child.hasAttribute(RENDERED_MARK)) child.remove()
  }
}

/**
 * Apply the post-processor to one text node.
 * @param {Text} node - The text node to process.
 * @returns {boolean} True when the node was processed.
 */
function processTextNode(node) {
  const parent = node.parentElement
  if (parent === null) return false
  const text = node.nodeValue ?? ''
  if (!text.includes('$') && !text.includes('\\')) return false

  // React rewrote the source under a still-marked parent: clear the stale
  // rendered copy (and the marker) so this pass rebuilds from the new text.
  if (parent.hasAttribute(PROCESSED_MARK)) {
    if (text === '') return false // ours: emptied, nothing to do
    removeRenderedSiblings(parent)
    parent.removeAttribute(PROCESSED_MARK)
  }

  const runs = findMathRuns(text)
  if (runs === null) return false

  // Split the source around each run so plain text between math stays as
  // literal text nodes (preserving copy/paste and a11y).
  const pieces = []
  let cursor = 0
  let runIndex = 0
  const pattern = /(?<!\\)\$\$[\s\S]+?\$\$|(?<!\\)\\\[[\s\S]+?\\\]|(?<!\\)\$[^$\s][^$\n]*?[^$\s]\$|(?<!\\)\\\([^()\n]+?\\\)/g
  let match
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > cursor) pieces.push({ kind: 'text', value: text.slice(cursor, match.index) })
    const run = runs[runIndex]
    if (run !== undefined) pieces.push({ kind: 'math', run })
    runIndex += 1
    cursor = match.index + match[0].length
  }
  if (cursor < text.length) pieces.push({ kind: 'text', value: text.slice(cursor) })

  const fragment = document.createDocumentFragment()
  for (const piece of pieces) {
    if (piece.kind === 'math') {
      const span = document.createElement('span')
      span.setAttribute(RENDERED_MARK, '')
      span.innerHTML = renderRun(piece.run)
      fragment.appendChild(span)
    } else {
      fragment.appendChild(document.createTextNode(piece.value))
    }
  }
  // Keep the original node (emptied) as the anchor React owns; insert the
  // rendered content before it so document order matches reading order.
  parent.setAttribute(PROCESSED_MARK, '')
  node.nodeValue = ''
  parent.insertBefore(fragment, node)
  return true
}

/** Observe the document and re-apply the post-processor after changes. */
export class KatexPostProcessor {
  constructor() {
    this.observer = null
    this.scheduled = false
  }

  /** Start observing document body mutations. */
  start() {
    if (this.observer !== null) return
    this.observer = new MutationObserver(() => this.schedule())
    this.observer.observe(document.body, {
      childList: true,
      characterData: true,
      subtree: true,
    })
    this.schedule()
  }

  /** Stop observing and cancel any pending pass. */
  stop() {
    if (this.observer !== null) this.observer.disconnect()
    this.observer = null
    this.scheduled = false
  }

  /** Coalesce rapid mutations into one pass on the next frame. */
  schedule() {
    if (this.scheduled) return
    this.scheduled = true
    requestAnimationFrame(() => {
      this.scheduled = false
      this.scan()
    })
  }

  /** Walk every text node in the document and process the eligible ones. */
  scan() {
    if (this.observer === null) return
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    let node = walker.nextNode()
    while (node !== null) {
      const parent = node.parentElement
      if (parent !== null && parent.closest(SKIP_SELECTOR) === null) {
        processTextNode(node)
      }
      node = walker.nextNode()
    }
  }
}

/** Client plugin body: run the post-processor for the fiber's lifetime. */
export function apply(ctx) {
  ctx.effect(() => {
    const processor = new KatexPostProcessor()
    processor.start()
    return () => processor.stop()
  }, 'dsh-katex: post-processor')
}
