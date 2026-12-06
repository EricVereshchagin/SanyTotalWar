// Объёмные 3D-солдатики поверх Leaflet (three.js + GLB, CC0 «SWAT» Quaternius).
// Вешает window.sanySoldiers3D: init(map), available(), syncGroups(descs, keep),
// setPose(key, state), setPos(key, latlng, yawDeg), setVisible(on).
// mapInterop держит полный 2D-слой как фолбэк: при загрузке/валидации GLB или
// сбое WebGL модуль выставляет window.sanySoldiers3D = null и шлёт событие
// 'sanySoldiers3DReady' — карта сама переключается обратно на divIcon-солдат.
// Дифф-дисциплина как у soldSync: клон-набор группы живёт, пока не сменился
// состав (count); цвет/поза/позиция — дешёвые перестановки без пересборки.

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import * as SkeletonUtils from 'three/addons/utils/SkeletonUtils.js';

const MODEL_URL = 'models/soldier.glb'; // относительно document.baseURI (Pages-подпуть)
const PITCH = 54 * Math.PI / 180;       // наклон ортокамеры к горизонту — «штабная миниатюра»
const SIN_P = Math.sin(PITCH), TAN_P = Math.tan(PITCH);
const CAM_D = 900;                      // дистанция ортокамеры по взгляду
const ZOOM_LO = 14, ZOOM_HI = 18;       // интерполяция высоты фигурки в px
const PX_LO = 14, PX_HI = 30;
const MAX_FIGURES = 140;                // глобальный бюджет сцены: излишек уходит в бейджи
const FADE = 0.2;                       // crossfade клипов, сек
const DEG = Math.PI / 180;
const MODEL_FWD = 0; // «морда» SWAT'а смотрит вдоль +Z: забрало/лицо на +Z (замерено по геометрии GLB)
const LUNGE_FREQ = 2.6, LUNGE_AMP = 0.5; // синтез «выпада» в бою (transform-рывок к центру)
const CLIPS = {                          // состояние -> имена клипов (первое найденное)
    idle: ['Idle_Neutral', 'Idle'],
    roam: ['Run', 'Walk'],
    fight: ['Punch_Right', 'Gun_Shoot', 'Run']
};
const TINT = /^Swat$/;                   // юниформа: красим в цвет владельца; Skin/Visor/Black — нейтральны

function rndSeed(seed) { // детерминированный PRNG как у soldRand (FNV-1a -> mulberry32)
    let h = 2166136261 >>> 0;
    const s = String(seed);
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 16777619) >>> 0;
    }
    let a = h >>> 0;
    return function () {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function figPx(zoom) { // высота фигурки на экране: 14px на зуме 14 .. 30px на 18
    const t = Math.min(1, Math.max(0, (zoom - ZOOM_LO) / (ZOOM_HI - ZOOM_LO)));
    return PX_LO + (PX_HI - PX_LO) * t * t * (3 - 2 * t);
}

let map = null, renderer = null, scene = null, camera = null, canvas = null, ro = null;
let model = null;                       // { root, clips:Map, mats:[], h, minY, fwd }
let shadowGeo = null, shadowMat = null;
let ready = false, failed = false, inited = false, visible = true, lostTries = 0;
let raf = 0, tsPrev = 0, figureCount = 0;
const groups = new Map();               // key -> { latlng, yaw, count, state, color, dropped, figs, G }
const matCache = new Map();             // цвет владельца -> набор материалов

function fireReady() {
    try { window.dispatchEvent(new Event('sanySoldiers3DReady')); } catch (e) { }
}

function teardown() {
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    for (const e of Array.from(groups.values())) disposeGroup(e);
    if (ro) { ro.disconnect(); ro = null; }
    if (canvas && canvas.parentNode) canvas.parentNode.removeChild(canvas);
    if (renderer) { try { renderer.dispose(); } catch (e) { } }
    renderer = null; canvas = null; ready = false;
}

function fail() {
    failed = true;
    teardown();
    window.sanySoldiers3D = null; // карта на следующем рендере уйдёт на 2D-слой
    fireReady();
}

function available() { return ready && !failed; }

// ---- инициализация ----

function init(m) {
    map = m;
    if (failed || inited) return;
    inited = true;
    const el = map.getContainer();
    canvas = document.createElement('canvas');
    canvas.className = 'sol3d-canvas';
    try {
        renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: 'high-performance' });
    } catch (e) {
        console.warn('[soldiers3d] WebGL недоступен:', e && e.message);
        fail();
        return;
    }
    canvas.addEventListener('webglcontextlost', onContextLost, false);
    canvas.addEventListener('webglcontextrestored', onContextRestored, false);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    scene = new THREE.Scene();
    scene.add(new THREE.HemisphereLight(0xeaffef, 0x1c2a22, 1.25));
    const dir = new THREE.DirectionalLight(0xffffff, 1.35);
    dir.position.set(-120, 260, 160);
    scene.add(dir);
    camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 10, 2000);
    resize();
    if (typeof ResizeObserver !== 'undefined') { ro = new ResizeObserver(resize); ro.observe(el); }
    el.appendChild(canvas);
    loadModel();
}

function resize() {
    if (!renderer || !map || !camera) return;
    const el = map.getContainer();
    const W = el.clientWidth || 1, H = el.clientHeight || 1;
    renderer.setSize(W, H, true);
    // мир = экранные пиксели: X и Z (глубина) дают 1:1 с containerPoint;
    // вертикаль модели сжимается в cos/sin —Height world = px * TAN_P
    camera.left = -W / 2; camera.right = W / 2;
    camera.top = (H / 2) * SIN_P; camera.bottom = -(H / 2) * SIN_P;
    camera.position.set(W / 2, CAM_D * SIN_P, H / 2 + CAM_D * Math.cos(PITCH));
    camera.lookAt(W / 2, 0, H / 2);
    camera.updateProjectionMatrix();
}

function onContextLost(e) {
    e.preventDefault(); // браузер должен попытаться восстановить контекст
    lostTries++;
    // пересбор контекста допускаем один раз за сессию; повторная потеря -> откат к 2D
    if (lostTries > 1) fail();
}

function onContextRestored() {
    if (failed) return;
    try {
        renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: 'high-performance' });
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
        resize(); // материалы/геометрии three перезагрузит в новом контексте сам
        kick();
    } catch (err) {
        fail();
    }
}

// ---- модель ----

function loadModel() {
    const url = new URL(MODEL_URL, document.baseURI).href;
    fetch(url).then(r => {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.arrayBuffer();
    }).then(buf => {
        if (!(buf.byteLength > 12)) throw new Error('пустой файл');
        const v = new DataView(buf);
        if (v.getUint32(0, true) !== 0x46546C67) throw new Error('не GLB');
        return new Promise((res, rej) => new GLTFLoader().parse(buf, '', res, rej));
    }).then(gltf => buildModel(gltf)).catch(err => {
        console.warn('[soldiers3d] модель не загружена:', err && err.message);
        fail();
    });
}

function buildModel(gltf) {
    const root = gltf.scene;
    root.updateMatrixWorld(true);
    const srcMats = [];
    let meshes = 0;
    root.traverse(o => {
        if (!o.isMesh) return;
        meshes++;
        const ms = Array.isArray(o.material) ? o.material : [o.material];
        o.userData.mids = ms.map(m0 => {
            let i = srcMats.indexOf(m0);
            if (i < 0) { i = srcMats.length; srcMats.push(m0); }
            return i;
        });
    });
    if (!meshes) return fail();
    const box = new THREE.Box3().setFromObject(root);
    const h = Math.max(0.001, box.max.y - box.min.y);
    const clips = new Map();
    for (const c of gltf.animations) {
        const short = String(c.name || '').split('|').pop();
        if (!clips.has(short)) clips.set(short, c);
    }
    model = { root, clips, mats: srcMats, h, minY: box.min.y, fwd: MODEL_FWD };
    shadowGeo = new THREE.CircleGeometry(0.46, 18);
    shadowMat = new THREE.MeshBasicMaterial({
        map: shadowTex(), color: 0x000000, transparent: true, opacity: 0.55, depthWrite: false
    });
    ready = true;
    fireReady(); // карта перезальёт солдатский слой в 3D (renderSoldiers(soldState))
}

function shadowTex() {
    const cv = document.createElement('canvas');
    cv.width = cv.height = 64;
    const g = cv.getContext('2d');
    const grad = g.createRadialGradient(32, 32, 2, 32, 32, 32);
    grad.addColorStop(0, 'rgba(0,0,0,0.85)');
    grad.addColorStop(0.6, 'rgba(0,0,0,0.35)');
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, 64, 64);
    const t = new THREE.CanvasTexture(cv);
    t.colorSpace = THREE.SRGBColorSpace;
    return t;
}

function matsFor(color) {
    let set = matCache.get(color);
    if (!set) {
        set = model.mats.map(m0 => {
            if (!TINT.test(m0.name)) return m0; // лицо/обувь/снаряжение — нейтральные
            const m = m0.clone();
            let col;
            try { col = new THREE.Color(color); } catch (err) { col = new THREE.Color(0x99aabb); }
            m.color = col.lerp(new THREE.Color(0xffffff), 0.14);
            return m;
        });
        matCache.set(color, set);
    }
    return set;
}

function clipFor(state) {
    for (const n of CLIPS[state] || []) {
        const c = model.clips.get(n);
        if (c) return c;
    }
    return model.clips.get('Idle') || model.clips.values().next().value;
}

// ---- группы фигурок ----

function buildFigs(e, count, color, state) {
    clearFigs(e);
    const mats = matsFor(color);
    const unit = 1 / model.h;
    const cols = Math.min(3, Math.max(1, count));
    const rows = Math.ceil(count / cols);
    for (let i = 0; i < count; i++) {
        const rnd = rndSeed(e.key + ':f' + i);
        const row = Math.floor(i / cols);
        const inRow = Math.max(0, Math.min(cols, count - row * cols));
        const root = new THREE.Group();
        root.position.set(
            (i - row * cols - (inRow - 1) / 2) * 0.6 + (rnd() * 2 - 1) * 0.1,
            0,
            (row - (rows - 1) / 2) * 0.55 + (rnd() * 2 - 1) * 0.10
        );
        const sk = SkeletonUtils.clone(model.root);
        swapMats(sk, mats);
        sk.scale.setScalar(unit);
        sk.position.y = -model.minY * unit;
        sk.rotation.y = (rnd() * 2 - 1) * 0.35;
        const sh = new THREE.Mesh(shadowGeo, shadowMat);
        sh.rotation.x = -Math.PI / 2;
        sh.position.y = 0.02;
        root.add(sk, sh);
        e.G.add(root);
        const fig = { root, sk, base: root.position.clone(), phase: rnd() * 6.283, mixer: null, actions: {}, state: null };
        fig.mixer = new THREE.AnimationMixer(sk);
        e.figs.push(fig);
        figureCount++;
        playPose(fig, state, true);
        fig.mixer.setTime(rnd() * 6); // рассинхрон стойки/бега в группке (после reset в playPose)
    }
    e.color = color;
    e.state = state;
}

function clearFigs(e) {
    for (const f of e.figs) {
        try { f.mixer.stopAllAction(); f.mixer.uncacheRoot(f.sk); } catch (err) { }
        // SkeletonUtils.clone даёт каждой фигурке СВОЙ Skeleton, а renderer держит
        // bone DataTexture на каждый скелет — без dispose память растёт с каждым дропом.
        // Геометрии/материалы не трогаем: они шаренные (shadowGeo, matsFor-кэш).
        f.root.traverse(o => {
            if (!o.isSkinnedMesh || !o.skeleton) return;
            try {
                if (typeof o.skeleton.dispose === 'function') o.skeleton.dispose();
                else if (o.skeleton.boneTexture) o.skeleton.boneTexture.dispose();
            } catch (err) { }
        });
        e.G.remove(f.root);
        figureCount--;
    }
    e.figs = [];
}

function disposeGroup(e) {
    clearFigs(e);
    if (scene) scene.remove(e.G);
    groups.delete(e.key);
}

function swapMats(sk, mats) {
    sk.traverse(o => {
        if (!o.isMesh || !o.userData.mids) return;
        const set = o.userData.mids.map(i => mats[i]);
        o.material = Array.isArray(o.material) ? set : set[0];
    });
}

function recolor(e, color) {
    const mats = matsFor(color);
    for (const f of e.figs) swapMats(f.sk, mats);
}

function playPose(fig, state, instant) {
    const clip = clipFor(state);
    if (!clip) return;
    if (fig.state === state) {
        const cur = fig.actions[state];
        if (cur && cur.isRunning()) return;
    }
    let a = fig.actions[state];
    if (!a) {
        a = fig.mixer.clipAction(clip);
        a.enabled = true;
        a.setLoop(THREE.LoopRepeat, Infinity);
        fig.actions[state] = a;
    }
    const prev = fig.state && fig.actions[fig.state];
    a.reset();
    if (instant || !prev || !prev.isRunning()) a.play();
    else { a.crossFadeFrom(prev, FADE, false); a.play(); }
    fig.state = state;
}

// descs: [{key, latlng:[la,ln], count, state:'idle'|'roam'|'fight', color, yaw, badge}]
// бюджет: группе сверх MAX_FIGURES фигурки не создаются, её ключ возвращается
// в dropped — mapInterop закроет счёт бейджем «×N».
function syncGroups(descs, keep) {
    const dropped = [];
    if (!ready) return dropped;
    const live = new Set();
    for (const d of descs || []) {
        if (!d || !d.key) continue;
        live.add(d.key);
        let e = groups.get(d.key);
        if (!e) {
            e = { key: d.key, latlng: [d.latlng[0], d.latlng[1]], yaw: d.yaw || 0, count: 0, state: null, color: null, dropped: false, figs: [], G: new THREE.Group() };
            e.G.userData.sanyKey = d.key; // picking: подъём от пересечённого меша к корню группы
            groups.set(d.key, e);
            scene.add(e.G);
        }
        e.latlng[0] = d.latlng[0]; e.latlng[1] = d.latlng[1];
        e.yaw = d.yaw || 0;
        const cnt = Math.max(0, d.count | 0);
        if (e.count !== cnt || e.dropped) {
            const room = MAX_FIGURES - (figureCount - e.figs.length);
            if (cnt > room) { // сверх бюджета: группку не создаём, счёт вернём в dropped
                clearFigs(e);
                e.count = cnt;
                e.dropped = true;
                dropped.push(d.key);
                e.state = null;
            } else {
                e.dropped = false;
                e.count = cnt;
                buildFigs(e, cnt, d.color, d.state);
            }
        }
        if (e.dropped) continue;
        if (e.color !== d.color) { recolor(e, d.color); e.color = d.color; }
        if (e.state !== d.state) {
            for (const f of e.figs) { f.root.position.copy(f.base); playPose(f, d.state, false); }
            e.state = d.state;
        }
    }
    for (const key of Array.from(groups.keys())) {
        if (!live.has(key)) disposeGroup(groups.get(key));
    }
    if (!figureCount) clearCanvas(); // групп не осталось: цикл умрёт, в буфере встал бы застывший кадр
    kick();
    return dropped;
}

function setPose(key, state) {
    const e = groups.get(key);
    if (!e || e.state === state) return;
    e.state = state;
    for (const f of e.figs) { f.root.position.copy(f.base); playPose(f, state, false); }
}

function setPos(key, latlng, yawDeg) {
    const e = groups.get(key);
    if (!e) return;
    e.latlng[0] = latlng[0]; e.latlng[1] = latlng[1];
    if (typeof yawDeg === 'number') e.yaw = yawDeg;
}

function setVisible(on) {
    visible = !!on;
    if (canvas) canvas.classList.toggle('hidden', !visible);
    if (visible) { tsPrev = 0; if (!raf) clearCanvas(); kick(); } // цикл мог умереть при скрытом канвасе — не показывать старый кадр
}

// ---- кадр: позиция/рысканье пересчитываются каждый кадр, синхронно с панорамой ----

function frame(ts) {
    raf = (groups.size && !document.hidden) ? requestAnimationFrame(frame) : 0;
    if (!raf) { tsPrev = 0; return; }
    if (!visible || !map || !model) return;
    const dt = tsPrev ? Math.min(0.05, (ts - tsPrev) / 1000) : 0.016;
    tsPrev = ts;
    const scale = figPx(map.getZoom()) * TAN_P; // world-единица высоты -> экранные px
    const t = ts / 1000;
    const fx = Math.sin(model.fwd), fz = Math.cos(model.fwd); // «вперёд» в локальных осях группы
    for (const e of groups.values()) {
        if (!e.figs.length) continue;
        const p = map.latLngToContainerPoint(e.latlng);
        e.G.position.set(p.x, 0, p.y);
        e.G.rotation.y = Math.PI - e.yaw * DEG - model.fwd; // разворот локального «вперёд» на пеленг yaw
        e.G.scale.setScalar(scale);
        if (e.state === 'fight') {
            for (const f of e.figs) {
                const w = Math.sin(t * LUNGE_FREQ + f.phase);
                const k = w > 0 ? w * w * w * LUNGE_AMP : 0;
                f.root.position.set(f.base.x + fx * k, f.base.y, f.base.z + fz * k);
            }
        }
        for (const f of e.figs) f.mixer.update(dt);
    }
    renderer.render(scene, camera);
}

function kick() {
    if (!raf && groups.size && !document.hidden) {
        tsPrev = 0;
        raf = requestAnimationFrame(frame);
    }
}

// Один рендер пустой сцены: alpha:true + автоочистка делают канвас полностью
// прозрачным — вместо застывшего кадра в буфере. Легален и при visible=false
// (это только CSS-opacity), страж на renderer нужен до init/после teardown.
function clearCanvas() {
    if (renderer && scene && camera) renderer.render(scene, camera);
}

// ---- picking: контейнерные пиксели -> группка фигурок ----

let picker = null;

// Raycaster по ортокамере (NDC из container-пикселей); подъём по parent до корня
// группы (G.userData.sanyKey). Группки без бюджета фигур (dropped) не берутся —
// за них на карте стоит только бейдж «×N».
function pickGroup(cx, cy) {
    if (!ready || failed || !scene || !camera || !map) return null;
    const el = map.getContainer();
    const W = el.clientWidth || 1, H = el.clientHeight || 1;
    if (!picker) picker = new THREE.Raycaster();
    picker.setFromCamera(new THREE.Vector2((cx / W) * 2 - 1, -(cy / H) * 2 + 1), camera);
    const hits = picker.intersectObjects(scene.children, true);
    for (const h of hits) {
        let o = h.object;
        while (o) {
            const k = o.userData && o.userData.sanyKey;
            if (k) {
                const e = groups.get(k);
                return (e && !e.dropped && e.figs.length) ? { key: e.key, count: e.count } : null;
            }
            o = o.parent;
        }
    }
    return null;
}

window.sanySoldiers3D = { init, available, syncGroups, setPose, setPos, setVisible, pickGroup };
fireReady(); // interop может успеть зарегистрировать слушателя позже — он же дёргает init сам
