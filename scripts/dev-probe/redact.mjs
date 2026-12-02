const SECRET_KEY_RE =
  /(?:token|secret|cookie|password|credential|authorization|private_key|api[_-]?key|hatch_sess)/i;
const BEARER_RE = /(Bearer\s+)[^\s,;]+/gi;

export function redactText(value) {
  return String(value).replace(BEARER_RE, "$1[REDACTED]");
}

export function redactObject(value) {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map((item) => redactObject(item));
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SECRET_KEY_RE.test(k) ? "[REDACTED]" : redactObject(v);
    }
    return out;
  }
  return value;
}
