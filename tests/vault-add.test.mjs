import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createVault, unlockVault, getEntries, getPassword,
  saveEntry, addEntry, deleteEntry, lock,
} from '../server/vault-service.js';

test('addEntry：手工新增条目始终新建，同账号不覆盖旧条目', async () => {
  const created = await createVault('master-add-entry-1234', 'test-vault');
  const sessionId = created.sessionId;
  try {
    const first = await addEntry(sessionId, {
      title: 'WebDav-2', username: 'alice',
      password: 'pw-one', url: 'https://dav.example.com/remote.php/dav', notes: '主力盘',
    });
    const second = await addEntry(sessionId, {
      title: 'WebDav-2 备份', username: 'alice', password: 'pw-two',
    });
    assert.ok(first.id);
    assert.ok(second.id);
    assert.notEqual(first.id, second.id);

    const listed = await getEntries(sessionId);
    assert.equal(listed.length, 2);
    assert.ok(listed.some((e) => e.title === 'WebDav-2' && e.username === 'alice' && e.url === 'https://dav.example.com/remote.php/dav'));
    assert.equal((await getPassword(sessionId, first.id)).password, 'pw-one');
    assert.equal((await getPassword(sessionId, second.id)).password, 'pw-two');

    // 服务端回传的密文重新解锁后，两条仍在，密码不丢（新增真的落库了）。
    const reopened = await unlockVault(second.data, 'master-add-entry-1234');
    try {
      assert.equal((await getEntries(reopened.sessionId)).length, 2);
      assert.equal((await getPassword(reopened.sessionId, first.id)).password, 'pw-one');
    } finally {
      lock(reopened.sessionId);
    }
  } finally {
    lock(sessionId);
  }
});

test('addEntry：拒绝空标题+空账号；saveEntry 仍按账号覆盖 zip 密码', async () => {
  const created = await createVault('master-add-entry-5678', 'test-vault-2');
  const sessionId = created.sessionId;
  try {
    await assert.rejects(() => addEntry(sessionId, { password: 'x' }), /至少填写标题或账号/);

    await saveEntry(sessionId, { title: 'zip', username: 'fp:path1', password: 'old' });
    await saveEntry(sessionId, { title: 'zip 更新', username: 'fp:path1', password: 'new' });
    const zips = (await getEntries(sessionId)).filter((e) => e.username === 'fp:path1');
    assert.equal(zips.length, 1);
    assert.equal((await getPassword(sessionId, zips[0].id)).password, 'new');

    const added = await addEntry(sessionId, { title: '网盘账号', username: 'fp:path1', password: 'other' });
    assert.equal((await getEntries(sessionId)).length, 2);
    assert.equal((await getPassword(sessionId, added.id)).password, 'other');

    await deleteEntry(sessionId, added.id);
    assert.equal((await getEntries(sessionId)).length, 1);
  } finally {
    lock(sessionId);
  }
});
