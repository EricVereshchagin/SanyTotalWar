(function () {
    let map = null;
    let dotnet = null;
    let trackLine = null;
    let drawing = false;
    let touchDrawing = false;
    let marchMode = false;
    let isTouch = false;
    let panDrag = false;
    let prevPan = null;
    let lastVersion = -1;

    const gTerr = () => L.layerGroup().addTo(map);
    let gTerritory, gWars, gPoints, gWalk, gTracks, gSold, gFx;

    // отложенный рендер: во время зум-анимации не пересоздаём векторы
    let renderPending = null;
    let zoomingNow = false;
    let lastSelId = null;
    let lastSelWarId = null;
    let photoPatternReady = false;

    // паттерн-заливка своих земель фотографией (bbox territories, cover)
    function ensurePhotoPattern() {
        if (photoPatternReady) return;
        const pane = map.getPane('overlayPane');
        const svg = pane && pane.querySelector('svg');
        if (!svg) return;
        let defs = svg.querySelector('defs');
        if (!defs) {
            defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
            svg.prepend(defs);
        }
        if (!svg.querySelector('pattern#terrPhoto')) {
            defs.innerHTML =
                `<pattern id="terrPhoto" patternUnits="objectBoundingBox" patternContentUnits="objectBoundingBox" width="1" height="1">` +
                `<image href="img/my-land.jpg" xlink:href="img/my-land.jpg" x="0" y="0" width="1" height="1" ` +
                `preserveAspectRatio="xMidYMid slice" opacity="0.9"/></pattern>`;
        }
        photoPatternReady = true;
    }

    // дифф состояния для фоновых FX-анимаций
    let fxPrimed = false;          // первый кадр — только фиксируем базу, без анимаций
    let seenTerr = new Map();      // id -> { bld, area }
    let seenWars = new Set();      // id единиц отображения (фронт = id якоря)
    let seenWarMembers = new Map();// id -> [memberIds] активных войн единицы
    let lastWarCenters = new Map();// id -> [lat,lng]
    let prevAllMembers = new Set();// все memberIds прошлой версии — персистентный Set
                                   // вместо O(M²) concat по seenWarMembers при ре-анкоре фронта

    // UC-10.5: иконки точек — своя цель, посещённая, чужая
    const PT_SVG = {
        mine: "<svg viewBox='0 0 24 24' xmlns='http://www.w3.org/2000/svg'><path d='M12 2.2l3 6.2 6.8.7-5 4.5 1.4 6.7L12 16.9l-6.2 3.2 1.4-6.7-5-4.5 6.8-.7z' fill='currentColor'/></svg>",
        done: "<svg viewBox='0 0 24 24' xmlns='http://www.w3.org/2000/svg'><path d='M20.5 6.5 9.6 17.4l-6-6 1.8-1.8 4.2 4.2L18.7 4.7z' fill='currentColor'/></svg>",
        dot: "<svg viewBox='0 0 24 24' xmlns='http://www.w3.org/2000/svg'><circle cx='12' cy='12' r='5' fill='currentColor'/></svg>"
    };

    const PHOS = '#c6f24e', WAR = '#ff5a4e';

    // солдатики: 1 фигурка = 50 армии, кап на группу + бейдж «×N»
    const SOLDIER_UNIT = 50, SOLDIER_CAP = 12;
    // минималистичный силуэт (каска + винтовка), смотрит вправо, currentColor
    const SOLDIER_SVG = "<svg viewBox='0 0 24 24' xmlns='http://www.w3.org/2000/svg'>"
        + "<path d='M7.4 8.6a4.7 4.7 0 0 1 9.4 0l.9 1.3H6.4l1-1.3Z' fill='currentColor'/>"
        + "<path d='M9.1 10.8h6l1.4 6.4H7.8l1.3-6.4Z' fill='currentColor'/>"
        + "<path d='M9.4 17.8h1.9l-.6 4.4H8.7l.7-4.4Z' fill='currentColor'/>"
        + "<path d='M12.9 17.8h1.9l1.4 4.4h-2l-1.3-4.4Z' fill='currentColor'/>"
        + "<path d='M8 13.6 19.6 8.3l.8 1.6L8.8 15.2Z' fill='currentColor' opacity='.92'/>"
        + "</svg>";
    const BLD_GLYPHS = { 'c': ['В', '#c6f24e'], 'f': ['К', '#ff5a4e'], 'a': ['А', '#5bd4e6'], 'b': ['Б', '#5fc98d'] };

    // векторная графика построек (как в досье, один стиль)
    const BUILD_SVG = {
        c: "<svg viewBox='0 0 24 24' xmlns='http://www.w3.org/2000/svg'><path d='M6 21V4h1.6v3H15a.8.8 0 0 1 .62 1.3L13.2 11l2.42 2.7A.8.8 0 0 1 15 15H7.6v6H6Z' fill='currentColor'/><path d='M3.5 21h17v1.6h-17z' fill='currentColor' opacity='.55'/></svg>",
        f: "<svg viewBox='0 0 24 24' xmlns='http://www.w3.org/2000/svg'><path d='M4 21V10h2V7h1.8v3h3.4V7H13v3h3.4V7H18v3h2v11h-5.5v-4a2.5 2.5 0 0 0-5 0v4H4Z' fill='currentColor'/><path d='M2.5 21h19v1.6h-19z' fill='currentColor' opacity='.55'/></svg>",
        a: "<svg viewBox='0 0 24 24' xmlns='http://www.w3.org/2000/svg'><path d='M21 15.5 13.8 11V4.6a1.8 1.8 0 0 0-3.6 0V11L3 15.5v1.9l7.2-2.1v4.6l-2.4 1.6v1.3L12 21.9l4.2.9v-1.3l-2.4-1.6v-4.6l7.2 2.1v-1.9Z' fill='currentColor'/></svg>",
        b: "<svg viewBox='0 0 24 24' xmlns='http://www.w3.org/2000/svg'><path d='M12 2.5 20 6v5.5c0 5.2-3.4 8.7-8 10-4.6-1.3-8-4.8-8-10V6l8-3.5Z' fill='currentColor'/></svg>"
    };

    function dockOffset() {
        const d = document.querySelector('.dock');
        return d ? d.offsetHeight : 0;
    }

    function hud(text) {
        const el = document.getElementById('walk-hud');
        if (!el) return;
        if (!text) { el.style.display = 'none'; return; }
        el.style.display = 'block';
        el.style.bottom = (dockOffset() + 26) + 'px';
        el.textContent = text;
    }

    function ringsToLatLngs(rings, holes) {
        const out = [];
        for (const r of rings) out.push(r.map(p => [p[0], p[1]]));
        for (const h of (holes || [])) out.push(h.map(p => [p[0], p[1]]));
        return out;
    }

    // У L.Polygon нет публичного contains(latlng) в Leaflet 1.x: even-odd raycast
    // по кольцам getLatLngs() — как SVG-заливка полигона (дырки/мультиполигоны:
    // вложенные массивы колец рекурсивно, XOR по кольцам).
    function latlngInZone(zone, ll) {
        if (!zone || typeof zone.getLatLngs !== 'function') return false;
        let inside = false;
        const walk = (coords) => {
            if (!Array.isArray(coords) || !coords.length) return;
            if (coords[0] && typeof coords[0].lat === 'number') {
                let c = false;
                for (let i = 0, j = coords.length - 1; i < coords.length; j = i++) {
                    const yi = coords[i].lat, xi = coords[i].lng;
                    const yj = coords[j].lat, xj = coords[j].lng;
                    if ((yi > ll.lat) !== (yj > ll.lat) &&
                        ll.lng < (xj - xi) * (ll.lat - yi) / (yj - yi) + xi) c = !c;
                }
                if (c) inside = !inside;
                return;
            }
            for (const nested of coords) walk(nested);
        };
        walk(zone.getLatLngs());
        return inside;
    }

    // ---- трек маршрута (общее для мыши и тача) ----

    function startTrack() {
        drawing = true;
        trackLine = L.polyline([], {
            color: PHOS, weight: 3.5, dashArray: '7 7', opacity: 0.95,
            lineCap: 'round'
        }).addTo(gWalk);
        hud('МАРШ · 0 м · пересеки свой след — петля');
    }

    function pushTrackPoint(latlng) {
        if (!trackLine || !map) return;
        const latlngs = trackLine.getLatLngs();
        const last = latlngs.length ? latlngs[latlngs.length - 1] : null;
        if (!last || map.distance(last, latlng) > 4) {
            trackLine.addLatLng(latlng);
            let meters = 0;
            for (let i = 1; i < latlngs.length; i++) meters += map.distance(latlngs[i - 1], latlngs[i]);
            hud(`МАРШ · ${Math.round(meters)} м · ~${Math.floor(meters / 25)} солдат · пересеки свой след или вернись дугой к своей земле`);
        }
    }

    function cancelTrack() {
        drawing = false;
        if (trackLine) { gWalk.removeLayer(trackLine); trackLine = null; }
        hud(null);
    }

    function finishTrack() {
        drawing = false;
        const pts = trackLine ? trackLine.getLatLngs().map(a => [a.lat, a.lng]) : [];
        if (trackLine) { gWalk.removeLayer(trackLine); trackLine = null; }
        hud(null);
        if (pts.length >= 6) dotnet.invokeMethodAsync('OnTrackCompleted', pts);
    }

    function latlngFromClient(cx, cy) {
        const el = map.getContainer();
        const rect = el.getBoundingClientRect();
        return map.containerPointToLatLng(L.point(cx - rect.left, cy - rect.top));
    }

    // центр зоны войны: среднее точек первого кольца union-геометрии
    function warCenterOf(w) {
        const ring = w.rings && w.rings.length ? w.rings[0] : null;
        if (!ring || !ring.length) return null;
        let la = 0, ln = 0;
        for (const p of ring) { la += p[0]; ln += p[1]; }
        return [la / ring.length, ln / ring.length];
    }

    // ---- FX: анимации внутри территорий (вместо текстовых тостов) ----

    function fxMarker(lat, lng, html, ttlMs) {
        if (!map) return;
        const m = L.marker([lat, lng], {
            interactive: false,
            icon: L.divIcon({
                className: 'fx-wrap',
                html: html,
                iconSize: [160, 160],
                iconAnchor: [80, 80]
            })
        }).addTo(gFx);
        setTimeout(() => { try { gFx.removeLayer(m); } catch (e) { } }, ttlMs);
    }

    function centroidOf(t) {
        const ring = t.parts && t.parts.length && t.parts[0].length ? t.parts[0][0] : null;
        if (!ring || !ring.length) return null;
        let la = 0, ln = 0;
        for (const p of ring) { la += p[0]; ln += p[1]; }
        return [la / ring.length, ln / ring.length];
    }

    function fmtArea(a) {
        if (a >= 0.05) return a.toFixed(2).replace('.', ',') + ' км²';
        const m2 = Math.round(a * 1e6 / 10) * 10;
        return m2 >= 1000
            ? (m2 / 1000).toFixed(1).replace('.', ',') + ' тыс. м²'
            : m2.toLocaleString('ru-RU') + ' м²';
    }

    // ---- режим установки постройки (клик из досье или drop с карточки) ----
    let placement = null; // { terrId, type }
    let ghostEl = null;

    function stopPlacement() {
        placement = null;
        if (ghostEl) { ghostEl.remove(); ghostEl = null; }
        map.getContainer().classList.remove('placing');
    }

    function setPlacement(terrId, type) {
        placement = { terrId: terrId, type: type };
        const el = map.getContainer();
        if (!ghostEl) {
            ghostEl = document.createElement('div');
            ghostEl.className = 'placement-ghost';
            el.appendChild(ghostEl);
        }
        ghostEl.innerHTML = `<span class="bld-mark" style="color:${(BLD_GLYPHS[type] || ['?', '#999'])[1]}">${BUILD_SVG[type] || BUILD_SVG.b}</span>`;
        el.classList.add('placing');
    }

    function tryPlaceAt(latlng) {
        if (!placement || !dotnet) return;
        const entry = terrIndex.get(placement.terrId);
        const inside = entry && entry.polys.some(p => latlngInZone(p, latlng));
        if (!inside) {
            if (ghostEl) {
                ghostEl.classList.remove('bad');
                void ghostEl.offsetWidth;
                ghostEl.classList.add('bad');
            }
            return;
        }
        const t = placement.terrId, ty = placement.type;
        stopPlacement();
        dotnet.invokeMethodAsync('OnBuildingDropped', latlng.lat, latlng.lng);
    }

    function spawnFx(state) {
        const nowTerr = new Map(), nowWars = new Set(), nowCenters = new Map(), nowMembers = new Map();

        // все войны, присутствующие сейчас (через состав единиц) — для подавления ложного «мира»
        const aliveWarIds = new Set();
        for (const w of state.wars) for (const m of (w.memberIds || [w.id])) aliveWarIds.add(m);

        for (const t of state.territories) {
            const c = centroidOf(t);
            if (!c) continue;
            const bld = (t.buildings || []).length;
            const prev = seenTerr.has(t.id) ? seenTerr.get(t.id) : null;
            nowTerr.set(t.id, { bld, area: t.area || 0 });

            if (!fxPrimed) continue;

            if (prev === null) {
                // новая земля: всход кольца + чип «+площадь» внутри территории
                fxMarker(c[0], c[1],
                    `<div class="fx fx-capture"><i></i><i></i><b></b><s>+${fmtArea(t.area || 0)}</s></div>`, 3200);
            } else {
                const d = (t.area || 0) - prev.area;
                if (d > 0.002) {
                    // земля выросла (дуга/слияние)
                    fxMarker(c[0], c[1],
                        `<div class="fx fx-gain"><s>+${fmtArea(d)}</s></div>`, 2300);
                } else if (d < -0.002) {
                    // земля урезана войной/распадом
                    fxMarker(c[0], c[1],
                        `<div class="fx fx-loss"><s>−${fmtArea(-d)}</s></div>`, 2300);
                }
                if (bld > prev.bld) {
                    fxMarker(c[0], c[1], '<div class="fx fx-bld"></div>', 1800);
                }
            }
        }

        for (const w of state.wars) {
            const c = warCenterOf(w);
            if (!c) continue;
            const members = w.memberIds || [w.id];
            nowWars.add(w.id);
            nowCenters.set(w.id, c);
            nowMembers.set(w.id, members);
            if (fxPrimed) {
                // известны все войны, входившие в прошлые единицы (фронт переекорился
                // после окончания якорной войны — это не новая война): для существующей
                // единицы — её прошлый состав, для новой — персистентный Set всех id
                let known = seenWarMembers.get(w.id);
                const isNew = known
                    ? members.some(m => known.indexOf(m) < 0)
                    : members.some(m => !prevAllMembers.has(m));
                // залп: новая война появилась во фронт/список (состав зон статичен)
                if (isNew) {
                    fxMarker(c[0], c[1],
                        '<div class="fx fx-war"><i></i><i></i><i></i><b></b><s>⚔</s></div>', 3400);
                }
            }
        }

        // война завершилась: дуга мира, только когда вся единица погасла
        // (фронт с живыми участниками продолжает воевать)
        for (const [unitId, ids] of seenWarMembers) {
            if (nowWars.has(unitId)) continue;
            const dead = ids.every(m => !aliveWarIds.has(m));
            if (dead && lastWarCenters.has(unitId)) {
                const c = lastWarCenters.get(unitId);
                fxMarker(c[0], c[1],
                    '<div class="fx fx-peace"><i></i><s>✓</s></div>', 2500);
            }
        }

        seenTerr = nowTerr;
        seenWars = nowWars;
        seenWarMembers = nowMembers;
        lastWarCenters = nowCenters;
        prevAllMembers = new Set();
        for (const ids of nowMembers.values()) for (const m of ids) prevAllMembers.add(m);
        fxPrimed = true;
    }

    // ---- территории: инкрементальное обновление (без пересоздания под курсором) ----

    const terrIndex = new Map(); // id -> { polys, sig, bldMarker, bldKey, data }
    const warIndex = new Map();
    function geoSig(t) {
        const parts = t.parts || [];
        let sig = parts.length + '|';
        for (const part of parts) {
            sig += part.length + '|';
            for (const ring of part) sig += ring.length + ',';
        }
        return sig;
    }

    function updateTerritories(state) {
        const keep = new Set();

        for (const t of state.territories) {
            keep.add(t.id);
            let entry = terrIndex.get(t.id);
            if (!entry) {
                entry = { polys: [], sig: '', bldMarkers: null, bldKey: null, data: null };
                terrIndex.set(t.id, entry);
            }
            entry.data = t;

            const sig = geoSig(t);
            if (sig !== entry.sig) {
                for (const p of entry.polys) gTerritory.removeLayer(p);
                entry.polys = [];
                for (const part of (t.parts || [])) {
                    if (!part.length || !part[0].length) continue;
                    const latlngs = part.map(r => r.map(p => [p[0], p[1]]));
                    const poly = L.polygon(latlngs, {
                        color: t.color,
                        weight: t.mine ? 3.5 : 2,
                        fillColor: t.color,
                        fillOpacity: t.mine ? 0.38 : 0.30,
                        className: 'terr' + (t.mine ? ' mine' : ''),
                        bubblingMouseEvents: false
                    });
                // досье открывается кликом; в режиме установки клик = «поставить здесь»
                poly.on('click', e => {
                    if (placement) {
                        tryPlaceAt(e.latlng);
                        return;
                    }
                    dotnet.invokeMethodAsync('OnTerritoryClicked', entry.data.id);
                });
                    gTerritory.addLayer(poly);
                    entry.polys.push(poly);
                }
                entry.sig = sig;
            }

            const mine = !!t.mine;
            for (const p of entry.polys) {
                p.setStyle({
                    color: t.color,
                    weight: mine ? 3.5 : 2,
                    fillColor: t.color,
                    fillOpacity: mine ? 0.38 : 0.30
                });
                if (p._path) {
                    p._path.classList.toggle('sel', !!t.selected);
                    p._path.classList.toggle('mine', mine);
                }
            }

            // постройки: маркеры по точкам установки, обновление при смене набора
            const c = centroidOf(t);
            const bldList = t.buildings || [];
            const bldKey = c ? bldList.map(b => `${b.t}@${b.lat ?? ''},${b.lng ?? ''}`).join('|') : '';

            if (entry.bldMarkers && entry.bldKey !== bldKey) {
                for (const m of entry.bldMarkers) gTerritory.removeLayer(m);
                entry.bldMarkers = null;
            }
            if (c && bldKey && !entry.bldMarkers) {
                entry.bldMarkers = bldList.map(b => {
                    const g = BLD_GLYPHS[b.t] || ['?', '#999'];
                    const pos = (b.lat != null && b.lng != null) ? [b.lat, b.lng] : c;
                    const m = L.marker(pos, {
                        interactive: false,
                        icon: L.divIcon({
                            className: 'bld-mark-wrap',
                            html: `<span class="bld-mark" style="color:${g[1]}">${BUILD_SVG[b.t] || BUILD_SVG.b}</span>`,
                            iconSize: [26, 26],
                            iconAnchor: [13, 24]
                        })
                    });
                    gTerritory.addLayer(m);
                    return m;
                });
                entry.bldKey = bldKey;
            }
        }

        // исчезнувшие земли (слияние/распад): убрать с карты
        for (const [id, entry] of Array.from(terrIndex)) {
            if (!keep.has(id)) {
                for (const p of entry.polys) gTerritory.removeLayer(p);
                for (const m of (entry.bldMarkers || [])) gTerritory.removeLayer(m);
                terrIndex.delete(id);
            }
        }
    }

    // ---- солдаты: гарнизоны территорий и боевые группы в зонах войн ----
    // дифф по сигнатуре состава: DOM-группа живёт, пока состав не изменился
    // (пересоздание сбрасывало бы CSS-анимации на каждом тике)

    const soldIndex = new Map(); // key -> { marker, sig, pos } (2D-маркеры / DOM-бейджи 3D-слоя)
    let soldState = null;        // last rendered state — for resync on pan/zoom (culling)
    const SOLD_MIN_ZOOM = 14;    // ниже этого зума группы нечитаемы и перекрываются
    let sold3DOn = false;        // активен ли сейчас 3D-слой (soldiers3d.js)
    const sold3dKeys = new Set();// живые 3D-группки (их ведёт модуль, не soldIndex)

    // ---- драг подкреплений (только мышь): группку своей территории тащим в зону войны ----
    const garrIndex = new Map(); // key 't:<id>:<j>' -> { terrId, cnt, mine, latlng } — видимые гарнизонные кластеры
    const DRAG_HIT_R = 28;       // радиус хит-теста 2D-кластера, px
    let drag = null;             // активный драг { key, terrId, cnt, startLL, lastLL, ghost, info }
    let dragTargets = new Map(); // id единицы войны -> 'ok' | 'full' (подсветка зон при драге)

    // badgeN === undefined — старое поведение (бейдж при n > CAP, боевой путь);
    // badgeN > 0 — показать бейдж ×badgeN (гарнизонная группка j=0 при n > CAP)
    function soldSprites(n, badgeN) {
        let out = '';
        for (let i = 0; i < Math.min(n, SOLDIER_CAP); i++) out += `<i class="sol">${SOLDIER_SVG}</i>`;
        const badge = badgeN === undefined ? (n > SOLDIER_CAP ? n : 0) : badgeN;
        if (badge > 0) out += `<b class="sol-badge">\u00d7${badge}</b>`;
        return out;
    }

    function soldUp(c) { return Math.max(1, Math.ceil(c / SOLDIER_UNIT)); }

    function solIdleHtml(color, n, badgeN, roam) {
        return `<div class="sol-group sol-idle${roam ? ' sol-roam' : ''}" style="color:${color}">${soldSprites(n, badgeN)}</div>`;
    }

    function solFightHtml(sides) {
        if (sides.length === 1) return solIdleHtml(sides[0].color, soldUp(sides[0].mob));
        // 1-я сторона слева лицом в центр, 2-я справа (зеркало), 3-я/4-я — дальше от центра
        const lefts = [], rights = [];
        sides.forEach((s, i) => (i % 2 === 0 ? lefts : rights).push(s));
        let html = '<div class="sol-group sol-fight">';
        for (let i = lefts.length - 1; i >= 0; i--)
            html += `<span class="sol-side sol-side-a" style="color:${lefts[i].color}">${soldSprites(soldUp(lefts[i].mob))}</span>`;
        html += '<b class="sol-clash">\u2726</b>';
        for (const s of rights)
            html += `<span class="sol-side sol-side-b" style="color:${s.color}">${soldSprites(soldUp(s.mob))}</span>`;
        return html + '</div>';
    }

    // детерминированный PRNG: FNV-1a хеш от seed -> mulberry32.
    // одна и та же территория/геометрия = одна и та же последовательность точек
    function soldRand(seed) {
        let h = 2166136261 >>> 0;
        const s = String(seed == null ? 'sold' : seed);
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

    // ray casting в плоскости [lat, lng] (локально — достаточно для сотен метров)
    function soldInRing(pt, ring) {
        let inside = false;
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
            const yi = ring[i][0], xi = ring[i][1];
            const yj = ring[j][0], xj = ring[j][1];
            if ((yi > pt[0]) !== (yj > pt[0]) &&
                pt[1] < (xj - xi) * (pt[0] - yi) / (yj - yi) + xi) inside = !inside;
        }
        return inside;
    }

    // часть полигона = [внешнее кольцо, ...дырки]: внутри ring 0 и вне каждой дырки
    function soldInside(pt, part) {
        if (!part || !part.length || !soldInRing(pt, part[0])) return false;
        for (let i = 1; i < part.length; i++) if (soldInRing(pt, part[i])) return false;
        return true;
    }

    // до `groups` точек внутри полигона территории: bbox внешнего кольца каждой
    // части -> сетка 5x5 с джиттером, кандидаты в пул; слоты группок делятся
    // между частями пропорционально пулам, внутри части — равным шагом (stride).
    // Фолбэк: мало кандидатов -> центроид (старое поведение), нет вовсе -> [центроид].
    function soldScatter(t, groups) {
        const want = Math.max(1, groups);
        const c = centroidOf(t);
        const parts = t.parts || [];
        const rnd = soldRand(t.id);
        const pools = [];
        let total = 0;
        for (const part of parts) {
            const outer = part && part.length ? part[0] : null;
            if (!outer || outer.length < 3) continue; // вырожденное кольцо
            let la0 = Infinity, la1 = -Infinity, ln0 = Infinity, ln1 = -Infinity;
            for (const p of outer) {
                if (p[0] < la0) la0 = p[0];
                if (p[0] > la1) la1 = p[0];
                if (p[1] < ln0) ln0 = p[1];
                if (p[1] > ln1) ln1 = p[1];
            }
            const stLa = (la1 - la0) / 5, stLn = (ln1 - ln0) / 5;
            const pool = [];
            for (let gi = 0; gi < 5; gi++) {
                for (let gj = 0; gj < 5; gj++) {
                    const pt = [
                        la0 + (gi + 0.5) * stLa + (rnd() * 2 - 1) * 0.35 * stLa,
                        ln0 + (gj + 0.5) * stLn + (rnd() * 2 - 1) * 0.35 * stLn
                    ];
                    if (soldInside(pt, part)) pool.push(pt);
                }
            }
            pools.push(pool);
            total += pool.length;
        }
        if (!total) return c ? [c] : [];
        if (total < want) {
            const pts = [];
            for (const p of pools) for (const pt of p) pts.push(pt);
            if (c && pts.length < want) pts.push(c); // недобор группок закрываем центроидом
            return pts;
        }
        // квота части пропорциональна кандидатам (largest remainder; left <= числа
        // с дробным остатком, поэтому один проход по порядку остатков достаточен)
        const exact = pools.map(p => (p.length / total) * want);
        const take = exact.map(q => Math.floor(q));
        let left = want - take.reduce((s, q) => s + q, 0);
        const byRem = exact
            .map((q, i) => [q - Math.floor(q), i])
            .sort((x, y) => y[0] - x[0] || x[1] - y[1]);
        for (let k = 0; k < byRem.length && left > 0; k++) {
            const i = byRem[k][1];
            if (take[i] < pools[i].length) { take[i]++; left--; }
        }
        const out = [];
        for (let i = 0; i < pools.length; i++) {
            const pool = pools[i], q = take[i];
            for (let k = 0; k < q; k++) out.push(pool[Math.floor((k * pool.length) / q)]);
        }
        return out.length ? out : (c ? [c] : []);
    }

    // ---- бег гарнизонов: без войны группки бегают по территории в случайную сторону ----
    // позиция вне sig: бег меняет только marker.setLatLng — DOM и CSS-анимации не сбрасываются,
    // а soldSync на тике получает якорь = текущую точку, поэтому ветка сдвига не дёргает маркер
    const soldWander = new Map(); // key -> { t, pt, dir, spd, face, rnd }
    let soldRaf = 0, soldTs = 0;
    const DEG2RAD = Math.PI / 180, M_PER_DEG = 111320;

    function soldInsideAny(t, pt) {
        for (const part of ((t && t.parts) || [])) if (soldInside(pt, part)) return true;
        return false;
    }

    function soldWanderTick(ts) {
        soldRaf = soldWander.size ? requestAnimationFrame(soldWanderTick) : 0;
        if (!soldRaf) { soldTs = 0; return; }
        if (!map || zoomingNow) return;
        if (soldTs && ts - soldTs < 28) return; // ~35 FPS: бег плавный, DOM-записей вдвое меньше
        const dt = soldTs ? Math.min(0.08, (ts - soldTs) / 1000) : 0.016;
        soldTs = ts;
        const zoom = map.getZoom();
        const S3 = sold3DOn ? window.sanySoldiers3D : null;
        for (const [key, w] of soldWander) {
            // срезан цуллингом/keep-диффом (в 3D группы живёт модуль, не soldIndex)
            if (sold3DOn ? !sold3dKeys.has(key) : !soldIndex.has(key)) {
                soldWander.delete(key);
                continue;
            }
            w.dir += (w.rnd() * 2 - 1) * 1.1 * dt;                     // плавные рысканья
            if (w.rnd() < dt * 0.5) w.dir += (w.rnd() * 2 - 1) * 1.6;   // изредка резкая смена курса
            const latR = w.pt[0] * DEG2RAD;
            const cosLa = Math.max(0.05, Math.cos(latR));
            const mpp = 40075016.686 * Math.abs(cosLa) / (256 * Math.pow(2, zoom));
            const step = w.spd * dt * mpp; // скорость в px/с -> метры: один темп на любом зуме
            let nx = [w.pt[0] + step * Math.cos(w.dir) / M_PER_DEG,
                      w.pt[1] + step * Math.sin(w.dir) / (M_PER_DEG * cosLa)];
            if (!soldInsideAny(w.t, nx)) {
                w.dir += Math.PI + (w.rnd() * 2 - 1); // отскок от границы полигона
                nx = [w.pt[0] + step * Math.cos(w.dir) / M_PER_DEG,
                      w.pt[1] + step * Math.sin(w.dir) / (M_PER_DEG * cosLa)];
                if (!soldInsideAny(w.t, nx)) nx = w.pt; // в углу — пропускаем тик
            }
            w.pt = nx;
            if (S3) { // 3D: dir в экранных координатах = экранному пеленгу (0 = вверх, по ч.)
                S3.setPos(key, nx, w.dir * 180 / Math.PI);
                continue;
            }
            const e = soldIndex.get(key);
            e.marker.setLatLng(nx);
            e.pos = nx;
            const face = Math.sin(w.dir) < 0; // силуэт смотрит вправо; бег влево — зеркалим группку
            if (face !== w.face) {
                w.face = face;
                const el = e.marker.getElement();
                if (el) el.classList.toggle('sol-faceL', face);
            }
        }
    }

    function soldSync(key, pos, sig, buildHtml, size) {
        let e = soldIndex.get(key);
        if (e && e.sig === sig) {
            if (Math.abs(e.pos[0] - pos[0]) + Math.abs(e.pos[1] - pos[1]) > 1e-5) {
                e.marker.setLatLng(pos); // сдвиг точки (центроид/рассеивание) — без пересоздания DOM
                e.pos = pos;
            }
            return;
        }
        if (e) gSold.removeLayer(e.marker);
        const marker = L.marker(pos, {
            interactive: false,
            icon: L.divIcon({
                className: 'sol-wrap',
                html: buildHtml(), // строим только при пересоздании — на тиках без изменений мусора нет
                iconSize: size,
                iconAnchor: [size[0] / 2, size[1] / 2]
            })
        }).addTo(gSold);
        soldIndex.set(key, { marker: marker, sig: sig, pos: pos });
    }

    // высота фигурки в px по зуму — та же кривая, что в soldiers3d.js (для разметки боёвки)
    function figPx3D(zoom) {
        const t = Math.min(1, Math.max(0, (zoom - SOLD_MIN_ZOOM) / 4));
        return 14 + 16 * t * t * (3 - 2 * t);
    }

    function badgeHtml(n) {
        return `<div class="sol3d-badge"><b class="sol-badge">\u00d7${n}</b></div>`;
    }

    function renderSoldiers(state) {
        soldState = state;
        garrIndex.clear(); // индекс гарнизонных кластеров для драга живёт один рендер
        const S = window.sanySoldiers3D;
        const use3D = !!(S && S.available());
        if (map.getZoom() < SOLD_MIN_ZOOM) {
            // на обзоре весь мир: группы нечитаемы, а Leaflet не режет маркеры сам
            gSold.clearLayers();
            soldIndex.clear();
            soldWander.clear();
            sold3dKeys.clear();
            if (use3D) S.syncGroups([]);
            sold3DOn = use3D;
            return;
        }
        if (use3D !== sold3DOn) {
            // смена слоя: старые DOM-маркеры убираем, точки бега (w.pt) переживают переход
            sold3DOn = use3D;
            gSold.clearLayers();
            soldIndex.clear();
            sold3dKeys.clear();
            if (use3D) S.syncGroups([]);
        }
        const vis = map.getBounds().pad(0.2);
        const keep = new Set();
        const sides3d = [];
        const garr3d = [];

        for (const t of state.territories) {
            const army = Math.max(0, Math.round(t.army || 0));
            if (!army) continue;
            const n = soldUp(army);
            const groups = Math.min(4, Math.max(1, Math.ceil(Math.min(n, SOLDIER_CAP) / 3)));
            const pts = soldScatter(t, groups);
            if (!pts.length) continue;
            // мин(n, CAP) спрайтов ложатся в группки ровно, остаток — в первые
            const shown = Math.min(n, SOLDIER_CAP);
            const base = Math.floor(shown / pts.length), rem = shown % pts.length;
            const badgeFlag = n > SOLDIER_CAP ? 1 : 0;
            for (let j = 0; j < pts.length; j++) {
                let pt = pts[j];
                const key = 't:' + t.id + ':' + j;
                // мир: группка бегает; война зашла — стоп на текущей точке,
                // полигон съежился-вырос мимо точки — перезапуск от якоря
                let wp = soldWander.get(key);
                if (wp) {
                    wp.t = t;
                    if (t.atWar) { pt = wp.pt; soldWander.delete(key); wp = null; }
                    else if (!soldInsideAny(t, wp.pt)) { soldWander.delete(key); wp = null; }
                    else pt = wp.pt;
                }
                if (!vis.contains(pt)) continue; // цуллинг по текущей точке группки
                if (!wp && !t.atWar) {
                    const rnd = soldRand(t.id + ':w' + j);
                    wp = {
                        t: t, pt: [pt[0], pt[1]], dir: rnd() * Math.PI * 2,
                        spd: 14 + rnd() * 20, face: false, rnd: rnd
                    };
                    soldWander.set(key, wp);
                }
                keep.add(key);
                const cnt = base + (j < rem ? 1 : 0);
                const badgeN = (j === 0 && badgeFlag) ? n : 0;
                // данные драга: кластер в обеих ветках (2D-маркер и 3D-группка)
                garrIndex.set(key, { terrId: t.id, cnt: cnt, mine: !!t.mine, latlng: [pt[0], pt[1]] });
                if (!use3D) {
                    // позиция НЕ в sig (её ведёт бег); atWar в sig: состав разметки (стоять/бежать) меняется
                    soldSync(key, pt, `g|${t.color}|${j}|${cnt}|${badgeFlag}|${t.atWar ? 1 : 0}`,
                        () => solIdleHtml(t.color, cnt, badgeN, !t.atWar), [72, 48]);
                } else {
                    sold3dKeys.add(key);
                    garr3d.push({
                        key, latlng: pt, count: cnt, color: t.color,
                        state: t.atWar ? 'idle' : 'roam',
                        // стойка — лицом к зрителю (как 2D-силуэт) с детерминированным разворотом; бег — по направлению
                        yaw: wp ? wp.dir * 180 / Math.PI : 180 + (soldRand(key + ':f')() * 2 - 1) * 25,
                        badge: badgeN
                    });
                }
            }
        }

        for (const w of state.wars) {
            const sides = (w.sides || []).filter(s => s && s.mob > 0);
            if (!sides.length) continue;
            const c = warCenterOf(w);
            if (!c || !vis.contains(c)) continue;
            const key = 'w:' + w.id;
            keep.add(key);
            if (!use3D) {
                const sig = 'w|' + sides.map(s => `${s.color},${soldUp(s.mob)}`).join(';');
                soldSync(key, c, sig, () => solFightHtml(sides), [320, 110]);
                continue;
            }
            // 3D: стороны — отдельные группки лицом к центру зоны (lunge внутрь модуля);
            // искра «✦» остаётся DOM-маркером — текст/глиф читаемее, WebGL не грузит
            const cp = map.latLngToContainerPoint(c);
            const fp = figPx3D(map.getZoom());
            soldSync(key, c, `k|${w.id}`, () => '<div class="sol-group"><b class="sol-clash">\u2726</b></div>', [40, 40]);
            const lsi = [], rsi = [];
            sides.forEach((s, i) => (i % 2 === 0 ? lsi : rsi).push(s));
            const addSide = (arr, dir) => {
                for (let k = 0; k < arr.length; k++) {
                    const s = arr[k], nS = soldUp(s.mob);
                    const off = 28 + 1.5 * fp + k * (24 + 2.2 * fp);
                    const sp = L.point(cp.x + dir * off, cp.y);
                    const ll = map.containerPointToLatLng(sp);
                    const yaw = Math.atan2(cp.x - sp.x, sp.y - cp.y) * 180 / Math.PI;
                    sides3d.push({
                        key: `${key}:${dir > 0 ? 'r' : 'l'}${k}`, latlng: [ll.lat, ll.lng],
                        count: Math.min(nS, SOLDIER_CAP), color: s.color, state: 'fight',
                        yaw, badge: nS > SOLDIER_CAP ? nS : 0
                    });
                }
            };
            addSide(lsi, -1);
            addSide(rsi, 1);
        }

        if (use3D) {
            const descs = sides3d.concat(garr3d); // бой в приоритете бюджета фигурок
            const dropped = new Set(S.syncGroups(descs, keep) || []);
            for (const d of descs) {
                // бейдж «×N»: сверх CAP или когда модуль не дал группке бюджет
                const bn = dropped.has(d.key) ? d.count : d.badge;
                if (bn > 0) {
                    const bkey = d.key + ':b';
                    keep.add(bkey);
                    soldSync(bkey, d.latlng, `b|${bn}`, () => badgeHtml(bn), [64, 44]);
                }
            }
        }

        for (const key of Array.from(soldIndex.keys())) {
            if (keep.has(key)) continue;
            gSold.removeLayer(soldIndex.get(key).marker);
            soldIndex.delete(key);
            soldWander.delete(key);
        }
        for (const key of Array.from(sold3dKeys)) {
            if (!keep.has(key)) sold3dKeys.delete(key); // сам дифф и убой групп — в модуле
        }

        if (soldWander.size && !soldRaf) {
            soldTs = 0;
            soldRaf = requestAnimationFrame(soldWanderTick);
        }
    }

    // ---- драг подкреплений: старт / полёт / drop ----

    // текущая точка группки: бег (soldWander) ведёт позицию, иначе последний рендер
    function garrPos(key) {
        const w = soldWander.get(key);
        if (w && w.pt) return w.pt;
        const e = soldIndex.get(key);
        if (e && e.pos) return e.pos;
        const g = garrIndex.get(key);
        return g ? g.latlng : null;
    }

    // хит-тест своей гарнизонной группки в контейнерных пикселях:
    // 3D — raycast модуля (только 't:'-ключи с фигурками), 2D — ближайший кластер в радиусе
    function hitSoldierCluster(cx, cy) {
        if (!map || map.getZoom() < SOLD_MIN_ZOOM) return null;
        if (sold3DOn) {
            const S = window.sanySoldiers3D;
            const p = (S && S.pickGroup) ? S.pickGroup(cx, cy) : null;
            if (p && p.key && p.key.indexOf('t:') === 0) {
                const g = garrIndex.get(p.key);
                if (g && g.mine) return { key: p.key, terrId: g.terrId, cnt: g.cnt };
            }
            return null;
        }
        let bestD = DRAG_HIT_R * DRAG_HIT_R, best = null;
        for (const [key, g] of garrIndex) {
            if (!g.mine) continue;
            const pos = garrPos(key);
            if (!pos) continue;
            const cp = map.latLngToContainerPoint(pos);
            const dx = cp.x - cx, dy = cp.y - cy;
            const d2 = dx * dx + dy * dy;
            if (d2 < bestD) { bestD = d2; best = { key: key, terrId: g.terrId, cnt: g.cnt }; }
        }
        return best;
    }

    function moveDragGhost(g, clientX, clientY) {
        g.style.left = clientX + 'px';
        g.style.top = clientY + 'px';
    }

    function tryStartSoldierDrag(e) {
        if (isTouch || placement || drawing || panDrag || !map || !dotnet) return false;
        const el = map.getContainer();
        const rect = el.getBoundingClientRect();
        const hit = hitSoldierCluster(e.clientX - rect.left, e.clientY - rect.top);
        if (!hit) return false;

        const startLL = garrPos(hit.key);
        const ghost = document.createElement('div');
        ghost.className = 'sold-drag-ghost';
        const shown = Math.min(hit.cnt, 4);
        let html = '';
        for (let i = 0; i < shown; i++) html += `<i class="sol">${SOLDIER_SVG}</i>`;
        if (hit.cnt > shown) html += `<b class="sol-badge">+${hit.cnt - shown}</b>`;
        ghost.innerHTML = html;
        document.body.appendChild(ghost);
        moveDragGhost(ghost, e.clientX, e.clientY);

        drag = {
            key: hit.key, terrId: hit.terrId, cnt: hit.cnt,
            startLL: startLL ? [startLL[0], startLL[1]] : null,
            lastLL: startLL ? [startLL[0], startLL[1]] : null,
            ghost: ghost, info: null
        };
        el.classList.add('sold-dragging');
        el.classList.remove('sold-grab');

        // карта целей асинхронно: зелёный = достижима и есть место, красный = нет
        const my = drag;
        dotnet.invokeMethodAsync('OnReinforceDragStart', my.terrId).then(r => {
            if (drag !== my) return;
            my.info = r || null;
            dragTargets = new Map();
            for (const t of ((r && r.targets) || [])) dragTargets.set(String(t.id), t.ok ? 'ok' : 'full');
            applyDragClasses();
        }).catch(() => { /* drop без карты целей — движок всё проверит сам */ });
        return true;
    }

    function applyDragClasses() {
        // зоны теперь переиспользуются между render — снимаем старую подсветку
        // со всех живых зон и наносим актуальную карту целей
        for (const en of warEntries.values()) {
            if (en.zone && en.zone._path) en.zone._path.classList.remove('drop-ok', 'drop-full');
        }
        if (!dragTargets.size) return;
        for (const [id, st] of dragTargets) {
            const z = warIndex.get(id);
            if (!z || !z._path) continue;
            z._path.classList.toggle('drop-ok', st === 'ok');
            z._path.classList.toggle('drop-full', st === 'full');
        }
    }

    function clearDragClasses() {
        for (const z of warIndex.values()) {
            if (!z._path) continue;
            z._path.classList.remove('drop-ok', 'drop-full');
        }
        dragTargets = new Map();
    }

    function endDragVisual(d) {
        if (d && d.ghost) d.ghost.remove();
        if (map) map.getContainer().classList.remove('sold-dragging');
        clearDragClasses();
    }

    // после drop не давать Leaflet-клику открыть досье: одноразовый capture-флаг
    function armClickSuppress() {
        const h = ev => {
            window.removeEventListener('click', h, true);
            clearTimeout(t);
            ev.stopPropagation();
            ev.preventDefault();
        };
        const t = setTimeout(() => window.removeEventListener('click', h, true), 350);
        window.addEventListener('click', h, true);
    }

    // декоративный перелёт спрайтов: маркеры в gFx (панорама не рвёт траекторию),
    // WAAPI на внутреннем элементе; фактические счётчики перерисует push состояния
    function flySprites(fromLL, toLL, n, ms, cls) {
        if (!map || !fromLL || !toLL || !(n > 0)) return;
        const p0 = map.latLngToContainerPoint(fromLL);
        const p1 = map.latLngToContainerPoint(toLL);
        const dx = p1.x - p0.x, dy = p1.y - p0.y;
        const k = Math.max(1, Math.min(n, SOLDIER_CAP));
        const lift = Math.max(18, Math.min(46, Math.abs(dy) * 0.3 + 20));
        for (let i = 0; i < k; i++) {
            const m = L.marker(fromLL, {
                interactive: false,
                icon: L.divIcon({
                    className: 'sol-wrap',
                    html: `<i class="sol sol-fly ${cls || ''}">${SOLDIER_SVG}</i>`,
                    iconSize: [22, 30],
                    iconAnchor: [11, 15]
                })
            }).addTo(gFx);
            const el = m.getElement();
            const inner = el && el.querySelector('.sol-fly');
            const jit = (i - (k - 1) / 2) * 11;
            const done = () => { try { gFx.removeLayer(m); } catch (e) { } };
            if (inner && inner.animate) {
                const a = inner.animate([
                    { transform: 'translate(0, 0) scale(1)', opacity: 1, offset: 0 },
                    { transform: `translate(${dx * 0.5 + jit}px, ${dy * 0.5 - lift}px) scale(1.12)`, opacity: 1, offset: 0.55 },
                    { transform: `translate(${dx}px, ${dy}px) scale(0.8)`, opacity: 0.15, offset: 1 }
                ], { duration: ms, easing: 'ease-in-out', delay: i * 45 });
                a.onfinish = done;
                a.oncancel = done;
            }
            setTimeout(done, ms + i * 45 + 300); // страховка: WAAPI недоступен/прерван
        }
    }

    function flyHome(d, fromLL, n, ms) {
        const home = garrPos(d.key) || d.startLL;
        if (fromLL && home) flySprites(fromLL, home, Math.max(1, n), ms || 600, 'fly-back');
    }

    function finishSoldierDrag(e) {
        const d = drag;
        drag = null;
        const targets = dragTargets;
        endDragVisual(d);
        armClickSuppress();

        const ll = map.mouseEventToLatLng(e);
        // объём перетаскивания = вся группка: спрайты × SOLDIER_UNIT, clamp по армии
        const nominal = d.cnt * SOLDIER_UNIT;
        const count = d.info ? Math.min(nominal, d.info.army | 0) : nominal;

        // цель: зона под курсором; при нескольких попаданиях приоритет у доступной
        let unitId = null;
        const hits = [];
        for (const [id, z] of warIndex) if (latlngInZone(z, ll)) hits.push(id);
        if (hits.length) unitId = hits.find(id => targets.get(id) === 'ok') || hits[0];

        if (!unitId || count <= 0) { // мимо зон — только возвратный полёт
            flyHome(d, ll, Math.ceil(count / SOLDIER_UNIT));
            return;
        }
        dotnet.invokeMethodAsync('OnReinforceDrop', d.terrId, unitId, count).then(r => {
            const sent = (r && r.sent) | 0;
            if (sent > 0) {
                const z = warIndex.get(unitId);
                const c = z ? z.getBounds().getCenter() : ll;
                flySprites(ll, c, Math.ceil(sent / SOLDIER_UNIT), 450, 'fly-in');
            }
            const back = count - sent;
            if (back > 0) flyHome(d, ll, Math.ceil(back / SOLDIER_UNIT));
        }).catch(() => flyHome(d, ll, Math.ceil(count / SOLDIER_UNIT)));
    }

    function cancelSoldierDrag() {
        const d = drag;
        drag = null;
        endDragVisual(d);
        armClickSuppress(); // кнопку ещё держат — mouseup породит click, гасим
        flyHome(d, d.lastLL || d.startLL, d.cnt);
    }

    // ---- рендер мира: дифф war-единиц/точек/треков (образец updateTerritories) ----

    const warEntries = new Map();   // id -> { glow, zone, sig, data, rawPts: [точка] }
    const trackEntries = new Map(); // sig -> L.polyline
    const ptIndex = new Map();      // sig -> { marker, lat, lng, count } — глобальный пул звёзд/кластеров
    const PT_CELL = 48;             // пиксельная сетка кластеризации

    // отпечаток единицы: memberIds (состав зон) + длина/концы колец — дешёвая строка;
    // любое расхождение → пересборка только этой единицы
    function unitSig(w) {
        const rings = w.rings || [];
        let s = (w.memberIds || []).join(',');
        for (const r of rings) {
            if (!r.length) { s += '|0'; continue; }
            s += '|' + r.length + ':' + r[0][0] + ',' + r[0][1] + '~' + r[r.length - 1][0] + ',' + r[r.length - 1][1];
        }
        return s;
    }

    function trackSig(tr) {
        const pts = tr.pts || [];
        if (!pts.length) return '';
        return (tr.color || '') + (tr.loop ? 'L' : '') + pts.length +
            ':' + pts[0][0] + ',' + pts[0][1] + '~' + pts[pts.length - 1][0] + ',' + pts[pts.length - 1][1];
    }

    // UC-10.5: иконки одиночных точек. C# фильтрует payload (только мои непосещённые),
    // ветки visited/чужая остаются как защитный код на случай устаревших данных.
    function ptIcon(p) {
        let html, size, anchorY;
        if (p.visited) {
            html = `<span class="pt-plate pt-done" style="color:${p.color}">${PT_SVG.done}</span>`;
            size = 20; anchorY = 20;
        } else if (p.mine) {
            html = `<span class="pt-plate pt-mine">${PT_SVG.mine}</span>`;
            size = 30; anchorY = 28;
        } else {
            html = `<span class="pt-enemy" style="border-color:${p.color}"><i></i></span>`;
            size = 16; anchorY = 16;
        }
        return L.divIcon({
            className: 'ctrl-wrap',
            html: html,
            iconSize: [size, size],
            iconAnchor: [size / 2, anchorY / 2]
        });
    }

    function clusterIcon(count) {
        const big = count >= 10;
        const size = big ? 34 : 30;
        return L.divIcon({
            className: 'ctrl-wrap',
            html: '<span class="pt-plate pt-cluster' + (big ? ' lg' : '') + '">' + count + '</span>',
            iconSize: [size, size],
            iconAnchor: [size / 2, size / 2]
        });
    }

    // grid-кластеризация по пиксельной проекции: все точки всех живых war-юнитов в одну сетку;
    // bucket из 1 точки → звезда, >1 → кластер с числом. sig стабилен: для одиночных —
    // координаты (5 знаков, CSS-пульсация не сбрасывается между рендерами), для кластеров —
    // ячейка + счётчик (пересобираются только при реальном изменении состава/зума)
    function clusterPoints(zoom) {
        const buckets = new Map(); // 'cellX,cellY' -> { latSum, lngSum, count, single }
        for (const entry of warEntries.values()) {
            for (const p of (entry.rawPts || [])) {
                const pt = map.project([p.lat, p.lng], zoom);
                const key = Math.floor(pt.x / PT_CELL) + ',' + Math.floor(pt.y / PT_CELL);
                let b = buckets.get(key);
                if (!b) { b = { latSum: 0, lngSum: 0, count: 0, single: p }; buckets.set(key, b); }
                b.latSum += p.lat;
                b.lngSum += p.lng;
                b.count++;
                if (b.count > 1) b.single = null;
            }
        }
        const out = [];
        for (const [key, b] of buckets) {
            if (b.count === 1) {
                out.push({
                    sig: b.single.lat.toFixed(5) + ',' + b.single.lng.toFixed(5) + '|1',
                    lat: b.single.lat, lng: b.single.lng, count: 1, point: b.single
                });
            } else {
                out.push({
                    sig: key + '|' + b.count,
                    lat: b.latSum / b.count, lng: b.lngSum / b.count, count: b.count, point: null
                });
            }
        }
        return out;
    }

    // единая точка входа пересборки пула: дифф по sig (новый → add, прежний sig → маркер
    // не трогаем, лишние → removeLayer+delete). Идемпотентна: двойной вызов в одном тике — no-op.
    function syncPointClusters() {
        if (!map) return;
        const alive = new Set();
        for (const c of clusterPoints(map.getZoom())) {
            alive.add(c.sig);
            if (ptIndex.has(c.sig)) continue;
            const marker = c.count === 1
                ? L.marker([c.lat, c.lng], { interactive: false, icon: ptIcon(c.point) })
                : L.marker([c.lat, c.lng], {
                    interactive: true,
                    bubblingMouseEvents: false, // клик по кластеру не должен снимать выделение территории
                    icon: clusterIcon(c.count)
                });
            if (c.count > 1) {
                marker.on('click', function () {
                    const z = Math.min(map.getMaxZoom(), Math.round(map.getZoom()) + 2);
                    map.setView(this.getLatLng(), z);
                });
            }
            gPoints.addLayer(marker);
            ptIndex.set(c.sig, { marker: marker, lat: c.lat, lng: c.lng, count: c.count });
        }
        for (const [sig, slot] of Array.from(ptIndex)) {
            if (alive.has(sig)) continue;
            gPoints.removeLayer(slot.marker);
            ptIndex.delete(sig);
        }
    }

    function rebuildUnit(id, w) {
        const latlngs = ringsToLatLngs(w.rings, []);
        const glow = L.polygon(latlngs, {
            stroke: false,
            fillColor: WAR,
            fillOpacity: 0.16,
            interactive: false,   // зоны не перехватывают клики территорий
            className: 'war-glow'
        });
        const zone = L.polygon(latlngs, {
            color: WAR,
            weight: 2.5,
            dashArray: '9 7',
            fillOpacity: 0.08,
            interactive: true,
            bubblingMouseEvents: false,
            className: 'war-zone'
        });
        // обработчик вешается один раз при создании; id стабилен в замыкании,
        // данные читаются из entry.data (обновляется каждый render) — без устаревших w
        zone.on('click', e => {
            if (placement) {
                tryPlaceAt(e.latlng);
                return;
            }
            const en = warEntries.get(id);
            const d = en && en.data;
            dotnet.invokeMethodAsync(
                'OnWarClicked',
                String(d ? d.contextTerritoryId : ''),
                id
            );
        });
        gWars.addLayer(glow);
        gWars.addLayer(zone);
        return { glow: glow, zone: zone };
    }

    function render(state) {
        if (!map) return;
        // во время зум-анимации не пересоздаём слои — ждем zoomend
        if (zoomingNow) {
            renderPending = state;
            return;
        }
        var selId = state.sel || null;
        var selWar = state.selWar || null;
        var selChanged = selId !== lastSelId || selWar !== lastSelWarId;
        if (state.version === lastVersion && !selChanged) return;
        lastVersion = state.version;
        lastSelId = selId;
        lastSelWarId = selWar;

        ensurePhotoPattern();
        updateTerritories(state);
        spawnFx(state);

        const alive = new Set();
        for (const w of state.wars) {
            const id = String(w.id);
            alive.add(id);
            let entry = warEntries.get(id);
            if (!entry) {
                entry = { glow: null, zone: null, sig: '', data: null, rawPts: [] };
                warEntries.set(id, entry);
            }
            entry.data = w;

            const sig = unitSig(w);
            if (sig !== entry.sig) {
                if (entry.glow) gWars.removeLayer(entry.glow);
                if (entry.zone) gWars.removeLayer(entry.zone);
                const fresh = rebuildUnit(id, w);
                entry.glow = fresh.glow;
                entry.zone = fresh.zone;
                entry.sig = sig;
            }
            warIndex.set(id, entry.zone); // hit-тест дропа/подсветка работают и на переиспользованных зонах

            const isSel = id === selWar;
            if (entry.glow._path) entry.glow._path.classList.toggle('sel', isSel);
            if (entry.zone._path) entry.zone._path.classList.toggle('sel', isSel);

            entry.rawPts = w.points || [];
        }

        // исчезнувшие единицы (окончание/prune/переекорка): снять слои и удалить из Map;
        // их точки уходят через пересчёт глобального пула ниже (rawPts больше не собирается)
        for (const [id, entry] of Array.from(warEntries)) {
            if (alive.has(id)) continue;
            if (entry.glow) gWars.removeLayer(entry.glow);
            if (entry.zone) gWars.removeLayer(entry.zone);
            warEntries.delete(id);
            warIndex.delete(id);
        }

        syncPointClusters();

        const aliveTracks = new Set();
        for (const tr of (state.tracks || [])) {
            if (!tr.pts || tr.pts.length < 2) continue;
            const sig = trackSig(tr);
            aliveTracks.add(sig);
            if (trackEntries.has(sig)) continue;
            const line = L.polyline(tr.pts, {
                color: tr.color,
                weight: 3,
                dashArray: '6 8',
                opacity: 0.8,
                className: 'war-zone bot-track'
            });
            gTracks.addLayer(line);
            trackEntries.set(sig, line);
        }
        for (const [sig, line] of Array.from(trackEntries)) {
            if (aliveTracks.has(sig)) continue;
            gTracks.removeLayer(line);
            trackEntries.delete(sig);
        }

        renderSoldiers(state);
        applyDragClasses(); // зоны могут переиспользоваться — старые подсветки снимаются, наносятся актуальные
    }

    window.sanyMap = {
        init: function (dotnetRef, cfg) {
            dotnet = dotnetRef;
            // настоящий тач: primary input — палец. L.Browser.touch врёт на
            // десктопах с тачскрином, из-за чего ЛКМ начинает панировать.
            isTouch = ('ontouchstart' in window)
                && navigator.maxTouchPoints > 0
                && window.matchMedia('(pointer: coarse)').matches;
            map = L.map('map', {
                center: [cfg.lat, cfg.lng],
                zoom: cfg.zoom,
                zoomControl: false,
                attributionControl: true,
                dragging: isTouch,          // тач: панорама одним пальцем
                touchZoom: isTouch,         // тач: пинч
                doubleClickZoom: true,
                boxZoom: false,
                keyboard: false,
                scrollWheelZoom: true,
                // плавный зум: четверть-левелы вместо стука целыми ступенями
                zoomSnap: 0.25,
                zoomDelta: 0.5,
                wheelDebounceTime: 40,
                zoomAnimation: true,
                tapHold: true
            });
            gTerritory = gTerr();
            gWars = gTerr();
            gPoints = gTerr();
            gWalk = gTerr();
            gTracks = gTerr();
            gSold = gTerr();
            gFx = gTerr();

            // новый набор слоёв: дифф-индексы прошлой жизни указывают на мёртвые группы —
            // сбрасываем всё в базовое состояние (первый render построит заново)
            terrIndex.clear();
            warEntries.clear();
            ptIndex.clear();
            warIndex.clear();
            trackEntries.clear();
            soldIndex.clear();
            sold3dKeys.clear();
            soldWander.clear();
            soldState = null;
            seenTerr = new Map();
            seenWars = new Set();
            seenWarMembers = new Map();
            lastWarCenters = new Map();
            prevAllMembers = new Set();
            fxPrimed = false;
            lastVersion = -1;
            lastSelId = null;
            lastSelWarId = null;
            renderPending = null;
            photoPatternReady = false;

            // 3D-слой фигурок (js/soldiers3d.js, ES-модуль): готов позже/никегда —
            // слушатель 'sanySoldiers3DReady' досинхронит; при отказе остаётся 2D-путь
            const S0 = window.sanySoldiers3D;
            if (S0) S0.init(map);
            window.addEventListener('sanySoldiers3DReady', () => {
                const S = window.sanySoldiers3D;
                if (S && map) S.init(map);
                if (soldState && !zoomingNow) renderSoldiers(soldState);
            });

            const osm = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
                maxZoom: 19,
                attribution: '© OpenStreetMap contributors',
                className: 'war-tiles',
                // гладкое отдаление: не роняем старые тайлы посреди анимации,
                // держим широкий буфер за краем видимой области
                keepBuffer: 5,
                updateWhenZooming: false,
                updateWhenIdle: false,
                errorTileUrl: 'data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw=='
            });
            const sat = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
                maxZoom: 19,
                attribution: '© Esri, Maxar, Earthstar Geographics',
                keepBuffer: 5,
                updateWhenZooming: false,
                updateWhenIdle: false,
                errorTileUrl: 'data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw=='
            });
            osm.addTo(map);

            L.control.layers({ 'Ночная съёмка': osm, 'Спутник': sat }, null, { position: 'bottomleft' }).addTo(map);

            L.control.zoom({ position: 'bottomright' }).addTo(map);

            const el = map.getContainer();
            el.style.touchAction = 'none';
            el.addEventListener('contextmenu', e => e.preventDefault());

            // клик по пустому месту: снять выделение (и точку досье) / ставить вне зоны
            map.on('click', e => {
                if (placement) { tryPlaceAt(e.latlng); return; }
                if (lastSelId) dotnet.invokeMethodAsync('OnMapClicked');
            });

            // Esc: отмена драга/установки; иначе закрыть досье
            document.addEventListener('keydown', e => {
                if (e.key !== 'Escape') return;
                if (drag) {
                    cancelSoldierDrag();
                } else if (placement) {
                    stopPlacement();
                    dotnet.invokeMethodAsync('OnPlacementCancelled');
                } else if (lastSelId) {
                    dotnet.invokeMethodAsync('OnMapClicked');
                }
            });
            el.addEventListener('contextmenu', e => {
                if (placement && !e.defaultPrevented) {
                    e.preventDefault();
                    stopPlacement();
                    dotnet.invokeMethodAsync('OnPlacementCancelled');
                }
            });
            let hoverTs = 0;
            el.addEventListener('mousemove', e => {
                const rect = el.getBoundingClientRect();
                if (ghostEl) {
                    ghostEl.style.left = (e.clientX - rect.left) + 'px';
                    ghostEl.style.top = (e.clientY - rect.top) + 'px';
                    return;
                }
                // наведение на свою группку — курсор grab (троттлинг: в 3D хит-тест = raycast)
                if (isTouch || drag || drawing || panDrag || placement) return;
                const now = performance.now();
                if (now - hoverTs < 140) return;
                hoverTs = now;
                el.classList.toggle('sold-grab', !!hitSoldierCluster(e.clientX - rect.left, e.clientY - rect.top));
            });

            // drag&drop карточек построек из досье прямо на карту
            el.addEventListener('dragover', e => e.preventDefault());
            el.addEventListener('drop', e => {
                e.preventDefault();
                const ll = map.mouseEventToLatLng(e);
                dotnet.invokeMethodAsync('OnBuildingDropped', ll.lat, ll.lng);
            });

            // ховер при зуме не работает; рендер откладывается до конца зума
            map.on('zoomstart', () => {
                zoomingNow = true;
                el.classList.add('zooming');
                const S = window.sanySoldiers3D;
                if (S && sold3DOn) S.setVisible(false); // канвас гаснет на время трансформ-анимации
            });
            map.on('zoomend', () => {
                zoomingNow = false;
                el.classList.remove('zooming');
                const S = window.sanySoldiers3D;
                if (S && sold3DOn) {
                    if (soldState) renderSoldiers(soldState); // пересинхрон: масштаб/бюджет на новом зуме
                    S.setVisible(true);
                }
                // применяем последнее состояние, отложенное из-за зума
                if (renderPending) {
                    const s = renderPending;
                    renderPending = null;
                    render(s);
                }
                // кластеры зависят от зума, а render() early-return'ит по неизменной версии —
                // пересобираем всегда (дифф идемпотентен: после render(s) выше это no-op)
                syncPointClusters();
            });

            // вьюпорт-кулинг солдат: после панорамы/зума досинхроняем группы
            // (moveend идёт после zoomend; дешёвый повторный дифф по тому же состоянию)
            map.on('moveend', () => {
                if (soldState && !zoomingNow) renderSoldiers(soldState);
            });

            // --- мышь: ЛКМ = маршрут, ПКМ = панорама; ЛКМ на своей группке = драг подкрепления ---
            el.addEventListener('mousedown', e => {
                if (e.button === 0) {
                    if (tryStartSoldierDrag(e)) return; // попал в солдатика — марш не начинаем
                    startTrack();
                } else if (e.button === 2) {
                    panDrag = true;
                    prevPan = { x: e.clientX, y: e.clientY };
                    el.style.cursor = 'grabbing';
                }
            });

            window.addEventListener('mousemove', e => {
                if (drag && map) {
                    moveDragGhost(drag.ghost, e.clientX, e.clientY);
                    drag.lastLL = map.mouseEventToLatLng(e);
                    return;
                }
                if (panDrag && map) {
                    const dx = e.clientX - prevPan.x;
                    const dy = e.clientY - prevPan.y;
                    prevPan = { x: e.clientX, y: e.clientY };
                    map.panBy([-dx, -dy], { animate: false });
                    return;
                }
                if (drawing && trackLine && map) pushTrackPoint(map.mouseEventToLatLng(e));
            });

            window.addEventListener('mouseup', e => {
                if (drag && e.button === 0) {
                    finishSoldierDrag(e);
                    return;
                }
                if (panDrag) {
                    panDrag = false;
                    el.style.cursor = '';
                }
                if (drawing && e.button === 0) finishTrack();
            });

            // --- тач: режим марша = один палец ведёт маршрут ---
            el.addEventListener('touchstart', e => {
                if (marchMode && e.touches.length === 1 && !touchDrawing) {
                    e.preventDefault();
                    touchDrawing = true;
                    startTrack();
                }
            }, { passive: false });

            el.addEventListener('touchmove', e => {
                if (touchDrawing && marchMode && e.touches.length === 1) {
                    e.preventDefault();
                    const t = e.touches[0];
                    pushTrackPoint(latlngFromClient(t.clientX, t.clientY));
                }
            }, { passive: false });

            const endTouch = e => {
                if (touchDrawing) {
                    e.preventDefault();
                    touchDrawing = false;
                    finishTrack();
                }
            };
            el.addEventListener('touchend', endTouch, { passive: false });
            el.addEventListener('touchcancel', endTouch, { passive: false });

            const fit = () => { if (map) map.invalidateSize(); };
            fit();
            requestAnimationFrame(fit);
        },

        invalidateSize: function () {
            if (!map) return;
            const fit = function () { if (map) map.invalidateSize(); };
            fit();
            requestAnimationFrame(fit);
        },

        // включение/выключение режима марша (FAB)
        setMarchMode: function (on) {
            marchMode = on;
            if (!map) return;
            if (on) {
                map.dragging.disable();
                map.touchZoom.disable();
                map.doubleClickZoom.disable();
            } else {
                cancelTrack();
                touchDrawing = false;
                if (isTouch) {
                    map.dragging.enable();
                    map.touchZoom.enable();
                    map.doubleClickZoom.enable();
                }
            }
        },

        // включение/выключение режима размещения из UI (Blazor)
        setPlacement: function (terrId, type, on) {
            if (on) setPlacement(terrId, type);
            else stopPlacement();
        },

        pushState: function (json) {
            try { render(JSON.parse(json)); } catch (e) { console.error(e); }
        },
        centerOnTerritory: function (id) {
            if (!map) return;

            const entry = terrIndex.get(String(id));
            if (!entry || !entry.polys.length) return;

            const bounds = L.latLngBounds([]);

            for (const poly of entry.polys) {
                bounds.extend(poly.getBounds());
            }

            if (bounds.isValid()) {
                map.flyToBounds(bounds, {
                    padding: [35, 35],
                    maxZoom: 16,
                    duration: 0.8
                });
            }
        },

        centerOnWar: function (id) {
            if (!map) return;

            const zone = warIndex.get(String(id));
            if (!zone) return;

            map.flyToBounds(zone.getBounds(), {
                padding: [35, 35],
                maxZoom: 16,
                duration: 0.8
            });
        },

        flyTo: function (lat, lng, zoom) {
            if (map) map.flyTo([lat, lng], zoom || map.getZoom(), { duration: 0.8 });
        }
    };
})();
