/**
 * 首屏性能探针（默认不生效）。
 *
 * 打开方式：URL 加 `?probe=1` 或 `?idbprobe=1`；不加参数时本文件只做一次正则判断就退出，
 * 不包任何原型、不开探针库，对正常使用没有影响。
 *
 * 为什么放在独立文件而不是 index.html 内联：要包住 `IDBObjectStore`/`IDBDatabase`
 * 的原型，必须比应用模块更早执行，所以用 `<script src>` 同步加载；但几百行内联会把
 * index.html 撑得太长，所以拆出来。
 *
 * 读法（控制台）：
 *   __zbIdb()   按调用点聚合的 IDB 操作 {次数, 总耗时, 最大耗时} + byDb 按库聚合
 *   __zbTx()    超过 1 秒的 readwrite 事务（谁把写事务挂那么久）
 *   __zbSlow()  超过 800ms 的单次操作时间线
 *   __zbPing    每秒对独立探针库做一次 put+get 的耗时（区分「某库级卡」还是「整站卡」）
 */
(function () {
  // 用 href 而不是 search：本页是 hash 路由，任何改写 query 的动作都会让 search 变空，
  // 探针会在真正做事之前就退出（表现为 __zbIdb 一直 undefined）。
  var gate = String(location.href || '');
  if (!/[?&](probe|idbprobe)=1/.test(gate)) {
    window.__zbProbeSkipped = gate;
    return;
  }

  var bucket = Object.create(null);
  var byDb = Object.create(null);
  var total = { calls: 0, ms: 0 };
  var started = performance.now();
  // 慢操作时间线：只留 >800ms 的，用来判断「零星大卡顿」还是「整体都在等」。
  var slow = [];

  function callerOf() {
    var stack = String((new Error()).stack || '').split('\n').slice(3, 6);
    return stack.map(function (line) {
      return line.trim().replace(/^at\s+/, '').replace(/\(.*?([^/\\]+:\d+:\d+)\)/, '$1').slice(0, 70);
    }).join(' < ');
  }

  function wrap(proto, name) {
    var original = proto[name];
    if (typeof original !== 'function') return;
    proto[name] = function () {
      var key = name + ' @ ' + callerOf();
      var call = this;
      var args = arguments;
      var startedAt = performance.now();
      var where = '';
      try {
        where = (call.transaction && call.transaction.db ? call.transaction.db.name : '?') + '/' + call.name;
      } catch (e) { where = '?'; }
      var argKey = '';
      var bytes = 0;
      try {
        if (name === 'put' || name === 'add') {
          argKey = String(args[1]).slice(0, 60);
          var value = args[0];
          if (value && value.data && value.data.byteLength !== undefined) bytes = value.data.byteLength;
          else if (value && value.byteLength !== undefined) bytes = value.byteLength;
          else if (typeof value === 'string') bytes = value.length;
        } else {
          argKey = String(args[0]).slice(0, 60);
        }
      } catch (e) { /* ignore */ }
      bucket[key] = bucket[key] || { calls: 0, ms: 0, max: 0, bytes: 0 };
      bucket[key].calls += 1;
      bucket[key].bytes += bytes;
      byDb[where] = byDb[where] || { ops: 0, bytes: 0, ms: 0, max: 0 };
      byDb[where].ops += 1;
      byDb[where].bytes += bytes;
      total.calls += 1;
      function done() {
        var cost = performance.now() - startedAt;
        bucket[key].ms += cost;
        if (cost > bucket[key].max) bucket[key].max = Math.round(cost);
        total.ms += cost;
        if (byDb[where]) {
          byDb[where].ms += cost;
          if (cost > byDb[where].max) byDb[where].max = Math.round(cost);
        }
        if (cost > 800) {
          slow.push({
            t: Math.round(startedAt),
            ms: Math.round(cost),
            op: name,
            where: where,
            key: argKey,
            bytes: bytes,
            at: key.slice(0, 110)
          });
          if (slow.length > 400) slow.shift();
        }
      }
      var result;
      try {
        result = original.apply(call, args);
      } catch (err) {
        done();
        throw err;
      }
      // 请求对象：等它 settle 再记耗时（这才是真正的等待时间）。
      if (result && typeof result.addEventListener === 'function') {
        result.addEventListener('success', done, { once: true });
        result.addEventListener('error', done, { once: true });
      } else {
        done();
      }
      return result;
    };
  }

  try {
    ['get', 'getAll', 'getAllKeys', 'put', 'add', 'delete', 'clear', 'openCursor', 'count'].forEach(function (name) {
      wrap(IDBObjectStore.prototype, name);
    });
  } catch (e) { /* 没有 IDB 的环境忽略 */ }

  // 事务探针：readwrite 事务会挡住后面的读，所以要看「谁把写事务挂那么久」。
  // 只留 >1s 的，且不设条数上限，避免被大量短事务挤掉真正的大头。
  var txns = [];
  try {
    var originalTx = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (scope, mode) {
      var tx = originalTx.apply(this, arguments);
      if (mode === 'readwrite') {
        var rec = { at: Math.round(performance.now()), done: null, key: callerOf(), db: '', scope: String(scope) };
        try { rec.db = tx.db.name; } catch (e) { /* ignore */ }
        tx.addEventListener('complete', function () {
          rec.done = Math.round(performance.now());
          if (rec.done - rec.at > 1000 && txns.length < 2000) txns.push(rec);
        }, { once: true });
        tx.addEventListener('abort', function () {
          rec.done = -1;
          if (txns.length < 2000) txns.push(rec);
        }, { once: true });
      }
      return tx;
    };
  } catch (e) { /* ignore */ }

  window.__zbTx = function () {
    var now = performance.now();
    function span(rec) {
      if (rec.done === -1) return 999999;
      if (rec.done === null) return now - rec.at;
      return rec.done - rec.at;
    }
    var rows = txns.map(function (rec) {
      return {
        at: rec.at,
        ms: Math.round(span(rec)),
        aborted: rec.done === -1,
        db: rec.db,
        at2: rec.key.slice(0, 100)
      };
    });
    rows.sort(function (a, b) { return b.ms - a.ms; });
    return { total: txns.length, rows: rows.slice(0, 12) };
  };

  window.__zbSlow = function () { return slow.slice().sort(function (a, b) { return a.t - b.t; }); };

  // 独立探针库：每秒对「应用没用到的库」做一次 put+get，看卡顿是整站级还是某个库级。
  window.__zbPing = [];
  (function () {
    try {
      var open = indexedDB.open('zb_probe_only', 1);
      open.onupgradeneeded = function () { open.result.createObjectStore('k'); };
      open.onsuccess = function () {
        var db = open.result;
        function once() {
          var startedAt = performance.now();
          try {
            var tx = db.transaction('k', 'readwrite');
            var store = tx.objectStore('k');
            store.put(new Uint8Array(1024), 'ping');
            store.get('ping');
            tx.oncomplete = function () {
              window.__zbPing.push([Math.round(startedAt), Math.round(performance.now() - startedAt)]);
              if (window.__zbPing.length > 600) window.__zbPing.shift();
            };
            tx.onerror = tx.onabort = function () {
              window.__zbPing.push([Math.round(startedAt), -1]);
            };
          } catch (e) { /* ignore */ }
          setTimeout(once, 1000);
        }
        once();
      };
    } catch (e) { /* 没有 IDB 的环境忽略 */ }
  })();

  window.__zbIdb = function () {
    var rows = Object.keys(bucket).map(function (key) {
      return { at: key, calls: bucket[key].calls, ms: Math.round(bucket[key].ms), max: bucket[key].max, bytes: bucket[key].bytes };
    }).sort(function (a, b) { return b.ms - a.ms; });
    return { uptime: Math.round(performance.now() - started), total: total, byDb: byDb, rows: rows.slice(0, 15) };
  };
})();
