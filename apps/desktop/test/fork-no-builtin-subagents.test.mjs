import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { forkBuiltinSubagentRows } = await import("../src/fork/no-builtin-subagents.ts");

test("the renderer wrap hides every builtin row, whatever main answered", () => {
  assert.deepEqual(forkBuiltinSubagentRows([]), []);
  assert.deepEqual(
    forkBuiltinSubagentRows([
      { name: "explorer", source: "builtin", enabled: true },
      { name: "code-reviewer", source: "builtin", enabled: false },
    ]),
    [],
  );
});

test("every production catalog read strips builtin subagents", async () => {
  const sessionLaunch = await readFile(
    new URL("../electron/main/runtime/session-launch.ts", import.meta.url),
    "utf8",
  );
  const skillsIpc = await readFile(
    new URL("../electron/main/ipc/skills-ipc.ts", import.meta.url),
    "utf8",
  );
  const launchResolver = await readFile(
    new URL("../../../packages/host-runtime/src/launch-resolver.ts", import.meta.url),
    "utf8",
  );
  // The strip rides the loader's own promise so upstream's source contract on
  // the `sessionSubagents(policy, async () => loadSubagentDefinitions(root,`
  // call shape keeps matching.
  for (const source of [sessionLaunch, skillsIpc, launchResolver]) {
    assert.match(source, /\.then\(stripBuiltinSubagents\)/);
  }
});

test("Settings wraps both builtin row sources with the fork guard", async () => {
  const subagentSettings = await readFile(
    new URL("../src/components/settings/subagent-settings.ts", import.meta.url),
    "utf8",
  );
  const wraps = subagentSettings.match(/forkBuiltinSubagentRows\(/g) ?? [];
  assert.equal(wraps.length, 2, "catalog path and fallback path are both wrapped");
  // Upstream's own sources stay in place behind the wrap, so the page still
  // reads `catalog.builtins` and the shared fallback on an old main process.
  assert.match(subagentSettings, /catalog\.builtins/);
  assert.match(subagentSettings, /fallbackBuiltinDefinitions/);
});
