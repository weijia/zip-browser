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

  // 阶段标签：包住 performance.mark，把每个 IDB 操作归到「上一条 zb:* 标记之后」的阶段里。
  // 业务代码不用改——它本来就在打 zb:* 标记。
  var phase = 'boot';
  // 「这一页为什么画了两次以上」：整页渲染入口每次进来抓一次栈，
  // 再配一份 zb:* 事件流水（含派发方栈），才能说清第二次是谁触发的。
  var renderCalls = [];
  var eventLog = [];
  window.__zbRenderCalls = renderCalls;
  window.__zbEvents = eventLog;
  try {
    var originalMark = performance.mark;
    performance.mark = function () {
      try {
        if (arguments.length) {
          phase = String(arguments[0]);
          if (phase === 'zb:tier:render-call' && renderCalls.length < 50) {
            renderCalls.push({
              at: Math.round(performance.now()),
              stack: String((new Error()).stack || '').split('\n').slice(1, 9).map(function (line) {
                return line.trim().replace(/^at\s+/, '').replace(/\(?([^/\\()]+:\d+:\d+)\)?$/, '$1').slice(0, 80);
              })
            });
          }
        }
      } catch (e) { /* ignore */ }
      return originalMark.apply(performance, arguments);
    };
  } catch (e) { /* ignore */ }
  // 事件流水：只记 zb:* 自定义事件（连接就绪、磁盘回写这些），每条带派发方栈。
  try {
    var originalDispatch = window.dispatchEvent;
    window.dispatchEvent = function (ev) {
      try {
        var type = ev && ev.type ? String(ev.type) : '';
        if (type.indexOf('zb:') === 0 && eventLog.length < 200) {
          eventLog.push({
            at: Math.round(performance.now()),
            type: type,
            stack: String((new Error()).stack || '').split('\n').slice(1, 7).map(function (line) {
              return line.trim().replace(/^at\s+/, '').replace(/\(?([^/\\()]+:\d+:\d+)\)?$/, '$1').slice(0, 80);
            })
          });
        }
      } catch (e) { /* ignore */ }
      return originalDispatch.apply(window, arguments);
    };
  } catch (e) { /* ignore */ }
  var phases = Object.create(null);

  // 每个库/模式的「事务占用」：同一库的读写事务是串行的，事务总时长≈这块库被占住的时间。
  var dbBusy = Object.create(null);

  function callerOf(from, to) {
    var stack = String((new Error()).stack || '').split('\n').slice(from || 3, to || 6);
    return stack.map(function (line) {
      return line.trim().replace(/^at\s+/, '').replace(/\(.*?([^/\\]+:\d+:\d+)\)/, '$1').slice(0, 70);
    }).join(' < ');
  }

  // 事务里到底做了读还是写：@zenfs/dom 的 IndexedDBStore 一律开 readwrite，
  // 于是「读一个文件」也占一条写通道。这里按事务里实际发过的请求给它归类，
  // 才能说清「3,000 多个 readwrite 事务里有几个是真写」。
  var WRITE_OPS = { put: 1, add: 1, delete: 1, clear: 1 };
  var txKinds = Object.create(null);
  // 「谁开的这些事务」：抽样抓栈（每 8 条抓 1 条），按创建者聚合耗时。
  // 全量抓栈会自己把首屏拖慢，抽样足够看出是哪个代码路径在刷事务。
  var txWho = Object.create(null);
  var txWhoSeq = 0;

  function wrap(proto, name) {
    var original = proto[name];
    if (typeof original !== 'function') return;
    proto[name] = function () {
      var call = this;
      var args = arguments;
      var startedAt = performance.now();
      var ph = phase;
      var where = '';
      try {
        where = (call.transaction && call.transaction.db ? call.transaction.db.name : '?') + '/' + call.name;
      } catch (e) { where = '?'; }
      try {
        var ownerTx = call.transaction;
        if (ownerTx && ownerTx.__zbOps) {
          if (WRITE_OPS[name]) ownerTx.__zbOps.write += 1;
          else ownerTx.__zbOps.read += 1;
        }
      } catch (e) { /* ignore */ }
      // 热路径不抓调用栈：每个操作都 new Error() 会自己把首屏拖慢十几秒，
      // 那样测出来的就不是应用的问题。栈只在「慢操作」上采样。
      var key = name + ' ' + where;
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
        var pb = phases[ph] || (phases[ph] = { calls: 0, ms: 0, ops: Object.create(null) });
        pb.calls += 1;
        pb.ms += cost;
        var opKey = name + ' ' + where;
        var po = pb.ops[opKey] || (pb.ops[opKey] = { calls: 0, ms: 0, max: 0 });
        po.calls += 1;
        po.ms += cost;
        if (cost > po.max) po.max = Math.round(cost);
        if (byDb[where]) {
          byDb[where].ms += cost;
          if (cost > byDb[where].max) byDb[where].max = Math.round(cost);
        }
        if (cost > 120) {
          slow.push({
            t: Math.round(startedAt),
            ms: Math.round(cost),
            op: name,
            where: where,
            key: argKey,
            bytes: bytes,
            at: callerOf().slice(0, 110)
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

  // 事务探针：同一库的读写事务是串行的，事务总时长≈这块库被占住的时间。
  // 除了保留 >1s 的明细，还按「库/模式」累计次数、总时长、最长，用来判断
  // 卡顿是「某个库被写事务挂住」还是「整体都在排队」。
  var txns = [];
  try {
    var originalTx = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (scope, mode) {
      var tx = originalTx.apply(this, arguments);
      var modeName = mode || 'readonly';
      var dbName = '';
      try { dbName = tx.db.name; } catch (e) { /* ignore */ }
      var bucketKey = dbName + '/' + modeName;
      var txPhase = phase;
      // 只在读写事务上抓栈：读写事务会锁住整个库，必须知道是谁开的。
      var rec = { at: Math.round(performance.now()), done: null, total: 0, key: modeName === 'readwrite' ? callerOf(2, 9) : '', db: dbName, mode: modeName, scope: String(scope), phase: txPhase };
      var busy = dbBusy[bucketKey] || (dbBusy[bucketKey] = { count: 0, ms: 0, max: 0, open: 0 });
      busy.count += 1;
      busy.open += 1;
      // 这条事务实际做了读还是写（@zenfs/dom 把所有事务都开成 readwrite）
      var ops = { read: 0, write: 0 };
      rec.ops = ops;
      try { tx.__zbOps = ops; } catch (e) { /* ignore */ }
      var pbk = phases[txPhase] || (phases[txPhase] = { calls: 0, ms: 0, ops: Object.create(null), tx: { count: 0, ms: 0, rw: Object.create(null) } });
      if (!pbk.tx) pbk.tx = { count: 0, ms: 0, rw: Object.create(null) };
      // 抽样记录「这条事务是谁开的」：只对 config/数据组库、每 8 条抓 1 条。
      var who = '';
      try {
        if (dbName.indexOf('zen-fs-config-config-dir-struct-gen') >= 0 && (txWhoSeq++ % 8) === 0) {
          who = callerOf(2, 11);
        }
      } catch (e) { /* ignore */ }
      function settle() {
        rec.done = Math.round(performance.now());
        rec.total = rec.done - rec.at;
        busy.open -= 1;
        busy.ms += rec.total;
        if (rec.total > busy.max) busy.max = rec.total;
        var kind = ops.write > 0
          ? (ops.read > 0 ? 'mix' : 'write')
          : (ops.read > 0 ? 'read' : 'empty');
        rec.kind = kind;
        var kk = bucketKey + '|' + kind;
        var tk = txKinds[kk] || (txKinds[kk] = { db: bucketKey, kind: kind, count: 0, ms: 0, max: 0 });
        tk.count += 1;
        tk.ms += rec.total;
        if (rec.total > tk.max) tk.max = rec.total;
        if (who) {
          var wb = txWho[who] || (txWho[who] = { n: 0, ms: 0, max: 0, kind: '' });
          wb.n += 1;
          wb.ms += rec.total;
          if (rec.total > wb.max) wb.max = rec.total;
          if (!wb.kind) wb.kind = kind;
        }
        if (rec.total > 300) {
          var g = pbk.tx.rw[bucketKey] || (pbk.tx.rw[bucketKey] = { count: 0, ms: 0, max: 0, who: '' });
          g.count += 1;
          g.ms += rec.total;
          if (rec.total > g.max) g.max = rec.total;
          if (!g.who && rec.key) g.who = rec.key;
          pbk.tx.count += 1;
          pbk.tx.ms += rec.total;
        }
        if (rec.total > 1000 && txns.length < 2000) {
          txns.push(rec);
        }
      }
      tx.addEventListener('complete', settle, { once: true });
      tx.addEventListener('abort', function () {
        rec.done = -1;
        rec.total = Math.round(performance.now()) - rec.at;
        busy.open -= 1;
        busy.ms += rec.total;
        if (rec.total > busy.max) busy.max = rec.total;
        if (txns.length < 2000) txns.push(rec);
      }, { once: true });
      return tx;
    };
  } catch (e) { /* ignore */ }

  /** 按「库/模式 + 这条事务实际读还是写」的拆分：次数、总时长、最长。 */
  window.__zbTxKinds = function () {
    var rows = Object.keys(txKinds).map(function (k) {
      var t = txKinds[k];
      return { db: t.db, kind: t.kind, count: t.count, ms: Math.round(t.ms), max: t.max };
    });
    rows.sort(function (a, b) { return b.ms - a.ms; });
    return { uptime: Math.round(performance.now() - started), rows: rows };
  };

  /** 抽样版「谁开的 config 库事务」：按创建者聚合次数/总时长/最长。 */
  window.__zbTxWho = function () {
    var rows = Object.keys(txWho).map(function (k) {
      var w = txWho[k];
      return { who: k, n: w.n, ms: Math.round(w.ms), max: w.max, kind: w.kind };
    });
    rows.sort(function (a, b) { return b.ms - a.ms; });
    return { uptime: Math.round(performance.now() - started), total: Object.keys(txWho).length, rows: rows.slice(0, 12) };
  };

  /** 按「库/模式」的串行占用：事务次数、总时长、最长、仍在开着的个数。 */  window.__zbDbBusy = function () {
    var now = performance.now();
    var rows = Object.keys(dbBusy).map(function (key) {
      var b = dbBusy[key];
      return { db: key, count: b.count, ms: Math.round(b.ms), max: b.max, open: b.open };
    });
    rows.sort(function (a, b) { return b.ms - a.ms; });
    return { uptime: Math.round(now - started), rows: rows };
  };

  /** 按阶段（zb:* 标记之间）汇总的 IDB 操作：次数、墙钟总和、最长的几个操作。 */
  window.__zbPhaseTable = function () {
    var out = [];
    Object.keys(phases).forEach(function (name) {
      var p = phases[name];
      var ops = Object.keys(p.ops).map(function (k) {
        return { op: k, calls: p.ops[k].calls, ms: Math.round(p.ops[k].ms), max: p.ops[k].max };
      }).sort(function (a, b) { return b.ms - a.ms; });
      var txGroups = [];
      if (p.tx && p.tx.rw) {
        Object.keys(p.tx.rw).forEach(function (k) {
          txGroups.push({ db: k, count: p.tx.rw[k].count, ms: Math.round(p.tx.rw[k].ms), max: p.tx.rw[k].max, who: p.tx.rw[k].who });
        });
        txGroups.sort(function (a, b) { return b.ms - a.ms; });
      }
      out.push({ phase: name, calls: p.calls, ms: Math.round(p.ms), ops: ops.slice(0, 6), tx: txGroups.slice(0, 5) });
    });
    out.sort(function (a, b) { return b.ms - a.ms; });
    return out;
  };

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

  /** 整页渲染入口被调了几次、每次是谁调的；以及 zb:* 事件流水（谁派发的）。 */
  window.__zbRepaint = function () {
    return { renders: renderCalls, events: eventLog };
  };

  // 「主线程被谁堵住了」：long-animation-frame 会给每个 >50ms 的帧列出脚本归属
  // （文件 + 函数名 + 各自耗时），比只看到「卡了 10 秒」有用得多。
  window.__zbLoaf = [];
  try {
    var loafObserver = new PerformanceObserver(function (list) {
      list.getEntries().forEach(function (entry) {
        if (window.__zbLoaf.length >= 120) return;
        var scripts = (entry.scripts || []).map(function (s) {
          return {
            src: String(s.sourceURL || '').replace(/^https?:\/\/[^/]+/, '').slice(0, 60),
            fn: String(s.sourceFunctionName || '').slice(0, 40),
            ms: Math.round(s.duration || 0),
            invoker: String(s.invoker || '').slice(0, 30)
          };
        }).filter(function (s) { return s.ms >= 20; }).sort(function (a, b) { return b.ms - a.ms; });
        window.__zbLoaf.push({
          at: Math.round(entry.startTime),
          ms: Math.round(entry.duration || 0),
          blocking: Math.round(entry.blockingDuration || 0),
          style: Math.round(entry.styleAndLayoutDuration || 0),
          scripts: scripts.slice(0, 5)
        });
      });
    });
    loafObserver.observe({ type: 'long-animation-frame', buffered: true });
  } catch (e) { /* 旧浏览器没有这个类型 */ }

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

  // 主线程事件循环滞后探针：50ms 心跳，记录「被饿住 ≥150ms」的空档。
  // 用来区分两种完全不同的卡顿：主线程在算（这里会有大空档）vs 主线程空闲但 IDB 请求本身排不上队（这里空档很小）。
  window.__zbLag = [];
  window.__zbLagState = 'init';
  (function () {
    var last = performance.now();
    setInterval(function () {
      var now = performance.now();
      var gap = Math.round(now - last - 50);
      window.__zbLagState = document.visibilityState + '/' + (document.hasFocus() ? 'focus' : 'blur');
      if (gap > 150) window.__zbLag.push([Math.round(last), gap]);
      if (window.__zbLag.length > 500) window.__zbLag.shift();
      last = now;
    }, 50);
  })();

  window.__zbIdb = function () {
    var rows = Object.keys(bucket).map(function (key) {
      return { at: key, calls: bucket[key].calls, ms: Math.round(bucket[key].ms), max: bucket[key].max, bytes: bucket[key].bytes };
    }).sort(function (a, b) { return b.ms - a.ms; });
    return { uptime: Math.round(performance.now() - started), total: total, byDb: byDb, rows: rows.slice(0, 15) };
  };
})();
