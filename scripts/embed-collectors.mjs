// Paseo evaluates plugin code from memory, so the plugin cannot find its own files at run time.
// This embeds the collectors as strings that the plugin writes to its data directory.
import { readFileSync, writeFileSync } from "node:fs";
const read = (name) => new URL(`../server/${name}`, import.meta.url);
for (const [name, constant] of [["relay", "RELAY_SOURCE"], ["pi-extension", "PI_EXTENSION_SOURCE"], ["claude-mod", "CLAUDE_MOD_SOURCE"]]) {
  const source = readFileSync(read(`${name}.mjs`), "utf8");
  writeFileSync(
    read(`${name}-source.ts`),
    `// Generated from ${name}.mjs by \`npm run build:collectors\`. Do not edit.\nexport const ${constant} = ${JSON.stringify(source)};\n`,
  );
}
