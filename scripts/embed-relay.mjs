// Paseo evaluates plugin code from memory, so the plugin cannot find its own files at run time.
// This embeds the relay as a string that the plugin writes to its data directory.
import { readFileSync, writeFileSync } from "node:fs";
const read = (name) => new URL(`../server/${name}`, import.meta.url);
const source = readFileSync(read("relay.mjs"), "utf8");
writeFileSync(
  read("relay-source.ts"),
  `// Generated from relay.mjs by \`npm run build:relay\`. Do not edit.\nexport const RELAY_SOURCE = ${JSON.stringify(source)};\n`,
);
