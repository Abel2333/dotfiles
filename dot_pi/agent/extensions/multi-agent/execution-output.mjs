/** Drain managed shell stdout/stderr through close/end or 100ms of quiet after result IPC.
 * The child must expose stdout/stderr and IPC events. Streams are closed on completion;
 * missing result IPC rejects after wrapper exit and IPC disconnect at the drained boundary.
 */
export function waitForManagedResult(child, onData) {
  return new Promise((resolve, reject) => {
    let value;
    let timer;
    let settled = false;
    let exited = false;
    let disconnected = false;
    const streams = [child.stdout, child.stderr].filter(Boolean);
    const ended = new Set(streams.filter(stream => stream.readableEnded));
    const finish = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener("message", message);
      child.removeListener("close", close);
      child.removeListener("exit", exit);
      child.removeListener("disconnect", disconnect);
      child.removeListener("error", fail);
      for (const stream of streams) {
        stream.removeListener("data", data);
        stream.removeListener("end", ends.get(stream));
        stream.destroy();
      }
      if (error) reject(error);
      else resolve(value);
    };
    const drained = () => finish(value ? undefined : new Error("Managed shell exited before result"));
    const canDrain = () => value || (exited && disconnected);
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(drained, 100);
    };
    const data = chunk => { onData(chunk); if (canDrain()) arm(); };
    const ends = new Map(streams.map(stream => [stream, () => {
      ended.add(stream);
      if (canDrain() && ended.size === streams.length) drained();
    }]));
    const message = message => {
      if (message.type !== "result" || value) return;
      value = { exitCode: message.exitCode };
      if (ended.size === streams.length) finish();
      else arm();
    };
    const afterExit = () => {
      if (!canDrain()) return;
      if (ended.size === streams.length) drained();
      else arm();
    };
    const exit = () => { exited = true; afterExit(); };
    const disconnect = () => { disconnected = true; afterExit(); };
    const close = drained;
    const fail = error => finish(error);
    child.on("message", message);
    child.once("close", close);
    child.once("exit", exit);
    child.once("disconnect", disconnect);
    child.once("error", fail);
    for (const stream of streams) {
      stream.on("data", data);
      stream.once("end", ends.get(stream));
    }
  });
}
