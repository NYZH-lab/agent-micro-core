import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { AgentDef, AgentDefSchema } from "./schema.js";

function unquote(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseScalar(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  if (/^-?\d+\.\d+$/.test(trimmed)) return Number.parseFloat(trimmed);
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(",").map((part) => unquote(part));
  }
  return unquote(trimmed);
}

/**
 * Minimal YAML-frontmatter parser for portable `agent.md` files (zero dependencies).
 * Supports scalar keys, inline arrays (`[a, b]`), block arrays (`- item`),
 * and block scalar strings (`key: |`).
 */
function parseSimpleYaml(yamlBlock: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const lines = yamlBlock.replace(/\r\n/g, "\n").split("\n");

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      i++;
      continue;
    }

    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) {
      i++;
      continue;
    }

    const key = line.slice(0, colonIdx).trim();
    const rest = line.slice(colonIdx + 1).trim();

    if (rest === "|" || rest === ">") {
      const blockLines: string[] = [];
      i++;
      while (i < lines.length) {
        const nextLine = lines[i] ?? "";
        if (nextLine.trim() === "" || /^\s+/.test(nextLine)) {
          blockLines.push(nextLine.replace(/^  /, ""));
          i++;
        } else {
          break;
        }
      }
      result[key] = blockLines.join(rest === ">" ? " " : "\n").trim();
      continue;
    }

    if (rest === "") {
      const items: unknown[] = [];
      i++;
      while (i < lines.length) {
        const nextLine = lines[i] ?? "";
        const nextTrimmed = nextLine.trim();
        if (nextTrimmed === "" || nextTrimmed.startsWith("#")) {
          i++;
          continue;
        }
        if (/^\s*-\s+/.test(nextLine)) {
          items.push(parseScalar(nextTrimmed.replace(/^-\s+/, "")));
          i++;
        } else {
          break;
        }
      }
      result[key] = items;
      continue;
    }

    result[key] = parseScalar(rest);
    i++;
  }

  return result;
}

/**
 * Parses a Markdown file with YAML frontmatter into a validated `AgentDef`.
 * The Markdown body becomes `instructions` unless explicitly set in frontmatter.
 */
export function parseAgentMarkdown(markdown: string, fallbackId?: string): AgentDef {
  const normalized = markdown.replace(/\r\n/g, "\n").trim();
  const match = normalized.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) {
    throw new Error("Invalid agent.md format: expected YAML frontmatter delimited by ---");
  }

  const frontmatter = parseSimpleYaml(match[1] ?? "");
  const body = (match[2] ?? "").trim();

  const candidate: Record<string, unknown> = {
    ...frontmatter,
  };
  if (!candidate.id && fallbackId) {
    candidate.id = fallbackId;
  }
  if (!candidate.instructions && body) {
    candidate.instructions = body;
  }

  return AgentDefSchema.parse(candidate);
}

/**
 * Loads and validates a single `.md` agent definition file.
 */
export async function loadAgentFile(filePath: string): Promise<AgentDef> {
  const raw = await readFile(filePath, "utf8");
  const fallbackId = path.basename(filePath, path.extname(filePath));
  return parseAgentMarkdown(raw, fallbackId);
}

/**
 * Loads all `.md` agent definitions from a directory (sorted by filename).
 */
export async function loadAgentsFromDir(dirPath: string): Promise<AgentDef[]> {
  const entries = (await readdir(dirPath)).filter((f) => f.endsWith(".md")).sort();
  const defs: AgentDef[] = [];
  for (const entry of entries) {
    defs.push(await loadAgentFile(path.join(dirPath, entry)));
  }
  return defs;
}
