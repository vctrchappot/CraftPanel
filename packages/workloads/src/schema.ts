/** The part of JSON Schema that the contracts here use. */
export interface JsonSchema {
  $ref?: string; type?: string | string[]; const?: unknown; enum?: unknown[]; "x-extensible-enum"?: boolean;
  properties?: Record<string, JsonSchema>; required?: string[]; additionalProperties?: boolean | JsonSchema; maxProperties?: number;
  items?: JsonSchema; minItems?: number; maxItems?: number; minLength?: number; maxLength?: number; pattern?: string; minimum?: number; maximum?: number;
}

const kindOf = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);

/**
 * The first way in which a value breaks a schema, or null. For answers (`strict: false`) only what the code relies on
 * counts: types and required fields. Unknown fields, new values of lists and changed limits are fine, so a newer
 * platform keeps working. Requests (`strict: true`) have to follow the schema to the letter.
 */
export function violation(value: unknown, schema: object, schemas: Record<string, object>, strict: boolean, path = ""): string | null {
  const s = schema as JsonSchema;
  if (s.$ref) return violation(value, schemas[s.$ref.split("/").pop()!]!, schemas, strict, path);
  const at = path || "the value";
  const kind = kindOf(value);
  if (s.const !== undefined && value !== s.const) return `${at} must be ${JSON.stringify(s.const)}`;
  const types = s.type === undefined ? [] : Array.isArray(s.type) ? s.type : [s.type];
  if (types.length && !types.some((t) => (t === "integer" ? Number.isInteger(value) : t === "number" ? kind === "number" : t === kind))) return `${at} must be ${types.join(" or ")}`;
  if (strict && s.enum && !s.enum.includes(value)) return `${at} must be one of ${s.enum.join(", ")}`;
  if (typeof value === "string" && strict) {
    if (s.minLength !== undefined && value.length < s.minLength) return `${at} is too short`;
    if (s.maxLength !== undefined && value.length > s.maxLength) return `${at} is longer than ${s.maxLength} characters`;
    if (s.pattern !== undefined && !new RegExp(s.pattern, "u").test(value)) return `${at} has characters that aren't allowed there`;
  }
  if (typeof value === "number" && strict) {
    if (s.minimum !== undefined && value < s.minimum) return `${at} must be at least ${s.minimum}`;
    if (s.maximum !== undefined && value > s.maximum) return `${at} must be at most ${s.maximum}`;
  }
  if (Array.isArray(value)) {
    if (strict && s.minItems !== undefined && value.length < s.minItems) return `${at} needs at least ${s.minItems}`;
    if (strict && s.maxItems !== undefined && value.length > s.maxItems) return `${at} has more than ${s.maxItems}`;
    if (s.items) for (const [i, v] of value.entries()) { const e = violation(v, s.items, schemas, strict, `${path}[${i}]`); if (e) return e; }
  } else if (kind === "object") {
    const o = value as Record<string, unknown>;
    for (const k of s.required ?? []) if (o[k] === undefined) return `${path ? `${path}.` : ""}${k} is missing`;
    if (strict && s.maxProperties !== undefined && Object.keys(o).length > s.maxProperties) return `${at} has more than ${s.maxProperties}`;
    for (const [k, v] of Object.entries(o)) {
      if (v === undefined) continue;
      const own = s.properties && Object.hasOwn(s.properties, k) ? s.properties[k] : undefined;
      const sub = own ?? (typeof s.additionalProperties === "object" ? s.additionalProperties : undefined);
      if (sub) { const e = violation(v, sub, schemas, strict, path ? `${path}.${k}` : k); if (e) return e; }
      else if (strict && s.additionalProperties === false) return `${path ? `${path}.` : ""}${k} is unknown`;
    }
  }
  return null;
}
