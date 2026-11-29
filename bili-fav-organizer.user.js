// ==UserScript==
// @name         B站收藏夹整理器
// @name:en      Bilibili Favorites Organizer
// @namespace    https://github.com/4everbard/bili-fav-organizer
// @version      1.1.1
// @description  扫描收藏夹 → 导出 JSON → 按方案批量新建收藏夹并移动内容。全程在浏览器本地运行，登录凭证不外传。
// @author       4everbard
// @license      MIT
// @homepageURL  https://github.com/4everbard/bili-fav-organizer
// @supportURL   https://github.com/4everbard/bili-fav-organizer/issues
// @updateURL    https://cdn.jsdelivr.net/gh/4everbard/bili-fav-organizer@main/bili-fav-organizer.user.js
// @downloadURL  https://cdn.jsdelivr.net/gh/4everbard/bili-fav-organizer@main/bili-fav-organizer.user.js
// @match        https://*.bilibili.com/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

/*
 * 安装：Tampermonkey → 新建脚本 → 清空模板 → 粘贴本文件全文 → 保存
 *       然后刷新 B 站收藏夹页面，右下角出现面板
 *
 * 面板分两步：
 *   ① 扫描：读取指定收藏夹的全部内容 → 导出 fav_raw.json 交给 AI 分析
 *   ② 执行：导入 AI 生成的方案 plan.json → 先试跑 2 条 → 确认无误再全量
 *
 * 安全设计：
 *   - 只发请求给 api.bilibili.com，不向任何第三方上传数据
 *   - 不读取 SESSDATA，只从 cookie 取 bili_jct 作为 CSRF token
 *   - 移动前校验目标收藏夹容量（B 站单夹 1000 条上限，超限会「假成功」导致视频消失）
 *   - 每批之间有节流，撞风控自动退避重试
 *   - 全程写日志，可导出 journal 用于核对
 */

(function () {
  'use strict';

  const VERSION = '1.1.1';

  // 每次运行都重建面板，方便反复调试时不会「已经运行过了」直接退出
  const oldPanel = document.getElementById('bfz-panel');
  if (oldPanel) oldPanel.remove();
  const oldMini = document.querySelector('.bfz-mini');
  if (oldMini) oldMini.remove();
  window.__BFZ_LOADED__ = true;
  console.log(`%c[收藏夹整理器] v${VERSION} 脚本已注入 ✓`, 'color:#fb7299;font-weight:700');

  /* ============================ 配置 ============================ */

  const CFG = {
    api: 'https://api.bilibili.com',
    pageSize: 20,
    reqGap: 700,          // 每次请求间隔(ms)
    moveBatch: 40,        // 单次移动最多条数
    folderCap: 1000,      // 自建收藏夹容量上限
    maxRetry: 2
  };

  const COLOR = { pink: '#fb7299', deep: '#d94f74', ink: '#18191c', sub: '#61666d', line: '#e3e5e7', bg: '#ffffff', soft: '#f6f7f8' };

  /* ============================ 工具 ============================ */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const jitter = () => CFG.reqGap + Math.floor(Math.random() * 300);
  const pad = (n) => String(n).padStart(2, '0');

  function stamp() {
    const d = new Date();
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function cookies() {
    const get = (k) => {
      const m = document.cookie.match(new RegExp('(^|;\\s*)' + k + '=([^;]*)'));
      return m ? decodeURIComponent(m[2]) : '';
    };
    return { csrf: get('bili_jct'), uid: get('DedeUserID') };
  }

  // bvid -> aid 兜底换算（方案里只给了 BV 号时用）
  const XOR_CODE = 23442827791579n;
  const MASK_CODE = 2251799813685247n;
  const BASE = 58n;
  const TABLE = 'FcwAPNKTMug3GV5Lj7EJnHpWsx4tb8haYeviqBz6rkCy12mUSDQX9RdoZf';
  function bv2av(bvid) {
    if (!bvid || !/^BV/.test(bvid)) return 0;
    const arr = Array.from(bvid);
    [arr[3], arr[9]] = [arr[9], arr[3]];
    [arr[4], arr[7]] = [arr[7], arr[4]];
    arr.splice(0, 3);
    const tmp = arr.reduce((pre, c) => pre * BASE + BigInt(TABLE.indexOf(c)), 0n);
    return Number((tmp & MASK_CODE) ^ XOR_CODE);
  }

  /* ============================ 接口 ============================ */

  async function getJSON(url, retry = 0) {
    const res = await fetch(url, { credentials: 'include', headers: { Accept: 'application/json' } });
    if (res.status === 412) {
      if (retry < CFG.maxRetry) {
        log('warn', `触发风控 412，等待 ${8 * (retry + 1)}s 后重试`);
        await sleep(8000 * (retry + 1));
        return getJSON(url, retry + 1);
      }
      throw new Error('触发 B 站风控（412），请隔几分钟再试');
    }
    return res.json();
  }

  async function postForm(path, data, retry = 0) {
    const body = new URLSearchParams(data).toString();
    const res = await fetch(CFG.api + path, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body
    });
    if (res.status === 412) {
      if (retry < CFG.maxRetry) {
        log('warn', `触发风控 412，等待 ${8 * (retry + 1)}s 后重试`);
        await sleep(8000 * (retry + 1));
        return postForm(path, data, retry + 1);
      }
      throw new Error('触发 B 站风控（412），请隔几分钟再试');
    }
    return res.json();
  }

  async function whoAmI() {
    const d = await getJSON(CFG.api + '/x/web-interface/nav');
    if (d.code !== 0 || !d.data || !d.data.isLogin) throw new Error('未检测到登录状态，请先登录 B 站');
    return { mid: d.data.mid, name: d.data.uname };
  }

  async function listFolders(mid) {
    const d = await getJSON(`${CFG.api}/x/v3/fav/folder/created/list-all?up_mid=${mid}`);
    if (d.code !== 0) throw new Error(`读取收藏夹列表失败：${d.message}`);
    const list = (d.data && d.data.list) || [];
    return list.map((f) => ({
      id: String(f.id),
      title: f.title,
      count: f.media_count || 0,
      isDefault: /默认收藏夹/.test(f.title)
    }));
  }

  async function scanFolder(mediaId, onProgress) {
    const items = [];
    let bad = 0;
    let pn = 1;
    let info = null;
    while (true) {
      const url = `${CFG.api}/x/v3/fav/resource/list?media_id=${mediaId}&pn=${pn}&ps=${CFG.pageSize}` +
        `&platform=web&order=mtime&type=0&tid=0&keyword=`;
      const d = await getJSON(url);
      if (d.code !== 0) throw new Error(`读取内容失败（code=${d.code} ${d.message}）。私密收藏夹需登录，确认你已登录且是本人。`);
      const data = d.data || {};
      if (!info) info = data.info || {};
      const medias = data.medias || [];
      if (!medias.length) break;
      medias.forEach((m) => {
        const n = normalize(m);
        if (n.invalid) bad += 1;
        items.push(n);
      });
      if (onProgress) onProgress(items.length, info.media_count || 0, bad);
      if (!data.has_more) break;
      pn += 1;
      await sleep(jitter());
    }
    return { info, items };
  }

  function normalize(m) {
    const attr = m.attr || 0;
    const title = (m.title || '').trim();
    const upper = m.upper || {};
    const cnt = m.cnt_info || {};
    return {
      aid: m.id,
      type: m.type,
      bvid: m.bvid || '',
      title,
      up: upper.name || '',
      up_mid: upper.mid || 0,
      duration: m.duration || 0,
      fav_time: m.fav_time || 0,
      pubtime: m.pubtime || 0,
      intro: (m.intro || '').slice(0, 300),
      view: cnt.play || 0,
      fav: cnt.collect || 0,
      cover: (m.cover || '').replace('http://', 'https://'),
      invalid: !!(attr & 1) || !m.bvid || /^已失效/.test(title)
    };
  }

  async function createFolder(title, privacy, csrf) {
    const d = await postForm('/x/v3/fav/folder/add', { title, privacy: String(privacy), csrf });
    if (d.code !== 0) throw new Error(`新建「${title}」失败：${d.message}（code=${d.code}）`);
    return String(d.data.id);
  }

  async function moveItems(srcId, tarId, resources, mid, csrf) {
    return postForm('/x/v3/fav/resource/move', {
      src_media_id: String(srcId),
      tar_media_id: String(tarId),
      mid: String(mid),
      resources: resources.join(','),
      platform: 'web',
      csrf
    });
  }

  /* ============================ 样式 ============================ */

  const CSS = `
  #bfz-panel{position:fixed;right:20px;bottom:20px;width:432px;max-height:78vh;z-index:2147483000;
    background:${COLOR.bg};border:1px solid ${COLOR.line};border-radius:14px;display:flex;flex-direction:column;
    font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
    box-shadow:0 12px 40px rgba(0,0,0,.14);overflow:hidden;color:${COLOR.ink}}
  #bfz-panel *{box-sizing:border-box}
  .bfz-head{display:flex;align-items:center;gap:8px;padding:12px 14px;border-bottom:1px solid ${COLOR.line};background:linear-gradient(180deg,#fff,#fafbfc)}
  .bfz-dot{width:8px;height:8px;border-radius:50%;background:${COLOR.pink};box-shadow:0 0 0 3px rgba(251,114,153,.18)}
  .bfz-name{font-size:13px;font-weight:650;letter-spacing:.2px}
  .bfz-ver{font-size:10px;color:${COLOR.sub};background:${COLOR.soft};padding:1px 6px;border-radius:20px}
  .bfz-x{margin-left:auto;border:0;background:none;font-size:18px;line-height:1;color:${COLOR.sub};cursor:pointer;padding:0 2px}
  .bfz-x:hover{color:${COLOR.ink}}
  .bfz-tabs{display:flex;gap:4px;padding:8px 12px 0;border-bottom:1px solid ${COLOR.line}}
  .bfz-tab{border:0;background:none;font-size:12px;padding:7px 12px;border-radius:8px 8px 0 0;cursor:pointer;color:${COLOR.sub};font-weight:500}
  .bfz-tab.on{color:${COLOR.pink};background:${COLOR.soft};font-weight:650}
  .bfz-body{padding:12px 14px;overflow-y:auto;flex:1;font-size:12px}
  .bfz-body::-webkit-scrollbar{width:6px}
  .bfz-body::-webkit-scrollbar-thumb{background:#dcdfe2;border-radius:3px}
  .bfz-pane{display:none}
  .bfz-pane.on{display:block}
  .bfz-row{display:flex;gap:8px;align-items:center;margin-bottom:10px}
  .bfz-label{font-size:11px;color:${COLOR.sub};margin-bottom:5px;display:block}
  .bfz-sel,.bfz-inp{width:100%;border:1px solid ${COLOR.line};border-radius:8px;padding:7px 9px;font-size:12px;
    background:#fff;color:${COLOR.ink};outline:none;font-family:inherit}
  .bfz-sel:focus,.bfz-inp:focus{border-color:${COLOR.pink}}
  .bfz-btn{border:1px solid transparent;border-radius:8px;padding:8px 12px;font-size:12px;font-weight:600;cursor:pointer;
    background:${COLOR.pink};color:#fff;font-family:inherit;transition:.15s}
  .bfz-btn:hover:not(:disabled){background:${COLOR.deep}}
  .bfz-btn:disabled{opacity:.45;cursor:not-allowed}
  .bfz-btn.ghost{background:#fff;color:${COLOR.ink};border-color:${COLOR.line}}
  .bfz-btn.ghost:hover:not(:disabled){border-color:#c9cdd1;background:${COLOR.soft}}
  .bfz-btn.danger{background:#fff;color:#d03050;border-color:#f3c2cc}
  .bfz-btn.danger:hover:not(:disabled){background:#fff5f7}
  .bfz-bar{height:5px;border-radius:3px;background:${COLOR.soft};overflow:hidden;margin:8px 0}
  .bfz-bar>i{display:block;height:100%;width:0;background:linear-gradient(90deg,${COLOR.pink},#ff9fb8);transition:width .25s}
  .bfz-log{max-height:168px;overflow-y:auto;background:#1b1d21;border-radius:10px;padding:9px 10px;
    font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11px;line-height:1.65;color:#c9cdd4}
  .bfz-log::-webkit-scrollbar{width:5px}
  .bfz-log::-webkit-scrollbar-thumb{background:#3a3d43;border-radius:3px}
  .bfz-log b{color:#8ab4f8;font-weight:400}
  .bfz-log .ok{color:#7ec699}.bfz-log .warn{color:#e8b96a}.bfz-log .err{color:#ef7d7d}
  .bfz-stat{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin:10px 0}
  .bfz-card{background:${COLOR.soft};border-radius:9px;padding:8px 10px}
  .bfz-card i{display:block;font-size:16px;font-weight:700;font-style:normal;line-height:1.3}
  .bfz-card span{font-size:10px;color:${COLOR.sub}}
  .bfz-tip{color:${COLOR.sub};font-size:11px;line-height:1.6;margin:6px 0 10px}
  .bfz-tbl{width:100%;border-collapse:collapse;font-size:11px;margin:8px 0}
  .bfz-tbl th{text-align:left;color:${COLOR.sub};font-weight:500;padding:5px 6px;border-bottom:1px solid ${COLOR.line}}
  .bfz-tbl td{padding:5px 6px;border-bottom:1px solid #f2f3f5}
  .bfz-tbl td.num{text-align:right;font-variant-numeric:tabular-nums}
  .bfz-warnbox{background:#fff8f0;border:1px solid #ffe0bf;border-radius:8px;padding:8px 10px;font-size:11px;color:#8a5a14;line-height:1.6;margin-bottom:10px}
  .bfz-mini{position:fixed;right:20px;bottom:20px;z-index:2147483000;background:${COLOR.pink};color:#fff;border:0;
    border-radius:24px;padding:10px 16px;font-size:12px;font-weight:650;cursor:pointer;box-shadow:0 6px 20px rgba(251,114,153,.4);
    font-family:inherit}
  `;

  function injectCSS() {
    const s = document.createElement('style');
    s.textContent = CSS;
    document.head.appendChild(s);
  }

  /* ============================ 状态 ============================ */

  const S = {
    me: null,
    folders: [],
    scanning: false,
    running: false,
    stop: false,
    plan: null,
    journal: [],
    moved: new Set()   // 已搬走的资源，防止试跑后全量重复搬
  };

  /* ============================ 面板 ============================ */

  let panel, logBox, minBtn;

  function log(kind, msg) {
    if (!logBox) return;
    const line = document.createElement('div');
    line.className = kind === 'ok' ? 'ok' : kind === 'warn' ? 'warn' : kind === 'err' ? 'err' : '';
    line.textContent = `[${stamp()}] ${msg}`;
    logBox.appendChild(line);
    logBox.scrollTop = logBox.scrollHeight;
    console.log('[收藏夹整理器]', msg);
  }

  function el(tag, cls, html) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (html != null) n.innerHTML = html;
    return n;
  }

  function buildPanel() {
    panel = el('div');
    panel.id = 'bfz-panel';
    panel.innerHTML = `
      <div class="bfz-head">
        <span class="bfz-dot"></span>
        <span class="bfz-name">收藏夹整理器</span>
        <span class="bfz-ver">v${VERSION}</span>
        <button class="bfz-x" title="收起">×</button>
      </div>
      <div class="bfz-tabs">
        <button class="bfz-tab on" data-tab="scan">① 扫描导出</button>
        <button class="bfz-tab" data-tab="run">② 执行方案</button>
      </div>
      <div class="bfz-body">
        <div class="bfz-pane on" data-pane="scan">
          <label class="bfz-label">要整理的收藏夹</label>
          <div class="bfz-row">
            <select class="bfz-sel" id="bfz-src"></select>
          </div>
          <div class="bfz-row">
            <input class="bfz-inp" id="bfz-manual" placeholder="手动填 media_id（列表没读出来时才用，可留空）">
          </div>
          <div class="bfz-row">
            <button class="bfz-btn" id="bfz-scan">开始扫描</button>
            <button class="bfz-btn ghost" id="bfz-export" disabled>导出 fav_raw.json</button>
          </div>
          <div class="bfz-bar"><i id="bfz-bar-scan"></i></div>
          <div class="bfz-stat">
            <div class="bfz-card"><i id="bfz-n1">—</i><span>已读取</span></div>
            <div class="bfz-card"><i id="bfz-n2">—</i><span>夹内总数</span></div>
            <div class="bfz-card"><i id="bfz-n3">—</i><span>已失效</span></div>
          </div>
          <div class="bfz-tip">扫描只读，不会修改任何东西。导出的 JSON 交给 AI，它会按真实内容算出分类方案。</div>
        </div>

        <div class="bfz-pane" data-pane="run">
          <label class="bfz-label">方案文件（plan.json）</label>
          <div class="bfz-row">
            <input type="file" class="bfz-inp" id="bfz-file" accept=".json,application/json">
          </div>
          <div id="bfz-preview"></div>
          <div class="bfz-row" style="margin-top:10px">
            <label style="font-size:11px;color:${COLOR.sub};display:flex;align-items:center;gap:5px;cursor:pointer">
              <input type="checkbox" id="bfz-priv"> 新建收藏夹设为私密
            </label>
          </div>
          <div class="bfz-row">
            <button class="bfz-btn" id="bfz-dry" disabled>试跑 2 条</button>
            <button class="bfz-btn" id="bfz-run" disabled>全量执行</button>
            <button class="bfz-btn ghost" id="bfz-stop" disabled>停止</button>
          </div>
          <div class="bfz-bar"><i id="bfz-bar-run"></i></div>
          <div class="bfz-warnbox">
            B 站自建收藏夹上限 1000 条，超限移动会「假成功」导致视频消失。本工具会逐夹校验剩余容量，装不下的会跳过并告警。
          </div>
        </div>

        <div class="bfz-log" id="bfz-log"></div>
      </div>
    `;
    document.body.appendChild(panel);
    // 兜底定位：万一站点 CSP 挡掉了注入的 <style>，面板至少还看得见
    panel.style.cssText = 'position:fixed;right:20px;bottom:20px;width:432px;z-index:2147483647';
    logBox = panel.querySelector('#bfz-log');

    panel.querySelector('.bfz-x').onclick = () => {
      panel.style.display = 'none';
      showMini();
    };

    panel.querySelectorAll('.bfz-tab').forEach((b) => {
      b.onclick = () => {
        panel.querySelectorAll('.bfz-tab').forEach((x) => x.classList.toggle('on', x === b));
        panel.querySelectorAll('.bfz-pane').forEach((p) => p.classList.toggle('on', p.dataset.pane === b.dataset.tab));
      };
    });

    bindScan();
    bindRun();
  }

  function showMini() {
    if (minBtn) return;
    minBtn = el('button', 'bfz-mini', '收藏夹整理器');
    minBtn.onclick = () => { minBtn.remove(); minBtn = null; panel.style.display = 'flex'; };
    document.body.appendChild(minBtn);
  }

  /* ============================ 扫描 ============================ */

  function bindScan() {
    const sel = panel.querySelector('#bfz-src');
    const btn = panel.querySelector('#bfz-scan');
    const exp = panel.querySelector('#bfz-export');
    const bar = panel.querySelector('#bfz-bar-scan');
    let raw = null;

    whoAmI().then(async (me) => {
      S.me = me;
      log('info', `已登录：${me.name}（UID ${me.mid}）`);
      const fs = await listFolders(me.mid);
      S.folders = fs;
      sel.innerHTML = '';
      if (!fs.length) {
        sel.innerHTML = '<option value="">未读到收藏夹列表</option>';
        log('warn', '没读到收藏夹，可能是页面刚加载，刷新后再试');
        return;
      }
      fs.forEach((f) => {
        const o = document.createElement('option');
        o.value = f.id;
        o.textContent = `${f.title}（${f.count} 条）${f.isDefault ? ' · 默认' : ''}`;
        sel.appendChild(o);
      });
      const def = fs.find((f) => f.isDefault);
      if (def) sel.value = def.id;
      log('ok', `读到 ${fs.length} 个收藏夹`);
    }).catch((e) => log('err', e.message));

    btn.onclick = async () => {
      if (S.scanning) return;
      const manual = (panel.querySelector('#bfz-manual').value || '').trim();
      const id = manual || sel.value;
      if (!id) return log('err', '先选一个收藏夹');
      const f = S.folders.find((x) => x.id === id);
      S.scanning = true;
      btn.disabled = true;
      exp.disabled = true;
      bar.style.width = '0';
      log('info', `开始扫描「${f ? f.title : id}」…`);
      try {
        const { info, items } = await scanFolder(id, (n, total, bad) => {
          bar.style.width = total ? Math.min(100, (n / total) * 100) + '%' : '30%';
          panel.querySelector('#bfz-n1').textContent = n;
          panel.querySelector('#bfz-n2').textContent = total || '?';
          panel.querySelector('#bfz-n3').textContent = bad;
        });
        bar.style.width = '100%';
        raw = {
          exported_at: new Date().toISOString(),
          uid: S.me.mid,
          uname: S.me.name,
          folder: {
            media_id: id,
            title: (info && info.title) || (f && f.title) || '',
            owner: (info && info.upper && info.upper.name) || '',
            declared_count: (info && info.media_count) || 0,
            fetched_count: items.length
          },
          all_folders: S.folders,
          items
        };
        const inv = items.filter((i) => i.invalid).length;
        log('ok', `扫描完成：${items.length} 条，其中已失效 ${inv} 条`);
        exp.disabled = false;
      } catch (e) {
        log('err', e.message);
      } finally {
        S.scanning = false;
        btn.disabled = false;
      }
    };

    exp.onclick = () => {
      if (!raw) return;
      download(`fav_raw_${raw.folder.media_id}.json`, JSON.stringify(raw, null, 1));
      log('ok', '已导出，把文件发给 AI');
    };
  }

  function download(name, text) {
    const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 3000);
  }

  /* ============================ 执行 ============================ */

  function bindRun() {
    const file = panel.querySelector('#bfz-file');
    const priv = panel.querySelector('#bfz-priv');
    const prev = panel.querySelector('#bfz-preview');
    const dry = panel.querySelector('#bfz-dry');
    const run = panel.querySelector('#bfz-run');
    const stop = panel.querySelector('#bfz-stop');
    const bar = panel.querySelector('#bfz-bar-run');

    file.onchange = async (e) => {
      const f = e.target.files[0];
      if (!f) return;
      try {
        const plan = JSON.parse(await f.text());
        if (!plan.folders || !plan.folders.length) throw new Error('方案里没有 folders');
        S.plan = plan;
        if (typeof plan.privacy === 'number') priv.checked = !!plan.privacy;
        renderPreview(plan, prev);
        dry.disabled = false;
        run.disabled = false;
        log('ok', `已载入方案：${plan.folders.length} 个收藏夹，共 ${countPlan(plan)} 条`);
      } catch (err) {
        log('err', '方案解析失败：' + err.message);
      }
    };

    dry.onclick = () => execute(2, priv.checked, bar);
    run.onclick = () => {
      if (!confirm('将按方案真实修改收藏夹：新建文件夹并把视频移过去。\n\n建议先「试跑 2 条」确认效果。继续？')) return;
      execute(Infinity, priv.checked, bar);
    };
    stop.onclick = () => { S.stop = true; log('warn', '收到停止指令，将在当前批次后停下'); };

    // 暴露给 execute 内部开关
    S._ui = { dry, run, stop, bar };
  }

  function countPlan(plan) {
    return plan.folders.reduce((s, f) => s + (f.items || []).length, 0);
  }

  function renderPreview(plan, box) {
    const rows = plan.folders.map((f) => {
      const n = (f.items || []).length;
      const exist = S.folders.find((x) => x.title === f.title);
      const after = (exist ? exist.count : 0) + n;
      const bad = after > CFG.folderCap;
      return `<tr>
        <td>${escapeHtml(f.title)}</td>
        <td>${exist ? '已存在' : '<b style="color:#fb7299">新建</b>'}</td>
        <td class="num">${n}</td>
        <td class="num" style="${bad ? 'color:#d03050;font-weight:700' : ''}">${after}${bad ? ' 超限' : ''}</td>
      </tr>`;
    }).join('');
    const total = countPlan(plan);
    box.innerHTML = `
      <table class="bfz-tbl">
        <tr><th>目标收藏夹</th><th>状态</th><th class="num">移入</th><th class="num">移入后</th></tr>
        ${rows}
        <tr><td><b>合计</b></td><td></td><td class="num"><b>${total}</b></td><td></td></tr>
      </table>
      ${total ? '' : '<div class="bfz-warnbox">方案为空</div>'}
    `;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  async function execute(limitPerFolder, privacy, bar) {
    if (S.running || !S.plan) return;
    const { csrf } = cookies();
    if (!csrf) return log('err', '拿不到 bili_jct，请确认已登录');
    if (!S.me) return log('err', '还没识别到登录用户');

    S.running = true;
    S.stop = false;
    const ui = S._ui;
    ui.dry.disabled = true; ui.run.disabled = true; ui.stop.disabled = false;
    bar.style.width = '0';

    const plan = S.plan;
    const total = countPlan(plan);
    let done = 0;
    const dryMode = limitPerFolder !== Infinity;
    log('info', dryMode ? `—— 试跑模式：每个夹只搬 ${limitPerFolder} 条 ——` : '—— 全量执行 ——');

    try {
      // 每次执行前重取一次真实容量，避免用过期的数
      const fresh = await listFolders(S.me.mid);
      S.folders = fresh;

      const workFolders = dryMode
        ? plan.folders.filter((x) => (x.items || []).length).slice(0, 1)
        : plan.folders;

      for (const f of workFolders) {
        if (S.stop) break;
        const items = (f.items || []).slice(0, limitPerFolder);
        if (!items.length) continue;

        // 1) 定位或创建目标夹（试跑也真建，这样才验证得到完整链路）
        let target = fresh.find((x) => x.title === f.title);
        if (!target) {
          log('info', `新建收藏夹「${f.title}」…`);
          await sleep(jitter());
          const newId = await createFolder(f.title, privacy ? 1 : 0, csrf);
          target = { id: newId, title: f.title, count: 0 };
          fresh.push(target);
          log('ok', `已创建「${f.title}」 id=${newId}`);
        }

        // 2) 容量校验
        const room = CFG.folderCap - (target.count || 0);
        let batchItems = items;
        if (batchItems.length > room) {
          log('err', `「${f.title}」剩余容量仅 ${room} 条，方案要移 ${batchItems.length} 条 —— 只搬前 ${Math.max(0, room)} 条，其余跳过`);
          batchItems = batchItems.slice(0, Math.max(0, room));
        }
        if (!batchItems.length) continue;

        // 3) 分批移动
        for (let i = 0; i < batchItems.length; i += CFG.moveBatch) {
          if (S.stop) break;
          const chunk = batchItems.slice(i, i + CFG.moveBatch).filter((it) => {
            const aid = it.aid || bv2av(it.bvid);
            return aid > 0 && !S.moved.has(`${aid}:${it.type || 2}`);
          });
          if (!chunk.length) continue;
          const res = chunk.map((it) => {
            const aid = it.aid || bv2av(it.bvid);
            return `${aid}:${it.type || 2}`;
          });

          let r;
          try {
            r = await moveItems(plan.source_media_id, target.id, res, S.me.mid, csrf);
          } catch (e) {
            log('err', `「${f.title}」移动异常：${e.message}`);
            break;
          }

          if (r.code === 0) {
            done += chunk.length;
            res.forEach((x) => S.moved.add(x));
            S.journal.push({ src: plan.source_media_id, tar: target.id, title: f.title, resources: res, at: Date.now() });
            log('ok', `「${f.title}」+${chunk.length} 条（累计 ${done}/${dryMode ? '试跑' : total}）`);
          } else {
            log('err', `「${f.title}」移动失败 code=${r.code} ${r.message}`);
            if (r.code === -412) { await sleep(10000); }
          }
          bar.style.width = Math.min(100, (done / Math.max(1, dryMode ? Math.min(total, plan.folders.length * limitPerFolder) : total)) * 100) + '%';
          await sleep(jitter());
        }

        // 目标夹计数更新（供后续容量判断）
        target.count = (target.count || 0) + batchItems.length;
      }

      bar.style.width = '100%';
      if (dryMode && done > 0) {
        log('ok', `试跑结束，实际移动 ${done} 条。去收藏夹看看顺序和时间对不对，没问题再点「全量执行」`);
      } else if (!dryMode) {
        log('ok', `全量执行结束，共移动 ${done} 条`);
        download(`journal_${Date.now()}.json`, JSON.stringify({ source: plan.source_media_id, moves: S.journal }, null, 1));
        log('info', '已导出 journal，可用于回滚或核对');
      }
    } catch (e) {
      log('err', '执行中断：' + e.message);
    } finally {
      S.running = false;
      ui.dry.disabled = false; ui.run.disabled = false; ui.stop.disabled = true;
    }
  }

  /* ============================ 启动 ============================ */

  function fatal(msg) {
    console.error('[收藏夹整理器] 启动失败：', msg);
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;right:20px;bottom:20px;z-index:2147483647;max-width:380px;padding:12px 14px;' +
      'background:#fff;border:1px solid #f3c2cc;border-left:4px solid #d03050;border-radius:10px;' +
      'font:12px/1.7 -apple-system,"Microsoft YaHei",sans-serif;color:#18191c;box-shadow:0 10px 30px rgba(0,0,0,.15)';
    box.innerHTML = '<b style="color:#d03050">收藏夹整理器启动失败</b><br>' +
      String(msg).replace(/[<>]/g, (c) => (c === '<' ? '&lt;' : '&gt;'));
    document.body.appendChild(box);
  }

  function boot() {
    try {
      if (!document.body) { setTimeout(boot, 300); return; }
      injectCSS();
      buildPanel();
      log('info', '就绪。① 先扫描导出，② 拿到方案后回来执行');
      console.log('[收藏夹整理器] 面板已挂载 ✓');

      // 只在收藏夹相关页面自动展开，其它页面收成一个小按钮，别碍事
      const autoOpen = /^space\.bilibili\.com$/.test(location.host) || /favlist/.test(location.pathname);
      if (!autoOpen) {
        panel.style.display = 'none';
        showMini();
      }
    } catch (e) {
      fatal(e && e.message ? e.message : e);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
