import type Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import {
  ImageAttachmentStore,
  extractImageContent,
  formatImagePathText,
  formatPlaceholder,
  isImagePathMarker,
  recallUserInput,
} from '../../src/chat/imageAttachment.js';

const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

describe('formatPlaceholder', () => {
  it('生成固定英文占位符', () => {
    expect(formatPlaceholder(1, 1920, 1080)).toBe('[image #1 (1920×1080)]');
  });
});

describe('ImageAttachmentStore', () => {
  it('add 自增 id 并返回占位符', () => {
    const s = new ImageAttachmentStore();
    const a = s.add('AAAA', 'image/png', 640, 480);
    const b = s.add('BBBB', 'image/png', 100, 200);
    expect(a.id).toBe(1);
    expect(b.id).toBe(2);
    expect(a.placeholder).toBe('[image #1 (640×480)]');
    expect(s.size()).toBe(2);
  });

  it('clear 后 id 不复用，旧占位符标记为失效', () => {
    const s = new ImageAttachmentStore();
    const first = s.add('X', 'image/png', 1, 1);
    s.clear();
    const second = s.add('Y', 'image/png', 1, 1);
    expect(s.size()).toBe(1);
    expect(second.id).toBe(2);
    expect(extractImageContent(first.placeholder, s).staleImageIds).toEqual([1]);
    expect(extractImageContent(second.placeholder, s).staleImageIds).toEqual([]);
  });

  it('add 带 path 时附件携带落盘路径', () => {
    const s = new ImageAttachmentStore();
    const a = s.add('BIG', 'image/png', 1920, 1080, 'C:/x/attachments/abc.png');
    expect(a.path).toBe('C:/x/attachments/abc.png');
    expect(s.get(1)!.path).toBe('C:/x/attachments/abc.png');
  });

  it('add 不传 path 时附件无路径字段（小图内联场景）', () => {
    const s = new ImageAttachmentStore();
    const a = s.add('SMALL', 'image/png', 10, 10);
    expect(a.path).toBeUndefined();
    expect('path' in a).toBe(false);
  });

  it('activeIds 只返回文本里仍存在的占位符 id，按序去重', () => {
    const s = new ImageAttachmentStore();
    const a = s.add('A', 'image/png', 10, 10);
    const b = s.add('B', 'image/png', 20, 20);
    const text = `看 ${b.placeholder} 和 ${a.placeholder} 还有 ${b.placeholder}`;
    expect(s.activeIds(text)).toEqual([2, 1]); // 按出现顺序、去重
  });

  it('activeIds 忽略已删除/不存在的占位符', () => {
    const s = new ImageAttachmentStore();
    const a = s.add('A', 'image/png', 10, 10);
    // 手打一个不存在的 #99
    expect(s.activeIds(`${a.placeholder} [image #99 (1×1)]`)).toEqual([1]);
  });
});

describe('extractImageContent', () => {
  it('无占位符时返回纯文本', () => {
    const s = new ImageAttachmentStore();
    const r = extractImageContent('普通消息', s);
    expect(r.imageCount).toBe(0);
    expect(r.content).toBe('普通消息');
    expect(r.displayText).toBe('普通消息');
  });

  it('占位符展开为 image block，文本保留为 text block', () => {
    const s = new ImageAttachmentStore();
    const a = s.add('BASE64DATA', 'image/png', 800, 600);
    const r = extractImageContent(`看这张 ${a.placeholder} 谢谢`, s);
    expect(r.imageCount).toBe(1);
    const blocks = r.content as Anthropic.ContentBlockParam[];
    expect(Array.isArray(blocks)).toBe(true);
    const img = blocks.find((b) => b.type === 'image') as Anthropic.ImageBlockParam;
    expect(img.source).toMatchObject({ type: 'base64', media_type: 'image/png', data: 'BASE64DATA' });
    const texts = blocks.filter((b) => b.type === 'text').map((b) => (b as Anthropic.TextBlockParam).text);
    expect(texts.join('')).toContain('看这张');
    expect(texts.join('')).toContain('谢谢');
    // 展示文本折叠掉占位符
    expect(r.displayText).not.toContain('[image #');
  });

  it('多张图片按顺序展开', () => {
    const s = new ImageAttachmentStore();
    const a = s.add('A', 'image/png', 1, 1);
    const b = s.add('B', 'image/jpeg', 2, 2);
    const r = extractImageContent(`${a.placeholder}${b.placeholder}`, s);
    expect(r.imageCount).toBe(2);
    const imgs = (r.content as Anthropic.ContentBlockParam[]).filter((x) => x.type === 'image');
    expect(imgs.length).toBe(2);
  });

  it('用户手打的未知占位符留作文本，不误报为失效附件', () => {
    const s = new ImageAttachmentStore();
    const r = extractImageContent('手打 [image #77 (5×5)] 文字', s);
    expect(r.imageCount).toBe(0);
    expect(r.staleImageIds).toEqual([]);
    expect(r.content).toBe('手打 [image #77 (5×5)] 文字');
  });

  it('同一会话内回顾后重发仍展开同一张原图', () => {
    const s = new ImageAttachmentStore();
    const a = s.add('BASE64DATA', 'image/png', 800, 600);
    const first = extractImageContent(a.placeholder, s);
    const resent = extractImageContent(a.placeholder, s);
    expect(first.imageCount).toBe(1);
    expect(resent.imageCount).toBe(1);
    expect(resent.staleImageIds).toEqual([]);
    expect((resent.content as Anthropic.ContentBlockParam[])[0]).toMatchObject({ type: 'image' });
  });

  it('不支持的 mediaType 回落 image/png', () => {
    const s = new ImageAttachmentStore();
    const a = s.add('Z', 'image/bmp', 3, 3);
    const r = extractImageContent(a.placeholder, s);
    const img = (r.content as Anthropic.ContentBlockParam[]).find((b) => b.type === 'image') as Anthropic.ImageBlockParam;
    expect(img.source).toMatchObject({ media_type: 'image/png' });
  });
});

describe('recallUserInput', () => {
  it('同会话回顾复用原附件，并不把路径机器标记带回输入框', () => {
    const s = new ImageAttachmentStore();
    const a = s.add('BASE64DATA', 'image/png', 800, 600);
    const content: Anthropic.MessageParam['content'] = [
      { type: 'text', text: '看图 ' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'BASE64DATA' } },
      { type: 'text', text: ' 继续说' },
      { type: 'text', text: formatImagePathText(['C:/x/a.png'])! },
    ];
    const r = recallUserInput(content, s);
    expect(r).toEqual({ text: `看图 ${a.placeholder} 继续说`, missingImageCount: 0 });
    expect(s.size()).toBe(1);
    expect(extractImageContent(r.text, s).imageCount).toBe(1);
  });

  it('clear 后从历史图片块重新登记有效占位符，可立即重发', () => {
    const s = new ImageAttachmentStore();
    s.add(PNG_1X1, 'image/png', 1, 1);
    s.clear();
    const content: Anthropic.MessageParam['content'] = [
      { type: 'text', text: '重发 ' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_1X1 } },
    ];
    const r = recallUserInput(content, s);
    expect(r.missingImageCount).toBe(0);
    expect(r.text).toBe(`重发 ${s.get(2)!.placeholder}`);
    const resent = extractImageContent(r.text, s);
    expect(resent.imageCount).toBe(1);
    expect(resent.staleImageIds).toEqual([]);
    expect(resent.content).toEqual([
      { type: 'text', text: '重发 ' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_1X1 } },
    ]);
  });

  it('resume 后的 stepref 先还原附件，再生成可发送占位符', () => {
    const s = new ImageAttachmentStore();
    const attachments = {
      rehydrate: (cwd: string, ref: string) => {
        expect(cwd).toBe('C:/work');
        expect(ref).toBe('stepref:abc');
        return PNG_1X1;
      },
      pathFor: () => 'C:/sessions/attachments/abc.png',
    };
    const content: Anthropic.MessageParam['content'] = [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'stepref:abc' } },
    ];
    const r = recallUserInput(content, s, attachments, 'C:/work');
    expect(r).toEqual({ text: s.get(1)!.placeholder, missingImageCount: 0 });
    expect(s.get(1)!.path).toBe('C:/sessions/attachments/abc.png');
    expect(extractImageContent(r.text, s).imageCount).toBe(1);
  });

  it('附件文件缺失时报告数量，不伪造可发送图片', () => {
    const s = new ImageAttachmentStore();
    const attachments = {
      rehydrate: () => null,
      pathFor: () => { throw new Error('缺失附件不应再次落盘'); },
    };
    const content: Anthropic.MessageParam['content'] = [
      { type: 'text', text: '只剩文本' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'stepref:missing' } },
    ];
    const r = recallUserInput(content, s, attachments, 'C:/work');
    expect(r).toEqual({ text: '只剩文本', missingImageCount: 1 });
    expect(s.size()).toBe(0);
  });
});

describe('formatImagePathText', () => {
  it('无路径时返回 undefined', () => {
    expect(formatImagePathText([])).toBeUndefined();
  });

  it('单路径一行，固定英文机器标记（含只读语义子句）', () => {
    expect(formatImagePathText(['C:/x/a.png'])).toBe(
      'Attached image file: C:/x/a.png (read-only session file; open it with read_media)',
    );
  });

  it('多路径各一行，顺序保持', () => {
    const text = formatImagePathText(['C:/a.png', 'C:/b.png'])!;
    expect(text.split('\n')).toEqual([
      'Attached image file: C:/a.png (read-only session file; open it with read_media)',
      'Attached image file: C:/b.png (read-only session file; open it with read_media)',
    ]);
  });
});

describe('isImagePathMarker', () => {
  it('整段都是路径标记时为 true', () => {
    expect(
      isImagePathMarker('Attached image file: C:/a.png (read-only session file; open it with read_media)'),
    ).toBe(true);
    expect(
      isImagePathMarker(
        'Attached image file: C:/a.png (read-only session file; open it with read_media)\nAttached image file: C:/b.png (read-only session file; open it with read_media)',
      ),
    ).toBe(true);
  });

  it('混有普通文本、空段、其它前缀时为 false', () => {
    expect(isImagePathMarker('看这张图\nAttached image file: C:/a.png (...)')).toBe(false);
    expect(isImagePathMarker('Attached image fileX: C:/a.png')).toBe(false);
    expect(isImagePathMarker('')).toBe(false);
    expect(isImagePathMarker('   \n  ')).toBe(false);
  });
});
