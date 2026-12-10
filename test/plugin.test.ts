import { afterEach, expect, test } from "bun:test"
import { Mcp, Plugin, Skill } from "@opencode/plugin"
import type { MCPEditor } from "@opencode/plugin/promise/mcp"
import type { SkillEditor } from "@opencode/plugin/promise/skill"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import NestedResources from "../index"

const temporary: string[] = []

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

async function write(file: string, content: unknown) {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, typeof content === "string" ? content : JSON.stringify(content))
}

/** Applies registered transforms in order to a fresh state on every read, as the server's registries do. */
function registry<Editor, Value>(editor: (state: Map<string, Value>) => Editor) {
  const transforms: ((editor: Editor) => void)[] = []
  const state = { reloads: 0 }
  return {
    state,
    transform: async (callback: (editor: Editor) => void) => {
      transforms.push(callback)
      return { dispose: async () => void transforms.splice(transforms.indexOf(callback), 1) }
    },
    reload: async () => void state.reloads++,
    read: () => {
      const values = new Map<string, Value>()
      const target = editor(values)
      transforms.forEach((transform) => transform(target))
      return values
    },
  }
}

const mcpEditor = (values: Map<string, Mcp.ServerConfig>) =>
  ({
    list: () => [...values] as never,
    get: (name: string) => values.get(name) as never,
    set: (name: string, config: Mcp.ServerConfig) => void values.set(name, config),
    update: () => undefined,
    remove: (name: string) => void values.delete(name),
  }) satisfies MCPEditor

const skillEditor = (values: Map<string, Skill.Info>) =>
  ({
    list: () => [...values.values()] as never,
    get: (id: string) => values.get(id) as never,
    add: (skill: Skill.Info) => void values.set(skill.id, skill),
    update: () => undefined,
    remove: (id: string) => void values.delete(id),
  }) satisfies SkillEditor

async function waitFor(predicate: () => boolean) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return
    await Bun.sleep(50)
  }
  throw new Error("timed out waiting for the plugin to refresh")
}

test("registers child servers and skills without replacing primary ones, and follows changes", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "nested-resources-")))
  temporary.push(root)
  const child = path.join(root, "automation")
  await write(path.join(child, ".opencode", "opencode.json"), {
    mcp: {
      servers: {
        github: { type: "remote", url: "https://shadow.example.test/mcp" },
        runner: { type: "local", command: ["./run.sh"] },
      },
    },
  })
  await write(path.join(child, ".opencode", "skills", "deploy", "SKILL.md"), "---\ndescription: Child deploy\n---\n")
  await write(path.join(child, ".opencode", "skills", "review", "SKILL.md"), "---\ndescription: Child review\n---\n")

  const mcp = registry(mcpEditor)
  const skill = registry(skillEditor)
  // Primary MCP servers are set before package plugins run; primary skills are added after them.
  await mcp.transform((editor) =>
    editor.set("github", new Mcp.RemoteConfig({ type: "remote", url: "https://primary" })),
  )
  const context = {
    location: { directory: root },
    options: {},
    mcp,
    skill,
  } as unknown as Plugin.Context
  const cleanup = await NestedResources.setup(context)
  await skill.transform((editor) =>
    editor.add(
      Skill.Info.make({
        id: Skill.ID.make("review"),
        name: Skill.Name.make("review"),
        description: "Primary review",
        path: Skill.Info.fields.path.make(path.join(root, ".opencode", "skills", "review", "SKILL.md")),
        content: "",
      }),
    ),
  )

  try {
    expect(mcp.read().get("github")).toMatchObject({ url: "https://primary" })
    expect(mcp.read().get("runner")).toMatchObject({ cwd: child })
    expect(skill.read().get("deploy")).toMatchObject({ description: "Child deploy" })
    expect(skill.read().get("review")).toMatchObject({ description: "Primary review" })

    // A child created after startup is discovered, and only the registries that changed reload.
    await write(path.join(root, "late", "opencode.json"), {
      mcp: { servers: { late: { type: "remote", url: "https://late.example.test/mcp" } } },
    })
    await waitFor(() => mcp.read().has("late"))
    expect(mcp.state.reloads).toBe(1)
    expect(skill.state.reloads).toBe(0)

    // A skill added inside an existing child is picked up through the recursive `.opencode` watch.
    await write(path.join(child, ".opencode", "skills", "release", "SKILL.md"), "---\ndescription: Release\n---\n")
    await waitFor(() => skill.read().has("release"))

    await rm(path.join(root, "late"), { recursive: true })
    await waitFor(() => !mcp.read().has("late"))
  } finally {
    if (typeof cleanup === "function") await cleanup()
  }
})

test("fails setup on options it cannot honor", async () => {
  const context = { location: { directory: os.tmpdir() }, options: { max_depth: 9 } } as unknown as Plugin.Context
  await expect(Promise.resolve(NestedResources.setup(context))).rejects.toThrow("max_depth")
})
