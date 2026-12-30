import { readFile } from "node:fs/promises";
import path from "node:path";

const CHATGPT_URL = "https://chatgpt.com/backend-api/codex";
/** Settings that cannot change where a request goes or which account pays for it. */
const HARMLESS = /^(?:name|wire_api|supports_\w+|\w+_max_retries|\w+_timeout_ms)$/;

/**
 * Each model provider in a Codex home's `config.toml`, and whether it is OpenAI with the ChatGPT
 * login. Codex sends one without a `base_url` to OpenAI. Any setting not known to be harmless counts
 * against it: it could be a key, or headers, of another account. Empty when the file cannot be read.
 */
export async function readModelProviders(home: string): Promise<Map<string, boolean>> {
  const text = await readFile(path.join(home, "config.toml"), "utf8").catch(() => "");
  return modelProviders(text);
}

export function modelProviders(toml: string): Map<string, boolean> {
  const settings = new Map<string, Map<string, unknown>>();
  try {
    readToml(toml, ([table, name, ...rest], value) => {
      if (table !== "model_providers" || name === undefined) return;
      const entry = settings.get(name) ?? new Map<string, unknown>();
      settings.set(name, entry);
      if (rest.length > 0) entry.set(rest.join("."), value);
    });
  } catch {
    // The rest of the file could change what was read so far.
    return new Map();
  }
  return new Map([...settings].map(([name, entry]) => [name, usesChatgptLogin(entry)]));
}

const usesChatgptLogin = (entry: Map<string, unknown>) =>
  entry.get("requires_openai_auth") === true &&
  [...entry].every(
    ([key, value]) =>
      key === "requires_openai_auth" ||
      HARMLESS.test(key) ||
      (key === "base_url" && typeof value === "string" && value.replace(/\/+$/, "") === CHATGPT_URL),
  );

/** Strings come first, so that nothing inside one is taken for a table or a comment. */
const TOKEN =
  /(?<space>[ \t\r]+|#[^\n]*)|(?<long>"""(?:\\[^]|(?!""")[^])*"{3,5}|'''(?:(?!''')[^])*'{3,5})|(?<text>"(?:\\.|[^"\\\n])*")|(?<literal>'[^'\n]*')|(?<bare>[\w+:-]+)|(?<mark>[\n[\]{}=,.])/y;

interface Token {
  kind: "text" | "bare" | "mark" | "end";
  value: string;
}

function tokensOf(toml: string): Token[] {
  const tokens: Token[] = [];
  const source = toml.replace(/^\uFEFF/, "");
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < source.length) {
    const { space, long, text, literal, bare, mark } = TOKEN.exec(source)?.groups ?? {};
    if (space !== undefined) continue;
    // A long text is never one of the settings that count.
    if (long !== undefined) tokens.push({ kind: "text", value: "" });
    else if (text !== undefined) tokens.push({ kind: "text", value: unescape(text) });
    else if (literal !== undefined) tokens.push({ kind: "text", value: literal.slice(1, -1) });
    else if (bare !== undefined) tokens.push({ kind: "bare", value: bare });
    else if (mark !== undefined) tokens.push({ kind: "mark", value: mark });
    else throw new Error("Not TOML");
  }
  return tokens;
}

/** An escape that only TOML has leaves the text as written, with its quotes. */
function unescape(text: string): string {
  try {
    return JSON.parse(text) as string;
  } catch {
    return text;
  }
}

/**
 * Calls back with the full key of each table and setting. It knows only as much of TOML as finding
 * settings needs: values other than text, true and false come as null. Throws on anything unexpected.
 */
function readToml(toml: string, onSetting: (key: string[], value: unknown) => void): void {
  const tokens = tokensOf(toml);
  let next = 0;
  const peek = (): Token => tokens[next] ?? { kind: "end", value: "" };
  const is = (mark: string) => peek().kind === "mark" && peek().value === mark;
  const skip = (mark: string) => is(mark) && ++next > 0;
  const expect = (mark: string) => {
    if (!skip(mark)) throw new Error("Not TOML");
  };
  const readKey = (): string[] => {
    const key: string[] = [];
    do {
      const { kind, value } = peek();
      if (kind !== "text" && kind !== "bare") throw new Error("Not TOML");
      // It may be another way to write a name that counts.
      if (value.startsWith('"')) throw new Error("Unknown escape in a name");
      key.push(value);
      next++;
    } while (skip("."));
    return key;
  };
  const readSetting = (table: string[]) => {
    const key = [...table, ...readKey()];
    expect("=");
    readValue(key);
  };
  const readValue = (key: string[]) => {
    if (skip("{")) {
      onSetting(key, null);
      while (skip("\n") || skip(","));
      while (!skip("}")) {
        readSetting(key);
        while (skip("\n") || skip(","));
      }
      return;
    }
    if (skip("[")) {
      while (!skip("]")) if (!skip("\n") && !skip(",")) readValue([...key, ""]);
      return onSetting(key, null);
    }
    const { kind, value } = peek();
    if (kind !== "text" && kind !== "bare") throw new Error("Not TOML");
    next++;
    if (kind === "text") return onSetting(key, value);
    // A number or date can have dots and a space in it.
    while (peek().kind === "bare" || is(".")) next++;
    onSetting(key, value === "true" ? true : value === "false" ? false : null);
  };

  let table: string[] = [];
  while (peek().kind !== "end") {
    if (skip("\n")) continue;
    if (skip("[")) {
      const isList = skip("[");
      table = readKey();
      expect("]");
      if (isList) expect("]");
      onSetting(table, null);
    } else {
      readSetting(table);
    }
    if (peek().kind !== "end") expect("\n");
  }
}
