// Runtime's model: the plugins (the agy plugins and their checks), the environment config (Settings),
// the accounts' usage and each machine's processes.
import { api, get, type HttpError } from "../shared/page-bridge";
import { render, S, type Any } from "./state";
import { confirmDlg, toast } from "./ui";
import { t } from "../shared/i18n";

// ---- Plugins ----------------------------------------------------------------------------------
// Every change patches only what it touched, never a whole reload: the page lagged while each toggle
// waited for a full refresh.
export const pluginPath = (name: string) => "/v1/plugins/" + encodeURIComponent(name);
export const pluginOf = (name: string | null) => (S.plugins || []).find((x) => x.name === name);
export async function loadPlugins() {
  try {
    S.plugins = (await get<{ plugins?: Any[] }>("/v1/plugins/overview")).plugins || [];
    S.plugError = null;
    applyEnvPlugins();
  } catch (e) { S.plugError = (e as Error).message; }
  render();
  if (S.plugin) loadPlugin(S.plugin, true);
}
export async function loadPlugin(name: string, quiet?: boolean) {
  try {
    S.details[name] = await get(`${pluginPath(name)}?days=7`);
  } catch (e) { if (!quiet) toast((e as Error).message); }
  if (S.plugin === name) render();
}
export async function runCheck(name: string) {
  S.checking.add(name);
  render();
  try {
    const r = await api<{ check?: Any }>("POST", `${pluginPath(name)}/check`, {});
    const p = pluginOf(name);
    if (p && r && r.check) { p.check = r.check; p.recent = [...(p.recent || []), r.check.ok]; }
    const d = S.details[name];
    if (d && r && r.check) { d.check = r.check; d.checks = [...(d.checks || []), r.check]; }
  } catch (e) { toast((e as Error).message); }
  S.checking.delete(name);
  render();
}
// A plugin the environment lists is switched there (`plugins[].enabled`, which the container applies,
// cloud-move#58); one it does not list stays this machine's own, switched through the runner.
export async function setEnabled(name: string, on: boolean) {
  const p = pluginOf(name);
  if (!p) return;
  p.enabled = on;
  if (S.details[name]) S.details[name].enabled = on;
  render();
  if (envPlugin(name)) {
    const ok = await saveEnv((b) => {
      b.plugins = (b.plugins || []).map((x: Any) => (pluginName(x) === name ? Object.assign(typeof x === "object" ? x : {}, { name, enabled: on }) : x));
    }, true);
    if (!ok) p.enabled = !on;
    if (S.details[name]) S.details[name].enabled = p.enabled;
    render();
    return;
  }
  try {
    const r = await api<{ plugin?: Any }>("POST", pluginPath(name), { enabled: on });
    if (r && r.plugin) Object.assign(p, r.plugin);
  } catch (e) {
    p.enabled = !on;
    toast((e as Error).message);
  }
  if (S.details[name]) S.details[name].enabled = p.enabled;
  render();
}

// A plugin without a bundled icon: its own icon.png from the runner, fetched once.
export const iconSrc: Record<string, string> = {};
const iconLoads: Record<string, Promise<string>> = {};
const iconTried = new Set<string>();
export function iconFallback(name: string) {
  if (!name || iconTried.has(name)) return;
  iconTried.add(name);
  const p = pluginOf(name);
  if (!p || !p.icon) { iconSrc[name] = ""; render(); return; }
  iconLoads[name] = iconLoads[name] || api("GET", `${pluginPath(name)}/icon`, { as: "dataURL" });
  iconLoads[name].then((url) => { iconSrc[name] = url; render(); }, () => { iconSrc[name] = ""; render(); });
}

// ---- Environment (Settings) -------------------------------------------------------------------
// swarmd's `environment` config file (GET/PUT /v1/configs/environment, written whole over the version
// read: an edit made on an older copy is refused, then read again) and what the container last reported
// having applied (`/status`: each repository's clone by path, each exit's latency). cloud-move, 2026-12-03.
const ENV = "/v1/configs/environment";
export const envBody = (): Any => (S.env && S.env.body) || {};
// A repository is {name, url, branch?}, cloned into ~/Projects/<name> (cloud-move#25); the container
// reports each by name.
export const repoName = (r: Any): string => r.name || String(r.url || "").replace(/\/+$/, "").split("/").pop()!.replace(/\.git$/, "");
const repoPath = (r: Any) => `~/projects/${repoName(r)}`;
const repoOf = (name: string) => (envBody().repos || []).find((r: Any) => repoName(r) === name);
export const cloneOf = (r: Any): Any => { const all = (S.envStatus && S.envStatus.repos) || {}; return all[repoName(r)] || null; };
export const failedClone = (r: Any) => (cloneOf(r) || {}).state === "error";
const pluginName = (x: Any) => x && x.name;
const envPlugin = (name: string) => (S.env && S.env.version && Array.isArray(envBody().plugins) ? envBody().plugins.find((x: Any) => pluginName(x) === name) : null);
// The switches show the environment's state for the plugins it lists.
function applyEnvPlugins() {
  for (const p of S.plugins || []) {
    const e = envPlugin(p.name);
    if (e && typeof e === "object" && "enabled" in e) p.enabled = e.enabled !== false;
  }
}
export async function loadEnv() {
  try { S.env = await get(ENV); S.envError = null; } catch (e) {
    if ((e as HttpError).status === 404) { S.env = { version: 0, body: {} }; S.envError = null; } else if (!S.env) S.envError = (e as Error).message;
  }
  // `/status` is each machine's last report: the one named in the file, else the newest.
  try {
    const all = (await get<Record<string, Any>>(`${ENV}/status`)) || {};
    const named = envBody().machine;
    const key = all[named] ? named : Object.keys(all).sort((a, b) => (all[b].reported_at || 0) - (all[a].reported_at || 0))[0];
    S.envStatus = key ? Object.assign({ machine: key }, all[key]) : null;
  } catch (_) { /* no container has reported yet */ }
  applyEnvPlugins();
  render();
}
// Changes are shown at once and written whole; a refusal (another edit came first) reads the file again.
// `quiet`: the caller draws what changed itself (a plugin's switch).
export async function saveEnv(change: (body: Any) => void, quiet?: boolean) {
  if (!S.env) return false;
  const before = S.env;
  const body = JSON.parse(JSON.stringify(envBody()));
  change(body);
  S.env = Object.assign({}, before, { body });
  if (!quiet) render();
  try {
    const r = await api<{ version?: number; body?: Any }>("PUT", ENV, { body, version: before.version });
    if (r && r.version != null) S.env = r;
  } catch (e) {
    S.env = before;
    toast((e as Error).message);
    await loadEnv();
    return false;
  }
  if (!quiet) render();
  return true;
}
// "github.com/example/repo", "example/repo", "git@github.com:example/repo.git" or a full URL.
function repoFromInput(text: string) {
  let t = String(text || "").trim().replace(/\/+$/, "");
  if (!t) return null;
  const ssh = /^git@([^:]+):(.+)$/.exec(t);
  if (ssh) t = `https://${ssh[1]}/${ssh[2]}`;
  else if (/^[\w.-]+\/[\w.-]+$/.test(t)) t = `https://github.com/${t}`;
  else if (!/^[a-z]+:\/\//i.test(t)) t = `https://${t}`;
  const name = t.split("/").pop()!.replace(/\.git$/, "");
  if (!name) return null;
  return { name, url: t.replace(/\.git$/, "") };
}
export async function addRepo(text: string) {
  const r = repoFromInput(text);
  if (!r) return;
  if (repoOf(r.name)) { toast(t("{name} is already listed", { name: r.name })); return; }
  S.adding = null;
  await saveEnv((b) => { b.repos = [...(b.repos || []), r]; });
}
export function removeRepo(name: string) {
  const r = repoOf(name);
  if (!r) return;
  confirmDlg(t("Remove {name}?", { name }), t("{path} stays on the machine.", { path: repoPath(r) }), t("Remove"), true, () => {
    saveEnv((b) => { b.repos = (b.repos || []).filter((x: Any) => repoName(x) !== name); });
  });
}
// A Settings field by its key ("machine", "git.name", "runtime.claude_code").
export function fieldGet(key: string): string {
  const [a, b] = key.split(".");
  const v = envBody()[a];
  return b ? (v && v[b]) ?? "" : v ?? "";
}
export function fieldSet(key: string, value: string) {
  if (String(fieldGet(key)) === value) { S.field = null; render(); return; }
  S.field = null;
  saveEnv((body) => {
    const [a, b] = key.split(".");
    if (!b) { if (value) body[a] = value; else delete body[a]; return; }
    body[a] = Object.assign({}, body[a] || {});
    if (value) body[a][b] = value; else delete body[a][b];
  });
}

// ---- Usage and processes ----------------------------------------------------------------------
export async function loadUsage() {
  const days = S.usageDays;
  const accounts = get("/v1/usage").then((u) => { S.usage = u; S.usageError = null; }, (e) => { if (!S.usage) S.usageError = e.message; });
  const agents = get(`/v1/usage/agents?days=${days}`).then((u) => { S.agentUse[days] = u; S.agentUseError = null; }, (e) => { if (!S.agentUse[days]) S.agentUseError = e.message; });
  await Promise.all([accounts.then(() => S.tab === "usage" && render()), agents.then(() => S.tab === "usage" && render())]);
}
export async function loadProcs() {
  try { S.procs = await get("/v1/processes"); S.procsError = null; } catch (e) { if (!S.procs) S.procsError = (e as Error).message; }
  if (S.tab === "processes") render();
}
