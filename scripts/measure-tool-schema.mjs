// Prompt-cost readout for the model-facing tools (schemas.ts), measured
// the way Pi estimates a request (pi-ai estimate.js: chars / 3.5, tool schemas
// = JSON.stringify(tool) / 3.5). Pi declares { name, description, parameters }
// per tool on every provider request, so that object is what this prints.
// With the codemode extension on, Pi appends one line to a declared tool's
// description ("Codemode: `tools.<name>(args)` resolves to `{ ...output keys }`")
// — included here, because that is what the model is sent.
//
//   npm run build && node scripts/measure-tool-schema.mjs
//
// Sibling of measure-imports.mjs (startup cost): same idea for prompt cost.
// The ceilings test/schemas.test.ts pins are derived from these numbers.
const CHARS_PER_TOKEN = 3.5;
const tokens = (text) => Math.ceil(text.length / CHARS_PER_TOKEN);

const { harnessListTool, harnessMutateTool, modelProfileTool } = await import("../dist/schemas.js");
const stub = async () => ({ content: [], details: undefined });

/** Pi's codemode suffix for a tool with an outputSchema (plain required keys only). */
const codemodeSuffix = (tool) =>
  `\n\nCodemode: \`tools.${tool.name}(args)\` resolves to \`{ ${Object.keys(tool.outputSchema?.properties ?? {}).join(", ")} }\`.`;

let total = 0;
for (const tool of [harnessMutateTool(stub), harnessListTool(stub), modelProfileTool(stub)]) {
  const description = `${tool.description.trim()}${codemodeSuffix(tool)}`;
  const declared = { name: tool.name, description, parameters: tool.parameters };
  const all = tokens(JSON.stringify(declared));
  const descriptionTokens = tokens(JSON.stringify(description));
  const parameters = tokens(JSON.stringify(tool.parameters));
  // Human-readable share of the parameters: every `description` string in the
  // schema. The rest is structural JSON (types, enums, required, caps).
  let described = 0;
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (typeof node.description === "string") described += node.description.length;
    for (const value of Object.values(node)) walk(value);
  };
  walk(tool.parameters);
  const fieldDescriptions = tokens("x".repeat(described));
  total += all;
  console.log(
    `${tool.name}: ${all} tokens = description ${descriptionTokens} (incl. codemode suffix) + ` +
      `parameters ${parameters} (field descriptions ${fieldDescriptions}, structure ${parameters - fieldDescriptions})`,
  );
}
console.log(`total declared: ${total} tokens`);
