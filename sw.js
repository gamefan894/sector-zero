const CACHE = 'sector-zero-v68';
const CORE = [
  './', './index.html', './manifest.json',
  './icon-192.png', './icon-512.png', './icon-maskable-512.png',
  './apple-touch-icon.png', './favicon-32.png', './favicon.ico',
  './textures.js', './sounds.js', './three.module.js',
  './GLTFLoader.js', './BufferGeometryUtils.js', './SkeletonUtils.js', './swat.glb',
  './ally.glb', './ual1.glb',
  './art-mode-survival.svg', './art-mode-boss.svg', './art-mode-pvp.svg', './art-cloud.svg',
  './fx/fx_explosion_sheet.png', './fx/fx_smoke_strip.png',
  './fx/fx_explosion_a.ogg', './fx/fx_explosion_b.ogg', './fx/fx_explosion_c.ogg',
  './fx/fx_explosion_big.ogg', './fx/fx_explosion_chunky.mp3',
  './fx/fx_slam.ogg', './fx/fx_slam_hit.oga', './fx/fx_slam_crack.oga', './fx/fx_impact_hit.oga',
  './fx/fx_fire_ignite.ogg', './fx/fx_fuse.ogg', './fx/fx_fire_loop.mp3',
  './tex/floor_concrete.jpg', './tex/wall_concrete_block.jpg', './tex/wall_brick.jpg',
  './tex/metal_corrugated.jpg', './tex/wood_crate.jpg'
];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE).then(c =>
      // 逐个缓存：单个文件缺失/404 不会导致整个离线缓存安装失败
      Promise.allSettled(CORE.map(u => c.add(u)))
    ).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', e => {
  e.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)));
      await self.clients.claim();
      // 新版本激活后主动刷新所有窗口，避免 TWA/PWA 停留在旧的 index.html
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of clients) {
        try { await client.navigate(client.url); } catch (err) { /* 忽略 */ }
      }
    })()
  );
});

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return;

  // 账号/云存档接口、联机房间接口绝不走缓存：这类请求必须实时返回，
  // 否则旧 SW 会把 enabled:false 或旧账号资料缓存下来，服务端改好了前端也不更新。
  if (url.pathname.startsWith('/api/') || url.pathname === '/lan' || url.pathname.startsWith('/lan/')) return;

  // 页面导航：网络优先，离线回退缓存，避免卡在旧 index.html
  if (e.request.mode === 'navigate') {
    // 强制绕过 GitHub Pages 的 HTTP 缓存（max-age=600），否则更新后最多会晚 10 分钟才生效
    e.respondWith(
      fetch(e.request, { cache: 'no-store' }).then(res => {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(e.request, copy));
        return res;
      }).catch(() => caches.match('./index.html'))
    );
    return;
  }

  // 同源静态资源：缓存优先 + 后台更新
  e.respondWith(
    caches.match(e.request).then(cached => {
      const network = fetch(e.request).then(res => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then(c => c.put(e.request, copy));
        }
        return res;
      }).catch(() => cached);
      return cached || network;
    })
  );
});
