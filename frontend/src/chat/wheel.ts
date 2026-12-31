// A single pixel wheel event can produce several compositor scrolls. WebKit may
// deliver the final position long after the usual input window on a busy page.
export function createWheelTracker() {
  let last = -Infinity;
  let pending = false;
  let step: { target: number; end: number; partial: boolean } | undefined;

  const active = (now: number) => pending || now - last < 300;

  function start(event: WheelEvent, now: number, y: number) {
    const previous = active(now) ? step : undefined;
    last = now;
    pending = true;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (last === now) pending = false;
    }));
    step = undefined;
    if (event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL || !event.deltaY) return;
    const end = document.documentElement.scrollHeight - innerHeight;
    // WebKit adds same-direction input to the outstanding destination, even
    // when the compositor has only presented part of the previous movement.
    const continuing = previous && previous.end === end && (previous.target - y) * event.deltaY > 0;
    const from = continuing ? previous.target : y;
    step = { target: Math.max(0, Math.min(end, from + event.deltaY)), end, partial: continuing ? previous.partial : false };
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

  return { start, scroll, reset, active };
}
