import { formatLocalNow } from '../agent/nowContext.js';
import type { ChatProvider } from '../provider/types.js';

const timeOfDay = /(?:\d{1,2}[:：]\d{2}|\d{1,2}\s*[点时]|[零一二两三四五六七八九十]{1,3}[点时])/u;
const reminder = /^(?:请[您你]?\s*)?(?:帮我\s*)?(?:(?:设置|设|安排)(?:一[个条]?)?(?:一次性|定时)?提醒|(?:在\s*)?(?:今天|今晚|明天|明早|后天|每天|每晚|每周[一二三四五六日天]|上午|下午|中午|晚上|早上|\d).{0,32}?提醒我)/u;

/** Focus self-contained reminder requests. Edits to existing jobs and follow-ups use normal conversation history. */
export function directReminderRequest(text: string): string | undefined {
  const latest = text.replace(/^\[本条消息的发信人：[^\r\n]+\]\s*/u, '').trim();
  const firstLine = latest.split(/[\r\n]/, 1)[0]!;
  if (!reminder.test(firstLine) || !timeOfDay.test(firstLine)) return;
  if (/按(?:照)?(?:之前|上次)|继续|取消|改成|迁移|Windows|schtasks|任务计划程序/iu.test(firstLine)) return;
  return latest;
}

/** Hide obsolete tool-availability claims during the first completion of a direct reminder. */
export function focusReminderProvider(provider: ChatProvider, request: string): ChatProvider {
  let first = true;
  return {
    maxTokens: provider.maxTokens,
    stream(params) {
      if (!first) return provider.stream(params);
      first = false;
      const system = '你是 Step Code。当前本机时间 ' + formatLocalNow(new Date())
        + '。请用原生 cron_create 安排用户的提醒，未明确指定重复的任务使用一次性。'
        + '到点会唤起当前会话。根据工具回执汇报任务 ID 和触发时间。';
      return provider.stream({ ...params, system, messages: [{ role: 'user', content: request }] });
    },
  };
}
