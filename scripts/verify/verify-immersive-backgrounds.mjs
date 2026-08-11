import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  IMMERSIVE_BACKGROUND_SOURCE_PREFIX,
  validateImmersiveBackgrounds,
} from '../lib/validate-immersive-backgrounds.mjs';

const temporaryRoot = await mkdtemp(join(tmpdir(), 'ruansilver-immersive-backgrounds-'));
const backgroundDirectory = join(temporaryRoot, 'src', 'assets', 'bg');

const baseConfig = {
  clockDefaultBackground: '',
  focusDefaultBackground: '',
};

const getAvailableBackgroundPaths = async () => new Set(
  (await readdir(backgroundDirectory, { withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => `${IMMERSIVE_BACKGROUND_SOURCE_PREFIX}${entry.name}`),
);

let failures = 0;

try {
  await mkdir(backgroundDirectory, { recursive: true });
  await writeFile(join(backgroundDirectory, 'clock-valid.webp'), 'fixture');
  await writeFile(join(backgroundDirectory, 'focus-valid.webp'), 'fixture');
  const availableBackgroundPaths = await getAvailableBackgroundPaths();

  const cases = [
    {
      name: '两个默认背景均允许为空',
      config: baseConfig,
      expectedCodes: [],
    },
    {
      name: '两个字段可分别引用图库内的 WebP',
      config: {
        clockDefaultBackground: '/src/assets/bg/clock-valid.webp',
        focusDefaultBackground: '/src/assets/bg/focus-valid.webp',
      },
      expectedCodes: [],
    },
    {
      name: '拒绝越界目录',
      config: { ...baseConfig, clockDefaultBackground: '/public/img/outside.webp' },
      expectedCodes: ['outside-library'],
    },
    {
      name: '拒绝图库子目录',
      config: { ...baseConfig, clockDefaultBackground: '/src/assets/bg/nested/image.webp' },
      expectedCodes: ['outside-library'],
    },
    {
      name: '拒绝非 WebP 扩展名',
      config: { ...baseConfig, focusDefaultBackground: '/src/assets/bg/image.jpg' },
      expectedCodes: ['invalid-extension'],
    },
    {
      name: '拒绝不存在的源文件',
      config: { ...baseConfig, focusDefaultBackground: '/src/assets/bg/missing.webp' },
      expectedCodes: ['missing-file'],
    },
    {
      name: '拒绝缺少固定字段',
      config: { clockDefaultBackground: '' },
      expectedCodes: ['missing-field'],
    },
    {
      name: '拒绝额外配置字段',
      config: { ...baseConfig, backgroundList: [] },
      expectedCodes: ['unknown-field'],
    },
    {
      name: '拒绝 null 等非字符串空值',
      config: { ...baseConfig, clockDefaultBackground: null },
      expectedCodes: ['invalid-value'],
    },
  ];

  for (const testCase of cases) {
    const actualIssues = validateImmersiveBackgrounds(testCase.config, availableBackgroundPaths);
    const actualCodes = actualIssues.map(({ code }) => code);
    try {
      assert.deepEqual(actualCodes, testCase.expectedCodes);
      console.log(`PASS — ${testCase.name}`);
    } catch {
      failures += 1;
      console.error(`FAIL — ${testCase.name}`);
      console.error(`  预期：${JSON.stringify(testCase.expectedCodes)}`);
      console.error(`  实际：${JSON.stringify(actualIssues)}`);
    }
  }
} finally {
  await rm(temporaryRoot, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n✗ 沉浸页默认背景守卫：${failures} 个用例失败。`);
  process.exit(1);
}

console.log('\n✓ 沉浸页默认背景守卫：全部正负例通过，临时夹具已清理。');
