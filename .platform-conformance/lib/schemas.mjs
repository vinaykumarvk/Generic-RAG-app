// Vendored catalogue schemas (contract §1, §4 CF-EVENT-ENVELOPE): Ajv 2020-12 with formats, compiled lazily.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

export const SCHEMAS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "schemas");

let ajv = null;
const compiled = new Map();

function getAjv() {
  if (!ajv) {
    ajv = new Ajv2020({ allErrors: true, strict: false });
    addFormats(ajv);
  }
  return ajv;
}

function validator(file) {
  if (!compiled.has(file)) {
    const path = join(SCHEMAS_DIR, file);
    compiled.set(file, existsSync(path) ? getAjv().compile(JSON.parse(readFileSync(path, "utf8"))) : null);
  }
  return compiled.get(file);
}

function firstError(v) {
  const e = v.errors?.[0];
  if (!e) return "invalid";
  const where = e.instancePath || "/";
  const extra = e.keyword === "additionalProperties" ? ` (${e.params.additionalProperty})` : "";
  return `${where} ${e.message}${extra}`;
}

/** null when valid, else a short reason (paths and schema keywords only, no values). */
export function validateEnvelope(envelope) {
  const v = validator("platform.event-envelope.v1.json");
  return v(envelope) ? null : `envelope ${firstError(v)}`;
}

export function validateTopicData(topic, data) {
  if (!/^[a-z][a-z0-9_.-]*$/.test(String(topic))) return "invalid topic name";
  const v = validator(`topics/${topic}.json`);
  if (!v) return `no vendored schema for ${topic}`;
  return v(data) ? null : `data ${firstError(v)}`;
}

export function loadDatabaseEnv() {
  return JSON.parse(readFileSync(join(SCHEMAS_DIR, "database-env.json"), "utf8"));
}
