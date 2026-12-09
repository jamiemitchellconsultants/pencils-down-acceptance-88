// The catalog consult's rules, with no I/O: the repo's catalog config, the snapshot schema and
// contract check, applicability matching, and the result `feature.mjs catalog consult` prints.
// Reading a snapshot from disk or the network is in feature-catalog-fetch.mjs.

export const CONFIG_PATH = ".pencils-down/catalog.json";
export const STRENGTHS = ["required", "preferred", "permitted", "discouraged", "prohibited"];
export const STATUSES = ["proposed", "active", "retired"];
export const CONCERNS = [
  "identity",
  "storage",
  "messaging",
  "scheduling",
  "integration",
  "mobile",
  "access",
  "scaling",
  "availability",
  "backup",
  "security",
  "other",
];
export const SUPPORTED_MAJOR = 1;
export const CONTRACT_VERSION = "1.0.0";
export const MAX_ENTRIES = 1000;
export const MAX_BYTES = 5 * 1024 * 1024;
export const DEFAULT_API = "https://api.github.com";

const CONFIG_KEYS = ["source", "token", "context"];

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const nonEmpty = (value) => typeof value === "string" && value.trim() !== "";
const fail = (reason) => ({ ok: false, reason });

function isHttps(value) {
  if (!nonEmpty(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.host !== "";
  } catch {
    return false;
  }
}

// A URL in the config is echoed into the output and the guidance record, so it must not carry a secret.
function hasCredentials(value) {
  try {
    const url = new URL(value);
    return url.username !== "" || url.password !== "";
  } catch {
    return false;
  }
}

/**
 * Parses and validates the text of `.pencils-down/catalog.json`.
 * @param {string} text - The file's text.
 * @returns {{ok: true, config: CatalogConfig, ignoredKeys: string[]} | {ok: false, reason: string}}
 */
export function parseConfig(text) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return fail(`it is not valid JSON (${error.message})`);
  }
  if (!isObject(raw)) return fail("it must be a JSON object");
  if (raw.source === undefined) return fail("it has no source");
  const source = parseSource(raw.source);
  if (typeof source === "string") return fail(source);
  const token = raw.token === undefined ? null : parseToken(raw.token);
  if (typeof token === "string") return fail(token);
  const context = raw.context === undefined ? {} : parseContext(raw.context);
  if (typeof context === "string") return fail(context);
  const ignoredKeys = Object.keys(raw).filter((key) => !CONFIG_KEYS.includes(key)).sort();
  return { ok: true, config: { source, token, context }, ignoredKeys };
}

function parseSource(source) {
  if (!isObject(source)) return "source must be an object with path, url or githubRelease";
  const kinds = ["path", "url", "githubRelease"].filter((kind) => Object.hasOwn(source, kind));
  if (kinds.length !== 1) return "source must have exactly one of path, url or githubRelease";
  const [kind] = kinds;
  if (kind === "path") {
    const path = source.path;
    if (!nonEmpty(path)) return "source.path must be a non-empty string";
    const escapes = path.split(/[\\/]/).includes("..");
    if (path.startsWith("/") || path.startsWith("\\") || /^[A-Za-z]:/.test(path) || escapes) {
      return `source.path must be relative to the repo root and stay inside it: ${path}`;
    }
    return { kind, path };
  }
  if (kind === "url") {
    if (hasCredentials(source.url)) return "source.url must not contain credentials; name a token instead";
    if (!isHttps(source.url)) return `source.url must be an https URL: ${source.url}`;
    return { kind, url: source.url };
  }
  const release = source.githubRelease;
  if (!isObject(release)) return "source.githubRelease must be an object";
  if (!nonEmpty(release.repo) || !/^[^/\s]+\/[^/\s]+$/.test(release.repo)) {
    return "source.githubRelease.repo must be owner/name";
  }
  if (!nonEmpty(release.asset)) return "source.githubRelease.asset must be a non-empty string";
  if (release.release !== undefined && !nonEmpty(release.release)) {
    return 'source.githubRelease.release must be "latest" or a tag';
  }
  const api = release.api ?? DEFAULT_API;
  if (hasCredentials(api)) return "source.githubRelease.api must not contain credentials; name a token instead";
  if (!isHttps(api)) return `source.githubRelease.api must be an https URL: ${api}`;
  return { kind, repo: release.repo, asset: release.asset, release: release.release ?? "latest", api: api.replace(/\/+$/, "") };
}

function parseToken(token) {
  if (!isObject(token)) return "token must be an object with env or command";
  const kinds = ["env", "command"].filter((kind) => Object.hasOwn(token, kind));
  if (kinds.length !== 1) return "token must have exactly one of env or command";
  if (kinds[0] === "env") {
    return nonEmpty(token.env) ? { kind: "env", name: token.env } : "token.env must name an environment variable";
  }
  const argv = token.command;
  if (!Array.isArray(argv) || argv.length === 0 || !argv.every(nonEmpty)) {
    return "token.command must be a non-empty array of strings";
  }
  return { kind: "command", argv };
}

function parseContext(context) {
  if (!isObject(context)) return "context must be an object of dimension to value or list of values";
  const out = {};
  for (const [dimension, value] of Object.entries(context)) {
    const values = Array.isArray(value) ? value : [value];
    if (values.length === 0 || !values.every(nonEmpty)) {
      return `context.${dimension} must be a string or a non-empty list of strings`;
    }
    out[dimension] = values;
  }
  return out;
}

/**
 * Splits an applicability tag `dimension:value` at its first colon.
 * @param {string} tag
 * @returns {{dimension: string, value: string}}
 */
export function parseTag(tag) {
  const at = tag.indexOf(":");
  return { dimension: tag.slice(0, at), value: tag.slice(at + 1) };
}

/**
 * Decides whether an entry applies to a repo context (B10, B11, B48).
 * @param {object} entry - A catalog entry with `applicability` tags.
 * @param {Object<string, string[]>} context - The repo context, each dimension a list of values.
 * @returns {{applies: boolean, unconfirmed: string[], partial: {dimension: string, matched: string[]}[]}}
 */
export function matchEntry(entry, context) {
  const wanted = new Map();
  for (const tag of entry.applicability ?? []) {
    const { dimension, value } = parseTag(tag);
    if (!wanted.has(dimension)) wanted.set(dimension, new Set());
    wanted.get(dimension).add(value);
  }
  const unconfirmed = [];
  const partial = [];
  for (const dimension of [...wanted.keys()].sort()) {
    const repoValues = context[dimension];
    if (!repoValues) {
      unconfirmed.push(dimension);
      continue;
    }
    const matched = repoValues.filter((value) => wanted.get(dimension).has(value));
    if (matched.length === 0) return { applies: false, unconfirmed: [], partial: [] };
    if (matched.length < repoValues.length) partial.push({ dimension, matched });
  }
  return { applies: true, unconfirmed, partial };
}

/**
 * Tells whether an entry guides the architect: active, and not past its sunset date (B12, B13).
 * @param {object} entry
 * @param {string} today - Today's date as YYYY-MM-DD (UTC).
 * @returns {boolean}
 */
export function isActive(entry, today) {
  if ((entry.status ?? "active") !== "active") return false;
  return !(typeof entry.sunset === "string" && entry.sunset <= today);
}

/** Orders entries strongest first, then by id (Q5). */
export function compareEntries(a, b) {
  const byStrength = STRENGTHS.indexOf(a.strength) - STRENGTHS.indexOf(b.strength);
  if (byStrength !== 0) return byStrength;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** The consult result for every case where the catalog was not consulted. */
export function notConsulted(reason, extra = {}) {
  return { status: "not-consulted", reason, ...extra };
}

/** The source as configured, for the output and the record. Never holds a token. */
export function describeSource(source) {
  if (source.kind === "path") return { path: source.path };
  if (source.kind === "url") return { url: source.url };
  const { repo, asset, release, api } = source;
  return { githubRelease: { repo, asset, release, api } };
}

function summarise(entry, match) {
  const marks = [];
  if (match.unconfirmed.length > 0) marks.push({ mark: "fit-unconfirmed", dimensions: match.unconfirmed });
  for (const { dimension, matched } of match.partial) marks.push({ mark: "fit-partial", dimension, matched });
  const summary = {
    id: entry.id,
    title: entry.title,
    summary: entry.summary,
    strength: entry.strength,
    concerns: entry.concerns ?? [],
    link: entry.link,
  };
  // Fields that hold their default are left out, to keep 1,000 summaries within Q3's 250 KB.
  if ((entry.status ?? "active") !== "active") summary.status = entry.status;
  if (entry.sunset !== undefined) summary.sunset = entry.sunset;
  if (marks.length > 0) summary.marks = marks;
  return summary;
}

const vocabularyValues = (vocabulary, dimension) =>
  Array.isArray(vocabulary?.[dimension]) ? vocabulary[dimension] : [];

function unsetDimensions(entries, vocabulary) {
  const dimensions = new Set();
  for (const entry of entries) {
    for (const mark of entry.marks ?? []) if (mark.mark === "fit-unconfirmed") mark.dimensions.forEach((d) => dimensions.add(d));
  }
  return [...dimensions].sort().map((dimension) => ({ dimension, values: vocabularyValues(vocabulary, dimension) }));
}

function unknownContext(context, vocabulary) {
  const unknown = [];
  for (const dimension of Object.keys(context).sort()) {
    if (!isObject(vocabulary) || !Object.hasOwn(vocabulary, dimension)) {
      unknown.push({ dimension, value: null });
      continue;
    }
    const known = vocabularyValues(vocabulary, dimension);
    for (const value of context[dimension]) if (!known.includes(value)) unknown.push({ dimension, value });
  }
  return unknown;
}

/**
 * Builds the consult result from a snapshot that has passed the check.
 * @param {object} options
 * @param {object} options.snapshot - The parsed snapshot.
 * @param {CatalogConfig} options.config - The parsed config.
 * @param {string[]} [options.ignoredKeys] - Unknown config keys (B7).
 * @param {string} options.today - Today as YYYY-MM-DD.
 * @param {string|null} [options.releaseTag] - The release tag for a GitHub release source.
 * @returns {ConsultResult} Without `snapshotFile`, which the caller adds.
 */
export function consultSnapshot({ snapshot, config, ignoredKeys = [], today, releaseTag = null }) {
  const catalog = {
    name: snapshot.name,
    contractVersion: snapshot.contractVersion,
    revision: snapshot.revision,
    contact: snapshot.contact ?? null,
    source: describeSource(config.source),
    releaseTag,
  };
  const entries = [];
  const proposed = [];
  for (const entry of snapshot.entries) {
    const match = matchEntry(entry, config.context);
    if (!match.applies) continue;
    if ((entry.status ?? "active") === "proposed") proposed.push(summarise(entry, match));
    else if (isActive(entry, today)) entries.push(summarise(entry, match));
  }
  entries.sort(compareEntries);
  proposed.sort(compareEntries);
  return {
    status: entries.length > 0 ? "consulted" : "nothing-applicable",
    catalog,
    entries,
    proposed,
    unsetDimensions: unsetDimensions(entries, snapshot.vocabulary),
    unknownContext: unknownContext(config.context, snapshot.vocabulary),
    ignoredConfigKeys: ignoredKeys,
  };
}

/**
 * Turns the text of a snapshot into the consult result, refusing it whole when it is not JSON,
 * has an unsupported contract major, has too many entries or fails the check (B29, B30, B33).
 * @param {string} text - The snapshot's text.
 * @param {object} options - As for consultSnapshot, without `snapshot`.
 * @returns {ConsultResult}
 */
export function consultText(text, options) {
  let snapshot;
  try {
    snapshot = JSON.parse(text);
  } catch {
    return notConsulted("the snapshot is not valid JSON");
  }
  if (!isObject(snapshot)) return notConsulted("the snapshot is not a JSON object");
  const revision = typeof snapshot.revision === "string" ? snapshot.revision : null;
  const major = contractMajor(snapshot);
  if (major !== SUPPORTED_MAJOR) {
    const version = typeof snapshot.contractVersion === "string" ? snapshot.contractVersion : "(none)";
    return notConsulted(
      `the snapshot uses contract version ${version}, and this consult supports major version ${SUPPORTED_MAJOR}`,
      { revision },
    );
  }
  const count = Array.isArray(snapshot.entries) ? snapshot.entries.length : 0;
  if (count > MAX_ENTRIES) {
    return notConsulted(`the snapshot is too large: ${count} entries, over the limit of ${MAX_ENTRIES}`, { revision });
  }
  const { errors } = checkSnapshot(snapshot);
  if (errors.length > 0) {
    return notConsulted(`the snapshot does not meet the contract: ${errors.length} errors`, {
      revision,
      contact: typeof snapshot.contact === "string" ? snapshot.contact : null,
      errors: errors.slice(0, 5),
    });
  }
  return consultSnapshot({ snapshot, ...options });
}

const LINK = "^https://[^/\\s]+(/\\S*)?$";

const DATE = "^\\d{4}-\\d{2}-\\d{2}$";

const TAG = "^[a-z][a-z0-9-]*:\\S+$";

const text = { type: "string", minLength: 1 };

/** The JSON Schema for a contract 1.x snapshot (ADR 0002). Published as catalog-snapshot.schema.json. */
export const SNAPSHOT_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://raw.githubusercontent.com/jamiemitchellconsultants/pencils-down/catalog-contract-v1.0.0/installer/assets/catalog-contract/1.0.0/catalog-snapshot.schema.json",
  title: "Pencils Down catalog snapshot, contract 1.0.0",
  type: "object",
  required: ["contractVersion", "name", "revision", "vocabulary", "entries"],
  properties: {
    contractVersion: { type: "string", pattern: "^1\\.\\d+\\.\\d+$" },
    name: text,
    revision: text,
    contact: text,
    vocabulary: { type: "object" },
    entries: {
      type: "array",
      items: {
        type: "object",
        required: ["id", "title", "summary", "kind", "strength", "link", "applicability"],
        properties: {
          id: text,
          title: text,
          summary: text,
          kind: text,
          strength: { type: "string", enum: STRENGTHS },
          link: { type: "string", pattern: LINK },
          applicability: { type: "array", items: { type: "string", pattern: TAG } },
          concerns: { type: "array", uniqueItems: true, items: { type: "string", enum: CONCERNS } },
          alternatives: { type: "array", items: text },
          domain: {
            type: "object",
            properties: { name: text, authority: text, contact: text },
          },
          agentConsiderations: { type: "array", items: text },
          status: { type: "string", enum: STATUSES },
          sunset: { type: "string", pattern: DATE },
          sources: { type: "array" },
        },
      },
    },
  },
};

/** The JSON Schema keywords the interpreter understands; the schema may use no others. */
export const SCHEMA_KEYWORDS = [
  "$schema",
  "$id",
  "title",
  "description",
  "type",
  "properties",
  "required",
  "items",
  "enum",
  "const",
  "pattern",
  "minLength",
  "uniqueItems",
];

function hasType(value, type) {
  if (type === "object") return isObject(value);
  if (type === "array") return Array.isArray(value);
  if (type === "integer") return Number.isInteger(value);
  if (type === "null") return value === null;
  return typeof value === type;
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const child = (path, key) => (path === "" ? key : `${path}.${key}`);

/**
 * Validates a value against a schema written in the SCHEMA_KEYWORDS subset.
 * @returns {{path: string, message: string}[]} Every error, with a path such as `entries[3].link`.
 */
export function validateSchema(value, schema, path = "") {
  const errors = [];
  const report = (message, at = path) => errors.push({ path: at, message });
  if (schema.type !== undefined && !hasType(value, schema.type)) {
    report(`must be of type ${schema.type}`);
    return errors;
  }
  if (Object.hasOwn(schema, "const") && !same(value, schema.const)) report(`must be ${JSON.stringify(schema.const)}`);
  if (schema.enum !== undefined && !schema.enum.some((option) => same(option, value))) {
    report(`must be one of ${schema.enum.join(", ")}`);
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && [...value].length < schema.minLength) {
      report(`must have at least ${schema.minLength} characters`);
    }
    if (schema.pattern !== undefined && !new RegExp(schema.pattern, "u").test(value)) {
      report(`must match ${schema.pattern}`);
    }
  }
  if (Array.isArray(value)) {
    if (schema.uniqueItems && new Set(value.map((item) => JSON.stringify(item))).size !== value.length) {
      report("must not repeat items");
    }
    if (schema.items !== undefined) {
      value.forEach((item, i) => errors.push(...validateSchema(item, schema.items, `${path}[${i}]`)));
    }
  }
  if (isObject(value)) {
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) report("is required", child(path, key));
    for (const [key, sub] of Object.entries(schema.properties ?? {})) {
      if (Object.hasOwn(value, key)) errors.push(...validateSchema(value[key], sub, child(path, key)));
    }
  }
  return errors;
}

/**
 * Reads the major number of a snapshot's contract version.
 * @returns {number|null} Null when there is no version of the form N.N.N.
 */
export function contractMajor(snapshot) {
  const match = /^(\d+)\.\d+\.\d+$/.exec(isObject(snapshot) && typeof snapshot.contractVersion === "string" ? snapshot.contractVersion : "");
  return match ? Number(match[1]) : null;
}

function toFinding({ path, message }, snapshot) {
  const match = /^entries\[(\d+)\](?:\.(.+))?$/.exec(path);
  if (!match) return { entry: null, field: path, message };
  const entry = snapshot.entries[Number(match[1])];
  const id = isObject(entry) && nonEmpty(entry.id) ? entry.id : `entries[${match[1]}]`;
  return { entry: id, field: match[2] ?? "(entry)", message };
}

/**
 * The contract check (B41, B42): the schema, then duplicate ids and missing alternatives as
 * errors, then missing SHOULD fields as warnings. An unsupported major is reported alone.
 * @returns {{errors: Finding[], warnings: Finding[]}} Finding is {entry: string|null, field: string, message: string}.
 */
export function checkSnapshot(snapshot) {
  const errors = [];
  const warnings = [];
  const major = contractMajor(snapshot);
  if (major !== null && major !== SUPPORTED_MAJOR) {
    errors.push({
      entry: null,
      field: "contractVersion",
      message: `contract major ${major} is not supported; this check supports major ${SUPPORTED_MAJOR}`,
    });
    return { errors, warnings };
  }
  for (const error of validateSchema(snapshot, SNAPSHOT_SCHEMA)) errors.push(toFinding(error, snapshot));
  const entries = isObject(snapshot) && Array.isArray(snapshot.entries) ? snapshot.entries.filter(isObject) : [];
  const seen = new Set();
  for (const entry of entries) {
    if (!nonEmpty(entry.id)) continue;
    if (seen.has(entry.id)) errors.push({ entry: entry.id, field: "id", message: "is used by more than one entry" });
    seen.add(entry.id);
  }
  for (const entry of entries) {
    const id = nonEmpty(entry.id) ? entry.id : "(no id)";
    const alternatives = Array.isArray(entry.alternatives) ? entry.alternatives : [];
    for (const alternative of alternatives) {
      if (typeof alternative === "string" && !seen.has(alternative)) {
        errors.push({ entry: id, field: "alternatives", message: `names ${alternative}, which the snapshot does not hold` });
      }
    }
    for (const field of ["concerns", "domain", "agentConsiderations"]) {
      if (!Object.hasOwn(entry, field)) warnings.push({ entry: id, field, message: "is missing (SHOULD)" });
    }
    if (["discouraged", "prohibited"].includes(entry.strength) && alternatives.length === 0) {
      warnings.push({ entry: id, field: "alternatives", message: `a ${entry.strength} entry should name an alternative (SHOULD)` });
    }
  }
  return { errors, warnings };
}

/**
 * Formats a check result as lines, errors first, ending with a count line.
 * @returns {string[]}
 */
export function formatCheck({ errors, warnings }) {
  const line = (kind, { entry, field, message }) => `${kind} ${entry ?? "snapshot"} ${field}: ${message}`;
  return [
    ...errors.map((finding) => line("error", finding)),
    ...warnings.map((finding) => line("warning", finding)),
    `check: ${errors.length} errors, ${warnings.length} warnings`,
  ];
}

/**
 * Finds one entry in a snapshot (B46: read from the saved copy, never the source).
 * @returns {object|null}
 */
export function getEntry(snapshot, id) {
  return (snapshot.entries ?? []).find((entry) => isObject(entry) && entry.id === id) ?? null;
}
