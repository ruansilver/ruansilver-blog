import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import sharp from 'sharp';
import { analyzeImage } from '../../src/lib/immersive-backgrounds/analyze-image.ts';
import {
  BACKGROUND_VARIANT_SPECS,
  buildBackgroundManifest,
  collectBackgroundSources,
} from '../../src/lib/immersive-backgrounds/manifest.ts';

const temporaryRoot = await mkdtemp(join(tmpdir(), 'ruansilver-background-manifest-'));
const fixtureDirectory = join(temporaryRoot, 'fixtures');
const assetDirectory = join(temporaryRoot, 'dist', '_astro');
const WIDTH = 1600;
const HEIGHT = 900;

function pass(name) {
  console.log(`PASS — ${name}`);
}

function approx(actual, expected, tolerance, label) {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label}：预期 ${expected}±${tolerance}，实际 ${actual}`,
  );
}

async function createSolidFixture(name, value) {
  const path = join(fixtureDirectory, name);
  await sharp({
    create: {
      width: WIDTH,
      height: HEIGHT,
      channels: 3,
      background: { r: value, g: value, b: value },
    },
  }).webp({ quality: 100, lossless: true }).toFile(path);
  return path;
}

async function createRawFixture(name, pixel) {
  const data = Buffer.alloc(WIDTH * HEIGHT * 3);
  for (let y = 0; y < HEIGHT; y += 1) {
    for (let x = 0; x < WIDTH; x += 1) {
      const offset = (y * WIDTH + x) * 3;
      const [r, g, b] = pixel(x, y);
      data[offset] = r;
      data[offset + 1] = g;
      data[offset + 2] = b;
    }
  }
  const path = join(fixtureDirectory, name);
  await sharp(data, { raw: { width: WIDTH, height: HEIGHT, channels: 3 } })
    .webp({ quality: 90 })
    .toFile(path);
  return path;
}

async function createFixtures() {
  const files = [
    await createSolidFixture('00-black.webp', 0),
    await createSolidFixture('01-white.webp', 255),
    await createSolidFixture('02-mid-gray.webp', 128),
    await createRawFixture('03-vertical-gradient.webp', (_x, y) => {
      const value = Math.round((y / (HEIGHT - 1)) * 255);
      return [value, value, value];
    }),
    await createRawFixture('04-checker.webp', (x, y) => {
      const value = (Math.floor(x / 12) + Math.floor(y / 12)) % 2 === 0 ? 0 : 255;
      return [value, value, value];
    }),
  ];

  for (let index = 0; index < 13; index += 1) {
    files.push(await createRawFixture(
      `${String(index + 5).padStart(2, '0')}-pattern.webp`,
      (x, y) => {
        const blockX = Math.floor(x / (32 + index));
        const blockY = Math.floor(y / (28 + index));
        return [
          (blockX * 29 + index * 17) % 256,
          (blockY * 37 + index * 23) % 256,
          ((blockX + blockY) * 19 + index * 31) % 256,
        ];
      },
    ));
  }

  assert.equal(files.length, 18);
  return files;
}

async function fixtureSources(files) {
  return Promise.all(files.map(async (filePath) => {
    const sourceBytes = await readFile(filePath);
    const fingerprint = createHash('sha256').update(sourceBytes).digest('hex').slice(0, 10);
    return {
      id: `/src/assets/bg/${basename(filePath)}`,
      filePath,
      image: {
        src: `/_astro/${basename(filePath, '.webp')}.${fingerprint}.webp`,
        width: WIDTH,
        height: HEIGHT,
        format: 'webp',
      },
    };
  }));
}

function createSharpOptimizer({ fail } = {}) {
  return async (source, name, spec) => {
    if (fail?.(source, name)) throw new Error(`forced ${name} failure`);

    const sourceBytes = await readFile(source.filePath);
    const width = Math.min(spec.width, source.image.width);
    const fingerprint = createHash('sha256')
      .update(sourceBytes)
      .update(`:${width}:${spec.quality}`)
      .digest('hex')
      .slice(0, 10);
    const stem = basename(source.filePath, '.webp');
    const outputPath = join(assetDirectory, `${stem}.${fingerprint}.webp`);
    await mkdir(assetDirectory, { recursive: true });
    await sharp(source.filePath)
      .resize({ width, withoutEnlargement: true })
      .webp({ quality: spec.quality })
      .toFile(outputPath);
    const metadata = await sharp(outputPath).metadata();

    return {
      src: `/_astro/${basename(outputPath)}`,
      width: metadata.width,
      height: metadata.height,
    };
  };
}

const noopReadability = {
  overall: { mean: 0.5, p10: 0.1, p90: 0.9, contrast: 6.333333 },
  center: { mean: 0.5, p10: 0.1, p90: 0.9, contrast: 6.333333 },
  lowerThird: { mean: 0.5, p10: 0.1, p90: 0.9, contrast: 6.333333 },
};

async function verifyAnalysis(files) {
  const black = await analyzeImage(files[0]);
  const white = await analyzeImage(files[1]);
  const gray = await analyzeImage(files[2]);
  const gradient = await analyzeImage(files[3]);
  const checker = await analyzeImage(files[4]);

  for (const region of ['overall', 'center', 'lowerThird']) {
    assert.deepEqual(black[region], { mean: 0, p10: 0, p90: 0, contrast: 1 });
    assert.deepEqual(white[region], { mean: 1, p10: 1, p90: 1, contrast: 1 });
  }
  approx(gray.overall.mean, 0.215861, 0.00001, '中灰 WCAG 线性亮度');
  assert.ok(gradient.lowerThird.mean > gradient.center.mean);
  assert.ok(gradient.center.mean > gradient.overall.p10);
  assert.ok(checker.overall.p10 < 0.01);
  assert.ok(checker.overall.p90 > 0.99);
  assert.ok(checker.overall.contrast > 20);
  pass('WCAG 线性亮度与整体 / 中央 / 下三分之一区域边界');
}

async function verifyCollection(sources) {
  const accepted = sources[0];
  const modules = {
    '/src/assets/bg/z.webp': accepted.image,
    '/src/assets/bg/a.webp': accepted.image,
    '/src/assets/bg/.gitkeep': accepted.image,
    '/src/assets/bg/not-webp.jpg': accepted.image,
    '/src/assets/bg/nested/ignored.webp': accepted.image,
  };
  const collected = collectBackgroundSources(modules, temporaryRoot);
  assert.deepEqual(collected.map(({ id }) => id), [
    '/src/assets/bg/a.webp',
    '/src/assets/bg/z.webp',
  ]);
  pass('只扫描图库根目录 .webp 并按稳定 ID 排序');
}

async function verifyManifest(sources) {
  const startedAt = performance.now();
  const manifest = await buildBackgroundManifest({
    sources: [...sources].reverse(),
    optimizeImage: createSharpOptimizer(),
    concurrency: 2,
  });
  const elapsedSeconds = (performance.now() - startedAt) / 1000;

  assert.equal(manifest.version, 1);
  assert.equal(manifest.backgrounds.length, 18);
  assert.deepEqual(
    manifest.backgrounds.map(({ id }) => id),
    sources.map(({ id }) => id).toSorted(),
  );

  let thumbnailBytes = 0;
  for (const entry of manifest.backgrounds) {
    assert.equal(entry.width, WIDTH);
    assert.equal(entry.height, HEIGHT);
    assert.equal(entry.readability.status, 'ok');
    for (const [name, spec] of Object.entries(BACKGROUND_VARIANT_SPECS)) {
      const variant = entry.variants[name];
      assert.match(variant.src, /^\/_astro\/.+\.[0-9a-f]{10}\.webp$/);
      assert.equal(variant.width, Math.min(spec.width, WIDTH));
      assert.equal(variant.height, Math.round(HEIGHT * (variant.width / WIDTH)));
      const outputPath = join(temporaryRoot, 'dist', variant.src);
      const metadata = await sharp(outputPath).metadata();
      assert.equal(metadata.format, 'webp');
      assert.equal(metadata.width, variant.width);
      assert.equal(metadata.height, variant.height);
      if (name === 'thumbnail') thumbnailBytes += (await stat(outputPath)).size;
    }
  }
  assert.ok(thumbnailBytes <= 500 * 1024, `18 张缩略图共 ${thumbnailBytes} 字节，超过 500KB`);
  assert.ok(elapsedSeconds < 30, `18 张夹具生成与分析耗时 ${elapsedSeconds.toFixed(2)} 秒`);

  const repeated = await buildBackgroundManifest({
    sources,
    optimizeImage: createSharpOptimizer(),
    concurrency: 2,
  });
  assert.equal(JSON.stringify(repeated), JSON.stringify(manifest));
  console.log(`  18 张缩略图：${thumbnailBytes} bytes；生成与分析：${elapsedSeconds.toFixed(2)}s`);
  pass('三档指纹 WebP、禁止放大、500KB 预算与重复输出稳定性');

  const empty = await buildBackgroundManifest({
    sources: [],
    optimizeImage: createSharpOptimizer(),
  });
  assert.deepEqual(empty, { version: 1, backgrounds: [] });
  const afterAddition = await buildBackgroundManifest({
    sources: sources.slice(0, 2),
    optimizeImage: createSharpOptimizer(),
  });
  const afterDeletion = await buildBackgroundManifest({
    sources: sources.slice(1, 2),
    optimizeImage: createSharpOptimizer(),
  });
  assert.equal(afterAddition.backgrounds.length, 2);
  assert.deepEqual(afterDeletion.backgrounds.map(({ id }) => id), [sources[1].id]);
  pass('空图库与新增 / 删除图片自动反映到 manifest');
}

async function verifyFallbacks(sources) {
  const warnings = [];
  const thumbnailFailure = await buildBackgroundManifest({
    sources: sources.slice(0, 2),
    optimizeImage: createSharpOptimizer({
      fail: (source, name) => source.id === sources[0].id && name === 'thumbnail',
    }),
    warn: (message) => warnings.push(message),
  });
  const failedThumbnailEntry = thumbnailFailure.backgrounds[0];
  assert.equal(failedThumbnailEntry.readability.status, 'fallback');
  assert.equal(failedThumbnailEntry.variants.thumbnail.src, failedThumbnailEntry.variants.display.src);
  assert.equal(thumbnailFailure.backgrounds[1].readability.status, 'ok');
  assert.ok(warnings.some((message) => message.includes(sources[0].id)));

  const analysisFailure = await buildBackgroundManifest({
    sources: sources.slice(0, 2),
    optimizeImage: createSharpOptimizer(),
    analyze: async (filePath) => {
      if (filePath === sources[0].filePath) throw new Error('forced analysis failure');
      return analyzeImage(filePath);
    },
    warn: (message) => warnings.push(message),
  });
  const failedAnalysisEntry = analysisFailure.backgrounds[0];
  assert.equal(failedAnalysisEntry.readability.status, 'fallback');
  assert.equal(failedAnalysisEntry.readability.overall, null);
  assert.equal(failedAnalysisEntry.variants.thumbnail.src, failedAnalysisEntry.variants.display.src);

  const originalFailure = await buildBackgroundManifest({
    sources: sources.slice(0, 1),
    optimizeImage: createSharpOptimizer({
      fail: (_source, name) => name === 'display' || name === 'thumbnail',
    }),
    warn: (message) => warnings.push(message),
  });
  assert.equal(originalFailure.backgrounds[0].variants.thumbnail.src, sources[0].image.src);
  pass('缩略 / 分析 / 展示失败逐图降级且不阻断其他图片');
}

async function verifyConcurrency(sources) {
  let active = 0;
  let maximum = 0;
  const optimizer = async (source, _name, spec) => {
    active += 1;
    maximum = Math.max(maximum, active);
    await new Promise((resolve) => setTimeout(resolve, 4));
    active -= 1;
    const width = Math.min(spec.width, source.image.width);
    return {
      src: source.image.src,
      width,
      height: Math.round(source.image.height * (width / source.image.width)),
    };
  };

  await buildBackgroundManifest({
    sources,
    optimizeImage: optimizer,
    analyze: async () => noopReadability,
    concurrency: 2,
  });
  assert.ok(maximum <= 2, `最大并发 ${maximum} 超过上限 2`);
  assert.ok(maximum > 1, '并发验证未实际重叠执行');
  pass('受控 worker 池限制单图处理并发');
}

let completed = false;
try {
  await mkdir(fixtureDirectory, { recursive: true });
  const files = await createFixtures();
  const sources = await fixtureSources(files);
  await verifyAnalysis(files);
  await verifyCollection(sources);
  await verifyManifest(sources);
  await verifyFallbacks(sources);
  await verifyConcurrency(sources);
  completed = true;
} finally {
  await rm(temporaryRoot, { recursive: true, force: true });
}

await assert.rejects(access(temporaryRoot));
if (completed) {
  pass('系统临时夹具与生成产物已清理');
  console.log('\n✓ 背景 manifest：全部分析、变体、降级与资源预算验证通过。');
}
