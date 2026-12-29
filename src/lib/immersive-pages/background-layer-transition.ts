import type { BackgroundManifestEntry, BackgroundVariant } from '../immersive-backgrounds/manifest';

export const BACKGROUND_CROSSFADE_SETTLE_MS = 240;
const BACKGROUND_IMAGE_SIZES = '100vw';

export interface BackgroundPreloadImage {
  src: string;
  srcset?: string;
  sizes?: string;
  currentSrc?: string;
  complete?: boolean;
  naturalWidth?: number;
  decoding?: string;
  decode?: () => Promise<void>;
  onload: GlobalEventHandlers['onload'];
  onerror: GlobalEventHandlers['onerror'];
}

interface TransitionBackgroundLayersOptions {
  immediate?: boolean;
  reducedMotion?: boolean;
}

function responsiveVariants(entry: BackgroundManifestEntry): BackgroundVariant[] {
  const seenWidths = new Set<number>();
  return [entry.variants.display, entry.variants.highDensity]
    .sort((first, second) => first.width - second.width)
    .filter(({ src, width }) => {
      if (!src.startsWith('/_astro/') || seenWidths.has(width)) return false;
      seenWidths.add(width);
      return true;
    });
}

export function backgroundResponsiveSourceSet(entry: BackgroundManifestEntry): string {
  return responsiveVariants(entry).map(({ src, width }) => `${src} ${width}w`).join(', ');
}

function normalizeSelectedSource(source: string): string {
  if (!source) return '';
  const url = new URL(source, window.location.href);
  return `${url.pathname}${url.search}`;
}

async function decodeImage(image: BackgroundPreloadImage): Promise<void> {
  if (image.decode) {
    await image.decode();
    return;
  }
  if (image.complete && Number(image.naturalWidth) > 0) return;
  await new Promise<void>((resolve, reject) => {
    image.onload = () => resolve();
    image.onerror = () => reject(new Error('背景图片加载失败'));
  });
}

function setResponsiveSource(
  image: BackgroundPreloadImage,
  entry: BackgroundManifestEntry,
  fallbackSource = entry.variants.display.src,
): void {
  image.decoding = 'async';
  image.sizes = BACKGROUND_IMAGE_SIZES;
  image.srcset = backgroundResponsiveSourceSet(entry);
  image.src = fallbackSource;
}

export async function preloadResponsiveBackground(
  entry: BackgroundManifestEntry,
  imageFactory: () => BackgroundPreloadImage = () => new Image() as unknown as BackgroundPreloadImage,
): Promise<string> {
  const image = imageFactory();
  setResponsiveSource(image, entry);
  await decodeImage(image);
  const source = normalizeSelectedSource(image.currentSrc || image.src);
  if (!source.startsWith('/_astro/')) throw new Error('背景展示图不可用');
  return source;
}

function setLayerDimensions(image: HTMLImageElement, entry: BackgroundManifestEntry): void {
  image.width = entry.variants.display.width;
  image.height = entry.variants.display.height;
}

async function loadLayer(
  image: HTMLImageElement,
  entry: BackgroundManifestEntry,
  selectedSource: string,
): Promise<void> {
  setLayerDimensions(image, entry);
  setResponsiveSource(image, entry, selectedSource);
  await decodeImage(image);
}

function sourcesMatch(first: string, second: string): boolean {
  return normalizeSelectedSource(first) === normalizeSelectedSource(second);
}

// 每次选图仅持有一个过渡。取消时立即结束等待，已发出的解码在返回后核对归属。
export class BackgroundTransition {
  private cancelled = false;
  private finish?: () => void;

  cancel(): void {
    this.cancelled = true;
    this.finish?.();
  }

  private wait(delayMs: number): Promise<void> {
    return new Promise(resolve => {
      const finish = () => {
        window.clearTimeout(timer);
        this.finish = undefined;
        resolve();
      };
      const timer = window.setTimeout(finish, delayMs);
      this.finish = finish;
    });
  }

  /**
   * 保持旧 front 层可绘制，直到隐藏的 back 层按浏览器真实响应式候选完成解码。
   * back 淡入后再更新 front；因此任何异步等待阶段至少有一层保持可见。
   */
  async apply(
    picture: HTMLElement,
    entry: BackgroundManifestEntry,
    { immediate = false, reducedMotion = false }: TransitionBackgroundLayersOptions = {},
  ): Promise<boolean> {
    const front = picture.querySelector<HTMLImageElement>('[data-background-layer="front"]');
    const back = picture.querySelector<HTMLImageElement>('[data-background-layer="back"]');
    if (!front || !back || this.cancelled) return false;

    let selectedSource: string;
    try {
      selectedSource = await preloadResponsiveBackground(entry);
      if (this.cancelled) return false;
      if (front.complete && front.naturalWidth > 0 && sourcesMatch(front.currentSrc || front.src, selectedSource)) {
        return true;
      }
      await loadLayer(back, entry, selectedSource);
    } catch {
      return false;
    }

    if (this.cancelled) return false;
    const instant = immediate || reducedMotion;
    picture.classList.toggle('is-instant-switch', instant);
    picture.classList.add('is-crossfading');
    if (!instant) {
      await this.wait(BACKGROUND_CROSSFADE_SETTLE_MS);
      if (this.cancelled) return false;
    }

    try {
      await loadLayer(front, entry, selectedSource);
    } catch {
      if (!this.cancelled) picture.classList.remove('is-crossfading', 'is-instant-switch');
      return false;
    }

    if (this.cancelled) return false;
    picture.classList.remove('is-crossfading');
    if (instant) {
      await this.wait(0);
      if (this.cancelled) return false;
      picture.classList.remove('is-instant-switch');
    }
    return true;
  }
}
