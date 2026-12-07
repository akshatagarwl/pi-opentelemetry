/**
 * Sends serialized OTLP requests from a worker thread.
 *
 * The request and its timeout run on this thread's event loop. When Pi blocks its own loop
 * (a long render, a large session write), the 2 s timeout still measures the collector, not
 * the stall, and a reply that arrives during the stall is read on time.
 *
 * Only Node built-ins and fetch: Node runs this file as is under tests, Bun runs it in Pi.
 */
import { parentPort } from "node:worker_threads";
import type { ExportRequest, ExportReply } from "./export-transport.ts";

const port = parentPort!;

async function send({
  id,
  url,
  headers,
  body,
  timeoutMillis,
}: ExportRequest): Promise<ExportReply> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: body as Uint8Array<ArrayBuffer>,
      signal: AbortSignal.timeout(timeoutMillis),
    });
    const data = new Uint8Array(await res.arrayBuffer());
    return { id, status: res.status, statusText: res.statusText, data };
  } catch (error) {
    const e = error as {
      name?: string;
      message?: string;
      code?: string;
      cause?: { code?: string };
    };
    if (e.name === "TimeoutError" || e.name === "AbortError")
      return { id, error: { name: "TimeoutError", message: "Request timed out" } };
    // Node reports connection errors as "fetch failed" with the errno in `cause`; Bun as `code`.
    const name = e.cause?.code ?? e.code ?? e.name ?? "Error";
    return { id, error: { name, message: e.cause?.code ?? e.message ?? String(error) } };
  }
}

port.on("message", (request: ExportRequest) => {
  void send(request).then((reply) => port.postMessage(reply));
});
