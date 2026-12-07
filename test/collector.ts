import { Worker } from "node:worker_threads";
import { once } from "node:events";

/**
 * A collector on its own thread, like sigiro in its own process: it keeps answering while the
 * test stalls the main thread. It posts each request's path and body, answers metrics at once
 * and traces per `traces`: "ok" answers, "hang" never does.
 */
export async function threadCollector(traces: "ok" | "hang") {
  const worker = new Worker(
    `const { parentPort, workerData } = require("node:worker_threads");
     const server = require("node:http").createServer((req, res) => {
       const chunks = [];
       req.on("data", (c) => chunks.push(c));
       req.on("end", () => {
         parentPort.postMessage({ path: req.url, body: Buffer.concat(chunks) });
         if (req.url === "/v1/traces" && workerData === "hang") return;
         res.end();
       });
     });
     server.listen(0, "127.0.0.1", () => parentPort.postMessage({ port: server.address().port }));`,
    { eval: true, workerData: traces },
  );
  const [{ port }] = await once(worker, "message");
  return { endpoint: `http://127.0.0.1:${port}`, worker, close: () => worker.terminate() };
}
