import { describe, expect, it } from 'vitest';
import { acpMcpServersToConfigs, acpPromptToModelContent } from '../../src/acp/convert.js';

/** ACP 入站转换的单元测试：纯函数，不碰 JSON-RPC 与会话状态。 */

describe('acpPromptToModelContent', () => {
  it('文本与图片块转成模型 content', () => {
    const out = acpPromptToModelContent([
      { type: 'text', text: 'hello' },
      { type: 'image', data: 'BASE64', mimeType: 'image/png' },
    ]);
    expect(out.text).toBe('hello');
    expect(out.images).toHaveLength(1);
    expect(out.images[0]).toMatchObject({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'BASE64' },
    });
  });

  it('resource 文本块降级为 <resource> 嵌入文本', () => {
    const out = acpPromptToModelContent([
      { type: 'resource', resource: { uri: 'file:///tmp/a.txt', text: 'BODY' } },
    ]);
    expect(out.text).toContain('<resource uri="file:///tmp/a.txt">BODY</resource>');
  });

  it('file:// resource_link 降级为本地路径文本', () => {
    const out = acpPromptToModelContent([
      { type: 'resource_link', uri: 'file:///tmp/a.txt', name: 'a.txt' },
    ]);
    expect(out.text).toContain('[resource_link] a.txt ->');
    expect(out.text).toContain('a.txt');
  });

  it('非 file resource_link 保留 uri 与 name', () => {
    const out = acpPromptToModelContent([
      { type: 'resource_link', uri: 'https://example.com/x', name: 'x' },
    ]);
    expect(out.text).toContain('<resource_link uri="https://example.com/x" name="x" />');
  });

  it('blob resource 与 audio 被丢弃并告警', () => {
    const warnings: string[] = [];
    const out = acpPromptToModelContent(
      [
        { type: 'resource', resource: { uri: 'file:///tmp/a.bin', mimeType: 'application/octet-stream' } },
        { type: 'audio', data: 'AUDIO', mimeType: 'audio/wav' },
      ],
      (message) => warnings.push(message),
    );
    expect(out.text).toBe('');
    expect(warnings.some((w) => w.includes('blob embedded resource'))).toBe(true);
    expect(warnings.some((w) => w.includes('audio'))).toBe(true);
  });
});

describe('acpMcpServersToConfigs', () => {
  it('stdio/http/sse 转成内部 MCP 配置', () => {
    const out = acpMcpServersToConfigs([
      { name: 'local', command: 'node', args: ['server.js'], env: [{ name: 'A', value: '1' }] },
      { name: 'remote-http', type: 'http', url: 'https://example.com/mcp', headers: [{ name: 'Authorization', value: 'Bearer x' }] },
      { name: 'remote-sse', type: 'sse', url: 'https://example.com/sse' },
    ]);
    expect(out.dropped).toEqual([]);
    expect(out.configs.local).toMatchObject({ transport: 'stdio', command: 'node', args: ['server.js'], env: { A: '1' } });
    expect(out.configs['remote-http']).toMatchObject({ transport: 'http', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer x' } });
    expect(out.configs['remote-sse']).toMatchObject({ transport: 'sse', url: 'https://example.com/sse' });
  });

  it('不支持的 transport 与缺字段被丢弃', () => {
    const out = acpMcpServersToConfigs([
      { name: 'weird', type: 'acp' },
      { name: 'no-command' },
      { name: 'no-url', type: 'http' },
    ]);
    expect(Object.keys(out.configs)).toEqual([]);
    expect(out.dropped).toEqual([
      { name: 'weird', type: 'acp' },
      { name: 'no-command', type: 'stdio' },
      { name: 'no-url', type: 'http' },
    ]);
  });
});
