// The Runtime page: Plugins, Usage, Processes and Settings, each one column (#list); only the phone's
// Plugins pushes a detail (#detail).
import { type CSSProperties, type ReactNode } from "react";
import { daysAgo, errorShort, hm, kfmt, secs, share, short, toDate } from "./format";
import { Ic } from "./Icon";
import { pushDetail } from "./nav";
import { render, S, type Any } from "./state";
import { motion } from "./ui";
import {
  addRepo, cloneOf, envBody, failedClone, fieldGet, fieldSet, iconFallback, iconSrc, loadPlugin, loadUsage, pluginOf,
  removeRepo, repoName, runCheck, saveEnv, setEnabled,
} from "./runtime-data";
import { Empty, Loading } from "./common";
import { SearchField } from "./Wiki";
import { date, lang, t } from "../shared/i18n";

// ---- Shared pieces ----------------------------------------------------------------------------
// A plugin's icon: the bundled one named after its MCP server, else its own from the runner, else blank.
function AppIcon({ p, size }: { p: Any; size: number }) {
  // Prefer the plugin's MCP server name (e.g. "health", "infra") so plain hyphenated plugins like "ecom-mcp" are not truncated.
  const key = (p.server && /^[a-z0-9_-]+$/i.test(p.server) ? p.server : p.name).toLowerCase();
  const style = { width: `${size}px`, height: `${size}px`, borderRadius: `${Math.round(size * 0.225)}px` };
  if (iconSrc[p.name] === "") return <span className="appicon blank" style={style}><Ic name="puzzle" size={Math.round(size * 0.55)} color="#fff" sw={2} /></span>;
  return <img className="appicon" alt="" src={iconSrc[p.name] || `plugins/${key}.png`} data-plugin={p.name} style={style} onError={() => iconFallback(p.name)} />;
}
const SqIcon = ({ name, bg, size }: { name: string; bg: string; size: number }) => (
  <span className="sqic" style={{ width: `${size}px`, height: `${size}px`, borderRadius: `${Math.round(size * 0.225)}px`, background: bg }}>
    <Ic name={name} size={Math.round(size * 0.6)} color="#fff" sw={2} />
  </span>
);
const rowSize = () => (S.narrow ? 29 : 20);
const Switch = ({ on, act, v, onToggle }: { on: boolean; act: string; v: string; onToggle: () => void }) => (
  <span className={`sw${on ? " on" : ""}`} role="switch" aria-checked={on} aria-label={t("Enabled")} data-act={act} data-v={v}
    onClick={(e) => { e.stopPropagation(); onToggle(); }} />
);
function Group({ title, extra, foot, children }: { title: string; extra?: ReactNode; foot?: string; children: ReactNode }) {
  return (
    <div className="egroup">
      <div className="ehead"><span>{title}</span>{extra}</div>
      <div className="ecard">{children}</div>
      {foot && <div className="efoot">{foot}</div>}
    </div>
  );
}
const Bar = ({ frac, color, className = "ebar" }: { frac: number; color?: string; className?: string }) => (
  <span className={className}><i style={{ width: `${frac.toFixed(1)}%`, ...(color ? { background: color } : {}) } as CSSProperties} /></span>
);
const DelButton = ({ act, v, label, onClick }: { act: string; v: string; label: string; onClick: () => void }) => (
  <button className="edel" data-act={act} data-v={v} aria-label={t("Remove {name}", { name: label })} onClick={onClick}>
    <Ic name="minusc" size={S.narrow ? 22 : 16} color="var(--red-icon)" sw={1.8} />
  </button>
);

// ---- Plugins ----------------------------------------------------------------------------------
// Runtime > Plugins: what each plugin did this week, every plugin in call order so
// nothing is picked out for him; calls per day, the share that failed as a bar, and the last day's checks.
// Switches live in Settings. A row opens its check and tools under it (wide) or pushes them (phone).
// Tiles, two across on the phone and as many as fit on wider windows, each with its switch; the
// detail is a card beside them (wide) or pushed (narrow). the user picked the tiles (C), 2026-12-03.
function Spark({ daily }: { daily?: number[] }) {
  const d = (daily || []).slice(-7);
  if (!d.length) return null;
  const m = Math.max(1, ...d);
  return <span className="spark" aria-hidden="true">{d.map((x, i) => <i key={i} style={{ height: `${x ? Math.max(2, Math.round(x / m * 16)) : 1}px` }} />)}</span>;
}
// A failure share as a bar (doubled, so 50% fills it) and its figure.
const FailBar = ({ x }: { x: number }) => <><Bar className="fbar" frac={Math.min(100, x * 200)} /><span className="fpct">{share(x)}</span></>;
// A strip of the last n checks, oldest first, blank where there were fewer.
function Strip({ n, checks, label, mini }: { n: number; checks: (boolean | undefined)[]; label: string; mini?: boolean }) {
  return (
    <span className={`strip${mini ? " mini" : ""}`} aria-label={label}>
      {Array.from({ length: n }, (_, i) => { const c = checks[i - (n - checks.length)]; return <span key={i} className={c === undefined ? "none" : c ? "" : "bad"} />; })}
    </span>
  );
}
function PluginState({ p }: { p: Any }) {
  if (!p.enabled) return <>{t("Off")}</>;
  if (!p.server) return <>{t("Local")}</>;
  if (S.checking.has(p.name)) return <span className="spinner sm" />;
  return (p.recent || []).length ? <Strip n={24} checks={(p.recent || []).slice(-24)} label="Checks" mini /> : <>{t("Not checked")}</>;
}
function pluginOrder() {
  const q = S.query.trim().toLowerCase();
  const list = (S.plugins || []).filter((p) => !q || `${p.display} ${p.name} ${(p.skills || []).map((s: Any) => s.name).join(" ")}`.toLowerCase().includes(q));
  return [...list.filter((p) => p.enabled && p.server).sort((a, b) => (b.calls || 0) - (a.calls || 0)),
    ...list.filter((p) => p.enabled && !p.server), ...list.filter((p) => !p.enabled)];
}
function openPlugin(name: string) {
  if (!S.narrow) {
    const opening = S.plugin !== name;
    S.plugin = opening ? name : null;
    render();
    const panel = opening && document.querySelector("#list .pexp .pexp-in");
    if (panel) motion()?.reveal(panel, 0, { duration: 220 });
    if (S.plugin) loadPlugin(name);
    return;
  }
  S.plugin = name;
  render();
  pushDetail((pluginOf(name) || {}).display || name);
  loadPlugin(name);
}
function PluginRowWide({ p }: { p: Any }) {
  const open = S.plugin === p.name;
  const calls = p.server ? (p.calls || 0) : null;
  const d = Object.assign({}, p, S.details[p.name] || {});
  return (
    <>
      <tr className={`prow${open ? " open" : ""}${p.enabled ? "" : " off"}`} data-act="plugin" data-v={p.name} onClick={() => openPlugin(p.name)}>
        <td><span className="pcell"><AppIcon p={p} size={20} /><span className="pn">{p.display}</span></span></td>
        <td>{calls != null && <><Spark daily={p.daily} /><span className="pcalls">{calls.toLocaleString("en")}</span></>}</td>
        <td>{calls ? <FailBar x={(p.fails || 0) / calls} /> : null}</td>
        <td className="pstate"><PluginState p={p} /></td>
      </tr>
      {open && (
        <tr className="pexp"><td colSpan={4}><div className="pexp-in">
          {S.details[p.name]
            ? <><StatusCard p={p} d={d} />{p.server && <ToolsCard d={d} />}<ContentsCard p={p} /></>
            : <div className="tnote waits"><span className="spinner sm" /></div>}
        </div></td></tr>
      )}
    </>
  );
}
function PluginRowNarrow({ p }: { p: Any }) {
  const calls = p.server ? (p.calls || 0) : null;
  const sub = !p.enabled ? t("Off") : calls == null ? t("Local") : calls ? t(calls === 1 ? "{n} call" : "{n} calls", { n: calls.toLocaleString(lang()) }) : t("No calls");
  return (
    <div className="erow tap" data-act="plugin" data-v={p.name} onClick={() => openPlugin(p.name)}>
      <AppIcon p={p} size={29} />
      <div className="eb"><span className="en">{p.display}</span><span className="es">{sub}</span></div>
      {calls ? <span className="pfail"><FailBar x={(p.fails || 0) / calls} /></span> : null}
      <Ic name="chev" size={13} color="var(--ink4)" sw={2.4} />
    </div>
  );
}
function Plugins() {
  if (!S.plugins) return S.plugError ? <Empty title={t("Plugins Unavailable")} sub={S.plugError} /> : <Loading />;
  const order = pluginOrder();
  const search = S.searching && <SearchField placeholder={t("Search plugins")} />;
  if (S.narrow) return <div className="elist plugins">{search}<Group title={t("This Week")}>{order.map((p) => <PluginRowNarrow key={p.name} p={p} />)}</Group></div>;
  return (
    <div className="elist plugins">{search}<div className="ecard">
      <table className="ptab">
        <thead><tr><th>{t("Plugin")}</th><th>{t("Calls this week")}</th><th>{t("Failed")}</th><th>{t("Checks")}</th></tr></thead>
        <tbody>{order.map((p) => <PluginRowWide key={p.name} p={p} />)}</tbody>
      </table>
    </div></div>
  );
}
function commonPrefix(names: string[]) {
  if (names.length < 2) return "";
  let p = names[0];
  for (const n of names) while (!n.startsWith(p)) p = p.slice(0, -1);
  const cut = p.lastIndexOf("_");
  return cut > 0 ? p.slice(0, cut + 1) : "";
}
function ToolsCard({ d }: { d: Any }) {
  const tools: Any[] = d.tools || [];
  const head = <div className="tcard-h"><b>{t("MCP Tools")}</b><span>{t("Last 7 days")}</span></div>;
  if (!tools.length) return <div className="tcard">{head}<div className="tnote">{t("No tools listed yet")}</div></div>;
  const prefix = commonPrefix(tools.map((tool) => tool.name));
  if (S.narrow) {
    return (
      <div className="tcard flush">{head}
        {tools.map((tool) => {
          const ok = tool.calls ? Math.round(((tool.calls - tool.fails) / tool.calls) * 100) : null;
          const sub = tool.calls ? `${ok}% OK, p95 ${secs(tool.p95)}, ${t("{n} tokens", { n: kfmt(tool.tokens) })}` : (tool.last ? t("Not called in 7 days") : t("Never called"));
          return (
            <div key={tool.name} className={`trow${tool.calls ? "" : " unused"}`}>
              <div className="tb"><span className="mono tn">{tool.name.slice(prefix.length)}</span><span className="ts num">{sub}</span></div>
              <span className="tv num">{tool.calls || ""}</span>
            </div>
          );
        })}
      </div>
    );
  }
  return (
    <div className="tcard">{head}
      <table className="tools">
        <thead><tr><th>{t("Tool")}</th><th>{t("Calls")}</th><th>{t("OK")}</th><th>p50</th><th>p95</th><th>{t("Tokens")}</th></tr></thead>
        <tbody>{tools.map((tool) => {
          const nm = tool.name.slice(prefix.length);
          if (!tool.calls) return <tr key={tool.name} className="unused"><td>{nm}</td><td colSpan={5}>{tool.last ? t("Not called in 7 days") : t("Never called")}</td></tr>;
          const ok = Math.round(((tool.calls - tool.fails) / tool.calls) * 100);
          return <tr key={tool.name}><td>{nm}</td><td>{tool.calls}</td><td>{ok + "%"}</td><td>{secs(tool.p50)}</td><td>{secs(tool.p95)}</td><td>{kfmt(tool.tokens)}</td></tr>;
        })}</tbody>
      </table>
    </div>
  );
}
function StatusCard({ p, d }: { p: Any; d: Any }) {
  if (!p.server || !p.checkable) {
    return <div className="tcard"><div className="st-l1"><span className="dot quiet" /><b>{t("Local")}</b></div><div className="st-text">{t("Runs on the Mac as a command; checks call remote servers only.")}</div></div>;
  }
  const ck = d.check;
  const running = S.checking.has(p.name);
  const word = !p.enabled ? t("Off") : !ck ? t("Not Checked") : ck.ok ? t("OK") : errorShort(ck.error);
  const dot = !p.enabled || !ck ? "quiet" : ck.ok ? "ok" : "bad";
  const when = ck ? `${hm(toDate(ck.ts))}${ck.secs != null ? ", " + secs(ck.secs) : ""}` : "";
  // The day's checks: the detail's, or the overview's pass/fail list until the detail arrives.
  const checks = (d.checks || (p.recent || []).map((ok: boolean) => ({ ok }))).slice(-48).map((c: Any) => (c ? !!c.ok : undefined));
  const text = ck ? (ck.ok ? ck.text : ck.error) || "" : "";
  return (
    <div className="tcard">
      <div className="st-l1"><span className={`dot ${dot}`} /><b className={dot === "bad" ? "bad" : ""}>{word}</b><span className="st-when num">{when}</span>
        <button className="pbtn small" data-act="run-check" disabled={running} onClick={() => runCheck(S.plugin!)}>{running ? <span className="spinner sm" /> : <Ic name="redo" size={11} color="currentColor" sw={2.2} />}{t("Run Check")}</button>
      </div>
      <Strip n={48} checks={checks} label={t("Checks in the last 24 hours")} />
      {text && <div className="st-text sel-text"><span className="mono">{ck.tool}</span> {text.split("\n").slice(0, 3).join(" ")}</div>}
    </div>
  );
}
function ContentsCard({ p }: { p: Any }) {
  const rows: ReactNode[] = [];
  const row = (k: string, v: ReactNode) => rows.push(<div key={k} className="crow"><span className="k">{k}</span><div className="v">{v}</div></div>);
  if (p.server) row("MCP", <span className="nm">{p.server}</span>);
  if (p.skills && p.skills.length) row(t("Skills"), p.skills.map((s: Any) => <div key={s.name}><div className="nm">{s.name}</div>{s.description && <div className="ds">{s.description}</div>}</div>));
  if (p.clis && p.clis.length) row("CLI", <span className="nm">{p.clis.join(", ")}</span>);
  if (p.hooks && p.hooks.length) row(t("Hooks"), <span className="nm">{p.hooks.join(", ")}</span>);
  return rows.length ? <div className="tcard contents"><div className="tcard-h"><b>{t("Contents")}</b></div>{rows}</div> : null;
}
export function PluginDetail() {
  const p = S.plugin && pluginOf(S.plugin);
  if (!p) return <Empty title={t("No Tool Selected")} />;
  const d = Object.assign({}, p, S.details[p.name] || {}, { enabled: p.enabled });
  const loaded = !!S.details[p.name];
  return (
    <div className="scroll"><div className="tdetail">
      <div className="thead"><AppIcon p={p} size={S.narrow ? 56 : 44} /><div className="tb"><div className="tt">{p.display}</div><div className="tsub">{p.name} {p.version}</div></div></div>
      <StatusCard p={p} d={d} />
      {p.server && (loaded ? <ToolsCard d={d} /> : <div className="tcard"><div className="tcard-h"><b>{t("MCP Tools")}</b></div><div className="tnote waits"><span className="spinner sm" /></div></div>)}
      <ContentsCard p={p} />
    </div></div>
  );
}

// ---- Settings ---------------------------------------------------------------------------------
// What the container last applied, at the top of Repositories and Settings.
function EnvLine() {
  const st = S.envStatus, v = S.env ? S.env.version : 0;
  if (st && st.machine) {
    if ((st.applied_version ?? 0) >= v) return <div className="envline"><span className="dot" />{t("Up to date on {machine}", { machine: st.machine })}</div>;
    return <div className="envline"><span className="spinner sm" />{t("Applying version {v} on {machine}", { v, machine: st.machine })}</div>;
  }
  return v ? <div className="envline"><span className="dot quiet" />{t("Version {v}", { v })}</div> : null;
}
// git's own words for why a clone failed ("Repository not found"), not the command it ran.
function cloneError(e: string) {
  const lines = String(e || "").split("\n").map((l) => l.trim()).filter(Boolean);
  const said = lines.find((l) => /^remote: /.test(l)) || lines.find((l) => /^(fatal|error): /.test(l));
  return said ? said.replace(/^(remote|fatal|error): /, "").replace(/\.$/, "") : errorShort(e);
}
// Settings > Repositories: each clone as the container reported it, removed in Edit, added in place.
function RepoRow({ r }: { r: Any }) {
  const c = cloneOf(r);
  let sub: ReactNode = r.branch || "", trail: ReactNode = null, bar: number | null = null;
  if (c) {
    if (c.state === "cloning") { sub = c.progress != null ? `${t("Cloning")}, ${Math.round(c.progress * 100)}%` : t("Cloning"); trail = <span className="spinner sm" />; bar = c.progress ?? null; }
    else if (c.state === "error") sub = <span className="bad">{cloneError(c.error)}</span>;
    else if (c.state === "missing") sub = t("Not cloned yet");
    else {
      const wt = (c.worktrees || []).length;
      sub = `${r.branch || c.branch || "main"}${wt ? `, ${t(wt === 1 ? "{n} worktree" : "{n} worktrees", { n: wt })}` : ""}`;
      trail = c.head ? <span className="mono sha">{String(c.head).slice(0, 7)}</span> : null;
    }
  }
  const name = repoName(r);
  return (
    <div className="erow">
      {S.reposEdit && <DelButton act="del-repo" v={name} label={name} onClick={() => removeRepo(name)} />}
      <SqIcon name="branch" bg={failedClone(r) ? "var(--red-icon)" : "#3a3a3c"} size={rowSize()} />
      <div className="eb"><span className="en">{name}</span><span className="es">{sub}</span>{bar != null && <Bar frac={Math.round(bar * 100)} />}</div>
      {trail}
    </div>
  );
}
function ReposGroup() {
  const repos: Any[] = envBody().repos || [];
  const add = S.adding != null
    ? (
      <div className="erow"><SqIcon name="plus" bg="var(--blue)" size={rowSize()} />
        <input id="repoin" className="ein" type="url" placeholder="github.com/owner/repo" defaultValue={S.adding} autoComplete="off" autoCapitalize="off" spellCheck={false}
          onInput={(e) => { S.adding = e.currentTarget.value; }}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); addRepo(e.currentTarget.value); } }} />
      </div>
    )
    : (
      <div className="erow tap" data-act="add-repo" onClick={() => { S.adding = ""; render(); document.querySelector<HTMLInputElement>("#repoin")?.focus(); }}>
        <SqIcon name="plus" bg="var(--blue)" size={rowSize()} /><span className="en grow blue">{t("Add Repository")}</span>
      </div>
    );
  const edit = repos.length > 0 && <button className="link" data-act="repos-edit" onClick={() => { S.reposEdit = !S.reposEdit; render(); }}>{S.reposEdit ? t("Done") : t("Edit")}</button>;
  return <Group title={t("Repositories")} extra={edit} foot={t("Cloned into ~/projects when the environment starts.")}>{repos.map((r) => <RepoRow key={repoName(r)} r={r} />)}{add}</Group>;
}
// Settings > Plugins: the switches (the environment's for the plugins it lists, the runner's for the rest).
function PluginsGroup() {
  if (!S.plugins) return null;
  const list = [...S.plugins].sort((a, b) => a.display.localeCompare(b.display));
  return (
    <Group title={t("Plugins")}><div className="egrid">
      {list.map((p) => (
        <div key={p.name} className="erow"><AppIcon p={p} size={rowSize()} /><span className="en grow">{p.display}</span>
          <Switch on={p.enabled} act="toggle-tile" v={p.name} onToggle={() => setEnabled(p.name, !p.enabled)} />
        </div>
      ))}
    </div></Group>
  );
}
const RUNTIME: Record<string, string> = { claude_code: "Claude Code", agy: "Antigravity", codex: "Codex", node: "Node" };
function editField(key: string) {
  S.field = key;
  render();
  const el = document.querySelector<HTMLInputElement>("#fieldin");
  if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
}
function FieldRow({ k, label, icon, bg }: { k: string; label: string; icon: string; bg: string }) {
  const v = fieldGet(k);
  if (S.field !== k) {
    return (
      <div className="erow tap" data-act="field" data-v={k} onClick={() => editField(k)}>
        <SqIcon name={icon} bg={bg} size={rowSize()} /><span className="en grow">{label}</span><span className={`ev${v ? "" : " none"}`}>{v || t("Not set")}</span>
      </div>
    );
  }
  return (
    <div className="erow"><SqIcon name={icon} bg={bg} size={rowSize()} /><span className="en grow">{label}</span>
      {/* A Settings field is kept when it loses focus, as a native text field in a form is. */}
      <input id="fieldin" className="ein right" data-key={k} defaultValue={v} autoComplete="off" autoCapitalize="off" spellCheck={false}
        onBlur={(e) => { if (S.field === k) fieldSet(k, e.currentTarget.value.trim()); }}
        onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); fieldSet(k, e.currentTarget.value.trim()); } }} />
    </div>
  );
}
// A 1Password read that failed, in a few words: op's message quotes the whole op:// reference.
function secretError(e: string) {
  const said = String(e || "");
  if (/could not find|isn't an item|not found|no item/i.test(said)) return t("Not in 1Password");
  if (/unauthori|forbidden|token/i.test(said) && /service account|auth/i.test(said)) return t("1Password refused");
  const last = said.split(/:\s+/).pop()!.trim();
  return last ? errorShort(last[0].toUpperCase() + last.slice(1)) : t("Failed");
}
const reported = (key: string): Any => ((S.envStatus && S.envStatus.secrets) || {})[key];
function SecretRow({ sc, i }: { sc: Any; i: number }) {
  const to = sc.file ? sc.file : typeof sc.env === "string" ? sc.env : sc.env ? t("Environment variables") : "";
  const got = reported(typeof sc.env === "string" ? sc.env : sc.file || sc.item);
  const bad = got && got.state === "error";
  return (
    <div className="erow">
      {S.secretsEdit && <DelButton act="del-secret" v={String(i)} label={sc.item} onClick={() => saveEnv((b) => { b.secrets = (b.secrets || []).filter((_: Any, j: number) => j !== i); })} />}
      <SqIcon name="key" bg="#f5b400" size={rowSize()} />
      <div className="eb"><span className="en">{sc.item}</span>
        {bad ? <span className="es"><span className="bad">{secretError(got.error)}</span></span>
          : to ? <span className={`es${sc.file || typeof sc.env === "string" ? " mono" : ""}`}>{to}</span> : null}
      </div>
    </div>
  );
}
function AccountRow({ a }: { a: Any }) {
  const isAgy = a.engine === "antigravity" || a.engine === "agy";
  const isCodex = a.engine === "codex" || a.engine === "openai";
  const slot = a.slot || a.id;
  const got = reported(`${isAgy ? "agy" : isCodex ? "codex" : "claude"}:${slot}`);
  const item = (a.auth && a.auth.op_item) || a.item || "";
  const sub = got && got.state === "error" ? <span className="bad">{secretError(got.error)}</span> : a.email || item || "";
  return (
    <div className="erow"><SqIcon name="spark" bg={isAgy ? "var(--blue)" : isCodex ? "#10a37f" : "#d97757"} size={rowSize()} />
      <div className="eb"><span className="en">{a.ui_name || a.name || a.label || slot}</span>{sub ? <span className="es">{sub}</span> : null}</div>
    </div>
  );
}
function addSecret(input: HTMLInputElement) {
  const item = input.value.trim();
  if (!item) return;
  saveEnv((b) => { b.secrets = [...(b.secrets || []), { item, env: true }]; }).then(() => document.querySelector<HTMLInputElement>("#secretin")?.focus());
}
function Settings() {
  if (!S.env) return S.envError ? <Empty title={t("Environment Unavailable")} sub={S.envError} /> : <Loading />;
  const b = envBody();
  const rt = Object.assign({ claude_code: "", agy: "", codex: "", node: "" }, b.runtime || {});
  // Exits are 1Password items ("Agentix Egress exit-a"), the first preferred.
  const outs: string[] = (b.egress && b.egress.outbounds) || [];
  const secrets: Any[] = b.secrets || [];
  const accounts: Any[] = Array.isArray(b.accounts) ? b.accounts : [];
  const edit = <button className="link" data-act="secrets-edit" onClick={() => {
    S.secretsEdit = !S.secretsEdit;
    render();
    if (S.secretsEdit) document.querySelector<HTMLInputElement>("#secretin")?.focus();
  }}>{S.secretsEdit ? t("Done") : t("Edit")}</button>;
  const when = S.env.updated ? t(S.env.by ? "Version {v}, edited {when} by {who}" : "Version {v}, edited {when}", { v: S.env.version, when: short(S.env.updated / 1000), who: S.env.by }) : "";
  return (
    <div className="elist settings">
      <EnvLine />
      <Group title={t("General")}>
        <FieldRow k="machine" label={t("Machine Name")} icon="cpu" bg="#5856d6" />
        <FieldRow k="timezone" label={t("Time Zone")} icon="clock" bg="#ff9500" />
      </Group>
      {accounts.length > 0 && <Group title={t("Accounts")}>{accounts.map((a, i) => <AccountRow key={i} a={a} />)}</Group>}
      <ReposGroup />
      <PluginsGroup />
      <Group title="Git">
        <FieldRow k="git.name" label={t("Name")} icon="person" bg="#34c759" />
        <FieldRow k="git.email" label={t("Email")} icon="chat" bg="#34c759" />
      </Group>
      <Group title={t("Runtime")}>{Object.keys(rt).map((k) => <FieldRow key={k} k={`runtime.${k}`} label={RUNTIME[k] || k} icon="box" bg="#8e8e93" />)}</Group>
      <Group title={t("Network")}>
        {outs.length ? outs.map((name, i) => {
          const e = S.envStatus && S.envStatus.egress && S.envStatus.egress[name];
          const active = e ? !!e.active : i === 0;
          return (
            <div key={name} className="erow"><SqIcon name="globe" bg="var(--blue)" size={rowSize()} />
              <div className="eb"><span className="en">{name}</span><span className="es">{active ? t("In use") : t("Standby")}</span></div>
              {e && e.ms != null && <span className="ev num">{Math.round(e.ms)} ms</span>}
            </div>
          );
        }) : <div className="erow"><span className="ev none">{t("Direct")}</span></div>}
      </Group>
      <Group title={t("Secrets")} extra={edit} foot={t("Read from 1Password when the environment starts.")}>
        {secrets.length ? secrets.map((sc, i) => <SecretRow key={i} sc={sc} i={i} />) : !S.secretsEdit && <div className="erow"><span className="ev none">{t("None")}</span></div>}
        {S.secretsEdit && (
          <div className="erow"><SqIcon name="plus" bg="var(--blue)" size={rowSize()} />
            <input id="secretin" className="ein" placeholder={t("1Password item")} autoComplete="off" autoCapitalize="off" spellCheck={false}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && e.currentTarget.value.trim()) { e.preventDefault(); addSecret(e.currentTarget); } }} />
          </div>
        )}
      </Group>
      {when && <div className="efoot center">{when}</div>}
    </div>
  );
}

// ---- Usage ------------------------------------------------------------------------------------
// Runtime > Usage: each account's limit as a tile, and what each agent used over a day
// or a week, split by engine, with the plugins it called. The numbers are drawn, nothing is picked out.
// An agent's share is what its model calls would cost on the metered API, so a long conversation's cache
// reads do not outweigh everything else and the three engines add up.
const ENGINES: Record<string, [string, string]> = { claude: ["Claude", "#d97757"], codex: ["Codex", "#10a37f"], antigravity: ["Antigravity", "var(--blue)"] };
const engineOf = (e: string): [string, string] => ENGINES[e] || [e || t("Other"), "var(--ink4)"];
const quotaTint = (r: number) => (r < 0.15 ? "var(--red-icon)" : r < 0.4 ? "var(--orange)" : "var(--blue)");
const resetWords = (at: Any) => {
  if (!at) return "";
  const d = toDate(at);
  return daysAgo(d) === 0 ? t("Resets today {time}", { time: hm(d) }) : t("Resets {day} {time}", { day: date(d, { weekday: "short" }), time: hm(d) });
};
const AGENT_ROWS = 12;
// One tile per account: the limit with the least left, large, and the others in a line under it.
function AccountTile({ a }: { a: Any }) {
  const lims: Any[] = (a.limits || []).filter((l: Any) => l.key && !l.disabled);
  if (a.error || !lims.length) return <div className="atile"><div className="an"><span className="en">{a.name}</span></div><div className="ae">{a.error || t("No limits")}</div></div>;
  const low = lims.reduce((m, l) => (l.remaining < m.remaining ? l : m));
  const left = Math.max(0, Math.min(1, low.remaining));
  const others = lims.filter((l) => l !== low).map((l) => `${l.title} ${share(Math.max(0, l.remaining))}`).join(", ");
  return (
    <div className={`atile${a.stale ? " stale" : ""}`}>
      <div className="an"><span className="en">{a.name}</span><span className="al">{low.title}</span></div>
      <div className="av">{share(left)}<small>{t("left")}</small></div>
      <Bar frac={left * 100} color={quotaTint(left)} />
      <div className="as">{resetWords(low.reset) || a.plan || ""}</div>
      {others && <div className="as">{others}</div>}
    </div>
  );
}
function UsageAccounts() {
  const u = S.usage;
  const body = u
    ? ((u.accounts || []).length ? u.accounts.map((a: Any, i: number) => <AccountTile key={i} a={a} />) : <div className="atile"><div className="ae">{t("No accounts")}</div></div>)
    : <div className="atile">{S.usageError ? <div className="ae">{S.usageError}</div> : <span className="spinner sm" />}</div>;
  return <div className="egroup"><div className="ehead"><span>{t("Accounts")}</span></div><div className="atiles">{body}</div></div>;
}
function AgentPlugins({ a }: { a: Any }) {
  const pl: Any[] = (a.plugins || []).slice(0, 3);
  return pl.length ? <span className="apl">{pl.map(([name]) => <AppIcon key={name} p={pluginOf(name) || { name }} size={S.narrow ? 18 : 16} />)}</span> : null;
}
// Engines (or kinds of process) as one stacked bar with its legend.
function Split({ parts }: { parts: { key: string; size: number; color: string; label: string }[] }) {
  return (
    <div className="ecard usplit">
      <div className="ustack">{parts.map((x) => <i key={x.key} style={{ flex: x.size, background: x.color }} />)}</div>
      <div className="ulegend">{parts.map((x) => <span key={x.key}><i style={{ background: x.color }} />{x.label}</span>)}</div>
    </div>
  );
}
function UsageAgents() {
  const seg = (d: number, label: string) => (
    <button className={`seg${S.usageDays === d ? " on" : ""}`} data-act="usage-days" data-v={d} onClick={() => { S.usageDays = d; render(); loadUsage(); }}>{label}</button>
  );
  const head = <div className="ehead"><span>{t("Agents")}</span><span className="useg">{seg(1, t("Today"))}{seg(7, t("7 Days"))}</span></div>;
  const u = S.agentUse[S.usageDays];
  if (!u) return <div className="egroup">{head}<div className="ecard"><div className="erow">{S.agentUseError ? <span className="ev bad">{S.agentUseError}</span> : <span className="spinner sm" />}</div></div></div>;
  const list: Any[] = (u.agents || []).filter((a: Any) => a.cost > 0).sort((a: Any, b: Any) => b.cost - a.cost);
  const total = list.reduce((sum, a) => sum + a.cost, 0);
  if (!total) return <div className="egroup">{head}<div className="ecard"><div className="erow"><span className="ev none">{t("No usage")}</span></div></div></div>;
  const byEngine: Record<string, number> = {};
  for (const a of list) byEngine[a.engine] = (byEngine[a.engine] || 0) + a.cost;
  const split = <Split parts={Object.entries(byEngine).sort((a, b) => b[1] - a[1]).map(([e, c]) => ({ key: e, size: c, color: engineOf(e)[1], label: `${engineOf(e)[0]} ${share(c / total)}` }))} />;
  // The long tail folds into one row that opens in place; its share is not a peer of the bars above.
  const top = S.agentsAll ? list : list.slice(0, AGENT_ROWS), rest = S.agentsAll ? [] : list.slice(AGENT_ROWS);
  const max = top[0].cost;
  const bar = (a: Any) => <Bar frac={Math.max(1, a.cost / max * 100)} color={engineOf(a.engine)[1]} />;
  const restCost = rest.reduce((sum, a) => sum + a.cost, 0);
  const restLabel = t(rest.length === 1 ? "{n} other agent" : "{n} other agents", { n: rest.length });
  const showAll = () => { S.agentsAll = true; render(); };
  if (S.narrow) {
    return (
      <div className="egroup">{head}{split}<div className="ecard ulist">
        {top.map((a) => <div key={a.id} className="uq agent"><span className="k">{a.name || a.id}</span><span className="p">{share(a.cost / total)}</span>{bar(a)}</div>)}
        {rest.length > 0 && <div className="uq agent rest tap" data-act="usage-all" onClick={showAll}><span className="k">{restLabel}</span><span className="p">{share(restCost / total)}</span></div>}
      </div></div>
    );
  }
  return (
    <div className="egroup">{head}{split}<div className="ecard"><table className="ptab utab">
      <thead><tr><th>{t("Agent")}</th><th>{t("Share")}</th><th>{t("Plugin calls")}</th></tr></thead>
      <tbody>
        {top.map((a) => (
          <tr key={a.id}>
            <td><span className="pcell"><i className="edot" style={{ background: engineOf(a.engine)[1] }} /><span className="pn">{a.name || a.id}</span></span></td>
            <td className="ushare">{bar(a)}<span className="fpct">{share(a.cost / total)}</span></td>
            <td><AgentPlugins a={a} /><span className="pcalls">{a.calls ? a.calls.toLocaleString(lang()) : ""}</span></td>
          </tr>
        ))}
        {rest.length > 0 && <tr className="rest" data-act="usage-all" onClick={showAll}><td>{restLabel}</td><td className="ushare"><span className="ebar gap" /><span className="fpct">{share(restCost / total)}</span></td><td /></tr>}
      </tbody>
    </table></div></div>
  );
}

// ---- Processes --------------------------------------------------------------------------------
// Runtime > Processes: what runs on each machine and what it
// holds. The machine's memory, swap, load and disk as tiles; memory split by kind of process (the runner,
// each engine's hosts, the plugin servers they start, the commands agents run, the environment's services);
// a kind opens to its processes. Drawn as measured, nothing marked.
const PROC_KINDS: Record<string, [string, string]> = {
  runner: ["Agentix runner", "var(--ink3)"], antigravity: ["Antigravity", "var(--blue)"], claude: ["Claude Code", "#d97757"],
  codex: ["Codex", "#10a37f"], mcp: ["Plugin servers", "var(--purple)"], task: ["Agent commands", "var(--orange)"],
  service: ["Services", "var(--green)"], drive: ["Drive", "#5ac8fa"], other: ["Other", "var(--ink4)"],
};
const procKind = (k: string): [string, string] => (PROC_KINDS[k] ? [t(PROC_KINDS[k][0]), PROC_KINDS[k][1]] : [k, "var(--ink4)"]);
const gb = (b: number) => (b >= 100 * (1 << 30) ? `${Math.round(b / (1 << 30))} GB` : b >= 1 << 30 ? `${(b / (1 << 30)).toFixed(1)} GB` : `${Math.max(0, Math.round(b / (1 << 20)))} MB`);
const ago = (s: number) => (s < 3600 ? t("{m} min", { m: Math.max(1, Math.round(s / 60)) }) : s < 86400 ? t("{h} h", { h: Math.round(s / 3600) }) : t("{d} d", { d: Math.round(s / 86400) }));
function MachineTile({ name, used, of, frac, sub }: { name: string; used: string; of: string; frac: number | null; sub?: string }) {
  return (
    <div className="atile">
      <div className="an"><span className="en">{name}</span></div>
      <div className="av">{used}<small>{of}</small></div>
      {frac != null && <Bar frac={Math.max(0, Math.min(1, frac)) * 100} />}
      {sub && <div className="as">{sub}</div>}
    </div>
  );
}
// "12.3 GB" of "31 GB" as the tile's big figure and its small rest.
function SizeTile({ name, used, total }: { name: string; used: number; total: number }) {
  const [n, unit] = gb(used).split(" ");
  return <MachineTile name={name} used={n} of={" " + t("{unit} of {total}", { unit, total: gb(total) })} frac={total ? used / total : null} />;
}
const ProcItems = ({ g }: { g: Any }) => (
  <div className="pitems">
    {g.items.map((i: Any, k: number) => (
      <div key={k} className="pitem">
        <span className="pn">{i.name}{i.count > 1 && <> <span className="pcount">×{i.count}</span></>}</span>
        <span className="pd">{i.detail || ""}</span><span className="pm">{gb(i.rss)}</span>
        <span className="pc">{i.cpu ? `${Math.round(i.cpu)}%` : ""}</span><span className="pa">{ago(i.age)}</span>
      </div>
    ))}
  </div>
);
function toggleProcGroup(kind: string) {
  const opening = !S.procOpen.has(kind);
  if (opening) S.procOpen.add(kind); else S.procOpen.delete(kind);
  render();
  const row = opening && document.querySelector(`#list [data-act="proc-group"][data-v="${CSS.escape(kind)}"]`);
  const panel = row && row.nextElementSibling && (row.nextElementSibling.matches(".pitems") ? row.nextElementSibling : row.nextElementSibling.querySelector(".pitems"));
  if (panel) motion()?.reveal(panel, 0, { duration: 220 });
}
function Processes() {
  if (!S.procs) return S.procsError ? <Empty title={t("Processes Unavailable")} sub={S.procsError} /> : <Loading />;
  const ms: Any[] = S.procs.machines || [];
  if (!ms.length) return <Empty title={t("No Machines")} />;
  const m = ms.find((x) => x.machine === S.procMachine) || ms[0];
  const pick = ms.length > 1 && (
    <span className="useg">{ms.map((x) => <button key={x.machine} className={`seg${x === m ? " on" : ""}`} data-act="proc-machine" data-v={x.machine} onClick={() => { S.procMachine = x.machine; render(); }}>{x.machine}</button>)}</span>
  );
  const mem = m.memory || {}, used = (mem.total || 0) - (mem.available || 0), swapUsed = (mem.swap_total || 0) - (mem.swap_free || 0);
  const load = (m.load || [0])[0];
  const groups: Any[] = (m.groups || []).filter((g: Any) => g.rss > 0).sort((a: Any, b: Any) => b.rss - a.rss);
  const max = groups.length ? groups[0].rss : 1;
  const bar = (g: Any) => <Bar frac={Math.max(1, g.rss / max * 100)} color={procKind(g.kind)[1]} />;
  const list = S.narrow
    ? (
      <div className="ecard ulist">
        {groups.map((g) => (
          <div key={g.kind} style={{ display: "contents" }}>
            <div className="uq agent tap" data-act="proc-group" data-v={g.kind} onClick={() => toggleProcGroup(g.kind)}>
              <span className="k">{procKind(g.kind)[0]} <span className="pcount">×{g.count}</span></span><span className="p">{gb(g.rss)}</span>{bar(g)}
            </div>
            {S.procOpen.has(g.kind) && <ProcItems g={g} />}
          </div>
        ))}
      </div>
    )
    : (
      <div className="ecard"><table className="ptab utab">
        <thead><tr><th>{t("Kind")}</th><th>{t("Memory")}</th><th>CPU</th><th>{t("Processes")}</th></tr></thead>
        <tbody>{groups.map((g) => {
          const open = S.procOpen.has(g.kind);
          return (
            <Rows key={g.kind}>
              <tr className={`prow${open ? " open" : ""}`} data-act="proc-group" data-v={g.kind} onClick={() => toggleProcGroup(g.kind)}>
                <td><span className="pcell"><i className="edot" style={{ background: procKind(g.kind)[1] }} /><span className="pn">{procKind(g.kind)[0]}</span></span></td>
                <td className="ushare">{bar(g)}<span className="fpct wide">{gb(g.rss)}</span></td>
                <td>{g.cpu ? `${Math.round(g.cpu)}%` : ""}</td><td>{g.count}</td>
              </tr>
              {open && <tr className="pexp"><td colSpan={4}><ProcItems g={g} /></td></tr>}
            </Rows>
          );
        })}</tbody>
      </table></div>
    );
  return (
    <div className="elist usage">
      <div className="egroup"><div className="ehead"><span>{m.machine}</span>{pick}</div><div className="atiles">
        <SizeTile name={t("Memory")} used={used} total={mem.total || 0} />
        {mem.swap_total ? <SizeTile name={t("Swap")} used={swapUsed} total={mem.swap_total} /> : null}
        <MachineTile name={t("Load")} used={load.toFixed(1)} of={" " + t("on {n} cores", { n: m.cpus })} frac={m.cpus ? load / m.cpus : null}
          sub={m.load && !S.narrow ? t("{five} over 5 min, {fifteen} over 15", { five: m.load[1].toFixed(1), fifteen: m.load[2].toFixed(1) }) : ""} />
        {m.disk ? <SizeTile name={t("Disk")} used={m.disk.used} total={m.disk.total} /> : null}
      </div></div>
      <div className="egroup"><div className="ehead"><span>{t("Memory by Kind")}</span></div>
        <Split parts={groups.map((g) => ({ key: g.kind, size: g.rss, color: procKind(g.kind)[1], label: `${procKind(g.kind)[0]} ${gb(g.rss)}` }))} />
        {list}
      </div>
    </div>
  );
}
const Rows = ({ children }: { children: ReactNode }) => <>{children}</>;

export function RuntimeList() {
  return S.tab === "settings" ? <Settings /> : S.tab === "usage" ? <><div className="elist usage"><UsageAccounts /><UsageAgents /></div></> : S.tab === "processes" ? <Processes /> : <Plugins />;
}
