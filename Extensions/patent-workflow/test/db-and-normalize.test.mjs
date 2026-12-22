import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import test from "node:test";

import { createDatabasePool, openDatabase, plainRow, plainRows, resolveDbPath, SCHEMA_VERSION } from "../src/db.mjs";
import {
  extractCandidateAliases,
  extractPublicationStem,
  generateCaseId,
  normalizeApplicationMembers,
  normalizeApplicationNumber,
  normalizeClassificationCode,
  normalizeCutoffDate,
  normalizeDatabase,
  normalizePublicationMembers,
} from "../src/normalize.mjs";

test("openDatabase configures WAL mode, foreign keys, busy timeout, workspace metadata, and returns plain objects", () => {
  const dir = mkdtempSync(join(tmpdir(), "pw-db-"));
  try {
    const wsPath = join(dir, "case-ws");
    const dbPath = join(dir, "nested", "workflow.sqlite");
    const db = openDatabase(dbPath, { workspacePath: wsPath });
    try {
      const journalMode = plainRow(db.prepare("PRAGMA journal_mode").get());
      assert.equal(journalMode.journal_mode.toLowerCase(), "wal");
      const fk = plainRow(db.prepare("PRAGMA foreign_keys").get());
      assert.equal(fk.foreign_keys, 1);
      const timeout = plainRow(db.prepare("PRAGMA busy_timeout").get());
      assert.equal(timeout.timeout, 10000);
      const version = plainRow(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get());
      assert.equal(version.value, String(SCHEMA_VERSION));
      assert.equal(Object.getPrototypeOf(version), Object.prototype);
      const storedWs = plainRow(db.prepare("SELECT value FROM meta WHERE key = 'workspace_path'").get());
      assert.equal(storedWs.value, resolve(wsPath));
      const rows = plainRows(db.prepare("SELECT key, value FROM meta").all());
      assert.equal(Object.getPrototypeOf(rows[0]), Object.prototype);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveDbPath prefers env override, then plugin dataPath per workspace, then standalone fallback", () => {
  const prev = process.env.PATENT_WORKFLOW_DB_PATH;
  try {
    delete process.env.PATENT_WORKFLOW_DB_PATH;
    const dataPath = join(tmpdir(), "pw-data-root");
    const wsA = join(tmpdir(), "pw-ws-alpha");
    const wsATrailing = `${wsA}${sep}`;
    const wsARelative = join(wsA, "sub", "..").replaceAll(sep, "/");
    const wsB = join(tmpdir(), "pw-ws-beta");

    const resolvedA = resolveDbPath({ workspacePath: wsA, dataPath });
    const relA = relative(join(dataPath, "workspaces"), resolvedA).split(/[\\/]/);
    assert.equal(relA.length, 2);
    assert.match(relA[0], /^[a-f0-9]{16}$/);
    assert.equal(relA[1], "workflow.sqlite");
    assert.equal(resolveDbPath({ workspacePath: wsATrailing, dataPath }), resolvedA);
    assert.equal(resolveDbPath({ workspacePath: wsARelative, dataPath }), resolvedA);
    if (process.platform === "win32") {
      assert.equal(resolveDbPath({ workspacePath: wsA.toUpperCase(), dataPath }), resolvedA);
    }
    assert.notEqual(resolveDbPath({ workspacePath: wsB, dataPath }), resolvedA);

    assert.equal(
      resolveDbPath({ workspacePath: null, dataPath }),
      join(dataPath, "workflow.sqlite"),
    );
    assert.equal(
      resolveDbPath({ workspacePath: wsA, dataPath: null }),
      join(wsA, ".patent-workflow", "workflow.sqlite"),
    );
    assert.throws(() => resolveDbPath({ workspacePath: null, dataPath: null }), /Unable to resolve SQLite path/);

    process.env.PATENT_WORKFLOW_DB_PATH = "D:\\custom\\override.sqlite";
    assert.equal(resolveDbPath({ workspacePath: wsA, dataPath }), "D:\\custom\\override.sqlite");
  } finally {
    if (prev === undefined) delete process.env.PATENT_WORKFLOW_DB_PATH;
    else process.env.PATENT_WORKFLOW_DB_PATH = prev;
  }
});

test("database pool caches handles and closes cleanly", () => {
  const dir = mkdtempSync(join(tmpdir(), "pw-pool-"));
  try {
    const p = join(dir, "w.sqlite");
    const pool = createDatabasePool();
    const db1 = pool.get(p);
    const db2 = pool.get(p);
    assert.equal(db1, db2);
    pool.closeAll();
    const db3 = pool.get(p);
    assert.notEqual(db3, db1);
    pool.closeAll();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("normalizeDatabase maps CTTXT alias to CNTXT and rejects unknown DBs", () => {
  assert.equal(normalizeDatabase("cttxt"), "CNTXT");
  assert.equal(normalizeDatabase("DWPI"), "DWPI");
  assert.throws(() => normalizeDatabase("DB201"), (e) => e.code === "INVALID_INPUT");
});

test("normalizeCutoffDate handles common formats and rejects impossible dates", () => {
  assert.equal(normalizeCutoffDate("2023.5.1"), "2023.05.01");
  assert.equal(normalizeCutoffDate("2023-05-01"), "2023.05.01");
  assert.equal(normalizeCutoffDate("2023/05/01"), "2023.05.01");
  assert.equal(normalizeCutoffDate("2023年5月1日"), "2023.05.01");
  assert.equal(normalizeCutoffDate("20240229"), "2024.02.29");
  assert.equal(normalizeCutoffDate(""), "");
  assert.throws(() => normalizeCutoffDate("2023.02.30"), (e) => e.code === "INVALID_DATE");
  assert.equal(normalizeCutoffDate("unknown date", { allowRaw: true }), "");
});

test("CN application numbers and publication stems collide identically across databases", () => {
  assert.equal(normalizeApplicationNumber("CN202210001234.5"), "CN202210001234");
  assert.equal(normalizeApplicationNumber("202210001234.5"), "CN202210001234");
  assert.equal(normalizeApplicationNumber("CN202210001234"), "CN202210001234");
  assert.equal(normalizeApplicationNumber("202210001234"), "CN202210001234");
  assert.equal(normalizeApplicationNumber("02123456.X"), "CN02123456");
  assert.equal(normalizeApplicationNumber("US 17/123,456"), "US17123456");

  assert.equal(extractPublicationStem("CN115123456A"), "CN115123456");
  assert.equal(extractPublicationStem("CN115123456B"), "CN115123456");
  assert.equal(extractPublicationStem("US20230123456A1"), "US20230123456");
  assert.equal(extractPublicationStem("CN115123456"), "CN115123456");
  assert.equal(extractPublicationStem("12345"), "");

  assert.deepEqual(normalizePublicationMembers("CN1A; cn1b ; CN1A"), ["CN1A", "CN1B"]);
  assert.deepEqual(normalizeApplicationMembers("CN202210001234.5; 202210001234"), ["CN202210001234"]);

  const aliases = extractCandidateAliases({ pnId: "CN115123456A;CN115123456B", anId: "CN202210001234.5" });
  assert.equal(aliases.primaryPn, "CN115123456A");
  assert.deepEqual(aliases.aliases, [
    { alias_type: "pn", alias_value: "CN115123456A" },
    { alias_type: "pn_stem", alias_value: "CN115123456" },
    { alias_type: "pn", alias_value: "CN115123456B" },
    { alias_type: "an", alias_value: "CN202210001234" },
  ]);
});

test("classification code and case_id normalization enforce rules", () => {
  assert.equal(normalizeClassificationCode(" g06t2207/10028 "), "G06T2207/10028");
  assert.throws(() => normalizeClassificationCode("IPC:F16J15/447"), (e) => e.code === "INVALID_CLASSIFICATION");
  assert.throws(() => normalizeClassificationCode("F16J 15/447"), (e) => e.code === "INVALID_CLASSIFICATION");
  assert.equal(generateCaseId({ applicationNumber: "202210001234.5", title: "测试" }), "CN202210001234");
  assert.match(generateCaseId({ title: "一种无申请号专利" }), /^case_[a-f0-9]{10}$/);
  assert.equal(generateCaseId({ caseId: "my-case_1", title: "T" }), "my-case_1");
});
