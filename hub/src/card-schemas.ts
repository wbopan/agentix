import { CloseDecision, SendMessage, LiveRequestDecision, PostWidget, z } from "@agentix/protocol";

function inputFields(schema: z.ZodType) {
  return z.toJSONSchema(schema, { io: "input", target: "draft-7" }).properties as Record<string, object>;
}

export const closeFields = inputFields(CloseDecision);
export const projectionField = inputFields(SendMessage).decision_ids;
export const decisionFields = inputFields(LiveRequestDecision);
export const widgetFields = inputFields(PostWidget);

export const widgetReference = `# \`<ui-card>\` Quick Reference (private—nothing was posted)

Publish via \`post_widget({ text: "<one-line fallback>", widget: { type: "ui-card", widget_code: "<ui-card ...>...</ui-card>" }, last_message?: true })\`.

## Rules
- Root \`<ui-card accent="d1..d8" fallback="...">...</ui-card>\` (<=32768 UTF-16 units, <=250 elements, max depth 16).
- Quote all attributes; booleans use \`"true"\`/\`"false"\`. No CSS, \`style\`, \`on*\`, \`href\`, \`src\`, HTML entities, or URLs.
- Inline text allows \`**bold**\`, \`\\n\` (line break), \`\\\\\`.
- Keep one answer per card, headline as verdict (~32 chars), scannable (~25–45 words); put long prose, code, or links in \`send_message\`.
- Accents: \`d1\` blue, \`d2\` teal, \`d3\` green, \`d4\` amber, \`d5\` pink, \`d6\` coral, \`d7\` violet, \`d8\` slate.
- Tones: \`neutral|accent|positive|negative\` (plus \`faint\` or \`d1..d8\` on \`<ui-seg>\`/\`<ui-legend>\`). Reserve \`positive\`/\`negative\` for real verdicts.
- Actions (\`action="..."\` on \`ui-button\`, \`ui-item\`, \`ui-group\`, \`ui-checklist\`; no URLs/schemes):
  - \`copy: <literal>\` — copy value
  - \`prompt: <text>\` — user-confirmed chat reply (substitutes \`$name\` from \`ui-group\` or comma-joined \`ui-checklist\`)
  - \`press: <id>\` — fixed receipt ID (\`[A-Za-z0-9_-]{1,40}\`, no \`$vars\`)

## Tags & Attributes
- **Layout**: \`ui-card(accent,fallback)\`, \`ui-section(title)\`, \`ui-list(divider=line|none)\`, \`ui-grid(cols=2|3)\`, \`ui-columns\`, \`ui-panel\`, \`ui-divider\`, \`ui-tear\`
- **Headers & text**: \`ui-header(title,sub,icon|initials,badge,tone)\`, \`ui-date(top,n,title,sub)\`, \`ui-topline(value,over,label,delta,tone,tint=accent)\`, \`ui-text(role=jumbo|display|title|heading|body|label|caption|micro,tone)\`, \`ui-badge(tone)\`, \`ui-context(text)\`, \`ui-nudge(title,sub,icon)\`
- **Rows & people**: \`ui-fact(label,value,tone)\`, \`ui-kv(label,value,tone)\`, \`ui-total(label,value,tone)\`, \`ui-item(title,sub,value,icon,initials,n,tone,action)\`, \`ui-legend(label,value,share,tone)\`, \`ui-track(title,n,by,length,now)\`, \`ui-faces(names)\` > \`ui-face(name,tone)\`
- **Figures**: \`ui-chart(kind=bars|line,size=sm|md|lg,max,mark,markLabel,caption,summary)\` > \`ui-point(value,label,show,now)\`; \`ui-meter(kind=bar|ring,size,value,max,mark,center,tone,label,caption)\` > \`ui-seg(value,tone,label,off)\`; \`ui-bar(label,value,amount,max,mark,tone)\`; \`ui-score(value,max,caption,tone)\`; \`ui-goal(value,amount,max,mark,sub,tone)\`
- **Time, route, compare**: \`ui-timeline\` > \`ui-event(title,sub,at|time,state=done|now|next|plan,n)\`; \`ui-days\` > \`ui-day(label,icon,dot=fill|outline|off,value,sub,now)\`; \`ui-daybar(label,from,mid,to)\` > \`ui-seg(...)\`; \`ui-route(from,to,fromSub,toSub,note,icon,names)\`; \`ui-versus(home,away,score,note,homeSub,awaySub,homeTone,awayTone)\`
- **Interactive**: \`ui-group(label,name,action)\` / \`ui-checklist(title,name,action)\` > \`ui-option(value,selected,disabled)\`; \`ui-actions\` > 1–2 \`ui-button(kind=primary|secondary|plain|danger,size=md|sm,action)\`
- **Icons**: \`bank\`, \`bell\`, \`bolt\`, \`calendar\`, \`card\`, \`chart\`, \`check\`, \`cloud\`, \`code\`, \`doc\`, \`dollar\`, \`food\`, \`globe\`, \`heart\`, \`home\`, \`info\`, \`mail\`, \`moon\`, \`person\`, \`phone\`, \`pin\`, \`plane\`, \`rain\`, \`shield\`, \`snow\`, \`star\`, \`storm\`, \`sun\`, \`tasks\`, \`train\`, \`warning\`, \`x\`

Load the \`ui-cards\` skill for full design guidance, or \`visualize-widgets\` for custom SVG/HTML (\`type: "visualize"\`).`;
