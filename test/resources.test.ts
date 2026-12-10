import { afterEach, describe, expect, test } from "bun:test"
import { Mcp } from "@opencode/plugin"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { discover, parseOptions } from "../discovery"
import { load, parseSkill } from "../resources"

const temporary: string[] = []

async function workspace() {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "nested-resources-")))
  temporary.push(directory)
  return directory
}

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

async function write(file: string, content: unknown) {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, typeof content === "string" ? content : JSON.stringify(content))
}

const skill = (description: string) => `---\ndescription: ${description}\n---\nBody of ${description}\n`

async function loadWorkspace(root: string, options: Record<string, unknown> = {}) {
  const environment = { home: path.join(root, "home"), configs: [path.join(root, "global")] }
  return load((await discover(root, parseOptions(options), environment)).sources, environment.home)
}

describe("load", () => {
  test("runs local servers in the child directory and scopes a child's timeout defaults to its servers", async () => {
    const root = await workspace()
    const child = path.join(root, "automation")
    await write(
      path.join(child, ".opencode", "opencode.jsonc"),
      `{
        // JSONC with comments and trailing commas, like primary config.
        "mcp": {
          "timeout": { "startup": 5000 },
          "servers": {
            "runner": { "type": "local", "command": ["./run.sh"], },
            "tools": { "type": "local", "command": ["tools"], "cwd": "bin", "timeout": { "startup": 1 } },
            "home": { "type": "local", "command": ["x"], "cwd": "~/elsewhere" },
            "api": { "type": "remote", "url": "https://api.example.test/mcp", "headers": { "token": "{env:NESTED_TOKEN}" } },
            "broken": { "type": "local", "command": "not-a-list" },
          },
        },
      }`,
    )
    await write(path.join(root, "other", "opencode.json"), {
      mcp: { servers: { other: { type: "remote", url: "https://other.example.test/mcp" } } },
    })
    process.env.NESTED_TOKEN = "secret"
    const resources = await loadWorkspace(root)
    delete process.env.NESTED_TOKEN

    expect([...resources.servers.keys()]).toEqual(["runner", "tools", "home", "api", "other"])
    expect(resources.servers.get("runner")).toBeInstanceOf(Mcp.LocalConfig)
    expect(resources.servers.get("runner")).toMatchObject({ cwd: child, timeout: { startup: 5000 } })
    expect(resources.servers.get("tools")).toMatchObject({ cwd: path.join(child, "bin"), timeout: { startup: 1 } })
    expect(resources.servers.get("home")).toMatchObject({ cwd: path.join(root, "home", "elsewhere") })
    expect(resources.servers.get("api")).toMatchObject({ headers: { token: "secret" }, timeout: { startup: 5000 } })
    expect(resources.servers.get("other")).not.toHaveProperty("timeout.startup")
  })

  test("later files win within a child, and the first child wins a name across children", async () => {
    const root = await workspace()
    const server = (url: string) => ({ mcp: { servers: { shared: { type: "remote", url } } } })
    await write(path.join(root, "a", "opencode.json"), server("https://a-direct.example.test"))
    await write(path.join(root, "a", ".opencode", "opencode.json"), server("https://a-project.example.test"))
    await write(path.join(root, "b", "opencode.json"), server("https://b.example.test"))
    await write(path.join(root, "a", ".opencode", "skills", "review", "SKILL.md"), skill("A review"))
    await write(path.join(root, "b", ".opencode", "skills", "review", "SKILL.md"), skill("B review"))

    const resources = await loadWorkspace(root)
    expect(resources.servers.get("shared")).toMatchObject({ url: "https://a-project.example.test" })
    expect(resources.skills.get("review")).toMatchObject({ description: "A review" })
  })

  test("loads conventional and configured skill directories relative to the child", async () => {
    const root = await workspace()
    const child = path.join(root, "automation")
    await write(path.join(child, ".opencode", "opencode.json"), {
      skills: ["./custom-skills", "https://skills.example.test/index.json"],
    })
    await write(path.join(child, ".opencode", "skills", "deploy", "SKILL.md"), skill("Deploys"))
    await write(path.join(child, ".opencode", "skill", "legacy", "SKILL.md"), skill("Legacy layout"))
    await write(path.join(child, "custom-skills", "configured", "SKILL.md"), skill("Configured"))
    await write(path.join(child, "custom-skills", "flat.md"), skill("Flat file"))

    const resources = await loadWorkspace(root)
    expect([...resources.skills.keys()].toSorted()).toEqual(["configured", "deploy", "flat", "legacy"])
    expect(resources.skills.get("deploy")).toMatchObject({
      name: "deploy",
      path: path.join(child, ".opencode", "skills", "deploy", "SKILL.md"),
      content: "Body of Deploys\n",
    })
    expect(resources.directories).toEqual([
      path.join(child, ".opencode"),
      path.join(child, ".opencode", "skill"),
      path.join(child, ".opencode", "skills"),
      path.join(child, "custom-skills"),
    ])
  })
})

describe("parseSkill", () => {
  test("follows primary skill rules for ids, names, and autoinvoke", () => {
    const directory = "/skills"
    expect(parseSkill(directory, "/skills/review/SKILL.md", "---\nname: Code Review\n---\nBody")).toMatchObject({
      id: "review",
      name: "Code Review",
      content: "Body",
    })
    expect(parseSkill(directory, "/skills/flat.md", "---\ndescription: d\n---\n")).toMatchObject({ id: "flat" })
    expect(parseSkill(directory, "/skills/a/SKILL.md", "---\ndisable-model-invocation: yes\n---\n")).toMatchObject({
      autoinvoke: false,
    })
    expect(
      parseSkill(
        directory,
        "/skills/a/SKILL.md",
        "---\ndisable-model-invocation: true\nmetadata:\n  opencode/autoinvoke: true\n---\n",
      ),
    ).toMatchObject({ autoinvoke: true })
    expect(parseSkill(directory, "/skills/a/SKILL.md", "---\nname: [1, 2]\n---\n")).toBeUndefined()
    expect(parseSkill(directory, "/skills/a/SKILL.md", "---\nname: : :\n---\n")).toBeUndefined()
  })
})
