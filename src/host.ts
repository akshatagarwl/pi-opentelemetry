import type { TelemetryContext } from "@earendil-works/pi-telemetry";
import { config } from "./config.ts";
import { startTelemetry } from "./runtime.ts";

export interface HostTelemetry {
  /** Pass to Pi Durable's `Harness.open` options; Pi AI requests become its children. */
  readonly context: TelemetryContext;
  close(): Promise<void>;
}

/**
 * OTLP export for another Pi host, such as Ultimate. The host's native, content-free Pi
 * telemetry goes to the configured pi-opentelemetry endpoint under the host's own service name.
 * Resolves undefined when no endpoint is configured.
 */
export async function startHostTelemetry(
  service: { name: string; version?: string },
  env: Readonly<Record<string, string | undefined>> = process.env,
  path?: string,
): Promise<HostTelemetry | undefined> {
  const cfg = config(env as NodeJS.ProcessEnv, path);
  if (!cfg.endpoint) return undefined;
  const { telemetry, close } = await startTelemetry({
    ...cfg,
    content: false,
    serviceName: service.name,
    serviceVersion: service.version,
  });
  return { context: telemetry.adapter, close };
}
