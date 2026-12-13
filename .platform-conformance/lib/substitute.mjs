// Manifest substitution (contract §2): every string value may contain ${NAME}, replaced from the kit's environment plus
// the kit variables; an unknown name is a manifest error; $${ is a literal ${. Object keys are never substituted.

export class SubstitutionError extends Error {
  constructor(message) {
    super(message);
    this.name = "SubstitutionError";
  }
}

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function substitute(str, vars, at = "value") {
  let out = "";
  let i = 0;
  while (i < str.length) {
    if (str.startsWith("$${", i)) {
      out += "${";
      i += 3;
      continue;
    }
    if (str.startsWith("${", i)) {
      const end = str.indexOf("}", i + 2);
      if (end < 0) throw new SubstitutionError(`${at}: unterminated \${`);
      const name = str.slice(i + 2, end);
      if (!NAME_RE.test(name)) throw new SubstitutionError(`${at}: invalid variable name in \${...}`);
      if (!Object.prototype.hasOwnProperty.call(vars, name) || vars[name] === undefined) {
        throw new SubstitutionError(`${at}: unknown variable \${${name}}`);
      }
      out += String(vars[name]);
      i = end + 1;
      continue;
    }
    out += str[i];
    i += 1;
  }
  return out;
}

/** Substitutes every string inside value (arrays and objects recursively); `at` names the location for errors. */
export function substituteDeep(value, vars, at = "manifest") {
  if (typeof value === "string") return substitute(value, vars, at);
  if (Array.isArray(value)) return value.map((v, i) => substituteDeep(v, vars, `${at}[${i}]`));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = substituteDeep(v, vars, `${at}.${k}`);
    return out;
  }
  return value;
}
