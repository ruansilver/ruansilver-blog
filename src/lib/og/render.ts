// 构建期 OG 卡片渲染：satori(vnode → SVG) + sharp(SVG → PNG)。
// 仅在 `astro build` 预渲染 /og/*.png 端点时于 Node 运行，不进 workerd 包。
// 设计 = 站点「编辑刊头」：深底 + 四角裁切角标 + 青色门楣 + 巨号标题 + 黄色扫线 + 头像/handle/VOL 元信息。
import satori from 'satori';
import sharp from 'sharp';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const FONT_DIR = join(process.cwd(), 'src', 'assets', 'og-fonts');

let _fonts: { name: string; data: Buffer; weight: number; style: 'normal' }[] | null = null;
function fonts() {
  if (!_fonts) {
    _fonts = [
      { name: 'Noto Sans SC', data: readFileSync(join(FONT_DIR, 'NotoSansSC-700-subset.ttf')), weight: 700, style: 'normal' },
      { name: 'IBM Plex Mono', data: readFileSync(join(FONT_DIR, 'IBMPlexMono-Medium.ttf')), weight: 500, style: 'normal' },
    ];
  }
  return _fonts;
}

// 头像（裁成正方，base64 内联）；读不到则降级为青色圆。memo 一次。
let _avatar: string | null | undefined;
async function avatarDataUri() {
  if (_avatar !== undefined) return _avatar;
  try {
    const buf = readFileSync(join(process.cwd(), 'public', 'img', 'avatar.jpg'));
    const png = await sharp(buf).resize(128, 128, { fit: 'cover' }).png().toBuffer();
    _avatar = `data:image/png;base64,${png.toString('base64')}`;
  } catch {
    _avatar = null;
  }
  return _avatar;
}

const BG = '#070A0B', INK = '#F0F2EE', TEAL = '#1AE3C9', YELLOW = '#FFE14D', MUTED = '#7E8884';

// 极简 vnode 构造器（satori 接受 {type, props:{style, children}} 形态）
type Node = { type: string; props: Record<string, unknown> };
const el = (type: string, style: Record<string, unknown>, children?: unknown): Node => ({
  type,
  props: children === undefined ? { style } : { style, children },
});
const corner = (side: Record<string, unknown>): Node => el('div', { position: 'absolute', width: 46, height: 46, ...side });

// 按标题长度自适应字号（中文为主）
function titleSize(t: string) {
  const n = [...t].length;
  if (n <= 10) return 92;
  if (n <= 16) return 78;
  if (n <= 24) return 64;
  if (n <= 34) return 54;
  return 46;
}

export interface CardOpts { kicker: string; title: string; meta: string; }

export async function renderCard({ kicker, title, meta }: CardOpts): Promise<Buffer> {
  const avatar = await avatarDataUri();

  const avatarNode: Node = avatar
    ? ({ type: 'img', props: { src: avatar, width: 66, height: 66, style: { borderRadius: 66, border: `2px solid ${INK}` } } } as Node)
    : el('div', { width: 66, height: 66, borderRadius: 66, backgroundColor: TEAL });

  const root = el(
    'div',
    {
      position: 'relative', display: 'flex', flexDirection: 'column', justifyContent: 'space-between',
      width: 1200, height: 630, backgroundColor: BG,
      paddingTop: 76, paddingBottom: 76, paddingLeft: 88, paddingRight: 88,
      fontFamily: 'Noto Sans SC',
    },
    [
      // 四角裁切角标：tl/tr/bl 青，br 黄
      corner({ left: 34, top: 34, borderLeft: `3px solid ${TEAL}`, borderTop: `3px solid ${TEAL}` }),
      corner({ right: 34, top: 34, borderRight: `3px solid ${TEAL}`, borderTop: `3px solid ${TEAL}` }),
      corner({ left: 34, bottom: 34, borderLeft: `3px solid ${TEAL}`, borderBottom: `3px solid ${TEAL}` }),
      corner({ right: 34, bottom: 34, borderRight: `3px solid ${YELLOW}`, borderBottom: `3px solid ${YELLOW}` }),

      // 门楣：青色 mono kicker + 细线
      el('div', { display: 'flex', flexDirection: 'column' }, [
        el('div', { fontFamily: 'IBM Plex Mono', fontWeight: 500, fontSize: 28, color: TEAL, letterSpacing: 1 }, kicker),
        el('div', { marginTop: 18, width: 132, height: 3, backgroundColor: TEAL }),
      ]),

      // 标题 + 黄色扫线
      el('div', { display: 'flex', flexDirection: 'column' }, [
        el('div', { fontWeight: 700, fontSize: titleSize(title), lineHeight: 1.24, color: INK, maxWidth: 1024 }, title),
        el('div', { marginTop: 26, width: 230, height: 13, backgroundColor: YELLOW }),
      ]),

      // 底排：头像 + handle / VOL 元信息
      el('div', { display: 'flex', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }, [
        el('div', { display: 'flex', flexDirection: 'row', alignItems: 'center' }, [
          avatarNode,
          el('div', { marginLeft: 22, fontFamily: 'IBM Plex Mono', fontWeight: 500, fontSize: 36, color: INK }, 'ruansilver'),
        ]),
        el('div', { fontFamily: 'IBM Plex Mono', fontWeight: 500, fontSize: 27, color: MUTED }, meta),
      ]),
    ],
  );

  const svg = await satori(root as unknown as Parameters<typeof satori>[0], { width: 1200, height: 630, fonts: fonts() });
  return await sharp(Buffer.from(svg)).png().toBuffer();
}
