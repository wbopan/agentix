import { userHistory } from "./format";
import type { AppState } from "./types";

// Coalesce changes from the transcript, live controls and scroll position.
// A new session still needs its first snapshot when its controls look identical.
export function createComposerState(appState: AppState, postToSwift: (msg: Record<string, unknown>) => void) {
  const composerState: {
    canContinue: boolean;
    stopping: boolean;
    progress: { count: string; expanded: boolean; wide: boolean } | null;
    history: string[];
    below: string | null;
    belowUnreadCount: number;
  } = { canContinue: false, stopping: false, progress: null, history: [], below: null, belowUnreadCount: 0 };
  let composerStateKey = "";
  let composerStateQueued = false;

  function pushComposerState(): void {
    if (composerStateQueued) return;
    composerStateQueued = true;
    queueMicrotask(() => {
      composerStateQueued = false;
      composerState.history = appState.screen === "chat" ? userHistory(appState.itemsOrder) : [];
      const key = JSON.stringify([appState.sessionId, composerState]);
      if (key === composerStateKey) return;
      composerStateKey = key;
      postToSwift({ action: "composerState", sessionId: appState.sessionId, ...composerState });
    });
  }
  return { composerState, pushComposerState };
}
