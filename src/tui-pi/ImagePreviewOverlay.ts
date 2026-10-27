/**
 * 图片预览浮层：点击转录区里的图片后打开，居中卡片 + 缩放 + 平移。
 *
 * 交互设计（对标实现）：Esc/q 或点击卡片外关闭；0 适配、1/2/4/8 直达缩放档、
 * +/- 升降档；方向键与 hjkl 平移；工具栏按钮可点（鼠标按行列命中）；滚轮上下
 * 平移、拖拽平移。zoom>0 时先裁原图再最近邻放大（见 imageInspection.ts），
 * 每个源像素是实心块，看代码截图时分毫毕现。底部一行显示原图落盘路径，
 * 「原图」按钮用系统默认程序打开（小图内联未落盘时先导出临时文件再打开）。
 *
 * 与基于布局树的框架（点击处理器挂节点、布局层算命中）不同，本方是 string[] 渲染：
 * 卡片几何由 render 现算并登记（工具栏行号与按钮列区间），handleMouse 按同一函数
 * 的产出做命中，保证「画的」与「点的」永远一致。
 */
import { matchesKey, truncateToWidth, visibleWidth, type Component } from '@earendil-works/pi-tui';
import { ImageBlock, type DecodedImage } from './imageBlock.js';
import {
  clampCenter,
  cropAndScale,
  fitImageCells,
  inspectionRegion,
  previewViewportPx,
  PREVIEW_ZOOM_LEVELS,
  type PreviewZoom,
} from './imageInspection.js';
import { parseSGRMouse } from './mouseEvents.js';
import { c } from './theme.js';

export interface PreviewImageMeta {
  readonly mediaType: string;
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
  readonly name?: string;
  /** 落盘的原图绝对路径（attach 时 offload 得到）；小图内联不落盘时为 undefined。 */
  readonly path?: string;
}

/** 卡片固定 chrome：上边框 + 下边框 + 工具栏 + 原图行 + 图片上下各一空行。 */
const CARD_CHROME_ROWS = 6;
const CARD_CHROME_COLS = 4;
const MIN_CARD_COLS = 45; // 紧凑工具栏实际显示宽度 41 列 + 两侧边框与内边距 4 列
/** 小于这个尺寸终端不弹预览（卡片放不下）：调用方应拦住。 */
export const PREVIEW_MIN_WIDTH = 50;
export const PREVIEW_MIN_HEIGHT = 16;

interface ToolbarButton {
  readonly label: string;
  readonly title: string;
  readonly startCol: number;
  readonly endCol: number;
  readonly run: () => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export class ImagePreviewOverlay implements Component {
  private zoom: PreviewZoom = 0;
  private center: { x: number; y: number };
  /** 最近一次 render 的工具栏行号（0-based，含补头空行）；-1 = 未渲染。 */
  private toolbarRow = -1;
  /** 最近一次 render 的工具栏按钮列区间（与画的同一来源）。 */
  private buttons: readonly ToolbarButton[] = [];
  /** 拖拽起点（press 时的行列与中心），drag 序列按位移累计。 */
  private dragFrom: { col: number; row: number; cx: number; cy: number } | null = null;

  private readonly image: DecodedImage;
  private readonly meta: PreviewImageMeta;
  private readonly close: () => void;
  private readonly requestRender: () => void;
  private readonly viewportRows: () => number;
  /** 最近一次渲染的卡片边界（组件坐标，半开区间），用于区分卡片内外点击。 */
  private cardBounds = { rowStart: -1, rowEnd: -1, colStart: -1, colEnd: -1 };
  /** 「原图」按钮：用系统默认程序打开原文件（PiChat 侧实现，含小图导出兜底）。 */
  private readonly openOriginal?: () => void;

  /**
   * Component 接口要求。预览内容是外部图片，没有内部缓存可失效：
   * zoom/center 每帧从状态现算，父容器重新渲染时天然拿到新值。
   */
  invalidate(): void {}

  constructor(opts: {
    image: DecodedImage;
    meta: PreviewImageMeta;
    close: () => void;
    requestRender: () => void;
    viewportRows?: () => number;
    openOriginal?: () => void;
  }) {
    this.image = opts.image;
    this.meta = opts.meta;
    this.close = opts.close;
    this.requestRender = opts.requestRender;
    this.viewportRows = opts.viewportRows ?? (() => 24);
    this.openOriginal = opts.openOriginal;
    this.center = { x: opts.image.width / 2, y: opts.image.height / 2 };
  }

  handleInput(data: string): void {
    const mouse = parseSGRMouse(data);
    if (mouse !== undefined) {
      this.handleMouse(mouse);
      return;
    }
    if (matchesKey(data, 'escape') || data === 'q') {
      this.close();
      return;
    }
    if (data === '0') this.setZoom(0);
    else if (data === '1' || data === '2' || data === '4' || data === '8') this.setZoom(Number(data) as PreviewZoom);
    else if (data === '+' || data === '=') this.setZoom(this.zoom === 0 ? 1 : Math.min(8, this.zoom * 2) as PreviewZoom);
    else if (data === '-' || data === '_') this.setZoom(this.zoom === 0 ? 0 : Math.max(1, this.zoom / 2) as PreviewZoom);
    else if (matchesKey(data, 'left') || data === 'h') this.pan(-1, 0);
    else if (matchesKey(data, 'right') || data === 'l') this.pan(1, 0);
    else if (matchesKey(data, 'up') || data === 'k') this.pan(0, -1);
    else if (matchesKey(data, 'down') || data === 'j') this.pan(0, 1);
    this.requestRender();
  }

  /** 鼠标交互：工具栏点击、滚轮平移、拖拽平移、点卡片外关闭。 */
  handleMouse(ev: ReturnType<typeof parseSGRMouse>): void {
    if (ev === undefined) return;
    if (ev.kind === 'wheel') {
      // 滚轮只平移不缩放：缩放档位是显式操作，滚轮误触改缩放比误触平移更难恢复
      if (ev.button === 4) this.pan(0, -1);
      if (ev.button === 5) this.pan(0, 1);
      this.requestRender();
      return;
    }
    if (ev.kind === 'press') {
      // 工具栏命中：行对得上、列落在按钮区间内
      if (ev.row === this.toolbarRow) {
        const btn = this.buttons.find((b) => ev.col >= b.startCol && ev.col < b.endCol);
        if (btn !== undefined) {
          btn.run();
          this.requestRender();
          return;
        }
      }
      // 拖拽起点记录（图片区内）
      this.dragFrom = { col: ev.col, row: ev.row, cx: this.center.x, cy: this.center.y };
      return;
    }
    if (ev.kind === 'drag' && this.dragFrom !== null && this.zoom > 0) {
      // 位移按「格 → 像素 / zoom」换算：拖动 1 格 = 视口移动 1 格像素
      const viewport = previewViewportPx(1, 1);
      const dx = (ev.col - this.dragFrom.col) * viewport.width / this.zoom;
      const dy = (ev.row - this.dragFrom.row) * viewport.height / this.zoom;
      this.center = clampCenter(this.image, previewViewportPx(this.imageCols, this.imageRows), this.zoom,
        { x: this.dragFrom.cx - dx, y: this.dragFrom.cy - dy });
      this.requestRender();
      return;
    }
    if (ev.kind === 'release') {
      // 单击（press 与 release 同行列同按钮）= 点卡片外关闭
      if (this.dragFrom !== null && this.dragFrom.col === ev.col && this.dragFrom.row === ev.row) {
        const b = this.cardBounds;
        const outside = ev.row < b.rowStart || ev.row >= b.rowEnd || ev.col < b.colStart || ev.col >= b.colEnd;
        if (outside) this.close();
      }
      this.dragFrom = null;
    }
  }

  /** 当前预览区格数（render 与拖拽换算共用，render 后有效）。 */
  private imageCols = 60;
  private imageRows = 20;

  private setZoom(next: PreviewZoom): void {
    if (next === this.zoom) return;
    this.zoom = next;
    if (next === 0) return;
    // zoom 切换后中心钳回新区域（视口变小，旧中心可能越界）
    this.center = clampCenter(this.image, previewViewportPx(this.imageCols, this.imageRows), next, this.center);
  }

  /** 平移一帧（视口的四分之一），zoom=0（适配）时不可平移。 */
  private pan(dx: number, dy: number): void {
    if (this.zoom === 0) return;
    const viewport = previewViewportPx(this.imageCols, this.imageRows);
    this.center = clampCenter(this.image, viewport, this.zoom, {
      x: this.center.x + (dx * viewport.width) / 4,
      y: this.center.y + (dy * viewport.height) / 4,
    });
  }

  /** 图片区格数：zoom=0 按图适配，zoom>0 用卡片内可用格数（裁剪填充）。 */
  private computeImageCells(maxCardCols: number, maxCardRows: number): { cols: number; rows: number } {
    const availCols = Math.max(1, maxCardCols - CARD_CHROME_COLS);
    const availRows = Math.max(1, maxCardRows - CARD_CHROME_ROWS);
    if (this.zoom === 0) {
      // fit：与 ImageBlock 内部同公式（fitImageCells），保证输出行数与预留一致
      return fitImageCells(this.image.width, this.image.height, availCols, availRows);
    }
    return { cols: availCols, rows: availRows };
  }

  render(width: number): string[] {
    return this.renderAt(width, Math.max(1, Math.floor(this.viewportRows())));
  }

  /** 按给定总行数渲染（overlay 拿到的就是视口行数；测试可直接给行数）。 */
  renderAt(width: number, totalRows: number): string[] {
    const maxCardCols = Math.max(MIN_CARD_COLS, Math.min(width, Math.max(MIN_CARD_COLS, Math.floor(width * 0.95))));
    const maxCardRows = Math.max(6, Math.min(totalRows, Math.max(6, Math.floor(totalRows * 0.95))));
    const { cols, rows } = this.computeImageCells(maxCardCols, maxCardRows);
    this.imageCols = cols;
    this.imageRows = rows;

    // 图片行：zoom=0 整图 fit；zoom>0 裁剪 + 最近邻放大到区满。
    // 两个分支都传 maxHeightCells=rows：ImageBlock 的内部 fit 与 computeImageCells
    // 同公式，保证输出行数与卡片预留一致（卡片几何依赖图片实际行数）。
    const imageLines = this.zoom === 0
      ? new ImageBlock(this.image, cols, rows).render(cols + 2)
      : new ImageBlock(
          cropAndScale(this.image, inspectionRegion(this.image, previewViewportPx(cols, rows), this.zoom, this.center), cols * 9, rows * 18),
          cols,
          rows,
        ).render(cols + 2);

    // 适配档让卡片随图片内容收宽；放大档需要完整视口平移，保留最大卡片。
    const cardCols = this.zoom === 0
      ? Math.max(MIN_CARD_COLS, Math.min(maxCardCols, cols + CARD_CHROME_COLS))
      : maxCardCols;
    const imageLeftPad = Math.max(0, Math.floor((cardCols - CARD_CHROME_COLS - cols) / 2));
    const title = `${this.meta.mediaType.replace(/^image\//u, '').toUpperCase()} · ${this.meta.width}×${this.meta.height} · ${formatBytes(this.meta.bytes)}${this.zoom === 0 ? '' : ` · ${this.zoom * 100}%`}${this.meta.name !== undefined && this.meta.name !== '' ? ` · ${this.meta.name}` : ''}`;
    const topBorder = borderTitleRow(title, cardCols);
    const toolbar = this.buildToolbar(cardCols);
    const blankRow = `│ ${' '.repeat(Math.max(0, cardCols - CARD_CHROME_COLS))} │`;

    // 组装卡片行
    const card: string[] = [topBorder, blankRow];
    for (const l of imageLines) card.push(this.frameImageLine(l, cardCols, cols, imageLeftPad));
    card.push(blankRow);
    card.push(toolbar.text);
    card.push(this.originalRow(cardCols));
    card.push('╰' + '─'.repeat(Math.max(0, cardCols - 2)) + '╯');
    // 工具栏在卡片内的行号（卡片从 topPad 开始）
    const toolbarRowInCard = 2 + imageLines.length + 1;

    const topPad = Math.max(0, Math.floor((totalRows - card.length) / 2));
    const leftPad = Math.max(0, Math.floor((width - cardCols) / 2));
    this.cardBounds = {
      rowStart: topPad,
      rowEnd: topPad + card.length,
      colStart: leftPad,
      colEnd: leftPad + cardCols,
    };
    const pad = ' '.repeat(leftPad);
    const out: string[] = [];
    for (let i = 0; i < topPad; i++) out.push('');
    for (const line of card) out.push(pad + line);
    while (out.length < totalRows) out.push('');
    this.toolbarRow = topPad + toolbarRowInCard;
    this.buttons = toolbar.buttons.map((b) => ({ ...b, startCol: b.startCol + leftPad, endCol: b.endCol + leftPad }));
    return out;
  }

  /** 图片行进边框并居中：控制序列不参与宽度估算，留白直接按已知格数计算。 */
  private frameImageLine(line: string, cardCols: number, imageCols: number, leftPad: number): string {
    const rightPad = Math.max(0, cardCols - CARD_CHROME_COLS - imageCols - leftPad);
    return `│ ${' '.repeat(leftPad)}${line}${' '.repeat(rightPad)} │`;
  }

  /** 工具栏：画的与点的同一份数据。 */
  private buildToolbar(cardCols: number): { text: string; buttons: ToolbarButton[] } {
    const mk = (label: string, title: string, run: () => void) => ({ label, title, run });
    const openOriginal = (): void => this.openOriginal?.();
    const defs = [
      mk('适配', '整图放入预览区', () => this.setZoom(0)),
      mk('100%', '原始像素 1:1', () => this.setZoom(1)),
      mk('+', '放大', () => this.setZoom(this.zoom === 0 ? 1 : Math.min(8, this.zoom * 2) as PreviewZoom)),
      mk('-', '缩小', () => this.setZoom(this.zoom === 0 ? 0 : Math.max(1, this.zoom / 2) as PreviewZoom)),
      mk('←', '左移', () => this.pan(-1, 0)),
      mk('↑', '上移', () => this.pan(0, -1)),
      mk('↓', '下移', () => this.pan(0, 1)),
      mk('→', '右移', () => this.pan(1, 0)),
      mk('原图', '用系统默认程序打开原文件', openOriginal),
      mk('Esc', '关闭预览', () => this.close()),
    ];
    const buttons: ToolbarButton[] = [];
    const gap = cardCols >= 60 ? ' ' : ''; // 窄卡片保留紧凑模式，宽卡片避免按钮挤成一团
    let col = 0;
    let text = '';
    for (const d of defs) {
      const cell = `[${d.label}]`;
      const cellWidth = visibleWidth(cell); // 中文按钮按终端显示宽度计，不用 JS 字符数
      if (text !== '') {
        text += gap;
        col += gap.length;
      }
      buttons.push({ ...d, startCol: col, endCol: col + cellWidth });
      const active = d.label === '100%' ? this.zoom === 1 : d.label === '适配' ? this.zoom === 0 : false;
      text += active ? c.bold(cell) : cell;
      col += cellWidth;
    }
    // 居中
    const pad = Math.max(0, Math.floor((cardCols - CARD_CHROME_COLS - col) / 2));
    const shifted = buttons.map((b) => ({ ...b, startCol: b.startCol + pad + 2, endCol: b.endCol + pad + 2 }));
    return { text: `│ ${' '.repeat(pad)}${text}${' '.repeat(Math.max(0, cardCols - CARD_CHROME_COLS - pad - col))} │`, buttons: shifted };
  }
  /**
   * 底部原图行：显示落盘路径（小图内联时提示导出兜底）。
   * 路径可能超宽：保「原图：」标签与尾部（文件名在尾），中间省略——只截尾会把
   * 标签一起吃掉，用户看到一行莫名的不明路径开头。
   */
  private originalRow(cardCols: number): string {
    const inner = Math.max(1, cardCols - CARD_CHROME_COLS);
    const label = '原图：';
    const raw = this.meta.path !== undefined && this.meta.path !== ''
      ? `${label}${this.meta.path}`
      : '原图：未落盘（小图内联），点 [原图] 导出并打开';
    let text: string;
    if (visibleWidth(raw) <= inner) {
      text = raw;
    } else if (raw.startsWith(label)) {
      const keep = Math.max(1, inner - visibleWidth(label) - 1); // 留 1 列 ellipsis
      text = `${label}…${tailChars(raw, keep)}`;
    } else {
      text = truncateToWidth(raw, inner, '…');
    }
    return `│ ${text}${' '.repeat(Math.max(0, inner - visibleWidth(text)))} │`;
  }
}

/** 取字符串尾部 n 个字符（路径辨识信息在尾部）。 */
function tailChars(raw: string, n: number): string {
  const chars = [...raw];
  return chars.slice(Math.max(0, chars.length - n)).join('');
}

/** `╭─── title ───╮`，标题已由调用方备好。 */
function borderTitleRow(title: string, cardCols: number): string {
  if (cardCols < 2) return cardCols === 1 ? '╭' : '';
  const inner = Math.max(0, cardCols - 2);
  const text = truncateToWidth(title, Math.max(0, inner - 4));
  const labelled = text === '' ? '' : ` ${text} `;
  const fill = Math.max(0, inner - visibleWidth(labelled));
  const left = Math.floor(fill / 2);
  return `╭${'─'.repeat(left)}${labelled}${'─'.repeat(fill - left)}╮`;
}

export { PREVIEW_ZOOM_LEVELS };
