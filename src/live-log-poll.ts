export type LiveLogState = { status: string; log: string; url: string | null };

const INTERVAL_MS = 1_500;
const MAX_RETRY_MS = 15_000;

export function startLiveLogPolling(
  request: (signal: AbortSignal) => Promise<Response>,
  update: (state: LiveLogState) => void,
  showConnectionLoss: (lost: boolean) => void,
): () => void {
  const controller = new AbortController();
  let delay = INTERVAL_MS;
  let timer = setTimeout(poll, delay);

  async function poll() {
    let next: LiveLogState;
    try {
      const res = await request(controller.signal);
      if (res.status === 401 || res.status === 404) {
        if (!controller.signal.aborted) showConnectionLoss(true);
        return;
      }
      if (!res.ok) throw new Error(String(res.status));
      next = await res.json() as LiveLogState;
    } catch {
      if (controller.signal.aborted) return;
      showConnectionLoss(true);
      delay = Math.min(delay * 2, MAX_RETRY_MS);
      timer = setTimeout(poll, delay);
      return;
    }

    if (controller.signal.aborted) return;
    showConnectionLoss(false);
    update(next);
    if (next.status === 'building') {
      delay = INTERVAL_MS;
      timer = setTimeout(poll, delay);
    }
  }

  return () => {
    clearTimeout(timer);
    controller.abort();
  };
}
