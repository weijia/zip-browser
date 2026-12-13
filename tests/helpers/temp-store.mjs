// 测试用临时目录 store：实现 shared/store 的契约，不进入产品代码。
//
// 存在理由：契约测试要跑真实文件语义（ENOENT、覆盖、目录枚举），
// 并且要在 zenfs 实现之外有一个可对照的实现。

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { StorageError } from '../../shared/store/index.js';

const enc = (value) => encodeURIComponent(String(value)).replace(/%/g, '_');

async function readJson(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new StorageError('EIO', { path: filePath, detail: err.message, cause: err });
  }
}

async function listDir(dirPath) {
  try {
    return await fs.readdir(dirPath);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw new StorageError('EIO', { path: dirPath, detail: err.message, cause: err });
  }
}

export async function createTempStore({ id = 'temp-store' } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zb-store-'));
  let seq = 0;
  const nextName = () => `${String(Date.now()).padStart(13, '0')}-${(seq += 1).toString(36)}.json`;
  const abs = (rel) => path.join(root, String(rel).split('/').filter(Boolean).join(path.sep));

  async function writeJson(rel, value) {
    const filePath = abs(rel);
    try {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
    } catch (err) {
      throw new StorageError('EIO', { path: filePath, detail: err.message, cause: err });
    }
  }

  async function readAllJson(dirRel) {
    const dir = abs(dirRel);
    const names = (await listDir(dir)).filter((name) => name.endsWith('.json')).sort();
    const out = [];
    for (const name of names) {
      const doc = await readJson(path.join(dir, name));
      if (doc) out.push(doc);
    }
    return out;
  }

  function mergeById(records) {
    const byId = new Map();
    for (const record of records) {
      const previous = byId.get(record.id);
      if (!previous || Number(record.publishedAt) >= Number(previous.publishedAt)) {
        byId.set(record.id, record);
      }
    }
    return [...byId.values()];
  }

  const store = {
    id,
    ready: () => true,

    copies: {
      async append({ targetId, records, at = Date.now(), runId = '', host = 'pc' } = {}) {
        const list = (Array.isArray(records) ? records : []).filter(Boolean);
        if (!targetId || !list.length) return { ids: [] };
        const ref = `copies/${enc(targetId)}/${nextName()}`;
        await writeJson(ref, { v: 1, kind: 'copy-batch', at, runId, host, targetId: String(targetId), records: list });
        return { ids: list.map((record) => record.id), ref };
      },
      async read({ targetId } = {}) {
        if (!targetId) return { records: [], anomalies: [] };
        const docs = await readAllJson(`copies/${enc(targetId)}`);
        const records = docs.flatMap((doc) => (Array.isArray(doc.records) ? doc.records : []));
        return { records: mergeById(records), anomalies: [] };
      },
      async readAll() {
        const dirs = await listDir(abs('copies'));
        const records = [];
        for (const dir of dirs) {
          const docs = await readAllJson(`copies/${dir}`);
          records.push(...docs.flatMap((doc) => (Array.isArray(doc.records) ? doc.records : [])));
        }
        return { records: mergeById(records), anomalies: [] };
      },
    },

    ufs: {
      async appendBundle(doc, { at = Date.now() } = {}) {
        if (!doc?.id) return { id: '' };
        const year = String(doc.year || new Date(at).getFullYear());
        const ref = `ufs/${year}/${nextName()}`;
        await writeJson(ref, doc);
        return { id: doc.id, ref };
      },
      async readBundles() {
        const years = (await listDir(abs('ufs'))).filter((name) => /^\d{4}$/.test(name)).sort();
        const byId = new Map();
        for (const year of years) {
          for (const doc of await readAllJson(`ufs/${year}`)) {
            if (doc?.id) byId.set(doc.id, doc);
          }
        }
        return { bundles: [...byId.values()], anomalies: [] };
      },
      async appendTags({ bundleId, events, at = Date.now(), host = 'zip-browser' } = {}) {
        const list = (Array.isArray(events) ? events : []).filter(Boolean);
        if (!bundleId || !list.length) return { ref: '' };
        const ref = `ufs/${enc(bundleId)}/tags/${nextName()}`;
        await writeJson(ref, { version: 1, at, host, bundleId: String(bundleId), events: list });
        return { ref };
      },
      async readTags({ bundleId } = {}) {
        const nodes = new Map();
        if (!bundleId) return { nodes, anomalies: [] };
        const dir = abs(`ufs/${enc(bundleId)}/tags`);
        const names = (await listDir(dir)).filter((name) => name.endsWith('.json')).sort();
        const batches = [];
        for (const name of names) {
          const doc = await readJson(path.join(dir, name));
          if (doc) batches.push(doc);
        }
        batches.sort((a, b) => Number(a.at) - Number(b.at));
        for (const batch of batches) {
          for (const event of Array.isArray(batch.events) ? batch.events : []) {
            if (event.op === 'remove') nodes.delete(event.rel);
            else nodes.set(event.rel, { tags: [...(event.tags || [])], updatedAt: Number(batch.at) || 0 });
          }
        }
        return { nodes, anomalies: [] };
      },
    },

    fileList: {
      async get(relPath) {
        return readJson(abs(`file-list/${enc(relPath)}.json`));
      },
      async put(relPath, doc) {
        const ref = `file-list/${enc(relPath)}.json`;
        await writeJson(ref, doc);
        return { ok: true, ref };
      },
      async markRemoved(relPath, at = Date.now()) {
        const ref = `file-list/${enc(relPath)}.json`;
        const previous = (await readJson(abs(ref))) || {};
        await writeJson(ref, { ...previous, removed: true, removedAt: at });
        return { ok: true, ref };
      },
    },

    docs: {
      async get(name) {
        return readJson(abs(`docs/${enc(name)}.json`));
      },
      async put(name, value) {
        const ref = `docs/${enc(name)}.json`;
        await writeJson(ref, value);
        return { ok: true, ref };
      },
    },
  };

  return store;
}