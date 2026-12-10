import { Plugin } from "@opencode/plugin"
import { watch, type FSWatcher } from "node:fs"
import { isDeepStrictEqual } from "node:util"
import { CONFIG_FILES, defaultEnvironment, discover, parseOptions, type Environment, type Options } from "./discovery"
import { load } from "./resources"

const DEBOUNCE_MS = 100

/** Discovers child sources and loads their resources, with the directories to watch for changes to either. */
export async function resolve(directory: string, options: Options, environment: Environment) {
  const discovery = await discover(directory, options, environment)
  const resources = await load(discovery.sources, environment.home)
  return {
    ...resources,
    watches: [
      // Scanned directories only gain or lose children and config files, so their immediate entries are enough.
      ...discovery.directories.map((path) => ({ path, recursive: false })),
      ...resources.directories.map((path) => ({ path, recursive: true })),
    ],
  }
}

/** Whether a change to an immediate entry of a scanned directory can add, remove, or edit a source. */
const relevant = (name: string | null) =>
  name === null || name === ".opencode" || CONFIG_FILES.includes(name) || !name.startsWith(".")

export default Plugin.define({
  id: "opencode.nested-resources",
  async setup(ctx) {
    const options = parseOptions(ctx.options)
    const environment = defaultEnvironment()
    let current = await resolve(ctx.location.directory, options, environment)

    // Primary MCP servers are already set when this runs, so a child never replaces one. Primary skills are added
    // after it and replace any child skill with the same ID.
    await ctx.mcp.transform((editor) => {
      for (const [name, config] of current.servers) if (!editor.get(name)) editor.set(name, config)
    })
    await ctx.skill.transform((editor) => {
      for (const skill of current.skills.values()) if (!editor.get(skill.id)) editor.add(skill)
    })

    const watchers = new Map<string, FSWatcher>()
    let timer: ReturnType<typeof setTimeout> | undefined
    let pending = Promise.resolve()
    let closed = false

    const sync = (watches: typeof current.watches) => {
      const wanted = new Map(watches.map((item) => [`${item.recursive}:${item.path}`, item]))
      for (const [key, watcher] of watchers) {
        if (wanted.has(key)) continue
        watcher.close()
        watchers.delete(key)
      }
      for (const [key, item] of wanted) {
        if (watchers.has(key)) continue
        try {
          const watcher = watch(item.path, { recursive: item.recursive }, (_, name) => {
            if (item.recursive || relevant(name === null ? null : String(name))) schedule()
          })
          // A directory removed while watched errors once; the next refresh drops or replaces its watch.
          watcher.on("error", () => {
            watcher.close()
            watchers.delete(key)
            schedule()
          })
          watchers.set(key, watcher)
        } catch {
          // A directory that disappeared before its watch started is picked up again by its parent's watch.
        }
      }
    }

    const refresh = async () => {
      const next = await resolve(ctx.location.directory, options, environment)
      if (closed) return
      sync(next.watches)
      const servers = !isDeepStrictEqual(current.servers, next.servers)
      const skills = !isDeepStrictEqual(current.skills, next.skills)
      current = next
      if (servers) await ctx.mcp.reload()
      if (skills) await ctx.skill.reload()
    }

    const schedule = () => {
      if (closed) return
      clearTimeout(timer)
      timer = setTimeout(() => {
        // Refreshes run one at a time, and a failed one leaves the last loaded resources in place.
        pending = pending.then(refresh).catch(() => undefined)
      }, DEBOUNCE_MS)
    }

    sync(current.watches)

    return async () => {
      closed = true
      clearTimeout(timer)
      for (const watcher of watchers.values()) watcher.close()
      watchers.clear()
      await pending
    }
  },
})
