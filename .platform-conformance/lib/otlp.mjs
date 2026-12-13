// Minimal OTLP/HTTP trace decoding (contract §4 CF-TRACE): POST /v1/traces with application/x-protobuf
// (ExportTraceServiceRequest field 1 -> ResourceSpans field 2 -> ScopeSpans field 2 -> Span field 1 trace_id) or
// application/json (hex traceId), optionally gzip-encoded. Only trace ids are extracted.
import { gunzipSync } from "node:zlib";

export class OtlpError extends Error {
  constructor(message) {
    super(message);
    this.name = "OtlpError";
  }
}

function readVarint(buf, pos) {
  let result = 0;
  let mul = 1;
  for (let i = 0; i < 10; i += 1) {
    if (pos >= buf.length) throw new OtlpError("truncated varint");
    const b = buf[pos];
    pos += 1;
    result += (b & 0x7f) * mul;
    if ((b & 0x80) === 0) return [result, pos];
    mul *= 128;
  }
  throw new OtlpError("varint too long");
}

/** Iterates the top-level fields of one protobuf message: { field, wire, value } (value is a Buffer for LEN). */
export function* protoFields(buf) {
  let pos = 0;
  while (pos < buf.length) {
    let key;
    [key, pos] = readVarint(buf, pos);
    const field = Math.floor(key / 8);
    const wire = key % 8;
    if (field === 0) throw new OtlpError("field number 0");
    if (wire === 0) {
      let v;
      [v, pos] = readVarint(buf, pos);
      yield { field, wire, value: v };
    } else if (wire === 1) {
      if (pos + 8 > buf.length) throw new OtlpError("truncated fixed64");
      yield { field, wire, value: buf.subarray(pos, pos + 8) };
      pos += 8;
    } else if (wire === 2) {
      let len;
      [len, pos] = readVarint(buf, pos);
      if (pos + len > buf.length) throw new OtlpError("truncated length-delimited field");
      yield { field, wire, value: buf.subarray(pos, pos + len) };
      pos += len;
    } else if (wire === 5) {
      if (pos + 4 > buf.length) throw new OtlpError("truncated fixed32");
      yield { field, wire, value: buf.subarray(pos, pos + 4) };
      pos += 4;
    } else throw new OtlpError(`unsupported wire type ${wire}`);
  }
}

const sub = (buf, n) => [...protoFields(buf)].filter((f) => f.field === n && f.wire === 2).map((f) => f.value);

export function traceIdsFromProtobuf(buf) {
  const ids = [];
  for (const rs of sub(buf, 1)) for (const ss of sub(rs, 2)) for (const span of sub(ss, 2)) for (const t of sub(span, 1)) ids.push(Buffer.from(t).toString("hex"));
  return ids;
}

function normTraceId(v) {
  if (typeof v !== "string") return null;
  if (/^[0-9a-fA-F]{32}$/.test(v)) return v.toLowerCase();
  // Some exporters emit the proto3 JSON (base64) form; accept it when it decodes to 16 bytes.
  if (/^[A-Za-z0-9+/_-]{22}(==)?$/.test(v)) {
    const b = Buffer.from(v, "base64");
    if (b.length === 16) return b.toString("hex");
  }
  return null;
}

export function traceIdsFromJson(doc) {
  const ids = [];
  const list = (o, ...names) => {
    for (const n of names) if (o && Array.isArray(o[n])) return o[n];
    return [];
  };
  for (const rs of list(doc, "resourceSpans", "resource_spans")) {
    for (const ss of list(rs, "scopeSpans", "scope_spans", "instrumentationLibrarySpans")) {
      for (const span of list(ss, "spans")) {
        const id = normTraceId(span?.traceId ?? span?.trace_id);
        if (id) ids.push(id);
      }
    }
  }
  return ids;
}

/** Decodes one POST /v1/traces body into trace ids (lower-case hex). Throws OtlpError on an unsupported or bad body. */
export function decodeTraces(body, contentType = "", contentEncoding = "") {
  let buf = Buffer.from(body);
  const encoding = String(contentEncoding || "").trim().toLowerCase();
  if (encoding === "gzip") {
    try {
      buf = gunzipSync(buf);
    } catch {
      throw new OtlpError("bad gzip body");
    }
  } else if (encoding && encoding !== "identity") throw new OtlpError(`unsupported content-encoding ${encoding}`);
  const type = String(contentType || "").split(";")[0].trim().toLowerCase();
  if (type === "application/x-protobuf" || type === "application/protobuf") return traceIdsFromProtobuf(buf);
  if (type === "application/json") {
    let doc;
    try {
      doc = JSON.parse(buf.toString("utf8"));
    } catch {
      throw new OtlpError("bad JSON body");
    }
    return traceIdsFromJson(doc);
  }
  throw new OtlpError(`unsupported content-type ${type || "(none)"}`);
}
