// These requests travel only over the discovery wrapper's private child pipe.
export const passiveHealthMethod = "browserjack/health-watch";
export const localBrowserMethod = "browserjack/local-browser-call";

export function isLocalBrowserMethod(method) {
  return method === passiveHealthMethod || method === localBrowserMethod;
}

export function idleTimeoutMs(value) {
  const milliseconds = Number(value ?? 0);
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 0 || milliseconds > 3_600_000) {
    throw new Error("BROWSERJACK_IDLE_TIMEOUT_MS must be between 0 and 3600000");
  }
  return milliseconds;
}

export function sleepingHealthResponse() {
  return {
    ok: true,
    workerSleeping: true,
    chromeDiscovered: false,
    userBindingUsable: false,
    tabsApiUsable: false,
  };
}
