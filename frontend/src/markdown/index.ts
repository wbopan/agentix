// SwarmMarkdown: what the pages render agents' Markdown with. Its settings (mention, sessionId, ...)
// are fields the pages set on it.
import { highlight, highlightLines } from "./highlight";
import { brainMediaUrl, fsThumbUrl, parseBrainPath, safeUrl } from "./links";
import { mathToTex } from "./math";
import { renderMermaid } from "./mermaid";
import { render, renderBubble } from "./render";
import { escapeHtml, settings } from "./settings";
import { renderSource } from "./source";

export const SwarmMarkdown = Object.assign(settings, {
  render,
  renderBubble,
  renderSource,
  highlight,
  highlightLines,
  escapeHtml,
  mathToTex,
  parseBrainPath,
  brainMediaUrl,
  fsThumbUrl,
  safeUrl,
  renderMermaid,
});
export type SwarmMarkdownApi = typeof SwarmMarkdown;
