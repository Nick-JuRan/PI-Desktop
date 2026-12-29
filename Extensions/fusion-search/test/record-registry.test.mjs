import assert from "node:assert/strict";
import test from "node:test";

import {
  canonicalizeDatabase,
  createRecordRegistry,
  isAbstractOnlyDatabase,
  isFullTextDatabase,
  publicationMembers,
} from "../src/record-registry.mjs";

test("publication members split the provider value and normalize spelling", () => {
  assert.deepEqual(publicationMembers("CN115123456A;cn 115123456 B"), ["CN115123456A", "CN115123456B"]);
  assert.deepEqual(
    publicationMembers("WO-2023/123456-A1; EP 1,234,567-A1; wo2023123456a1"),
    ["WO2023123456A1", "EP1234567A1"],
  );
  assert.deepEqual(publicationMembers("  "), []);
  assert.deepEqual(publicationMembers(" - / , "), []);
  assert.deepEqual(publicationMembers(undefined), []);
});

test("database tier helpers classify linter-policy databases and aliases", () => {
  assert.equal(canonicalizeDatabase("cttxt"), "CNTXT");
  assert.equal(canonicalizeDatabase(" entxt "), "ENTXT");
  assert.equal(isFullTextDatabase("CNTXT"), true);
  assert.equal(isFullTextDatabase("CTTXT"), true);
  assert.equal(isFullTextDatabase("ENTXT"), true);
  assert.equal(isFullTextDatabase("ENTXTC"), true);
  assert.equal(isFullTextDatabase("DWPI"), false);
  assert.equal(isFullTextDatabase("VEN"), false);
  assert.equal(isAbstractOnlyDatabase("DWPI"), true);
  assert.equal(isAbstractOnlyDatabase("VEN"), true);
  assert.equal(isAbstractOnlyDatabase("ENTXT"), false);
});

test("a result-page row is resolvable by the whole pnId or by any member", () => {
  const registry = createRecordRegistry();
  registry.rememberSession("SESSION-1", "cntxt");
  registry.rememberRecords("SESSION-1", [
    { ssId: "SESSION-1", pnId: "CN1A;CN1B", anId: "CN2022001.1", dbName: "CNTXT", ti: "Title one" },
  ]);
  const expected = { pnId: "CN1A;CN1B", anId: "CN2022001.1", database: "CNTXT", sessionId: "SESSION-1", title: "Title one" };
  assert.deepEqual(registry.resolve("CN1A;CN1B"), expected);
  assert.deepEqual(registry.resolve("cn1b"), expected);
  assert.deepEqual(registry.resolve("CN1A"), expected);
  assert.equal(registry.resolve("CN9Z"), null);
});

test("a row without dbName falls back to the database its session was searched in", () => {
  const registry = createRecordRegistry();
  registry.rememberSession("SESSION-2", "ENTXT");
  registry.rememberRecords("SESSION-2", [{ pnId: "US1A", ti: "Title" }]);
  assert.deepEqual(registry.resolve("US1A"), {
    pnId: "US1A",
    anId: "",
    database: "ENTXT",
    sessionId: "SESSION-2",
    title: "Title",
  });
  assert.equal(registry.databaseForSession("SESSION-2"), "ENTXT");
  assert.equal(registry.databaseForSession("unknown"), "");
});

test("malformed rows and blank identifiers are ignored", () => {
  const registry = createRecordRegistry();
  registry.rememberSession("", "CNTXT");
  registry.rememberSession("SESSION-3", "");
  registry.rememberRecords("SESSION-3", [null, "row", { ti: "no pnId" }, { pnId: " ; " }]);
  registry.rememberRecords("SESSION-3", "not-an-array");
  assert.equal(registry.resolve("anything"), null);
  assert.equal(registry.databaseForSession("SESSION-3"), "");
});

test("the registry is bounded and evicts the oldest records first", () => {
  const registry = createRecordRegistry({ maxRecords: 2, maxSessions: 1 });
  registry.rememberSession("S1", "CNTXT");
  registry.rememberSession("S2", "ENTXT");
  assert.equal(registry.databaseForSession("S1"), "");
  assert.equal(registry.databaseForSession("S2"), "ENTXT");
  registry.rememberRecords("S2", [{ pnId: "A1" }, { pnId: "A2" }, { pnId: "A3" }]);
  assert.equal(registry.resolve("A1"), null);
  assert.ok(registry.resolve("A2"));
  assert.ok(registry.resolve("A3"));
});

test("re-listing a record refreshes it instead of duplicating it", () => {
  const registry = createRecordRegistry();
  registry.rememberRecords("S1", [{ pnId: "A1", ti: "old", anId: "" }]);
  registry.rememberRecords("S2", [{ pnId: "A1", ti: "new", anId: "AN1" }]);
  assert.deepEqual(registry.resolve("A1"), { pnId: "A1", anId: "AN1", database: "", sessionId: "S2", title: "new" });
  registry.clear();
  assert.equal(registry.resolve("A1"), null);
});

test("CTTXT normalizes to CNTXT and CNTXT entries survive secondary or unknown-database re-listings", () => {
  const registry = createRecordRegistry();
  registry.rememberSession("S-CN", "CNTXT");
  registry.rememberRecords("S-CN", [{ pnId: "CN123A", dbName: "CTTXT", ti: "CN title" }]);
  assert.equal(registry.resolve("CN123A").database, "CNTXT");

  registry.rememberRecords("S-UNKNOWN", [{ pnId: "CN123A", ti: "No db" }]);
  assert.equal(registry.resolve("CN123A").database, "CNTXT");
  assert.equal(registry.resolve("CN123A").sessionId, "S-CN");

  registry.rememberSession("S-DWPI", "DWPI");
  registry.rememberRecords("S-DWPI", [{ pnId: "CN123A", dbName: "DWPI", ti: "DWPI title" }]);
  assert.equal(registry.resolve("CN123A").database, "CNTXT");
  assert.equal(registry.resolve("CN123A").sessionId, "S-CN");
});

test("cleans wrapped/HTML titles, backfills missing anId/title across DBs, and canonicalizes CTTXT in rememberSession", () => {
  const registry = createRecordRegistry();
  registry.rememberSession("S-CT", "CTTXT");
  assert.equal(registry.databaseForSession("S-CT"), "CNTXT");

  registry.rememberRecords("S-CT", [{ pnId: "CN456A", ti: "(untitled)" }]);
  assert.equal(registry.resolve("CN456A").title, "");
  assert.equal(registry.resolve("CN456A").anId, "");

  registry.rememberSession("S-DWPI", "DWPI");
  registry.rememberRecords("S-DWPI", [{ pnId: "CN456A", anId: "CN202210000456.7", dbName: "DWPI", ti: [{ value: "<p>电机控制</p>" }] }]);
  const resolved = registry.resolve("CN456A");
  assert.equal(resolved.database, "CNTXT");
  assert.equal(resolved.sessionId, "S-CT");
  assert.equal(resolved.anId, "CN202210000456.7");
  assert.equal(resolved.title, "电机控制");
});

test("dashed and slashed publication numbers resolve reliably against registered rows", () => {
  const registry = createRecordRegistry();
  registry.rememberSession("S-EN", "ENTXT");
  registry.rememberRecords("S-EN", [
    { ssId: "S-EN", pnId: "WO-2023/123456-A1;EP-4123456-A1", anId: "PCT/CN2022/000001", dbName: "ENTXT", ti: "Battery pack" },
  ]);
  const expected = {
    pnId: "WO-2023/123456-A1;EP-4123456-A1",
    anId: "PCT/CN2022/000001",
    database: "ENTXT",
    sessionId: "S-EN",
    title: "Battery pack",
  };
  assert.deepEqual(registry.resolve("WO2023123456A1"), expected);
  assert.deepEqual(registry.resolve("wo 2023/123456 a1"), expected);
  assert.deepEqual(registry.resolve("EP4123456A1"), expected);
});

test("DWPI, VEN, and empty database entries never overwrite ENTXT, ENTXTC, or CNTXT while backfilling metadata", () => {
  for (const fullTextDb of ["CNTXT", "ENTXT", "ENTXTC"]) {
    for (const weakerDb of ["DWPI", "VEN", ""]) {
      const registry = createRecordRegistry();
      registry.rememberSession("S-FULL", fullTextDb);
      registry.rememberRecords("S-FULL", [
        { ssId: "S-FULL", pnId: "US100A", anId: "", dbName: fullTextDb, ti: "(untitled)" },
      ]);
      if (weakerDb) registry.rememberSession("S-WEAK", weakerDb);
      registry.rememberRecords("S-WEAK", [
        { ssId: "S-WEAK", pnId: "US100A;US100B", anId: "US17000100", dbName: weakerDb, ti: "Backfilled title" },
      ]);

      const resolved = registry.resolve("US100A");
      assert.equal(resolved.database, fullTextDb, `${weakerDb || "empty"} must not overwrite ${fullTextDb}`);
      assert.equal(resolved.sessionId, "S-FULL");
      assert.equal(resolved.pnId, "US100A");
      assert.equal(resolved.anId, "US17000100");
      assert.equal(resolved.title, "Backfilled title");
    }
  }
});

test("full-text databases always upgrade abstract-only entries and enforce CNTXT > ENTXT > ENTXTC for non-CN", () => {
  const registry = createRecordRegistry();
  registry.rememberSession("S-DWPI", "DWPI");
  registry.rememberRecords("S-DWPI", [
    { ssId: "S-DWPI", pnId: "US200A", anId: "US17000200", dbName: "DWPI", ti: "DWPI title" },
  ]);
  assert.equal(registry.resolve("US200A").database, "DWPI");

  // Abstract-only -> ENTXTC upgrades
  registry.rememberSession("S-ENTXTC", "ENTXTC");
  registry.rememberRecords("S-ENTXTC", [
    { ssId: "S-ENTXTC", pnId: "US200A", dbName: "ENTXTC", ti: "" },
  ]);
  assert.equal(registry.resolve("US200A").database, "ENTXTC");
  assert.equal(registry.resolve("US200A").sessionId, "S-ENTXTC");
  assert.equal(registry.resolve("US200A").anId, "US17000200");
  assert.equal(registry.resolve("US200A").title, "DWPI title");

  // Non-CN ENTXTC -> ENTXT upgrades
  registry.rememberSession("S-ENTXT", "ENTXT");
  registry.rememberRecords("S-ENTXT", [
    { ssId: "S-ENTXT", pnId: "US200A", dbName: "ENTXT", ti: "Original EN title" },
  ]);
  assert.equal(registry.resolve("US200A").database, "ENTXT");
  assert.equal(registry.resolve("US200A").sessionId, "S-ENTXT");

  // Non-CN ENTXT is preserved over subsequent ENTXTC
  registry.rememberRecords("S-ENTXTC", [
    { ssId: "S-ENTXTC", pnId: "US200A", dbName: "ENTXTC", ti: "Translated title" },
  ]);
  assert.equal(registry.resolve("US200A").database, "ENTXT");
  assert.equal(registry.resolve("US200A").sessionId, "S-ENTXT");

  // CNTXT upgrades any non-CNTXT entry
  registry.rememberSession("S-CNTXT", "CNTXT");
  registry.rememberRecords("S-CNTXT", [
    { ssId: "S-CNTXT", pnId: "US200A", dbName: "CNTXT", ti: "CNTXT title" },
  ]);
  assert.equal(registry.resolve("US200A").database, "CNTXT");
  assert.equal(registry.resolve("US200A").sessionId, "S-CNTXT");
});
