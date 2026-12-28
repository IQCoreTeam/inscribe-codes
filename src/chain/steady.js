// Chrome slows a hidden tab's timers to one a second, then one a minute. The
// SDK paces sends and polls for landed chunks on timers, so an upload in a
// background tab crawls and then stalls. A worker's timers keep time, so while
// the wrapped write runs setTimeout counts there instead.
export const steady = (write) => async (args) => {
  const worker = new Worker(URL.createObjectURL(new Blob(["onmessage=(e)=>setTimeout(()=>postMessage(e.data.id),e.data.ms)"])));
  const calls = new Map();
  const nativeSet = window.setTimeout;
  const nativeClear = window.clearTimeout;
  let nextId = -1; // negative, so a native id never collides
  let on = true;
  const retire = () => { if (!on && !calls.size) worker.terminate(); };
  worker.onmessage = (e) => {
    const call = calls.get(e.data);
    calls.delete(e.data);
    retire();
    if (call) call();
  };
  window.setTimeout = (fn, ms, ...rest) => {
    const id = nextId--;
    calls.set(id, () => fn(...rest));
    worker.postMessage({ id, ms: ms || 0 });
    return id;
  };
  window.clearTimeout = (id) => { if (id < 0) calls.delete(id); else nativeClear(id); };
  try { return await write(args); } finally {
    window.setTimeout = nativeSet;
    window.clearTimeout = nativeClear;
    on = false;
    retire();
  }
};
