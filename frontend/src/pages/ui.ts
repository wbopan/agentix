// Icons (stroke 1.8, 24 grid) and the page's floating bits: the toast, the confirm dialog and menus.
// The floating bits are drawn straight into <body>: they come and go through SwarmMotion.present,
// which needs to own the element for its exit.
import { esc } from "../shared/html";
import { t } from "../shared/i18n";

export const P: Record<string, string> = {
  brain: '<path d="M9.5 4.5A2.5 2.5 0 0 0 7 7a2.6 2.6 0 0 0-2.3 3.7A2.7 2.7 0 0 0 5.5 15.5 2.6 2.6 0 0 0 9 18.6a2 2 0 0 0 3 .9V6a2 2 0 0 0-2.5-1.5Z"/><path d="M14.5 4.5A2.5 2.5 0 0 1 17 7a2.6 2.6 0 0 1 2.3 3.7 2.7 2.7 0 0 1-.8 4.8A2.6 2.6 0 0 1 15 18.6a2 2 0 0 1-3 .9"/>',
  puzzle: '<path d="M10 4.5a2 2 0 1 1 4 0V6h3.5a1 1 0 0 1 1 1v3.5H17a2 2 0 1 0 0 4h1.5V18a1 1 0 0 1-1 1H14v-1.5a2 2 0 1 0-4 0V19H6.5a1 1 0 0 1-1-1v-3.5H7a2 2 0 1 0 0-4H5.5V7a1 1 0 0 1 1-1H10Z"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.4-4.4"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  chev: '<path d="m9 6 6 6-6 6"/>',
  chevd: '<path d="m6 9 6 6 6-6"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  pencil: '<path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16Z"/><path d="m13.5 6.5 4 4"/>',
  undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>',
  redo: '<path d="M20 12a8 8 0 1 1-2.3-5.6"/><path d="M20 4v4.5h-4.5"/>',
  doc: '<path d="M7 3.5h6.5L18 8v12.5H7Z"/><path d="M13 3.5V8.5h5"/>',
  folder: '<path d="M3.5 7.5a2 2 0 0 1 2-2H10l2 2h6.5a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2Z"/>',
  person: '<circle cx="12" cy="8.5" r="3.5"/><path d="M5 20a7 7 0 0 1 14 0"/>',
  spark: '<path d="M12 3.5 13.8 10 20.5 12l-6.7 2L12 20.5 10.2 14 3.5 12l6.7-2Z"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  warn: '<path d="M12 4 21 19.5H3Z"/><path d="M12 10v4.5M12 17.2v.3"/>',
  more: '<circle cx="6" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="18" cy="12" r="1.3"/>',
  terminal: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="m7.5 9.5 3 2.5-3 2.5M12.5 15h4"/>',
  book: '<path d="M5 4.5h9.5a2 2 0 0 1 2 2v13H7a2 2 0 0 1-2-2Z"/><path d="M5 17.5a2 2 0 0 1 2-2h9.5"/>',
  chat: '<path d="M5 5.5h14a1.5 1.5 0 0 1 1.5 1.5v8.5A1.5 1.5 0 0 1 19 17h-7l-4.5 3.5V17H5a1.5 1.5 0 0 1-1.5-1.5V7A1.5 1.5 0 0 1 5 5.5Z"/>',
  minus: '<path d="M5 12h14"/>',
  trash: '<path d="M5 7h14M10 7V5h4v2M7 7l1 12.5h8L17 7"/>',
  copy: '<rect x="8" y="8" width="11.5" height="11.5" rx="2"/><path d="M5 15.5V6a1.5 1.5 0 0 1 1.5-1.5H16"/>',
  x: '<path d="m7 7 10 10M17 7 7 17"/>',
  bolt: '<path d="M13 3.5 5.5 13.5H12l-1 7 7.5-10H12Z"/>',
  branch: '<circle cx="7" cy="5.5" r="2"/><circle cx="7" cy="18.5" r="2"/><circle cx="17" cy="8" r="2"/><path d="M7 7.5v9M17 10c0 4-10 3-10 6.5"/>',
  box: '<path d="M12 3 20 7.5v9L12 21l-8-4.5v-9L12 3Z"/><path d="m4 7.5 8 4.5 8-4.5M12 12v9"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="m11 12 8-8M16 7l2 2M14 9l2 2"/>',
  globe: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.5 2.5 3.5 5.5 3.5 8.5s-1 6-3.5 8.5c-2.5-2.5-3.5-5.5-3.5-8.5s1-6 3.5-8.5Z"/>',
  cpu: '<rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3"/>',
  minusc: '<circle cx="12" cy="12" r="9" fill="currentColor" stroke="none"/><path d="M7.5 12h9" stroke="#fff"/>',
};

export const ic = (name: string, size = 16, color = "currentColor", sw = 1.8) =>
  `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round">${P[name]}</svg>`;

// SwarmMotion (motion.js): the shared animation layer every in-app page loads before its script.
interface Motion {
  present(el: Element, open: boolean, variant: string, opts?: { remove?: boolean }): void;
  swap(el: Element): void;
  reveal(el: Element, delay: number, opts?: { duration?: number }): void;
}
export const motion = (): Motion | undefined => window.SwarmMotion;

let toastTimer: ReturnType<typeof setTimeout> | undefined;
export function toast(text: string) {
  let t = document.querySelector<HTMLElement>(".toast");
  if (!t) { t = document.createElement("div"); t.className = "toast"; t.hidden = true; document.body.appendChild(t); }
  t.textContent = text;
  motion()?.present(t, true, "toast");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { motion()?.present(t!, false, "toast"); }, 3200);
}

export function confirmDlg(title: string, message: string, action: string, danger: boolean, go: () => void) {
  const el = document.createElement("div");
  el.className = "confirm";
  el.hidden = true;
  el.innerHTML = `<div class="dlg" role="alertdialog"><b>${esc(title)}</b>${message ? `<p>${esc(message)}</p>` : ""}<div class="row"><button data-x>${esc(t("Cancel"))}</button><button class="go${danger ? " danger" : ""}" data-go>${esc(action)}</button></div></div>`;
  const dismiss = () => motion()?.present(el, false, "fade", { remove: true });
  el.addEventListener("click", (e) => {
    const at = e.target as Element;
    if (at.closest("[data-go]")) { dismiss(); go(); } else if (at === el || at.closest("[data-x]")) dismiss();
  });
  document.body.appendChild(el);
  motion()?.present(el, true, "fade");
  const dlg = el.querySelector(".dlg");
  if (dlg) motion()?.present(dlg, true, "pop");
  el.querySelector<HTMLElement>("[data-go]")!.focus();
}

export type MenuItem = "-" | { label: string; icon?: string; danger?: boolean; run: () => void };

export function menu(anchor: Element, items: MenuItem[]) {
  closeMenu();
  const el = document.createElement("div");
  el.className = "menu";
  el.hidden = true;
  el.innerHTML = items.map((it, i) => (it === "-" ? "<hr>" : `<button data-i="${i}" class="${it.danger ? "danger" : ""}">${it.icon ? ic(it.icon, 14) : ""}${esc(it.label)}</button>`)).join("");
  document.body.appendChild(el);
  el.hidden = false;
  const r = anchor.getBoundingClientRect();
  const w = el.offsetWidth;
  el.style.top = `${r.bottom + 6}px`;
  el.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w))}px`;
  el.hidden = true;
  motion()?.present(el, true, "pop");
  el.addEventListener("click", (e) => {
    const b = (e.target as Element).closest<HTMLElement>("[data-i]");
    if (!b) return;
    closeMenu();
    (items[+b.dataset.i!] as Exclude<MenuItem, "-">).run();
  });
  setTimeout(() => document.addEventListener("click", closeMenu, { once: true }), 0);
}
function closeMenu() {
  for (const m of document.querySelectorAll('.menu:not([data-motion-open="0"])')) motion()?.present(m, false, "pop", { remove: true });
}
