import test from 'node:test';
import assert from 'node:assert/strict';
import {
  letterMapFromVolumes,
  describeLetterMap,
  describeMissingVolumes,
} from '../web/volume-letters.js';
import { resolveSource } from '../web/ufs-public-publisher.js';

test('卷映射只按卷 ID 反查，空值不当成「没有这个盘」', () => {
  const letters = letterMapFromVolumes({
    C: 'BEDE-7CA6',
    D: null,
    'e:': '4f7c29f5-10e9-4468-8c8f-352e2a49eb0e',
    F: '',
  });
  assert.deepEqual([...letters.entries()], [
    ['BEDE-7CA6', 'C'],
    ['4f7c29f5-10e9-4468-8c8f-352e2a49eb0e', 'E'],
  ]);
});

test('同一个卷 ID 出现在多个盘符时取第一个，盘符大小写与冒号都归一', () => {
  const letters = letterMapFromVolumes({ c: 'BEDE-7CA6', V: 'BEDE-7CA6' });
  assert.equal(letters.size, 1);
  assert.equal(letters.get('BEDE-7CA6'), 'C');
});

test('卷 ID 是卷的身份：同一块盘换盘符后仍解析到当前盘符', () => {
  const source = { kind: 'volume', volumeId: 'BEDE-7CA6', rel: 'codes/AllBackup' };
  const now = letterMapFromVolumes({ C: 'BEDE-7CA6' });
  const before = letterMapFromVolumes({ V: 'BEDE-7CA6' });
  assert.equal(
    resolveSource(source, 'NewBackup/a.apk', now),
    'C:\\codes\\AllBackup\\NewBackup\\a.apk',
  );
  assert.equal(
    resolveSource(source, 'NewBackup/a.apk', before),
    'V:\\codes\\AllBackup\\NewBackup\\a.apk',
    '老机器上这块盘叫 V:，同一份快照照样解析得出',
  );
});

test('卷 ID 不在映射里才算「解析不出」，与文件本身是否存在无关', () => {
  const source = { kind: 'volume', volumeId: 'BEDE-7CA6', rel: 'codes/AllBackup' };
  assert.equal(resolveSource(source, 'a.apk', new Map()), null);
  assert.equal(resolveSource(source, 'a.apk', letterMapFromVolumes({ C: 'A401-6B8F' })), null);
  assert.equal(resolveSource({ kind: 'zip' }, 'a.apk', letterMapFromVolumes({ C: 'BEDE-7CA6' })), null);
});

test('解析不出时说清缺哪个卷、本机有哪些卷', () => {
  const letters = letterMapFromVolumes({ C: 'BEDE-7CA6', D: '4f7c29f5-abcd' });
  const text = describeMissingVolumes({ volumeIds: ['BEDE-7CA6'], letters });
  assert.match(text, /卷 BEDE-7CA6 在本机没有对应盘符/);
  assert.match(text, /本机已识别 C\/BEDE-7CA6、D\/4f7c29f5-abcd/);
});

test('解析不出时带上「读盘信息失败」的原因，优先于「本机没有卷」', () => {
  const text = describeMissingVolumes({ volumeIds: ['BEDE-7CA6'], letters: new Map(), error: 'HTTP 500' });
  assert.match(text, /卷 BEDE-7CA6 在本机没有对应盘符/);
  assert.match(text, /读本机盘信息失败：HTTP 500/);
  assert.doesNotMatch(text, /本机没有识别到任何卷/, '失败和「确实没有卷」不是一回事');
});

test('解析不出时带上单盘读卷失败的原因', () => {
  const text = describeMissingVolumes({
    volumeIds: ['BEDE-7CA6'],
    letters: letterMapFromVolumes({ D: 'x' }),
    volumeErrors: [{ letter: 'c', reason: '卷序列号读不出（vol / fsutil 均失败或超时）' }],
  });
  assert.match(text, /C 盘读不到卷身份：卷序列号读不出/);
});

test('没有可解释内容时返回空串，由调用方兜底文案', () => {
  assert.equal(describeMissingVolumes({}), '');
  assert.equal(describeMissingVolumes({ letters: letterMapFromVolumes({ C: 'x' }) }), '本机已识别 C/x');
  assert.equal(describeLetterMap(new Map()), '');
});