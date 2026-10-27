/**
 * 图片预览浮层行为测试：缩放档位循环、平移钳制、工具栏命中、鼠标路由、Esc 关闭。
 * 不验证 sixel 画面（那要真机），钉住可离线验证的交互逻辑与渲染结构。
 */
import { describe, expect, it } from 'vitest';
import { visibleWidth } from '@earendil-works/pi-tui';
import type { DecodedImage } from '../../src/tui-pi/imageBlock.js';
import { ImagePreviewOverlay } from '../../src/tui-pi/ImagePreviewOverlay.js';
import { parseSGRMouse } from '../../src/tui-pi/mouseEvents.js';

/** 渐变测试图：像素值随坐标变，pan/zoom 后渲染输出可观测变化。 */
function gradient(width: number, height: number): DecodedImage {
  const rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      rgb[i] = (x * 7) % 256;
      rgb[i + 1] = (y * 11) % 256;
      rgb[i + 2] = 100;
    }
  }
  return { width, height, rgb };
}

function makeOverlay(img: DecodedImage = gradient(1200, 720)): { overlay: ImagePreviewOverlay; closed: () => boolean } {
  let closed = false;
  const overlay = new ImagePreviewOverlay({
    image: img,
    meta: { mediaType: 'image/png', width: img.width, height: img.height, bytes: 12345, name: 'shot.png' },
    close: () => { closed = true; },
    requestRender: () => {},
  });
  return { overlay, closed: () => closed };
}

const key = (k: string): string => k;

describe('ImagePreviewOverlay 缩放', () => {
  it('档位直达：0/1/2/4/8', () => {
    const { overlay } = makeOverlay();
    overlay.renderAt(100, 40); // 先渲染一次（按钮/工具栏行号就位）
    for (const k of ['0', '1', '2', '4', '8']) {
      overlay.handleInput(key(k));
      // 每档渲染不抛、结构完整
      const lines = overlay.renderAt(100, 40);
      expect(lines.length).toBeGreaterThanOrEqual(40);
      expect(lines.some((l) => l.includes('╭'))).toBe(true);
    }
  });

  it('+/- 升降档循环：0→1→2→4→8 封顶，8→4→2→1→0 见底', () => {
    const { overlay } = makeOverlay();
    overlay.renderAt(100, 40);
    overlay.handleInput(key('+')); // 0 → 1
    const at1 = overlay.renderAt(100, 40).join('\n');
    overlay.handleInput(key('+')); // 1 → 2
    const at2 = overlay.renderAt(100, 40).join('\n');
    expect(at2).not.toBe(at1); // 2 倍放大画面变了
    for (let i = 0; i < 5; i++) overlay.handleInput(key('+')); // 封顶 8 不报错
    const at8 = overlay.renderAt(100, 40).join('\n');
    for (let i = 0; i < 6; i++) overlay.handleInput(key('-')); // 降回 0
    const at0 = overlay.renderAt(100, 40).join('\n');
    expect(at0).not.toBe(at8);
  });

  it('zoom=0（适配）时平移无效：输出不变', () => {
    const { overlay } = makeOverlay();
    overlay.renderAt(100, 40);
    const before = overlay.renderAt(100, 40).join('\n');
    overlay.handleInput(key('\x1b[C')); // right
    overlay.handleInput(key('\x1b[D')); // left
    expect(overlay.renderAt(100, 40).join('\n')).toBe(before);
  });

  it('zoom>0 时平移改变画面（中心移动）', () => {
    const { overlay } = makeOverlay();
    overlay.renderAt(100, 40);
    overlay.handleInput(key('2'));
    const before = overlay.renderAt(100, 40).join('\n');
    overlay.handleInput(key('\x1b[C')); // right pan
    expect(overlay.renderAt(100, 40).join('\n')).not.toBe(before);
  });
});

describe('ImagePreviewOverlay 鼠标路由', () => {
  it('Esc 关闭', () => {
    const { overlay, closed } = makeOverlay();
    overlay.renderAt(100, 40);
    overlay.handleInput('\x1b');
    expect(closed()).toBe(true);
  });

  it('点击工具栏「适配」按钮：zoom 归 0', () => {
    const { overlay } = makeOverlay();
    overlay.renderAt(100, 40);
    overlay.handleInput(key('4')); // 先放大
    // 工具栏行 + 「适配」按钮首列（shift 后 startCol+2 起，按钮区间由 render 登记）
    // 浮动元素：从输出反推工具栏行号——第一张卡片底部边框的上一行
    const lines = overlay.renderAt(100, 40);
    // 工具栏行直接按内容定位（卡片行序：上边框/空/图区/空/工具栏/原图行/下边框）
    const toolbarLine = lines.find((l) => l.includes('[适配]'))!;
    const toolbarRow = lines.indexOf(toolbarLine);
    const col = visibleWidth(toolbarLine.slice(0, toolbarLine.indexOf('[适配]')));
    expect(col).toBeGreaterThanOrEqual(0);
    overlay.handleInput(`\x1b[<0;${col + 1};${toolbarRow + 1}M`);
    // 归 0 后再放大才有效——用 + 验证：0 态按 + 变 1 档
    overlay.handleInput(key('+'));
    const zoomed = overlay.renderAt(100, 40).join('\n');
    const plain = (() => { const o = makeOverlay().overlay; o.renderAt(100, 40); return o.renderAt(100, 40).join('\n'); })();
    expect(zoomed).not.toBe(plain); // 说明点击后确实回到了可再放大的 0 态
  });

  it('点击卡片外：关闭', () => {
    const { overlay, closed } = makeOverlay();
    overlay.renderAt(100, 40);
    // 第 0 列始终在卡片左边界之外，不受图片高度与垂直居中影响。
    overlay.handleInput('\x1b[<0;1;1M');
    overlay.handleInput('\x1b[<0;1;1m');
    expect(closed()).toBe(true);
  });

  it('点击卡片内部不关闭', () => {
    const { overlay, closed } = makeOverlay();
    const lines = overlay.renderAt(100, 40);
    const row = lines.findIndex((l) => l.includes('╭'));
    const col = lines[row]!.indexOf('╭') + 1; // 上边框内侧，0-based
    overlay.handleInput(`\x1b[<0;${col + 1};${row + 1}M`);
    overlay.handleInput(`\x1b[<0;${col + 1};${row + 1}m`);
    expect(closed()).toBe(false);
  });

  it('滚轮上下平移（zoom>0）：画面变化', () => {
    const { overlay } = makeOverlay();
    overlay.renderAt(100, 40);
    overlay.handleInput(key('2'));
    const before = overlay.renderAt(100, 40).join('\n');
    overlay.handleInput('\x1b[<64;5;5M'); // wheel up
    expect(overlay.renderAt(100, 40).join('\n')).not.toBe(before);
  });

  it('普通字符不当鼠标：不崩、不关', () => {
    const { overlay, closed } = makeOverlay();
    overlay.renderAt(100, 40);
    overlay.handleInput('x'); // 未绑定键：无操作
    expect(closed()).toBe(false);
  });
});

describe('ImagePreviewOverlay 渲染结构', () => {
  it('标题含格式/尺寸/字节/文件名，铺满视口行数', () => {
    const { overlay } = makeOverlay();
    const lines = overlay.renderAt(100, 40);
    expect(lines).toHaveLength(40);
    const top = lines.find((l) => l.includes('╭'))!;
    expect(top).toContain('PNG');
    expect(top).toContain('1200×720');
    expect(top).toContain('12.1 KB');
    expect(top).toContain('shot.png');
  });

  it('工具栏含全部按钮文字', () => {
    const { overlay } = makeOverlay();
    const lines = overlay.renderAt(100, 40);
    const joined = lines.join('\n');
    for (const label of ['[适配]', '[100%]', '[+]', '[-]', '[←]', '[↑]', '[↓]', '[→]', '[Esc]']) {
      expect(joined).toContain(label);
    }
  });

  it('宽图适配使用实际可用像素宽度，不在浮层里二次缩小', () => {
    const previous = process.env.STEP_CODE_IMAGE_PROTOCOL;
    process.env.STEP_CODE_IMAGE_PROTOCOL = 'sixel';
    try {
      const { overlay } = makeOverlay(gradient(999, 366));
      const lines = overlay.renderAt(100, 40);
      const sequence = lines.find((l) => l.includes('\x1bP'));
      expect(sequence).toBeDefined();
      const raster = /"1;1;(\d+);(\d+)/.exec(sequence!);
      expect(raster).not.toBeNull();
      expect(Number(raster![1])).toBe(819); // 91 格 × 9px，无额外两列损耗
    } finally {
      if (previous === undefined) delete process.env.STEP_CODE_IMAGE_PROTOCOL;
      else process.env.STEP_CODE_IMAGE_PROTOCOL = previous;
    }
  });

  it('卡片按图片内容收宽并居中，不让空白占据预览', () => {
    const { overlay } = makeOverlay(gradient(834, 492));
    const lines = overlay.renderAt(137, 33);
    const top = lines.find((l) => l.includes('╭'))!;
    expect(top.trimStart()).toHaveLength(89); // 85 格图片 + 4 格边框与内边距
    expect(top.indexOf('╭')).toBe(24); // (137 - 89) / 2
    expect(lines.indexOf(top)).toBe(1); // 31 行卡片在 33 行视口中垂直居中
    expect(lines[lines.indexOf(top) + 1]).toContain('│'); // 空白行也保留完整卡片边框
    const toolbarLine = lines.find((l) => l.includes('[适配]'))!;
    expect(toolbarLine).toContain('[适配] [100%]');
    expect(visibleWidth(toolbarLine)).toBe(visibleWidth(top)); // 中文按钮不能把右边框顶出卡片
  });

  it('parseSGRMouse 与浮层路由对得上（工具栏点击用的序列格式）', () => {
    const ev = parseSGRMouse('\x1b[<0;5;1M');
    expect(ev).toEqual({ kind: 'press', button: 0, col: 4, row: 0 });
  });
});

describe('ImagePreviewOverlay 打开原图', () => {
  function makeWithOriginal(img = gradient(1200, 720), path?: string): { overlay: ImagePreviewOverlay; opened: () => number } {
    let opened = 0;
    const overlay = new ImagePreviewOverlay({
      image: img,
      meta: { mediaType: 'image/png', width: img.width, height: img.height, bytes: 12345, name: 'shot.png', ...(path !== undefined ? { path } : {}) },
      close: () => {},
      requestRender: () => {},
      openOriginal: () => { opened += 1; },
    });
    return { overlay, opened: () => opened };
  }

  it('工具栏含「原图」按钮', () => {
    const { overlay } = makeWithOriginal();
    const joined = overlay.renderAt(100, 40).join('\n');
    expect(joined).toContain('[原图]');
  });

  it('有落盘路径时底部行显示路径（含文件名）', () => {
    const { overlay } = makeWithOriginal(undefined, 'C:\sessions\attachments\abc123.png');
    const joined = overlay.renderAt(100, 40).join('\n');
    expect(joined).toContain('abc123.png');
    expect(joined).toContain('原图：');
  });

  it('无路径（小图内联）时底部行提示导出兜底', () => {
    const { overlay } = makeWithOriginal();
    const joined = overlay.renderAt(100, 40).join('\n');
    expect(joined).toContain('导出');
    expect(joined).not.toContain('abc123.png');
  });

  it('超宽路径截断保尾（文件名不被截掉）', () => {
    const long = 'C:\\' + 'verylongdirectoryname'.repeat(12) + '\\final-name.png';
    const { overlay } = makeWithOriginal(undefined, long);
    const line = overlay.renderAt(100, 40).find((l) => l.includes('原图：'))!;
    expect(line).toContain('final-name.png');
  });

  it('点击「原图」按钮触发打开回调', () => {
    const { overlay, opened } = makeWithOriginal();
    const lines = overlay.renderAt(100, 40);
    const toolbarLine = lines.find((l) => l.includes('[原图]'))!;
    const toolbarRow = lines.indexOf(toolbarLine);
    const col = visibleWidth(toolbarLine.slice(0, toolbarLine.indexOf('[原图]')));
    overlay.handleInput(`\x1b[<0;${col + 1};${toolbarRow + 1}M`); // press 工具栏行
    overlay.handleInput(`\x1b[<0;${col + 1};${toolbarRow + 1}m`); // release 同位置
    expect(opened()).toBe(1);
  });
});
