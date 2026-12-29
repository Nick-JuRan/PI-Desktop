/**
 * Pure parser and integrity validator for patent application documents.
 * Supports XML, HTML, plain text / Markdown, and DOCX (zero-dependency PKZIP
 * extraction with strict zip-bomb guards).
 */
import { inflateRawSync } from "node:zlib";
import { WORKFLOW_CONFIG } from "./config.mjs";
import { fail } from "./errors.mjs";
import { normalizeCutoffDate } from "./normalize.mjs";

const EOCD_SIG = 0x06054b50;
const CD_HEADER_SIG = 0x02014b50;
const LOCAL_HEADER_SIG = 0x04034b50;
const MAX_EOCD_SCAN = 65557;
const ONE_DAY_MS = 86_400_000;

const DATE_TOKEN_RE = /(?<!\d)(?:\d{4}[.\-/]\d{1,2}[.\-/]\d{1,2}|\d{4}年\d{1,2}月\d{1,2}日?|\d{8})(?!\d)/gu;
const PRIORITY_DECL_RE = /(?:优先权(?:日|要求)?|Priority\s*(?:Dates?|Claims?))\s*(?:[：:\s]|为|是)\s*([^\n\r。；;]+)/giu;

const EXPLICIT_TRUNCATION_RE = /……|…{2,}|[（(\[]\s*(?:略|省略)\s*[）)\]]|其余实施例略|其余内容略|以下略|此处省略|omitted for brevity|rest omitted/iu;
const CJK_SEQ_ENUM_ELLIPSIS_RE = /([\p{Script=Han}A-Za-z0-9_%]{1,16}[、，,][ \t]*[\p{Script=Han}A-Za-z0-9_%]{1,16}[、，,]?[ \t]*)(?:…{2,})(?=[、，,]?[ \t]*等(?:[\p{Script=Han}A-Za-z0-9_]|[，。；、）)]|$))/gu;
const CJK_SEQ_PAIR_ELLIPSIS_RE = /((?:第[ \t]*(?:\d+|[一二三四五六七八九十百千]+|[A-Za-z]\d*)[\p{Script=Han}]{0,6}|步骤[ \t]*[A-Za-z]?\d+|(?<![A-Za-z0-9_])[A-Za-z]{1,4}_?\d+|\d+(?:\.\d+)?%?)[、，,]?[ \t]*)(?:…{2,})(?=[、，,]?[ \t]*(?:第[ \t]*(?:[A-Za-z0-9_]+|[一二三四五六七八九十百千]+)|步骤[ \t]*[A-Za-z0-9_]+|[\p{Script=Han}]{1,6}[ \t]*[A-Za-z]{0,4}(?:\d+|[nNmMiIjJkK])(?![A-Za-z0-9_])|[A-Za-z]{1,4}_?(?:\d+|[nNmMiIjJkK])(?![A-Za-z0-9_])|\d+(?:\.\d+)?%?|[nNmMiIjJkK](?![A-Za-z0-9_])))/gu;
const COMMA_INDEX_ELLIPSIS_RE = /(?:[A-Za-z0-9_]+\s*,\s*){1,}\.{3,}\s*,\s*[A-Za-z0-9_]+/gu;
const PAIR_INDEX_ELLIPSIS_RE = /(?<![A-Za-z0-9_])(?:[A-Za-z]_?(?:\d+|[ijklnm])|[A-Za-z]|\d+)\s*\.{3,}\s*(?:[A-Za-z]_?(?:\d+|[ijklnm])|[A-Za-z]|\d+)(?![A-Za-z0-9_])/gu;
const PRIORITY_STOP_RE = /(?:申请日|公开日|公布日|公告日|Filing\s*Date|Publication\s*Date)/iu;
const SECTION_NUM_PREFIX_RE = /^(?:[（(]\s*(?:[一二三四五六七八九十]+|\d{1,2})\s*[）)]|(?:[一二三四五六七八九十]+|\d{1,2})\s*[、.．)）])\s*/u;
const EXPLICIT_CLAIM_HEADER_RE = /^(?:【\s*权利要求\s*(\d{1,3})\s*】\s*[:：.．、]?\s*(.*)|权利要求\s*(\d{1,3})\s*(?:[:：.．、)）](?!\d)\s*(.*)|\s+(?!(?:所述|中|的|至|或|和|及|任一))(.*)|\s*$)|Claims?\s+(\d{1,3})\s*(?:[:：.．)）](?!\d)\s*(.*)|\s*$))$/iu;
const BARE_NUMBERED_LINE_RE = /^(\d{1,3})\s*([.．、)）])(?!\d)\s*(.*)$/;
const CLAIM_OPENING_RE = /^(?:(?:根据|如|按|依照|依据|上述)[^。\n]{0,20}(?:权利要求|权\s*\d+)|(?:一种|一项)|(?:A|An|The)\s+[^\n]{0,100}\b(?:claim|comprising|consisting|wherein|having|including|configured|adapted)\b|(?:Method|System|Apparatus|Device|Composition|Medium|Product)\s+(?:according\s+to|of|as\s+(?:claimed|recited|defined)\s+in)\s+claims?\s+\d+)/iu;

const XML_ENTITY_MAP = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decodeEntities(text) {
  return String(text ?? "").replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
    const lower = entity.toLowerCase();
    if (Object.hasOwn(XML_ENTITY_MAP, lower)) return XML_ENTITY_MAP[lower];
    if (lower.startsWith("#x")) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isSafeInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (lower.startsWith("#")) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isSafeInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return match;
  });
}

function stripTags(xml) {
  return decodeEntities(String(xml ?? "").replace(/<[^>]+>/g, ""));
}

function cleanLineBreaks(text) {
  return String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Extract readable plain text from `word/document.xml` inside a `.docx` buffer
 * without external ZIP dependencies, enforcing strict uncompressed-size limits.
 */
export function extractDocxText(
  buffer,
  maxUncompressedBytes = WORKFLOW_CONFIG.applicationIngestion.maxDocxUncompressedBytes,
) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? []);
  if (buf.length < 22) {
    fail("DOCX_PARSE_ERROR", "DOCX buffer is too small to be a valid ZIP archive.");
  }

  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - MAX_EOCD_SCAN);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    fail("DOCX_PARSE_ERROR", "Could not locate ZIP End of Central Directory record in DOCX.");
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    fail("DOCX_PARSE_ERROR", "ZIP64 DOCX archives are not supported.");
  }
  if (cdOffset + cdSize > buf.length) {
    fail("DOCX_PARSE_ERROR", "Corrupt DOCX central directory bounds.");
  }

  let cursor = cdOffset;
  let target = null;
  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== CD_HEADER_SIG) {
      fail("DOCX_PARSE_ERROR", "Corrupt DOCX central directory entry.");
    }
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const nameEnd = cursor + 46 + nameLen;
    if (nameEnd + extraLen + commentLen > buf.length) {
      fail("DOCX_PARSE_ERROR", "Corrupt DOCX central directory entry length.");
    }
    const name = buf.subarray(cursor + 46, nameEnd).toString("utf8").replace(/\\/g, "/");
    if (name === "word/document.xml") {
      target = { method, compressedSize, uncompressedSize, localHeaderOffset };
      break;
    }
    cursor = nameEnd + extraLen + commentLen;
  }

  if (!target) {
    fail("DOCX_PARSE_ERROR", "DOCX archive does not contain 'word/document.xml'.");
  }
  if (target.uncompressedSize > maxUncompressedBytes) {
    fail("DOCX_TOO_LARGE", `DOCX word/document.xml declared size (${target.uncompressedSize}) exceeds limit (${maxUncompressedBytes}).`);
  }

  const lh = target.localHeaderOffset;
  if (lh + 30 > buf.length || buf.readUInt32LE(lh) !== LOCAL_HEADER_SIG) {
    fail("DOCX_PARSE_ERROR", "Corrupt DOCX local file header.");
  }
  const lfNameLen = buf.readUInt16LE(lh + 26);
  const lfExtraLen = buf.readUInt16LE(lh + 28);
  const dataStart = lh + 30 + lfNameLen + lfExtraLen;
  const dataEnd = dataStart + target.compressedSize;
  if (dataEnd > buf.length) {
    fail("DOCX_PARSE_ERROR", "Corrupt DOCX entry data bounds.");
  }

  const compressed = buf.subarray(dataStart, dataEnd);
  let xmlBuf;
  if (target.method === 0) {
    if (compressed.length > maxUncompressedBytes) {
      fail("DOCX_TOO_LARGE", `DOCX word/document.xml size (${compressed.length}) exceeds limit (${maxUncompressedBytes}).`);
    }
    xmlBuf = compressed;
  } else if (target.method === 8) {
    try {
      xmlBuf = inflateRawSync(compressed, { maxOutputLength: maxUncompressedBytes });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/maxOutputLength|output length|buffer/i.test(msg) || error?.code === "ERR_BUFFER_TOO_LARGE") {
        fail("DOCX_TOO_LARGE", `DOCX word/document.xml decompressed output exceeds limit (${maxUncompressedBytes}).`);
      }
      fail("DOCX_PARSE_ERROR", `Failed to decompress DOCX word/document.xml: ${msg}`);
    }
  } else {
    fail("DOCX_PARSE_ERROR", `Unsupported DOCX compression method: ${target.method}.`);
  }

  const xmlText = xmlBuf.toString("utf8")
    .replace(/<\/w:p>/gi, "\n")
    .replace(/<\/w:tr>/gi, "\n")
    .replace(/<w:br\b[^>]*\/?>/gi, "\n")
    .replace(/<w:tab\b[^>]*\/?>/gi, "\t");
  return cleanLineBreaks(stripTags(xmlText));
}

function emptyDescription() {
  return {
    technical_field: "",
    background: "",
    summary: "",
    drawings: "",
    embodiments: "",
  };
}

function extractDatesFromFragment(fragment) {
  const seen = new Set();
  const out = [];
  for (const match of String(fragment ?? "").matchAll(DATE_TOKEN_RE)) {
    const normalized = normalizeCutoffDate(match[0], { allowRaw: true });
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out.sort();
}

/** Scan free-form texts for explicit priority-date declarations and return sorted `YYYY.MM.DD` values. */
export function extractPriorityDatesFromText(texts) {
  const list = Array.isArray(texts) ? texts : [texts];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const text = String(raw ?? "");
    if (!text) continue;
    for (const match of text.matchAll(PRIORITY_DECL_RE)) {
      const clause = match[1].split(PRIORITY_STOP_RE)[0];
      for (const date of extractDatesFromFragment(clause)) {
        if (!seen.has(date)) {
          seen.add(date);
          out.push(date);
        }
      }
    }
  }
  return out.sort();
}

function extractXmlTag(xml, tagName) {
  const re = new RegExp(`<(?:[\\w-]+:)?${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[\\w-]+:)?${tagName}>`, "i");
  const match = re.exec(xml);
  return match ? match[1] : "";
}

function extractXmlTags(xml, tagName) {
  const re = new RegExp(`<(?:[\\w-]+:)?${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[\\w-]+:)?${tagName}>`, "gi");
  const out = [];
  for (const match of xml.matchAll(re)) out.push(match[1]);
  return out;
}

function xmlBlockText(xml) {
  return cleanLineBreaks(
    stripTags(
      String(xml ?? "")
        .replace(/<\/(?:[\w-]+:)?(?:p|claim-text|heading|li|tr)>/gi, "\n")
        .replace(/<br\b[^>]*\/?>/gi, "\n"),
    ),
  );
}

function matchMetadataLine(line) {
  const cleaned = line.replace(/^[#>*\-\s]+/, "").replace(/\*\*/g, "").trim();
  const kv = /^([^:：]{1,24})\s*[:：]\s*(.+)$/.exec(cleaned);
  if (!kv) return null;
  const label = kv[1].trim();
  const value = kv[2].trim();
  if (/^(?:发明名称|专利名称|名称|Title)$/i.test(label)) return { key: "title", value };
  if (/^(?:申请号|Application\s*No\.?|Application\s*Number)$/i.test(label)) return { key: "application_number", value };
  if (/^(?:申请日|Filing\s*Date)$/i.test(label)) return { key: "filing_date", value };
  if (/^(?:优先权日|优先权|Priority\s*(?:Dates?|Claims?))$/i.test(label)) return { key: "priority_dates", value };
  if (/^(?:公开日|公布日|公告日|Publication\s*Date)$/i.test(label)) return { key: "publication_date", value };
  if (/^(?:申请人|Applicant)$/i.test(label)) return { key: "applicant", value };
  if (/^(?:发明人|设计人|Inventor)$/i.test(label)) return { key: "inventor", value };
  if (/^(?:代理机构|专利代理机构|Agency|Attorney)$/i.test(label)) return { key: "agency", value };
  return null;
}

function matchSectionHeader(line) {
  const raw = String(line ?? "").trim();
  if (!raw || raw.length > 64) return null;
  let cleaned = raw
    .replace(/^[#*\s]+/, "")
    .replace(/[*:\s：]+$/g, "")
    .replace(/^\[\d{4,5}\]\s*/, "")
    .replace(/^[#*\s]+/, "")
    .replace(/[*:\s：]+$/g, "")
    .trim();
  cleaned = cleaned.replace(SECTION_NUM_PREFIX_RE, "").trim();
  const bracketed = /^【([^【】]+)】$|^\[([^\[\]]+)\]$/.exec(cleaned);
  if (bracketed) cleaned = (bracketed[1] ?? bracketed[2] ?? "").trim();
  cleaned = cleaned.replace(SECTION_NUM_PREFIX_RE, "").replace(/[*:\s：]+$/g, "").trim();
  if (!cleaned || cleaned.length > 48) return null;
  if (/^(?:摘要|说明书摘要|Abstract)$/i.test(cleaned)) return "abstract";
  if (/^(?:权利要求书|权利要求|Claims)$/i.test(cleaned)) return "claims";
  if (/^(?:说明书|Description)$/i.test(cleaned)) return "description";
  if (/^(?:技术领域|Technical\s+Field)$/i.test(cleaned)) return "technical_field";
  if (/^(?:背景技术|Background(?:\s+Art)?)$/i.test(cleaned)) return "background";
  if (/^(?:发明内容|实用新型内容|Summary(?:\s+of\s+(?:the\s+)?Invention)?|Disclosure)$/i.test(cleaned)) return "summary";
  if (/^(?:附图说明|Brief\s+Description\s+of\s+(?:the\s+)?Drawings)$/i.test(cleaned)) return "drawings";
  if (/^(?:具体实施方式|实施例|Detailed\s+Description|Description\s+of\s+Embodiments)$/i.test(cleaned)) return "embodiments";
  return null;
}

function normalizeClaimDelim(delim) {
  if (delim === "．" || delim === ".") return ".";
  if (delim === "）" || delim === ")") return ")";
  return delim;
}

function parseNumberedClaims(lines) {
  const claims = [];
  let current = null;
  let claimDelimStyle = "";
  let currentHasSubList = false;
  let lastSubListNo = 0;
  let subListDelimStyle = "";

  const startNewClaim = (claimNo, body, delimStyle = "") => {
    if (current) claims.push(current);
    current = { claim_no: claimNo, claim_text: body.trim() };
    if (delimStyle && !claimDelimStyle) claimDelimStyle = delimStyle;
    currentHasSubList = false;
    lastSubListNo = 0;
    subListDelimStyle = "";
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const explicitMatch = EXPLICIT_CLAIM_HEADER_RE.exec(line);
    if (explicitMatch) {
      const claimNo = Number(explicitMatch[1] ?? explicitMatch[3] ?? explicitMatch[6]);
      const body = String(explicitMatch[2] ?? explicitMatch[4] ?? explicitMatch[5] ?? explicitMatch[7] ?? "");
      if (Number.isSafeInteger(claimNo) && claimNo >= 1) {
        startNewClaim(claimNo, body);
        continue;
      }
    }

    const bareMatch = BARE_NUMBERED_LINE_RE.exec(line);
    if (bareMatch) {
      const num = Number(bareMatch[1]);
      const delimStyle = normalizeClaimDelim(bareMatch[2]);
      const body = bareMatch[3].trim();
      if (Number.isSafeInteger(num) && num >= 1) {
        if (!current) {
          startNewClaim(num, body, delimStyle);
          continue;
        }
        if (num <= current.claim_no) {
          current.claim_text = `${current.claim_text}\n${line}`.trim();
          if (num === 1) {
            currentHasSubList = true;
            lastSubListNo = 1;
            subListDelimStyle = delimStyle;
          } else if (currentHasSubList && num === lastSubListNo + 1) {
            lastSubListNo = num;
          }
          continue;
        }
        const looksLikeClaim = CLAIM_OPENING_RE.test(body);
        const continuesSubList = currentHasSubList
          && num === lastSubListNo + 1
          && !looksLikeClaim
          && (!subListDelimStyle || delimStyle === subListDelimStyle);
        const subListParenStyle = !looksLikeClaim
          && claimDelimStyle !== ""
          && delimStyle === ")"
          && claimDelimStyle !== ")";
        if (continuesSubList || subListParenStyle) {
          current.claim_text = `${current.claim_text}\n${line}`.trim();
          currentHasSubList = true;
          lastSubListNo = num;
          if (!subListDelimStyle) subListDelimStyle = delimStyle;
          continue;
        }
        startNewClaim(num, body, delimStyle);
        continue;
      }
    }

    if (current) {
      current.claim_text = `${current.claim_text}\n${line}`.trim();
    }
  }
  if (current) claims.push(current);
  return claims;
}

function finalizeParsedApplication(parsed, scanTexts) {
  const detectedPriorityDates = extractPriorityDatesFromText(scanTexts);
  const missing = [];
  if (!parsed.title) missing.push("title");
  if (parsed.claims.length === 0) missing.push("claims");
  if (!parsed.filing_date && parsed.priority_dates.length === 0) missing.push("filing_date");
  if (!parsed.abstract) missing.push("abstract");
  if (!Object.values(parsed.description).some(Boolean)) missing.push("description");
  return {
    ...parsed,
    priority_dates: [...new Set(parsed.priority_dates)].sort(),
    detected_priority_dates: detectedPriorityDates,
    missing,
  };
}

function parseXmlApplication(rawText) {
  const xml = rawText
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  const title = xmlBlockText(extractXmlTag(xml, "invention-title"));
  const appRef = extractXmlTag(xml, "application-reference");
  const pubRef = extractXmlTag(xml, "publication-reference");
  const applicationNumber = stripTags(extractXmlTag(appRef, "doc-number")).trim();
  const filingDate = normalizeCutoffDate(stripTags(extractXmlTag(appRef, "date")).trim(), { allowRaw: true });
  const publicationDate = normalizeCutoffDate(stripTags(extractXmlTag(pubRef, "date")).trim(), { allowRaw: true });

  const priorityDates = [];
  for (const pc of extractXmlTags(xml, "priority-claim")) {
    const d = normalizeCutoffDate(stripTags(extractXmlTag(pc, "date")).trim(), { allowRaw: true });
    if (d) priorityDates.push(d);
  }

  const applicantBlock = extractXmlTag(xml, "applicant");
  const applicant = stripTags(extractXmlTag(applicantBlock, "orgname") || extractXmlTag(applicantBlock, "name")).trim();
  const inventorNames = extractXmlTags(xml, "inventor")
    .map((inv) => stripTags(extractXmlTag(inv, "name") || inv).replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const agentBlock = extractXmlTag(xml, "agent");
  const agency = stripTags(extractXmlTag(agentBlock, "orgname") || extractXmlTag(agentBlock, "name")).trim();
  const abstract = xmlBlockText(extractXmlTag(xml, "abstract"));

  const claims = [];
  const claimRe = /<(?:[\w-]+:)?claim\b([^>]*)>([\s\S]*?)<\/(?:[\w-]+:)?claim>/gi;
  let seq = 1;
  for (const match of xml.matchAll(claimRe)) {
    const numMatch = /\bnum=["'](\d+)["']/i.exec(match[1]);
    const claimNo = numMatch ? Number(numMatch[1]) : seq;
    const text = xmlBlockText(match[2]);
    if (text) claims.push({ claim_no: claimNo, claim_text: text });
    seq += 1;
  }

  const description = emptyDescription();
  const descXml = extractXmlTag(xml, "description");
  if (descXml) {
    description.technical_field = xmlBlockText(extractXmlTag(descXml, "technical-field"));
    description.background = xmlBlockText(extractXmlTag(descXml, "background-art"));
    description.summary = xmlBlockText(
      extractXmlTag(descXml, "disclosure") || extractXmlTag(descXml, "summary-of-invention"),
    );
    description.drawings = xmlBlockText(extractXmlTag(descXml, "description-of-drawings"));
    description.embodiments = xmlBlockText(
      extractXmlTag(descXml, "description-of-embodiments")
      || extractXmlTag(descXml, "mode-for-invention")
      || extractXmlTag(descXml, "detailed-description"),
    );
    if (!Object.values(description).some(Boolean)) {
      const plainDesc = parsePlainTextApplication(xmlBlockText(descXml));
      Object.assign(description, plainDesc.description);
      if (!description.embodiments && xmlBlockText(descXml)) {
        description.embodiments = xmlBlockText(descXml);
      }
    }
  }

  return finalizeParsedApplication(
    {
      title,
      raw_title: title,
      application_number: applicationNumber,
      filing_date: filingDate,
      priority_dates: priorityDates,
      publication_date: publicationDate,
      applicant,
      inventor: inventorNames.join("；"),
      agency,
      abstract,
      claims,
      description,
      warnings: [],
    },
    [rawText, xmlBlockText(xml)],
  );
}

function parsePlainTextApplication(text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const parsed = {
    title: "",
    raw_title: "",
    application_number: "",
    filing_date: "",
    priority_dates: [],
    publication_date: "",
    applicant: "",
    inventor: "",
    agency: "",
    abstract: "",
    claims: [],
    description: emptyDescription(),
    warnings: [],
  };

  let section = "preamble";
  const buckets = {
    abstract: [],
    claims: [],
    technical_field: [],
    background: [],
    summary: [],
    drawings: [],
    embodiments: [],
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const header = matchSectionHeader(trimmed);
    if (header) {
      section = header === "description" ? "embodiments_pending" : header;
      continue;
    }
    if (section === "preamble") {
      const meta = matchMetadataLine(trimmed);
      if (meta) {
        if (meta.key === "title" && !parsed.title) {
          parsed.title = meta.value;
          parsed.raw_title = meta.value;
        } else if (meta.key === "filing_date") {
          const norm = normalizeCutoffDate(meta.value, { allowRaw: true });
          if (norm) parsed.filing_date = norm;
          else parsed.warnings.push(`Unparseable filing_date: '${meta.value}'`);
        } else if (meta.key === "publication_date") {
          const norm = normalizeCutoffDate(meta.value, { allowRaw: true });
          if (norm) parsed.publication_date = norm;
          else parsed.warnings.push(`Unparseable publication_date: '${meta.value}'`);
        } else if (meta.key === "priority_dates") {
          parsed.priority_dates.push(...extractDatesFromFragment(meta.value));
        } else if (!parsed[meta.key]) {
          parsed[meta.key] = meta.value;
        }
        continue;
      }
      if (!parsed.title && trimmed && !trimmed.startsWith("```")) {
        const heading = trimmed.replace(/^#+\s*/, "").trim();
        if (heading && heading.length <= 120) {
          parsed.title = heading;
          parsed.raw_title = heading;
        }
      }
      continue;
    }
    if (section === "embodiments_pending") {
      if (trimmed) buckets.embodiments.push(line);
      continue;
    }
    if (Object.hasOwn(buckets, section)) {
      buckets[section].push(line);
    }
  }

  parsed.abstract = cleanLineBreaks(buckets.abstract.join("\n"));
  parsed.claims = parseNumberedClaims(buckets.claims);
  for (const key of Object.keys(parsed.description)) {
    parsed.description[key] = cleanLineBreaks(buckets[key].join("\n"));
  }
  return finalizeParsedApplication(parsed, [text]);
}

function htmlToPlainText(rawHtml) {
  return cleanLineBreaks(
    decodeEntities(
      String(rawHtml ?? "")
        .replace(/<(?:script|style)\b[^>]*>[\s\S]*?<\/(?:script|style)>/gi, "")
        .replace(/<br\b[^>]*\/?>/gi, "\n")
        .replace(/<\/(?:p|div|tr|li|h[1-6]|section)>/gi, "\n")
        .replace(/<[^>]+>/g, ""),
    ),
  );
}

const BODY_SECTION_HEADERS = new Set([
  "claims",
  "description",
  "technical_field",
  "background",
  "summary",
  "drawings",
  "embodiments",
]);

/** Extract bibliographic header and priority-claim blocks strictly before body sections. */
export function extractHeaderForPriorityScan(rawText, { fileName = "" } = {}) {
  const text = String(rawText ?? "").replace(/^\uFEFF/, "");
  const lowerName = String(fileName ?? "").toLowerCase();
  const trimmed = text.trimStart();

  if (
    lowerName.endsWith(".xml")
    || (trimmed.startsWith("<") && /<(?:claims|description|cn-patent-document|us-patent-grant|us-patent-application|patent-document)\b/i.test(text))
  ) {
    const xml = text
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
    const priorityBlocks = extractXmlTags(xml, "priority-claim").map((b) => xmlBlockText(b)).filter(Boolean);
    const bodyMatch = /<(?:\w+:)?(?:claims|description)\b/i.exec(xml);
    const headRaw = bodyMatch ? xml.slice(0, bodyMatch.index) : xml;
    const headText = xmlBlockText(headRaw).slice(0, 4000);
    return [...priorityBlocks, headText].filter(Boolean).join("\n");
  }

  const plain = (lowerName.endsWith(".html") || lowerName.endsWith(".htm") || /^(?:<!doctype html>|<html\b)/i.test(trimmed))
    ? htmlToPlainText(text)
    : text;
  const headerLines = [];
  for (const line of String(plain ?? "").replace(/\r\n?/g, "\n").split("\n")) {
    const section = matchSectionHeader(line.trim());
    if (section && BODY_SECTION_HEADERS.has(section)) break;
    headerLines.push(line);
  }
  return headerLines.join("\n").slice(0, 3000);
}

/** Parse patent application text in XML, HTML, Markdown, or plain-text format. */
export function parseApplicationText(rawText, { fileName = "" } = {}) {
  const text = String(rawText ?? "").replace(/^\uFEFF/, "");
  const lowerName = String(fileName ?? "").toLowerCase();
  const trimmed = text.trimStart();

  if (
    lowerName.endsWith(".xml")
    || (trimmed.startsWith("<") && /<(?:claims|description|cn-patent-document|us-patent-grant|us-patent-application|patent-document)\b/i.test(text))
  ) {
    return parseXmlApplication(text);
  }
  if (lowerName.endsWith(".html") || lowerName.endsWith(".htm") || /^(?:<!doctype html>|<html\b)/i.test(trimmed)) {
    return parsePlainTextApplication(htmlToPlainText(text));
  }
  return parsePlainTextApplication(text);
}

function parsePriorityDatesInput(raw) {
  if (raw === undefined || raw === null) return [];
  const items = Array.isArray(raw)
    ? raw
    : String(raw).split(/[,;，；、\s]+/u).filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const text = String(item ?? "").trim();
    if (!text) continue;
    const normalized = normalizeCutoffDate(text);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out.sort();
}

function utcDateKey(ms) {
  const d = new Date(ms);
  return `${String(d.getUTCFullYear()).padStart(4, "0")}.${String(d.getUTCMonth() + 1).padStart(2, "0")}.${String(d.getUTCDate()).padStart(2, "0")}`;
}

/**
 * Validate filing, priority, publication, and cutoff dates against strict
 * prior-art examination rules (no future dates, no publication-date leakage,
 * and no unextracted earlier priority dates hidden in application text).
 */
export function validateAndComputeApplicationDates({
  cutoffDateRaw = "",
  filingDateRaw = "",
  priorityDatesRaw = [],
  publicationDateRaw = "",
  scanTexts = [],
  nowMs = Date.now(),
  config = WORKFLOW_CONFIG,
} = {}) {
  const warnings = [];
  const rawCutoff = String(cutoffDateRaw ?? "").trim();
  const rawFiling = String(filingDateRaw ?? "").trim();
  const rawPub = String(publicationDateRaw ?? "").trim();

  let cutoffDate = rawCutoff ? normalizeCutoffDate(rawCutoff, { allowRaw: true }) : "";
  if (rawCutoff && !cutoffDate) {
    warnings.push(`Unparseable cutoff_date '${rawCutoff}' retained as raw_date for manual review.`);
  }
  const filingDate = rawFiling ? normalizeCutoffDate(rawFiling) : "";
  const priorityDates = parsePriorityDatesInput(priorityDatesRaw);
  const publicationDate = rawPub ? normalizeCutoffDate(rawPub) : "";

  if (config.applicationIngestion.rejectFutureDates) {
    const maxAllowed = utcDateKey(nowMs + ONE_DAY_MS);
    const toCheck = [
      ["cutoff_date", cutoffDate],
      ["filing_date", filingDate],
      ...priorityDates.map((d) => ["priority_date", d]),
    ];
    for (const [label, date] of toCheck) {
      if (date && date > maxAllowed) {
        fail("FUTURE_CUTOFF_DATE", `${label} '${date}' is in the future (max allowed '${maxAllowed}').`);
      }
    }
  }

  const structuredDates = [...priorityDates, ...(filingDate ? [filingDate] : [])].sort();
  if (structuredDates.length > 0) {
    const earliest = structuredDates[0];
    if (!cutoffDate) {
      cutoffDate = earliest;
    } else if (cutoffDate !== earliest) {
      fail(
        "CUTOFF_DATE_MISMATCH",
        `cutoff_date '${cutoffDate}' does not match earliest structured date '${earliest}' (from priority_dates / filing_date).`,
      );
    }
  }

  if (
    publicationDate
    && cutoffDate
    && cutoffDate === publicationDate
    && filingDate !== publicationDate
    && !priorityDates.includes(publicationDate)
  ) {
    fail(
      "CUTOFF_DATE_IS_PUBLICATION_DATE",
      `cutoff_date '${cutoffDate}' matches publication_date rather than filing/priority date.`,
    );
  }

  const detected = extractPriorityDatesFromText(scanTexts);
  if (cutoffDate) {
    for (const date of detected) {
      if (date < cutoffDate && !priorityDates.includes(date)) {
        fail(
          "UNEXTRACTED_EARLIER_PRIORITY_DATE",
          `Application text declares earlier priority date '${date}' before cutoff_date '${cutoffDate}'.`,
          { detected_priority_date: date },
        );
      }
    }
  }

  return {
    cutoff_date: cutoffDate,
    filing_date: filingDate,
    priority_dates: priorityDates,
    publication_date: publicationDate,
    warnings,
  };
}

/** Return the matched truncation snippet if `text` contains dropped-prose ellipsis or omission markers. */
export function findTruncationMarker(text) {
  const input = String(text ?? "");
  if (!input) return null;
  const masked = input
    .replace(CJK_SEQ_ENUM_ELLIPSIS_RE, "$1 ")
    .replace(CJK_SEQ_PAIR_ELLIPSIS_RE, "$1 ")
    .replace(COMMA_INDEX_ELLIPSIS_RE, " ")
    .replace(PAIR_INDEX_ELLIPSIS_RE, " ");
  const explicit = EXPLICIT_TRUNCATION_RE.exec(masked);
  if (explicit) return explicit[0];
  const dots = /\.{3,}/.exec(masked);
  return dots ? dots[0] : null;
}

/** Validate claim numbering continuity and reject truncation markers in claims or description. */
export function validateClaimCompletenessAndAntiTruncation({
  normalizedClaims = [],
  description = {},
  cancelledClaims = [],
  config = WORKFLOW_CONFIG,
} = {}) {
  if (config.applicationIngestion.requireContiguousClaims && normalizedClaims.length > 0) {
    const cancelledSet = new Set(
      cancelledClaims.map(Number).filter((n) => Number.isSafeInteger(n) && n >= 1),
    );
    const presentSet = new Set(normalizedClaims.map((c) => Number(c.claim_no)));
    const maxNo = Math.max(...presentSet);
    const missing = [];
    for (let n = 1; n <= maxNo; n += 1) {
      if (!presentSet.has(n) && !cancelledSet.has(n)) missing.push(n);
    }
    if (missing.length > 0) {
      fail(
        "NON_CONTIGUOUS_CLAIMS",
        `Claims are missing number(s) [${missing.join(", ")}] in sequence 1..${maxNo}. Pass cancelled_claims if intentionally deleted.`,
        { missing_claim_nos: missing },
      );
    }
  }

  for (const claim of normalizedClaims) {
    const text = String(claim?.claim_text ?? claim?.text ?? "");
    const marker = findTruncationMarker(text);
    if (marker) {
      fail(
        "TRUNCATED_APPLICATION_TEXT",
        `Truncation marker '${marker}' detected in claim ${claim.claim_no}.`,
        { location: `claim:${claim.claim_no}`, snippet: marker },
      );
    }
  }

  if (description && typeof description === "object") {
    for (const [key, value] of Object.entries(description)) {
      if (typeof value !== "string" || !value) continue;
      const marker = findTruncationMarker(value);
      if (marker) {
        fail(
          "TRUNCATED_APPLICATION_TEXT",
          `Truncation marker '${marker}' detected in description.${key}.`,
          { location: `description:${key}`, snippet: marker },
        );
      }
    }
  }
}
