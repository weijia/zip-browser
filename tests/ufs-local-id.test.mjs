import test from 'node:test';
import assert from 'node:assert/strict';

import { splitVolumePath, localBundleId } from '../web/ufs-local-id.js';
import { entryId } from '../web/ufs-store.js';

const VOLUMES = { C: 'BEDE-7CA6', D: '4f7c29f5-10e9-4468-8c8f-352e2a49eb0e' };

test('splitVolumePath：盘符 + 相对路径（统一 / 分隔，忽略多余分隔符）', () => {
  assert.deepEqual(splitVolumePath('D:\\apps\\x.apk'), { letter: 'D', rel: 'apps/x.apk' });
  assert.deepEqual(splitVolumePath('d:/apps//sub/y.txt'), { letter: 'D', rel: 'apps/sub/y.txt' });
  assert.deepEqual(splitVolumePath('C:\\'), { letter: 'C', rel: '' });
  assert.equal(splitVolumePath('apps/x.apk'), null);
  assert.equal(splitVolumePath(''), null);
});

test('localBundleId 与本机文件落 UFS 时的 bundle id 完全一致', () => {
  // archive 写 bundle 时用的是 entryId(volumeSource(volumeId, rel))
  const written = entryId({
    kind: 'volume',
    volumeId: VOLUMES.D,
    rel: 'apps/Wake On Lan_1.81.apk',
  });
  assert.equal(localBundleId('D:\\apps\\Wake On Lan_1.81.apk', VOLUMES), written);
  assert.equal(written, 'vol:4f7c29f5-10e9-4468-8c8f-352e2a49eb0e/apps/Wake On Lan_1.81.apk');
});

test('localBundleId：没有卷 ID / 不是盘符路径时返回 null，不硬凑 id', () => {
  assert.equal(localBundleId('D:\\apps\\x.apk', { C: 'x' }), null);
  assert.equal(localBundleId('D:\\apps\\x.apk', null), null);
  assert.equal(localBundleId('\\\\server\\share\\x.apk', VOLUMES), null);
  assert.equal(localBundleId('D:\\', VOLUMES), `vol:${VOLUMES.D}/`);
});