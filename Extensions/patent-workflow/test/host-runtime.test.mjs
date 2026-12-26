/**
 * Loads both `local.patent-workflow` and `local.fusion-search` into the real
 * PI-Desktop PluginRuntime (forked plugin-host-process.mjs, real manifest
 * validation, real permission gateway, and real IPC tool execution).
 */
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { resolveDbPath } from "../src/db.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const workflowExtDir = join(here, "..");
const fusionExtDir = join(workflowExtDir, "..", "fusion-search");
const repoRoot = join(workflowExtDir, "..", "..");

const primaryRepo = "D:\\专利局\\PI-Desktop";
const sharedDistHere = join(repoRoot, "packages", "shared", "dist", "index.js");
const sharedDistPrimary = join(primaryRepo, "packages", "shared", "dist", "index.js");
const effectiveRepoRoot = existsSync(sharedDistHere) ? repoRoot : (existsSync(sharedDistPrimary) ? primaryRepo : null);
const sharedDistCurrent = effectiveRepoRoot
  ? (() => {
    const indexPath = join(effectiveRepoRoot, "packages", "shared", "dist", "index.js");
    const workpanelPath = join(effectiveRepoRoot, "packages", "shared", "dist", "workpanel.js");
    return (existsSync(indexPath) && readFileSync(indexPath, "utf8").includes("isBrowserAction"))
      || (existsSync(workpanelPath) && readFileSync(workpanelPath, "utf8").includes("isBrowserAction"));
  })()
  : false;

function forkPluginProcess({ entry }) {
  const child = fork(entry, [], {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: { ...process.env },
  });
  child.stderr.on("data", () => {});
  child.stdout.on("data", () => {});
  return {
    postMessage: (message) => {
      if (child.connected) child.send(message);
    },
    onMessage: (handler) => child.on("message", handler),
    onExit: (handler) => child.on("exit", (code) => handler(code ?? 0)),
    kill: () => child.kill(),
  };
}

test(
  "both patent-workflow and fusion-search load and execute inside the real PluginRuntime",
  { skip: (!effectiveRepoRoot || !sharedDistCurrent) && "desktop workspace deps are not built or are stale" },
  async (t) => {
    const dataDir = mkdtempSync(join(tmpdir(), "pi-pw-host-"));
    const wsDir = mkdtempSync(join(tmpdir(), "pi-pw-ws-"));
    const prevDataDir = process.env.PI_DESKTOP_DATA_DIR;
    process.env.PI_DESKTOP_DATA_DIR = dataDir;
    const effDesktop = join(effectiveRepoRoot, "apps", "desktop");

    register(pathToFileURL(join(effDesktop, "test", "helpers", "ts-import-hooks.mjs")));
    const { PluginRuntime } = await import(pathToFileURL(join(effDesktop, "electron", "main", "plugin-runtime.ts")).href);

    const audits = [];
    const runtime = new PluginRuntime({
      hostEntry: join(effDesktop, "electron", "main", "plugin-host-process.mjs"),
      spawnProcess: forkPluginProcess,
      getWorkspacePath: () => wsDir,
      audit: (entry) => audits.push(entry),
      fetch: async () => ({ status: 500, headers: {}, bodyText: "network must not be called" }),
    });
    t.after(async () => {
      for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
      if (prevDataDir === undefined) delete process.env.PI_DESKTOP_DATA_DIR;
      else process.env.PI_DESKTOP_DATA_DIR = prevDataDir;
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(wsDir, { recursive: true, force: true });
    });

    await runtime.loadFromPath(workflowExtDir);
    await runtime.loadFromPath(fusionExtDir);

    const toolNames = runtime.getTools().map((tool) => tool.name).sort();
    for (const expected of [
      "plugin_local_patent_workflow_pw_application",
      "plugin_local_patent_workflow_pw_analysis",
      "plugin_local_patent_workflow_pw_charter",
      "plugin_local_patent_workflow_pw_search_coord",
      "plugin_local_patent_workflow_pw_reader_coord",
      "plugin_local_patent_workflow_pw_summary",
      "plugin_local_patent_workflow_pw_arbiter",
      "plugin_local_patent_workflow_pw_arbiter_coord",
      "plugin_local_fusion_search_fusion_boolean_search",
      "plugin_local_fusion_search_fusion_semantic_result_page",
      "plugin_local_fusion_search_fusion_full_text",
      "plugin_local_fusion_search_fusion_semantic_baseline",
    ]) {
      assert.ok(toolNames.includes(expected), `missing tool ${expected} in [${toolNames.join(", ")}]`);
    }

    const appTool = runtime.getTools().find((tool) => tool.name === "plugin_local_patent_workflow_pw_application");
    const saved = await appTool.execute(
      { action: "save_application", title: "宿主测试专利", claims: [{ claim_no: 1, text: "一种宿主测试装置。" }] },
      { sessionId: "s1", log: () => {} },
    );
    assert.equal(saved.ok, true);
    assert.equal(existsSync(join(wsDir, ".patent-workflow")), false);
    const expectedDb = resolveDbPath({
      workspacePath: wsDir,
      dataPath: join(dataDir, "plugins", "data", "local.patent-workflow"),
    });
    assert.equal(existsSync(expectedDb), true);

    const boolTool = runtime.getTools().find((tool) => tool.name === "plugin_local_fusion_search_fusion_boolean_search");
    const linted = await boolTool.execute(
      { database: "DWPI", query: "B60W2540/30/IC", cutoff_date: "2023.05.01" },
      { sessionId: "s1", log: () => {} },
    );
    assert.equal(linted.ok, false);
    assert.equal(linted.error.code, "QUERY_LINT_FAILED");
    assert.ok(Array.isArray(linted.error.violations));

    const arbCoordTool = runtime.getTools().find((tool) => tool.name === "plugin_local_patent_workflow_pw_arbiter_coord");
    const arbSummary = await arbCoordTool.execute(
      { action: "get_arbitration_summary", case_id: saved.case_id, claim_no: 1 },
      { sessionId: "s1", log: () => {} },
    );
    assert.equal(arbSummary.ok, true);
    assert.equal(arbSummary.status, "not_started");

    const arbTool = runtime.getTools().find((tool) => tool.name === "plugin_local_patent_workflow_pw_arbiter");
    const arbBrief = await arbTool.execute(
      { action: "get_arbitration_brief", case_id: saved.case_id, claim_no: 1, pack_id: "ARB-G1-P1" },
      { sessionId: "s1", log: () => {} },
    );
    assert.equal(arbBrief.ok, false);
    assert.equal(arbBrief.error.code, "PACK_NOT_FOUND");

    const denied = audits.filter((entry) => entry.ok === false);
    assert.deepEqual(denied, []);
  },
);
