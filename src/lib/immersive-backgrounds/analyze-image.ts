import sharp from 'sharp';

const DEFAULT_SAMPLE_SIZE = 256;

export interface ReadabilityRegion {
  mean: number;
  p10: number;
  p90: number;
  contrast: number;
}

export interface ReadabilityMeasurements {
  overall: ReadabilityRegion;
  center: ReadabilityRegion;
  lowerThird: ReadabilityRegion;
}

function linearizeSrgb(channel: number): number {
  const normalized = channel / 255;
  return normalized <= 0.04045
    ? normalized / 12.92
    : ((normalized + 0.055) / 1.055) ** 2.4;
}

function percentile(sorted: number[], position: number): number {
  const index = (sorted.length - 1) * position;
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (index - lower);
}

function rounded(value: number): number {
  return Number(value.toFixed(6));
}

function summarize(values: number[]): ReadabilityRegion {
  if (values.length === 0) throw new Error('亮度采样区域为空。');

  const sorted = [...values].sort((a, b) => a - b);
  const p10 = percentile(sorted, 0.1);
  const p90 = percentile(sorted, 0.9);
  const mean = values.reduce((total, value) => total + value, 0) / values.length;

  return {
    mean: rounded(mean),
    p10: rounded(p10),
    p90: rounded(p90),
    contrast: rounded((p90 + 0.05) / (p10 + 0.05)),
  };
}

/**
 * 把源图缩到有限采样尺寸后计算 WCAG 相对亮度。原图不会被解码成整幅 raw buffer，
 * 避免多张壁纸并行构建时把内存峰值放大到源分辨率量级。
 */
export async function analyzeImage(
  filePath: string,
  { sampleSize = DEFAULT_SAMPLE_SIZE }: { sampleSize?: number } = {},
): Promise<ReadabilityMeasurements> {
  const safeSampleSize = Math.max(1, Math.floor(sampleSize));
  const { data, info } = await sharp(filePath)
    .rotate()
    .resize({
      width: safeSampleSize,
      height: safeSampleSize,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .flatten({ background: { r: 0, g: 0, b: 0 } })
    .toColourspace('srgb')
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  if (info.channels < 3) throw new Error(`亮度采样需要 RGB 通道，实际为 ${info.channels}。`);

  const overall: number[] = [];
  const center: number[] = [];
  const lowerThird: number[] = [];
  const centerLeft = Math.floor(info.width * 0.25);
  const centerRight = Math.ceil(info.width * 0.75);
  const centerTop = Math.floor(info.height * 0.25);
  const centerBottom = Math.ceil(info.height * 0.75);
  const lowerThirdTop = Math.floor(info.height * (2 / 3));

  for (let y = 0; y < info.height; y += 1) {
    for (let x = 0; x < info.width; x += 1) {
      const offset = (y * info.width + x) * info.channels;
      const luminance = (
        0.2126 * linearizeSrgb(data[offset])
        + 0.7152 * linearizeSrgb(data[offset + 1])
        + 0.0722 * linearizeSrgb(data[offset + 2])
      );
      overall.push(luminance);
      if (x >= centerLeft && x < centerRight && y >= centerTop && y < centerBottom) {
        center.push(luminance);
      }
      if (y >= lowerThirdTop) lowerThird.push(luminance);
    }
  }

  return {
    overall: summarize(overall),
    center: summarize(center),
    lowerThird: summarize(lowerThird),
  };
}
