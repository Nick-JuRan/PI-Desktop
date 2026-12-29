import { isTimeoutError } from "./boolean-search.mjs";
import { fail, toErrorResult } from "./errors.mjs";
import { parseFullTextHtml, renderFullText } from "./full-text-html.mjs";
import { publicationMembers } from "./record-registry.mjs";

export const FUSION_FULL_TEXT_BASE_URL = "http://10.160.28.16/api";
/** The quick-view page the deployment expects as the referrer of this call. */
export const FUSION_FULL_TEXT_REFERER = "http://10.160.28.16/quickView";
export const FUSION_FULL_TEXT_ENDPOINT = "/neusipo-app-view/fastFullText/queryFullText";
/** Whole documents take longer than a result page; per-call 100 s deadline stays inside the 110 s plugin budget. */
export const FUSION_FULL_TEXT_TIMEOUT_MS = 45_000;
export const FUSION_FULL_TEXT_DEADLINE_MS = 100_000;
/**
 * Upper bound for the caller's pnId. The listed value is the provider's own
 * `;`-joined family list; a 15-member family already runs ~210 characters, so
 * the cap only stops pathological input, never a real result row.
 */
export const FUSION_FULL_TEXT_MAX_PNID_LENGTH = 1000;
/**
 * Default rendered full-text character limit (`Infinity` = untruncated).
 * Callers and tests may still pass an explicit finite `maxChars` option.
 */
export const FUSION_FULL_TEXT_MAX_CHARS = Infinity;

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeInput(args) {
  if (!isObject(args)) fail("INVALID_INPUT", "tool arguments must be an object");
  if (Object.keys(args).some((key) => key !== "pnId")) {
    fail("INVALID_INPUT", "only pnId is accepted");
  }
  if (typeof args.pnId !== "string") fail("INVALID_INPUT", "pnId must be a string");
  const pnId = args.pnId.trim();
  if (!pnId || pnId.length > FUSION_FULL_TEXT_MAX_PNID_LENGTH) {
    fail("INVALID_INPUT", `pnId must contain 1 to ${FUSION_FULL_TEXT_MAX_PNID_LENGTH} characters`);
  }
  return { pnId };
}

export function validateFullTextInput(args) {
  try {
    normalizeInput(args);
    return null;
  } catch (error) {
    return toErrorResult(error);
  }
}

/** Provider payload; empty strings are what the original SDK sent for unknowns. */
export function fullTextPayload({ pnId, anId = "", database = "" }) {
  return {
    anid: anId,
    pnid: pnId,
    source: "GENERAL",
    patType: "PATENT",
    viewDb: database,
  };
}

function parseEnvelope(response) {
  if (!isObject(response) || typeof response.status !== "number") {
    fail("REMOTE_RESPONSE_INVALID", "The Fusion Search transport returned an invalid response", {
      endpoint: FUSION_FULL_TEXT_ENDPOINT,
    });
  }
  if (response.status === 401 || response.status === 403) {
    fail("REMOTE_AUTH_REJECTED", `Fusion Search rejected the current token (HTTP ${response.status})`, {
      endpoint: FUSION_FULL_TEXT_ENDPOINT,
      status: response.status,
    });
  }
  if (response.status >= 400) {
    fail("REMOTE_HTTP_ERROR", `${FUSION_FULL_TEXT_ENDPOINT} returned HTTP ${response.status}`, {
      endpoint: FUSION_FULL_TEXT_ENDPOINT,
      status: response.status,
    });
  }
  let envelope;
  try {
    envelope = JSON.parse(String(response.bodyText ?? ""));
  } catch {
    fail("REMOTE_RESPONSE_INVALID", "The Fusion Search full-text response was not JSON", {
      endpoint: FUSION_FULL_TEXT_ENDPOINT,
      status: response.status,
    });
  }
  if (!isObject(envelope)) {
    fail("REMOTE_RESPONSE_INVALID", "The Fusion Search full-text envelope was invalid", {
      endpoint: FUSION_FULL_TEXT_ENDPOINT,
      status: response.status,
    });
  }
  if (Number(envelope.status) !== 200) {
    fail("REMOTE_API_ERROR", String(envelope.message ?? "Fusion Search full-text request failed"), {
      endpoint: FUSION_FULL_TEXT_ENDPOINT,
      status: envelope.status,
    });
  }
  return envelope;
}

/**
 * The provider answers a record it has not indexed with status 200, `t: null`
 * and the reason only in `message`. That is "not available", never "bad
 * arguments", so the message is handed back as the error text.
 */
function unavailable(envelope) {
  const reason = String(envelope.message ?? "").trim();
  return {
    code: "FULL_TEXT_UNAVAILABLE",
    message: reason || "The quick-view store has no readable full text for this record.",
  };
}

export function createFusionFullTextApi({
  fetchImpl,
  authorization,
  baseUrl = FUSION_FULL_TEXT_BASE_URL,
  referer = FUSION_FULL_TEXT_REFERER,
  timeoutMs = FUSION_FULL_TEXT_TIMEOUT_MS,
  signal,
} = {}) {
  if (typeof fetchImpl !== "function") throw new TypeError("fetchImpl is required");
  if (!String(authorization ?? "").trim()) {
    fail("AUTH_MISSING", "an authorization header is required before calling the Fusion Search API");
  }
  const normalizedBase = String(baseUrl).replace(/\/+$/u, "");

  return {
    /**
     * One quick-view request. Resolves to `{ html }` or `{ unavailable }`;
     * transport and envelope failures throw.
     */
    async fullText({ pnId, anId = "", database = "", sessionId = "", timeoutMs: reqTimeoutMs, deadlineMs } = {}) {
      if (signal?.aborted) fail("CANCELLED", "The full-text request was cancelled");
      const headers = {
        Accept: "application/json",
        "Content-Type": "application/json",
        Authorization: authorization,
        Referer: referer,
        "User-Agent": "fusion-search-plugin/0.5",
      };
      if (sessionId) headers.ssid = sessionId;
      const baseTimeout = reqTimeoutMs ?? timeoutMs;
      let response;
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        const remaining = deadlineMs ? deadlineMs - Date.now() : Infinity;
        const effectiveTimeout = deadlineMs ? Math.max(5_000, Math.min(baseTimeout, remaining)) : baseTimeout;
        try {
          response = await fetchImpl({
            url: `${normalizedBase}${FUSION_FULL_TEXT_ENDPOINT}`,
            method: "POST",
            headers,
            body: JSON.stringify(fullTextPayload({ pnId, anId, database })),
            timeoutMs: effectiveTimeout,
          });
          break;
        } catch (error) {
          if (signal?.aborted) fail("CANCELLED", "The full-text request was cancelled");
          const canRetry = !deadlineMs || (deadlineMs - Date.now() >= 5_000);
          if (attempt < 2 && canRetry && isTimeoutError(error)) continue;
          throw error;
        }
      }
      if (signal?.aborted) fail("CANCELLED", "The full-text request was cancelled");
      const envelope = parseEnvelope(response);
      const data = envelope.t;
      const html = isObject(data) ? data.fullTextHtml ?? data.full_text_html : undefined;
      if (typeof html !== "string" || !html.trim()) return { unavailable: unavailable(envelope) };
      return { html };
    },
  };
}

/** First member of a provider `;`-joined identifier list. */
function firstMember(value) {
  return String(value ?? "").split(";")[0].trim();
}

const MAX_MEMBER_CANDIDATES = 4;

/** Unique `;`-separated members of `pnId`, first member first, then prioritizing `CN*` members (up to 4). */
function orderedMemberCandidates(pnId) {
  const seen = new Set();
  const members = [];
  for (const part of String(pnId ?? "").split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const norm = trimmed.replace(/[\s,\-/]+/gu, "").toUpperCase();
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    members.push({ raw: trimmed, norm });
  }
  if (members.length <= 1) return members.map((item) => item.raw);
  const [first, ...rest] = members;
  const cnRest = rest.filter((item) => item.norm.startsWith("CN"));
  const otherRest = rest.filter((item) => !item.norm.startsWith("CN"));
  return [first, ...cnRest, ...otherRest].slice(0, MAX_MEMBER_CANDIDATES).map((item) => item.raw);
}

/**
 * Identities to try, in order, in the shapes the quick-view endpoint accepts.
 *
 * The endpoint resolves one identity per request: a single application number
 * (with the merged publication list alongside), or a single publication number
 * with no application number. A `;`-joined application number or a `;`-joined
 * publication number with an empty application number is answered with
 * "未检索到收录的文献！" even when the record has full text — verified live
 * against the deployment. The web QuickView page sends the same first shape.
 *
 * Candidates are deduplicated by `(pnId, anId, database, sessionId)`:
 * 1. First application member + merged `pnId` with registered `database`/`sessionId`.
 * 2. Up to 4 unique `;`-separated `pnId` members (first member first, then `CN*`
 *    members prioritized) with empty `anId` and registered `database`/`sessionId`.
 * 3. Bare fallback (`database: ""`, `sessionId: ""`) across all ordered members
 *    (up to 4, first member first, then `CN*` prioritized) when a database or
 *    session was supplied, rescuing abstract-only `viewDb` (`DWPI`/`VEN`) or
 *    stale session rejections even when member 1 lacks quick-view full text.
 */
function identityCandidates(pnId, record) {
  const candidates = [];
  const seen = new Set();
  const add = (candidate) => {
    const key = `${candidate.pnId}\0${candidate.anId}\0${candidate.database}\0${candidate.sessionId}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(candidate);
  };

  const anId = firstMember(record?.anId);
  const database = record?.database ?? "";
  const sessionId = record?.sessionId ?? "";
  if (anId) add({ pnId, anId, database, sessionId });

  const members = orderedMemberCandidates(pnId);
  if (members.length > 0) {
    for (const member of members) {
      add({ pnId: member, anId: "", database, sessionId });
    }
  } else {
    add({ pnId: firstMember(pnId) || pnId, anId: "", database, sessionId });
  }

  if (database || sessionId) {
    if (members.length > 0) {
      for (const member of members) {
        add({ pnId: member, anId: "", database: "", sessionId: "" });
      }
    } else {
      add({ pnId: firstMember(pnId) || pnId, anId: "", database: "", sessionId: "" });
    }
  }
  return candidates;
}

/**
 * Read one patent's full text. Returns the reading text as a plain string on
 * success and the plugin's uniform `{ ok: false, error }` object otherwise.
 */
export async function executeFullText({
  args,
  authorization,
  fetchImpl,
  api,
  registry,
  groundingCache,
  signal,
  maxChars = FUSION_FULL_TEXT_MAX_CHARS,
} = {}) {
  try {
    const { pnId } = normalizeInput(args);
    if (signal?.aborted) fail("CANCELLED", "The full-text request was cancelled");
    const record = registry?.resolve(pnId) ?? null;
    // The provider's own value (`CN1A;CN1B`) is what the original SDK sent; an
    // agent that typed one member still gets the record it saw listed.
    const requestPnId = record?.pnId || pnId;
    const requestMembers = publicationMembers(requestPnId);

    if (typeof groundingCache?.getDocumentByMembers === "function") {
      if (requestMembers.length > 0) {
        let cached = null;
        try {
          cached = groundingCache.getDocumentByMembers(requestMembers);
        } catch {
          cached = null;
        }
        if (
          cached &&
          Array.isArray(cached.claims) &&
          Array.isArray(cached.paragraphs) &&
          (cached.claims.length > 0 || cached.paragraphs.length > 0)
        ) {
          return renderFullText({
            pnId: record?.pnId || cached.pnId || pnId,
            title: record?.title || cached.title || "",
            claims: cached.claims,
            paragraphs: cached.paragraphs,
            maxChars,
          });
        }
      }
    }

    const client = api ?? createFusionFullTextApi({ fetchImpl, authorization, signal });
    let unavailableReason = null;
    const deadlineMs = Date.now() + FUSION_FULL_TEXT_DEADLINE_MS;
    for (const candidate of identityCandidates(requestPnId, record)) {
      const remaining = deadlineMs - Date.now();
      if (unavailableReason && remaining < 5_000) break;
      const result = await client.fullText({
        ...candidate,
        timeoutMs: Math.max(5_000, Math.min(FUSION_FULL_TEXT_TIMEOUT_MS, remaining)),
        deadlineMs,
      });
      if (result.unavailable) {
        unavailableReason = result.unavailable;
        continue;
      }
      const document = parseFullTextHtml(result.html);
      if (document.claims.length === 0 && document.paragraphs.length === 0) {
        fail("FULL_TEXT_UNPARSED", "The full-text response contained no claim or description cells", {
          endpoint: FUSION_FULL_TEXT_ENDPOINT,
        });
      }
      const candidateMembers = publicationMembers(candidate.pnId);
      const isSingleMemberFallback = !candidate.anId &&
        candidateMembers.length > 0 &&
        candidateMembers.length < requestMembers.length;
      groundingCache?.recordDocument({
        pnId: requestPnId,
        title: record?.title ?? "",
        claims: document.claims,
        paragraphs: document.paragraphs,
        ...(isSingleMemberFallback ? { fullDocumentPnId: candidate.pnId } : {}),
      });
      return renderFullText({
        pnId: requestPnId,
        title: record?.title ?? "",
        claims: document.claims,
        paragraphs: document.paragraphs,
        maxChars,
      });
    }
    fail(unavailableReason.code, unavailableReason.message, { endpoint: FUSION_FULL_TEXT_ENDPOINT });
  } catch (error) {
    return toErrorResult(error);
  }
}
