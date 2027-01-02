import { useEffect, useState } from "react";
import { loadList } from "./data";
import { api } from "./hub";

interface Setup {
  needs_onboarding: boolean;
  setup_status: "none" | "pending" | "ready" | "failed";
  setup_session?: string;
  setup_error?: string;
  engines: { id: string; label: string }[];
  person: { name: string; lang: string };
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
  if (dismissed || (!setup?.needs_onboarding && !pending && !error)) return null;

  async function submit(form: HTMLFormElement, skip: boolean) {
    const data = new FormData(form);
    setBusy(true);
    setError("");
    try {
      await api("POST", "/v1/onboarding/start", {
        name: data.get("name"), lang: data.get("lang"), engine: skip ? undefined : data.get("engine"), skip,
      });
      if (skip) setDismissed(true);
      else setAttempt(n => n + 1);
    } catch (e) {
      setBusy(false);
      setError((e as Error).message);
    }
  }

  return <section className="setup" aria-label="First run">
    <strong>Welcome to Agentix</strong>
    <p>Get help connecting repositories and setting up memory, or start chatting below.</p>
    {error && <p role="alert">{error} <button onClick={() => { setError(""); setAttempt(n => n + 1); }}>Refresh</button></p>}
    {setup && <>
      {setup.setup_error && <p role="alert">{setup.setup_error}</p>}
      {!setup.engines.length && <p>Sign in to Claude Code, Codex or Antigravity, run <code>./agentix up</code> and reload.</p>}
      <form onSubmit={event => { event.preventDefault(); void submit(event.currentTarget, false); }}>
        <label>Name<input name="name" maxLength={80} placeholder="Optional"
          defaultValue={setup.person.name === "the user" ? "" : setup.person.name} /></label>
        <label>Replies<select name="lang" defaultValue={setup.person.lang}>
          <option value="en">English</option><option value="zh">中文</option>
        </select></label>
        {!!setup.engines.length && <label>Engine<select name="engine" required>
          {setup.engines.map(e => <option key={e.id} value={e.id}>{e.label}</option>)}
        </select></label>}
        <button type="submit" disabled={busy || pending || !setup.engines.length}>
          {pending ? "Starting…" : "Launch Setup Agent"}
        </button>
        <button type="button" disabled={busy && !pending} onClick={event => void submit(event.currentTarget.form!, true)}>Skip</button>
      </form>
    </>}
  </section>;
}
