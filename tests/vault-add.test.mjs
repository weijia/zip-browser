import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createVault, unlockVault, getEntries, getPassword,
  saveEntry, addEntry, updateEntry, deleteEntry, lock,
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

test('updateEntry：按 id 改字段、密码留空保留原值，重新解锁后仍在', async () => {
  const created = await createVault('master-update-entry-1234', 'test-vault-update');
  const sessionId = created.sessionId;
  try {
    const added = await addEntry(sessionId, {
      title: '旧标题', username: 'bob', password: 'pw-original',
      url: 'https://old.example.com', notes: '旧备注',
    });

    // 密码留空：保留原密码；其余字段整包覆盖（URL 清空也生效）。
    await updateEntry(sessionId, added.id, {
      title: '新标题', username: 'bob-new', password: '', url: '', notes: '新备注',
    });
    const listed = await getEntries(sessionId);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].title, '新标题');
    assert.equal(listed[0].username, 'bob-new');
    assert.equal(listed[0].url, '');
    assert.equal(listed[0].notes, '新备注');
    assert.equal((await getPassword(sessionId, added.id)).password, 'pw-original');

    // 显式传新密码则覆盖。
    const updated2 = await updateEntry(sessionId, added.id, {
      title: '新标题', username: 'bob-new', password: 'pw-changed',
    });
    assert.equal((await getPassword(sessionId, updated2.id)).password, 'pw-changed');

    const reopened = await unlockVault(updated2.data, 'master-update-entry-1234');
    try {
      assert.equal((await getPassword(reopened.sessionId, added.id)).password, 'pw-changed');
      assert.equal((await getEntries(reopened.sessionId))[0].title, '新标题');
    } finally {
      lock(reopened.sessionId);
    }
  } finally {
    lock(sessionId);
  }
});

test('updateEntry：拒绝不存在的 id 与空标题+空账号', async () => {
  const created = await createVault('master-update-entry-5678', 'test-vault-update-2');
  const sessionId = created.sessionId;
  try {
    await assert.rejects(() => updateEntry(sessionId, 'nope', { title: 'x' }), /条目不存在/);
    const added = await addEntry(sessionId, { title: 'x', password: 'p' });
    await assert.rejects(() => updateEntry(sessionId, added.id, { password: 'p' }), /至少填写标题或账号/);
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
