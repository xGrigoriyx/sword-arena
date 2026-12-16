// Сервер игры "Арена мечей 3D"
// Запуск: npm install && npm start  → открыть http://localhost:3000

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(__dirname + '/public'));
// 3D-движок Three.js раздаём со своего сервера
app.use('/three', express.static(__dirname + '/node_modules/three/build'));

// ---------- Настройки игры ----------
const ARENA_W = 1200;
const ARENA_H = 800;
const PLAYER_R = 22;          // радиус игрока (20 единиц = 1 метр)
const SPEED = 220;            // скорость (единиц/сек)
const MAX_HP = 100;
const KNOCKBACK = 120;
const RESPAWN_TIME = 3000;
const TICK_RATE = 30;

// Виды атак (базовые значения для меча)
const ATTACKS = {
  // обычный горизонтальный удар
  normal: { dur: 260, cd: 450, dmg: 25, blockDmg: 5, range: 75, arc: Math.PI / 2.2, kb: 1, dodgeable: true },
  // выпад: рывок вперёд и укол на большую дистанцию, узкий
  lunge: { dur: 320, cd: 1000, dmg: 20, blockDmg: 5, range: 135, arc: Math.PI / 5, kb: 0.8, dodgeable: true, dash: 450 },
  // сильный удар сверху: нужно зарядить, пробивает щит, наклоном не увернуться
  heavy: { dur: 400, cd: 900, dmg: 45, blockDmg: 15, range: 90, arc: Math.PI / 1.6, kb: 2.2, dodgeable: false },
};
// Оружие: множители к базовым атакам
const WEAPONS = {
  sword:  { name: 'Меч',    dmg: 1,    range: 1,    arc: 1,    dur: 1,    cd: 1,   kb: 1,   block: 1,   speed: 1,    lungeDmg: 1,   lungeRange: 1 },
  axe:    { name: 'Топор',  dmg: 1.35, range: 0.95, arc: 1.15, dur: 1.25, cd: 1.4, kb: 1.3, block: 2.2, speed: 0.95, lungeDmg: 0.9, lungeRange: 0.85 },
  spear:  { name: 'Копьё',  dmg: 0.85, range: 1.55, arc: 0.55, dur: 1.05, cd: 1.1, kb: 0.9, block: 1,   speed: 0.97, lungeDmg: 1.4, lungeRange: 1.35 },
  mace:   { name: 'Булава', dmg: 1.2,  range: 0.9,  arc: 1.1,  dur: 1.35, cd: 1.5, kb: 2.3, block: 1.6, speed: 0.9,  lungeDmg: 0.8, lungeRange: 0.8 },
  dagger: { name: 'Кинжал', dmg: 0.6,  range: 0.7,  arc: 1.2,  dur: 0.7,  cd: 0.5, kb: 0.6, block: 0.8, speed: 1.12, lungeDmg: 0.9, lungeRange: 0.9 },
};
const HEAVY_CHARGE = 600;     // сколько держать ЛКМ для сильного удара (мс)
const BEND_ANGLE = 1.45;      // наклон камеры (рад, ~83°), при котором тело прогибается и уклоняется
const MAX_PITCH = 1.52;
const JUMP_V = 7;             // скорость прыжка (м/с)
const GRAVITY = 22;

// Реактивный ранец: даётся за серию убийств
const JET_STREAK = Number(process.env.JET_STREAK) || 3;          // убийств подряд (игроки и звери) без смерти
const JET_TIME = 10000;        // сколько длится полёт
const JET_SPEED = 1.9;         // во сколько раз быстрее бега
const JET_DMG = 30;            // удар мечом-тараном
const JET_MIN_Z = 0.4, JET_MAX_Z = 7, JET_START_Z = 1.3;

const COLORS = ['#e74c3c', '#3498db', '#2ecc71', '#f1c40f', '#9b59b6', '#e67e22', '#1abc9c', '#ff6b9d'];
const players = {};
const rnd = (a, b) => a + Math.random() * (b - a);
const clampX = x => Math.max(PLAYER_R, Math.min(ARENA_W - PLAYER_R, x));
const clampY = y => Math.max(PLAYER_R, Math.min(ARENA_H - PLAYER_R, y));

// ---------- Зрители на трибунах ----------
// Вместо трибун — гиганты за стенами арены (около 14 м ростом). h — высота руки, откуда летят предметы.
const spectators = [];
for (const side of [-1, 1]) {
  for (let mx = -24; mx <= 24; mx += 8) {                 // вдоль северной и южной стен
    spectators.push({ x: Math.round((mx + rnd(-1.2, 1.2) + 30) * 20), y: Math.round((side * 25.5 + 20) * 20), h: 9, c: Math.floor(Math.random() * 8), side });
  }
  for (const mz of [-11, 0, 11]) {                         // вдоль восточной и западной стен
    spectators.push({ x: Math.round((side * 35.5 + 30) * 20), y: Math.round((mz + rnd(-1, 1) + 20) * 20), h: 9, c: Math.floor(Math.random() * 8), side: side * 2 });
  }
}
const THROWABLES = {
  egg:     { dmg: 5,  radius: 36, weight: 36 },
  stone:   { dmg: 12, radius: 34, weight: 22 },
  banana:  { dmg: 0,  radius: 0,  weight: 28 },
  molotov: { dmg: 0,  radius: 0,  weight: 14 },
};
const SLIP_TIME = 1500;
const BANANA_LIFE = 25000;
const MAX_BANANAS = 8;
let projectiles = [];
let bananas = [];
let bananaId = 1;
let nextThrow = Date.now() + 4000;

// Огонь от коктейля Молотова
const FIRE_RADIUS = 46;       // ~2.3 м
const FIRE_TIME = 6500;
const FIRE_DMG = 4;           // каждые 0.5 с
let fires = [];
let fireId = 1;
let nextFireTick = 0;

// Брошенные щиты
const SHIELD_SPEED = 650;
const SHIELD_OUT = 550;       // мс полёта вперёд, потом летит обратно
const SHIELD_DMG = 15;
let shields = [];
let shieldId = 1;

// Колесница
let chariot = null;
let nextChariot = Date.now() + (process.env.FAST_EVENTS ? 3000 : rnd(30000, 45000));
const CHARIOT_SPEED = 380;
const CHARIOT_HALF_W = 46;
const CHARIOT_DMG = 30;

// Звери из потайных люков
const HATCHES = [[180, 160], [1020, 160], [180, 640], [1020, 640], [600, 110], [600, 690]];
const BEASTS = {
  wolf: { name: 'Волк',  hp: 35, speed: 235, dmg: 6,  bite: 1150,  reach: 42, kb: 60,  feed: '🐺 Волк загрыз' },
  boar: { name: 'Кабан', hp: 60, speed: 185, dmg: 12, bite: 1700, reach: 46, kb: 260, feed: '🐗 Кабан затоптал', charge: 430 },
};
let beasts = [];
let beastId = 1;
let nextBeasts = Date.now() + (process.env.FAST_EVENTS ? (process.env.NO_BEASTS ? 1e12 : 1500) : rnd(18000, 28000));
const MAX_BEASTS = 4;

function pickThrowable() {
  const total = Object.values(THROWABLES).reduce((s, t) => s + t.weight, 0);
  let r = Math.random() * total;
  for (const [k, t] of Object.entries(THROWABLES)) { if ((r -= t.weight) < 0) return k; }
  return 'egg';
}

function killPlayer(t, now) {
  t.hp = 0;
  t.dead = true;
  t.deaths++;
  t.respawnAt = now + RESPAWN_TIME;
  t.charging = false;
  t.fallenUntil = 0;
  t.streak = 0;
  t.hasJetpack = false;
  t.flyUntil = 0;
}

// Засчитать убийство в серию; за каждые JET_STREAK — ранец
function addStreak(p, now) {
  if (!p || p.dead) return;
  p.streak = (p.streak || 0) + 1;
  if (p.streak % JET_STREAK === 0 && !p.hasJetpack && !(now < p.flyUntil)) {
    p.hasJetpack = true;
    io.emit('jetReady', { id: p.id });
    io.emit('feed', `🚀 ${p.name} получил реактивный ранец! (серия ${p.streak})`);
  }
}

// Урон от окружения (колесница, звери, огонь, щит)
const ENV_FEED = {
  chariot: n => `🐎 Колесница переехала ${n}`,
  fire: n => `🔥 ${n} сгорел заживо`,
  wolf: n => `${BEASTS.wolf.feed} ${n}`,
  boar: n => `${BEASTS.boar.feed} ${n}`,
};
function envDamage(t, dmg, now, cause, attacker) {
  if (t.dead) return;
  t.hp -= dmg;
  const killed = t.hp <= 0;
  io.emit('dmg', { id: t.id, x: t.x, y: t.y, dmg, cause, killed });
  if (killed) {
    killPlayer(t, now);
    if (attacker) { attacker.kills++; io.emit('feed', cause === 'jet' ? `🚀 ${attacker.name} насадил на меч ${t.name}` : `🛡️ ${attacker.name} сбил щитом ${t.name}`); addStreak(attacker, now); }
    else io.emit('feed', ENV_FEED[cause] ? ENV_FEED[cause](t.name) : `💀 ${t.name} погиб`);
  }
}
function damageBeast(b, dmg, now, killer, kx, ky) {
  b.hp -= dmg;
  if (kx !== undefined) { b.vx += kx; b.vy += ky; }
  io.emit('bhit', { id: b.id, x: b.x, y: b.y, dmg });
  if (b.hp <= 0) {
    beasts = beasts.filter(x => x !== b);
    io.emit('bdie', { id: b.id, x: b.x, y: b.y });
    io.emit('feed', killer ? `⚔️ ${killer.name} убил: ${BEASTS[b.kind].name}` : `💀 ${BEASTS[b.kind].name} погиб`);
    addStreak(killer, now);
    if (Math.random() < 0.4) io.emit('boo', { side: 0, x: b.x, y: b.y, laugh: true });
  }
}

function crowdThrow(now) {
  const targets = Object.values(players).filter(p => !p.dead);
  if (!targets.length || !spectators.length) return;
  const t = targets[Math.floor(Math.random() * targets.length)];
  const si = Math.floor(Math.random() * spectators.length);
  const s = spectators[si];
  let kind = pickThrowable();
  if (kind === 'banana' && bananas.length >= MAX_BANANAS) kind = 'egg';
  const dist = Math.hypot(t.x - s.x, t.y - s.y);
  const dur = Math.round(900 + dist * 0.6);
  const lead = dur / 1000 * 0.7;
  const scatter = kind === 'banana' ? 45 : kind === 'molotov' ? 30 : 16;
  const tx = Math.max(10, Math.min(ARENA_W - 10, t.x + t.input.mx * SPEED * lead + (Math.random() - 0.5) * 2 * scatter));
  const ty = Math.max(10, Math.min(ARENA_H - 10, t.y + t.input.my * SPEED * lead + (Math.random() - 0.5) * 2 * scatter));
  projectiles.push({ kind, tx, ty, land: now + dur, by: si });
  io.emit('throw', { kind, spec: si, sx: s.x, sy: s.y, sh: s.h + 1.6, tx, ty, dur });
  if (Math.random() < 0.25) io.emit('boo', { side: s.side, x: s.x, y: s.y });
}

function resolveProjectiles(now) {
  const landed = projectiles.filter(p => now >= p.land);
  if (!landed.length) return;
  projectiles = projectiles.filter(p => now < p.land);
  for (const pr of landed) {
    const T = THROWABLES[pr.kind];
    if (pr.kind === 'banana') {
      bananas.push({ id: bananaId++, x: Math.round(pr.tx), y: Math.round(pr.ty), until: now + BANANA_LIFE, rot: +(Math.random() * 6.28).toFixed(2) });
      io.emit('impact', { kind: 'banana', x: pr.tx, y: pr.ty });
      emitBananas();
      continue;
    }
    if (pr.kind === 'molotov') {
      fires.push({ id: fireId++, x: Math.round(pr.tx), y: Math.round(pr.ty), until: now + FIRE_TIME });
      io.emit('impact', { kind: 'molotov', x: pr.tx, y: pr.ty });
      continue;
    }
    let best = null, bestD = T.radius;
    for (const p of Object.values(players)) {
      if (p.dead || p.z > 1.6) continue;
      const d = Math.hypot(p.x - pr.tx, p.y - pr.ty);
      if (d < bestD) { best = p; bestD = d; }
    }
    if (best) {
      best.hp -= T.dmg;
      if (pr.kind === 'stone') {
        const a = Math.random() * Math.PI * 2;
        best.vx += Math.cos(a) * 150; best.vy += Math.sin(a) * 150;
      }
      let killed = false;
      if (best.hp <= 0) {
        killPlayer(best, now);
        killed = true;
        io.emit('feed', pr.kind === 'stone' ? `🪨 Зрители забили камнями ${best.name}` : `🥚 Зрители закидали яйцами ${best.name}`);
      }
      io.emit('impact', { kind: pr.kind, x: best.x, y: best.y, hitId: best.id, dmg: T.dmg, killed });
    } else {
      io.emit('impact', { kind: pr.kind, x: pr.tx, y: pr.ty });
    }
  }
}

function emitBananas(target = io) {
  target.emit('bananas', bananas.map(b => ({ id: b.id, x: b.x, y: b.y, rot: b.rot })));
}

function checkBananas(now) {
  const before = bananas.length;
  bananas = bananas.filter(b => b.until > now);
  for (const p of Object.values(players)) {
    if (p.dead || p.z > 0.1 || now < p.fallenUntil) continue;
    const moving = Math.hypot(p.input.mx, p.input.my) > 0.1 || Math.hypot(p.vx, p.vy) > 60;
    if (!moving) continue;
    const i = bananas.findIndex(b => Math.hypot(b.x - p.x, b.y - p.y) < 20);
    if (i < 0) continue;
    bananas.splice(i, 1);
    p.fallenUntil = now + SLIP_TIME;
    p.charging = false;
    const l = Math.hypot(p.input.mx, p.input.my) || 1;
    p.vx += p.input.mx / l * 260; p.vy += p.input.my / l * 260;
    io.emit('slip', { id: p.id, x: p.x, y: p.y });
    io.emit('feed', `🍌 ${p.name} поскользнулся на банане!`);
    io.emit('boo', { side: Math.random() < 0.5 ? -1 : 1, x: p.x, y: p.y, laugh: true });
  }
  if (bananas.length !== before) emitBananas();
}

// ---------- Огонь ----------
function updateFires(now) {
  fires = fires.filter(f => f.until > now);
  if (now < nextFireTick) return;
  nextFireTick = now + 500;
  for (const f of fires) {
    for (const p of Object.values(players)) {
      if (p.dead || p.z > 1) continue;
      if (Math.hypot(p.x - f.x, p.y - f.y) < FIRE_RADIUS + PLAYER_R * 0.5) {
        p.burningUntil = now + 900;
        envDamage(p, FIRE_DMG, now, 'fire');
      }
    }
    for (const b of [...beasts]) {
      if (now < b.emergeUntil) continue;
      if (Math.hypot(b.x - f.x, b.y - f.y) < FIRE_RADIUS) { b.burningUntil = now + 900; damageBeast(b, FIRE_DMG * 2, now, null); }
    }
  }
}

// ---------- Брошенный щит ----------
function updateShields(now, dt) {
  for (const s of [...shields]) {
    const owner = players[s.owner];
    if (!owner || owner.dead || now - s.t0 > 4000) {
      if (owner) owner.hasShield = true;
      shields = shields.filter(x => x !== s);
      continue;
    }
    if (s.phase === 'out') {
      s.x += s.vx * dt; s.y += s.vy * dt;
      if (now - s.t0 > SHIELD_OUT || s.x < 10 || s.x > ARENA_W - 10 || s.y < 10 || s.y > ARENA_H - 10) { s.phase = 'back'; s.hit.clear(); }
    } else {
      const dx = owner.x - s.x, dy = owner.y - s.y, d = Math.hypot(dx, dy);
      if (d < 28) {                                     // поймал
        owner.hasShield = true;
        shields = shields.filter(x => x !== s);
        io.emit('catch', { id: owner.id, x: owner.x, y: owner.y });
        continue;
      }
      const sp = SHIELD_SPEED * 1.1;
      s.x += dx / d * sp * dt; s.y += dy / d * sp * dt;
    }
    s.x = Math.max(5, Math.min(ARENA_W - 5, s.x)); s.y = Math.max(5, Math.min(ARENA_H - 5, s.y));
    // попадание по игрокам
    for (const t of Object.values(players)) {
      if (t.id === s.owner || t.dead || t.z > 1.8 || s.hit.has(t.id)) continue;
      if (Math.hypot(t.x - s.x, t.y - s.y) > PLAYER_R + 14) continue;
      s.hit.add(t.id);
      const dirA = Math.atan2(t.y - s.y, t.x - s.x);
      const toShield = Math.atan2(s.y - t.y, s.x - t.x);
      const blocked = t.blocking && angleDiff(toShield, t.angle) < Math.PI / 2.5;
      t.vx += Math.cos(dirA) * (blocked ? 150 : 380); t.vy += Math.sin(dirA) * (blocked ? 150 : 380);
      if (blocked) {
        t.hp = Math.max(1, t.hp - 3);   // принял щитом в щит — почти не больно
        io.emit('hit', { id: t.id, by: owner.id, x: t.x, y: t.y, blocked: true, dmg: 3, type: 'shield', killed: false });
      } else envDamage(t, SHIELD_DMG, now, 'shield', owner);
      if (s.phase === 'out') { s.phase = 'back'; }      // отскочил — летит обратно
    }
    for (const b of [...beasts]) {
      if (now < b.emergeUntil || s.hit.has('b' + b.id)) continue;
      if (Math.hypot(b.x - s.x, b.y - s.y) > 40) continue;
      s.hit.add('b' + b.id);
      const a = Math.atan2(b.y - s.y, b.x - s.x);
      damageBeast(b, SHIELD_DMG * 1.5, now, owner, Math.cos(a) * 400, Math.sin(a) * 400);
      if (s.phase === 'out') s.phase = 'back';
    }
  }
}

// ---------- Колесница ----------
function spawnChariot(now) {
  let x0, y0, x1, y1;
  if (Math.random() < 0.55) {                         // вдоль арены
    y0 = y1 = rnd(90, ARENA_H - 90);
    if (Math.random() < 0.5) { x0 = -60; x1 = ARENA_W + 60; } else { x0 = ARENA_W + 60; x1 = -60; }
  } else {                                            // поперёк
    x0 = x1 = rnd(120, ARENA_W - 120);
    if (Math.random() < 0.5) { y0 = -60; y1 = ARENA_H + 60; } else { y0 = ARENA_H + 60; y1 = -60; }
  }
  const dur = Math.hypot(x1 - x0, y1 - y0) / CHARIOT_SPEED * 1000;
  const warn = 1600;
  chariot = { x0, y0, x1, y1, start: now + warn, dur, hit: new Set() };
  io.emit('chariot', { x0, y0, x1, y1, warn, dur });
  io.emit('feed', '⚠️ Колесница! Уходи с дороги!');
}
function updateChariot(now) {
  if (!chariot) {
    if (now >= nextChariot && Object.values(players).some(p => !p.dead)) spawnChariot(now);
    return;
  }
  const c = chariot;
  const t = (now - c.start) / c.dur;
  if (t < 0) return;
  if (t > 1) { chariot = null; nextChariot = now + rnd(40000, 70000); return; }
  const x = c.x0 + (c.x1 - c.x0) * t, y = c.y0 + (c.y1 - c.y0) * t;
  const len = Math.hypot(c.x1 - c.x0, c.y1 - c.y0), ux = (c.x1 - c.x0) / len, uy = (c.y1 - c.y0) / len;
  const check = (ex, ey) => {
    const rx = ex - x, ry = ey - y;
    const along = rx * ux + ry * uy, side = -rx * uy + ry * ux;
    return along > -70 && along < 60 && Math.abs(side) < CHARIOT_HALF_W;
  };
  for (const p of Object.values(players)) {
    if (p.dead || p.z > 1.4 || c.hit.has(p.id) || !check(p.x, p.y)) continue;
    c.hit.add(p.id);
    const side = -(p.x - x) * uy + (p.y - y) * ux;
    const s = side >= 0 ? 1 : -1;
    p.vx += ux * 450 + -uy * s * 420; p.vy += uy * 450 + ux * s * 420;
    p.fallenUntil = now + 1300;
    p.charging = false;
    envDamage(p, CHARIOT_DMG, now, 'chariot');
  }
  for (const b of [...beasts]) {
    if (c.hit.has('b' + b.id) || !check(b.x, b.y)) continue;
    c.hit.add('b' + b.id);
    damageBeast(b, 100, now, null, ux * 500, uy * 500);
  }
}

// ---------- Звери ----------
function spawnBeasts(now) {
  const i = Math.floor(Math.random() * HATCHES.length);
  const [hx, hy] = HATCHES[i];
  const n = Math.min(MAX_BEASTS - beasts.length, 1 + Math.floor(Math.random() * 2));
  if (n <= 0) return;
  io.emit('hatch', { i });
  for (let k = 0; k < n; k++) {
    const kind = Math.random() < 0.6 ? 'wolf' : 'boar';
    const B = BEASTS[kind];
    beasts.push({
      id: beastId++, kind, hp: B.hp, x: hx + rnd(-15, 15), y: hy + rnd(-15, 15), angle: rnd(0, 6.28),
      vx: 0, vy: 0, emergeUntil: now + 700 + k * 350, nextBite: 0, until: now + rnd(25000, 32000),
      chargeUntil: 0, nextCharge: now + 2000, burningUntil: 0,
    });
  }
  io.emit('feed', '🕳️ Из люка вылезли звери!');
}
function updateBeasts(now, dt) {
  if (now >= nextBeasts) {
    if (Object.values(players).some(p => !p.dead)) spawnBeasts(now);
    nextBeasts = now + rnd(28000, 45000);
  }
  for (const b of [...beasts]) {
    if (now > b.until) {                             // уходят обратно под землю
      beasts = beasts.filter(x => x !== b);
      io.emit('bgone', { id: b.id, x: b.x, y: b.y });
      continue;
    }
    const B = BEASTS[b.kind];
    if (now < b.emergeUntil) continue;
    // ближайший живой игрок
    let tgt = null, td = 1e9;
    for (const p of Object.values(players)) {
      if (p.dead) continue;
      const d = Math.hypot(p.x - b.x, p.y - b.y);
      if (d < td) { td = d; tgt = p; }
    }
    let mvx = 0, mvy = 0;
    if (tgt) {
      const dx = tgt.x - b.x, dy = tgt.y - b.y;
      const want = Math.atan2(dy, dx);
      // плавный поворот
      let da = want - b.angle; while (da > Math.PI) da -= 6.283; while (da < -Math.PI) da += 6.283;
      b.angle += Math.max(-6 * dt, Math.min(6 * dt, da));
      let sp = B.speed;
      if (B.charge && now >= b.nextCharge && td < 280 && td > 80) { b.chargeUntil = now + 800; b.nextCharge = now + 3500; }
      if (now < b.chargeUntil) sp = B.charge;
      if (td > B.reach - 6) { mvx = Math.cos(b.angle) * sp; mvy = Math.sin(b.angle) * sp; }
      // укус / таран
      if (td < B.reach + PLAYER_R * 0.5 && now >= b.nextBite && tgt.z < 1.2) {
        b.nextBite = now + B.bite;
        const toBeast = Math.atan2(b.y - tgt.y, b.x - tgt.x);
        const blocked = tgt.blocking && angleDiff(toBeast, tgt.angle) < Math.PI / 2.5;
        const a = Math.atan2(dy, dx);
        tgt.vx += Math.cos(a) * B.kb * (blocked ? 0.4 : 1); tgt.vy += Math.sin(a) * B.kb * (blocked ? 0.4 : 1);
        io.emit('bite', { id: b.id });
        if (blocked) { tgt.hp = Math.max(1, tgt.hp - 2); io.emit('hit', { id: tgt.id, by: 'b' + b.id, x: tgt.x, y: tgt.y, blocked: true, dmg: 2, type: 'bite', killed: false }); }
        else envDamage(tgt, B.dmg, now, b.kind);
      }
    }
    b.x += (mvx + b.vx) * dt; b.y += (mvy + b.vy) * dt;
    const fr = Math.pow(0.82, dt * 30); b.vx *= fr; b.vy *= fr;
    b.x = clampX(b.x); b.y = clampY(b.y);
  }
  // звери не залезают друг в друга
  for (let i = 0; i < beasts.length; i++) for (let j = i + 1; j < beasts.length; j++) {
    const a = beasts[i], c = beasts[j];
    const dx = c.x - a.x, dy = c.y - a.y, d = Math.hypot(dx, dy) || 0.01, ov = 34 - d;
    if (ov > 0) { a.x -= dx / d * ov / 2; a.y -= dy / d * ov / 2; c.x += dx / d * ov / 2; c.y += dy / d * ov / 2; }
  }
}

// Таран мечом в полёте: острие вытянуто вперёд
function jetRam(p, now) {
  const fx = Math.cos(p.angle), fy = Math.sin(p.angle);
  const tryHit = (tx, ty, tz, key) => {
    const rx = tx - p.x, ry = ty - p.y;
    const along = rx * fx + ry * fy, side = Math.abs(-rx * fy + ry * fx);
    if (along < 0 || along > 120 || side > 34) return false;
    if (Math.abs(tz - p.z) > 1.5) return false;
    if (p.ramHits[key] > now) return false;
    p.ramHits[key] = now + 900;
    return true;
  };
  for (const t of Object.values(players)) {
    if (t.id === p.id || t.dead || !tryHit(t.x, t.y, t.z, t.id)) continue;
    const toAttacker = Math.atan2(p.y - t.y, p.x - t.x);
    const blocked = t.blocking && angleDiff(toAttacker, t.angle) < Math.PI / 2.5;
    t.vx += fx * (blocked ? 200 : 500); t.vy += fy * (blocked ? 200 : 500);
    if (blocked) {
      t.hp = Math.max(1, t.hp - 8);
      io.emit('hit', { id: t.id, by: p.id, x: t.x, y: t.y, blocked: true, dmg: 8, type: 'jet', killed: false });
    } else {
      t.fallenUntil = Math.max(t.fallenUntil, now + 900);
      envDamage(t, JET_DMG, now, 'jet', p);
    }
  }
  for (const b of [...beasts]) {
    if (now < b.emergeUntil || !tryHit(b.x, b.y, 0, 'b' + b.id)) continue;
    damageBeast(b, JET_DMG * 1.5, now, p, fx * 500, fy * 500);
  }
}

function randomSpawn() {
  return {
    x: PLAYER_R + Math.random() * (ARENA_W - PLAYER_R * 2),
    y: PLAYER_R + Math.random() * (ARENA_H - PLAYER_R * 2),
  };
}

function angleDiff(a, b) {
  let d = a - b;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return Math.abs(d);
}

function attackParams(p, type) {
  const A = ATTACKS[type], W = WEAPONS[p.weapon] || WEAPONS.sword;
  const lunge = type === 'lunge';
  return {
    dur: A.dur * W.dur, cd: A.cd * W.cd,
    dmg: Math.round(A.dmg * W.dmg * (lunge ? W.lungeDmg : 1)),
    blockDmg: Math.round(A.blockDmg * W.block),
    range: A.range * W.range * (lunge ? W.lungeRange : 1),
    arc: Math.min(Math.PI * 0.95, A.arc * W.arc),
    kb: A.kb * W.kb, dodgeable: A.dodgeable, dash: A.dash,
  };
}

function isSwinging(p, now) {
  return now - p.swingStart < p.atkDur;
}

function doAttack(p, type, now) {
  const A = attackParams(p, type);
  p.atk = type;
  p.atkDur = A.dur;
  p.swingStart = now;
  p.nextAttack = now + A.cd;
  if (A.dash) {
    p.vx += Math.cos(p.angle) * A.dash;
    p.vy += Math.sin(p.angle) * A.dash;
  }

  for (const id in players) {
    if (id === p.id) continue;
    const t = players[id];
    if (t.dead) continue;
    const dx = t.x - p.x, dy = t.y - p.y;
    const dist = Math.hypot(dx, dy);
    if (dist > A.range + PLAYER_R) continue;
    const toTarget = Math.atan2(dy, dx);
    if (angleDiff(toTarget, p.angle) > A.arc / 2) continue;

    // Уклонение: тело прогнуто на 90° вперёд или назад
    if (A.dodgeable && t.bent) {
      io.emit('dodge', { id: t.id, by: p.id, x: t.x, y: t.y });
      continue;
    }

    const toAttacker = Math.atan2(-dy, -dx);
    const blocked = t.blocking && angleDiff(toAttacker, t.angle) < Math.PI / 2.5;
    const dmg = blocked ? A.blockDmg : A.dmg;
    t.hp -= dmg;
    const kb = KNOCKBACK * A.kb * (blocked ? 0.6 : 1);
    t.vx += Math.cos(toTarget) * kb * 4;
    t.vy += Math.sin(toTarget) * kb * 4;
    if (type === 'heavy' && blocked) t.blockBrokenUntil = now + 700; // щит выбит
    const killed = t.hp <= 0;
    io.emit('hit', { id: t.id, by: p.id, x: t.x, y: t.y, blocked, dmg, type, killed });

    if (killed) {
      killPlayer(t, now);
      p.kills++;
      const how = type === 'heavy' ? 'раздавил' : type === 'lunge' ? 'проткнул' : 'победил';
      io.emit('feed', `⚔️ ${p.name} ${how} ${t.name}`);
      addStreak(p, now);
    }
  }
  // по зверям
  for (const b of [...beasts]) {
    if (now < b.emergeUntil) continue;
    const dx = b.x - p.x, dy = b.y - p.y;
    if (Math.hypot(dx, dy) > A.range + 18) continue;
    const toTarget = Math.atan2(dy, dx);
    if (angleDiff(toTarget, p.angle) > A.arc / 2) continue;
    const kb = KNOCKBACK * A.kb * 4;
    damageBeast(b, A.dmg, now, p, Math.cos(toTarget) * kb, Math.sin(toTarget) * kb);
  }
}

function canAttack(p, now) {
  return !(now < p.flyUntil) && !p.dead && !p.blocking && !p.bent && now >= p.nextAttack && now >= p.fallenUntil;
}

io.on('connection', (socket) => {
  // Сразу показываем зрителей, люки и бананы, даже до входа в бой
  socket.emit('crowd', spectators.map(s => [s.x, s.y, s.h, s.c, s.side]));
  socket.emit('hatches', HATCHES);
  emitBananas(socket);

  socket.on('join', (data) => {
    const rawName = typeof data === 'object' && data ? data.name : data;
    const weapon = typeof data === 'object' && data && WEAPONS[data.weapon] ? data.weapon : 'sword';
    const name = String(rawName || 'Воин').trim().slice(0, 16) || 'Воин';
    const usedColors = Object.values(players).map(p => p.color);
    const color = COLORS.find(c => !usedColors.includes(c)) || COLORS[Math.floor(Math.random() * COLORS.length)];
    players[socket.id] = {
      id: socket.id, name, color, weapon,
      ...randomSpawn(), z: 0, vz: 0,
      angle: 0, pitch: 0, hp: MAX_HP,
      kills: 0, deaths: 0,
      atk: 'normal', atkDur: 260, swingStart: 0, nextAttack: 0, nextWeapon: 0,
      charging: false, chargeStart: 0, blockBrokenUntil: 0, fallenUntil: 0, burningUntil: 0,
      hasShield: true, streak: 0, hasJetpack: !!process.env.GIVE_JET, flyUntil: 0, ramHits: {},
      blocking: false, bent: false, dead: false, respawnAt: 0,
      vx: 0, vy: 0, // отбрасывание и рывки
      input: { mx: 0, my: 0, angle: 0, pitch: 0, block: false, fly: 0 },
    };
    socket.emit('welcome', {
      id: socket.id, arena: { w: ARENA_W, h: ARENA_H }, maxHp: MAX_HP,
      heavyCharge: HEAVY_CHARGE, bendAngle: BEND_ANGLE, maxPitch: MAX_PITCH,
      weapons: Object.fromEntries(Object.entries(WEAPONS).map(([k, w]) => [k, w.name])),
    });
    emitBananas(socket);
    io.emit('feed', `${name} вошёл на арену (${WEAPONS[weapon].name})`);
  });

  socket.on('weapon', (w) => {
    const p = players[socket.id];
    const now = Date.now();
    if (!p || !WEAPONS[w] || p.weapon === w || now < p.nextWeapon || isSwinging(p, now)) return;
    p.weapon = w;
    p.charging = false;
    p.nextWeapon = now + 800;
    p.nextAttack = Math.max(p.nextAttack, now + 400);
  });

  socket.on('input', (inp) => {
    const p = players[socket.id];
    if (!p || typeof inp !== 'object') return;
    let mx = Number(inp.mx) || 0, my = Number(inp.my) || 0;
    const l = Math.hypot(mx, my);
    if (l > 1) { mx /= l; my /= l; }
    p.input.mx = mx;
    p.input.my = my;
    p.input.block = !!inp.block;
    p.input.fly = Math.max(-1, Math.min(1, Number(inp.fly) || 0));
    if (Number.isFinite(inp.angle)) p.input.angle = inp.angle;
    if (Number.isFinite(inp.pitch)) p.input.pitch = Math.max(-MAX_PITCH, Math.min(MAX_PITCH, inp.pitch));
  });

  // ЛКМ нажата — начинаем замах (если отпустить быстро — обычный удар)
  socket.on('charge', () => {
    const p = players[socket.id];
    if (!p || p.dead) return;
    p.charging = true;
    p.chargeStart = Date.now();
  });

  // ЛКМ отпущена — удар
  socket.on('release', () => {
    const p = players[socket.id];
    if (!p || !p.charging) return;
    const now = Date.now();
    const held = now - p.chargeStart;
    p.charging = false;
    if (!canAttack(p, now)) return;
    doAttack(p, held >= HEAVY_CHARGE ? 'heavy' : 'normal', now);
  });

  socket.on('attack', () => {
    const p = players[socket.id];
    const now = Date.now();
    if (p && canAttack(p, now)) doAttack(p, 'normal', now);
  });

  socket.on('lunge', () => {
    const p = players[socket.id];
    const now = Date.now();
    if (!p || !canAttack(p, now)) return;
    p.charging = false;
    doAttack(p, 'lunge', now);
  });

  // Бросок щита (летит вперёд и возвращается)
  socket.on('throwShield', () => {
    const p = players[socket.id];
    const now = Date.now();
    if (!p || p.dead || !p.hasShield || now < p.fallenUntil || p.bent) return;
    p.hasShield = false;
    p.blocking = false;
    const c = Math.cos(p.angle), s = Math.sin(p.angle);
    shields.push({ id: shieldId++, owner: p.id, color: p.color, x: p.x + c * 30, y: p.y + s * 30, vx: c * SHIELD_SPEED, vy: s * SHIELD_SPEED, t0: now, phase: 'out', hit: new Set() });
    io.emit('shieldThrow', { id: p.id, x: p.x, y: p.y });
  });

  // Запуск реактивного ранца
  socket.on('jetpack', () => {
    const p = players[socket.id];
    const now = Date.now();
    if (!p || p.dead || !p.hasJetpack || now < p.flyUntil) return;
    p.hasJetpack = false;
    p.flyUntil = now + JET_TIME;
    p.fallenUntil = 0;
    p.charging = false;
    p.z = Math.max(p.z, 0.2);
    p.flyZ = JET_START_Z;
    p.ramHits = {};
    io.emit('jetLaunch', { id: p.id, x: p.x, y: p.y, dur: JET_TIME });
  });

  socket.on('jump', () => {
    const p = players[socket.id];
    if (!p || p.dead || p.z > 0.01 || Date.now() < p.fallenUntil) return;
    p.vz = JUMP_V;
  });

  socket.on('disconnect', () => {
    const p = players[socket.id];
    if (p) io.emit('feed', `${p.name} покинул арену`);
    delete players[socket.id];
    shields = shields.filter(s => s.owner !== socket.id);
  });
});

// ---------- Игровой цикл ----------
let last = Date.now();
setInterval(() => {
  const now = Date.now();
  const dt = Math.min((now - last) / 1000, 0.1);
  last = now;

  for (const id in players) {
    const p = players[id];

    if (p.dead) {
      if (now >= p.respawnAt) {
        Object.assign(p, randomSpawn(), { hp: MAX_HP, dead: false, vx: 0, vy: 0, z: 0, vz: 0, hasShield: true });
        shields = shields.filter(s => s.owner !== p.id);
      }
      continue;
    }

    const fallen = now < p.fallenUntil && !(now < p.flyUntil);   // лежит после банана / колесницы
    if (!fallen) p.angle = p.input.angle;
    p.pitch = p.input.pitch;
    p.bent = !fallen && !(now < p.flyUntil) && Math.abs(p.pitch) >= BEND_ANGLE;
    p.blocking = !fallen && !(now < p.flyUntil) && p.hasShield && p.input.block && !p.bent && !isSwinging(p, now) && now >= p.blockBrokenUntil;
    if (p.blocking || fallen) p.charging = false;

    const flying = now < p.flyUntil;
    let speed = SPEED * (WEAPONS[p.weapon] || WEAPONS.sword).speed;
    if (flying) speed = SPEED * JET_SPEED;
    if (p.blocking) speed *= 0.5;
    if (p.charging) speed *= 0.6;
    if (p.bent) speed *= 0.45;
    if (fallen) speed = 0;

    p.x += (p.input.mx * speed + p.vx) * dt;
    p.y += (p.input.my * speed + p.vy) * dt;
    const fr = Math.pow(0.82, dt * 30); // затухание отбрасывания
    p.vx *= fr; p.vy *= fr;

    if (flying) {
      // летим: Пробел — выше, C — ниже
      p.flyZ = Math.max(JET_MIN_Z, Math.min(JET_MAX_Z, (p.flyZ || JET_START_Z) + p.input.fly * 4 * dt));
      p.z += (p.flyZ - p.z) * Math.min(1, dt * 6);
      p.vz = 0;
      jetRam(p, now);
    } else {
      p.vz -= GRAVITY * dt;
      p.z += p.vz * dt;
      if (p.z <= 0) { p.z = 0; p.vz = 0; }
    }

    p.x = clampX(p.x);
    p.y = clampY(p.y);
  }

  // Зрители кидают всякое
  if (now >= nextThrow) {
    crowdThrow(now);
    nextThrow = now + 2500 + Math.random() * 3000;
  }
  resolveProjectiles(now);
  checkBananas(now);
  updateFires(now);
  updateShields(now, dt);
  updateChariot(now);
  updateBeasts(now, dt);

  // Столкновения между игроками
  const list = Object.values(players).filter(p => !p.dead);
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i], b = list[j];
      if (Math.abs(a.z - b.z) > 1.5) continue;
      const dx = b.x - a.x, dy = b.y - a.y;
      const d = Math.hypot(dx, dy) || 0.01;
      const overlap = PLAYER_R * 2 - d;
      if (overlap > 0) {
        const nx = dx / d, ny = dy / d;
        a.x -= nx * overlap / 2; a.y -= ny * overlap / 2;
        b.x += nx * overlap / 2; b.y += ny * overlap / 2;
      }
    }
  }

  const state = {
    p: Object.values(players).map(p => ({
      id: p.id, name: p.name, color: p.color, weapon: p.weapon,
      x: Math.round(p.x), y: Math.round(p.y), z: +p.z.toFixed(2),
      angle: +p.angle.toFixed(3), pitch: +p.pitch.toFixed(3),
      hp: p.hp, kills: p.kills, deaths: p.deaths,
      atk: p.atk, ad: Math.round(p.atkDur),
      swing: now - p.swingStart < p.atkDur ? (now - p.swingStart) / p.atkDur : -1,
      charge: p.charging ? Math.min(1, (now - p.chargeStart) / HEAVY_CHARGE) : -1,
      blocking: p.blocking, bent: p.bent, dead: p.dead, fallen: now < p.fallenUntil,
      shield: p.hasShield, burning: now < p.burningUntil,
      jet: p.hasJetpack, fly: Math.max(0, p.flyUntil - now), streak: p.streak,
      respawnIn: p.dead ? Math.ceil((p.respawnAt - now) / 1000) : 0,
      cd: Math.max(0, p.nextAttack - now),
    })),
    b: beasts.map(b => ({
      id: b.id, k: b.kind, x: Math.round(b.x), y: Math.round(b.y), a: +b.angle.toFixed(2),
      hp: Math.max(0, b.hp), mh: BEASTS[b.kind].hp, e: Math.max(0, b.emergeUntil - now),
      ch: now < b.chargeUntil, burn: now < b.burningUntil,
    })),
    s: shields.map(s => ({ id: s.id, x: Math.round(s.x), y: Math.round(s.y), c: s.color })),
    f: fires.map(f => ({ id: f.id, x: f.x, y: f.y, t: Math.max(0, f.until - now) })),
  };
  io.emit('state', state);
}, 1000 / TICK_RATE);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`⚔️  Арена запущена: http://localhost:${PORT}`));
