import http from "node:http";
import https from "node:https";
import type { Socket } from "node:net";

/**
 * When Pi blocks its event loop (a long render, a large session write), Node runs due timers
 * before it reads sockets. A reply that arrived during the stall then loses to the export
 * timeout, and a write the collector already stored is reported as "Request timed out".
 *
 * This lets the loop read the socket once before a timeout fires. The timeout is unchanged:
 * it still fires when no reply bytes came in.
 */
function deferTimeoutPastStalls<T extends Socket>(socket: T): T {
  const emit = socket.emit;
  socket.emit = function (this: T, event: string | symbol, ...args: unknown[]) {
    if (event !== "timeout") return emit.call(this, event, ...args);
    const read = this.bytesRead;
    setImmediate(() => {
      if (!this.destroyed && this.bytesRead === read) emit.call(this, "timeout");
    });
    return true;
  } as T["emit"];
  return socket;
}

class HttpAgent extends http.Agent {
  override createConnection(...args: Parameters<http.Agent["createConnection"]>) {
    return deferTimeoutPastStalls(super.createConnection(...args) as Socket);
  }
}

class HttpsAgent extends https.Agent {
  override createConnection(...args: Parameters<https.Agent["createConnection"]>) {
    return deferTimeoutPastStalls(super.createConnection(...args) as Socket);
  }
}

/** An OTLP `httpAgentOptions` factory; keeps the exporter's default keep-alive. */
export const stallTolerantAgent = (protocol: string) =>
  protocol === "https:" ? new HttpsAgent({ keepAlive: true }) : new HttpAgent({ keepAlive: true });
