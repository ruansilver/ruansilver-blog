import { join } from 'node:path';
import {
  analyzeImage,
  type ReadabilityMeasurements,
  type ReadabilityRegion,
} from './analyze-image.ts';

export const BACKGROUND_SOURCE_PREFIX = '/src/assets/bg/';
export const BACKGROUND_MANIFEST_VERSION = 1 as const;
export const DEFAULT_BACKGROUND_CONCURRENCY = 2;

export const BACKGROUND_VARIANT_SPECS = Object.freeze({
  thumbnail: Object.freeze({ width: 400, quality: 72 }),
  display: Object.freeze({ width: 1920, quality: 82 }),
  highDensity: Object.freeze({ width: 2560, quality: 82 }),
});

export type BackgroundVariantName = keyof typeof BACKGROUND_VARIANT_SPECS;

export interface BackgroundImageMetadata {
  src: string;
  width: number;
  height: number;
  format?: string;
}

export interface BackgroundSource {
  id: string;
  filePath: string;
  image: BackgroundImageMetadata;
}

export interface BackgroundVariant {
  src: string;
  width: number;
  height: number;
}

export interface BackgroundReadability {
  status: 'ok' | 'fallback';
  overall: ReadabilityRegion | null;
  center: ReadabilityRegion | null;
  lowerThird: ReadabilityRegion | null;
}

export interface BackgroundManifestEntry {
  id: string;
  width: number;
  height: number;
  variants: Record<BackgroundVariantName, BackgroundVariant>;
  readability: BackgroundReadability;
}

export interface BackgroundManifest {
  version: typeof BACKGROUND_MANIFEST_VERSION;
  backgrounds: BackgroundManifestEntry[];
}

export type OptimizeBackgroundImage = (
  source: BackgroundSource,
  name: BackgroundVariantName,
  spec: (typeof BACKGROUND_VARIANT_SPECS)[BackgroundVariantName],
) => Promise<BackgroundVariant>;

export interface BuildBackgroundManifestOptions {
  sources: BackgroundSource[];
  optimizeImage: OptimizeBackgroundImage;
  analyze?: (filePath: string) => Promise<ReadabilityMeasurements>;
  warn?: (message: string) => void;
  concurrency?: number;
}

type BackgroundModule = BackgroundImageMetadata | { default: BackgroundImageMetadata };

function imageMetadata(module: BackgroundModule): BackgroundImageMetadata {
  return 'default' in module ? module.default : module;
}

function compareIds(a: BackgroundSource, b: BackgroundSource): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function originalVariant(source: BackgroundSource): BackgroundVariant {
  return {
    src: source.image.src,
    width: source.image.width,
    height: source.image.height,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fallbackReadability(
  measurements: ReadabilityMeasurements | null,
  degraded: boolean,
): BackgroundReadability {
  return {
    status: degraded ? 'fallback' : 'ok',
    overall: measurements?.overall ?? null,
    center: measurements?.center ?? null,
    lowerThird: measurements?.lowerThird ?? null,
  };
}

function concurrencyLimit(value: number): number {
  return Math.min(4, Math.max(1, Math.floor(Number.isFinite(value) ? value : DEFAULT_BACKGROUND_CONCURRENCY)));
}

async function mapWithConcurrency<T, R>(
  values: T[],
  limit: number,
  mapper: (value: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let nextIndex = 0;

  const worker = async () => {
    while (nextIndex < values.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await mapper(values[index]);
    }
  };

  await Promise.all(Array.from(
    { length: Math.min(limit, values.length) },
    () => worker(),
  ));
  return results;
}

export function collectBackgroundSources(
  modules: Record<string, BackgroundModule>,
  projectRoot = process.cwd(),
): BackgroundSource[] {
  return Object.entries(modules)
    .filter(([id]) => (
      id.startsWith(BACKGROUND_SOURCE_PREFIX)
      && id.endsWith('.webp')
      && !id.slice(BACKGROUND_SOURCE_PREFIX.length).includes('/')
      && !id.slice(BACKGROUND_SOURCE_PREFIX.length).includes('\\')
    ))
    .map(([id, module]) => ({
      id,
      filePath: join(projectRoot, id.slice(1)),
      image: imageMetadata(module),
    }))
    .sort(compareIds);
}

async function buildEntry(
  source: BackgroundSource,
  optimizeImage: OptimizeBackgroundImage,
  analyze: (filePath: string) => Promise<ReadabilityMeasurements>,
  warn: (message: string) => void,
): Promise<BackgroundManifestEntry> {
  let degraded = false;
  const optimize = async (name: BackgroundVariantName): Promise<BackgroundVariant | null> => {
    try {
      return await optimizeImage(source, name, BACKGROUND_VARIANT_SPECS[name]);
    } catch (error) {
      degraded = true;
      warn(`[bg-manifest] ${source.id} 的 ${name} 变体生成失败，已降级：${errorMessage(error)}`);
      return null;
    }
  };

  const original = originalVariant(source);
  const display = await optimize('display') ?? original;
  const highDensity = await optimize('highDensity') ?? display;

  let measurements: ReadabilityMeasurements | null = null;
  let analysisFailed = false;
  try {
    measurements = await analyze(source.filePath);
  } catch (error) {
    degraded = true;
    analysisFailed = true;
    warn(`[bg-manifest] ${source.id} 的亮度分析失败，已降级：${errorMessage(error)}`);
  }
  const generatedThumbnail = analysisFailed ? null : await optimize('thumbnail');

  return {
    id: source.id,
    width: source.image.width,
    height: source.image.height,
    variants: {
      thumbnail: generatedThumbnail && !analysisFailed ? generatedThumbnail : display,
      display,
      highDensity,
    },
    readability: fallbackReadability(measurements, degraded),
  };
}

export async function buildBackgroundManifest({
  sources,
  optimizeImage,
  analyze = analyzeImage,
  warn = console.warn,
  concurrency = DEFAULT_BACKGROUND_CONCURRENCY,
}: BuildBackgroundManifestOptions): Promise<BackgroundManifest> {
  const orderedSources = [...sources].sort(compareIds);
  const backgrounds = await mapWithConcurrency(
    orderedSources,
    concurrencyLimit(concurrency),
    (source) => buildEntry(source, optimizeImage, analyze, warn),
  );

  return { version: BACKGROUND_MANIFEST_VERSION, backgrounds };
}
