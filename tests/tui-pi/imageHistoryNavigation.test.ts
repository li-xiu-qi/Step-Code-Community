import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { stored, type StoredMessage } from '../../src/agent/message.js';
import { extractImageContent, ImageAttachmentStore } from '../../src/chat/imageAttachment.js';
import { SessionStore } from '../../src/session/store.js';
import { PiChat } from '../../src/tui-pi/PiChat.js';

const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeResumedChat(): PiChat {
  const dir = mkdtempSync(join(tmpdir(), 'image-history-nav-'));
  dirs.push(dir);
  const message = stored({
    role: 'user',
    content: [
      { type: 'text', text: '看图 ' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_1X1 } },
    ],
  }, { kind: 'user' });
  return new PiChat({
    provider: {} as never,
    buildSystemPrefix: () => '',
    agentsMd: '',
    skillsRef: { current: [] as never },
    subagentRegistry: new Map(),
    reloadSkills: () => {},
    ctx: { cwd: dir, capabilities: ['image_in'] } as never,
    model: 'test-model',
    config: { provider: 'test', tui: {}, compaction: {} } as never,
    initialMode: 'manual',
    store: new SessionStore(dir),
    session: {
      id: 'image-history-test',
      cwd: dir,
      messages: [message],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as never,
    goalStore: undefined,
    maxContextSize: 100_000,
    hookEngineRef: { current: undefined },
    subagentStore: undefined as never,
  });
}

describe('方向键回顾图片输入', () => {
  it('resume 后 ↑ 重建有效占位符，原图可再次展开发送', () => {
    const chat = makeResumedChat();
    const internal = chat as unknown as {
      editor: { handleInput: (data: string) => void; getText: () => string };
      images: ImageAttachmentStore;
    };

    internal.editor.handleInput('\x1b[A');
    const recalled = internal.editor.getText();
    expect(recalled).toBe('看图 [image #1 (1×1)]');
    const extracted = extractImageContent(recalled, internal.images);
    expect(extracted.imageCount).toBe(1);
    expect(extracted.staleImageIds).toEqual([]);
    expect(extracted.content).toEqual([
      { type: 'text', text: '看图 ' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_1X1 } },
    ]);
  });

  it('压缩移除旧消息后释放导航持有的图片消息引用', () => {
    const chat = makeResumedChat();
    const internal = chat as unknown as {
      history: StoredMessage[];
      promptHistoryMessages: Array<StoredMessage | undefined>;
      appendWire: (event: unknown) => void;
    };
    expect(internal.promptHistoryMessages[0]?.origin.kind).toBe('user');

    internal.history.length = 0;
    internal.appendWire({ type: 'context.apply_compaction' });
    expect(internal.promptHistoryMessages).toEqual([undefined]);
  });
});
