// `npm test` 的预加载钩子：测试不许往仓库里写扫描缓存。
//
// 缓存默认落在程序目录（server/dir-index-store.js:cacheRoot），跑测试时若不加限制，
// 每个真去 hash 文件的用例都会在 <repo>/scan-cache 留下一条指向临时目录的记录，
// 既污染工作区，也会混进用户自己的缓存。这里统一指到系统临时目录；
// 显式设了 ZIPB_SCAN_CACHE 的用例（如 scan-jobs）不受影响。
import os from 'node:os';
import path from 'node:path';

if (!process.env.ZIPB_SCAN_CACHE) {
  process.env.ZIPB_SCAN_CACHE = path.join(os.tmpdir(), `zb-test-scan-cache-${process.pid}`);
}

// 分片读取的目录清单缓存同样要在测试里关掉：用例里的假 fs 会绕过 store 直接改文件，
// 缓存在 60 秒内不失效就会让「写完再读」的用例读到旧目录。（片内容缓存不用关，片名唯一。）
globalThis.__ZB_SHARD_LIST_TTL_MS = 0;
