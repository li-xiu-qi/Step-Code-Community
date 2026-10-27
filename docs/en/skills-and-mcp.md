<p align="center">
  <a href="./README.md">English</a> |
  <a href="../zh/skills-and-mcp.md">简体中文</a>
</p>

# Skills, plugins and MCP

This page covers three ways to extend step-code: skills (SKILL.md), plugins, and external MCP servers.

## Skills

A skill is a Markdown file with YAML frontmatter that packages a reusable workflow or convention (for example "commit message format" or "PR review process"). Skills use lazy loading: the system prompt carries only a listing of names plus descriptions (with an 8000-character budget to prevent bloat), and the body is injected into the context only when the model decides it is needed and activates the skill through the `skill` tool. You can also activate one manually with `/skill <name> [args]`.

### Writing a skill

Create `<skill-name>/SKILL.md` under a skill directory:

```markdown
---
name: commit-message
description: Generate a commit message following the Conventional Commits spec
when_to_use: When the user asks to commit code or generate a commit message
---

When generating a commit message, follow these rules:
- Format: type(scope): subject, with the subject no longer than 50 characters
- Allowed type values: feat / fix / docs / refactor / test / chore
```

`name` and `description` are required (`name` is limited to lowercase letters, digits, `-` and `_`). The body supports placeholders: `$ARGUMENTS` (all arguments), `$0`–`$9` (the n-th whitespace-separated token), and `${STEP_SKILL_DIR}` (the absolute path of the skill directory, useful for referencing reference files or scripts sitting next to the skill).

### Load paths and precedence

In scan order, a later source overrides an earlier one with the same name (specific beats general, native beats compatibility):

1. Builtin: shipped with the package, lowest precedence (for example `update-config`)
2. User level: `~/.step-code/skills/`
3. Project level (compatibility directory): `<project>/.agents/skills/`, a directory convention shared with other CLIs
4. Project level (native directory): `<project>/.step-code/skills/`
5. Extra directories: `extra_skill_dirs` in config.toml
6. Plugin-provided: highest precedence

Only one copy of a given skill name survives, so the listing has no duplicates; when two directories hold a skill with the same name, the higher-precedence one takes effect. When such an override happens, the conflict list is reported explicitly at startup and after a reload: which source was used and what it overrode, so an old version never silently shadows a newer one.

```toml
# ~/.step-code/config.toml: append your private skill directory alongside the defaults
extra_skill_dirs = ["~/my-private-skills"]
```

A skill in an extra directory shadows same-named skills at the project and user level, which is the standard way to patch a team skill for yourself. Paths support `~` and are resolved relative to the working directory.

### Hot reload and `/skill reload`

Adding, editing or deleting a SKILL.md mid-session does not require a restart: at each turn boundary step-code compares a fingerprint built from the path plus modification time of every SKILL.md, and on any change it rebuilds the whole registry and reports the added, removed and changed entries. After the rebuild, the next turn's system prompt, the `skill` tool and sub-agents immediately use the new listing. To refresh right away, run:

```
/skill reload    # force a full rescan of the skill directories
```

If name conflicts exist after the reload, they are reported together with the reload result.

### Excluding by name

```toml
# ~/.step-code/config.toml: never load a skill with this name, whatever its source
disabled_skills = ["team-noisy-skill"]
```

Filtering happens after the merge, so project-level, user-level, extra-directory and plugin-provided skills with that name are all excluded. The typical case is a directory you do not own (a team repository's shared `.agents/skills/`) where you cannot delete files but want to suppress individual skills.

### Builtin skills

`update-config` ships with the package (lowest precedence, so it can be shadowed by a same-named skill and can also be excluded through `disabled_skills`). It embeds the real key table for config.toml along with the change protocol of "edit a copy, validate, back up, overwrite, route through `/reload`", so when the model needs to inspect or modify the configuration it gets first-hand knowledge instead of guessing key names. The matching command-line validation entry point is `step-code doctor config <path>`.

### Activation statistics and incremental caching

Use `/skill usage` for the current working directory's activation report, or `/skill usage global` for all session buckets. The same report is available offline:

```bash
step-code skill usage              # current directory, table
step-code skill usage global       # all session buckets, table
step-code skill usage json         # current directory, JSON
step-code skill usage global json  # all session buckets, JSON
```

The report includes total activations, the last 30 and 90 days, first and latest activation times, main-session and subagent counts, `tool` / `injection` / `command` trigger types, and current listing visibility. Tables and JSON come from the same aggregate model. The offline command does not create a provider or call model APIs.

Main-session `.wire.jsonl` and subagent `.full.jsonl` logs are the source of truth. Each working-directory bucket keeps a rebuildable `_skill-activation-cache.json` byte cursor: history is backfilled once, then only appended bytes are read. Forked copies are deduplicated by original call or message ID. Unchanged files are checked by metadata without rereading their contents.

“Activation” covers only explicit envelopes from the `skill` tool, `/skill`, and custom commands. Direct `read_file`, direct script execution, reading references, plugin sessionStart auto-loading, and other CLIs are excluded. No activation record does not imply no value and is not sufficient grounds for merging, stopping distribution, or archiving a skill.

## Plugins

A plugin is a mechanism for packaging and distributing extensions: a directory that declares which capabilities it provides, with the host never executing the plugin's own code. Place it under `~/.step-code/plugins/<plugin-name>/`:

```
my-plugin/
└── .step-code-plugin/
    └── plugin.json     # plugin manifest
```

### What a manifest can provide

Beyond `name` / `version` / `description`, `plugin.json` can declare eight kinds of capability, all of which repackage mechanisms that already exist:

| Field | Content | How it merges |
|------|------|----------|
| `skills` | Skill directory | Merged into skill loading at the highest precedence |
| `agents` | Agent definition directory (`.md` files with YAML frontmatter) | Each file becomes a sub-agent type registered under `<pluginId>:<name>` |
| `mcpServers` | MCP server config (stdio, same schema as mcp.json) | Merged into MCP loading; runtime names are force-prefixed with `<pluginId>:<server>` for isolation |
| `hooks` | Hooks config (the same four fields as `[[hooks]]`) | Merged into the hooks engine; the command's working directory is fixed to the plugin root and `STEP_CODE_PLUGIN_ROOT` is injected |
| `commands` | Markdown prompt templates (frontmatter can override name/description, the body supports `$ARGUMENTS`) | Registered as slash commands under the forced namespace `<pluginId>:<command-name>` |
| `sessionStart` | Auto-activate a skill when a new session starts | The named skill's SKILL.md is injected into session context on startup |
| `systemPrompt` | Inline system prompt text (or file path via `systemPromptPath`) | Appended to the system prompt section on every turn |
| `skillInstructions` | Instructions appended to every skill listing | Gives the model context on how to use the skills provided by this plugin |

Executable fields (tools/apps/bootstrap and similar) are recognized and ignored: a plugin does not create new capability types, it only packages and distributes existing ones. All relative paths are validated to stay inside the plugin root, and an MCP `command` must be either a PATH command or a `./`-relative path; absolute paths are rejected.

### Example manifest

```json
{
  "name": "step-code-plan",
  "version": "1.0.0",
  "description": "Planning workflow: plan agent + review rules",
  "agents": ["./agents/"],
  "sessionStart": { "skill": "step-code-skill-governance" },
  "systemPrompt": "You are a planning specialist. Break down tasks into executable steps before writing any code.",
  "commands": ["./commands/audit.md"],
  "mcpServers": {
    "datasource": {
      "command": "node",
      "args": ["./bin/datasource.mjs"]
    }
  }
}
```

### When to use a plugin

A plugin is the right unit when you want to ship a **coherent capability bundle** — skills + specialized agents + tools + commands that work together — and you want it installable and toggleable as a single unit.

- You want to distribute a team convention (skills + agents + review rules): build a plugin
- You want to package a third-party tool with its docs and commands: build a plugin
- You just need a single skill or command: drop it in `.step-code/skills/` or `.step-code/commands/` directly

### Installing and managing

Use the `/plugin` command (see also [Interactive use](./interactive.md)):

```
/plugin install <local directory>   # copy into the plugins directory; reinstalling the same id overwrites it
/plugin list                 # list installed plugins with their enabled/disabled and error state
/plugin enable <id>          # enable
/plugin disable <id>         # disable
/plugin remove <id>          # remove
/plugin info <id>            # show details
```

Enabled/disabled state is recorded in `~/.step-code/plugins.json` (which stores the disabled set). A broken plugin whose manifest fails to parse is listed with an error state but does not break startup. Enable/disable changes take effect after `/new` or a restart, as prompted.

Installation copies rather than symlinks, so moving or deleting the plugin source directory does not affect the installed copy; the trade-off is that updating means reinstalling.

## MCP

Connect to external MCP servers (over stdio) to bring external tools into step-code:

```json
// ~/.step-code/mcp.json
{
  "mcpServers": {
    "my-server": {
      "command": "npx",
      "args": ["-y", "some-mcp-server"]
    }
  }
}
```

MCP tools are named `mcp__<server>__<tool>` and are not part of the initial tool list by default. They are lazily loaded through `tool_search`: a tool is registered into the session only after the model's search matches it, which keeps external tools from blowing up the context. Servers are connected in parallel at startup, and a single failure does not affect the others. Use `/mcp` to see each server's connection state, tool count and errors.

## Which one to choose

- You want to define a reusable process or role: write a **skill** (simplest) or an **agent** (specialized sub-agent)
- You want to package a coherent bundle (skills + agents + tools + commands): build a **plugin**
- You need to reach an external system (a database, a third-party API, an internal service): write or connect an **MCP server**
