import type { McpServerConfig } from '../mcp/manager.js';

/**
 * ACP 入站形态 → step-code 内部形态的纯转换。
 *
 * 这一层只做「协议块 → 模型内容 / MCP 配置」的映射，不碰会话状态、不发 JSON-RPC，
 * 因此可以单独测。字段形状以官方 Agent Client Protocol 规范为准。
 */

/** 模型可见的 user content：文本累积 + Anthropic 风格 base64 图片块。 */
export interface AcpPromptContent {
  text: string;
  images: any[];
}

/** 诊断回调：转换丢弃/降级内容时写一句话（server 侧转 stderr）。 */
export type AcpConvertWarn = (message: string, details?: Record<string, unknown>) => void;

/** XML 属性最小转义：只转会改变标签结构的五个字符。 */
export function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** `<resource>` 正文转义：避免注入的资源文本伪造闭合标签。 */
function escapeXmlText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** file:// URI 转本地路径；非 file URI 或解析失败返回 null。跨平台手解，不依赖 Node 的平台分支。 */
function fileUriToPath(uri: string): string | null {
  if (!uri.startsWith('file://')) return null;
  // file:///C:/x → /C:/x；file:///tmp/x → /tmp/x。file://host/path 形态不支持（返回 null）。
  const match = /^file:\/\/(?:[^/]+)?(\/.*)$/.exec(uri);
  if (match === null) return null;
  let path = decodeURIComponent(match[1]!);
  if (/^\/[a-zA-Z]:\//.test(path)) {
    // Windows drive letter：/C:/x → C:/x，并统一反斜杠，和 step-code 其它路径输入一致。
    path = path.slice(1).replace(/\//g, '\\');
  }
  return path;
}

/**
 * 把 ACP prompt 内容块转换成 step-code 的 user content。
 *
 * - text：累积为正文。
 * - image：转 Anthropic base64 图片块（多模态）。
 * - resource_link：file:// 链接降级为本地路径文本，其余降级为 `<resource_link ... />`。
 * - resource：仅文本资源降级为 `<resource uri="...">text</resource>`；blob 丢弃并 warn。
 * - audio / 未知块：丢弃并 warn，不静默当成文本。
 */
export function acpPromptToModelContent(
  blocks: readonly unknown[],
  warn: AcpConvertWarn = () => {},
): AcpPromptContent {
  let text = '';
  const images: any[] = [];

  for (const block of blocks) {
    if (typeof block !== 'object' || block === null) continue;
    const b = block as Record<string, unknown>;

    if (b.type === 'text') {
      text += String(b.text ?? '');
      continue;
    }

    if (b.type === 'image') {
      if (typeof b.data === 'string') {
        images.push({
          type: 'image',
          source: {
            type: 'base64',
            media_type: typeof b.mimeType === 'string' ? b.mimeType : 'image/png',
            data: b.data,
          },
        });
      } else {
        warn('acp: dropping image block without base64 data');
      }
      continue;
    }

    if (b.type === 'resource_link') {
      const uri = String(b.uri ?? '');
      const name = typeof b.name === 'string' && b.name.length > 0 ? b.name : uri;
      const path = fileUriToPath(uri);
      if (path !== null) {
        text += `[resource_link] ${name} -> ${path}\n`;
      } else {
        text += `<resource_link uri="${escapeXmlAttr(uri)}" name="${escapeXmlAttr(name)}" />\n`;
      }
      continue;
    }

    if (b.type === 'resource') {
      const resource = b.resource;
      if (typeof resource !== 'object' || resource === null) {
        warn('acp: dropping malformed resource block');
        continue;
      }
      const r = resource as Record<string, unknown>;
      const uri = String(r.uri ?? '');
      if (typeof r.text === 'string') {
        text += `<resource uri="${escapeXmlAttr(uri)}">${escapeXmlText(r.text)}</resource>\n`;
      } else {
        warn('acp: dropping blob embedded resource', { uri, mimeType: r.mimeType });
      }
      continue;
    }

    if (b.type === 'audio') {
      warn('acp: dropping unsupported audio prompt block', { mimeType: b.mimeType });
      continue;
    }

    warn('acp: dropping unsupported prompt content block', { type: String(b.type) });
  }

  return { text, images };
}

/** ACP env/headers 命名对 → record。同时兼容已是 record 的形态。 */
function namedPairsToRecord(value: unknown): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined;
  if (Array.isArray(value)) {
    const out: Record<string, string> = {};
    for (const item of value) {
      if (typeof item !== 'object' || item === null) continue;
      const pair = item as Record<string, unknown>;
      if (typeof pair.name === 'string' && typeof pair.value === 'string') {
        out[pair.name] = pair.value;
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }
  if (typeof value === 'object') {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (typeof v === 'string') out[k] = v;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }
  return undefined;
}

/** ACP mcpServers 转换结果：configs 按原名键路；dropped 记录被丢弃的 transport。 */
export interface AcpMcpConversion {
  configs: Record<string, McpServerConfig>;
  dropped: Array<{ name: string; type: string }>;
}

/**
 * 把 ACP `session/new` / `session/load` 的 mcpServers（命名数组，按 type 判别）
 * 转成 step-code 的 name-keyed MCP 配置。缺 type 视为 stdio；`type:'acp'` 等
 * 不稳定 transport 丢弃并记入 dropped，由调用方 warn。
 */
export function acpMcpServersToConfigs(servers: unknown): AcpMcpConversion {
  const configs: Record<string, McpServerConfig> = {};
  const dropped: Array<{ name: string; type: string }> = [];
  if (!Array.isArray(servers)) return { configs, dropped };

  for (const raw of servers) {
    if (typeof raw !== 'object' || raw === null) continue;
    const server = raw as Record<string, unknown>;
    const name = typeof server.name === 'string' && server.name.length > 0 ? server.name : '';
    if (name === '') {
      dropped.push({ name: '', type: String(server.type ?? 'stdio') });
      continue;
    }

    if (!('type' in server) || server.type === 'stdio') {
      if (typeof server.command !== 'string' || server.command.length === 0) {
        dropped.push({ name, type: 'stdio' });
        continue;
      }
      configs[name] = {
        transport: 'stdio',
        command: server.command,
        args: Array.isArray(server.args) ? server.args.map((a) => String(a)) : undefined,
        env: namedPairsToRecord(server.env),
      };
      continue;
    }

    if (server.type === 'http' || server.type === 'sse') {
      if (typeof server.url !== 'string' || server.url.length === 0) {
        dropped.push({ name, type: server.type });
        continue;
      }
      configs[name] = {
        transport: server.type,
        url: server.url,
        headers: namedPairsToRecord(server.headers),
      };
      continue;
    }

    dropped.push({ name, type: String(server.type) });
  }

  return { configs, dropped };
}
