import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { ConfigurationError, resolveConfig, type Config } from "./config-core.ts";
export { ConfigurationError, type Config } from "./config-core.ts";

export function config(
  env = process.env,
  path = join(getAgentDir(), "pi-opentelemetry.json"),
): Config {
  let text: string | undefined;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      throw new ConfigurationError({ message: "Invalid pi-opentelemetry configuration" });
  }
  return resolveConfig(env, text);
}
