# OpenCode nested resources

A community OpenCode plugin, not maintained by the OpenCode team, that loads MCP servers and skills from child directories of the workspace, so one session started in a folder of sibling repositories can use each repository's own servers and skills.

```text
workspace/
├── product/
├── automation/
│   └── .opencode/
│       ├── opencode.jsonc
│       └── skills/
└── shared-library/
    └── opencode.json
```

Started in `workspace/`, OpenCode keeps one Location, Project, and Session. The plugin adds the MCP servers and skills that `automation/` and `shared-library/` define; nothing else from those directories is loaded.

## Install

Install directly from Git:

```sh
opencode plugin add 'git+https://github.com/Pawel91/opencode-nested-resources.git'
```

To use a local clone instead, add its directory to `plugins` in the project's `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/path/to/opencode-nested-resources"],
}
```

The plugin exports `index.ts` directly. There is no build step or installation hook.

## Options

| Option      | Default | Meaning                                                                                                                                                                                                  |
| ----------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `max_depth` | `1`     | How many directory levels below the workspace to search, from `0` (off) to `3`.                                                                                                                          |
| `exclude`   | `[]`    | Directories to skip. A bare name such as `vendor` skips every directory with that name; a path containing a separator, relative to the workspace or absolute, skips that directory and everything below. |

Any other value fails plugin setup with a message naming the option.

## What a child directory supplies

A child directory is a source when it has `opencode.json`, `opencode.jsonc`, or a `.opencode` directory. From each source the plugin reads:

- `mcp.servers` and `mcp.timeout` from `opencode.json(c)` and `.opencode/opencode.json(c)`. `.opencode` files win over the child's own files, and later files win over earlier ones.
- Skills from `.opencode/skills/` and `.opencode/skill/`, and from local paths in the `skills` list. Skill files follow the same layout and frontmatter rules as primary skills.

Within these files, `{env:VAR}` and `{file:path}` substitute as they do in primary config. Paths resolve against the child directory: a relative `cwd` or `skills` entry is relative to the child, and a local server without `cwd` runs in the child directory. A child's `mcp.timeout` applies only to that child's servers. Remote skill index URLs, invalid servers, and every other setting (models, agents, commands, plugins, permissions, instructions) are ignored.

The MCP `roots/list` request still answers with the workspace directory, not the child's, because a plugin cannot set it per server.

## Precedence

- Primary configuration always wins: a child never replaces an MCP server or skill with a name the workspace, global, or managed configuration defines.
- Between children, the first source to define a name keeps it. Sources are ordered shallowest first, then by directory name.

## Where it looks

Discovery skips hidden directories and `node_modules`, `.git`, `.venv`, `venv`, and `__pycache__`. It never follows a directory symlink out of the directory it was found in, and loads a directory reached through several links once. It finds nothing when the workspace is the home directory, the filesystem root, or inside the OpenCode configuration directory, and never treats that configuration directory as a child.

## Live updates

The plugin watches every scanned directory for config files or child directories appearing and disappearing, and watches each `.opencode` and skill directory recursively. Changes are picked up within a fraction of a second; MCP servers and skills reload only when their resolved definitions change.

## Remove

```sh
opencode plugin remove 'git+https://github.com/Pawel91/opencode-nested-resources.git'
```

## Development

```sh
bun install
bun test
bun run typecheck
```
