// The page's own size as --vp-w / --vp-h, for `position: fixed` boxes.
//
// When the web view changes size (a chat with the right pane open and one without, New Chat, the
// keyboard), WebKit lays the page out at the new size at once but positions fixed boxes, and sizes
// vw/dvh, by a viewport rect the app process sends later: one frame on an idle app, seconds on a busy
// Mac. A composer anchored with `bottom: 0` / `right: 0` sat at the old size beside a page already at
// the new one, or below the keyboard, then jumped. An absolutely placed box with 100% width and height
// is sized by the initial containing block, which follows the new size in the same layout; a
// ResizeObserver on it runs before that frame is painted. Fixed boxes use
// `top: calc(var(--vp-h) - <their own height>)` and `width: var(--vp-w)`, with no transform;
// `scripts/design-lint.js` enforces it. (`top: var(--vp-h)` + `translateY(-100%)` lays the box out
// below the screen, and WebKit then cuts its Liquid Glass off at the bottom safe area.)
(function () {
  const root = document.documentElement;
  const box = document.createElement("div");
  box.setAttribute("aria-hidden", "true");
  box.style.cssText = "position:absolute;left:0;top:0;width:100%;height:100%;visibility:hidden;pointer-events:none;z-index:-1";
  let w = 0, h = 0;
  let sizeChanged = () => {};
  const notify = () => {
    window.dispatchEvent(new Event("swarm:viewport"));
  };
  const apply = (nw, nh) => {
    if (nw === w && nh === h) return;
    w = nw; h = nh;
    root.style.setProperty("--vp-w", `${nw}px`);
    root.style.setProperty("--vp-h", `${nh}px`);
    sizeChanged();
    notify();
  };
  new ResizeObserver((entries) => {
    const r = entries[entries.length - 1].contentRect;
    apply(r.width, r.height);
  }).observe(box);
  const mount = () => {
    root.appendChild(box);
    apply(root.clientWidth, root.clientHeight);
  };
  if (document.body) mount(); else document.addEventListener("DOMContentLoaded", mount, { once: true });

  // --vv-top: how far the visible area sits below the rect WebKit places fixed boxes in. It is 0
  // except for a frame or a few after the composer takes focus (voice input ends, a chat opens, New
  // Chat): WebKit scrolls to reveal the field, measured against the page as it was before the
  // keyboard (iPhone, 308 pt) or before the swap (Mac, 60 pt), while its rect for fixed boxes still
  // has the old place and height. The composer, hung from that rect's foot, showed that much higher
  // and snapped down into place. Boxes hung from the foot add it to their top.
  //
  // The visual viewport's scroll event comes a frame late, which drew the composer off by the same
  // amount on the frame the shift ended. So from each focus, size change or shift on, the offset is
  // read in every frame before paint for a while.
  const vv = window.visualViewport;
  let top = 0;
  let watchUntil = 0;
  // A scroll past either end (the rubber band) moves the visible area off that rect too, but there
  // WebKit keeps fixed boxes on screen itself, and the page's scroll position shows the overshoot.
  // On a Mac, scrolling on past the bottom sank the composer below the window by it.
  // That part of the offset is left out.
  const offset = () => {
    let t = vv ? Math.round(vv.offsetTop) : 0;
    if (t !== 0) {
      const se = document.scrollingElement || root;
      const y = se.scrollTop;
      const max = se.scrollHeight - Math.round(vv.height);
      const over = y > max + 1 ? y - max : y < 0 ? y : 0;
      if (over > 0 && t > 0) t = Math.max(0, t - over);
      else if (over < 0 && t < 0) t = Math.min(0, t - over);
    }
    if (t === top) return;
    top = t;
    root.style.setProperty("--vv-top", `${t}px`);
    notify();
  };
  const frame = () => {
    offset();
    if (performance.now() < watchUntil) requestAnimationFrame(frame);
  };
  const watch = () => {
    offset();
    const idle = performance.now() >= watchUntil;
    watchUntil = performance.now() + 1000;
    if (idle) requestAnimationFrame(frame);
  };
  sizeChanged = watch;
  document.addEventListener("focusin", watch, true);
  if (vv) {
    vv.addEventListener("scroll", watch);
    vv.addEventListener("resize", watch);
  }
})();
