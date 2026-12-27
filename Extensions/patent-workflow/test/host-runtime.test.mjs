/**
 * Loads both `local.patent-workflow` and `local.fusion-search` into the real
 * PI-Desktop PluginRuntime (forked plugin-host-process.mjs, real manifest
 * validation, real permission gateway, and real IPC tool execution).
 */
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

test(
  "cross-process PluginRuntime grounding cache blocks fabricated and heading citations end-to-end",
  { skip: (!effectiveRepoRoot || !sharedDistCurrent) && "desktop workspace deps are not built or are stale" },
  async (t) => {
    const dataDir = mkdtempSync(join(tmpdir(), "pi-pw-grnd-data-"));
    const wsDir = mkdtempSync(join(tmpdir(), "pi-pw-grnd-ws-"));
    const groundingTmp = mkdtempSync(join(tmpdir(), "pi-pw-grnd-tmp-"));
    const prevDataDir = process.env.PI_DESKTOP_DATA_DIR;
    const prevTemp = process.env.TEMP;
    const prevTmp = process.env.TMP;
    const prevTmpDir = process.env.TMPDIR;
    process.env.PI_DESKTOP_DATA_DIR = dataDir;
    process.env.TEMP = groundingTmp;
    process.env.TMP = groundingTmp;
    process.env.TMPDIR = groundingTmp;

    const fsSettingsDir = join(dataDir, "plugins", "data", "local.fusion-search");
    mkdirSync(fsSettingsDir, { recursive: true });
    const exp = Math.floor(Date.now() / 1000) + 7200;
    const token = `h.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.s`;
    writeFileSync(join(fsSettingsDir, "settings.json"), JSON.stringify({ token }), "utf8");

    const effDesktop = join(effectiveRepoRoot, "apps", "desktop");
    register(pathToFileURL(join(effDesktop, "test", "helpers", "ts-import-hooks.mjs")));
    const { PluginRuntime } = await import(pathToFileURL(join(effDesktop, "electron", "main", "plugin-runtime.ts")).href);

    const mockHtml = `
      <table>
        <tr><td id="claim_title">权利要求</td></tr>
        <tr><td id="claim_1">1.一种双层隔热保温杯壳体。</td></tr>
        <tr><td id="description_title">说明书</td></tr>
        <tr><td id="description_1">技术领域</td></tr>
        <tr><td id="description_2">一种双层隔热保温杯壳体，用于减少热量散失。</td></tr>
      </table>`;

    const runtime = new PluginRuntime({
      hostEntry: join(effDesktop, "electron", "main", "plugin-host-process.mjs"),
      spawnProcess: forkPluginProcess,
      getWorkspacePath: () => wsDir,
      audit: () => {},
      fetch: async () => ({
        status: 200,
        headers: {},
        bodyText: JSON.stringify({ status: 200, t: { fullTextHtml: mockHtml }, message: null }),
      }),
    });
    t.after(async () => {
      for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
      if (prevDataDir === undefined) delete process.env.PI_DESKTOP_DATA_DIR;
      else process.env.PI_DESKTOP_DATA_DIR = prevDataDir;
      if (prevTemp === undefined) delete process.env.TEMP;
      else process.env.TEMP = prevTemp;
      if (prevTmp === undefined) delete process.env.TMP;
      else process.env.TMP = prevTmp;
      if (prevTmpDir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmpDir;
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(wsDir, { recursive: true, force: true });
      rmSync(groundingTmp, { recursive: true, force: true });
    });

    await runtime.loadFromPath(workflowExtDir);
    await runtime.loadFromPath(fusionExtDir);

    const tool = (name) => runtime.getTools().find((item) => item.name === name);
    const ftText = await tool("plugin_local_fusion_search_fusion_full_text").execute(
      { pnId: "CN20249999A" },
      { sessionId: "g1", log: () => {} },
    );
    assert.equal(typeof ftText, "string");
    assert.match(ftText, /双层隔热保温杯壳体/);
    assert.equal(existsSync(join(groundingTmp, "pi-patent-fulltext-grounding-v1", "grounding.sqlite")), true);

    const app = await tool("plugin_local_patent_workflow_pw_application").execute(
      {
        action: "save_application",
        title: "保温杯壳体",
        cutoff_date: "2024.06.01",
        claims: [{ claim_no: 1, text: "一种双层隔热保温杯壳体。" }],
        description: { technical_field: "日用品", background: "热量散失", summary: "双层壳体", drawings: "", embodiments: "双层隔热保温杯壳体实施例" },
      },
      { sessionId: "g1", log: () => {} },
    );
    assert.equal(app.ok, true);
    await tool("plugin_local_patent_workflow_pw_charter").execute(
      {
        action: "save_feature_charter",
        case_id: app.case_id,
        claims: [{
          claim_no: 1,
          parent_claim_no: null,
          features: [{ feature_id: "1.0", is_inventive_point: true, verbatim_text: "一种双层隔热保温杯壳体。", gist: "保温杯壳体" }],
        }],
      },
      { sessionId: "g1", log: () => {} },
    );
    await tool("plugin_local_patent_workflow_pw_search_coord").execute(
      {
        action: "record_search_round",
        case_id: app.case_id,
        claim_no: 1,
        database: "CNTXT",
        round: 1,
        query: 'A47J41/02/IC AND PD < "2024.06.01"',
        session_id: "S-GRND-HOST",
        total_hits: 20,
      },
      { sessionId: "g1", log: () => {} },
    );
    const claimed = await tool("plugin_local_patent_workflow_pw_reader_coord").execute(
      {
        action: "claim_documents",
        case_id: app.case_id,
        claim_no: 1,
        database: "CNTXT",
        round: 1,
        shard_index: 1,
        candidates: [{ pn_id: "CN20249999A", title: "双层隔热保温杯壳体" }],
      },
      { sessionId: "g1", log: () => {} },
    );
    const batchId = claimed.reader_batches[0].batch_id;
    const baseEval = {
      action: "record_evaluation",
      case_id: app.case_id,
      claim_no: 1,
      database: "CNTXT",
      batch_id: batchId,
      doc_key: "CN20249999A",
      outcome: "valuable",
      doc_profile: { field_proximity: "same", problem_alignment: "same", d1_fitness: "strong" },
    };

    const badPara = await tool("plugin_local_patent_workflow_pw_reader_coord").execute(
      { ...baseEval, evaluations: [{ feature_id: "1.0", status: "disclosed", paragraphs: ["[0099]"], summary: "壳体" }] },
      { sessionId: "g1", log: () => {} },
    );
    assert.equal(badPara.ok, false);
    assert.ok(badPara.error.violations.some((v) => v.rule === "PARAGRAPH_NOT_FOUND_IN_DOC"));

    const badHeading = await tool("plugin_local_patent_workflow_pw_reader_coord").execute(
      { ...baseEval, evaluations: [{ feature_id: "1.0", status: "disclosed", paragraphs: ["[0001]"], summary: "壳体" }] },
      { sessionId: "g1", log: () => {} },
    );
    assert.equal(badHeading.ok, false);
    assert.ok(badHeading.error.violations.some((v) => v.rule === "CITATION_POINTS_TO_HEADING"));

    const goodEval = await tool("plugin_local_patent_workflow_pw_reader_coord").execute(
      { ...baseEval, evaluations: [{ feature_id: "1.0", status: "disclosed", paragraphs: ["[0002]"], quote: "双层隔热保温杯壳体", summary: "减少热量散失的双层壳体" }] },
      { sessionId: "g1", log: () => {} },
    );
    assert.equal(goodEval.ok, true);
  },
);
