import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { validateClockDefaults } from '../lib/validate-clock-defaults.mjs';
import { validateFocusDefaults } from '../lib/validate-focus-defaults.mjs';
import { readBackgroundPaths } from '../lib/validate-tools.mjs';

const directory = await mkdtemp(join(tmpdir(), 'ruansilver-immersive-backgrounds-'));
after(() => rm(directory, { recursive: true, force: true }));
for (const id of ['clock', 'focus']) await writeFile(join(directory, id + ' valid.webp'), 'fixture');
await mkdir(join(directory, 'missing.webp'));
const paths = readBackgroundPaths(directory);

for (const [id, validate] of [['clock', validateClockDefaults], ['focus', validateFocusDefaults]]) {
  const defaults = JSON.parse(await readFile('src/data/' + id + '-defaults.json', 'utf8'));
  const valid = '/src/assets/bg/' + id + ' valid.webp';
  const codes = issues => issues.map(({ code, field }) => [code, field]);
  for (const [value, error] of [
    ['', null],
    [valid, null],
    ['/public/img/outside.webp', 'outside-library'],
    ['/src/assets/bg/nested/image.webp', 'outside-library'],
    ['/src/assets/bg/../image.webp', 'outside-library'],
    ['/src/assets/bg/nested\\image.webp', 'outside-library'],
    ['/src/assets/bg/image.jpg', 'invalid-extension'],
    ['/src/assets/bg/image.png', 'invalid-extension'],
    ['/src/assets/bg/missing.webp', 'missing-file'],
    [null, 'invalid-value'],
    [42, 'invalid-value'],
  ]) {
    test(id + ' 默认背景 ' + JSON.stringify(value), () => {
      const issues = validate({ ...defaults, defaultBackground: value }, paths);
      assert.deepEqual(codes(issues), error ? [[error, 'defaultBackground']] : []);
    });
  }
  test(id + ' 缺少字段、额外字段与非法配置', () => {
    const missing = { ...defaults };
    delete missing.defaultBackground;
    assert.deepEqual(codes(validate(missing, paths)), [['missing-field', 'defaultBackground']]);
    assert.deepEqual(codes(validate({ ...missing, defaultBackground: '', backgroundList: [] }, paths)),
      [['unknown-field', 'backgroundList']]);
    assert.deepEqual(codes(validate(null, paths)), [['invalid-config', undefined]]);
  });
  test(id + ' 未提供文件集合与源图删除均不能放行', async () => {
    const config = { ...defaults, defaultBackground: valid };
    assert.deepEqual(codes(validate(config)), [['missing-file', 'defaultBackground']]);
    await rm(join(directory, id + ' valid.webp'));
    assert.deepEqual(codes(validate(config, readBackgroundPaths(directory))), [['missing-file', 'defaultBackground']]);
  });
}
