// 位置快照：URL hash 里放紧凑信息（可复制、刷新后仍在），
// 完整目标对象（含 zip 条目列表）放在 history.state，避免 URL 过长。
const PREFIX = '#!';

function toBase64Url(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text) {
  const normalized = text.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export function encodeLocation(snapshot) {
  return `${PREFIX}${toBase64Url(JSON.stringify({ v: 1, ...snapshot }))}`;
}

export function decodeLocation(hash) {
  if (typeof hash !== 'string' || !hash.startsWith(PREFIX)) return null;
  try {
    const data = JSON.parse(fromBase64Url(hash.slice(PREFIX.length)));
    if (!data || data.v !== 1 || !data.t || typeof data.t.k !== 'string') return null;
    return data;
  } catch {
    return null;
  }
}

export function compactTarget(target) {
  if (!target || target.kind === 'drives') return { k: 'drives' };
  if (target.kind === 'tags') {
    return {
      k: 'tags',
      s: Array.isArray(target.tags) ? target.tags.slice(0, 24) : [],
      m: target.mode === 'or' ? 'or' : 'and',
    };
  }
  if (target.kind === 'hd') return { k: 'hd', p: target.path || '' };
  if (target.kind === 'ufs') return { k: 'ufs', p: target.path || '/ufs' };
  if (target.kind === 'tier') return { k: 'tier', p: target.path || '/' };
  if (target.kind === 'retire') return { k: 'retire' };
  // 网盘远端索引：只认登记名（dir），刷新后还要回到同一个网盘。
  if (target.kind === 'net-index') return { k: 'net-index', p: target.dir || '' };
  if (target.kind === 'tier-config') return { k: 'tier-config' };
  if (target.kind === 'host-disks') return { k: 'host-disks' };
  // 「主机磁盘」操作页（原弹窗）：可写操作多，单独一页，刷新后仍停在原地。
  if (target.kind === 'host-panel') return { k: 'host-panel' };
  // 磁盘独立页（盘带 / 列表是页内视角，不进 hash：刷新后按本机记着的那个画法来）。
  if (target.kind === 'hd-disks') return { k: 'hd-disks' };
  if (target.kind === 'layout') return { k: 'layout', p: '/' };
  if (target.kind === 'ufs-tree') return { k: 'ufs-tree', p: target.path || '' };
  if (target.kind === 'ufs-node') {
    return { k: 'ufs-node', p: target.path || '', r: target.rel || '', n: target.name || '' };
  }
  if (target.kind === 'dir') return { k: 'dir', p: target.path };
  if (target.kind === 'file-detail') {
    return { k: 'file-detail', p: target.path, n: target.name, d: target.dir, s: target.size, m: target.mtime };
  }
  if (target.kind === 'preview') {
    return { k: 'preview', p: target.path, d: target.dir, u: target.url };
  }
  if (target.kind === 'zip') {
    return {
      k: 'zip',
      i: target.id,
      p: target.zipPath,
      d: target.zipDir,
      n: target.zipName,
      c: target.current,
    };
  }
  return { k: 'drives' };
}

function isPosix() {
  return typeof window !== 'undefined' && Boolean(window.ZB && window.ZB.posix);
}

export function winBasename(abs) {
  const value = String(abs || '').replace(/[\\/]+$/, '');
  if (!value || value === '/') return '';
  const parts = value.split(isPosix() ? '/' : /[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || value;
}

export function winDirname(abs) {
  const value = String(abs || '');
  if (isPosix()) {
    const clean = value.replace(/\/+$/, '');
    if (!clean || clean === '/') return '/';
    const index = clean.lastIndexOf('/');
    return index <= 0 ? '/' : clean.slice(0, index);
  }
  const index = value.lastIndexOf('\\');
  if (index <= 2) return value.slice(0, 3);
  return value.slice(0, index);
}

// 从 URL 快照重建本地目录 / 预览目标；zip 需要额外的服务端会话，由调用方处理。
export function localTargetFromCompact(snap) {
  if (!snap) return { kind: 'drives' };
  if (snap.k === 'tags') {
    return {
      kind: 'tags',
      tags: Array.isArray(snap.s) ? snap.s.filter((tag) => typeof tag === 'string' && tag.trim()).slice(0, 24) : [],
      mode: snap.m === 'or' ? 'or' : 'and',
    };
  }
  if (snap.k === 'hd') return { kind: 'hd', path: snap.p || '' };
  if (snap.k === 'ufs') return { kind: 'ufs', path: snap.p || '/ufs' };
  if (snap.k === 'tier') return { kind: 'tier', path: snap.p || '/' };
  // 退役独立页：刷新后要回到这一页，否则点进去再刷新会掉回「此电脑」。
  if (snap.k === 'retire') return { kind: 'retire', path: '/' };
  if (snap.k === 'net-index' && typeof snap.p === 'string' && snap.p) {
    return { kind: 'net-index', dir: snap.p, path: snap.p };
  }
  if (snap.k === 'tier-config') return { kind: 'tier-config' };
  if (snap.k === 'host-disks') return { kind: 'host-disks' };
  if (snap.k === 'host-panel') return { kind: 'host-panel' };
  if (snap.k === 'hd-disks') return { kind: 'hd-disks' };
  if (snap.k === 'layout') return { kind: 'layout', path: '/' };
  if (snap.k === 'ufs-tree' && typeof snap.p === 'string' && snap.p) {
    return { kind: 'ufs-tree', path: snap.p };
  }
  if (snap.k === 'ufs-node' && typeof snap.p === 'string' && snap.p && typeof snap.r === 'string' && snap.r) {
    return {
      kind: 'ufs-node',
      path: snap.p,
      rel: snap.r,
      name: snap.n || winBasename(snap.r),
    };
  }
  if (snap.k === 'dir' && typeof snap.p === 'string' && snap.p) {
    return { kind: 'dir', path: snap.p };
  }
  if (snap.k === 'file-detail' && typeof snap.p === 'string' && snap.p) {
    return {
      kind: 'file-detail',
      path: snap.p,
      name: snap.n || winBasename(snap.p),
      dir: snap.d || winDirname(snap.p),
      size: Number(snap.s) || 0,
      mtime: Number(snap.m) || 0,
    };
  }
  if (snap.k === 'preview' && typeof snap.p === 'string' && snap.p) {
    return {
      kind: 'preview',
      scope: 'local',
      path: snap.p,
      dir: snap.d || winDirname(snap.p),
      label: winBasename(snap.p),
      url: snap.u || null,
    };
  }
  return { kind: 'drives' };
}
