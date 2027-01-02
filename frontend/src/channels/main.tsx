// The Channels page. Top: the channel list, then a sequence diagram running left to right, one lane
// per agent, each post an arrow from its sender's lane to its addressees'. Bottom left: the force
// graph of who wrote to whom. Bottom right: the posts in full. The three follow one "current post":
// scrolling the diagram or the posts moves it, the other panel follows, and the graph lights the
// senders, addressees and links of the posts in view.
//
// The app hosts this page (`ChannelsView`, `PageWebHost`) and talks to it through `window.Page`
// (init, setTheme, select, reply, setTop, pinch) and the `page` message handler: {op: "api"} proxies
// one request to swarmd (`/api/agents`, `/api/channels`, `/api/posts`), {op: "looks"} asks the app for
// agents' names and marks (`AppModel.agentRef`: the page never makes a mark), {op: "channels"} hands
// the native channel menu (iPhone) the list and keeps the pick, {op: "open"} opens a conversation.
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { post, reply } from "../shared/page-bridge";
import { loadAll, S } from "./data";
import { setFlush } from "./dom";
import { attachGraph, pinchFromApp } from "./graph";
import { applyTheme, attachSync, select, start } from "./sync";
import { App } from "./ui";
import { setLang } from "../shared/i18n";

const root = createRoot(document.getElementById("app")!);
// The diagram and the graph measure what React just drew: it draws synchronously.
flushSync(() => root.render(<App />));
setFlush(flushSync);
attachGraph();
attachSync();

window.Page = {
  reply,
  init(o: { platform?: string; lang?: string; theme?: string; top?: number; windowActive?: boolean; launch?: { channel?: string } }) {
    S.platform = o.platform || "ios";
    setLang(o.lang);
    S.channel = (o.launch && o.launch.channel) || null;
    document.documentElement.dataset.platform = S.platform;
    applyTheme(o.theme || "light");
    if (typeof o.windowActive === "boolean") {
      document.documentElement.classList.toggle("window-blurred", !o.windowActive);
    }
    if (o.top != null) document.documentElement.style.setProperty("--top", `${o.top}px`);
    start(loadAll);
  },
  setLang(tag: string) {
    setLang(tag);
    flushSync(() => root.render(<App />));
  },
  setTheme: applyTheme,
  setWindowActive(active: boolean) {
    document.documentElement.classList.toggle("window-blurred", !active);
  },
  setTop(px: number) { document.documentElement.style.setProperty("--top", `${px}px`); },
  select,
  pinch: pinchFromApp,
  command() {},
};
post({ op: "ready" });
