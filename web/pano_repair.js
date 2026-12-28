import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

// 1. 原有节点配色
const COLORS = {
  PanoSeamPrepare: ["#2e5f5a", "#16302e"], PanoWedgePrepare: ["#2e5f5a", "#16302e"], PanoPolePrepare: ["#2e5f5a", "#16302e"],
  PanoSeamApply: ["#35617a", "#1a3340"], PanoWedgeApply: ["#35617a", "#1a3340"], PanoPoleApply: ["#35617a", "#1a3340"],
  FoxPanoramaSeamRepairPrepare: ["#2e5f5a", "#16302e"], FoxPanoramaSeamFillPrepare: ["#2e5f5a", "#16302e"], FoxPanoramaPoleRepairPrepare: ["#2e5f5a", "#16302e"],
  FoxPanoramaSeamRepairApply: ["#35617a", "#1a3340"], FoxPanoramaSeamFillApply: ["#35617a", "#1a3340"], FoxPanoramaPoleRepairApply: ["#35617a", "#1a3340"],
};

// 2. 参数映射（兼容 Fox 英文与旧版节点名）
const KEY_MAP = {
  crop_width_pct: ["crop_width_pct", "width_pct"],
  crop_height_pct: ["crop_height_pct", "height_pct"],
  work_megapixels: ["work_megapixels", "work_mp"],
  carve_width_pct: ["carve_width_pct", "carve_pct"],
  vertical_offset_pct: ["vertical_offset_pct", "y_off"],
  pole: ["pole"],
  coverage_radius_deg: ["coverage_radius_deg", "cover_deg"],
  feather_width_deg: ["feather_width_deg", "feather_deg"],
  view_size_px: ["view_size_px", "size"],
  carve_radius_deg: ["carve_radius_deg", "carve_pct"],
  gap_width_deg: ["gap_width_deg", "wedge_deg"],
  apply_width_pct: ["apply_width_pct", "band_pct"],
  horizontal_feather_px: ["horizontal_feather_px", "feather_px"],
  vertical_feather_px: ["vertical_feather_px"],
  apply_mode: ["apply_mode", "paste"],
  horizontal_feather_w: ["horizontal_feather_px", "feather"],
};

function findWidgetOn(target, key) {
  if (!target) return null;
  const names = KEY_MAP[key] || [key];
  return (target.widgets || []).find((w) => names.includes(w.name)) || null;
}
function getVal(target, key, fallback) {
  const w = findWidgetOn(target, key);
  if (!w || w.value === undefined || w.value === null || w.value === "") return fallback;
  const v = parseFloat(w.value);
  return Number.isFinite(v) ? v : fallback;
}
function getRaw(target, key, fallback) {
  const w = findWidgetOn(target, key);
  return w ? w.value : fallback;
}
function writeWidget(target, key, value) {
  const w = findWidgetOn(target, key);
  if (!w) return false;
  w.value = value;
  if (w.callback) w.callback(value, app.canvas, target, target.size, [0, 0]);
  target.setDirtyCanvas(true, true);
  return true;
}
function isApplyNode(cls) { return /Apply$/.test(cls || ""); }

function kindOfNode(cls) {
  if (/SeamRepairPrepare$/.test(cls) || /SeamRepairApply$/.test(cls)) return "seam";
  if (/PoleRepairPrepare$/.test(cls) || /PoleRepairApply$/.test(cls)) return "pole";
  if (/SeamFillPrepare$/.test(cls) || /SeamFillApply$/.test(cls)) return "wedge";
  return null;
}

function findLinkedApply(node) {
  const graph = app.graph;
  if (!graph || !node) return null;
  if (isApplyNode(node.comfyClass)) return node;
  const myKind = kindOfNode(node.comfyClass);
  const q = [{ n: node, d: 0 }], seen = new Set([node.id]);
  while (q.length) {
    const { n, d } = q.shift();
    if (d > 12) continue;
    for (const out of n.outputs || []) {
      for (const lid of out.links || []) {
        const link = graph.links[lid];
        if (!link) continue;
        const dst = graph.getNodeById(link.target_id);
        if (!dst || seen.has(dst.id)) continue;
        seen.add(dst.id);
        if (isApplyNode(dst.comfyClass) && kindOfNode(dst.comfyClass) === myKind) return dst;
        q.push({ n: dst, d: d + 1 });
      }
    }
  }
  return null;
}

// 向上游追踪原图：优先取最近的已加载预览图节点；若上游 LoadImage 已选文件但尚未生成缩略图，直接按文件名请求；
// 对 VHS/LoadImageOutput 等其他加载器，只要它有 image widget 或可访问的图片路径也尝试兼容，并继续向上追溯。
function findLinkedPrepare(node) {
  const graph = app.graph;
  if (!graph || !node) return null;
  if (!isApplyNode(node.comfyClass)) return node;
  const myKind = kindOfNode(node.comfyClass);
  const q = [{ n: node, d: 0 }], seen = new Set([node.id]);
  while (q.length) {
    const { n, d } = q.shift();
    if (d > 10) continue;
    for (const inp of n.inputs || []) {
      if (!inp || inp.link == null) continue;
      const link = graph.links[inp.link];
      if (!link) continue;
      const src = graph.getNodeById(link.origin_id);
      if (!src || seen.has(src.id)) continue;
      seen.add(src.id);
      if (!isApplyNode(src.comfyClass) && kindOfNode(src.comfyClass) === myKind) return src;
      q.push({ n: src, d: d + 1 });
    }
  }
  return null;
}


// --- Multi-source ComfyUI image output lookup (app.nodeOutputs + Pinia queue historyTasks + /history API) ---
let __panoHistoryCache = { ts: 0, byNode: {} };
let __panoHistoryFetching = null;

async function __fetchComfyHistoryOutputs(force = false) {
  const now = Date.now();
  if (!force && now - __panoHistoryCache.ts < 6000) return __panoHistoryCache.byNode;
  if (__panoHistoryFetching) return __panoHistoryFetching;
  __panoHistoryFetching = (async () => {
    try {
      const url = (typeof api !== 'undefined' && api.apiURL) ? api.apiURL('/history?max_items=60') : '/history?max_items=60';
      const resp = await fetch(url, { cache: 'no-store' });
      if (resp.ok) {
        const data = await resp.json();
        const byNode = {};
        // data is object { prompt_id: record } or array
        const recs = Array.isArray(data) ? data : Object.values(data || {});
        for (const rec of recs) {
          if (!rec || !rec.outputs) continue;
          for (const [nid, out] of Object.entries(rec.outputs)) {
            if (out && Array.isArray(out.images) && out.images.length) {
              // keep newest by prompt order (iterate chronologically if execution times exist)
              if (!byNode[String(nid)]) byNode[String(nid)] = out.images;
            }
          }
        }
        // Iterate sorted by completion time so newer records overwrite older
        recs.sort((a, b) => ((a.status && a.status.completed_time) || 0) - ((b.status && b.status.completed_time) || 0));
        for (const rec of recs) {
          if (!rec || !rec.outputs) continue;
          for (const [nid, out] of Object.entries(rec.outputs)) {
            if (out && Array.isArray(out.images) && out.images.length) byNode[String(nid)] = out.images;
          }
        }
        __panoHistoryCache = { ts: Date.now(), byNode };
      }
    } catch (e) {}
    __panoHistoryFetching = null;
    return __panoHistoryCache.byNode;
  })();
  return __panoHistoryFetching;
}

function __piniaOutputsForNode(nodeId) {
  try {
    const rootEl = document.querySelector('#app') || document.querySelector('[data-v-app]');
    if (!rootEl || !rootEl.__vue_app__) return [];
    const pinia = rootEl.__vue_app__._context.config.globalProperties.$pinia;
    if (!pinia || !pinia.state || !pinia.state.value) return [];
    const st = pinia.state.value;
    const found = [];
    // 1. queue store: runningTasks + historyTasks (newest first)
    const q = st.queue || st.queueStore;
    if (q) {
      const lists = [q.runningTasks || [], q.pendingTasks || [], (q.historyTasks || []).slice().reverse()];
      for (const list of lists) {
        for (const t of list) {
          const outs = t && (t.outputs || (t.job && t.job.outputs));
          if (!outs) continue;
          const rec = outs[String(nodeId)] || outs[nodeId];
          if (rec && Array.isArray(rec.images) && rec.images.length) found.push(rec.images);
        }
      }
    }
    // 2. nodeOutput store
    const no = st.nodeOutput || st.nodeOutputs;
    if (no && no.nodeOutputs) {
      const rec = no.nodeOutputs[String(nodeId)] || no.nodeOutputs[nodeId];
      const imgs = Array.isArray(rec) ? (rec[0] && rec[0].images) : (rec && rec.images);
      if (Array.isArray(imgs) && imgs.length) found.unshift(imgs);
    }
    return found;
  } catch (e) { return []; }
}

function __bestImageUrlFromList(imgs) {
  if (!Array.isArray(imgs) || !imgs.length) return null;
  let best = null;
  for (const im of imgs) {
    if (!im || !im.filename) continue;
    if (!best) { best = im; continue; }
    // Prefer larger image (full-res over thumbnails); temp 1280 thumbnails lose to >=1400px ones
    const wBest = (best.metadata && best.metadata.width) || 0;
    const wCur = (im.metadata && im.metadata.width) || 0;
    if (wCur > wBest) best = im;
  }
  if (!best) return null;
  const q = `filename=${encodeURIComponent(best.filename)}&subfolder=${encodeURIComponent(best.subfolder || '')}&type=${encodeURIComponent(best.type || 'output')}`;
  return api.apiURL(`/view?${q}&_cb=${Date.now()}`);
}

// =====================================================================
// Unified upstream image resolver (supports new ComfyUI node.type / string IDs / GetNode->SetNode / app.nodeOutputs)
// =====================================================================
function prClsOf(n) { return (n && (n.type || n.comfyClass)) || ""; }

function prAllNodes() {
  const g = app && app.graph;
  if (!g) return [];
  if (Array.isArray(g._nodes) && g._nodes.length) return g._nodes;
  if (Array.isArray(g.nodes)) return g.nodes;
  return [];
}

function prGetNodeById(id) {
  if (id == null) return null;
  const g = app && app.graph;
  if (!g) return null;
  const n = (g.getNodeById && (g.getNodeById(id) || g.getNodeById(Number(id)))) || null;
  if (n) return n;
  const arr = prAllNodes();
  for (const nd of arr) if (nd && String(nd.id) === String(id)) return nd;
  return null;
}

function prGetLinkById(lid) {
  if (lid == null || !app || !app.graph) return null;
  const L = app.graph.links;
  if (!L) return null;
  if (L[lid]) return L[lid];
  if (typeof L.get === "function" && L.get(lid)) return L.get(lid);
  const vals = Object.values(L);
  for (const l of vals) { if (l && String(l.id) === String(lid)) return l; }
  return null;
}

function prLinkOrigin(linkObj) {
  if (!linkObj) return null;
  if (linkObj.origin_id != null) return linkObj.origin_id;
  if (linkObj._state && linkObj._state.originNodeId != null) return linkObj._state.originNodeId;
  return null;
}

function prWidgetVal(n, names) {
  const ws = (n && n.widgets) || [];
  for (const nm of names) {
    for (const w of ws) { if (w && w.name === nm && typeof w.value === "string" && w.value) return w.value; }
  }
  return "";
}

function prResolveGetToSet(n) {
  const cls = prClsOf(n);
  if (cls !== "GetNode") return null;
  const gName = prWidgetVal(n, ["Constant", "name", "key"]) || String((n.widgets && n.widgets[0] && n.widgets[0].value) || "") || (n.title && n.title !== "Get" ? n.title : "");
  if (!gName) return null;
  const all = prAllNodes();
  for (const s of all) {
    if (prClsOf(s) !== "SetNode") continue;
    const sName = prWidgetVal(s, ["Constant", "name", "key"]) || String((s.widgets && s.widgets[0] && s.widgets[0].value) || "");
    if (sName === gName) return s;
  }
  return null;
}

function prUrlFromFileDesc(desc, bust) {
  if (!desc || !desc.filename) return null;
  const q = `filename=${encodeURIComponent(desc.filename)}&subfolder=${encodeURIComponent(desc.subfolder || "")}&type=${encodeURIComponent(desc.type || "output")}`;
  return api.apiURL(`/view?${q}${bust ? "&_cb=" + Date.now() : ""}`);
}

// Get image URL of a node WITHOUT walking further upstream (returns null if this node itself has no image)
function prDirectImageOf(n, bust = true) {
  if (!n) return null;
  const cls = prClsOf(n);
  // 1. LoadImage widget: current selected file is always ground truth for "正在编辑的原图"
  if (cls === "LoadImage" || cls === "LoadImageOutput") {
    const v = prWidgetVal(n, ["image"]);
    if (v && v !== "None") {
      let clean = v, sub = "", type = cls === "LoadImageOutput" ? "output" : "input";
      const m = v.match(/^(.+?)\s*\[(input|output)\]$/);
      if (m) { clean = m[1]; type = m[2]; }
      if (clean.includes("/")) { sub = clean.slice(0, clean.lastIndexOf("/")); clean = clean.slice(clean.lastIndexOf("/") + 1); }
      return api.apiURL(`/view?filename=${encodeURIComponent(clean)}&subfolder=${encodeURIComponent(sub)}&type=${type}&_cb=${Date.now()}`);
    }
  }
  // 2. app.nodeOutputs (execution outputs from PreviewImage, SaveImage, FoxPanoramaViewer, PanoRepair Prepare/Apply, etc.)
  try {
    const rec = app && app.nodeOutputs && (app.nodeOutputs[String(n.id)] || app.nodeOutputs[n.id]);
    const imgs = rec && (Array.isArray(rec) ? (rec[0] && rec[0].images) : rec.images);
    if (Array.isArray(imgs) && imgs.length) {
      let best = imgs[0];
      for (const im of imgs) {
        if (!im || !im.filename) continue;
        const wBest = (best && best.metadata && best.metadata.width) || 0;
        const wCur = (im.metadata && im.metadata.width) || 0;
        if (wCur > wBest) best = im;
      }
      const u = prUrlFromFileDesc(best, bust);
      if (u) return u;
    }
  } catch (e) {}
  // 2b. Pinia queue / nodeOutput stores (new ComfyUI Job Sessions store outputs here!)
  const piniaImgs = __piniaOutputsForNode(n.id);
  for (const arr of piniaImgs) {
    const u = __bestImageUrlFromList(arr);
    if (u) return u;
  }
  // 2c. Cached /history API lookup (persists across page refreshes!)
  const hArr = __panoHistoryCache.byNode[String(n.id)] || __panoHistoryCache.byNode[n.id];
  if (hArr && hArr.length) {
    const u = __bestImageUrlFromList(hArr);
    if (u) return u;
  }
  // 3. node.images (descriptor objects in older/some frontend paths)
  if (Array.isArray(n.images) && n.images.length) {
    for (const d of n.images) {
      const u = prUrlFromFileDesc(d, bust);
      if (u) return u;
    }
  }
  // 4. Classic node.imgs (Image objects)
  if (Array.isArray(n.imgs) && n.imgs.length) {
    let best = null;
    for (const im of n.imgs) {
      if (im && im.src && (!best || (im.naturalWidth || 0) > (best.naturalWidth || 0))) best = im;
    }
    if (best) {
      if (/^(blob:|data:)/.test(best.src)) return best.src;
      return best.src + (best.src.includes("?") ? "&" : "?") + "_cb=" + Date.now();
    }
  }
  return null;
}

// Walk IMAGE input neighbors of node (skipping numeric/prompt scalar widgets connected as links)
function prInputUpstreams(n) {
  const out = [];
  const rawIns = n && n.inputs;
  if (!rawIns) return out;
  const arr = Array.isArray(rawIns) ? rawIns : Object.values(rawIns);
  // Prefer named panorama/image inputs in order
  arr.sort((a, b) => (/panorama_image/i.test(a.name || "") ? 0 : 1) - (/panorama_image/i.test(b.name || "") ? 0 : 1));
  for (const inp of arr) {
    if (!inp || inp.link == null || inp.link === 0) continue;
    const t = inp.type || "";
    const nm = inp.name || "";
    if (t === "INT" || t === "FLOAT" || t === "STRING" || t === "BOOLEAN" || /width_pct|height_pct|crop_|offset|seed|steps/i.test(nm)) continue;
    const l = prGetLinkById(inp.link);
    const origId = prLinkOrigin(l);
    if (origId == null) continue;
    const src = prGetNodeById(origId);
    if (src) out.push(src);
  }
  return out;
}

function findUpstreamSource(node, depth = 0, seen = new Set()) {
  if (!node || depth > 28) return null;
  const nid = String(node.id);
  if (seen.has(nid)) return null;
  seen.add(nid);

  // LoadImage is always ground truth for editing input
  const cls = prClsOf(node);
  if (cls === "LoadImage" || cls === "LoadImageOutput") {
    const u = prDirectImageOf(node, true);
    if (u) return u;
  }
  // Resolve GetNode via its matching SetNode (whose input points to the real upstream image node)
  if (cls === "GetNode") {
    const sn = prResolveGetToSet(node);
    if (sn) {
      const u = findUpstreamSource(sn, depth + 1, seen);
      if (u) return u;
    }
  }
  // Depth 0 for Prepare/Apply: find the panorama_image input and resolve it (so we show the ORIGINAL pano, not previous node thumbnail)
  const ups = prInputUpstreams(node);
  for (const up of ups) {
    const u = findUpstreamSource(up, depth + 1, seen);
    if (u) return u;
  }
  // Fallback: this node's own executed output (e.g. if loopback or no image input found)
  const selfU = prDirectImageOf(node, true);
  if (selfU) return selfU;
  return null;
}

function resolveSourceNodeUp(node, depth = 0, seen = new Set()) {
  if (!node || depth > 28) return null;
  const nid = String(node.id);
  if (seen.has(nid)) return null;
  seen.add(nid);
  if (prClsOf(node) === "LoadImage") return node;
  if (prClsOf(node) === "GetNode") {
    const s = prResolveGetToSet(node);
    if (s) return resolveSourceNodeUp(s, depth + 1, seen);
  }
  for (const up of prInputUpstreams(node)) {
    const r = resolveSourceNodeUp(up, depth + 1, seen);
    if (r) return r;
  }
  return node;
}

// 3. 精确几何（严格对应 pano_repair.py）
function computeSeamGeom(nodeIn, sw, sh, applyNodeIn) {
  const node = findLinkedPrepare(nodeIn) || nodeIn;
  const applyNode = applyNodeIn || findLinkedApply(node);
  const wPct = getVal(node, "crop_width_pct", 16);
  const hPct = getVal(node, "crop_height_pct", 32);
  const yOff = getVal(node, "vertical_offset_pct", 0);
  const carvePct = getVal(node, "carve_width_pct", 9.4);
  const workMp = getVal(node, "work_megapixels", 1);
  const bw = Math.max(64, Math.round((sw * wPct) / 100 / 32) * 32);
  const bh = Math.min(sh, Math.max(64, Math.round((sh * hPct) / 100 / 32) * 32));
  const yc = sh / 2 + Math.round((sh * yOff) / 100);
  const y0 = Math.max(0, Math.min(yc - bh / 2, sh - bh));

  const bandPct = applyNode ? getVal(applyNode, "apply_width_pct", 12.5) : 12.5;
  const feather = applyNode ? getVal(applyNode, "horizontal_feather_px", 16) : 16;
  const vfeather = applyNode ? getVal(applyNode, "vertical_feather_px", 0) : 0;
  const band = Math.min((bw / 2) * 2, Math.max(8, Math.round((bw * bandPct) / 100 / 2) * 2));
  const half = band / 2;

  const colWeight = (xOrig) => {
    // Exact numpy match of _paste_edges:
    // right end slice [w-half:] uses wr where wr[:f] = linspace(0,1,f), wr[f:] = 1, j = xOrig - (w-half)
    // left start slice [:half] uses wl where wl[-f:] = linspace(1,0,f), j = xOrig -> weight = (half-1-j)/(half-1)? check:
    // wl[:, -f:] = np.linspace(1,0,f,endpoint=False) -> at j = half-f (start of ramp) wl=1, at j=half-1 wl=0. So wl[j] = (half - j)/f for j>=half-f!
    const f = Math.max(0, Math.min(feather, half - 1));
    if (xOrig >= sw - half) {
      const j = xOrig - (sw - half);
      return f > 0 && j < f ? j / f : 1;
    }
    if (xOrig < half) {
      const j = xOrig;
      return f > 0 && j >= half - f ? (half - j) / f : 1;
    }
    return 0;
  };
  const rowWeight = (yOrig) => {
    if (yOrig < y0 || yOrig > y0 + bh) return 0;
    if (vfeather <= 0) return 1;
    const vf = Math.min(vfeather, bh / 2);
    let w = 1;
    if (y0 > 0) w = Math.min(w, (yOrig - y0) / vf);
    if (y0 + bh < sh) w = Math.min(w, (y0 + bh - yOrig) / vf);
    return Math.max(0, Math.min(1, w));
  };

  const scale = (workMp * 1048576) / (bw * bh);
  const vw = Math.max(64, Math.round((bw * Math.sqrt(scale)) / 32) * 32);
  const vh = Math.max(64, Math.round((bh * Math.sqrt(scale)) / 32) * 32);
  const cwWork = carvePct > 0 ? Math.max(0, Math.min(Math.round((vw * carvePct) / 100 / 2) * 2, vw - 64)) : 0;
  const carveOrigPx = cwWork * (bw / vw);
  return { wPct, hPct, yOff, carvePct, workMp, bw, bh, y0, band, half, feather, vfeather, vw, vh, colWeight, rowWeight, carveOrigPx };
}

function computePoleGeom(nodeIn, applyNodeIn) {
  const node = findLinkedPrepare(nodeIn) || nodeIn;
  const applyNode = applyNodeIn || findLinkedApply(node);
  const poleStr = String(getRaw(node, "pole", "Zenith (Up)"));
  const isUp = !poleStr.toLowerCase().includes("nadir") && !poleStr.includes("天底");
  const cover = getVal(node, "coverage_radius_deg", 20);
  const feather = getVal(node, "feather_width_deg", 20);
  const carve = getVal(node, "carve_radius_deg", 0);
  const aCover = applyNode ? getVal(applyNode, "coverage_radius_deg", cover) : cover;
  const aFeather = applyNode ? getVal(applyNode, "feather_width_deg", feather) : feather;
  const fov = Math.max(60, Math.min(140, 2 * (cover + feather + 15)));
  const perspSize = getVal(node, "view_size_px", 1024);
  return { isUp, poleStr, cover, feather, carve, aCover, aFeather, fov, perspSize };
}

function equirectToPerspective(srcCanvas, outW, outH, fovDeg, pitchDeg, yawDeg = 0) {
  const sw = srcCanvas.width, sh = srcCanvas.height;
  const sdata = srcCanvas.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, sw, sh).data;
  const out = document.createElement("canvas"); out.width = outW; out.height = outH;
  const octx = out.getContext("2d");
  const odata = octx.createImageData(outW, outH);
  const f = (outW / 2) / Math.tan((fovDeg * Math.PI) / 360);
  const p = (pitchDeg * Math.PI) / 180, y = (yawDeg * Math.PI) / 180;
  const cp = Math.cos(p), sp = Math.sin(p), cy = Math.cos(y), sy = Math.sin(y);
  for (let j = 0; j < outH; j++) {
    const yy = j - outH / 2 + 0.5, dy = -yy;
    for (let i = 0; i < outW; i++) {
      const dx = i - outW / 2 + 0.5, dz = f;
      const inv = 1 / Math.sqrt(dx * dx + dy * dy + dz * dz);
      const x = dx * inv, y0 = dy * inv, z = dz * inv;
      const y1 = y0 * cp + z * sp, z1 = -y0 * sp + z * cp;
      const vx = cy * x + sy * z1, vy = y1, vz = -sy * x + cy * z1;
      const u = (Math.atan2(vx, vz) / (2 * Math.PI) + 0.5) * sw;
      const v = (0.5 - Math.asin(Math.max(-1, Math.min(1, vy))) / Math.PI) * sh;
      const x0 = Math.floor(u), yj = Math.floor(v);
      const fx = u - x0, fy = v - yj;
      const cx0 = ((x0 % sw) + sw) % sw, cx1 = (cx0 + 1) % sw;
      const cy0 = Math.max(0, Math.min(sh - 1, yj)), cy1 = Math.max(0, Math.min(sh - 1, yj + 1));
      const idx = (yy2, xx2) => (yy2 * sw + xx2) * 4;
      const i00 = idx(cy0, cx0), i01 = idx(cy0, cx1), i10 = idx(cy1, cx0), i11 = idx(cy1, cx1);
      const o = (j * outW + i) * 4;
      for (let ch = 0; ch < 3; ch++) odata.data[o + ch] = (sdata[i00 + ch] * (1 - fx) + sdata[i01 + ch] * fx) * (1 - fy) + (sdata[i10 + ch] * (1 - fx) + sdata[i11 + ch] * fy) * fy;
      odata.data[o + 3] = 255;
    }
  }
  octx.putImageData(odata, 0, 0);
  return out;
}

function makeModelInputCanvas(panoCanvas, mode, node, applyNode) {
  if (mode === "seam") {
    const sw = panoCanvas ? panoCanvas.width : 3200, sh = panoCanvas ? panoCanvas.height : 1600;
    const g = computeSeamGeom(node, sw, sh, applyNode);
    const c = document.createElement("canvas"); c.width = g.vw; c.height = g.vh;
    const ctx = c.getContext("2d");
    if (panoCanvas) {
      ctx.drawImage(panoCanvas, sw - g.bw / 2, g.y0, g.bw / 2, g.bh, 0, 0, g.vw / 2, g.vh);
      ctx.drawImage(panoCanvas, 0, g.y0, g.bw / 2, g.bh, g.vw / 2, 0, g.vw / 2, g.vh);
    } else { ctx.fillStyle = "#2b3646"; ctx.fillRect(0, 0, g.vw, g.vh); }
    const cw = Math.max(0, Math.min(Math.round((g.vw * g.carvePct) / 100 / 2) * 2, g.vw - 64));
    if (cw > 0) { ctx.fillStyle = "#808080"; ctx.fillRect(Math.round(g.vw / 2 - cw / 2), 0, cw, g.vh); }
    return c;
  } else if (mode === "pole") {
    const p = computePoleGeom(node, applyNode);
    const c = panoCanvas ? equirectToPerspective(panoCanvas, 384, 384, p.fov, p.isUp ? 90 : -90) : document.createElement("canvas");
    if (!panoCanvas) { c.width = 384; c.height = 384; c.getContext("2d").fillStyle = "#2b3646"; c.getContext("2d").fillRect(0, 0, 384, 384); }
    const ctx = c.getContext("2d");
    if (p.carve > 0) {
      const rPx = (384 / 2) * (Math.tan((p.carve * Math.PI) / 180) / Math.tan((p.fov * Math.PI) / 360));
      ctx.fillStyle = "#808080"; ctx.beginPath(); ctx.arc(192, 192, Math.min(192, rPx), 0, Math.PI * 2); ctx.fill();
    }
    return c;
  }
  const c = document.createElement("canvas"); c.width = 800; c.height = 400;
  const ctx = c.getContext("2d");
  if (panoCanvas) {
    ctx.drawImage(panoCanvas, panoCanvas.width / 2, 0, panoCanvas.width / 2, panoCanvas.height, 0, 0, 400, 400);
    ctx.drawImage(panoCanvas, 0, 0, panoCanvas.width / 2, panoCanvas.height, 400, 0, 400, 400);
  } else { ctx.fillStyle = "#2b3646"; ctx.fillRect(0, 0, 800, 400); }
  const deg = getVal(node, "gap_width_deg", 30);
  const w = (deg / 360) * 800;
  ctx.fillStyle = "#808080"; ctx.fillRect(400 - w / 2, 0, w, 400);
  return c;
}

function loadImageAsync(url) {
  return new Promise((resolve) => {
    if (!url) return resolve(null);
    const img = new Image(); img.crossOrigin = "anonymous";
    img.onload = () => resolve(img); img.onerror = () => resolve(null);
    img.src = url;
  });
}
function toSourceCanvas(state) {
  const img = state.img;
  if (!img || !img.naturalWidth) return null;
  if (state.srcCanvas && state.srcImg === img) return state.srcCanvas;
  const c = document.createElement("canvas"); c.width = img.naturalWidth; c.height = img.naturalHeight;
  c.getContext("2d").drawImage(img, 0, 0);
  state.srcCanvas = c; state.srcImg = img;
  return c;
}

function probeSeamWeight(g, srcY, srcX, sw, sh) {
  const wt = g.rowWeight(srcY) * g.colWeight(srcX);
  if (wt > 0.99) return { text: "100% 被替换（会改）", color: "#ff8c42" };
  if (wt > 0.02) return { text: `${Math.round(wt * 100)}% 羽化混合（会改）`, color: "#ffd23c" };
  const inBoxX = srcX < g.bw / 2 || srcX > sw - g.bw / 2;
  const inBoxY = srcY >= g.y0 && srcY <= g.y0 + g.bh;
  if (inBoxX && inBoxY) return { text: "模型看得到，但不会贴回（不动）", color: "#69b4ff" };
  return { text: "模型看不到也不改（100% 原图）", color: "#5be0a8" };
}

function layoutMetrics(canvasW, canvasH) {
  const topSq = Math.min(Math.floor(canvasH * 0.48), Math.floor(canvasW * (canvasW > 1000 ? 0.26 : 0.28)));
  return { topSq, stripTop: 28 + topSq + 22 };
}

// 主绘制函数：直接画到目标 canvas 的 ctx
function drawPanel(ctx, canvasW, canvasH, state) {
  const { node, mode } = state;
  ctx.fillStyle = "#10151d"; ctx.fillRect(0, 0, canvasW, canvasH);
  ctx.textBaseline = "top";
  ctx.font = "12px Microsoft YaHei, sans-serif";
  const pano = toSourceCanvas(state);
  const applyNode = isApplyNode(node.comfyClass) ? node : findLinkedApply(node);

  if (mode === "pole") {
    const p = computePoleGeom(node, applyNode);
    const sq = Math.min(Math.floor(canvasH * 0.7), Math.floor(canvasW * 0.42));
    const modelIn = makeModelInputCanvas(pano, mode, node, applyNode);
    ctx.drawImage(modelIn, 12, 32, sq, sq);
    ctx.strokeStyle = "#49a8ff"; ctx.lineWidth = 1.5; ctx.strokeRect(12, 32, sq, sq);
    ctx.setLineDash([5, 4]); ctx.strokeStyle = "#ffd23c"; ctx.lineWidth = 2;
    const r1 = (sq / 2) * (Math.tan((p.aCover * Math.PI) / 180) / Math.tan((p.fov * Math.PI) / 360));
    ctx.beginPath(); ctx.arc(12 + sq / 2, 32 + sq / 2, Math.min(sq / 2, r1), 0, Math.PI * 2); ctx.stroke();
    ctx.strokeStyle = "#5be0a8";
    const r2 = (sq / 2) * (Math.tan(((p.aCover + p.aFeather) * Math.PI) / 180) / Math.tan((p.fov * Math.PI) / 360));
    ctx.beginPath(); ctx.arc(12 + sq / 2, 32 + sq / 2, Math.min(sq / 2 - 1, r2), 0, Math.PI * 2); ctx.stroke();
    ctx.setLineDash([]);

    const hx = 24 + sq, hw = canvasW - hx - 12;
    const modelProj = pano ? makeModelInputCanvas(pano, mode, node, applyNode) : null;
    // Draw polar cap from original pano with heat overlay (or heat on flat strip)
    if (pano) {
      // top: horizontal slice around zenith/nadir with orange alpha weight
      const hgt = Math.max(60, canvasH - 120);
      const sw = pano.width, sh = pano.height;
      const srcH = Math.floor(sh / 2);
      const srcY0 = p.isUp ? 0 : Math.floor(sh / 2);
      const b0 = 90 - p.aCover, b1 = 90 - (p.aCover + p.aFeather);
      // Fast path: draw original then overlay precomputed alpha
      const tmp = document.createElement("canvas"); tmp.width = sw; tmp.height = sh;
      tmp.getContext("2d").drawImage(pano, 0, 0);
      const over = document.createElement("canvas"); over.width = 512; over.height = 256;
      const octx = over.getContext("2d");
      const od = octx.createImageData(512, 256);
      for (let y = 0; y < 256; y++) {
        const sy = srcY0 + Math.floor((y / 256) * srcH);
        const latDeg = (0.5 - (sy + 0.5) / sh) * 180;
        const el = p.isUp ? latDeg : -latDeg;
        const t = p.aFeather > 0 ? Math.max(0, Math.min(1, (el - b1) / p.aFeather)) : (el >= b0 ? 1 : 0);
        const wgt = t * t * (3 - 2 * t);
        for (let x = 0; x < 512; x++) {
          const o = (y * 512 + x) * 4;
          od.data[o] = 255; od.data[o + 1] = Math.round(140 - 100 * wgt); od.data[o + 2] = 0;
          od.data[o + 3] = Math.round(wgt * 185);
        }
      }
      octx.putImageData(od, 0, 0);
      ctx.drawImage(tmp, 0, srcY0, sw, srcH, hx, 32, hw, hgt);
      ctx.drawImage(over, hx, 32, hw, hgt);
    } else {
      ctx.fillStyle = "#263142"; ctx.fillRect(hx, 32, hw, sq * 0.62);
      ctx.fillStyle = "#9ab0c9"; ctx.fillText("连入 LoadImage 后显示实景热力叠加", hx + 8, 40);
    }
    ctx.fillStyle = "#9fb6d4";
    ctx.fillText("左：模型收到的透视窗（灰盘=重画洞）", 12, 14);
    ctx.fillText("右：贴回热力（橙色越深=贴回权重越高，无色=原图不动）", hx, 14);

    const warn = p.carve > 0 && p.carve < p.aCover - 0.5;
    ctx.fillStyle = "#ffd23c";
    ctx.fillText(`贴回覆盖 ${p.aCover}° + 羽化 ${p.aFeather}° → 距极点 ${(p.aCover + p.aFeather).toFixed(1)}° 以外 100% 原图不动`, 12, canvasH - 52);
    ctx.fillStyle = warn ? "#ff7b7b" : "#5be0a8";
    ctx.fillText(warn ? `⚠ 灰盘 ${p.carve}° 小于覆盖半径 ${p.aCover}°` : (p.carve > 0 ? `挖灰盘 ${p.carve}°：提醒——圆洞易被画成天窗/圆灯，建议改 carve=0` : `✓ carve=0 保真模式：用纯材质延续句，不画天窗圆灯`), 12, canvasH - 30);
    return;
  }

  const g = mode === "seam" ? computeSeamGeom(node, pano ? pano.width : 3200, pano ? pano.height : 1600, applyNode) : null;
  const { topSq, stripTop } = layoutMetrics(canvasW, canvasH);
  const modelIn = makeModelInputCanvas(pano, mode, node, applyNode);
  ctx.drawImage(modelIn, 12, 28, topSq, topSq);
  ctx.strokeStyle = "#49a8ff"; ctx.strokeRect(12, 28, topSq, topSq);
  ctx.fillStyle = "#9fb6d4"; ctx.fillText("模型收到的工作图", 12, 10);

  const tx = 24 + topSq;
  const lines = mode === "seam" ? [
    ["橙红 = 实际贴回权重（越红改越多，无色不动）", "#ff9d3c"],
    [`蓝框 = 参考可见 ${g.wPct}%×${g.hPct}% (${g.bw}×${g.bh}px)`, "#69b4ff"],
    [`灰洞重画 ${g.carvePct}%（约 ${Math.round(g.carveOrigPx)}px）`, "#ff7878"],
    [`贴回带 ${g.band}px · 横羽化 ${g.feather}px · 纵 ${g.vfeather}px`, "#ffd23c"],
    [(g.band < g.carveOrigPx + g.feather * 2 && applyNode)
      ? "⚠ 贴回带小于灰洞+羽化，可能露灰边！" : "✓ 橙红区域外像素 100% 保持原图", (g.band < g.carveOrigPx + g.feather * 2 && applyNode) ? "#ff6b6b" : "#5be0a8"],
  ] : [
    ["橙红 = 补洞贴回区，其余不动", "#ff9d3c"],
    [`挖灰缺口角度: ${getVal(node, "gap_width_deg", 30)}°`, "#ff7878"],
    ["两端不同场景用补洞，轻微错位用小修", "#9fb2c8"],
  ];
  let ly = 32;
  for (const [txt, col] of lines) { ctx.fillStyle = col; ctx.fillText(txt, tx, ly); ly += 24; }

  const stripH = Math.max(80, canvasH - stripTop - 10);
  const stripW = canvasW - 24;
  // 居中 16:9 透视视窗（保证正方形像素无拉伸），蓝框与热力严格裁剪在该视窗内
  const pw = Math.min(stripW, Math.floor(stripH * (16 / 9)));
  const ph = Math.floor(pw * (9 / 16));
  const px0 = 12 + Math.floor((stripW - pw) / 2);
  const py0 = stripTop;

  const toScrLocal = (xOrig, yOrig, sw, sh) => {
    let uu = xOrig / sw; if (uu > 0.5) uu -= 1;
    const theta = uu * 2 * Math.PI;
    const lat = (0.5 - yOrig / sh) * Math.PI;
    const vx = Math.sin(theta) * Math.cos(lat), vy = Math.sin(lat), vz = Math.cos(theta) * Math.cos(lat);
    if (vz <= 0.05) return null;
    const f = (pw / 2) / Math.tan((115 * Math.PI) / 360);
    return [px0 + pw / 2 + (vx / vz) * f, py0 + ph / 2 - (vy / vz) * f];
  };
  state.__perspBox = { px0, py0, pw, ph };

  if (pano) {
    const sw = pano.width, sh = pano.height;
    // Draw perspective pixels directly into a temp canvas of size pw x ph (step 2 for speed)
    const resW = Math.min(pw, 800), resH = Math.round(resW * ph / pw);
    const pc = document.createElement("canvas"); pc.width = resW; pc.height = resH;
    const sdata = pano.getContext("2d").getImageData(0, 0, sw, sh).data;
    const octx = pc.getContext("2d");
    const od = octx.createImageData(resW, resH);
    const f = (resW / 2) / Math.tan((115 * Math.PI) / 360);
    for (let j = 0; j < resH; j++) {
      const dy = -(j - resH / 2 + 0.5);
      for (let i = 0; i < resW; i++) {
        const dx = i - resW / 2 + 0.5, dz = f;
        const inv = 1 / Math.sqrt(dx * dx + dy * dy + dz * dz);
        const vx = dx * inv, vy = dy * inv, vz = dz * inv;
        const u = ((Math.atan2(vx, vz) / (2 * Math.PI)) + 1) % 1 * sw;
        const v = (0.5 - Math.asin(Math.max(-1, Math.min(1, vy))) / Math.PI) * sh;
        const x0 = Math.floor(u), y0 = Math.floor(v);
        const fx = u - x0, fy = v - y0;
        const cx0 = x0 % sw, cx1 = (cx0 + 1) % sw;
        const cy0 = Math.max(0, Math.min(sh - 1, y0)), cy1 = Math.max(0, Math.min(sh - 1, y0 + 1));
        const idx = (yy, xx) => (yy * sw + xx) * 4;
        const i00 = idx(cy0, cx0), i01 = idx(cy0, cx1), i10 = idx(cy1, cx0), i11 = idx(cy1, cx1);
        const o = (j * resW + i) * 4;
        for (let ch = 0; ch < 3; ch++) od.data[o + ch] = (sdata[i00 + ch] * (1 - fx) + sdata[i01 + ch] * fx) * (1 - fy) + (sdata[i10 + ch] * (1 - fx) + sdata[i11 + ch] * fx) * fy;
        od.data[o + 3] = 255;
      }
    }
    octx.putImageData(od, 0, 0);
    ctx.drawImage(pc, px0, py0, pw, ph);

    // Orange paste alpha overlay (aligned pixel-by-pixel with perspective camera)
    const ov = document.createElement("canvas"); ov.width = resW; ov.height = resH;
    const og = ov.getContext("2d");
    for (let j = 0; j < resH; j++) {
      const dy = -(j - resH / 2 + 0.5);
      for (let i = 0; i < resW; i++) {
        const dx = i - resW / 2 + 0.5, dz = f;
        const inv = 1 / Math.sqrt(dx * dx + dy * dy + dz * dz);
        const vx = dx * inv, vy = dy * inv, vz = dz * inv;
        const u = ((Math.atan2(vx, vz) / (2 * Math.PI)) + 1) % 1 * sw;
        const v = (0.5 - Math.asin(Math.max(-1, Math.min(1, vy))) / Math.PI) * sh;
        const wt = g ? g.rowWeight(v) * g.colWeight(u) : 0;
        if (wt > 0.01) {
          og.fillStyle = "rgba(255, 110, 0, " + (wt * 0.7).toFixed(3) + ")";
          og.fillRect(i, j, 1, 1);
        }
      }
    }
    ctx.drawImage(ov, px0, py0, pw, ph);

    // Strict clip for overlay lines so nothing leaks outside perspective frame
    ctx.save();
    ctx.beginPath(); ctx.rect(px0, py0, pw, ph); ctx.clip();

    if (g) {
      ctx.strokeStyle = "#49a8ff"; ctx.lineWidth = 2.4; ctx.setLineDash([6, 4]);
      ctx.beginPath();
      const edges = [
        (t) => toScrLocal(-g.bw / 2 + t * g.bw, g.y0, sw, sh),
        (t) => toScrLocal(-g.bw / 2 + t * g.bw, g.y0 + g.bh, sw, sh),
        (t) => toScrLocal(-g.bw / 2, g.y0 + t * g.bh, sw, sh),
        (t) => toScrLocal(g.bw / 2, g.y0 + t * g.bh, sw, sh),
      ];
      for (const edgeFn of edges) {
        let started = false;
        for (let k = 0; k <= 60; k++) {
          const pt = edgeFn(k / 60);
          if (!pt) { started = false; continue; }
          if (!started) { ctx.moveTo(pt[0], pt[1]); started = true; }
          else ctx.lineTo(pt[0], pt[1]);
        }
      }
      ctx.stroke(); ctx.setLineDash([]);
    }
    // Seam center line
    ctx.strokeStyle = "#ffffffaa"; ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.moveTo(px0 + pw / 2, py0); ctx.lineTo(px0 + pw / 2, py0 + ph); ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();
    ctx.strokeStyle = "#5a6b82"; ctx.lineWidth = 1.2; ctx.strokeRect(px0, py0, pw, ph);
  } else {
    ctx.fillStyle = "#263142"; ctx.fillRect(px0, py0, pw, ph);
  }
  ctx.fillStyle = "#ffd23c";
  ctx.fillText(canvasW > 1000 ? "↓ 接缝正对透视视角（人脸不压扁）｜ 蓝虚线框上下左右边可拖动改大小、框内拖动改位置，橙色=实际贴回权重" : "↓ 接缝透视视角（人脸不变形）", 12, stripTop - 20);
}

// 4. UI 构建
function injectStyles() {
  if (document.getElementById("pano-repair-preview-styles")) return;
  const st = document.createElement("style");
  st.id = "pano-repair-preview-styles";
  st.textContent = `
    .pano-prev-root { width:100%; background:#141922; border:1px solid #2c384a; border-radius:8px; padding:6px; box-sizing:border-box; font-family:"Microsoft YaHei",sans-serif; color:#dbe5f3; user-select:none; }
    .pano-prev-bar { display:flex; gap:5px; align-items:center; margin-bottom:4px; flex-wrap:wrap; }
    .pano-prev-btn { background:#253244; color:#d5e3f5; border:1px solid #41556f; border-radius:5px; padding:3px 7px; font-size:12px; cursor:pointer; }
    .pano-prev-btn:hover { background:#32445d; }
    .pano-prev-hint { font-size:11px; color:#8fa4bf; }
    .pano-prev-canvas { width:100%; display:block; border-radius:5px; cursor:crosshair; }
    .pano-prev-sliders { display:grid; grid-template-columns:1fr; gap:3px; margin-top:4px; }
    .pano-prev-row { display:flex; align-items:center; gap:6px; font-size:11px; color:#b6c6da; }
    .pano-prev-row label { width:104px; flex:0 0 104px; white-space:nowrap; overflow:hidden; }
    .pano-prev-row input[type=range] { flex:1; accent-color:#5eb5a8; height:14px; min-width:30px; }
    .pano-prev-row .val { width:48px; text-align:right; font-variant-numeric:tabular-nums; color:#8fe3d5; }
    .pano-modal-back { position:fixed; inset:0; background:rgba(4,7,12,0.82); z-index:10000; display:flex; align-items:center; justify-content:center; }
    .pano-modal { width:min(1460px, 97vw); height:min(920px, 95vh); background:#141922; border:1px solid #3b4d66; border-radius:12px; padding:14px; display:flex; flex-direction:column; box-shadow:0 20px 60px rgba(0,0,0,.6); }
    .pano-modal-head { display:flex; align-items:center; gap:10px; margin-bottom:10px; }
    .pano-modal-body { flex:1; display:flex; gap:14px; min-height:0; }
    .pano-modal-left { flex:1; display:flex; align-items:center; justify-content:center; min-width:0; background:#0b0f15; border-radius:8px; overflow:hidden; }
    .pano-modal-right { width:320px; flex:0 0 320px; overflow-y:auto; background:#19202b; border-radius:8px; padding:12px; }
  `;
  document.head.appendChild(st);
}

function buildControls(nodeIn, mode, applyNodeIn) {
  const prep = findLinkedPrepare(nodeIn) || (isApplyNode(nodeIn.comfyClass) ? null : nodeIn);
  const app = applyNodeIn || findLinkedApply(nodeIn) || (isApplyNode(nodeIn.comfyClass) ? nodeIn : null);
  const pDef = [];
  if (mode === "seam") {
    if (prep) {
      pDef.push(
        ["crop_width_pct", "蓝框宽度(裁窗%)", 5, 100, 0.5, "%", prep],
        ["crop_height_pct", "蓝框高度(裁窗%)", 5, 100, 0.5, "%", prep],
        ["vertical_offset_pct", "蓝框垂直偏移%", -60, 60, 0.5, "%", prep],
        ["carve_width_pct", "灰洞宽度%", 0, 40, 0.2, "%", prep],
      );
    }
    if (app) {
      pDef.push(
        ["apply_width_pct", "贴回带宽%", 2, 60, 0.5, "%", app],
        ["horizontal_feather_px", "横向羽化px", 0, 128, 4, "px", app],
        ["vertical_feather_px", "纵向羽化px", 0, 128, 4, "px", app],
      );
    }
  } else if (mode === "pole") {
    if (prep) {
      pDef.push(["pole", "修复哪个极点", 0, 1, 1, "", prep, "combo"]);
      pDef.push(["carve_radius_deg", "灰盘洞半径°", 0, 40, 0.5, "°", prep]);
    }
    const t = app || prep;
    if (t) {
      pDef.push(
        ["coverage_radius_deg", "完全替换半径°", 5, 50, 0.5, "°", t],
        ["feather_width_deg", "羽化过渡宽°", 0, 40, 0.5, "°", t],
      );
    }
  } else {
    if (prep) pDef.push(["gap_width_deg", "挖灰缺口角度°", 5, 60, 1, "°", prep]);
    const t = app || prep;
    if (t) pDef.push(["horizontal_feather_w", "贴回羽化宽度px", 0, 200, 4, "px", t]);
  }
  return pDef;
}

function renderControlRows(container, defs, onChange) {
  container.innerHTML = "";
  const syncers = [];
  for (const [key, label, min, max, step, unit, target, kind] of defs) {
    const row = document.createElement("div"); row.className = "pano-prev-row";
    const lb = document.createElement("label"); lb.textContent = label; lb.title = label;
    row.appendChild(lb);
    if (kind === "combo") {
      const sel = document.createElement("select");
      sel.style.cssText = "flex:1;background:#1e2836;color:#dbe5f3;border:1px solid #41556f;border-radius:4px;padding:2px 4px;";
      for (const [v, lb2] of [["Zenith (Up)", "天顶 (Up)"], ["Nadir (Down)", "天底 (Down)"]]) {
        const o = document.createElement("option"); o.value = v; o.textContent = lb2; sel.appendChild(o);
      }
      sel.value = String(getRaw(target, key, "Zenith (Up)"));
      sel.onchange = () => { writeWidget(target, key, sel.value); onChange(); };
      row.appendChild(sel);
      syncers.push(() => { sel.value = String(getRaw(target, key, "Zenith (Up)")); });
    } else {
      const input = document.createElement("input");
      input.type = "range"; input.min = min; input.max = max; input.step = step; input.value = getVal(target, key, min);
      const val = document.createElement("span"); val.className = "val";
      const fmt = (v) => unit === "px" ? `${Math.round(v)}` : `${(+v).toFixed(step < 1 ? 1 : 0)}${unit}`;
      val.textContent = fmt(input.value);
      input.addEventListener("input", () => {
        const v = parseFloat(input.value);
        writeWidget(target, key, v);
        val.textContent = fmt(v);
        onChange();
      });
      row.append(input, val);
      syncers.push(() => { const v = getVal(target, key, parseFloat(input.value)); input.value = v; val.textContent = fmt(v); });
    }
    container.appendChild(row);
  }
  return { sync: () => syncers.forEach((f) => f()) };
}

function mountPreview(node) {
  if (node._panoPrevMounted) return;
  node._panoPrevMounted = true;
  const mode = kindOfNode(node.comfyClass);
  injectStyles();

  const state = { node, mode, img: null, srcCanvas: null, srcImg: null, inlineWidget: null };
  async function loadSrc() {
    state.img = await loadImageAsync(findUpstreamSource(node));
    state.srcCanvas = null;
  }

  // Native LiteGraph button row (~26px tall) -> zero DOM layout disruption by default
  const btn = node.addWidget("button", "🗺️ 区域预览（点击展开/调参避人脸）", "", () => {
    openModal(node, mode, state, () => (isApplyNode(node.comfyClass) ? node : findLinkedApply(node)), () => {}, btn);
  });
  btn.serialize = false; // runtime UI helper only; keep workflow JSON compact and clean

  // Optional inline toggle via keyboard/property or a second small toggle button when user wants inline view
  let inlineOpen = false;
  const btnInline = node.addWidget("toggle", "内嵌预览在节点内", false, (val) => {
    inlineOpen = !!val;
    syncInline();
  });
  btnInline.serialize = false;

  function syncInline() {
    if (inlineOpen && !state.inlineWidget) {
      const root = document.createElement("div"); root.className = "pano-prev-root";
      for (const ev of ["pointerdown","pointerup","mousedown","mouseup","click","dblclick","contextmenu","wheel"]) root.addEventListener(ev, e => e.stopPropagation());
      const bar = document.createElement("div"); bar.className = "pano-prev-bar";
      const br = document.createElement("button"); br.className = "pano-prev-btn"; br.textContent = "刷新图"; br.onclick = async () => { await loadSrc(); drawPanel(canvas.getContext("2d"), canvas.width, canvas.height, state); };
      const hint = document.createElement("span"); hint.className = "pano-prev-hint";
      bar.append(br, hint);
      const canvas = document.createElement("canvas"); canvas.className = "pano-prev-canvas";
      canvas.width = 600; canvas.height = 250;
      canvas.addEventListener("pointermove", (e) => {
        if (mode !== "seam") return;
        const pano = toSourceCanvas(state); if (!pano) return;
        const r = canvas.getBoundingClientRect();
        const px = (e.clientX - r.left) * (canvas.width / r.width), py = (e.clientY - r.top) * (canvas.height / r.height);
        const { stripTop } = layoutMetrics(canvas.width, canvas.height);
        const stripH = canvas.height - stripTop - 10;
        if (py >= stripTop && py <= stripTop + stripH) {
          const g = computeSeamGeom(node, pano.width, pano.height, state.inlineApply());
          const relX = (px - 12) / (canvas.width - 24);
          const swPos = ((0.65 + relX * 0.7) % 1) * pano.width;
          const res = probeSeamWeight(g, ((py - stripTop) / stripH) * pano.height, swPos, pano.width, pano.height);
          hint.textContent = res.text; hint.style.color = res.color;
        }
      });
      root.append(bar, canvas);
      const dw = node.addDOMWidget("pano_inline_preview", "pano-preview", root, {
        serialize: false, hideOnZoom: false,
        getMinHeight: () => (inlineOpen ? 290 : 0),
      });
      dw.serialize = false;
      state.inlineWidget = dw;
      state.inlineRedraw = () => drawPanel(canvas.getContext("2d"), canvas.width, canvas.height, state);
      loadSrc().then(state.inlineRedraw);
    }
    if (state.inlineWidget) {
      state.inlineWidget.element.style.display = inlineOpen ? "block" : "none";
      if (state.inlineWidget.options) state.inlineWidget.options.getMinHeight = () => (inlineOpen ? 290 : 0);
      if (!inlineOpen) state.inlineWidget.element.style.height = "0px";
    }
    const cs = node.computeSize ? node.computeSize() : [380, 300];
    node.setSize?.([Math.max(node.size[0], cs[0]), cs[1]]);
    node.setDirtyCanvas(true, true);
  }
  state.inlineApply = () => (isApplyNode(node.comfyClass) ? node : findLinkedApply(node));

  // Remove widget order side effects: keep buttons at very end after normal params
  // Refresh upstream image when connections change
  const prevConn = node.onConnectionsChange;
  node.onConnectionsChange = function (...args) {
    if (prevConn) prevConn.apply(this, arguments);
    if (inlineOpen && state.inlineRedraw) setTimeout(async () => { await loadSrc(); state.inlineRedraw(); }, 300);
  };
  // Re-size node compactly for the two native button rows
  setTimeout(() => {
    const cs = node.computeSize ? node.computeSize() : [node.size[0], node.size[1]];
    node.setSize?.([node.size[0], Math.max(cs[1], node.size[1])]);
  }, 250);
}

function openModal(node, mode, state, applyNodeFn, outerRedraw) {
  const prepNode = findLinkedPrepare(node) || node;
  const applyNode = () => (isApplyNode(node.comfyClass) ? node : findLinkedApply(node));

  const back = document.createElement("div"); back.className = "pano-modal-back";
  const modal = document.createElement("div"); modal.className = "pano-modal";
  modal.style.cssText = "width:96vw;height:94vh;padding:0;position:relative;overflow:hidden;background:#070a0f;display:block;";

  // 单一全屏 360 场景画布
  const glCanvas = document.createElement("canvas");
  glCanvas.style.cssText = "width:100%;height:100%;display:block;cursor:grab;touch-action:none;";
  modal.appendChild(glCanvas);

  // 场景内悬浮样式
  const panelCss = `
    background:rgba(17,24,34,0.86); border:1px solid rgba(90,120,155,0.45); border-radius:10px;
    backdrop-filter:blur(8px); box-shadow:0 6px 24px rgba(0,0,0,0.45); color:#e4edf8;
    font-family:"Microsoft YaHei",sans-serif;
  `;

  // 顶部悬浮工具条（视角 + 预设 + 关闭）
  const topBar = document.createElement("div");
  topBar.style.cssText = `position:absolute;left:14px;top:14px;right:14px;display:flex;gap:6px;align-items:center;flex-wrap:wrap;pointer-events:none;z-index:5;`;
  const mkBarBox = () => { const d = document.createElement("div"); d.style.cssText = panelCss + "padding:6px 10px;display:flex;gap:5px;align-items:center;flex-wrap:wrap;pointer-events:auto;"; return d; };
  const box1 = mkBarBox(), box2 = mkBarBox(), box3 = mkBarBox();
  box3.style.marginLeft = "auto";

  const bClose = document.createElement("button"); bClose.className = "pano-prev-btn"; bClose.textContent = "✕ 关闭 (Esc)";
  const bReload = document.createElement("button"); bReload.className = "pano-prev-btn"; bReload.textContent = "刷新原图";
  box3.append(bReload, bClose);

  if (mode === "seam") {
    for (const [lb, fn] of [
      ["正对缝", () => setViewU(0, 0, 100)],
      ["缝上半段", () => setViewU(0, 48, 85)],
      ["缝中", () => setViewU(0, 0, 85)],
      ["缝下半段", () => setViewU(0, -48, 85)],
      ["广角看全高", () => setViewU(0, 0, 122)],
    ]) {
      const b = document.createElement("button"); b.className = "pano-prev-btn"; b.textContent = lb; b.onclick = fn;
      box1.appendChild(b);
    }
    // 预设
    for (const [lb, vals, applyVals] of [
      ["⭐ 整条拉满(高100%贴55%)", { vertical_offset_pct: 0, crop_height_pct: 100, crop_width_pct: 16, carve_width_pct: 25 }, { apply_width_pct: 55, vertical_feather_px: 0, horizontal_feather_px: 16 }],
      ["常规保真(高41%贴35%)", { vertical_offset_pct: 0, crop_height_pct: 41, crop_width_pct: 16, carve_width_pct: 25 }, { apply_width_pct: 35, vertical_feather_px: 32, horizontal_feather_px: 16 }],
      ["避开中景人(上移10%)", { vertical_offset_pct: -10, crop_height_pct: 41 }, null],
      ["下移修地面(+12%)", { vertical_offset_pct: 12, crop_height_pct: 35 }, null],
    ]) {
      const b = document.createElement("button"); b.className = "pano-prev-btn"; b.textContent = lb;
      if (lb.startsWith("⭐")) { b.style.background = "#245c57"; b.style.borderColor = "#5eb5a8"; }
      b.onclick = () => {
        for (const [k, v] of Object.entries(vals)) writeWidget(prepNode, k, v);
        if (applyVals) {
          const an = applyNode();
          if (an) for (const [k, v] of Object.entries(applyVals)) writeWidget(an, k, v);
        }
        syncSliders(); outerRedraw();
      };
      b.addEventListener("pointerenter", () => { hoverHighlight = lb.startsWith("⭐") || lb.includes("保真") || lb.includes("避开") || lb.includes("下移") ? 1 : 0; });
      b.addEventListener("pointerleave", () => { hoverHighlight = 0; });
      box2.appendChild(b);
    }
  } else {
    const bPole = document.createElement("button"); bPole.className = "pano-prev-btn"; bPole.textContent = "🎯 正对所选极点";
    const bRing = document.createElement("button"); bRing.className = "pano-prev-btn"; bRing.textContent = "↔ 看外圈过渡带";
    bPole.onclick = () => { const up = !(String(getRaw(prepNode, "pole", "Zenith (Up)")).toLowerCase().includes("nadir")); cam.pitch = (up ? 80 : -80) * D2R; cam.fov = 95 * D2R; };
    bRing.onclick = () => { const up = !(String(getRaw(prepNode, "pole", "Zenith (Up)")).toLowerCase().includes("nadir")); cam.pitch = (up ? 42 : -42) * D2R; cam.fov = 115 * D2R; };
    box1.append(bPole, bRing);
  }
  topBar.append(box1, box2, box3);
  modal.appendChild(topBar);

  // 底部悬浮滑条面板（直接嵌在 360 场景底部，半透明，候选高亮场景区域）
  const bottomPanel = document.createElement("div");
  bottomPanel.style.cssText = panelCss + "position:absolute;left:50%;bottom:14px;transform:translateX(-50%);width:min(1180px,95%);padding:10px 16px;z-index:5;pointer-events:auto;";
  const legendRow = document.createElement("div");
  legendRow.style.cssText = "display:flex;justify-content:space-between;align-items:center;font-size:12px;color:#b9cbe0;margin-bottom:6px;gap:10px;flex-wrap:wrap;";
  legendRow.innerHTML = `<span><b style="color:#5cb3ff">蓝线</b>=模型参考边界　<b style="color:#ff8c2a">橙色</b>=实际贴回区（无色=原图不动）　<b style="color:#ff6464">红条(悬停时亮)</b>=挖灰重画洞</span><span id="pano-hover-hint" style="color:#8fe3d5;">鼠标放到下方滑条上可高亮对应区域；画布内可直接拖蓝框/转视角</span>`;
  const sliderGrid = document.createElement("div");
  sliderGrid.style.cssText = "display:grid;grid-template-columns:repeat(4, 1fr);gap:6px 18px;";
  bottomPanel.append(legendRow, sliderGrid);
  modal.appendChild(bottomPanel);

  back.appendChild(modal);
  document.body.appendChild(back);

  // ---- 参数与 360 渲染核心 ----
  const D2R = Math.PI / 180;
  const isPoleUpInit = !(String(getRaw(prepNode, "pole", "Zenith (Up)")).toLowerCase().includes("nadir"));
  // shader convention: at center r0=(0,0,-1): after pitch cp,sp: y1 = -(-1)*sp? shader: r=(x, y*cp - z*sp, y*sp + z*cp) -> r0=(0,0,-1) -> y1 = sp, z1 = -cp. For pitch positive to look UP (+y) we need y1>0 -> sp>0 -> pitch positive = up. Good.
  const cam = { yaw: mode === "seam" ? null : 0, pitch: mode === "pole" ? (isPoleUpInit ? 80 : -80) * D2R : 0, fov: (mode === "seam" ? 115 : 100) * D2R };

  function setViewU(uTarget, pitchDeg, fovDeg) {
    // shader: u = 0.5 + atan(r.x, -r.z)/(2pi). At center ray r0=(0,0,-1), after yaw: r.x = -sin(yaw)? shader: x' = x*cy + z*sy -> for x0=0,z0=-1: x' = -sy, z' = -cy. So r.x = -sin(camYaw), -r.z = cos(camYaw).
    // u = 0.5 + atan2(-sin(camYaw), cos(camYaw))/(2pi) = 0.5 - camYaw/(2pi) => camYaw = (0.5 - u)*2pi!
    cam.yaw = (0.5 - uTarget) * 2 * Math.PI;
    cam.pitch = (pitchDeg || 0) * D2R;
    cam.fov = (fovDeg || 115) * D2R;
  }
  if (mode === "seam") setViewU(0, 0, 115); // start centered on seam!

  // WebGL setup
  const gl = glCanvas.getContext("webgl", { antialias: true, preserveDrawingBuffer: false });
  const VS = "attribute vec2 p; varying vec2 vUV; void main(){vUV=p*0.5+0.5; gl_Position=vec4(p,0.0,1.0);}";
  const FS = `precision highp float; varying vec2 vUV;
    uniform sampler2D uA;
    uniform vec2 uRes; uniform vec3 uCam; uniform float uTime;
    uniform float uIsSeam, uSw, uSh, uBw, uY0, uBh, uHalf, uFeather, uVFeather, uCarvePx;
    uniform float uIsPole, uIsUp, uCoverDeg, uFeatherDeg, uCarveDeg, uFovRad, uPerspPx;
    uniform float uHighlight; // 0 none, 1 blue box, 2 carve hole, 3 paste band
    void main(){
      float aspect = uRes.x/uRes.y;
      vec2 ndc = vUV*2.0 - 1.0;
      float t = tan(uCam.z*0.5);
      vec3 r = normalize(vec3(ndc.x*t*aspect, ndc.y*t, -1.0));
      float cp=cos(uCam.y), sp=sin(uCam.y);
      r = vec3(r.x, r.y*cp - r.z*sp, r.y*sp + r.z*cp);
      float cy=cos(uCam.x), sy=sin(uCam.x);
      r = vec3(r.x*cy + r.z*sy, r.y, -r.x*sy + r.z*cy);
      float u = fract(0.5 + atan(r.x, -r.z)/6.28318530718);
      float v = 0.5 - asin(clamp(r.y,-1.0,1.0))/3.14159265359;
      vec3 col = texture2D(uA, vec2(u, v)).rgb;
      float pulse = 0.6 + 0.4*sin(uTime*6.0);

      if (uIsSeam > 0.5) {
        float xPx = u * uSw;
        float yPx = v * uSh;
        float cw = 0.0;
        float f = min(uFeather, max(uHalf - 1.0, 0.0));
        if (xPx >= uSw - uHalf) {
          float j = xPx - (uSw - uHalf);
          cw = (f > 0.0 && j < f) ? (j/f) : 1.0;
        } else if (xPx < uHalf) {
          float j = xPx;
          cw = (f > 0.0 && j >= uHalf - f) ? ((uHalf - j)/f) : 1.0;
        }
        float rw = 0.0;
        if (yPx >= uY0 && yPx <= uY0 + uBh) {
          rw = 1.0;
          if (uVFeather > 0.0) {
            float vf = min(uVFeather, uBh*0.5);
            if (uY0 > 0.0) rw = min(rw, (yPx - uY0)/vf);
            if (uY0 + uBh < uSh) rw = min(rw, (uY0 + uBh - yPx)/vf);
          }
        }
        float w = clamp(cw * rw, 0.0, 1.0);
        float alpha = w * 0.68;
        if (uHighlight > 2.5) alpha = w * (0.65 + 0.3*pulse); // highlight paste band
        col = mix(col, vec3(1.0, 0.42, 0.0), alpha);

        // Red carve hole strip highlight (shown softly always at 0.22, bright when highlight==2)
        float halfCarvePx = uCarvePx * 0.5;
        float dSeamPx = min(u, 1.0 - u) * uSw;
        bool inY = yPx >= uY0 && yPx <= uY0 + uBh;
        bool inCarve = dSeamPx <= halfCarvePx && inY && uCarvePx > 0.0;
        float carveA = uHighlight > 1.5 && uHighlight < 2.5 ? (0.45 + 0.25*pulse) : 0.22;
        if (inCarve) col = mix(col, vec3(1.0, 0.12, 0.12), carveA);

        // Blue dashed boundary lines
        float thickness = max(2.2, 3.2);
        if (uHighlight > 0.5 && uHighlight < 1.5) thickness = 5.0;
        // Blue reference box = exact backend crop rectangle in equirect pixels:
        // columns [w - bw/2 .. w] (u in [1 - halfBwU, 1]) and [0 .. bw/2] (u in [0, halfBwU]), rows yPx in [uY0, uY0+uBh]
        float halfBwPx = uBw * 0.5;
        float dTop = abs(yPx - uY0), dBot = abs(yPx - (uY0 + uBh));
        bool withinHorizSpan = dSeamPx <= halfBwPx;
        float dVertPx = abs(dSeamPx - halfBwPx);
        float dash = step(0.45, fract((u * uSw * 0.08) + (v * uSh * 0.08)));
        if (uHighlight > 0.5 && uHighlight < 1.5) {
          if (withinHorizSpan && min(dTop, dBot) < thickness + 1.5) col = vec3(0.2, 0.95, 1.0);
          if (inY && dVertPx < thickness + 1.5) col = vec3(0.2, 0.95, 1.0);
        } else {
          if (withinHorizSpan && min(dTop, dBot) < thickness && dash > 0.4) col = vec3(0.28, 0.66, 1.0);
          if (inY && dVertPx < thickness && dash > 0.4) col = vec3(0.28, 0.66, 1.0);
        }
      }
      if (uIsPole > 0.5) {
        float latDeg = (0.5 - v) * 180.0;
        float el = uIsUp > 0.5 ? latDeg : -latDeg;
        float distPole = 90.0 - el;
        // orange paste coverage
        float pitchRad = uIsUp > 0.5 ? 1.57079632679 : -1.57079632679;
        float lon2 = (u - 0.5) * 6.28318530718;
        float lat2 = (0.5 - v) * 3.14159265359;
        vec3 dEq = vec3(cos(lat2)*sin(lon2), sin(lat2), cos(lat2)*cos(lon2));
        float cpP = cos(pitchRad), spP = sin(pitchRad);
        float yc = dEq.y * cpP - dEq.z * spP;
        float zc = dEq.y * spP + dEq.z * cpP;
        float halfW = uPerspPx * 0.5;
        float fFocal = halfW / tan(uFovRad * 0.5);
        float pxR = fFocal * dEq.x / max(zc, 1e-6) + halfW;
        float pyR = halfW - fFocal * yc / max(zc, 1e-6);
        float covF = (zc > 1e-6 && pxR >= 0.0 && pxR < uPerspPx - 1.0 && pyR >= 0.0 && pyR < uPerspPx - 1.0) ? 1.0 : 0.0;
        float b0 = 90.0 - uCoverDeg, b1 = 90.0 - (uCoverDeg + uFeatherDeg);
        float t2 = uFeatherDeg > 0.0 ? clamp((el - b1) / uFeatherDeg, 0.0, 1.0) : (el >= b0 ? 1.0 : 0.0);
        float w = t2 * t2 * (3.0 - 2.0 * t2) * covF;
        col = mix(col, vec3(1.0, 0.42, 0.0), w * (uHighlight > 2.5 ? (0.55 + 0.3*pulse) : 0.68));

        // gray carve disc outline / fill at pole (carve > 0)
        if (uCarveDeg > 0.0) {
          float carveA = (uHighlight > 1.5 && uHighlight < 2.5) ? (0.45 + 0.25*pulse) : 0.28;
          if (distPole <= uCarveDeg) col = mix(col, vec3(0.55, 0.55, 0.6), carveA);
        }
      }
      gl_FragColor = vec4(col, 1.0);
    }`;

  let U = {};
  if (gl) {
    function sh(t, src) { const s = gl.createShader(t); gl.shaderSource(s, src); gl.compileShader(s); return s; }
    const prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog); gl.useProgram(prog);
    const buf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const posLoc = gl.getAttribLocation(prog, "p"); gl.enableVertexAttribArray(posLoc); gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);
    for (const k of ["uA", "uRes", "uCam", "uTime", "uIsSeam", "uSw", "uSh", "uBw", "uY0", "uBh", "uHalf", "uFeather", "uVFeather", "uCarvePx", "uIsPole", "uIsUp", "uCoverDeg", "uFeatherDeg", "uCarveDeg", "uFovRad", "uPerspPx", "uHighlight"]) U[k] = gl.getUniformLocation(prog, k);
  }

  let texOrig = null;
  function uploadOrig() {
    const pano = toSourceCanvas(state);
    if (!gl || !pano) return;
    texOrig = texOrig || gl.createTexture();
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, texOrig);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, pano);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  }

  // 悬浮滑条（带候选高亮）
  let hoverHighlight = 0;
  const hintEl = legendRow.querySelector("#pano-hover-hint");
  const sliderSyncers = [];
  function syncSliders() { sliderSyncers.forEach((f) => f()); }

  const KEY_TO_HL = {
    crop_width_pct: 1, crop_height_pct: 1, vertical_offset_pct: 1,
    carve_width_pct: 2, carve_radius_deg: 2,
    apply_width_pct: 3, horizontal_feather_px: 3, vertical_feather_px: 3,
    coverage_radius_deg: 3, feather_width_deg: 3,
  };
  const KEY_DESC = {
    crop_width_pct: "模型能看到多宽的周围环境（蓝框宽），框外看得到但不会贴回",
    crop_height_pct: "蓝框上下高度：拉高到 100% 即覆盖整条接缝上下段",
    vertical_offset_pct: "蓝框上下偏移：调整让接缝旁的人脸移出橙区",
    carve_width_pct: "红条宽度：涂灰交给模型重画的宽度",
    apply_width_pct: "橙色贴回带宽：只有这里会真正改到最终原图",
    horizontal_feather_px: "贴回带左右羽化（新旧图平滑过渡宽度）",
    vertical_feather_px: "贴回带上下羽化（高度100%时设为0）",
    coverage_radius_deg: "极心 100% 完全替换半径",
    feather_width_deg: "极心向外平滑过渡回原图的角度宽度",
    carve_radius_deg: "极心灰盘洞半径（建议保持 0，防画出天窗圆灯）",
    gap_width_deg: "补洞挖灰角度宽度",
    pole: "切换修复天顶还是天底",
  };

  for (const def of buildControls(prepNode, mode, applyNode())) {
    const [key, label, min, max, step, unit, target, kind] = def;
    const row = document.createElement("div");
    row.style.cssText = "display:flex;align-items:center;gap:6px;font-size:12px;color:#d8e4f2;padding:3px 4px;border-radius:5px;";
    const hlId = KEY_TO_HL[key] || 0;
    row.addEventListener("pointerenter", () => { hoverHighlight = hlId; row.style.background = "rgba(70,120,150,0.28)"; hintEl.textContent = KEY_DESC[key] || ""; });
    row.addEventListener("pointerleave", () => { hoverHighlight = 0; row.style.background = "transparent"; hintEl.textContent = "鼠标放到下方滑条上可高亮对应区域；画布内可直接拖蓝框/转视角"; });

    const lb = document.createElement("span"); lb.textContent = label; lb.style.cssText = "min-width:96px;color:#bcd0e8;";
    row.appendChild(lb);
    if (kind === "combo") {
      const sel = document.createElement("select"); sel.style.cssText = "flex:1;background:#1b2636;color:#e4edf8;border:1px solid #41556f;border-radius:4px;";
      for (const [v, t] of [["Zenith (Up)", "天顶 Up"], ["Nadir (Down)", "天底 Down"]]) { const o = document.createElement("option"); o.value = v; o.textContent = t; sel.appendChild(o); }
      sel.value = String(getRaw(target, key, "Zenith (Up)"));
      sel.onchange = () => { writeWidget(target, key, sel.value); const up = sel.value.includes("Zenith"); cam.pitch = (up ? 80 : -80) * D2R; syncSliders(); outerRedraw(); };
      row.appendChild(sel);
      sliderSyncers.push(() => { sel.value = String(getRaw(target, key, "Zenith (Up)")); });
    } else {
      const inp = document.createElement("input"); inp.type = "range"; inp.min = min; inp.max = max; inp.step = step; inp.value = getVal(target, key, min);
      inp.style.cssText = "flex:1;accent-color:#5eb5a8;min-width:40px;";
      const val = document.createElement("span"); val.style.cssText = "width:44px;text-align:right;color:#8fe3d5;font-variant-numeric:tabular-nums;";
      const fmt = (v) => unit === "px" ? `${Math.round(v)}` : `${(+v).toFixed(step < 1 ? 1 : 0)}${unit}`;
      val.textContent = fmt(inp.value);
      inp.oninput = () => { writeWidget(target, key, parseFloat(inp.value)); val.textContent = fmt(inp.value); syncSliders(); outerRedraw(); };
      row.append(inp, val);
      sliderSyncers.push(() => { const v = getVal(target, key, parseFloat(inp.value)); inp.value = v; val.textContent = fmt(v); });
    }
    sliderGrid.appendChild(row);
  }

  // 屏幕像素 <-> 等距柱状 UV（与 shader 完全一致）
  function screenToUV(px, py, w, h) {
    const aspect = w / h, t = Math.tan(cam.fov * 0.5);
    const ndcX = (px / w) * 2 - 1, ndcY = (1 - py / h) * 2 - 1;
    let rx = ndcX * t * aspect, ry = ndcY * t, rz = -1;
    const inv = 1 / Math.sqrt(rx * rx + ry * ry + rz * rz); rx *= inv; ry *= inv; rz *= inv;
    const cp = Math.cos(cam.pitch), sp = Math.sin(cam.pitch);
    const y1 = ry * cp - rz * sp, z1 = ry * sp + rz * cp, x1 = rx;
    const cy = Math.cos(cam.yaw), sy = Math.sin(cam.yaw);
    const x2 = x1 * cy + z1 * sy, z2 = -x1 * sy + z1 * cy;
    const u = ((0.5 + Math.atan2(x2, -z2) / (2 * Math.PI)) % 1 + 1) % 1;
    const v = 0.5 - Math.asin(Math.max(-1, Math.min(1, y1))) / Math.PI;
    return { u, v };
  }

  // 直接在一个 360 画布里统一交互：靠近蓝框边->拖蓝框；在蓝框内->移动蓝框；其它->转视角
  let dragState = null;
  function detectSeamTarget(px, py) {
    if (mode !== "seam") return "rotate";
    const pano = toSourceCanvas(state);
    if (!pano) return "rotate";
    const r = glCanvas.getBoundingClientRect();
    // ignore bottom panel area
    const pyCanvas = (py / r.height) * glCanvas.height, pxCanvas = (px / r.width) * glCanvas.width;
    if (pyCanvas > glCanvas.height * 0.76) return "rotate";
    const uv = screenToUV(pxCanvas, pyCanvas, glCanvas.width, glCanvas.height);
    const g = computeSeamGeom(prepNode, pano.width, pano.height, applyNode());
    const sw = pano.width, sh = pano.height;
    // compute screen distance to 4 edges of box by sampling points along each edge and finding min screen distance
    const toScreen = (xOrig, yOrig) => {
      let uu = (xOrig / sw); // xOrig relative to seam=0: [-bw/2, +bw/2] -> u = xOrig/sw in [-..., +...]
      uu = ((uu % 1) + 1) % 1;
      const vx = Math.sin(Math.atan2(Math.sin((uu - 0.5) * 2 * Math.PI), Math.cos((uu - 0.5) * 2 * Math.PI))), vz0 = 0;
      // Simple direct project direction from equirect u,v -> ray -> camera -> screen
      const lon = (uu - 0.5) * 2 * Math.PI, lat = (0.5 - yOrig / sh) * Math.PI;
      let x0 = Math.cos(lat) * Math.sin(lon), y0 = Math.sin(lat), z0 = -Math.cos(lat) * Math.cos(lon);
      // apply camera pitch rotation (inverse of shader forward): forward is y1 = y*cp - z*sp? shader: r1 = (x0, y0*cp - z0*sp, y0*sp + z0*cp)
      // so camera->world is that rotation; inverse world->cam is transpose: yc = y0*cp + z0*sp? Let's just brute-sample screen pixels near target for robust hit test below.
      return null;
    };
    // Robust approach: brute scan offsets in screen space -> find which uv corresponds to each edge via angular distances scaled by FOV
    const fovRad = cam.fov;
    const pixelsPerRad = r.height / fovRad;
    const yPx = uv.v * sh;
    // horizontal angular distance to nearest box vertical edge in radians
    // exact angular distances matching equirect pixel coordinates on sphere
    const halfBwRad = (g.bw / sw) * Math.PI;
    const uDistFromSeam = Math.min(uv.u, 1 - uv.u);
    const angFromSeamRad = uDistFromSeam * 2 * Math.PI;
    const dSideScreen = Math.abs(angFromSeamRad - halfBwRad) * pixelsPerRad;
    const dTopScreen = Math.abs(yPx - g.y0) / sh * Math.PI * pixelsPerRad;
    const dBotScreen = Math.abs(yPx - (g.y0 + g.bh)) / sh * Math.PI * pixelsPerRad;
    const m = Math.min(dTopScreen, dBotScreen, dSideScreen);
    const halfSpanOk = angFromSeamRad < halfBwRad * 1.3;
    if (m < 24 && (halfSpanOk || m === dSideScreen)) {
      if (m === dTopScreen) return "top";
      if (m === dBotScreen) return "bot";
      return "side";
    }
    if (angFromSeamRad < halfBwRad && yPx > g.y0 && yPx < g.y0 + g.bh) return "move";
    return "rotate";
  }

  glCanvas.addEventListener("pointerdown", (e) => {
    glCanvas.setPointerCapture(e.pointerId);
    const r = glCanvas.getBoundingClientRect();
    const px = e.clientX - r.left, py = e.clientY - r.top;
    const what = detectSeamTarget(px, py);
    dragState = {
      kind: what, x: e.clientX, y: e.clientY,
      y0: getVal(prepNode, "vertical_offset_pct", 0),
      h: getVal(prepNode, "crop_height_pct", 41),
      w: getVal(prepNode, "crop_width_pct", 16),
    };
    hoverHighlight = what === "top" || what === "bot" || what === "side" || what === "move" ? 1 : 0;
  });
  glCanvas.addEventListener("pointermove", (e) => {
    const r = glCanvas.getBoundingClientRect();
    const px = e.clientX - r.left, py = e.clientY - r.top;
    if (dragState) {
      const dx = e.clientX - dragState.x, dy = e.clientY - dragState.y;
      const t0 = dragState;
      if (t0.kind === "rotate") {
        // 与上下方向一致：画面跟着鼠标“抓”走（向右拖=视角向左转）
        cam.yaw += dx * (cam.fov / Math.max(1, r.height));
        cam.pitch += dy * (cam.fov / Math.max(1, r.height));
        cam.pitch = Math.max(-88 * D2R, Math.min(88 * D2R, cam.pitch));
        dragState.x = e.clientX; dragState.y = e.clientY;
      } else {
        if (t0.kind === "move") {
          writeWidget(prepNode, "vertical_offset_pct", Math.round(Math.max(-60, Math.min(60, t0.y0 + (dy / r.height) * 120)) * 2) / 2);
        } else if (t0.kind === "top") {
          const nh = Math.max(5, Math.min(100, t0.h - (dy / r.height) * 200));
          writeWidget(prepNode, "crop_height_pct", Math.round(nh * 2) / 2);
          writeWidget(prepNode, "vertical_offset_pct", Math.round(Math.max(-60, Math.min(60, t0.y0 + (t0.h - nh) / 2)) * 2) / 2);
        } else if (t0.kind === "bot") {
          const nh = Math.max(5, Math.min(100, t0.h + (dy / r.height) * 200));
          writeWidget(prepNode, "crop_height_pct", Math.round(nh * 2) / 2);
          writeWidget(prepNode, "vertical_offset_pct", Math.round(Math.max(-60, Math.min(60, t0.y0 + (nh - t0.h) / 2)) * 2) / 2);
        } else if (t0.kind === "side") {
          writeWidget(prepNode, "crop_width_pct", Math.round(Math.max(5, Math.min(100, t0.w + Math.abs(dx) * 0.35)) * 2) / 2);
        }
        syncSliders(); outerRedraw();
      }
      return;
    }
    const what = detectSeamTarget(px, py);
    glCanvas.style.cursor = what === "top" || what === "bot" ? "ns-resize" : what === "side" ? "ew-resize" : what === "move" ? "move" : "grab";
    // probe pixel modification
    const pano = toSourceCanvas(state);
    if (pano && mode === "seam" && py < r.height * 0.76) {
      const uv = screenToUV(px * (glCanvas.width / r.width), py * (glCanvas.height / r.height), glCanvas.width, glCanvas.height);
      const g = computeSeamGeom(prepNode, pano.width, pano.height, applyNode());
      const res = probeSeamWeight(g, uv.v * pano.height, uv.u * pano.width, pano.width, pano.height);
      hintEl.textContent = `鼠标处: ${res.text}（移开蓝框区域可自由转动视角）`;
      hintEl.style.color = res.color;
    } else if (what === "rotate") {
      hintEl.textContent = "拖动画面旋转视角 · 滚轮缩放 · 拖动蓝框边改大小";
      hintEl.style.color = "#8fe3d5";
    }
  });
  glCanvas.addEventListener("pointerup", () => { dragState = null; hoverHighlight = 0; });
  glCanvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    cam.fov *= Math.exp(e.deltaY * 0.0012);
    cam.fov = Math.max(15 * D2R, Math.min(125 * D2R, cam.fov));
  }, { passive: false });

  let lastSrcUrl = null;
  const refreshModalSource = async () => {
    try { await __fetchComfyHistoryOutputs(true); } catch (e) {}
    const nextUrl = findUpstreamSource(node);
    if (!nextUrl) return;
    const nextImg = await loadImageAsync(nextUrl);
    if (nextImg && nextImg.naturalWidth) {
      state.img = nextImg; state.srcCanvas = null; uploadOrig();
      lastSrcUrl = nextImg.src;
    }
  };
  bReload.onclick = refreshModalSource;
  // Auto-refresh when upstream generation finishes while modal is open (official ComfyUI executed event)
  let autoRefreshTimer = null;
  const onUpstreamExecuted = (ev) => {
    try {
      const dn = ev && ev.detail && (ev.detail.node != null ? String(ev.detail.node) : null);
      // Any node execution can be an upstream image (Set/Get, VAEDecode, Switch, etc.): simply debounce re-check
      clearTimeout(autoRefreshTimer);
      autoRefreshTimer = setTimeout(refreshModalSource, 1000);
    } catch (e) {}
  };
  if (app && app.api && app.api.addEventListener) app.api.addEventListener("executed", onUpstreamExecuted);
  // Expose cleanup to close handler via property on modal back element
  back._panoCleanup = () => {
    clearTimeout(autoRefreshTimer);
    if (app && app.api && app.api.removeEventListener) app.api.removeEventListener("executed", onUpstreamExecuted);
  };
  const close = () => { cancelAnimationFrame(rafId); window.removeEventListener("keydown", onEsc, true); back.remove(); outerRedraw();   try { if (back._panoCleanup) back._panoCleanup(); } catch (e) {} };
  const onEsc = (ev) => { if (ev.key === "Escape") { ev.stopPropagation(); close(); } };
  window.addEventListener("keydown", onEsc, true);
  bClose.onclick = close;

  let rafId = 0;
  const tStart = performance.now();
  function loop() {
    if (!back.isConnected) { cancelAnimationFrame(rafId); return; }
    if (gl && texOrig) {
      const dpr = window.devicePixelRatio || 1;
      const w = Math.floor(glCanvas.clientWidth * dpr), h = Math.floor(glCanvas.clientHeight * dpr);
      if (glCanvas.width !== w || glCanvas.height !== h) { glCanvas.width = w; glCanvas.height = h; }
      gl.viewport(0, 0, w, h);
      gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, texOrig);
      gl.uniform1i(U.uA, 0);
      gl.uniform2f(U.uRes, w, h); gl.uniform3f(U.uCam, cam.yaw || 0, cam.pitch, cam.fov);
      gl.uniform1f(U.uTime, (performance.now() - tStart) / 1000);
      gl.uniform1f(U.uHighlight, hoverHighlight);
      if (mode === "seam") {
        const pano = toSourceCanvas(state);
        const sw = pano ? pano.width : 3200, sh = pano ? pano.height : 1600;
        const g = computeSeamGeom(prepNode, sw, sh, applyNode());
        gl.uniform1f(U.uIsSeam, 1); gl.uniform1f(U.uIsPole, 0);
        gl.uniform1f(U.uSw, sw); gl.uniform1f(U.uSh, sh);
        gl.uniform1f(U.uBw, g.bw); gl.uniform1f(U.uY0, g.y0); gl.uniform1f(U.uBh, g.bh);
        gl.uniform1f(U.uHalf, g.half); gl.uniform1f(U.uFeather, g.feather); gl.uniform1f(U.uVFeather, g.vfeather);
        gl.uniform1f(U.uCarvePx, g.carveOrigPx);
      } else if (mode === "pole") {
        gl.uniform1f(U.uIsSeam, 0); gl.uniform1f(U.uIsPole, 1);
        const p = computePoleGeom(prepNode, applyNode());
        gl.uniform1f(U.uIsUp, p.isUp ? 1 : 0); gl.uniform1f(U.uCoverDeg, p.aCover);
        gl.uniform1f(U.uFeatherDeg, p.aFeather); gl.uniform1f(U.uCarveDeg, p.carve);
        gl.uniform1f(U.uFovRad, Math.max(60, Math.min(140, 2 * (p.aCover + p.aFeather + 15))) * Math.PI / 180);
        gl.uniform1f(U.uPerspPx, Math.max(64, (Math.min(p.perspSize, (toSourceCanvas(state) ? toSourceCanvas(state).height : 1600)) / 32) * 32));
      } else {
        gl.uniform1f(U.uIsSeam, 0); gl.uniform1f(U.uIsPole, 0);
      }
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      back.dataset.cam = [cam.yaw || 0, cam.pitch, cam.fov].join(',');
      back.dataset.glw = glCanvas.width;
      back.dataset.glh = glCanvas.height;
    }
    rafId = requestAnimationFrame(loop);
  }

  (async () => {
    if (!state.img) { state.img = await loadImageAsync(findUpstreamSource(node)); state.srcCanvas = null; }
    uploadOrig();
    loop();
    setTimeout(uploadOrig, 1000);
  })();
}

setTimeout(() => { __panoHistoryCacheWarmed = true; __fetchComfyHistoryOutputs(true); }, 2500);

app.registerExtension({
  name: "PanoRepair.ColorsAndPreview",
  async nodeCreated(node) {
    const c = COLORS[node.comfyClass];
    if (c) { node.color = c[0]; node.bgcolor = c[1]; node.title_text_color = "#ffffff"; }
    if (!kindOfNode(node.comfyClass)) return;
    setTimeout(() => { try { mountPreview(node); } catch (err) { console.error("[PanoRepair preview]", err); } }, 150);
  },
});
