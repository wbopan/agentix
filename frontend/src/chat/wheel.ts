// A single pixel wheel event can produce several compositor scrolls. WebKit may
// deliver the final position long after the usual input window on a busy page.
export function createWheelTracker() {
  let last = -Infinity;
  let pending = false;
  let step: { target: number; end: number; partial: boolean } | undefined;

  function start(event: WheelEvent, now: number, y: number) {
    last = now;
    pending = true;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (last === now) pending = false;
    }));
    step = undefined;
    if (event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL || !event.deltaY) return;
    const end = document.documentElement.scrollHeight - innerHeight;
    step = { target: Math.max(0, Math.min(end, y + event.deltaY)), end, partial: false };
  }

  function scroll(previous: number, y: number, own: boolean, input: boolean) {
    if (!own) pending = false;
    const current = step;
    step = undefined;
    if (!current || own || current.end !== document.documentElement.scrollHeight - innerHeight) return false;
    const remaining = current.target - previous;
    if ((y - previous) * remaining <= 0) return false;
    // Only extend attribution for a split gesture that reaches its original
    // destination. A reversal, overshoot, layout clamp or app scroll cancels it.
    if (Math.abs(current.target - y) < 1) return current.partial;
    if (input && Math.abs(y - previous) < Math.abs(remaining)) {
      current.partial = true;
      step = current;
    }
    return false;
  }

  function reset() {
    last = -Infinity;
    pending = false;
    step = undefined;
  }

  return { start, scroll, reset, active: (now: number) => pending || now - last < 300 };
}
