import { createHash } from "node:crypto";
import { fail, toErrorResult } from "./errors.mjs";
import { buildResultSnapshot } from "./result-snapshot.mjs";
import { isValidDotDate, lintBooleanQuery } from "./query-linter.mjs";

export const FUSION_BOOLEAN_SEARCH_BASE_URL = "http://10.160.28.16/api";
export const FUSION_BOOLEAN_SEARCH_TIMEOUT_MS = 50_000;
export const FUSION_PREFLIGHT_TIMEOUT_MS = 20_000;
export const FUSION_TOOL_DEADLINE_MS = 100_000;
export const FUSION_BOOLEAN_SEARCH_MAX_QUERY_LENGTH = 25_000;
export const FUSION_BOOLEAN_SEARCH_RESULT_LIMIT = 400;
export const FUSION_CATALOG_CACHE_TTL_MS = 10 * 60 * 1000;

const TIMEOUT_ERROR_CODES = new Set([
  "TIMEOUT",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

/** Return true when a transport failure looks like a request timeout. */
export function isTimeoutError(error) {
  if (!error) return false;
  if (TIMEOUT_ERROR_CODES.has(String(error.code ?? "")) || error.name === "TimeoutError") return true;
  return /\btimed?\s*out\b/i.test(String(error.message ?? error));
}

/** Bounded in-memory cache for `/dbAll` catalog responses keyed by hashed auth token. */
export function createCatalogCache({ ttlMs = FUSION_CATALOG_CACHE_TTL_MS, maxEntries = 16, nowMs = () => Date.now() } = {}) {
  const entries = new Map();
  const keyOf = (auth) => createHash("sha256").update(String(auth ?? ""), "utf8").digest("hex");
  const sweepExpired = (now) => {
    for (const [k, v] of entries) {
      if (now - v.storedAt >= ttlMs) entries.delete(k);
    }
  };
  return {
    get(authorization) {
      if (!String(authorization ?? "").trim()) return null;
      const key = keyOf(authorization);
      const hit = entries.get(key);
      if (!hit) return null;
      if (nowMs() - hit.storedAt >= ttlMs) {
        entries.delete(key);
        return null;
      }
      return hit.catalog;
    },
    set(authorization, catalog) {
      if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) return;
      if (!String(authorization ?? "").trim()) return;
      if (catalog === undefined || catalog === null || catalogRows(catalog).length === 0) return;
      const now = nowMs();
      sweepExpired(now);
      const key = keyOf(authorization);
      if (entries.has(key)) entries.delete(key);
      while (entries.size >= maxEntries) {
        const oldestKey = entries.keys().next().value;
        entries.delete(oldestKey);
      }
      entries.set(key, { catalog, storedAt: now });
    },
    clear() {
      entries.clear();
    },
  };
}

const ENDPOINTS = Object.freeze({
  databases: "/neusipo-app-search/dbAll",
  validate: "/neusipo-app-search/fusionSearch/new/valid/boolterm",
  selectSemanticElement: "/neusipo-app-search/element/selectElement",
  execute: "/neusipo-app-search/fusionSearch/new/action/executeSearch",
  overview: "/neusipo-app-search/fusionSearch/new/forOverview",
});

const SUPPORTED_DATABASES = new Set(["CNTXT", "ENTXT", "ENTXTC", "VEN", "DWPI"]);
const ZERO_HIT_MESSAGE_RE = /结果为空|结果集为空|没有检索到|未检索到|无检索结果|无相关(?:专利|文献|结果|数据)|无结果|检索结果为\s*0|暂无数据|没有符合|no\s+(?:matching\s+)?results?|empty\s+result|0\s+hits?/iu;

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeInput(args) {
  if (!isObject(args)) fail("INVALID_INPUT", "tool arguments must be an object");
  if (Object.keys(args).some((key) => !["database", "query", "element_id", "cutoff_date"].includes(key))) {
    fail("INVALID_INPUT", "only database, query, element_id, and cutoff_date are accepted");
  }

  if (typeof args.database !== "string") {
    fail("INVALID_INPUT", "database must be one of CNTXT, ENTXT, ENTXTC, VEN, or DWPI");
  }
  const requestedDatabase = args.database.trim().toUpperCase();
  // The remote catalog and the existing SDK use CNTXT; accept the common
  // CTTXT spelling as an alias without sending it to the provider.
  const database = requestedDatabase === "CTTXT" ? "CNTXT" : requestedDatabase;
  if (!SUPPORTED_DATABASES.has(database)) {
    fail("INVALID_INPUT", "database must be one of CNTXT, ENTXT, ENTXTC, VEN, or DWPI");
  }

  if (typeof args.query !== "string") fail("INVALID_INPUT", "query must be a string");
  const query = args.query.trim();
  if (!query) fail("INVALID_INPUT", "query must not be empty");
  if (query.length > FUSION_BOOLEAN_SEARCH_MAX_QUERY_LENGTH) {
    fail("INVALID_INPUT", `query must not exceed ${FUSION_BOOLEAN_SEARCH_MAX_QUERY_LENGTH} characters`);
  }

  let elementId = "";
  if (args.element_id !== undefined && args.element_id !== null) {
    if (typeof args.element_id === "boolean" || (typeof args.element_id !== "string" && typeof args.element_id !== "number")) {
      fail("INVALID_INPUT", "element_id must be a string or integer");
    }
    if (typeof args.element_id === "number" && !Number.isSafeInteger(args.element_id)) {
      fail("INVALID_INPUT", "element_id must be a string or safe integer");
    }
    elementId = String(args.element_id).trim();
    if (!elementId || elementId.length > 128) {
      fail("INVALID_INPUT", "element_id must contain 1 to 128 characters");
    }
  }

  let cutoffDate = "";
  if (args.cutoff_date !== undefined && args.cutoff_date !== null) {
    if (typeof args.cutoff_date !== "string") {
      fail("INVALID_INPUT", "cutoff_date must be a YYYY.MM.DD string");
    }
    cutoffDate = args.cutoff_date.trim();
    if (!isValidDotDate(cutoffDate)) {
      fail("INVALID_INPUT", `cutoff_date must be a valid YYYY.MM.DD calendar date, got '${cutoffDate}'`);
    }
  }

  const lint = lintBooleanQuery({ database, query, cutoffDate });
  if (!lint.ok) {
    fail(
      "QUERY_LINT_FAILED",
      `Boolean query failed ${lint.violations.length} local syntax rule(s). Fix all violations and retry; nothing was sent to the server.`,
      { violations: lint.violations },
    );
  }

  return { database, query, elementId, cutoffDate };
}

export function validateBooleanSearchInput(args) {
  try {
    normalizeInput(args);
    return null;
  } catch (error) {
    return toErrorResult(error);
  }
}

function throwCancelled(path, submitted) {
  if (submitted) {
    fail(
      "REMOTE_OUTCOME_UNKNOWN",
      "The Boolean search may have been recorded remotely. Check search history before submitting it again.",
      { endpoint: path },
    );
  }
  fail("CANCELLED", "The Fusion Search request was cancelled before search execution.", { endpoint: path });
}

function statusError(path, responseStatus, envelope, { submitted = false } = {}) {
  if (responseStatus === 401 || responseStatus === 403) {
    fail("REMOTE_AUTH_REJECTED", `Fusion Search rejected the current token (HTTP ${responseStatus})`, {
      endpoint: path,
      status: responseStatus,
    });
  }
  if (responseStatus >= 400) {
    fail("REMOTE_HTTP_ERROR", `${path} returned HTTP ${responseStatus}`, { endpoint: path, status: responseStatus });
  }
  if (Number(envelope.status) !== 200) {
    const businessStatus = envelope.status;
    const remoteMessage = typeof envelope.message === "string" ? envelope.message.trim() : "";
    if (submitted && businessStatus !== undefined && Number(businessStatus) >= 500) {
      fail(
        "REMOTE_OUTCOME_UNKNOWN",
        "The Boolean search may have been recorded remotely. Check search history before submitting it again.",
        { endpoint: path, status: businessStatus, ...(remoteMessage ? { remote_message: remoteMessage } : {}) },
      );
    }
    fail("REMOTE_API_ERROR", remoteMessage || `${path} failed (status ${businessStatus})`, {
      endpoint: path,
      status: businessStatus,
      ...(remoteMessage ? { remote_message: remoteMessage } : {}),
    });
  }
}

function parseEnvelope(path, response, { submitted = false } = {}) {
  if (!isObject(response) || typeof response.status !== "number") {
    if (submitted) {
      fail(
        "REMOTE_OUTCOME_UNKNOWN",
        "The Boolean search may have been recorded remotely. Check search history before submitting it again.",
        { endpoint: path },
      );
    }
    fail("REMOTE_RESPONSE_INVALID", `${path} returned an invalid transport response`, { endpoint: path });
  }

  if (response.status === 401 || response.status === 403) {
    fail("REMOTE_AUTH_REJECTED", `Fusion Search rejected the current token (HTTP ${response.status})`, {
      endpoint: path,
      status: response.status,
    });
  }
  if (response.status >= 400) {
    fail("REMOTE_HTTP_ERROR", `${path} returned HTTP ${response.status}`, { endpoint: path, status: response.status });
  }
  let envelope;
  try {
    envelope = JSON.parse(String(response.bodyText ?? ""));
  } catch {
    if (submitted) {
      fail(
        "REMOTE_OUTCOME_UNKNOWN",
        "The Boolean search may have been recorded remotely. Check search history before submitting it again.",
        { endpoint: path, status: response.status },
      );
    }
    fail("REMOTE_RESPONSE_INVALID", `${path} returned non-JSON content`, {
      endpoint: path,
      status: response.status,
    });
  }
  if (!isObject(envelope)) {
    if (submitted) {
      fail(
        "REMOTE_OUTCOME_UNKNOWN",
        "The Boolean search may have been recorded remotely. Check search history before submitting it again.",
        { endpoint: path, status: response.status },
      );
    }
    fail("REMOTE_RESPONSE_INVALID", `${path} returned an invalid JSON envelope`, {
      endpoint: path,
      status: response.status,
    });
  }
  statusError(path, response.status, envelope, { submitted });
  return envelope.t;
}

function catalogRows(value) {
  if (Array.isArray(value)) return value.filter(isObject);
  if (!isObject(value)) return [];
  for (const key of ["allList", "list", "rows", "databases"]) {
    if (Array.isArray(value[key])) return value[key].filter(isObject);
  }
  for (const key of ["oneDatabaseBiz", "manyDatabaseBiz"]) {
    if (Array.isArray(value[key])) return value[key].filter(isObject);
  }
  if (isObject(value.data)) return catalogRows(value.data);
  return [];
}

function resolveDatabaseId(catalog, database) {
  const matches = catalogRows(catalog).filter((row) =>
    String(row.dbCode ?? row.code ?? "").trim().toUpperCase() === database
      && String(row.dbId ?? row.id ?? "").trim(),
  );
  const uniqueIds = [...new Set(matches.map((row) => String(row.dbId ?? row.id).trim()))];
  if (uniqueIds.length !== 1) {
    fail(
      uniqueIds.length === 0 ? "DATABASE_NOT_FOUND" : "DATABASE_CATALOG_AMBIGUOUS",
      uniqueIds.length === 0
        ? `The current Fusion Search catalog does not contain ${database}`
        : `The current Fusion Search catalog contains multiple IDs for ${database}`,
    );
  }
  return uniqueIds[0];
}

function readSessionId(value) {
  if (typeof value === "string" || typeof value === "number") return String(value).trim();
  if (!isObject(value)) return "";
  for (const key of ["ssId", "session_id", "sessionId"]) {
    const candidate = value[key];
    if (candidate !== null && candidate !== undefined && String(candidate).trim()) {
      return String(candidate).trim();
    }
  }
  if (isObject(value.data)) return readSessionId(value.data);
  return "";
}

function readInteger(value) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === "string" && /^\d+$/u.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  return null;
}

function requestPayload({ databaseId, query, sessionId = "", semanticElementId, size = 1, showAbstracts = false, searchType }) {
  const shared = {
    dbs: [databaseId],
    start: 0,
    size,
    viewMode: "1",
    hitCounts: 0,
    ssId: sessionId,
    showAbsFlag: showAbstracts ? "1" : "0",
    showDescImageFlag: "0",
    rdiDate: "",
    complexChinese: true,
    rootSearch: "ENGLISH",
    twSearch: "ON",
    crossSearch: "OFF",
    searchModel: "TABLE_SEARCH",
    semanticParam: {
      top: String(FUSION_BOOLEAN_SEARCH_RESULT_LIMIT),
      boolterm: query,
      rdiflag: false,
      eid: semanticElementId,
    },
  };
  const resolvedType = searchType ?? (sessionId ? "boolean-semantic" : "boolean");
  return resolvedType === "boolean-semantic"
    ? { ...shared, searchType: resolvedType, semanticParam: { ...shared.semanticParam, stxt: "" } }
    : { ...shared, searchType: resolvedType, fromSource: "boolean" };
}

function normalizeSemanticElementId(value) {
  if (typeof value === "boolean" || value === null || value === undefined) return "";
  return String(value).trim();
}

function readSemanticElementId(value) {
  if (!isObject(value)) return "";
  return normalizeSemanticElementId(value.id ?? value.element_id ?? value.elementId ?? value.eid ?? value.eId);
}

export function createFusionBooleanSearchApi({
  fetchImpl,
  authorization,
  baseUrl = FUSION_BOOLEAN_SEARCH_BASE_URL,
  timeoutMs = FUSION_BOOLEAN_SEARCH_TIMEOUT_MS,
  signal,
} = {}) {
  if (typeof fetchImpl !== "function") throw new TypeError("fetchImpl is required");
  if (!String(authorization ?? "").trim()) {
    fail("AUTH_MISSING", "an authorization header is required before calling the Fusion Search API");
  }
  const normalizedBase = String(baseUrl).replace(/\/+$/u, "");
  let executionSubmitted = false;

  return {
    async post(path, payload, { createsSearch = false, retryOnTimeout = false, timeoutMs: reqTimeoutMs } = {}) {
      if (signal?.aborted) throwCancelled(path, executionSubmitted);
      if (createsSearch) executionSubmitted = true;
      const maxAttempts = retryOnTimeout && !createsSearch ? 2 : 1;
      const effectiveTimeoutMs = reqTimeoutMs ?? timeoutMs;
      let response;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          response = await fetchImpl({
            url: `${normalizedBase}${path}`,
            method: "POST",
            headers: {
              Accept: "application/json",
              "Content-Type": "application/json",
              Authorization: authorization,
              "User-Agent": "fusion-search-plugin/0.4",
            },
            body: JSON.stringify(payload),
            timeoutMs: effectiveTimeoutMs,
          });
          break;
        } catch (error) {
          if (signal?.aborted) throwCancelled(path, executionSubmitted);
          if (createsSearch) {
            fail(
              "REMOTE_OUTCOME_UNKNOWN",
              "The Boolean search may have been recorded remotely. Check search history before submitting it again.",
              { endpoint: path },
            );
          }
          if (attempt < maxAttempts && isTimeoutError(error)) continue;
          throw error;
        }
      }
      if (signal?.aborted) throwCancelled(path, executionSubmitted);
      if (!isObject(response) || typeof response.status !== "number") {
        if (createsSearch) {
          fail(
            "REMOTE_OUTCOME_UNKNOWN",
            "The Boolean search may have been recorded remotely. Check search history before submitting it again.",
            { endpoint: path },
          );
        }
        fail("REMOTE_RESPONSE_INVALID", `${path} returned an invalid transport response`, { endpoint: path });
      }
      if (createsSearch && response.status >= 500) {
        fail(
          "REMOTE_OUTCOME_UNKNOWN",
          "The Boolean search may have been recorded remotely. Check search history before submitting it again.",
          { endpoint: path, status: response.status },
        );
      }
      return parseEnvelope(path, response, { submitted: createsSearch });
    },
  };
}

async function executeSearch(api, input, signal, onSessionCreated, preferredSemanticElementId, {
  authorization,
  catalogCache,
  searchLock,
  snapshots,
  registry,
  deadlineMs = Date.now() + FUSION_TOOL_DEADLINE_MS,
} = {}) {
  const remainingMs = () => deadlineMs - Date.now();
  const clampedTimeout = (baseMs) => Math.max(1_000, Math.min(baseMs, remainingMs()));

  if (signal?.aborted) fail("CANCELLED", "Fusion Search request was cancelled");
  let catalog = catalogCache?.get(authorization) ?? null;
  let fetchedCatalog = false;
  if (catalog === null) {
    catalog = await api.post(ENDPOINTS.databases, {}, { retryOnTimeout: true, timeoutMs: clampedTimeout(FUSION_PREFLIGHT_TIMEOUT_MS) });
    fetchedCatalog = true;
  }
  let databaseId;
  try {
    databaseId = resolveDatabaseId(catalog, input.database);
  } catch (err) {
    if (!fetchedCatalog && err?.code === "DATABASE_NOT_FOUND") {
      // A cached partial catalog must not poison other databases for the full TTL.
      const fresh = await api.post(ENDPOINTS.databases, {}, { retryOnTimeout: true, timeoutMs: clampedTimeout(FUSION_PREFLIGHT_TIMEOUT_MS) });
      databaseId = resolveDatabaseId(fresh, input.database);
      catalog = fresh;
      fetchedCatalog = true;
    } else {
      throw err;
    }
  }
  if (fetchedCatalog) catalogCache?.set(authorization, catalog);

  if (signal?.aborted) fail("CANCELLED", "Fusion Search request was cancelled");
  const validation = await api.post(ENDPOINTS.validate, {
    dbIds: [databaseId],
    boolterm: input.query,
  }, { retryOnTimeout: true, timeoutMs: clampedTimeout(FUSION_PREFLIGHT_TIMEOUT_MS) });
  if (validation !== true) {
    fail("QUERY_VALIDATION_FAILED", "The Fusion Search service rejected the Boolean query.", {
      endpoint: ENDPOINTS.validate,
    });
  }

  let semanticElementId = normalizeSemanticElementId(preferredSemanticElementId);
  if (!semanticElementId) {
    const selected = await api.post(ENDPOINTS.selectSemanticElement, {}, { retryOnTimeout: true, timeoutMs: clampedTimeout(FUSION_PREFLIGHT_TIMEOUT_MS) });
    semanticElementId = readSemanticElementId(selected);
  }
  if (!semanticElementId) {
    fail(
      "SEMANTIC_BASELINE_REQUIRED",
      "No active semantic baseline is selected. Call fusion_semantic_baseline prepare first, then rerun the Boolean search.",
      { endpoint: ENDPOINTS.selectSemanticElement },
    );
  }

  if (signal?.aborted) fail("CANCELLED", "Fusion Search request was cancelled");
  // The session and its overview are created under one in-process lock so two
  // concurrent searches never interleave their semantic computations. Nothing
  // has been sent when the lock times out, so SEARCH_BUSY is safe to retry.
  const releaseLock = searchLock ? await searchLock.acquire({ signal }) : () => {};
  try {
    if (remainingMs() < 25_000) {
      fail(
        "SEARCH_BUSY",
        "Insufficient time budget remaining to safely submit the Boolean search. Nothing was sent; retry this exact search shortly.",
      );
    }
    return await executeAndFreeze(api, input, signal, onSessionCreated, databaseId, semanticElementId, {
      snapshots,
      registry,
      clampedTimeout,
    });
  } finally {
    releaseLock();
  }
}

async function executeAndFreeze(api, input, signal, onSessionCreated, databaseId, semanticElementId, {
  snapshots,
  registry,
  clampedTimeout = (baseMs) => baseMs,
}) {
  const executed = await api.post(
    ENDPOINTS.execute,
    requestPayload({ databaseId, query: input.query, semanticElementId }),
    { createsSearch: true, timeoutMs: clampedTimeout(FUSION_BOOLEAN_SEARCH_TIMEOUT_MS) },
  );
  const sessionId = readSessionId(executed);
  if (!sessionId) {
    fail(
      "REMOTE_OUTCOME_UNKNOWN",
      "The Boolean search may have been recorded remotely but returned no session ID. Check search history before submitting it again.",
      { endpoint: ENDPOINTS.execute },
    );
  }
  onSessionCreated(sessionId);

  if (signal?.aborted) throwCancelled(ENDPOINTS.execute, true);
  let overview;
  try {
    overview = await api.post(
      ENDPOINTS.overview,
      requestPayload({
        databaseId,
        query: input.query,
        sessionId,
        semanticElementId,
        // The overview is the only read guaranteed to be this session's own set,
        // so ask for every retained candidate with abstracts and freeze it.
        size: FUSION_BOOLEAN_SEARCH_RESULT_LIMIT,
        showAbstracts: true,
      }),
      { timeoutMs: clampedTimeout(FUSION_BOOLEAN_SEARCH_TIMEOUT_MS) },
    );
  } catch (error) {
    if (
      error?.code === "REMOTE_AUTH_REJECTED"
      || error?.code === "REMOTE_OUTCOME_UNKNOWN"
      || error?.code === "CANCELLED"
    ) {
      throw error;
    }
    const remoteMsg = String(error?.remote_message ?? "").trim();
    if ((error?.code === "REMOTE_API_ERROR" || error?.code === "REMOTE_HTTP_ERROR") && Number(error?.status) >= 500) {
      let confirmedZeroHits = ZERO_HIT_MESSAGE_RE.test(remoteMsg);
      try {
        const probe = await api.post(
          ENDPOINTS.overview,
          requestPayload({
            databaseId,
            query: input.query,
            sessionId,
            semanticElementId,
            size: 1,
            showAbstracts: false,
            searchType: "boolean",
          }),
          { timeoutMs: clampedTimeout(FUSION_PREFLIGHT_TIMEOUT_MS) },
        );
        if (isObject(probe)) {
          const probeSessionId = readSessionId(probe);
          if (!probeSessionId || probeSessionId === sessionId) {
            const probeHits = readInteger(probe.hitCounts);
            const probeEmpty = !Array.isArray(probe.resultList) || probe.resultList.length === 0;
            if (probeHits === 0 && probeEmpty) confirmedZeroHits = true;
            else if ((probeHits !== null && probeHits > 0) || !probeEmpty) confirmedZeroHits = false;
          }
        }
      } catch (probeError) {
        if (
          probeError?.code === "REMOTE_AUTH_REJECTED"
          || probeError?.code === "REMOTE_OUTCOME_UNKNOWN"
          || probeError?.code === "CANCELLED"
        ) {
          throw probeError;
        }
        const probeMsg = String(probeError?.remote_message ?? "").trim();
        if (ZERO_HIT_MESSAGE_RE.test(probeMsg)) confirmedZeroHits = true;
      }
      if (confirmedZeroHits) {
        if (snapshots) {
          snapshots.freeze(buildResultSnapshot({ sessionId, rows: [], endpoint: ENDPOINTS.overview }));
          registry?.rememberSession(sessionId, input.database);
        }
        return { ok: true, database: input.database, total_hits: 0, session_id: sessionId };
      }
      fail(
        "RESULT_SESSION_READ_FAILED",
        `The search session was created, but its overview returned status ${error.status}${remoteMsg ? `: ${remoteMsg}` : ""}. Retry with the returned session_id instead of rerunning the query.`,
        {
          endpoint: ENDPOINTS.overview,
          session_id: sessionId,
          status: error.status,
          ...(remoteMsg ? { remote_message: remoteMsg } : {}),
        },
      );
    }
    fail(
      "RESULT_SESSION_READ_FAILED",
      "The search session was created, but its total hit count could not be read. Retry with the returned session_id instead of rerunning the query.",
      {
        endpoint: ENDPOINTS.overview,
        session_id: sessionId,
        ...(error?.status !== undefined ? { status: error.status } : {}),
        ...(remoteMsg ? { remote_message: remoteMsg } : {}),
      },
    );
  }
  if (!isObject(overview)) {
    fail("REMOTE_RESPONSE_INVALID", "The search overview response was invalid", {
      endpoint: ENDPOINTS.overview,
      session_id: sessionId,
    });
  }
  const responseSessionId = readSessionId(overview);
  if (responseSessionId && responseSessionId !== sessionId) {
    fail("RESULT_SESSION_MISMATCH", "The search overview returned a different session ID", {
      endpoint: ENDPOINTS.overview,
      session_id: sessionId,
    });
  }
  const totalHits = readInteger(overview.hitCounts);
  const isEmptyZeroHit = totalHits === 0 && (!Array.isArray(overview.resultList) || overview.resultList.length === 0);
  const isSemanticSorted =
    String(overview.fromSource ?? "").trim().toLowerCase() === "boolean-semantic"
    || overview.semSortCounts !== undefined
    || (Array.isArray(overview.resultList)
      && overview.resultList.some((record) => isObject(record) && record.semanticSort !== undefined));
  if (!isSemanticSorted && !isEmptyZeroHit) {
    fail(
      "SEMANTIC_SORT_UNAVAILABLE",
      "The service did not confirm semantic sorting for this session; no unranked session was returned.",
      { endpoint: ENDPOINTS.overview, session_id: sessionId },
    );
  }
  if (totalHits === null) {
    fail("REMOTE_RESPONSE_INVALID", "The search overview did not return a valid total hit count", {
      endpoint: ENDPOINTS.overview,
      session_id: sessionId,
    });
  }
  if (snapshots) {
    const rows = isEmptyZeroHit ? [] : (overview.resultList ?? []);
    let snapshot;
    try {
      snapshot = buildResultSnapshot({ sessionId, rows, endpoint: ENDPOINTS.overview });
    } catch (error) {
      if (error?.code) error.session_id = sessionId;
      throw error;
    }
    snapshots.freeze(snapshot);
    // The raw rows carry what fusion_full_text needs (ssId, anId, dbName, ti);
    // registering them here lets a reader open any listed record without paging.
    registry?.rememberSession(sessionId, input.database);
    registry?.rememberRecords(sessionId, rows);
  }
  return { ok: true, database: input.database, total_hits: totalHits, session_id: sessionId };
}

/** Execute one non-replayed Boolean search and expose only its count and session handle. */
export async function executeBooleanSearch({
  args,
  authorization,
  fetchImpl,
  api,
  signal,
  semanticElementId,
  catalogCache,
  searchLock,
  snapshots,
  registry,
} = {}) {
  let sessionId = "";
  try {
    const input = normalizeInput(args);
    const client = api ?? createFusionBooleanSearchApi({ fetchImpl, authorization, signal });
    return await executeSearch(
      client,
      input,
      signal,
      (createdSessionId) => { sessionId = createdSessionId; },
      input.elementId || semanticElementId,
      { authorization, catalogCache, searchLock, snapshots, registry },
    );
  } catch (error) {
    const result = toErrorResult(error);
    if (sessionId) result.error.session_id = sessionId;
    return result;
  }
}

export const FUSION_BOOLEAN_SEARCH_ENDPOINTS = ENDPOINTS;
