// Path expressions (contract §2): dot-separated keys; `[]` maps over an array; a leading `[]` means the response itself
// is an array (`[].id`). Ids compare as strings, as sets.

export class PathError extends Error {
  constructor(message) {
    super(message);
    this.name = "PathError";
  }
}

const SEGMENT_RE = /^([^.[\]]*)(\[\])?$/;

export function parsePath(expr) {
  if (typeof expr !== "string" || expr.trim() === "") throw new PathError("empty path expression");
  return expr.split(".").map((seg, i) => {
    const m = SEGMENT_RE.exec(seg);
    if (!m || (m[1] === "" && !m[2]) || (m[1] === "" && i > 0)) throw new PathError(`invalid path segment '${seg}' in ${expr}`);
    return { key: m[1], each: Boolean(m[2]) };
  });
}

/** All values the expression selects from body (always an array). Throws PathError when the shape does not match. */
export function extract(body, expr) {
  let cur = [body];
  for (const { key, each } of parsePath(expr)) {
    const next = [];
    for (const v of cur) {
      let x = v;
      if (key) {
        if (!x || typeof x !== "object" || Array.isArray(x)) throw new PathError(`${expr}: '${key}' is read from a non-object`);
        if (!Object.prototype.hasOwnProperty.call(x, key)) throw new PathError(`${expr}: '${key}' is missing`);
        x = x[key];
      }
      if (each) {
        if (!Array.isArray(x)) throw new PathError(`${expr}: '${key || "response"}' is not an array`);
        next.push(...x);
      } else next.push(x);
    }
    cur = next;
  }
  return cur;
}

/** The selected ids as a sorted list of distinct strings. */
export function extractIds(body, expr) {
  return [...new Set(extract(body, expr).map((v) => (typeof v === "string" ? v : JSON.stringify(v))))].sort();
}

export function sameIdSet(got, want) {
  const a = [...new Set(got.map(String))].sort();
  const b = [...new Set(want.map(String))].sort();
  return a.length === b.length && a.every((v, i) => v === b[i]);
}
