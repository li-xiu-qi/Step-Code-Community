# 技能、插件与 MCP

本页讲三种扩展 step-code 能力的方式：技能（SKILL.md）、插件、外部 MCP server。

## 技能（Skill）

技能是带 YAML frontmatter 的 Markdown 文件，封装一套可复用的工作流程或规范（比如"提交信息格式""PR 审查流程"）。采用懒加载：system prompt 里只放「名称+描述」清单（有 8000 字符预算防膨胀），模型判断需要时经 `skill` 工具激活，正文才注入上下文。你也可以用 `/skill <名称> [参数]` 手动激活。

### 写一个技能

在技能目录下建 `<技能名>/SKILL.md`：

```markdown
---
name: commit-message
description: 按约定式提交规范生成 commit message
when_to_use: 用户要求提交代码或生成 commit message 时
---

生成 commit message 时遵循：
- 格式：type(scope): 主题，主题不超过 50 字
- type 取值：feat / fix / docs / refactor / test / chore
```

`name` 和 `description` 必填（name 限小写字母数字、`-`、`_`）。正文支持占位符：`$ARGUMENTS`（全部参数）、`$0`–`$9`（按空格分词的第 n 个）、`${STEP_SKILL_DIR}`（技能目录绝对路径，可引用同目录的参考文件、脚本）。

### 加载路径与优先级

按扫描顺序，同名后者覆盖（具体胜一般、原生胜兼容）：

1. 内置（builtin）：随包发布，优先级最低（如 `update-config`）
2. 用户级：`~/.step-code/skills/`
3. 项目级（兼容目录）：`<项目>/.agents/skills/`——与其他 CLI 共享的目录约定
4. 项目级（原生目录）：`<项目>/.step-code/skills/`
5. 追加目录：config.toml 的 `extra_skill_dirs`
6. 插件提供：优先级最高

同名 skill 只保留一份（清单不重复）；两个目录放了同名 skill 时，生效的是优先级高的那份。发生这种覆盖时，启动和重载后会明确提示冲突清单：哪个来源被采用、覆盖了谁，不会让旧版本悄悄遮蔽新版本。

```toml
# ~/.step-code/config.toml：追加你的私有技能目录，与默认路径共存
extra_skill_dirs = ["~/my-private-skills"]
```

追加目录里的同名技能会 shadow 项目级和用户级——个人修正团队技能的标准做法。路径支持 `~` 和相对工作目录。

### 热加载与 `/skill reload`

会话进行中新增、修改或删除 SKILL.md 不用重启：每个回合边界自动比对各 SKILL.md 的「路径 + 修改时间」指纹，有变更就全量重建注册表，并提示新增/移除/变更清单；重建后下一回合的 system prompt、`skill` 工具和子 agent 立即使用新清单。想立即刷新可随时手动执行：

```
/skill reload    # 强制全量重扫技能目录
```

重载后若存在同名冲突，会随重载结果一起提示。

### 按名排除

```toml
# ~/.step-code/config.toml：任何来源的同名 skill 都不加载
disabled_skills = ["team-noisy-skill"]
```

合并完成后统一过滤：项目级、用户级、追加目录、插件提供的同名 skill 都会被排除。典型场景是目录不归你管（团队仓库共享的 `.agents/skills/`），不能删文件，但想屏蔽个别技能。

### 直接分发与路由清单

`disabled_skills` 是“彻底不加载”。如果只是不想让某个 skill 常驻 system prompt，但仍希望模型能按需激活，用 `skill_direct` 或 `skill_routing_map`：

```toml
# ~/.step-code/config.toml：只让这 3 个 skill 进入常驻清单
skill_direct = ["ai-output-guide", "pkm-hub", "dev-session"]
```

名单外的 skill 仍在注册表里，`skill` 和 `skill_search` 都能找到，只是不出现在每轮 system prompt 的清单里。数组顺序就是清单顺序，顺序稳定才能吃到 prompt 前缀缓存。

如果名单由脚本生成，优先用路由清单文件：

```toml
skill_routing_map = "C:/path/to/skill-routing-map.json"
```

文件顶层 `direct` 支持两种写法：

```json
{ "direct": ["ai-output-guide", "pkm-hub"] }
```

```json
{ "direct": [{ "name": "ai-output-guide", "tier": "L0" }, { "name": "pkm-hub", "tier": "L1" }] }
```

`skill_direct` 优先于 `skill_routing_map`。路由清单缺失或解析失败时回退到全部展示，不会因为一个坏文件让 skill 集体消失。这个机制适合“直接层少量常驻、其余按路由读取”的分层加载，不需要搬目录，也不需要把低频 skill 彻底禁用。

路由清单还可以带 `routing` 表，表达“路由 skill → 直接子 skill”。子 skill 不进常驻清单；当模型激活某个路由 skill 时，`skill` 工具或 `/skill` 命令会把该路由的直接子清单注入到同一段技能正文里，子 skill 仍走懒加载。子节点本身也可以是路由，激活它时会再拿它自己那一层，因此支持任意层级的图谱式加载，不需要在常驻清单里铺开整棵树。

```json
{
  "direct": ["ai-output-guide", "dev-session"],
  "routing": { "dev-session": ["code-review", "dev-verification"] }
}
```

子清单描述会截断到 160 字符，防止一次激活注入过多内容。`skill_routing_map` 用相对路径时按当前工作目录解析，跨 cwd 的场景建议写绝对路径。

### 内置技能

`update-config` 随包内置（优先级最低，可被同名技能遮蔽，也可经 `disabled_skills` 排除）：内嵌 config.toml 的真实键表与「副本编辑 → 校验 → 备份 → 覆盖 → `/reload` 路由」变更协议，模型需要查看或修改配置时走它能拿到一手知识，不用猜键名。配套命令行校验入口 `step-code doctor config <路径>`。

### 激活统计与增量缓存

用 `/skill usage` 查看当前工作目录的 Skill 激活报表，`/skill usage global` 查看全部会话桶。离线环境使用相同数据：

```bash
step-code skill usage              # 当前目录表格
step-code skill usage global       # 全部会话桶表格
step-code skill usage json         # 当前目录 JSON
step-code skill usage global json  # 全部会话桶 JSON
```

报表包含累计激活数、近 30 天、近 90 天、首次与最近激活时间、主会话与子 Agent 分项，以及 `tool`、`injection`、`command` 触发类型和当前清单可见性。表格与 JSON 来自同一份聚合结果；离线命令不创建 provider、不访问模型 API。

统计事实源是主会话 `.wire.jsonl` 与子 Agent `.full.jsonl`。每个工作目录桶用 `_skill-activation-cache.json` 保存可重建的字节游标，首次回填历史，之后只读新增部分；跨 fork 按原始调用或消息 ID 去重。无变化时只检查文件元数据，不重复读取日志正文。

「激活」只覆盖 `skill` 工具、`/skill` 和自定义命令中的主动激活信封。直接 `read_file`、直接执行脚本、阅读 references、插件 sessionStart 自动加载和其他 CLI 不计入。无激活记录不等于无用，也不能单独作为合并、停止分发或归档依据。

## 插件（Plugin）

插件是把扩展能力打包分发的机制：一个目录，声明它提供哪些能力，宿主从不执行插件自己的代码。在 `~/.step-code/plugins/<插件名>/` 下放置：

```
my-plugin/
└── .step-code-plugin/
    └── plugin.json     # 插件清单
```

### 清单能提供什么

`plugin.json` 在 `name` / `version` / `description` 之外，可声明八类能力，全部是对已有机制的打包复用：

| 字段 | 内容 | 合流方式 |
|------|------|----------|
| `skills` | skill 目录 | 并入 skill 加载，优先级最高 |
| `agents` | agent 定义目录（`.md` 文件，YAML frontmatter） | 每个文件变成一个子 agent 类型，注册名为 `<插件id>:<名称>` |
| `mcpServers` | MCP server 配置（stdio，同 mcp.json schema） | 并入 MCP 加载，运行时名强制加 `<插件id>:<server>` 前缀隔离 |
| `hooks` | hooks 配置（同 `[[hooks]]` 四字段） | 并入 hooks 引擎，command 的工作目录固定为插件根，注入 `STEP_CODE_PLUGIN_ROOT` |
| `commands` | markdown 提示词模板（frontmatter 可覆盖 name/description，body 支持 `$ARGUMENTS`） | 注册为斜杠命令，强制命名空间 `<插件id>:<命令名>` |
| `sessionStart` | 新会话启动时自动激活某个 skill | 指定 skill 的 SKILL.md 在会话启动时注入上下文 |
| `systemPrompt` | 追加到 system prompt 的正文（或通过 `systemPromptPath` 指定文件路径） | 每轮对话的 system prompt 尾部追加此内容 |
| `skillInstructions` | 追加到每个 skill 描述的通用指引 | 给模型提供使用该插件 skill 的上下文说明 |

执行型字段（tools/apps/bootstrap 等）会被识别并忽略——插件不创造新能力类型，只打包分发已有能力。所有相对路径都做根内校验，MCP 的 command 必须是 PATH 命令或 `./` 相对路径，拒绝绝对路径。

### 清单示例

```json
{
  "name": "step-code-plan",
  "version": "1.0.0",
  "description": "规划工作流：plan agent + 审查规则",
  "agents": ["./agents/"],
  "sessionStart": { "skill": "step-code-skill-governance" },
  "systemPrompt": "你是一个规划专家。在写任何代码之前，先把任务拆成可执行步骤。",
  "commands": ["./commands/audit.md"],
  "mcpServers": {
    "datasource": {
      "command": "node",
      "args": ["./bin/datasource.mjs"]
    }
  }
}
```

### 什么时候用插件

插件适合打包**一组协同工作的能力**——skills + 专用 agent + 工具 + 命令——作为一个可安装、可开关的单元。

- 要分发一套团队规范（skills + agents + 审查规则）：做成插件
- 要打包第三方工具连同它的文档和命令：做成插件
- 只需要一个 skill 或命令：直接放进 `.step-code/skills/` 或 `.step-code/commands/`

### 安装与管理

用 `/plugin` 命令管理（也见[交互使用](./interactive.md)）：

```
/plugin install <本地目录>   # 复制进插件目录，重装同 id 即覆盖更新
/plugin list                 # 列出已装插件及启停/错误状态
/plugin enable <id>          # 启用
/plugin disable <id>         # 停用
/plugin remove <id>          # 移除
/plugin info <id>            # 查看详情
```

启停状态记在 `~/.step-code/plugins.json`（记录 disabled 集合）。清单解析失败的坏插件会标为 error 列出，但不拖垮启动。启停变更后按提示 `/new` 或重启生效。

安装即复制而非软链，所以插件源目录被移动或删除不影响已装插件；代价是更新要重装。

## MCP

连接外部 MCP server（stdio 方式），把外部工具接进 step-code：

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

MCP 工具命名为 `mcp__<server>__<tool>`，默认不进初始工具列表——经 `tool_search` 懒加载，模型检索命中后才注册进会话，避免外部工具撑爆上下文。启动时并行连接、单点失败不影响其他 server。`/mcp` 查看各 server 的连接状态、工具数和错误。

## 怎么选

- 要定义一个可复用的流程或角色：写 **skill**（最简单）或 **agent**（专用子 agent）
- 要打包一组协同工作的能力（skills + agents + tools + commands）：做成 **插件**
- 要接外部系统（数据库、第三方 API、内部服务）：写或接 **MCP server**
