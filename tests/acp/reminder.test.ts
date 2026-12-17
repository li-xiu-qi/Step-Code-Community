import { describe, expect, it, vi } from 'vitest';
import { directReminderRequest, focusReminderProvider } from '../../src/acp/reminder.js';
import type { ChatProvider } from '../../src/provider/types.js';

describe('ACP direct reminders', () => {
  it('recognizes a self-contained reminder in an existing chat', () => {
    const request = '请在今天 05:49 提醒我一次，提醒内容只发送 TEST。';
    expect(directReminderRequest('[本条消息的发信人：某用户（open_id：ou_example）]\n\n' + request)).toBe(request);
    expect(directReminderRequest('每天上午八点提醒我检查日报。')).toBe('每天上午八点提醒我检查日报。');
  });

  it.each(['刚才的提醒改成明天八点', '请按之前的方案明天八点提醒我', '请在明天八点提醒我不要改 Windows 任务', '今天八点开会', '不要在明天八点提醒我'])('preserves the regular route for %s', (text) => {
    expect(directReminderRequest(text)).toBeUndefined();
  });

  it('isolates the initial request from old capability claims and retains tool results for the reply', () => {
    const stream = vi.fn<ChatProvider['stream']>();
    const request = '今天 05:49 提醒我一次。';
    const provider = focusReminderProvider({ stream }, request);
    const params: Parameters<ChatProvider['stream']>[0] = {
      system: 'usual instructions',
      messages: [{ role: 'assistant', content: '定时工具不可用' }, { role: 'user', content: request }],
      tools: [{ name: 'cron_create', input_schema: { type: 'object' } }],
    };
    provider.stream(params);
    expect(stream).toHaveBeenNthCalledWith(1, {
      ...params, system: expect.stringContaining('请用原生 cron_create'),
      messages: [{ role: 'user', content: request }],
    });
    provider.stream(params);
    expect(stream).toHaveBeenNthCalledWith(2, params);
  });
});
