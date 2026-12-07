import { Worker } from "node:worker_threads";
import {
  OTLPExporterError,
  type ExportResponse,
  type IExporterTransport,
} from "@opentelemetry/otlp-exporter-base";

export interface ExportRequest {
  id: number;
  url: string;
  headers: Record<string, string>;
  body: Uint8Array;
  timeoutMillis: number;
}

export type ExportReply =
  | { id: number; status: number; statusText: string; data: Uint8Array }
  | { id: number; error: { name: string; message: string } };

// Tests run the TypeScript sources; the package ships compiled JavaScript.
const WORKER = new URL(
  `./export-worker${import.meta.url.endsWith(".ts") ? ".ts" : ".js"}`,
  import.meta.url,
);

/** One worker thread that sends every signal's OTLP requests off Pi's event loop. */
export class ExportWorker {
  private worker?: Worker;
  private nextId = 0;
  private pending = new Map<number, (reply: ExportReply) => void>();

  send(request: Omit<ExportRequest, "id">): Promise<ExportReply> {
    const worker = (this.worker ??= this.start());
    const id = this.nextId++;
    // Hold the process open only while a request is in flight.
    if (this.pending.size === 0) worker.ref();
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      worker.postMessage({ ...request, id } satisfies ExportRequest);
    });
  }

  close() {
    const worker = this.worker;
    this.worker = undefined;
    this.settleAll("export worker closed");
    return worker?.terminate();
  }

  private start() {
    const worker = new Worker(WORKER);
    worker.unref();
    worker.on("message", (reply: ExportReply) => {
      const resolve = this.pending.get(reply.id);
      this.pending.delete(reply.id);
      if (this.pending.size === 0) worker.unref();
      resolve?.(reply);
    });
    worker.on("error", (error: Error) => {
      this.worker = undefined;
      this.settleAll(`export worker failed: ${error.message}`);
    });
    worker.on("exit", () => {
      if (this.worker === worker) this.worker = undefined;
      this.settleAll("export worker exited");
    });
    return worker;
  }

  private settleAll(message: string) {
    const pending = [...this.pending];
    this.pending.clear();
    for (const [id, resolve] of pending) resolve({ id, error: { name: "WorkerError", message } });
  }
}

/** The OTLP transport for one signal's URL; its requests go through the shared worker. */
export function workerTransport(
  worker: ExportWorker,
  url: string,
  headers: Record<string, string>,
): IExporterTransport {
  const allHeaders = { ...headers, "Content-Type": "application/x-protobuf" };
  return {
    async send(body, timeoutMillis): Promise<ExportResponse> {
      const reply = await worker.send({ url, headers: allHeaders, body, timeoutMillis });
      if ("error" in reply)
        return {
          status: "failure",
          error: Object.assign(new Error(reply.error.message), { name: reply.error.name }),
        };
      if (reply.status >= 200 && reply.status <= 299)
        return { status: "success", data: reply.data };
      const text = new TextDecoder().decode(reply.data);
      return {
        status: "failure",
        error: new OTLPExporterError(reply.statusText, reply.status, text),
      };
    },
    // The worker is shared by all signals; Telemetry closes it after every exporter shut down.
    shutdown() {},
  };
}
