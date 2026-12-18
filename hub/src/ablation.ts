/** The switches the paper's ablations turn on (`hub-node.cjs --ablate broadcast,fresh`); empty in every deployment.
 *  `broadcast`: a post wakes every agent that has been in its channel, not only the agents in `to`.
 *  `noescape`: an agent's post keeps its own `<cited` tags instead of having them escaped, the control condition for
 *  the provenance benchmark. Never set outside it: it lets one agent forge the person's words to another.
 *  `fresh`: each wake by board posts starts the agent on a new conversation instead of continuing its own, so no
 *  context carries over from one piece of work to the next (the person's own messages still go to the current one). */
export const ablation = new Set<string>();

export function setAblation(spec: string | undefined): void {
  ablation.clear();
  for (const s of (spec ?? "").split(",").map((x) => x.trim()).filter(Boolean)) ablation.add(s);
}
