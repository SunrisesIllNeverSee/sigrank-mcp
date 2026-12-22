/**
 * Argument checking for the MCP tools that publish or enroll. A misspelled property such as
 * `dryRun` must be refused, never ignored.
 */
import { suggest } from "./cli-args.mjs";

export function assertToolArgs(tool, args) {
  if (args === undefined || args === null) return;
  if (typeof args !== "object" || Array.isArray(args)) throw new Error(`${tool.name}: arguments must be an object.`);
  const properties = tool.inputSchema.properties;
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(properties, key))
      throw new Error(`${tool.name}: unknown argument "${key}"${suggest(key, Object.keys(properties))}. Nothing was sent.`);
    if (value === undefined) continue; // left out by an internal caller
    const { type, enum: values, minimum, maximum } = properties[key];
    if (typeof value !== type || (type === "number" && !Number.isFinite(value)))
      throw new Error(`${tool.name}: "${key}" must be a ${type}. Nothing was sent.`);
    if (values && !values.includes(value))
      throw new Error(`${tool.name}: invalid "${key}" "${value}" (expected ${values.join(", ")}). Nothing was sent.`);
    // an unset limit compares false
    if (value < minimum) throw new Error(`${tool.name}: "${key}" must be at least ${minimum}. Nothing was sent.`);
    if (value > maximum) throw new Error(`${tool.name}: "${key}" must be at most ${maximum}. Nothing was sent.`);
  }
}
