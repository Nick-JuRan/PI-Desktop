const manifest = require("./manifest.json");

let registered = false;
let registeredToolNames = [];
let modules = null;
let pool = null;
const inFlight = new Set();
let toErrorResult = (error) => ({
  ok: false,
  error: { code: "UNEXPECTED_ERROR", message: error instanceof Error ? error.message : String(error) },
});

function getContribution(name) {
  const contribution = manifest.contributes?.agentTools?.find((tool) => tool.name === name);
  if (!contribution) throw new Error(`${name} contribution is missing`);
  return contribution;
}

async function loadModules() {
  if (!modules) {
    const [dbMod, errorsMod, caseMod, searchMod, readerMod, summaryMod, arbiterMod] = await Promise.all([
      import("./src/db.mjs"),
      import("./src/errors.mjs"),
      import("./src/case-handlers.mjs"),
      import("./src/search-handlers.mjs"),
      import("./src/reader-handlers.mjs"),
      import("./src/summary-handlers.mjs"),
      import("./src/arbiter-handlers.mjs"),
    ]);
    modules = { dbMod, errorsMod, caseMod, searchMod, readerMod, summaryMod, arbiterMod };
    toErrorResult = errorsMod.toErrorResult;
    pool = dbMod.createDatabasePool();
  }
  return modules;
}

async function resolveCurrentDb(activeModules, activePool) {
  let workspacePath = null;
  if (typeof pi?.workspace?.get === "function") {
    const ws = await pi.workspace.get();
    workspacePath = ws && typeof ws.path === "string" ? ws.path : null;
  }
  let dataPath = null;
  if (typeof pi?.plugin?.getDataPath === "function") {
    const dp = await pi.plugin.getDataPath();
    dataPath = typeof dp === "string" ? dp : null;
  }
  const dbPath = activeModules.dbMod.resolveDbPath({ workspacePath, dataPath });
  return { db: activePool.get(dbPath, { workspacePath }), workspacePath };
}

async function onToolExecute(name, args) {
  const activeModules = modules;
  const activePool = pool;
  if (!activeModules || !activePool) {
    throw new Error("patent-workflow plugin is not loaded");
  }
  const { db, workspacePath } = await resolveCurrentDb(activeModules, activePool);
  switch (name) {
    case "pw_application":
      return activeModules.caseMod.handleApplication(db, args, { workspacePath });
    case "pw_analysis":
      return activeModules.caseMod.handleAnalysis(db, args);
    case "pw_charter":
      return activeModules.caseMod.handleCharter(db, args);
    case "pw_search_coord":
      return activeModules.searchMod.handleSearchCoord(db, args);
    case "pw_reader_coord":
      return activeModules.readerMod.handleReaderCoord(db, args);
    case "pw_summary":
      return activeModules.summaryMod.handleSummary(db, args);
    case "pw_arbiter":
      return activeModules.arbiterMod.handleArbiter(db, args);
    case "pw_arbiter_coord":
      return activeModules.arbiterMod.handleArbiterCoord(db, args);
    default:
      throw new Error(`unknown tool ${name}`);
  }
}

async function onLoad() {
  if (registered) return;
  await loadModules();
  const names = (manifest.contributes?.agentTools ?? []).map((tool) => tool.name);
  const installed = [];
  try {
    for (const name of names) {
      const contribution = getContribution(name);
      await pi.agent.registerTool({
        ...contribution,
        execute: async (args) => {
          const task = (async () => {
            try {
              return await onToolExecute(name, args);
            } catch (error) {
              return toErrorResult(error);
            }
          })();
          inFlight.add(task);
          try {
            return await task;
          } finally {
            inFlight.delete(task);
          }
        },
      });
      installed.push(name);
    }
    registeredToolNames = installed;
    registered = true;
  } catch (error) {
    await Promise.allSettled(installed.map((name) => pi.agent.unregisterTool(name)));
    pool?.closeAll();
    pool = null;
    modules = null;
    throw error;
  }
}

async function onUnload() {
  const prevPool = pool;
  try {
    if (registered) {
      await Promise.allSettled(registeredToolNames.map((name) => pi.agent.unregisterTool(name)));
    }
  } finally {
    if (inFlight.size > 0) {
      await Promise.allSettled([...inFlight]);
    }
    prevPool?.closeAll();
    pool = null;
    registered = false;
    registeredToolNames = [];
    modules = null;
  }
}

module.exports = { onLoad, onUnload };
