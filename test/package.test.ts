import { test } from "vitest";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const pi = process.env.PI_HOST_ROOT ?? resolve("node_modules/@earendil-works/pi-coding-agent");

// The published tarball, unpacked under node_modules where Node will not strip types,
// must load as a Pi extension and as a host entry with no TypeScript in the way.
test("the packed package loads from node_modules", { timeout: 120_000 }, async () => {
  const work = resolve("node_modules/.package-test");
  rmSync(work, { recursive: true, force: true });
  const out = mkdtempSync(join(resolve("node_modules"), ".package-test-pack-"));
  try {
    const tarball = execFileSync("pnpm", ["pack", "--pack-destination", out], { encoding: "utf8" })
      .trim()
      .split("\n")
      .at(-1)!;
    const root = join(work, "node_modules/@akshatagarwl/pi-otel");
    mkdirSync(root, { recursive: true });
    execFileSync("tar", ["xzf", tarball, "-C", root, "--strip-components=1"]);
    const files = execFileSync("tar", ["tzf", tarball], { encoding: "utf8" });
    assert.ok(!/\.ts$/m.test(files.replace(/\.d\.ts$/gm, "")), "no TypeScript sources ship");

    const host = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const m = await import(${JSON.stringify(pathToFileURL(join(root, "dist/host.js")).href)});
         console.log(typeof m.startHostTelemetry, await m.startHostTelemetry({ name: "t" }, {}, "/nonexistent"));`,
      ],
      { encoding: "utf8" },
    );
    assert.equal(host.trim(), "function undefined");

    const { loadExtensions } = await import(`${pi}/dist/core/extensions/loader.js`);
    const loaded = await loadExtensions([join(root, "dist/index.js")], process.cwd());
    assert.deepEqual(loaded.errors, []);
    assert.equal(loaded.extensions.length, 1);
  } finally {
    rmSync(work, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});
