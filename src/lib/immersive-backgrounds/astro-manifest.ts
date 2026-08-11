import type { ImageMetadata } from 'astro';
import { getImage } from 'astro:assets';
import { collectAstroBackgroundSources } from './astro-background-sources';
import {
  BACKGROUND_VARIANT_SPECS,
  buildBackgroundManifest,
  type BackgroundManifest,
  type BackgroundSource,
  type BackgroundVariant,
  type BackgroundVariantName,
  type OptimizeBackgroundImage,
} from './manifest';

const optimizeAstroBackground: OptimizeBackgroundImage = async (
  source: BackgroundSource,
  name: BackgroundVariantName,
): Promise<BackgroundVariant> => {
  const spec = BACKGROUND_VARIANT_SPECS[name];
  const width = Math.min(spec.width, source.image.width);
  const height = Math.round(source.image.height * (width / source.image.width));
  const result = await getImage({
    src: source.image as ImageMetadata,
    width,
    format: 'webp',
    quality: spec.quality,
  });

  return { src: result.src, width, height };
};

async function createAstroBackgroundManifest(): Promise<BackgroundManifest> {
  return buildBackgroundManifest({
    sources: collectAstroBackgroundSources(),
    optimizeImage: optimizeAstroBackground,
  });
}

let buildManifestPromise: Promise<BackgroundManifest> | null = null;

/**
 * Astro 图片管线的构建期单一入口。
 *
 * 生产构建中复用同一个 Promise，确保页面和 JSON 端点不会各跑一遍图片分析；
 * dev 下不跨请求缓存，图库发生 HMR 后能立即反映最新文件。
 */
export function getAstroBackgroundManifest(): Promise<BackgroundManifest> {
  if (!import.meta.env.PROD) return createAstroBackgroundManifest();
  if (!buildManifestPromise) {
    buildManifestPromise = createAstroBackgroundManifest().catch((error) => {
      buildManifestPromise = null;
      throw error;
    });
  }
  return buildManifestPromise;
}
