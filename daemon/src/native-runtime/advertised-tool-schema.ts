/**
 * The tool schema Antigravity's model is SHOWN — a compact, Gemini-safe copy
 * of the caller's JSON Schema (#1152). The client keeps validating every call
 * against its own full schema; this only shapes what the model reads, so it
 * may lose detail but must never change meaning in a way that makes a valid
 * call look invalid.
 *
 * Gemini function declarations take an OpenAPI-subset schema: no `$ref`, no
 * `$schema` / `$id` / `$defs` noise, no `null` type, string-only enums, and
 * no 64-bit numeric bounds. Raw MCP schemas (zod / pydantic output) carry all
 * of those, and the model then calls the tool blind. Modelled on t3code's
 * `advertisedJsonSchema` (pingdotgg/t3code@ddc72ec5), plus local `$ref`
 * inlining.
 *
 * Transform, recursively over schema positions:
 *   - local `$ref`s are inlined (a cycle, or a blown budget, becomes `{}` —
 *     looser, never stricter); `$defs` / `definitions` are then dropped;
 *   - noise keywords are dropped ({@link DROPPED_KEYWORDS});
 *   - a `null` branch of `anyOf` / `oneOf` and a `"null"` entry of a `type`
 *     array are dropped (an optional field is simply omitted), and a
 *     one-branch union collapses into its parent;
 *   - an enum with any non-string value is dropped, its values moved into
 *     the description (the model still sees them; the client validates);
 *   - numeric bounds outside the int32 range are dropped.
 *
 * Over {@link ADVERTISED_SCHEMA_MAX_BYTES} (agy inlines no more), nested
 * descriptions are dropped too.
 */

const ADVERTISED_SCHEMA_MAX_BYTES = 10_000;

const DROPPED_KEYWORDS: ReadonlySet<string> = new Set([
  "$schema",
  "$id",
  "$comment",
  "$anchor",
  "$defs",
  "definitions",
  "additionalProperties",
  "examples",
  "deprecated",
  "readOnly",
  "writeOnly",
]);

/** Keys whose value is a map of user-chosen names → schemas. */
const NAME_MAPS: ReadonlySet<string> = new Set([
  "properties",
  "patternProperties",
]);

/** Keys whose value is instance data, never a schema. */
const DATA_KEYWORDS: ReadonlySet<string> = new Set([
  "const",
  "default",
  "enum",
  "required",
]);

const BOUND_KEYWORDS: ReadonlySet<string> = new Set([
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
]);

const INT32_MAX = 2_147_483_647;
const MAX_NODES = 5_000;

type TSchema = Record<string, unknown>;

const isObject = (v: unknown): v is TSchema =>
  v !== null && typeof v === "object" && !Array.isArray(v);

const isNullBranch = (v: unknown): boolean =>
  isObject(v) && v.type === "null" && Object.keys(v).length === 1;

const resolvePointer = (root: unknown, ref: string): unknown => {
  if (ref === "#") return root;
  if (!ref.startsWith("#/")) return undefined;
  let node: unknown = root;
  for (const raw of ref.slice(2).split("/")) {
    let decoded = raw;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      // Malformed escape: keep the literal spelling.
    }
    const token = decoded.replace(/~1/g, "/").replace(/~0/g, "~");
    if (!isObject(node) || !Object.hasOwn(node, token)) return undefined;
    node = node[token];
  }
  return node;
};

/** Merge a single surviving union branch into the node that held it. */
const collapseUnion = (node: TSchema, key: "anyOf" | "oneOf"): TSchema => {
  const branches = node[key];
  if (!Array.isArray(branches)) return node;
  const kept = branches.filter((b) => !isNullBranch(b));
  const { [key]: _union, ...rest } = node;
  if (kept.length === 0) return rest;
  if (kept.length > 1) return { ...rest, [key]: kept };
  const only = kept[0];
  if (!isObject(only)) return rest;
  // The parent's own annotations (description) win over the branch's.
  return { ...only, ...rest };
};

const valuesNote = (values: ReadonlyArray<unknown>): string =>
  `Allowed values: ${values.map((v) => JSON.stringify(v)).join(", ")}.`;

const compact = (root: unknown): unknown => {
  let budget = MAX_NODES;
  const visit = (node: unknown, refPath: ReadonlyArray<string>): unknown => {
    // Primitives (a `type`, a `description`) and arrays (`anyOf`, `type`,
    // `prefixItems`) are never cut: only whole subschemas are, so an
    // over-budget schema stays valid.
    if (Array.isArray(node)) return node.map((n) => visit(n, refPath));
    if (!isObject(node)) return node;
    budget -= 1;
    if (budget < 0) return {};
    let src: TSchema = node;
    const ref = src.$ref;
    if (typeof ref === "string") {
      const { $ref: _ref, ...siblings } = src;
      const target = resolvePointer(root, ref);
      // A cycle or an unresolvable / external ref: accept anything there.
      const inlined =
        target === undefined || refPath.includes(ref)
          ? {}
          : visit(target, [...refPath, ref]);
      src = isObject(inlined) ? { ...inlined, ...siblings } : siblings;
    }
    let out: TSchema = {};
    for (const [key, value] of Object.entries(src)) {
      if (DROPPED_KEYWORDS.has(key)) continue;
      if (BOUND_KEYWORDS.has(key)) {
        if (typeof value === "number" && Math.abs(value) <= INT32_MAX) {
          out[key] = value;
        }
        continue;
      }
      if (DATA_KEYWORDS.has(key)) {
        out[key] = value;
        continue;
      }
      if (NAME_MAPS.has(key) && isObject(value)) {
        out[key] = Object.fromEntries(
          Object.entries(value).map(([name, sub]) => [
            name,
            visit(sub, refPath),
          ]),
        );
        continue;
      }
      out[key] = visit(value, refPath);
    }
    if (Array.isArray(out.type)) {
      const types = out.type.filter((t) => t !== "null");
      if (types.length === 1) out.type = types[0];
      else if (types.length === 0) delete out.type;
      else out.type = types;
    }
    out = collapseUnion(collapseUnion(out, "anyOf"), "oneOf");
    if (
      Array.isArray(out.enum) &&
      out.enum.some((v) => typeof v !== "string")
    ) {
      const values = out.enum.filter((v) => v !== null);
      const { enum: _enum, ...rest } = out;
      const note = valuesNote(values);
      out =
        typeof rest.description === "string"
          ? { ...rest, description: `${rest.description} ${note}` }
          : { ...rest, description: note };
    }
    return out;
  };
  // The root is already being inlined: `$ref: "#"` inside it is a cycle.
  return visit(root, ["#"]);
};

/** Drop every description below the top level (size fallback). */
const stripNestedDescriptions = (node: unknown, top: boolean): unknown => {
  if (Array.isArray(node)) {
    return node.map((n) => stripNestedDescriptions(n, false));
  }
  if (!isObject(node)) return node;
  const out: TSchema = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === "description" && !top) continue;
    if (DATA_KEYWORDS.has(key)) {
      out[key] = value;
    } else if (NAME_MAPS.has(key) && isObject(value)) {
      out[key] = Object.fromEntries(
        Object.entries(value).map(([name, sub]) => [
          name,
          stripNestedDescriptions(sub, false),
        ]),
      );
    } else {
      out[key] = stripNestedDescriptions(value, false);
    }
  }
  return out;
};

/** The Gemini-safe schema advertised for one tool's `parameters`. */
export const advertisedToolSchema = (parameters: unknown): unknown => {
  const out = compact(parameters);
  const shaped = isObject(out) ? out : { type: "object", properties: {} };
  if (JSON.stringify(shaped).length <= ADVERTISED_SCHEMA_MAX_BYTES) {
    return shaped;
  }
  return stripNestedDescriptions(shaped, true);
};
