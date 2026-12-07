// Node 平台的 Source：把 fs 的真实能力如实声明出来，拿不到的一律给 null。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { IndexError, toIndexError } from './errors.js';
import { normalizeMtime } from './freshness.js';

export function createNodeSource({ caseFold = process.platform === 'win32', capabilities = {} } = {}) {
  const caps = {
    dirMtime: true,
    fileMtime: true,
    mtimePrecision: 'ns',
    ino: true,
    caseFold,
    ...capabilities,
  };

  return {
    capabilities: caps,

    async stat(absPath) {
      try {
        const st = await fsp.stat(absPath);
        if (st.isDirectory()) {
          // 声明了没有目录 mtime 能力，就必须真的给 null，否则上层判不出 unknown。
          const mtimeMs = caps.dirMtime === false ? null : normalizeMtime(st.mtimeMs);
          return { kind: 'dir', mtimeMs, childCount: null };
        }
        const mtimeMs = caps.fileMtime === false ? null : normalizeMtime(st.mtimeMs);
        return {
          kind: 'file',
          size: Number(st.size) || 0,
          mtimeMs,
          ino: caps.ino !== false && Number.isFinite(Number(st.ino)) && Number(st.ino) !== 0
            ? String(st.ino)
            : null,
        };
      } catch (err) {
        throw toIndexError(err, absPath);
      }
    },

    async readdir(absPath) {
      if (caps.readdir === false) throw new IndexError('unsupported', absPath, 'readdir');
      try {
        const entries = await fsp.readdir(absPath, { withFileTypes: true });
        return entries.map((entry) => ({
          name: entry.name,
          kind: entry.isDirectory() ? 'dir' : 'file',
        }));
      } catch (err) {
        throw toIndexError(err, absPath);
      }
    },

    openStream(absPath, { signal } = {}) {
      return (async function* stream() {
        if (signal?.aborted) throw new IndexError('aborted', absPath);
        const read = fs.createReadStream(absPath);
        const onAbort = () => read.destroy(new IndexError('aborted', absPath));
        signal?.addEventListener?.('abort', onAbort, { once: true });
        try {
          for await (const chunk of read) yield chunk;
        } catch (err) {
          throw toIndexError(err, absPath);
        } finally {
          signal?.removeEventListener?.('abort', onAbort);
          read.destroy();
        }
      })();
    },

    async realpath(absPath) {
      try {
        return await fsp.realpath(absPath);
      } catch (err) {
        throw toIndexError(err, absPath);
      }
    },
  };
}