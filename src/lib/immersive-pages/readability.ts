import type { ReadabilityRegion } from '../immersive-backgrounds/analyze-image.ts';

export const LIGHT_TEXT_COLOR = '#f4f7f5';
export const DARK_TEXT_COLOR = '#111719';
export const MAX_LOCAL_OVERLAY = 0.6;
// L-3 实际壁纸标定：不把自动结果卡在 WCAG 最低线，为缩放、量化和蒙层边缘留出安全余量。
export const AUTO_TIME_TARGET_CONTRAST = 3.5;
export const AUTO_MICROCOPY_TARGET_CONTRAST = 5;

export type ReadabilityTone = 'light' | 'dark';

export interface ReadabilityDecision {
  tone: ReadabilityTone;
  textColor: string;
  overlayColor: '0 0 0' | '255 255 255';
  overlayOpacity: number;
  shadow: boolean;
  estimatedContrast: number;
  targetContrast: number;
}

export interface ImmersiveReadability {
  time: ReadabilityDecision;
  microcopy: ReadabilityDecision;
}

function srgbChannel(value: number): number {
  const channel = value / 255;
  return channel <= 0.04045
    ? channel / 12.92
    : ((channel + 0.055) / 1.055) ** 2.4;
}

function colorLuminance(hex: string): number {
  const value = Number.parseInt(hex.slice(1), 16);
  const red = srgbChannel((value >> 16) & 0xff);
  const green = srgbChannel((value >> 8) & 0xff);
  const blue = srgbChannel(value & 0xff);
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

export const LIGHT_TEXT_LUMINANCE = colorLuminance(LIGHT_TEXT_COLOR);
export const DARK_TEXT_LUMINANCE = colorLuminance(DARK_TEXT_COLOR);

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

export function contrastRatio(first: number, second: number): number {
  const lighter = Math.max(first, second);
  const darker = Math.min(first, second);
  return (lighter + 0.05) / (darker + 0.05);
}

function lightCandidate(region: ReadabilityRegion, target: number): ReadabilityDecision {
  const maximumBackground = (LIGHT_TEXT_LUMINANCE + 0.05) / target - 0.05;
  const requiredOpacity = region.p90 <= maximumBackground
    ? 0
    : 1 - maximumBackground / Math.max(region.p90, Number.EPSILON);
  const overlayOpacity = clamp(requiredOpacity, 0, MAX_LOCAL_OVERLAY);
  const adjustedBackground = region.p90 * (1 - overlayOpacity);
  const estimatedContrast = contrastRatio(LIGHT_TEXT_LUMINANCE, adjustedBackground);

  return {
    tone: 'light',
    textColor: LIGHT_TEXT_COLOR,
    overlayColor: '0 0 0',
    overlayOpacity,
    shadow: estimatedContrast + 1e-6 < target,
    estimatedContrast,
    targetContrast: target,
  };
}

function darkCandidate(region: ReadabilityRegion, target: number): ReadabilityDecision {
  const minimumBackground = target * (DARK_TEXT_LUMINANCE + 0.05) - 0.05;
  const requiredOpacity = region.p10 >= minimumBackground
    ? 0
    : (minimumBackground - region.p10) / Math.max(1 - region.p10, Number.EPSILON);
  const overlayOpacity = clamp(requiredOpacity, 0, MAX_LOCAL_OVERLAY);
  const adjustedBackground = region.p10 + (1 - region.p10) * overlayOpacity;
  const estimatedContrast = contrastRatio(DARK_TEXT_LUMINANCE, adjustedBackground);

  return {
    tone: 'dark',
    textColor: DARK_TEXT_COLOR,
    overlayColor: '255 255 255',
    overlayOpacity,
    shadow: estimatedContrast + 1e-6 < target,
    estimatedContrast,
    targetContrast: target,
  };
}

function fallbackDecision(target: number): ReadabilityDecision {
  return {
    tone: 'light',
    textColor: LIGHT_TEXT_COLOR,
    overlayColor: '0 0 0',
    overlayOpacity: 0.42,
    shadow: true,
    estimatedContrast: target,
    targetContrast: target,
  };
}

/**
 * 用区域的 p10 / p90 做保守选择：深字守最暗处，浅字守最亮处。
 * 若 60% 局部蒙层仍无法覆盖高频极端，标记 shadow 启用字形周边的柔和高对比光晕。
 */
export function decideRegionReadability(
  region: ReadabilityRegion | null | undefined,
  targetContrast: number,
): ReadabilityDecision {
  if (!region) return fallbackDecision(targetContrast);

  const light = lightCandidate(region, targetContrast);
  const dark = darkCandidate(region, targetContrast);
  const lightPasses = !light.shadow;
  const darkPasses = !dark.shadow;

  if (lightPasses && darkPasses) {
    if (light.overlayOpacity !== dark.overlayOpacity) {
      return light.overlayOpacity < dark.overlayOpacity ? light : dark;
    }
    return light.estimatedContrast >= dark.estimatedContrast ? light : dark;
  }
  if (lightPasses) return light;
  if (darkPasses) return dark;
  return light.estimatedContrast >= dark.estimatedContrast ? light : dark;
}

export function decideImmersiveReadability(
  center: ReadabilityRegion | null | undefined,
  lowerThird: ReadabilityRegion | null | undefined,
): ImmersiveReadability {
  return {
    time: decideRegionReadability(center, AUTO_TIME_TARGET_CONTRAST),
    microcopy: decideRegionReadability(lowerThird, AUTO_MICROCOPY_TARGET_CONTRAST),
  };
}
