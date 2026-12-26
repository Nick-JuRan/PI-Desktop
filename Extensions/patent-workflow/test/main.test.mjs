import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { plainRow, resolveDbPath } from "../src/db.mjs";

const require = createRequire(import.meta.url);

function setupPi({ getWorkspacePath = () => null, workspacePath = null, dataPath = null, failRegisterName } = {}) {
  const registeredTools = new Map();
  const pi = {
    workspace: {
      get: async () => {
        const p = getWorkspacePath() ?? workspacePath;
        return p ? { path: p, name: "ws" } : null;
      },
    },
    plugin: { getDataPath: async () => dataPath },
    agent: {
      registerTool: async (tool) => {
        if (tool.name === failRegisterName) throw new Error("register boom");
        registeredTools.set(tool.name, tool);
      },
      unregisterTool: async (name) => { registeredTools.delete(name); },
    },
  };
  return { pi, registeredTools };
}

test("registers all 8 low-risk tools, stores per-workspace DB in plugin dataPath, and closes cleanly on unload", async () => {
  const ws = mkdtempSync(join(tmpdir(), "pw-main-ws-"));
  const ws2 = mkdtempSync(join(tmpdir(), "pw-main-ws2-"));
  const data = mkdtempSync(join(tmpdir(), "pw-main-data-"));
  let activeWs = ws;
  const prev = process.env.PATENT_WORKFLOW_DB_PATH;
  delete process.env.PATENT_WORKFLOW_DB_PATH;
  const { pi, registeredTools } = setupPi({ getWorkspacePath: () => activeWs, dataPath: data });
  globalThis.pi = pi;
  const plugin = require("../main.cjs");
  try {
    await plugin.onLoad();
    assert.deepEqual([...registeredTools.keys()], [
      "pw_application",
      "pw_analysis",
      "pw_charter",
      "pw_search_coord",
      "pw_reader_coord",
      "pw_summary",
      "pw_arbiter",
      "pw_arbiter_coord",
    ]);
    for (const tool of registeredTools.values()) {
      assert.equal(tool.risk, "low");
    }

    const saved = await registeredTools.get("pw_application").execute({
      action: "save_application",
      title: "主入口测试",
      claims: [{ claim_no: 1, text: "一种系统。" }],
    });
    assert.equal(saved.ok, true);
    assert.equal(existsSync(join(ws, ".patent-workflow")), false);

    const expectedDb = resolveDbPath({ workspacePath: ws, dataPath: data });
    assert.equal(existsSync(expectedDb), true);
    const reader = new DatabaseSync(expectedDb);
    try {
      const wsMeta = plainRow(reader.prepare("SELECT value FROM meta WHERE key = 'workspace_path'").get());
      assert.equal(wsMeta.value, resolve(ws));
    } finally {
      reader.close();
    }

    const listed = await registeredTools.get("pw_application").execute({ action: "list_cases" });
    assert.equal(listed.cases.length, 1);

    activeWs = ws2;
    const listedWs2 = await registeredTools.get("pw_application").execute({ action: "list_cases" });
    assert.equal(listedWs2.ok, true);
    assert.equal(listedWs2.cases.length, 0);
    assert.equal(existsSync(join(ws2, ".patent-workflow")), false);

    activeWs = ws;
    const listedWs1Again = await registeredTools.get("pw_application").execute({ action: "list_cases" });
    assert.equal(listedWs1Again.cases.length, 1);

    await plugin.onUnload();
    assert.equal(registeredTools.size, 0);
  } finally {
    await plugin.onUnload();
    delete globalThis.pi;
    if (prev !== undefined) process.env.PATENT_WORKFLOW_DB_PATH = prev;
    rmSync(ws, { recursive: true, force: true });
    rmSync(ws2, { recursive: true, force: true });
    rmSync(data, { recursive: true, force: true });
  }
});

test("falls back to plugin dataPath when workspace is null and rolls back on partial failure", async () => {
  const data = mkdtempSync(join(tmpdir(), "pw-fallback-"));
  const prev = process.env.PATENT_WORKFLOW_DB_PATH;
  delete process.env.PATENT_WORKFLOW_DB_PATH;
  const plugin = require("../main.cjs");
  try {
    const fail = setupPi({ workspacePath: null, dataPath: data, failRegisterName: "pw_charter" });
    globalThis.pi = fail.pi;
    await assert.rejects(plugin.onLoad(), /register boom/);
    assert.equal(fail.registeredTools.size, 0);

    const ok = setupPi({ workspacePath: null, dataPath: data });
    globalThis.pi = ok.pi;
    await plugin.onLoad();
    const list = await ok.registeredTools.get("pw_application").execute({ action: "list_cases" });
    assert.equal(list.ok, true);
    assert.equal(existsSync(join(data, "workflow.sqlite")), true);
  } finally {
    await plugin.onUnload();
    delete globalThis.pi;
    if (prev !== undefined) process.env.PATENT_WORKFLOW_DB_PATH = prev;
    rmSync(data, { recursive: true, force: true });
  }
});
