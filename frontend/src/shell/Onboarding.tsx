import { useEffect, useState } from "react";
import { loadList } from "./data";
import { LANGS, LANGUAGES, type Lang } from "@agentix/protocol/lang";
import { applyLanguage } from "./host";
import { api } from "./hub";
import { t } from "../shared/i18n";

interface Setup {
  needs_onboarding: boolean;
  setup_status: "none" | "pending" | "ready" | "failed";
  setup_session?: string;
  setup_error?: string;
  engines: { id: string; label: string }[];
  person: { name: string; lang: Lang; lang_auto: boolean };
}

export function Onboarding() {
  const [setup, setSetup] = useState<Setup>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    if (dismissed) return;
    let stopped = false;
    let timer: number;
    async function check(follow: boolean) {
      try {
        const state = await api<Setup>("GET", "/v1/onboarding");
        if (stopped) return;
        if (follow && state.setup_session) {
          await loadList();
          if (!stopped) location.hash = "#/chat/" + encodeURIComponent(state.setup_session);
          return;
        }
        setSetup(state);
        if (state.setup_status === "pending") timer = window.setTimeout(() => check(true), 1000);
        else setBusy(false);
      } catch (e) {
        if (!stopped) { setBusy(false); setError((e as Error).message); }
      }
    }
    void check(attempt > 0);
    return () => { stopped = true; clearTimeout(timer); };
  }, [attempt, dismissed]);

  const pending = setup?.setup_status === "pending" && !error;
  if (dismissed || !setup || (!setup.needs_onboarding && !pending && !error)) return null;

  async function submit(form: HTMLFormElement, skip: boolean) {
    const data = new FormData(form);
    const chosen = data.get("lang") || undefined; // Empty for Automatic, which leaves detection on.
    setBusy(true);
    setError("");
    try {
      await api("POST", "/v1/onboarding/start", {
        name: data.get("name"), lang: chosen, engine: skip ? undefined : data.get("engine"), skip,
      });
      if (chosen) applyLanguage(chosen);
      if (skip) setDismissed(true);
      else setAttempt(n => n + 1);
    } catch (e) {
      setBusy(false);
      setError((e as Error).message);
    }
  }

  return <section className="setup" aria-label={t("First run")}>
    <strong>{t("Welcome to Agentix")}</strong>
    <p>{t("Connect repositories and set up memory, or skip setup to chat. Optional automatic memory updates use your coding engine’s quota.")}</p>
    {error && <p role="alert">{error} <button onClick={() => { setError(""); setAttempt(n => n + 1); }}>{t("Refresh")}</button></p>}
    {setup.setup_error && <p role="alert">{setup.setup_error}</p>}
    {!setup.engines.length && <p>{t("Sign in to Claude Code, Codex or Antigravity, run {command} and reload.", { command: "./agentix up" })}</p>}
    <form onSubmit={event => { event.preventDefault(); void submit(event.currentTarget, false); }}>
      <label>{t("Name")}<input name="name" maxLength={80} placeholder={t("Optional")}
        defaultValue={setup.person.name === "the user" ? "" : setup.person.name} /></label>
      <label>{t("Language")}<select name="lang" defaultValue={setup.person.lang_auto ? "" : setup.person.lang}>
        {setup.person.lang_auto && <option value="">{t("Automatic ({language})", { language: LANGUAGES[setup.person.lang].label })}</option>}
        {LANGS.map(code => <option key={code} value={code}>{LANGUAGES[code].label}</option>)}
      </select></label>
      {!!setup.engines.length && <label>{t("Engine")}<select name="engine" required>
        {setup.engines.map(e => <option key={e.id} value={e.id}>{e.label}</option>)}
      </select></label>}
      <button type="submit" disabled={busy || pending || !setup.engines.length}>
        {pending ? t("Starting…") : t("Launch Setup Agent")}
      </button>
      <button type="button" disabled={busy && !pending} onClick={event => void submit(event.currentTarget.form!, true)}>{t("Skip")}</button>
    </form>
  </section>;
}
