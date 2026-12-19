// The moment the runner starts exiting (SIGUSR1 in-place restart, SIGTERM stop) it says nothing more to anyone: no
// events to the app, no pushes, no HTTP answers, nothing to the hub. The engines keep running under their hosts and
// the next runner reports them; what this one still sees while letting go (its own sockets closing) is not news.

const controller = new AbortController();
export const shutdown = controller.signal;
export const shuttingDown = () => controller.signal.aborted;
export function beginShutdown(): boolean {
  if (controller.signal.aborted) return false;
  controller.abort();
  return true;
}
