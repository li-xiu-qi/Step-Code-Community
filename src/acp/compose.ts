import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { buildSkillRegistry, type SkillRegistry } from '../skill/registry.js';
import { skillListingForConfig } from '../skill/routing.js';
import { McpManager, mcpInputSchemaToZod, type McpServerConfig } from '../mcp/manager.js';
import type { DeferredTool } from '../agent/toolSearch.js';
import type { ToolSearchRegistry } from '../tools/toolSearch.js';
import type { StepCodeConfig } from '../config/config.js';
import { registerDynamicTool } from '../tools/index.js';

/**
 * ACP 模式的运行时组合：skill 注册表 + MCP 接入。
 *
 * 背景：ACP 分支原先只带 config/provider/store 启动，system prompt 不拼 skill 清单、
 * ToolContext 不带 skills/toolSearch，导致模型既看不到领域 skill 也发现不了 MCP 工具
 * （tool_search 恒回报「懒加载未配置」）。嵌入式驱动方（如 HearSight 问答 agent）
 * 依赖这两条链路，故在此显式组合。
 *
 * 与 TUI 组合根的差异（有意为之，范围最小）：不并入 plugin 贡献的 skill/MCP。
 * 嵌入式场景的 skill 与 MCP 来自工作区目录（cwd 相对 + mcp.json），无需插件面。
 */

export interface AcpRuntime {
  /** skill 注册表（供 skill 工具激活与 system prompt 清单） */
  skills: SkillRegistry;
  /** 拼在 buildSystemPrompt 之后的 skill 清单段；无 skill 时为空串。 */
  skillSection: string;
  /** tool_search 的 deferred 注册表与加载回调（MCP 工具经此发现）。 */
  toolSearch: ToolSearchRegistry;
  /** 配置中的 MCP 工具名（含尚未加载的 deferred，供会话级过滤）。 */
  startupToolNames: string[];
  /** 进程级 MCP 管理器：ACP 会话级 mcpServers 动态接入与关闭复用同一套连接逻辑。 */
  manager: McpManager;
  /** 首个 prompt 接入配置中的 MCP，后续 prompt 复用同一次连接。 */
  prepareForPrompt: () => Promise<void>;
  /** 进程退出前调用：等后台连接收尾并断开全部 MCP server，避免 stdio 子进程泄漏。 */
  close: () => Promise<void>;
}

/** 读 ~/.step-code/mcp.json 的 mcpServers 表（HOME 派生；读取失败不抛，返回空表）。 */
function readMcpServerConfigs(): Record<string, McpServerConfig> {
  try {
    const mcpPath = join(homedir(), '.step-code', 'mcp.json');
    if (!existsSync(mcpPath)) return {};
    const parsed = JSON.parse(readFileSync(mcpPath, 'utf8')) as { mcpServers?: Record<string, McpServerConfig> };
    return parsed.mcpServers ?? {};
  } catch {
    return {};
  }
}

export async function composeAcpRuntime(config: StepCodeConfig, cwd: string, includeSkillListing = true): Promise<AcpRuntime> {
  const skills = buildSkillRegistry(cwd, [], config.extraSkillDirs, config.disabledSkills);
  const skillSection = includeSkillListing ? skillListingForConfig(skills, config, cwd) : '';

  const manager = new McpManager();
  const deferred: DeferredTool[] = [];
  const registerMcpTool = (tool: { qualifiedName: string; description: string; inputSchema: unknown }): void => {
    registerDynamicTool({
      name: tool.qualifiedName,
      description: tool.description,
      schema: mcpInputSchemaToZod(tool.inputSchema),
      execute: async (input) => {
        const r = await manager.callTool(tool.qualifiedName, input as Record<string, unknown>);
        return { content: r.content, isError: r.isError, images: r.images };
      },
    });
  };
  const toolSearch: ToolSearchRegistry = {
    deferred,
    load: (names) => {
      for (const n of names) {
        const found = manager.find(n);
        if (found === undefined) continue;
        registerMcpTool(found.info);
      }
    },
  };

  const configs = readMcpServerConfigs();
  const startupToolNames: string[] = [];
  let connecting: Promise<void> | undefined;
  // 握手和模型配置不依赖 MCP。首个 prompt 在读取工具清单前等连接完成，
  // 让首轮也能发现配置中的工具。
  const prepareForPrompt = (): Promise<void> =>
    (connecting ??= manager.connectAll(configs, (serverName) => {
      for (const tool of manager.toolsOf(serverName)) {
        startupToolNames.push(tool.qualifiedName);
        deferred.push({
          name: tool.qualifiedName,
          description: tool.description,
          inputSchema: tool.inputSchema,
        });
        if (config.enabledTools?.includes(tool.qualifiedName)) registerMcpTool(tool);
      }
    }).catch(() => {}));

  return {
    skills,
    skillSection,
    toolSearch,
    startupToolNames,
    manager,
    prepareForPrompt,
    close: async () => {
      await connecting;
      await manager.closeAll();
    },
  };
}
