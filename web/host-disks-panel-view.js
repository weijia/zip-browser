// 「主机磁盘」页里「识别与映射 / 遥测与写回」两个 tab 的 DOM 模板。
//
// 这块以前是整页（路由 kind: 'host-panel'），现在并进「主机磁盘」一页，作为页内 tab：
//   页外壳（标题条 + 4 个 tab + 概览 / 盘与卷两块）在 host-disks-page.js；
//   这里只产出「会改数据」的那一半，给 tier-dashboard 挂到 #hdPanelHost 里。
//
// 面板 JS（host-disks-panel.js）按**固定 id** 绑定事件与渲染视图，所以这里的 id 一个都不能改名；
// 想调整排版只动 class / 结构外壳，别碰 id。
//
// 已删掉的两块：「按卷」「按主机 / 磁盘」——它们是主标签页「概览」的重复视图，
// 浏览只看概览，这里的四个小 tab 只负责改数据（SN、别名与归并）。
export function hostDisksPanelBodyHtml() {
  return `
<div id="hostDiskPage" class="hd-page hd-card">
  <div class="hd-tabs hd-subtabs" role="tablist">
    <button id="hdTabDiskSerials" type="button" class="hd-tab active" data-view="diskserials" role="tab">磁盘 SN <span id="hdDiskSerialCount">0</span></button>
    <button id="hdTabMappings" type="button" class="hd-tab" data-view="mappings" role="tab">SN 映射 <span id="hdMapCount">0</span></button>
    <button id="hdTabHostAliases" type="button" class="hd-tab" data-view="hostaliases" role="tab">UUID 归并 <span id="hdHostAliasCount">0</span></button>
    <button id="hdTabDiskAliases" type="button" class="hd-tab" data-view="diskaliases" role="tab">磁盘归并 <span id="hdDiskAliasCount">0</span></button>
    <button id="hdFoldAll" type="button" class="dc-mini hd-tab-right" title="折叠/展开本页列出的主机与磁盘">全部折叠</button>
    <button id="hdRefresh" type="button" class="dc-mini" title="绕过缓存，强制重新读取 RS 遥测与清单">重新读取</button>
  </div>
  <div id="hdStats" class="hd-stats"></div>
  <div id="hdLocalVolumes"></div>
  <div class="hd-scroll">
  <p class="modal-note">这里只做会改数据的动作：识别 SN、把 SN 映射到卷、归并同一台主机 / 同一块盘的多个标识。
    浏览主机 / 盘 / 卷请回「概览」，看盘上各卷占比请去「盘与卷」。凭据复用已连的 RemoteStorage 同步后端。</p>
  <div id="hdViewDiskSerials">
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
  <details class="hd-candidates-wrap">
    <summary id="hdCandSummary">设备身份注册表候选（0）</summary>
    <div id="hdCandidates" class="hd-candidates"></div>
  </details>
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
  <div id="hdError" class="modal-error"></div>
  <div class="modal-actions">
    <button id="hdWriteBack" type="button" class="primary">写回同步组数据组</button>
  </div>
  <div id="hdStatus" class="sync-status dc-sync" data-state="idle">状态：等待操作</div>
</div>`;
}
