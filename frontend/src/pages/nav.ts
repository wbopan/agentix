// Narrow windows push what is picked over the list; the app's header shows its title and a back
// button (`{op: "detail"}`).
import { post } from "../shared/page-bridge";
import { S } from "./state";

export function pushDetail(title: string) {
  if (!S.narrow) return;
  S.pushed = true;
  document.body.classList.add("pushed");
  document.querySelector("#detail .scroll")?.scrollTo(0, 0);
  post({ op: "detail", title });
}
export function popDetail() {
  S.pushed = false;
  document.body.classList.remove("pushed");
  post({ op: "detail", title: null });
}
