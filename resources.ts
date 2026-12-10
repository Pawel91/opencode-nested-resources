import { Mcp, Skill } from "@opencode/plugin"
import matter from "gray-matter"
import { parse, type ParseError } from "jsonc-parser"
import { readdir, readFile, stat } from "node:fs/promises"
import path from "node:path"
import type { Source } from "./discovery"

export interface Resources {
  /** Servers by name; the first source to define a name keeps it. */
  readonly servers: ReadonlyMap<string, Mcp.ServerConfig>
  /** Skills by ID; the first source to define an ID keeps it. */
  readonly skills: ReadonlyMap<string, Skill.Info>
  /** Directories whose contents feed the resources: each `.opencode` and every skill directory. */
  readonly directories: readonly string[]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const expandHome = (value: string, home: string) =>
  value === "~" ? home : value.startsWith("~/") || value.startsWith("~\\") ? path.join(home, value.slice(2)) : value

/** `{env:VAR}` and `{file:path}` substitute as in primary config; missing values substitute empty. */
async function substitute(text: string, file: string, home: string) {
  const env = (escape: boolean) =>
    text.replace(/\{env:([^}]+)\}/g, (_, name: string) => {
      const value = process.env[name] || ""
      return escape ? JSON.stringify(value).slice(1, -1) : value
    })
  const raw = env(false)
  const substituted = parses(raw) ? raw : env(true)
  let out = ""
  let cursor = 0
  for (const match of substituted.matchAll(/\{file:[^}]+\}/g)) {
    const lineStart = substituted.lastIndexOf("\n", match.index - 1) + 1
    if (substituted.slice(lineStart, match.index).trimStart().startsWith("//")) continue
    const target = path.resolve(path.dirname(file), expandHome(match[0].slice("{file:".length, -1), home))
    const content = await readFile(target, "utf8").catch(() => "")
    out += substituted.slice(cursor, match.index) + JSON.stringify(content.trim()).slice(1, -1)
    cursor = match.index + match[0].length
  }
  return out + substituted.slice(cursor)
}

function parses(text: string) {
  const errors: ParseError[] = []
  parse(text, errors, { allowTrailingComma: true })
  return errors.length === 0
}

async function readConfig(file: string, home: string) {
  const text = await readFile(file, "utf8").catch(() => undefined)
  if (text === undefined) return undefined
  const errors: ParseError[] = []
  const value: unknown = parse(await substitute(text, file, home), errors, { allowTrailingComma: true })
  return errors.length === 0 && isRecord(value) ? value : undefined
}

// Raw JSON goes to the schema constructors as is; they validate it and throw on anything malformed.
type LocalInput = ConstructorParameters<typeof Mcp.LocalConfig>[0]
type RemoteInput = ConstructorParameters<typeof Mcp.RemoteConfig>[0]

/** Builds a validated server, running a local one in the child directory unless it names another `cwd`. */
function server(raw: unknown, root: string, home: string, timeout: Record<string, unknown>) {
  if (!isRecord(raw)) return undefined
  const merged = { ...raw, timeout: { ...timeout, ...(isRecord(raw.timeout) ? raw.timeout : {}) } }
  try {
    if (raw.type === "local") {
      const cwd = typeof raw.cwd === "string" ? expandHome(raw.cwd, home) : "."
      return new Mcp.LocalConfig({ ...merged, cwd: path.resolve(root, cwd) } as unknown as LocalInput)
    }
    if (raw.type === "remote") return new Mcp.RemoteConfig(merged as unknown as RemoteInput)
  } catch {
    // An invalid server is skipped like an invalid primary config entry, leaving the others usable.
  }
  return undefined
}

const SKILL_SCAN_DEPTH = 6

/** Finds skill files the way primary skill directories are scanned. */
async function scanSkills(directory: string) {
  const files: string[] = []
  const queue = [{ directory, depth: 0 }]
  for (const item of queue) {
    const names = await readdir(item.directory).catch(() => [] as string[])
    const children = await Promise.all(
      names
        .filter((name) => !name.startsWith(".") && name !== "node_modules")
        .map(async (name) => {
          const target = path.join(item.directory, name)
          const info = await stat(target).catch(() => undefined)
          return { name, target, file: info?.isFile() ?? false, directory: info?.isDirectory() ?? false }
        }),
    )
    const skill = children.find((child) => child.file && child.name === "SKILL.md")
    if (skill) {
      files.push(skill.target)
      continue
    }
    if (item.depth === 0)
      files.push(...children.filter((child) => child.file && child.name.endsWith(".md")).map((child) => child.target))
    if (item.depth < SKILL_SCAN_DEPTH)
      queue.push(
        ...children
          .filter((child) => child.directory)
          .map((child) => ({ directory: child.target, depth: item.depth + 1 })),
      )
  }
  return files.toSorted()
}

const booleanValue = (value: unknown) => {
  if (typeof value === "boolean") return value
  if (typeof value === "number") return value === 1 ? true : value === 0 ? false : undefined
  if (typeof value !== "string") return undefined
  const normalized = value.trim().toLowerCase()
  if (["true", "yes", "on", "1"].includes(normalized)) return true
  if (["false", "no", "off", "0"].includes(normalized)) return false
  return undefined
}

/** Parses a skill file with the same ID, name, and autoinvoke rules as primary skills. */
export function parseSkill(directory: string, file: string, content: string): Skill.Info | undefined {
  let markdown: matter.GrayMatterFile<string>
  try {
    markdown = matter(content)
  } catch {
    return undefined
  }
  const data: Record<string, unknown> = markdown.data
  if (data.name !== undefined && typeof data.name !== "string") return undefined
  if (data.description !== undefined && typeof data.description !== "string") return undefined
  const id =
    path.dirname(file) === directory && path.basename(file) !== "SKILL.md"
      ? path.basename(file, ".md")
      : path.basename(path.dirname(file))
  const metadata = isRecord(data.metadata) ? booleanValue(data.metadata["opencode/autoinvoke"]) : undefined
  const autoinvoke = metadata ?? (booleanValue(data["disable-model-invocation"]) ? false : undefined)
  return Skill.Info.make({
    id: Skill.ID.make(id),
    name: Skill.Name.make(data.name ?? id),
    ...(data.description === undefined ? {} : { description: data.description }),
    ...(autoinvoke === undefined ? {} : { autoinvoke }),
    path: Skill.Info.fields.path.make(file),
    content: markdown.content,
  })
}

/** Loads each source's servers and skills. Within a source later files win; across sources the first one wins. */
export async function load(sources: readonly Source[], home: string): Promise<Resources> {
  const servers = new Map<string, Mcp.ServerConfig>()
  const skills = new Map<string, Skill.Info>()
  const directories: string[] = []
  for (const source of sources) {
    const configs = (await Promise.all(source.files.map((file) => readConfig(file, home)))).filter(
      (config) => config !== undefined,
    )
    const mcp = configs.map((config) => (isRecord(config.mcp) ? config.mcp : {}))
    // A child's timeout defaults apply only to that child's servers.
    const timeout = Object.assign({}, ...mcp.map((item) => (isRecord(item.timeout) ? item.timeout : {})))
    const raw = Object.assign({}, ...mcp.map((item) => (isRecord(item.servers) ? item.servers : {})))
    for (const [name, value] of Object.entries(raw)) {
      if (servers.has(name)) continue
      const config = server(value, source.root, home, timeout)
      if (config) servers.set(name, config)
    }

    const skillDirectories = [
      ...(source.project ? [path.join(source.project, "skill"), path.join(source.project, "skills")] : []),
      ...configs.flatMap((config) =>
        Array.isArray(config.skills)
          ? config.skills.flatMap((item) =>
              // Remote skill indexes stay a primary-config feature.
              typeof item === "string" && !/^https?:\/\//.test(item)
                ? [path.resolve(source.root, expandHome(item, home))]
                : [],
            )
          : [],
      ),
    ]
    if (source.project) directories.push(source.project)
    for (const directory of [...new Set(skillDirectories)]) {
      directories.push(directory)
      for (const file of await scanSkills(directory)) {
        const content = await readFile(file, "utf8").catch(() => undefined)
        const skill = content === undefined ? undefined : parseSkill(directory, file, content)
        if (skill && !skills.has(skill.id)) skills.set(skill.id, skill)
      }
    }
  }
  return { servers, skills, directories: [...new Set(directories)] }
}
