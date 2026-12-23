// 「主机磁盘」面板的 DOM 模板。
//
// 这块以前是 index.html 里的 #hostDiskModal 弹窗，现在是独立页（路由 kind: 'host-panel'）。
// 面板 JS（host-disks-panel.js）按**固定 id** 绑定事件与渲染视图，所以这里的 id 一个都不能改名；
// 想调整排版只动 class / 结构外壳，别碰 id。
//
// 与只读的「主机磁盘管理」页（kind: 'host-disks'）分工不变：
//   管理页 = 一页看完所有主机 / 盘 / 卷（只读）；
//   本页   = 识别 SN、改别名、登记身份、上报遥测、写回数据组（会改数据）。
/**
 * 这页的侧栏：面板页不归 tier-dashboard 管，没有它自己的 side 渲染，
 * 不铺一份就只剩「书签」那一块，看着像坏了。条目全部走 app.js 已有的 data-action，
 * 点一下就是普通的页间导航（不在这里改 hash）。
 */
export function hostDisksPanelSidebarHtml() {
  const item = (action, label, extra = '') => `<div class="side-item" data-action="${action}"${extra}><span class="icon icon-dir"></span>${label}</div>`;
  return `<div class="side-title">数据组视图</div>
<div class="side-item" data-action="crumb" data-index="0"><span class="icon icon-dir"></span>此电脑</div>
${item('tier', '分层存储')}
${item('retire', '原版退役')}
${item('tier-config', '分层配置（规则与层位）')}
${item('layout', '分层落点（盘上结构）')}
${item('host-disks', '主机磁盘管理（盘 / 卷 / 别名）')}
${item('hd-disks', '磁盘（按盘看卷）')}
<div class="side-item active"><span class="icon icon-dir"></span>主机磁盘（识别 SN / 写回）</div>
${item('ufs', 'UFS 虚拟网盘', ' data-path="/ufs"')}
<div class="side-title side-sub">标签</div>
<div class="side-item" data-action="tags-view"><span class="icon icon-dir"></span>标签视图</div>`;
}

export function hostDisksPanelPageHtml() {
  return `
<div id="hostDiskPage" class="hd-page hd-card">
  <div class="stage-tools tier-tools">
    <span class="tier-tools-title">主机磁盘</span>
    <span class="tier-tools-sub">RS 遥测与卷清单归并 · 识别 SN / 改别名 / 上报与写回</span>
  </div>
  <div class="hd-tabs" role="tablist">
    <button id="hdTabVolumes" type="button" class="hd-tab active" data-view="volumes" role="tab">按卷</button>
    <button id="hdTabHosts" type="button" class="hd-tab" data-view="hosts" role="tab">按主机 / 磁盘</button>
    <button id="hdTabDiskSerials" type="button" class="hd-tab" data-view="diskserials" role="tab">磁盘 SN <span id="hdDiskSerialCount">0</span></button>
    <button id="hdTabMappings" type="button" class="hd-tab" data-view="mappings" role="tab">SN 映射 <span id="hdMapCount">0</span></button>
    <button id="hdTabHostAliases" type="button" class="hd-tab" data-view="hostaliases" role="tab">UUID 归并 <span id="hdHostAliasCount">0</span></button>
    <button id="hdTabDiskAliases" type="button" class="hd-tab" data-view="diskaliases" role="tab">磁盘归并 <span id="hdDiskAliasCount">0</span></button>
    <button id="hdTabTelemetry" type="button" class="hd-tab" data-view="telemetry" role="tab">本机遥测</button>
    <button id="hdFoldAll" type="button" class="dc-mini hd-tab-right" title="折叠/展开主机、磁盘与卷">全部折叠</button>
    <button id="hdRefresh" type="button" class="dc-mini" title="绕过缓存，强制重新读取 RS 遥测与清单">重新读取</button>
  </div>
  <div id="hdStats" class="hd-stats"></div>
  <div id="hdLocalVolumes"></div>
  <div class="hd-scroll">
  <p class="modal-note">从 RemoteStorage 账户根 <code>ufs-nodes/</code> 读取 CPP daemon / home_cloud 上报的主机与磁盘信息，与 dir-struct-gen 卷清单归并；同时读本机 <code>/api/hostinfo</code> 的卷身份（<code>.dir-struct-id</code> 或 Windows 卷序列号），按 volumeId 与清单卷精确配对并归档到 <code>localHost</code>。可手工把磁盘 SN 映射到 volumeId（人工确认的强关联，优先于主机名+盘符软关联）；映射与归并结果一并写回。凭据复用已连的 RemoteStorage 同步后端。</p>
  <div id="hdViewVolumes">
    <div id="hdList" class="dc-list hd-list"></div>
    <details class="hd-candidates-wrap">
      <summary id="hdCandSummary">设备身份注册表候选（0）</summary>
      <div id="hdCandidates" class="hd-candidates"></div>
    </details>
  </div>
  <div id="hdViewHosts" class="hidden">
    <label class="hd-filter" title="只影响「按主机 / 磁盘」视图的列表，不改变遥测数据">
      <input id="hdHideNoDisk" type="checkbox">
      <span>隐藏无磁盘的主机</span>
      <span id="hdHideNoDiskHint" class="hd-filter-hint"></span>
    </label>
    <div id="hdHostList" class="dc-list hd-list"></div>
  </div>
  <div id="hdViewDiskSerials" class="hidden">
    <p class="modal-note">按主机列出物理磁盘序列号（一块盘一行）。本机一栏来自 <code>/api/hostinfo</code> 的实时探测，标 <span class="hd-match hd-match-ok">smartctl</span> 表示经 ATA 直通读到的真 SN，标 <span class="hd-match hd-match-none">wmi</span> 表示 WMI 读到的值；其余主机来自 RemoteStorage 遥测上报。</p>
    <div id="hdDiskSerialList" class="dc-list hd-list"></div>
  </div>
  <div id="hdViewMappings" class="hidden">
    <p class="modal-note">手工确认的 <code>SN → volumeId</code> 映射，存于设备身份注册表 <code>/device-registry/identities</code>，优先于软关联。一个 SN 只能映射到一台卷。</p>
    <div id="hdMapForm" class="hd-map-form">
      <label>磁盘 SN <input id="hdMapSerial" type="text" placeholder="SMART SerialNumber" autocomplete="off"></label>
      <label>卷 volumeId <input id="hdMapVolume" type="text" list="hdMapVolumeOptions" placeholder="选择或输入 volumeId" autocomplete="off"></label>
      <datalist id="hdMapVolumeOptions"></datalist>
      <button id="hdMapAdd" type="button" class="primary">添加映射</button>
      <button id="hdCollectSerial" type="button" class="dc-mini" title="读取本机物理磁盘 SerialNumber，按「盘符 → volumeId」自动补齐映射；同一块盘多个分区只写第一条，其余留给人工裁决">采集本机 SN</button>
    </div>
    <div id="hdMapError" class="modal-error"></div>
    <div id="hdMapList" class="dc-list hd-list"></div>
  </div>
  <div id="hdViewHostAliases" class="hidden">
    <p class="modal-note">同一台主机换系统 / 换网卡后 <code>device_uuid</code> 会变。把旧 UUID 归并到一个规范 UUID，主机、磁盘与卷会自动合并显示。归并关系存在设备身份注册表的 <code>type:host</code> 实体。</p>
    <div id="hdHostAliasForm" class="hd-map-form">
      <label>规范 UUID <input id="hdHostAliasCanonical" type="text" list="hdHostAliasUuidOptions" placeholder="保留使用的 device_uuid" autocomplete="off"></label>
      <label>别名 UUID <input id="hdHostAliasUuid" type="text" list="hdHostAliasUuidOptions" placeholder="要归并进来的旧 device_uuid" autocomplete="off"></label>
      <datalist id="hdHostAliasUuidOptions"></datalist>
      <button id="hdHostAliasAdd" type="button" class="primary">添加归并</button>
    </div>
    <div id="hdHostAliasError" class="modal-error"></div>
    <div id="hdHostAliasList" class="dc-list hd-list"></div>
  </div>
  <div id="hdViewDiskAliases" class="hidden">
    <p class="modal-note">同一块物理磁盘在 SMART 与主机明细里可能用不同的标识（磁盘 UUID 或 SN）。把多个标识归并到一个规范标识，磁盘、逻辑分区与卷会自动合并显示。归并关系存在设备身份注册表的 <code>type:disk</code> 实体。</p>
    <div id="hdDiskAliasForm" class="hd-map-form">
      <label>规范标识（SN 或 UUID） <input id="hdDiskAliasCanonical" type="text" list="hdDiskAliasIdOptions" placeholder="保留使用的 SN / 磁盘 UUID" autocomplete="off"></label>
      <label>别名标识（SN 或 UUID） <input id="hdDiskAliasId" type="text" list="hdDiskAliasIdOptions" placeholder="要归并进来的 SN / 磁盘 UUID" autocomplete="off"></label>
      <datalist id="hdDiskAliasIdOptions"></datalist>
      <button id="hdDiskAliasAdd" type="button" class="primary">添加归并</button>
    </div>
    <div id="hdDiskAliasError" class="modal-error"></div>
    <div id="hdDiskAliasList" class="dc-list hd-list"></div>
  </div>
  </div>
  <div id="hdViewTelemetry" class="hidden">
    <p class="modal-note">把本机 <code>/api/hostinfo</code> 的磁盘、卷与分区映射写成 <code>ufs-nodes/{uuid}_disks.json</code>，字段与 cpp-daemon 的 reporter 一致（<code>host_info</code> / <code>physical_disks</code> / <code>logical_disks</code> / <code>disk_partition_mappings</code>）。文件写在 RS 账户根，<b>不进同步组数据组</b>。<br>
      <b>UUID 决定这台机器在页面上是不是同一条主机</b>：必须与遥测里本机已有的 <code>device_uuid</code> 一致，否则会多出一台同名主机、卷被拆到两条下面。UUID 与机器名存在服务端 <code>data/local-identity.json</code>（本机专属，不随同步组走）。</p>
    <div id="hdTelemetryIdentity" class="hd-stats"></div>
    <div class="hd-map-form">
      <label>本机 UUID <input id="hdTelemetryUuid" type="text" placeholder="与遥测里 device_uuid 一致" autocomplete="off" size="40"></label>
      <label>机器名 <input id="hdTelemetryName" type="text" placeholder="device_name" autocomplete="off"></label>
      <button id="hdTelemetryAlign" type="button" class="dc-mini" title="读 ufs-nodes/，按主机名找到本机那条，把它的 device_uuid / device_name 填进来并保存">按主机名对齐遥测</button>
      <button id="hdTelemetrySave" type="button" class="dc-mini">保存身份</button>
      <button id="hdTelemetryUpload" type="button" class="primary" title="生成遥测文档并写入 RS 账户根的 ufs-nodes/，不写同步组">上报遥测</button>
    </div>
    <div id="hdTelemetryError" class="modal-error"></div>
    <div id="hdTelemetryResult" class="dc-list hd-list"></div>
  </div>
  </div>
  <div id="hdError" class="modal-error"></div>
  <div class="modal-actions">
    <button id="hdWriteBack" type="button" class="primary">写回同步组数据组</button>
  </div>
  <div id="hdStatus" class="sync-status dc-sync" data-state="idle">状态：等待操作</div>
</div>`;
}
