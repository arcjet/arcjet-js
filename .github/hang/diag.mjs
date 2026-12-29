// Temporary: dump open handles if this process is still alive after 30s.
import { appendFileSync } from "node:fs";
const describe = (h) => {
  const o = { type: h?.constructor?.name };
  try { if (typeof h.address === "function") o.address = h.address(); } catch {}
  for (const k of ["localPort", "remotePort", "destroyed", "readyState", "connecting", "listening", "_connections", "allowHalfOpen", "readableEnded", "writableEnded", "writableFinished", "encrypted", "pid", "spawnfile"]) {
    try { if (h[k] !== undefined) o[k] = h[k]; } catch {}
  }
  return o;
};
setTimeout(() => {
  appendFileSync(process.env.HANG_LOG, JSON.stringify({ pid: process.pid, argv: process.argv.slice(1), resources: process.getActiveResourcesInfo(), handles: process._getActiveHandles().map(describe) }, null, 1) + "\n");
}, 30_000).unref();
