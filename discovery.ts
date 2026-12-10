import { readdir, realpath, stat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

/** Deepest discovery allowed, which bounds the directories scanned and watched on every change. */
export const MAX_DEPTH = 3

export const CONFIG_FILES = ["opencode.json", "opencode.jsonc"]

const IGNORED = new Set(["node_modules", ".git", ".venv", "venv", "__pycache__"])

export interface Options {
  readonly maxDepth: number
  readonly exclude: readonly string[]
}

/** Reads the plugin's options, rejecting values it cannot honor so a typo fails setup instead of scanning silently. */
export function parseOptions(input: Readonly<Record<string, unknown>>): Options {
  const depth = input.max_depth ?? 1
  if (typeof depth !== "number" || !Number.isInteger(depth) || depth < 0 || depth > MAX_DEPTH)
    throw new Error(`max_depth must be an integer from 0 to ${MAX_DEPTH}`)
  const exclude = input.exclude ?? []
  if (!Array.isArray(exclude) || !exclude.every((item) => typeof item === "string"))
    throw new Error("exclude must be a list of directory names or paths")
  return { maxDepth: depth, exclude }
}

export interface Source {
  /** Real path of the child directory that owns the resources. */
  readonly root: string
  /** Config files that exist, lowest precedence first: the child's own files, then its `.opencode` ones. */
  readonly files: readonly string[]
  /** The child's `.opencode` directory, when present. */
  readonly project?: string
}

export interface Discovery {
  /** Children with an `opencode.json[c]` or `.opencode`, shallowest first and sorted by name. */
  readonly sources: readonly Source[]
  /** Every directory scanned, the root included, where a new source can appear. */
  readonly directories: readonly string[]
}

export interface Environment {
  readonly home: string
  /** Configuration directories that already load as primary sources. */
  readonly configs: readonly string[]
}

export function defaultEnvironment(): Environment {
  const home = os.homedir()
  return { home, configs: [path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), "opencode")] }
}

const fold = (value: string) => (process.platform === "win32" ? value.toLowerCase() : value)

export function contains(parent: string, child: string) {
  const relative = path.relative(fold(parent), fold(child))
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
}

/** Entries without a separator match a directory name at any depth; others match a path and everything under it. */
function excluder(root: string, exclude: readonly string[]) {
  const items = exclude.flatMap((item) => {
    const normalized = path.normalize(item).replace(/[\\/]+$/, "")
    return normalized === "" || normalized === "." ? [] : [normalized]
  })
  return (name: string, directory: string) =>
    items.some((item) =>
      path.isAbsolute(item)
        ? contains(item, directory)
        : item.includes(path.sep)
          ? contains(path.join(root, item), directory)
          : fold(item) === fold(name),
    )
}

const real = (target: string) => realpath(target).catch(() => undefined)

const isDirectory = (target: string) =>
  stat(target).then(
    (info) => info.isDirectory(),
    () => false,
  )

const isFile = (target: string) =>
  stat(target).then(
    (info) => info.isFile(),
    () => false,
  )

/**
 * Finds child directories of `directory` that carry their own MCP servers and skills. Traversal skips hidden and
 * dependency directories, never follows a symlink out of the directory it was found in, and finds nothing from the
 * home directory, the filesystem root, or a configuration directory.
 */
export async function discover(
  directory: string,
  options: Options,
  environment: Environment = defaultEnvironment(),
): Promise<Discovery> {
  const root = await real(directory)
  if (!root || options.maxDepth === 0 || path.dirname(root) === root) return { sources: [], directories: [] }
  const home = (await real(environment.home)) ?? environment.home
  const configs = await Promise.all(environment.configs.map(async (item) => (await real(item)) ?? item))
  if (fold(root) === fold(home) || configs.some((config) => contains(config, root)))
    return { sources: [], directories: [] }

  const excluded = excluder(root, options.exclude)
  const skip = new Set(configs.map(fold))
  const seen = new Set([fold(root)])
  const sources: Source[] = []
  const directories = [root]

  for (let depth = 1, level = [root]; depth <= options.maxDepth && level.length > 0; depth++) {
    const children: string[] = []
    for (const parent of level) {
      const entries = await readdir(parent).catch(() => [] as string[])
      for (const entry of entries.toSorted()) {
        if (entry.startsWith(".") || IGNORED.has(entry)) continue
        const candidate = path.join(parent, entry)
        if (excluded(entry, candidate) || !(await isDirectory(candidate))) continue
        const resolved = await real(candidate)
        // A directory symlink may not escape the directory it was found in, and one real directory loads once.
        if (!resolved || !contains(parent, resolved) || excluded(path.basename(resolved), resolved)) continue
        const key = fold(resolved)
        if (seen.has(key) || skip.has(key)) continue
        seen.add(key)
        children.push(resolved)
      }
    }
    for (const child of children) {
      directories.push(child)
      const project = path.join(child, ".opencode")
      const hasProject = await isDirectory(project)
      const candidates = [
        ...CONFIG_FILES.map((name) => path.join(child, name)),
        ...(hasProject ? CONFIG_FILES.map((name) => path.join(project, name)) : []),
      ]
      const files = (await Promise.all(candidates.map(async (file) => ((await isFile(file)) ? [file] : [])))).flat()
      if (hasProject || files.length > 0) sources.push({ root: child, files, ...(hasProject ? { project } : {}) })
    }
    level = children
  }
  return { sources, directories }
}
