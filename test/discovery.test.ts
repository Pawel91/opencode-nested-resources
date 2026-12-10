import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { discover, parseOptions, type Environment } from "../discovery"

const temporary: string[] = []

async function workspace() {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "nested-resources-")))
  temporary.push(directory)
  return directory
}

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

async function write(file: string, value: unknown = {}) {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify(value))
}

const environment = (root: string): Environment => ({
  home: path.join(root, "home"),
  configs: [path.join(root, "global")],
})

const roots = (result: Awaited<ReturnType<typeof discover>>) => result.sources.map((source) => source.root)

describe("parseOptions", () => {
  test("defaults to immediate children and rejects values it cannot honor", () => {
    expect(parseOptions({})).toEqual({ maxDepth: 1, exclude: [] })
    expect(parseOptions({ max_depth: 3, exclude: ["vendor"] })).toEqual({ maxDepth: 3, exclude: ["vendor"] })
    expect(() => parseOptions({ max_depth: 4 })).toThrow("max_depth")
    expect(() => parseOptions({ max_depth: 1.5 })).toThrow("max_depth")
    expect(() => parseOptions({ exclude: "vendor" })).toThrow("exclude")
  })
})

describe("discover", () => {
  test("finds both config layouts in immediate children, shallowest first and sorted by name", async () => {
    const root = await workspace()
    await write(path.join(root, "b-direct", "opencode.jsonc"))
    await mkdir(path.join(root, "a-project", ".opencode"), { recursive: true })
    await write(path.join(root, "a-project", ".opencode", "opencode.json"))
    await write(path.join(root, "a-project", "opencode.json"))
    await write(path.join(root, "c-empty", "README.md"))
    await write(path.join(root, "b-direct", "deep", "opencode.json"))
    await write(path.join(root, ".hidden", "opencode.json"))
    await write(path.join(root, "node_modules", "pkg", "opencode.json"))

    const result = await discover(root, parseOptions({}), environment(root))
    expect(result.sources).toEqual([
      {
        root: path.join(root, "a-project"),
        files: [
          path.join(root, "a-project", "opencode.json"),
          path.join(root, "a-project", ".opencode", "opencode.json"),
        ],
        project: path.join(root, "a-project", ".opencode"),
      },
      { root: path.join(root, "b-direct"), files: [path.join(root, "b-direct", "opencode.jsonc")] },
    ])
    // Directories without config are still watched, since one may gain config later.
    expect(result.directories).toEqual([
      root,
      path.join(root, "a-project"),
      path.join(root, "b-direct"),
      path.join(root, "c-empty"),
    ])

    expect(roots(await discover(root, parseOptions({ max_depth: 2 }), environment(root)))).toEqual([
      path.join(root, "a-project"),
      path.join(root, "b-direct"),
      path.join(root, "b-direct", "deep"),
    ])
    expect(await discover(root, parseOptions({ max_depth: 0 }), environment(root))).toEqual({
      sources: [],
      directories: [],
    })
  })

  test("excludes names at any depth and paths with their subtree, with or without a trailing separator", async () => {
    const root = await workspace()
    for (const child of ["vendor", "tools", "apps/web", "apps/api", "apps/vendor"])
      await write(path.join(root, child, "opencode.json"))

    const result = await discover(
      root,
      parseOptions({ max_depth: 2, exclude: ["vendor", `tools${path.sep}`, path.join("apps", "web")] }),
      environment(root),
    )
    // `apps` itself holds no config, so only `apps/api` is a source.
    expect(roots(result)).toEqual([path.join(root, "apps", "api")])
    expect(
      roots(await discover(root, parseOptions({ exclude: [path.join(root, "apps")] }), environment(root))),
    ).toEqual([path.join(root, "tools"), path.join(root, "vendor")])
  })

  test("never follows a symlink out of its directory and loads an aliased directory once", async () => {
    const root = await workspace()
    const outside = await workspace()
    await write(path.join(root, "child", "opencode.json"))
    await write(path.join(outside, "opencode.json"))
    await symlink(outside, path.join(root, "escape"))
    await symlink(path.join(root, "child"), path.join(root, "alias"))

    expect(roots(await discover(root, parseOptions({}), environment(root)))).toEqual([path.join(root, "child")])
  })

  test("finds nothing from the home directory, the filesystem root, or a configuration directory", async () => {
    const root = await workspace()
    await write(path.join(root, "home", "repo", "opencode.json"))
    await write(path.join(root, "global", "project", "opencode.json"))
    await write(path.join(root, "global", "opencode.json"))
    await write(path.join(root, "app", "opencode.json"))

    expect(roots(await discover(path.join(root, "home"), parseOptions({}), environment(root)))).toEqual([])
    expect(roots(await discover(path.join(root, "global"), parseOptions({}), environment(root)))).toEqual([])
    expect(roots(await discover(path.parse(root).root, parseOptions({}), environment(root)))).toEqual([])
    // The configuration directory is never a source of its parent either.
    expect(roots(await discover(root, parseOptions({}), environment(root)))).toEqual([path.join(root, "app")])
  })
})
