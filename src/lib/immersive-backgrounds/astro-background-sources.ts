import type { ImageMetadata } from 'astro';
import {
  collectBackgroundSources,
  type BackgroundSource,
} from './manifest';

// 这段静态 glob 必须直接处于 Astro/Vite 管理的模块中，供构建器改写为源图模块表。
// 不用运行时能力探测包裹：Vite 只替换 glob 调用，不会同步折叠外层条件分支。
const backgroundModules = import.meta.glob<ImageMetadata>(
  '/src/assets/bg/*.webp',
  { eager: true, import: 'default' },
);

export function collectAstroBackgroundSources(
  projectRoot = process.cwd(),
): BackgroundSource[] {
  return collectBackgroundSources(backgroundModules, projectRoot);
}
