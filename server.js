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

// Виды атак
const ATTACKS = {
  // обычный горизонтальный удар
  normal: { dur: 220, cd: 450, dmg: 25, blockDmg: 5, range: 75, arc: Math.PI / 2.2, kb: 1, dodgeable: true },
  // выпад: рывок вперёд и укол на большую дистанцию, узкий
  lunge: { dur: 300, cd: 1000, dmg: 20, blockDmg: 5, range: 135, arc: Math.PI / 5, kb: 0.8, dodgeable: true, dash: 450 },
  // сильный удар сверху: нужно зарядить, пробивает щит, наклоном не увернуться
  heavy: { dur: 380, cd: 900, dmg: 45, blockDmg: 15, range: 90, arc: Math.PI / 1.6, kb: 2.2, dodgeable: false },
};
const HEAVY_CHARGE = 600;     // сколько держать ЛКМ для сильного удара (мс)
const BEND_ANGLE = 1.45;      // наклон камеры (рад, ~83°), при котором тело прогибается и уклоняется
const MAX_PITCH = 1.52;
const JUMP_V = 7;             // скорость прыжка (м/с)
const GRAVITY = 22;

const COLORS = ['#e74c3c', '#3498db', '#2ecc71', '#f1c40f', '#9b59b6', '#e67e22', '#1abc9c', '#ff6b9d'];
const players = {};

// ---------- Зрители на трибунах ----------
// Трибуны стоят за северной и южной стенами. Координаты — в единицах сервера, h — высота сиденья в метрах.
const STAND_ROWS = 4;
const spectators = [];
for (const side of [-1, 1]) {
  for (let r = 0; r < STAND_ROWS; r++) {
    for (let mx = -26; mx <= 26; mx += 1.6) {
      if (Math.random() < 0.28) continue;                 // пустые места
      const zMeters = side * (22.8 + r * 1.6);            // расстояние от центра арены
      spectators.push({
        x: Math.round((mx + (Math.random() - 0.5) * 0.4 + 30) * 20),
        y: Math.round((zMeters + 20) * 20),
        h: 0.8 + r * 1.0,
        c: Math.floor(Math.random() * 8),
        side,
      });
    }
  }
}
const THROWABLES = {
  egg:    { dmg: 5,  radius: 36, weight: 40 },
  stone:  { dmg: 12, radius: 34, weight: 25 },
  banana: { dmg: 0,  radius: 0,  weight: 35 },
};
const SLIP_TIME = 1500;        // сколько лежишь после банана (мс)
const BANANA_LIFE = 25000;
const MAX_BANANAS = 8;
let projectiles = [];
let bananas = [];
let bananaId = 1;
let nextThrow = Date.now() + 4000;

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
  const dur = Math.round(900 + dist * 0.6);               // время полёта (мс)
  // Целятся с упреждением и с разбросом
  const lead = dur / 1000 * 0.7;
  const scatter = kind === 'banana' ? 45 : 16;
  const tx = Math.max(10, Math.min(ARENA_W - 10, t.x + t.input.mx * SPEED * lead + (Math.random() - 0.5) * 2 * scatter));
  const ty = Math.max(10, Math.min(ARENA_H - 10, t.y + t.input.my * SPEED * lead + (Math.random() - 0.5) * 2 * scatter));
  projectiles.push({ kind, tx, ty, land: now + dur, by: si });
  io.emit('throw', { kind, spec: si, sx: s.x, sy: s.y, sh: s.h + 1.6, tx, ty, dur });
  if (Math.random() < 0.6) io.emit('boo', { side: s.side, x: s.x, y: s.y });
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
    // Ищем, в кого попало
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
    // проскальзываем вперёд по направлению движения
    const l = Math.hypot(p.input.mx, p.input.my) || 1;
    p.vx += p.input.mx / l * 260; p.vy += p.input.my / l * 260;
    io.emit('slip', { id: p.id, x: p.x, y: p.y });
    io.emit('feed', `🍌 ${p.name} поскользнулся на банане!`);
    io.emit('boo', { side: Math.random() < 0.5 ? -1 : 1, x: p.x, y: p.y, laugh: true });
  }
  if (bananas.length !== before) emitBananas();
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

function isSwinging(p, now) {
  return now - p.swingStart < ATTACKS[p.atk].dur;
}

function doAttack(p, type, now) {
  const A = ATTACKS[type];
  p.atk = type;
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

    // Блок работает, если защищающийся смотрит на атакующего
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
    }
  }
}

function canAttack(p, now) {
  return !p.dead && !p.blocking && !p.bent && now >= p.nextAttack && now >= p.fallenUntil;
}

io.on('connection', (socket) => {
  // Сразу показываем зрителей и бананы, даже до входа в бой
  socket.emit('crowd', spectators.map(s => [s.x, s.y, s.h, s.c, s.side]));
  emitBananas(socket);
  socket.on('join', (rawName) => {
    const name = String(rawName || 'Воин').trim().slice(0, 16) || 'Воин';
    const usedColors = Object.values(players).map(p => p.color);
    const color = COLORS.find(c => !usedColors.includes(c)) || COLORS[Math.floor(Math.random() * COLORS.length)];
    players[socket.id] = {
      id: socket.id, name, color,
      ...randomSpawn(), z: 0, vz: 0,
      angle: 0, pitch: 0, hp: MAX_HP,
      kills: 0, deaths: 0,
      atk: 'normal', swingStart: 0, nextAttack: 0,
      charging: false, chargeStart: 0, blockBrokenUntil: 0, fallenUntil: 0,
      blocking: false, bent: false, dead: false, respawnAt: 0,
      vx: 0, vy: 0, // отбрасывание и рывки
      input: { mx: 0, my: 0, angle: 0, pitch: 0, block: false },
    };
    socket.emit('welcome', {
      id: socket.id, arena: { w: ARENA_W, h: ARENA_H }, maxHp: MAX_HP,
      attacks: Object.fromEntries(Object.entries(ATTACKS).map(([k, a]) => [k, { dur: a.dur, cd: a.cd }])),
      heavyCharge: HEAVY_CHARGE, bendAngle: BEND_ANGLE, maxPitch: MAX_PITCH,
    });
    emitBananas(socket);
    io.emit('feed', `${name} вошёл на арену`);
  });

  socket.on('input', (inp) => {
    const p = players[socket.id];
    if (!p || typeof inp !== 'object') return;
    // Направление движения считает клиент относительно камеры (вектор до длины 1)
    let mx = Number(inp.mx) || 0, my = Number(inp.my) || 0;
    const l = Math.hypot(mx, my);
    if (l > 1) { mx /= l; my /= l; }
    p.input.mx = mx;
    p.input.my = my;
    p.input.block = !!inp.block;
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

  // Обычный удар без заряда (для клавиатуры и старых клиентов)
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

  socket.on('jump', () => {
    const p = players[socket.id];
    if (!p || p.dead || p.z > 0.01 || Date.now() < p.fallenUntil) return;
    p.vz = JUMP_V;
  });

  socket.on('disconnect', () => {
    const p = players[socket.id];
    if (p) io.emit('feed', `${p.name} покинул арену`);
    delete players[socket.id];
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
        Object.assign(p, randomSpawn(), { hp: MAX_HP, dead: false, vx: 0, vy: 0, z: 0, vz: 0 });
      }
      continue;
    }

    const fallen = now < p.fallenUntil;   // лежит после банана
    if (!fallen) p.angle = p.input.angle;
    p.pitch = p.input.pitch;
    p.bent = !fallen && Math.abs(p.pitch) >= BEND_ANGLE;
    p.blocking = !fallen && p.input.block && !p.bent && !isSwinging(p, now) && now >= p.blockBrokenUntil;
    if (p.blocking || fallen) p.charging = false;

    let speed = SPEED;
    if (p.blocking) speed *= 0.5;
    if (p.charging) speed *= 0.6;
    if (p.bent) speed *= 0.45;
    if (fallen) speed = 0;

    p.x += (p.input.mx * speed + p.vx) * dt;
    p.y += (p.input.my * speed + p.vy) * dt;
    const fr = Math.pow(0.82, dt * 30); // затухание отбрасывания
    p.vx *= fr; p.vy *= fr;

    // Прыжок
    p.vz -= GRAVITY * dt;
    p.z += p.vz * dt;
    if (p.z <= 0) { p.z = 0; p.vz = 0; }

    p.x = Math.max(PLAYER_R, Math.min(ARENA_W - PLAYER_R, p.x));
    p.y = Math.max(PLAYER_R, Math.min(ARENA_H - PLAYER_R, p.y));
  }

  // Зрители кидают всякое
  if (now >= nextThrow) {
    crowdThrow(now);
    nextThrow = now + 2500 + Math.random() * 3000;
  }
  resolveProjectiles(now);
  checkBananas(now);

  // Столкновения между игроками
  const list = Object.values(players).filter(p => !p.dead);
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i], b = list[j];
      if (Math.abs(a.z - b.z) > 1.5) continue; // можно перепрыгнуть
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

  const state = Object.values(players).map(p => {
    const A = ATTACKS[p.atk];
    return {
      id: p.id, name: p.name, color: p.color,
      x: Math.round(p.x), y: Math.round(p.y), z: +p.z.toFixed(2),
      angle: +p.angle.toFixed(3), pitch: +p.pitch.toFixed(3),
      hp: p.hp, kills: p.kills, deaths: p.deaths,
      atk: p.atk,
      swing: now - p.swingStart < A.dur ? (now - p.swingStart) / A.dur : -1,
      charge: p.charging ? Math.min(1, (now - p.chargeStart) / HEAVY_CHARGE) : -1,
      blocking: p.blocking, bent: p.bent, dead: p.dead, fallen: now < p.fallenUntil,
      respawnIn: p.dead ? Math.ceil((p.respawnAt - now) / 1000) : 0,
      cd: Math.max(0, p.nextAttack - now),
    };
  });
  io.emit('state', state);
}, 1000 / TICK_RATE);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`⚔️  Арена запущена: http://localhost:${PORT}`));
