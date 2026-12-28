import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

// 自研 360° 全景查看器节点前端（替代第三方 PanoramaViewerNode）
// 支持：球面 WebGL 环视、修前/修后对比（叠化/分界擦除）、缺陷标记点（添加/跳转/光圈吸附/删除）、多视角批量截图与拼图导出

function findUpstreamImageNode(node, inputName, depth = 0, seen = new Set()) {
  if (!node || depth > 12 || seen.has(node.id)) return null;
  seen.add(node.id);
  let linkId = null;
  const direct = (node.inputs || []).find((i) => i.name === inputName && i.link != null);
  if (direct) linkId = direct.link;
  else {
    const firstImg = (node.inputs || []).find((i) => i.type === "IMAGE" && i.link != null);
    if (firstImg) linkId = firstImg.link;
  }
  if (linkId == null) return null;
  const link = app.graph.links[linkId];
  if (!link) return null;
  return app.graph.getNodeById(link.origin_id);
}

function urlFromLoadImage(src) {
  const w = (src.widgets || []).find((x) => x.name === "image");
  if (!w || !w.value || w.value === "None") return null;
  let filename = String(w.value), sub = "", type = "input";
  const m = filename.match(/^(.+?)\s*\[(input|output)\]$/);
  if (m) { filename = m[1]; type = m[2]; }
  if (filename.includes("/")) { sub = filename.slice(0, filename.lastIndexOf("/")); filename = filename.slice(filename.lastIndexOf("/") + 1); }
  return api.apiURL(`/view?filename=${encodeURIComponent(filename)}&subfolder=${encodeURIComponent(sub)}&type=${type}`);
}

// 按节点 id 记录本次执行产出的「全分辨率」图 URL，避免对比时一边用缩略图一边用原图。
const _foxViewerFullRes = new Map();
const _FOX_THUMB_RE = /fox_pano_viewer_\d+_\d+\.png/i;

function isThumbUrl(url) {
  return typeof url === "string" && _FOX_THUMB_RE.test(url);
}

function urlFromOutputImage(url) {
  if (!url) return null;
  let u = url;
  try {
    const q = new URL(u, location.href).searchParams;
    const filename = q.get("filename");
    const subfolder = q.get("subfolder") || "";
    const type = q.get("type") || "temp";
    if (filename && !isThumbUrl(u)) {
      return api.apiURL(`/view?filename=${encodeURIComponent(filename)}&subfolder=${encodeURIComponent(subfolder)}&type=${encodeURIComponent(type)}`);
    }
  } catch (e) {}
  return isThumbUrl(u) ? null : u;
}

function findFullResUrlForOrigin(originId) {
  const recorded = _foxViewerFullRes.get(String(originId));
  if (recorded && !isThumbUrl(recorded)) return recorded;
  if (app.graph && Array.isArray(app.graph._nodes)) {
    // 1) 直接消费该节点输出的 PreviewImage / SaveImage
    for (const n of app.graph._nodes) {
      if (!n || !n.imgs || !n.imgs.length || !n.imgs[0] || !n.imgs[0].src) continue;
      for (const inp of n.inputs || []) {
        if (inp.type !== "IMAGE" || inp.link == null) continue;
        const l = app.graph.links[inp.link];
        if (l && String(l.origin_id) === String(originId)) {
          const u = urlFromOutputImage(n.imgs[0].src);
          if (u) return u;
        }
      }
    }
    // 2) 节点本身直接渲染过（PreviewImage / SaveImage / LoadImage）
    const src = app.graph.getNodeById(Number(originId)) || app.graph.getNodeById(String(originId));
    if (src && src.imgs && src.imgs.length && src.imgs[0] && src.imgs[0].src) {
      const u = urlFromOutputImage(src.imgs[0].src);
      if (u) return u;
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

function resolveViewerGetSet(n) {
  if (!n) return null;
  const cls = (n.type || n.comfyClass) || "";
  if (cls !== "GetNode") return null;
  const widgets = n.widgets || [];
  const gName = (widgets.map((w) => w && w.value).find((v) => typeof v === "string" && v)) || "";
  if (!gName) return null;
  const g = app && app.graph;
  const all = (g && (Array.isArray(g._nodes) && g._nodes.length ? g._nodes : g.nodes)) || [];
  for (const s of all) {
    const sCls = (s && (s.type || s.comfyClass)) || "";
    if (sCls !== "SetNode") continue;
    const sw = s.widgets || [];
    const sName = (sw.map((w) => w && w.value).find((v) => typeof v === "string" && v)) || "";
    if (sName === gName) return s;
  }
  return null;
}

function vGetNodeById(id) {
  if (id == null || !app || !app.graph) return null;
  const g = app.graph;
  let n = (g.getNodeById && (g.getNodeById(id) || g.getNodeById(Number(id)))) || null;
  if (n) return n;
  const arr = Array.isArray(g._nodes) && g._nodes.length ? g._nodes : (g.nodes || []);
  for (const nd of arr) { if (nd && String(nd.id) === String(id)) return nd; }
  return null;
}

function vLinkOrigin(lid) {
  const L = app && app.graph && app.graph.links;
  if (!L || lid == null) return null;
  const l = L[lid] || (Object.values(L).find((x) => x && String(x.id) === String(lid)));
  if (!l) return null;
  return l.origin_id != null ? l.origin_id : (l._state && l._state.originNodeId);
}

function viewerDirectUrl(n) {
  if (!n) return null;
  const cls = (n.type || n.comfyClass) || "";
  // LoadImage -> direct input file
  if (cls === "LoadImage" || cls === "LoadImageOutput") {
    const w = (n.widgets || []).find((x) => x && x.name === "image" && x.value && x.value !== "None");
    if (w) {
      const val = w.value;
      let filename = val, sub = "", type = cls === "LoadImageOutput" ? "output" : "input";
      const m = val.match(/^(.+?)\s*\[(input|output)\]$/);
      if (m) { filename = m[1]; type = m[2]; }
      if (filename.includes("/")) { sub = filename.slice(0, filename.lastIndexOf("/")); filename = filename.slice(filename.lastIndexOf("/") + 1); }
      return api.apiURL(`/view?filename=${encodeURIComponent(filename)}&subfolder=${encodeURIComponent(sub)}&type=${type}&_cb=${Date.now()}`);
    }
  }
  // Pinia stores first (Job Session outputs in queue historyTasks / nodeOutput store)
  const piniaImgs = __piniaOutputsForNode(n.id);
  for (const arr of piniaImgs) { const u = __bestImageUrlFromList(arr); if (u) return u; }
  const hArr = __panoHistoryCache.byNode[String(n.id)] || __panoHistoryCache.byNode[n.id];
  if (hArr && hArr.length) { const u = __bestImageUrlFromList(hArr); if (u) return u; }
  // app.nodeOutputs
  try {
    const rec = app && app.nodeOutputs && (app.nodeOutputs[String(n.id)] || app.nodeOutputs[n.id]);
    const imgs = rec && (Array.isArray(rec) ? (rec[0] && rec[0].images) : rec.images);
    if (Array.isArray(imgs) && imgs.length) {
      let best = imgs[0];
      for (const im of imgs) {
        if (!im || !im.filename) continue;
        if (((im.metadata && im.metadata.width) || 0) > ((best.metadata && best.metadata.width) || 0)) best = im;
      }
      if (best && best.filename) {
        return api.apiURL(`/view?filename=${encodeURIComponent(best.filename)}&subfolder=${encodeURIComponent(best.subfolder || "")}&type=${encodeURIComponent(best.type || "output")}&_cb=${Date.now()}`);
      }
    }
  } catch (e) {}
  // node.images descriptors
  if (Array.isArray(n.images) && n.images.length && n.images[0].filename) {
    const d = n.images[0];
    return api.apiURL(`/view?filename=${encodeURIComponent(d.filename)}&subfolder=${encodeURIComponent(d.subfolder || "")}&type=${encodeURIComponent(d.type || "output")}&_cb=${Date.now()}`);
  }
  // Classic node.imgs
  if (Array.isArray(n.imgs) && n.imgs.length) {
    let best = null;
    for (const im of n.imgs) if (im && im.src && (!best || (im.naturalWidth || 0) > (best.naturalWidth || 0))) best = im;
    if (best) return best.src;
  }
  return null;
}

function vInputUpstreams(n) {
  const out = [];
  const ins = n && n.inputs ? (Array.isArray(n.inputs) ? n.inputs : Object.values(n.inputs)) : [];
  for (const inp of ins) {
    if (!inp || inp.link == null || inp.link === 0) continue;
    if (["INT", "FLOAT", "STRING", "BOOLEAN"].includes(inp.type)) continue;
    const id = vLinkOrigin(inp.link);
    const src = vGetNodeById(id);
    if (src) out.push(src);
  }
  return out;
}

function getUpstreamImages(node, inputName = "images") {
  const targetInput = inputName || "images";
  // Find direct input node linked to targetInput slot on the viewer (or on its upstream switch chain)
  const ins = node.inputs ? (Array.isArray(node.inputs) ? node.inputs : Object.values(node.inputs)) : [];
  let firstSlot = ins.find((i) => i && i.name === targetInput && i.link != null);
  if (!firstSlot && targetInput === "before_images") return null; // never show after image as before image unless fallback needed
  if (!firstSlot) firstSlot = ins.find((i) => i && i.link != null);

  const visited = new Set();
  function walk(n, depth, preferLoadImage) {
    if (!n || depth > 24) return null;
    const key = String(n.id);
    if (visited.has(key)) return null;
    visited.add(key);
    const cls = (n.type || n.comfyClass) || "";
    if (cls === "LoadImage") {
      const u = viewerDirectUrl(n);
      if (u) return u;
    }
    if (cls === "GetNode") {
      const s = resolveViewerGetSet(n);
      if (s) { const u = walk(s, depth + 1, preferLoadImage); if (u) return u; }
    }
    // Prefer direct executed output on upstream nodes (this is where our PanoRepair ui outputs / SaveImage / PreviewImage live!)
    const u = viewerDirectUrl(n);
    if (u) return u;
    // Walk up inputs: for before_images prefer panorama_image (original pano) over edited_image
    const ups = vInputUpstreams(n).sort((a, b) => 0);
    for (const up of ups) {
      const u2 = walk(up, depth + 1, preferLoadImage);
      if (u2) return u2;
    }
    return null;
  }

  // Walk from viewer itself so if viewer itself already ran and saved app.nodeOutputs[viewer.id], that's the exact output image!
  const directSelf = viewerDirectUrl(node);
  const fromChain = firstSlot ? (() => {
    const id = vLinkOrigin(firstSlot.link);
    return walk(vGetNodeById(id), 0, targetInput === "before_images");
  })() : null;

  if (fromChain) return fromChain;
  if (directSelf) return directSelf;
  // Last fallback for before_images when before slot isn't connected: walk panorama_image upstream
  if (targetInput === "before_images") {
    for (const up of vInputUpstreams(node)) {
      if (prIsLoad(up)) return viewerDirectUrl(up);
    }
  }
  return null;
}

function prIsLoad(n) { return ((n && (n.type || n.comfyClass)) || "") === "LoadImage"; }

function loadImg(url) {
  return new Promise((res) => {
    if (!url) return res(null);
    const im = new Image(); im.crossOrigin = "anonymous";
    im.onload = () => res(im); im.onerror = () => res(null);
    im.src = url;
  });
}

function injectViewerStyles() {
  if (document.getElementById("fox-pano-viewer-styles")) return;
  const st = document.createElement("style");
  st.id = "fox-pano-viewer-styles";
  st.textContent = `
    .fpv-overlay { position:fixed; inset:0; background:#0b0e13; z-index:9999; display:flex; flex-direction:column; font-family:"Microsoft YaHei",sans-serif; color:#e8eef7; }
    .fpv-top { display:flex; align-items:center; gap:8px; padding:10px 14px; background:#151b25; border-bottom:1px solid #2a3748; flex-wrap:wrap; }
    .fpv-btn { background:#253244; color:#e0ebf8; border:1px solid #425874; border-radius:6px; padding:6px 11px; font-size:13px; cursor:pointer; }
    .fpv-btn:hover { background:#31445f; }
    .fpv-btn.active { background:#245c57; border-color:#62c5b8; color:#fff; }
    .fpv-body { flex:1; display:flex; min-height:0; }
    .fpv-stage { flex:1; position:relative; background:#000; overflow:hidden; }
    .fpv-canvas { width:100%; height:100%; display:block; cursor:grab; touch-action:none; }
    .fpv-mark-layer { position:absolute; inset:0; pointer-events:none; overflow:hidden; }
    .fpv-marker { position:absolute; transform:translate(-50%,-50%); border-radius:50%; display:flex; align-items:center; justify-content:center; pointer-events:auto; cursor:pointer; transition:transform .12s; }
    .fpv-side { width:330px; flex:0 0 330px; background:#141b26; border-left:1px solid #283546; display:flex; flex-direction:column; overflow-y:auto; }
    .fpv-sec { padding:12px 12px 10px; border-bottom:1px solid #263243; }
    .fpv-sec h4 { margin:0 0 8px; font-size:14px; color:#8ee3d4; }
    .fpv-mitem { background:#1d2735; border:1px solid #314055; border-radius:6px; padding:7px 9px; margin-bottom:6px; cursor:pointer; }
    .fpv-mitem:hover { border-color:#63bdb2; }
    .fpv-mitem .row { display:flex; align-items:center; gap:6px; }
    .fpv-mitem .title { flex:1; font-size:13px; color:#e8eef7; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .fpv-mitem .meta { font-size:11px; color:#8fa4bf; margin-top:3px; }
    .fpv-mini-btn { background:#2b394d; border:1px solid #435874; color:#d8e4f4; border-radius:4px; padding:2px 6px; font-size:11px; cursor:pointer; }
    .fpv-mini-btn.danger { color:#ff9e9e; border-color:#7a4444; }
    .fpv-input { background:#10161f; border:1px solid #35465c; color:#e5eefb; border-radius:5px; padding:6px 8px; width:100%; box-sizing:border-box; font-size:12px; margin-top:6px; }
    .fpv-hud { position:absolute; left:14px; bottom:14px; background:rgba(15,20,28,0.85); border:1px solid #334154; border-radius:8px; padding:8px 12px; font-size:12px; color:#c7d5e8; pointer-events:none; }
    .fpv-toast { position:absolute; top:14px; left:50%; transform:translateX(-50%); background:rgba(30,90,80,0.95); color:#fff; padding:8px 16px; border-radius:8px; font-size:13px; z-index:10; display:none; }
  `;
  document.head.appendChild(st);
}

const D2R = Math.PI / 180;

// 创建 WebGL 球面渲染器（支持双图修前/修后对比）
function createSphereRenderer(canvas) {
  const gl = canvas.getContext("webgl", { antialias: true, preserveDrawingBuffer: true });
  if (!gl) return null;
  const VS = "attribute vec2 p; varying vec2 vUV; void main(){vUV=p*0.5+0.5; gl_Position=vec4(p,0.0,1.0);}";
  const FS = `precision highp float; varying vec2 vUV; uniform sampler2D uA; uniform sampler2D uB;
    uniform float uMix; uniform float uHasB; uniform float uMode; uniform float uSplit; uniform vec2 uRes; uniform vec3 uCam;
    void main(){
      float aspect=uRes.x/uRes.y; vec2 ndc=vUV*2.0-1.0; float t=tan(uCam.z*0.5);
      vec3 r=normalize(vec3(ndc.x*t*aspect, ndc.y*t, -1.0));
      float cp=cos(uCam.y), sp=sin(uCam.y); r=vec3(r.x, r.y*cp-r.z*sp, r.y*sp+r.z*cp);
      float cy=cos(uCam.x), sy=sin(uCam.x); r=vec3(r.x*cy+r.z*sy, r.y, -r.x*sy+r.z*cy);
      float u=0.5+atan(r.x,-r.z)/6.28318530718; float v=0.5-asin(clamp(r.y,-1.0,1.0))/3.14159265359;
      vec3 a=texture2D(uA, vec2(u,v)).rgb; vec3 c=a;
      if(uHasB>0.5){
        vec3 b=texture2D(uB, vec2(u,v)).rgb;
        c = uMode>0.5 ? (vUV.x<uMix ? a : b) : mix(b,a,uMix);
        if(uMode>0.5 && abs(vUV.x-uMix)<(2.0/uRes.x)) c=vec3(1.0);
      }
      gl_FragColor=vec4(c,1.0);
    }`;
  function sh(t, src) { const s = gl.createShader(t); gl.shaderSource(s, src); gl.compileShader(s); return s; }
  const prog = gl.createProgram();
  gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
  gl.linkProgram(prog); gl.useProgram(prog);
  const buf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const pLoc = gl.getAttribLocation(prog, "p"); gl.enableVertexAttribArray(pLoc); gl.vertexAttribPointer(pLoc, 2, gl.FLOAT, false, 0, 0);
  const U = {};
  for (const k of ["uA", "uB", "uMix", "uHasB", "uMode", "uSplit", "uRes", "uCam"]) U[k] = gl.getUniformLocation(prog, k);

  const state = { gl, prog, U, texA: null, texB: null, urlA: null, urlB: null };

  state.loadTex = (url) => new Promise((resolve, reject) => {
    const img = new Image(); img.crossOrigin = "anonymous";
    img.onload = () => {
      const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, img);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      resolve(t);
    };
    img.onerror = reject;
    img.src = url;
  });

  state.render = (cam, mixVal, hasB, modeVal, splitVal) => {
    if (!state.texA) return;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.floor(canvas.clientWidth * dpr), h = Math.floor(canvas.clientHeight * dpr);
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, state.texA);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, state.texB || state.texA);
    gl.uniform2f(U.uRes, w, h); gl.uniform3f(U.uCam, cam.yaw, cam.pitch, cam.fov);
    gl.uniform1f(U.uMix, mixVal); gl.uniform1f(U.uHasB, (hasB && state.texB) ? 1 : 0);
    gl.uniform1f(U.uMode, modeVal); gl.uniform1f(U.uSplit, splitVal);
    gl.uniform1i(U.uA, 0); gl.uniform1i(U.uB, 1);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  };
  return state;
}

// 屏幕点 -> 球面 yaw/pitch（弧度），与着色器投影互逆
function screenToYawPitch(px, py, w, h, cam) {
  const aspect = w / h;
  const ndcX = (px / w) * 2 - 1, ndcY = (1 - py / h) * 2 - 1;
  const t = Math.tan(cam.fov * 0.5);
  let rx = ndcX * t * aspect, ry = ndcY * t, rz = -1;
  const len = Math.sqrt(rx * rx + ry * ry + rz * rz); rx /= len; ry /= len; rz /= len;
  const cp = Math.cos(cam.pitch), sp = Math.sin(cam.pitch);
  let y1 = ry * cp - rz * sp, z1 = ry * sp + rz * cp, x1 = rx;
  const cy = Math.cos(cam.yaw), sy = Math.sin(cam.yaw);
  const x2 = x1 * cy + z1 * sy, z2 = -x1 * sy + z1 * cy;
  const u = 0.5 + Math.atan2(x2, -z2) / (2 * Math.PI);
  const lat = Math.asin(Math.max(-1, Math.min(1, y1)));
  return { yaw: u * 2 * Math.PI - Math.PI, pitch: lat };
}

// 球面 yaw/pitch -> 屏幕像素位置（用于缺陷标记投影）
function yawPitchToScreen(yawRad, pitchRad, w, h, cam) {
  // Convert from equirect u/v back to direction r0
  // In shader: u = 0.5 + atan2(r.x, -r.z)/(2pi), v = 0.5 - asin(r.y)/pi
  // So r.z = -cos(lon)*cos(lat), r.x = sin(lon)*cos(lat), r.y = sin(lat) where lon = (u-0.5)*2pi = yawRad
  const lon = yawRad, lat = pitchRad;
  let x = Math.sin(lon) * Math.cos(lat), y = Math.sin(lat), z = -Math.cos(lon) * Math.cos(lat);
  // inverse pitch (Rx^-1): Ry? in shader r1 = (x, y*cp - z*sp, y*sp + z*cp), so inverse is y0 = y1*cp + z1*sp, z0 = -y1*sp + z1*cp
  const cp = Math.cos(cam.pitch), sp = Math.sin(cam.pitch);
  const y0 = y * cp + z * sp, z0 = -y * sp + z * cp, x0 = x;
  // inverse yaw: x_cam = x0*cy - z0*sy, z_cam = x0*sy + z0*cy
  const cy = Math.cos(cam.yaw), sy = Math.sin(cam.yaw);
  const xc = x0 * cy - z0 * sy, zc = x0 * sy + z0 * cy, yc = y0;
  if (zc >= -0.01) return { visible: false, x: 0, y: 0 };
  const aspect = w / h;
  const t = Math.tan(cam.fov * 0.5);
  const ndcX = (xc / (-zc)) / (t * aspect);
  const ndcY = (yc / (-zc)) / t;
  return { visible: true, x: (ndcX + 1) * 0.5 * w, y: (1 - ndcY) * 0.5 * h };
}

async function openFoxViewer(node) {
  injectViewerStyles();
  const key = `node_${node.id}`;

  const overlay = document.createElement("div"); overlay.className = "fpv-overlay";
  const top = document.createElement("div"); top.className = "fpv-top";
  const bA = document.createElement("button"); bA.className = "fpv-btn"; bA.textContent = "原图 (1)"; bA.title = "显示修前原图（快捷键 1）";
  const bBefore = document.createElement("button"); bBefore.className = "fpv-btn active"; bBefore.textContent = "修后 (2)"; bBefore.title = "显示修后图片（快捷键 2）";
  bBefore.classList.remove("active"); bA.classList.remove("active"); bBefore.classList.add("active");
  const bMix = document.createElement("button"); bMix.className = "fpv-btn"; bMix.textContent = "叠化对比";
  const bWipe = document.createElement("button"); bWipe.className = "fpv-btn"; bWipe.textContent = "分界擦除";
  const mixRange = document.createElement("input"); mixRange.type = "range"; mixRange.min = 0; mixRange.max = 100; mixRange.value = 100; mixRange.title = "修后比例（0% = 全原图，100% = 全修后）";

  const bSeam = document.createElement("button"); bSeam.className = "fpv-btn"; bSeam.textContent = "接缝视角";
  const bZen = document.createElement("button"); bZen.className = "fpv-btn"; bZen.textContent = "天顶";
  const bNad = document.createElement("button"); bNad.className = "fpv-btn"; bNad.textContent = "天底";
  const bFront = document.createElement("button"); bFront.className = "fpv-btn"; bFront.textContent = "正前";
  const bClose = document.createElement("button"); bClose.className = "fpv-btn"; bClose.textContent = "关闭 (Esc)"; bClose.style.marginLeft = "auto";

  const bAddMark = document.createElement("button"); bAddMark.className = "fpv-btn"; bAddMark.textContent = "＋ 标记当前中心";
  const bAutoMarks = document.createElement("button"); bAutoMarks.className = "fpv-btn"; bAutoMarks.textContent = "一键 4 个标准检查点";
  const bSnapCur = document.createElement("button"); bSnapCur.className = "fpv-btn"; bSnapCur.textContent = "📸 截图当前视角";
  const bBatch = document.createElement("button"); bBatch.className = "fpv-btn"; bBatch.textContent = "⚡ 批量截全部标记+拼图";

  top.append(bA, bBefore, bMix, bWipe, mixRange, bSeam, bZen, bNad, bFront, bAddMark, bAutoMarks, bSnapCur, bBatch, bClose);

  const body = document.createElement("div"); body.className = "fpv-body";
  const stage = document.createElement("div"); stage.className = "fpv-stage";
  const canvas = document.createElement("canvas"); canvas.className = "fpv-canvas";
  const markLayer = document.createElement("div"); markLayer.className = "fpv-mark-layer";
  const hud = document.createElement("div"); hud.className = "fpv-hud";
  const toast = document.createElement("div"); toast.className = "fpv-toast";
  stage.append(canvas, markLayer, hud, toast);

  const side = document.createElement("div"); side.className = "fpv-side";
  side.innerHTML = `
    <div class="fpv-sec">
      <h4>缺陷标记点</h4>
      <div style="font-size:12px;color:#9fb2c8;line-height:1.6">双击球面任意位置即可加标记；点击标记可跳转（靠近会自动吸附对准）。勾选「入清单」的标记会参与批量截图。</div>
      <div id="fpv-mark-list" style="margin-top:8px;"></div>
    </div>
    <div class="fpv-sec">
      <h4>批量截图与拼图导出</h4>
      <div style="font-size:12px;color:#9fb2c8;">在右侧列表勾选标记的「入清单」，或点「截图当前视角」手动加入。导出时自动按当前 FOV 逐个截取并拼成「左修前｜右修后」对比大图保存到硬盘。</div>
      <input class="fpv-input" id="fpv-save-folder" placeholder="保存目录（留空存 output/fox_pano_shots/）">
      <input class="fpv-input" id="fpv-prefix" placeholder="文件前缀" value="对比">
      <input class="fpv-input" id="fpv-fov" type="number" value="85" min="20" max="120" title="截图视场角 FOV"> 
      <button class="fpv-btn" id="fpv-export-btn" style="margin-top:10px;width:100%;background:#245c57;border-color:#5eb5a8;">导出清单全部截图 + 对比大图</button>
      <div id="fpv-export-result" style="font-size:12px;color:#8fe3d5;margin-top:8px;word-break:break-all;"></div>
    </div>
  `;
  body.append(stage, side);
  overlay.append(top, body);
  document.body.appendChild(overlay);

  const showToast = (msg) => {
    toast.textContent = msg; toast.style.display = "block";
    clearTimeout(showToast._t); showToast._t = setTimeout(() => { toast.style.display = "none"; }, 3200);
  };

  const store = await fetch(api.apiURL("/fox_pano/store?key=" + encodeURIComponent(key))).then((r) => r.json()).catch(() => ({ data: null }));
  const saved = (store && store.data) || {};
  const markers = Array.isArray(saved.markers) ? saved.markers : [
    { name: "接缝中心", yaw: 180, pitch: 0, fov: 90, inBatch: true },
    { name: "天顶", yaw: 0, pitch: 80, fov: 95, inBatch: true },
    { name: "天底", yaw: 0, pitch: -80, fov: 95, inBatch: true },
    { name: "正前方", yaw: 0, pitch: 0, fov: 90, inBatch: true },
  ];
  const manualShots = [];

  const saveStore = () => {
    fetch(api.apiURL("/fox_pano/store"), {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key, data: { markers } }),
    }).catch(() => {});
  };

  const renderer = createSphereRenderer(canvas);
  const cam = { yaw: 0, pitch: 0, fov: 90 * D2R };
  let viewMode = 0; // 0=修后, 1=修前, 2=叠化, 3=分界擦除
  let hasBefore = false;

  // Load images from upstream nodes. Both before/after must use full-res sources,
  // never the 1280x640 viewer thumbnail; otherwise one side looks blurry.
  const afterUrl = getUpstreamImages(node, "images");
  const beforeUrl = getUpstreamImages(node, "before_images");
  async function loadImages() {
    const uA = getUpstreamImages(node, "images") || afterUrl;
    const uB = getUpstreamImages(node, "before_images") || beforeUrl;
    if (!renderer) { hud.textContent = "WebGL 不可用"; return; }
    if (uA && renderer.urlA !== uA) {
      renderer.texA = await renderer.loadTex(uA); renderer.urlA = uA;
    }
    if (uB && renderer.urlB !== uB) {
      renderer.texB = await renderer.loadTex(uB); renderer.urlB = uB; hasBefore = true;
    } else if (!uB) { hasBefore = false; }
    bA.disabled = !hasBefore; bMix.disabled = !hasBefore; bWipe.disabled = !hasBefore;
    if (!hasBefore) { bA.style.opacity = "0.45"; bMix.style.opacity = "0.45"; bWipe.style.opacity = "0.45"; }
    else { bA.style.opacity = "1"; bMix.style.opacity = "1"; bWipe.style.opacity = "1"; }
  }
  try { await __fetchComfyHistoryOutputs(true); } catch (e) {}
  await loadImages();
  const reloadTimer = setInterval(async () => {
    if (!overlay.isConnected) { clearInterval(reloadTimer); return; }
    try { await __fetchComfyHistoryOutputs(true); await loadImages(); } catch (e) {}
  }, 4000);

  const syncModeBtns = () => {
    bBefore.classList.toggle("active", viewMode === 0);
    bA.classList.toggle("active", viewMode === 1);
    bMix.classList.toggle("active", viewMode === 2);
    bWipe.classList.toggle("active", viewMode === 3);
  };
  bBefore.onclick = () => { viewMode = 0; syncModeBtns(); };
  bA.onclick = () => { viewMode = 1; syncModeBtns(); };
  bMix.onclick = () => { viewMode = 2; mixRange.value = 50; syncModeBtns(); };
  bWipe.onclick = () => { viewMode = 3; mixRange.value = 50; syncModeBtns(); };
  mixRange.oninput = () => {
    if (viewMode !== 2 && viewMode !== 3) { viewMode = 2; syncModeBtns(); }
  };

  const jump = (yawDeg, pitchDeg, fovDeg) => {
    cam.yaw = (yawDeg || 0) * D2R; cam.pitch = (pitchDeg || 0) * D2R; cam.fov = (fovDeg || 90) * D2R;
  };
  bSeam.onclick = () => jump(180, 0, 90);
  bZen.onclick = () => jump(0, 80, 95);
  bNad.onclick = () => jump(0, -80, 95);
  bFront.onclick = () => jump(0, 0, 90);

  // Drag & zoom
  let drag = null;
  canvas.addEventListener("pointerdown", (e) => {
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
    canvas.setPointerCapture(e.pointerId); canvas.style.cursor = "grabbing";
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!drag || drag.id !== e.pointerId) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (Math.hypot(dx, dy) > 2) drag.moved = true;
    const s = cam.fov / Math.max(1, canvas.clientHeight);
    // 与上下方向一致：画面跟着鼠标“抓”走（向右拖=视角向左转）
    cam.yaw += dx * s; cam.pitch += dy * s;
    cam.pitch = Math.max(-88 * D2R, Math.min(88 * D2R, cam.pitch));
    drag.x = e.clientX; drag.y = e.clientY;
  });
  const endDrag = () => { drag = null; canvas.style.cursor = "grab"; };
  canvas.addEventListener("pointerup", endDrag);
  canvas.addEventListener("pointercancel", endDrag);
  canvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    cam.fov *= Math.exp(e.deltaY * 0.0012);
    cam.fov = Math.max(15 * D2R, Math.min(120 * D2R, cam.fov));
  }, { passive: false });

  // Double-click to add marker at clicked point on sphere
  canvas.addEventListener("dblclick", (e) => {
    const r = canvas.getBoundingClientRect();
    const p = screenToYawPitch(e.clientX - r.left, e.clientY - r.top, r.width, r.height, cam);
    const yawDeg = Math.round((((p.yaw / D2R) + 180) % 360 + 360) % 360 - 180);
    const pitchDeg = Math.round(p.pitch / D2R);
    const name = window.prompt("标记名称（例如：左接缝错位 / 天顶灯架扭曲）", `缺陷 ${markers.length + 1}`);
    if (!name) return;
    markers.push({ name, yaw: yawDeg, pitch: pitchDeg, fov: Math.round(cam.fov / D2R), inBatch: true });
    saveStore(); renderMarkerList();
    showToast(`已添加标记「${name}」`);
  });

  bAddMark.onclick = () => {
    const yawDeg = Math.round((((cam.yaw / D2R) + 180) % 360 + 360) % 360 - 180);
    const pitchDeg = Math.round(cam.pitch / D2R);
    const name = window.prompt("标记名称", `缺陷 ${markers.length + 1}`);
    if (!name) return;
    markers.push({ name, yaw: yawDeg, pitch: pitchDeg, fov: Math.round(cam.fov / D2R), inBatch: true });
    saveStore(); renderMarkerList();
  };
  bAutoMarks.onclick = () => {
    markers.length = 0;
    markers.push(
      { name: "接缝视角", yaw: 180, pitch: 0, fov: 90, inBatch: true },
      { name: "天顶仰视", yaw: 0, pitch: 80, fov: 95, inBatch: true },
      { name: "天底俯视", yaw: 0, pitch: -80, fov: 95, inBatch: true },
      { name: "正前方", yaw: 0, pitch: 0, fov: 90, inBatch: true },
    );
    saveStore(); renderMarkerList();
  };

  const listEl = side.querySelector("#fpv-mark-list");
  function renderMarkerList() {
    listEl.innerHTML = "";
    markers.forEach((m, idx) => {
      const div = document.createElement("div"); div.className = "fpv-mitem";
      const row = document.createElement("div"); row.className = "row";
      const title = document.createElement("span"); title.className = "title"; title.textContent = m.name; title.title = m.name;
      const cb = document.createElement("input"); cb.type = "checkbox"; cb.checked = !!m.inBatch; cb.title = "加入批量截图清单";
      cb.onchange = (e) => { e.stopPropagation(); m.inBatch = cb.checked; saveStore(); };
      const bGo = document.createElement("button"); bGo.className = "fpv-mini-btn"; bGo.textContent = "跳转";
      bGo.onclick = (e) => { e.stopPropagation(); jump(m.yaw, m.pitch, m.fov || 85); };
      const bDel = document.createElement("button"); bDel.className = "fpv-mini-btn danger"; bDel.textContent = "删";
      bDel.onclick = (e) => { e.stopPropagation(); markers.splice(idx, 1); saveStore(); renderMarkerList(); };
      row.append(title, cb, bGo, bDel);
      const meta = document.createElement("div"); meta.className = "meta";
      meta.textContent = `yaw ${m.yaw}° · pitch ${m.pitch}° · FOV ${m.fov || 85}°`;
      div.append(row, meta);
      div.onclick = () => jump(m.yaw, m.pitch, m.fov || 85);
      listEl.appendChild(div);
    });
  }
  renderMarkerList();

  // Auto-refresh images when upstream nodes finish execution
  const onExec = () => {
    // 记录所有节点刚执行出的全分辨率图片，供查看器按上游节点 id 精确取图。
    if (app.graph && Array.isArray(app.graph._nodes)) {
      for (const n of app.graph._nodes) {
        if (n && n.imgs && n.imgs.length && n.imgs[0] && n.imgs[0].src) {
          const u = urlFromOutputImage(n.imgs[0].src);
          if (u) _foxViewerFullRes.set(String(n.id), u);
        }
      }
    }
    loadImages().catch(() => {});
  };
  api.addEventListener("executed", onExec);
  const origCloseForListener = null;

  // Render markers on sphere overlay + snap when close (like software)
  function updateMarkers() {
    markLayer.innerHTML = "";
    const w = canvas.clientWidth, h = canvas.clientHeight;
    for (let i = 0; i < markers.length; i++) {
      const m = markers[i];
      const yawRad = m.yaw * D2R, pitchRad = m.pitch * D2R;
      const s = yawPitchToScreen(yawRad, pitchRad, w, h, cam);
      if (!s.visible) continue;
      const dy = yawRad - cam.yaw, dp = pitchRad - cam.pitch;
      const angular = Math.hypot(dy * Math.cos(cam.pitch), dp) / D2R;
      if (angular > 42) continue;
      const near = angular < 9;
      const el = document.createElement("div");
      el.className = "fpv-marker";
      el.style.cssText = `left:${s.x}px;top:${s.y}px;width:${near ? 96 : 74}px;height:${near ? 96 : 74}px;border:${near ? 4 : 2}px solid ${near ? "#ff4242" : "#ff9f43"};box-shadow:0 0 ${near ? 26 : 12}px ${near ? "#ff3b3bcc" : "#ff9f4388"};background:rgba(255,80,60,${near ? 0.16 : 0.08});`;
      el.title = m.name;
      el.onclick = (e) => { e.stopPropagation(); jump(m.yaw, m.pitch, m.fov || 85); };
      markLayer.appendChild(el);
      const tag = document.createElement("div");
      tag.textContent = m.name;
      tag.style.cssText = `position:absolute;left:${s.x}px;top:${s.y - 54}px;transform:translateX(-50%);background:rgba(20,25,35,0.88);border:1px solid ${near ? "#ff5b5b" : "#5b6b80"};color:${near ? "#ffd0d0" : "#d6e4f5"};font-size:12px;padding:2px 8px;border-radius:4px;white-space:nowrap;pointer-events:none;`;
      markLayer.appendChild(tag);
    }
  }

  // Snap gently when user releases mouse near a marker
  let animId = 0;
  function loop() {
    if (!overlay.isConnected) { cancelAnimationFrame(animId); return; }
    if (!drag && markers.length) {
      let best = null, bestA = 999;
      for (const m of markers) {
        let dy = (m.yaw * D2R) - cam.yaw;
        while (dy > Math.PI) dy -= 2 * Math.PI;
        while (dy < -Math.PI) dy += 2 * Math.PI;
        const dp = (m.pitch * D2R) - cam.pitch;
        const ang = Math.hypot(dy * Math.cos(cam.pitch), dp) / D2R;
        if (ang < bestA) { bestA = ang; best = { dy, dp }; }
      }
      if (best && bestA < 5.5) {
        cam.yaw += best.dy * 0.22; cam.pitch += best.dp * 0.22;
      }
    }

    // Render frame — single clean path:
    // viewMode 0 = 修后 (a), viewMode 1 = 原图 (b), viewMode 2 = 叠化 (0%原图..100%修后), viewMode 3 = 分界擦除 (uMix controls 修后占比)
    const uMixVal = viewMode === 1 ? 0.0 : (viewMode === 0 ? 1.0 : (+mixRange.value / 100));
    const useB = hasBefore && (viewMode === 1 || viewMode === 2 || viewMode === 3);
    const uModeVal = viewMode === 3 ? 1 : 0;
    if (renderer) renderer.render(cam, uMixVal, useB, uModeVal, uMixVal);

    const deg = (((cam.yaw / D2R) + 180) % 360 + 360) % 360 - 180;
    hud.textContent = `yaw ${deg.toFixed(0)}° · pitch ${(cam.pitch / D2R).toFixed(0)}° · FOV ${(cam.fov / D2R).toFixed(0)}° ｜ 双击加标记 · 拖动环视 · 滚轮缩放`;
    updateMarkers();
    animId = requestAnimationFrame(loop);
  }
  animId = requestAnimationFrame(loop);

  // Capture one screenshot of current canvas at specified yaw/pitch/fov
  function captureAt(yawDeg, pitchDeg, fovDeg) {
    const camSave = { yaw: cam.yaw, pitch: cam.pitch, fov: cam.fov };
    const camShot = { yaw: yawDeg * D2R, pitch: pitchDeg * D2R, fov: (fovDeg || 85) * D2R };
    // Render "修后" (A) and "修前" (B) offscreen via same canvas with preserveDrawingBuffer
    const gl = renderer.gl;
    const renderOne = (which) => {
      if (which === "after") renderer.render(camShot, 0, false, 0, 0);
      else renderer.render(camShot, 1, hasBefore, 0, 1);
      const tmp = document.createElement("canvas"); tmp.width = 1280; tmp.height = Math.round(1280 * (gl.drawingBufferHeight / gl.drawingBufferWidth));
      // Use native aspect or force 16:9? Keep canvas ratio or fixed 16:9:
      const ratio = 9 / 16;
      tmp.width = 1280; tmp.height = 720;
      // Need viewport set to 16:9 in temp to avoid aspect distortion; instead draw canvas stretched to 16:9 which is slight if window aspect differs.
      // Better: temporarily resize drawing buffer to 1280x720, render, then read!
      return null;
    };
    // Clean implementation: resize drawing buffer to 1280x720 for exact 16:9 perspective captures
    const savedW = canvas.width, savedH = canvas.height;
    canvas.width = 1280; canvas.height = 720;
    renderer.render(camShot, 0, false, 0, 0);
    const afterData = canvas.toDataURL("image/png");
    let beforeData = null;
    if (hasBefore && renderer.texB) {
      renderer.render(camShot, 1, true, 0, 1);
      beforeData = canvas.toDataURL("image/png");
    }
    canvas.width = savedW; canvas.height = savedH;
    cam.yaw = camSave.yaw; cam.pitch = camSave.pitch; cam.fov = camSave.fov;
    renderer.render(cam, 0, false, 0, 0);
    return { after: afterData, before: beforeData };
  }

  bSnapCur.onclick = () => {
    const deg = (((cam.yaw / D2R) + 180) % 360 + 360) % 360 - 180;
    const name = window.prompt("这张截图的名字", `自定义视角_${manualShots.length + 1}`);
    if (!name) return;
    manualShots.push({ name, yaw: Math.round(deg * 10) / 10, pitch: Math.round(cam.pitch / D2R * 10) / 10, fov: Math.round(cam.fov / D2R) });
    showToast(`已加入截图清单「${name}」（当前清单共 ${manualShots.length + markers.filter((m) => m.inBatch).length} 项）`);
  };

  async function exportBatch(fromBatchBtn) {
    const fovOverride = parseInt(side.querySelector("#fpv-fov").value, 10) || 85;
    const folder = side.querySelector("#fpv-save-folder").value.trim();
    const prefix = side.querySelector("#fpv-prefix").value.trim() || "对比";
    const items = [];
    for (const m of markers) if (m.inBatch) items.push({ label: m.name, yaw: m.yaw, pitch: m.pitch, fov: fromBatchBtn ? (m.fov || fovOverride) : fovOverride });
    for (const s of manualShots) items.push({ label: s.name, yaw: s.yaw, pitch: s.pitch, fov: s.fov || fovOverride });
    if (!items.length) { showToast("清单为空：请勾选标记的「入清单」或点击「截图当前视角」"); return; }
    showToast(`正在截取 ${items.length} 个视角…`);
    const pairs = items.map((it) => ({ label: it.label, ...captureAt(it.yaw, it.pitch, it.fov) }));
    try {
      const res = await fetch(api.apiURL("/fox_pano/save_shots"), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ folder, prefix, pairs }),
      }).then((r) => r.json());
      const outEl = side.querySelector("#fpv-export-result");
      if (res.ok) {
        outEl.textContent = `✓ 已保存 ${res.count} 组截图与对比汇总大图到：${res.folder}`;
        showToast(`导出成功！对比大图已保存（共 ${res.count} 组）`);
      } else {
        outEl.textContent = "导出失败：" + (res.error || "未知错误");
        showToast("导出失败：" + (res.error || ""));
      }
    } catch (err) {
      showToast("导出请求异常：" + err.message);
    }
  }
  bBatch.onclick = () => exportBatch(true);
  side.querySelector("#fpv-export-btn").onclick = () => exportBatch(false);

  const close = () => {
    cancelAnimationFrame(animId);
    window.removeEventListener("keydown", onKey, true);
    overlay.remove();
    api.removeEventListener("executed", onExec);
  };
  const onKey = (e) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); }
    if (e.code === "Digit1") { viewMode = 1; syncModeBtns(); }     if (e.code === "Digit2") { viewMode = 0; syncModeBtns(); }     if (e.code === "Space") { e.preventDefault(); viewMode = viewMode === 0 ? 1 : 0; syncModeBtns(); }
  };
  window.addEventListener("keydown", onKey, true);
  bClose.onclick = close;
}

app.registerExtension({
  name: "FoxPanoRepair.Viewer",
  async nodeCreated(node) {
    if (node.comfyClass !== "FoxPanoramaViewer") return;
    setTimeout(() => {
      node.color = "#2d4a5e"; node.bgcolor = "#172936";
      const b = node.addWidget("button", "🔭 打开 360° 查看器（缺陷标记·修前修后对比·批量截图）", "", () => openFoxViewer(node));
      b.serialize = false;
      // Auto-open small inline preview if images arrive via node execution
      node.setSize?.([Math.max(node.size[0], 420), Math.max(node.size[1], 420)]);
    }, 120);
  },
  beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData.name !== "FoxPanoramaViewer") return;
    // Attach images from ui output onto node.imgs so standard LiteGraph thumbnail drawing works
    const origOnExecuted = nodeType.prototype.onExecuted;
    nodeType.prototype.onExecuted = function (message) {
      if (origOnExecuted) origOnExecuted.apply(this, arguments);
      const imgs = message && Array.isArray(message.images) ? message.images : [];
      if (imgs.length) {
        this.imgs = imgs.map((img) => {
      const q = new URLSearchParams({
        filename: img.filename || "",
        subfolder: img.subfolder || "",
        type: img.type || "temp",
      });
      const src = api.apiURL("/view?" + q.toString());
      const link = this.inputs?.find((i) => i.name === "images" && i.link != null);
      if (link && app.graph?.links) {
        const l = app.graph.links[link.link];
        if (l) _foxViewerFullRes.set(String(l.origin_id), src);
      }
      return { src, filename: img.filename, subfolder: img.subfolder, type: img.type };
        });
        this.graph?.setDirtyCanvas?.(true, true);
      }
    };
  },
});
