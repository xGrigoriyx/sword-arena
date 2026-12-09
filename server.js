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
    io.emit('hit', { id: t.id, by: p.id, x: t.x, y: t.y, blocked, dmg, type });

    if (t.hp <= 0) {
      t.hp = 0;
      t.dead = true;
      t.deaths++;
      t.respawnAt = now + RESPAWN_TIME;
      t.charging = false;
      p.kills++;
      const how = type === 'heavy' ? 'раздавил' : type === 'lunge' ? 'проткнул' : 'победил';
      io.emit('feed', `⚔️ ${p.name} ${how} ${t.name}`);
    }
  }
}

function canAttack(p, now) {
  return !p.dead && !p.blocking && !p.bent && now >= p.nextAttack;
}

io.on('connection', (socket) => {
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
      charging: false, chargeStart: 0, blockBrokenUntil: 0,
      blocking: false, bent: false, dead: false, respawnAt: 0,
      vx: 0, vy: 0, // отбрасывание и рывки
      input: { mx: 0, my: 0, angle: 0, pitch: 0, block: false },
    };
    socket.emit('welcome', {
      id: socket.id, arena: { w: ARENA_W, h: ARENA_H }, maxHp: MAX_HP,
      attacks: Object.fromEntries(Object.entries(ATTACKS).map(([k, a]) => [k, { dur: a.dur, cd: a.cd }])),
      heavyCharge: HEAVY_CHARGE, bendAngle: BEND_ANGLE, maxPitch: MAX_PITCH,
    });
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
    if (!p || p.dead || p.z > 0.01) return;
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

    p.angle = p.input.angle;
    p.pitch = p.input.pitch;
    p.bent = Math.abs(p.pitch) >= BEND_ANGLE;
    p.blocking = p.input.block && !p.bent && !isSwinging(p, now) && now >= p.blockBrokenUntil;
    if (p.blocking) p.charging = false;

    let speed = SPEED;
    if (p.blocking) speed *= 0.5;
    if (p.charging) speed *= 0.6;
    if (p.bent) speed *= 0.45;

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
      blocking: p.blocking, bent: p.bent, dead: p.dead,
      respawnIn: p.dead ? Math.ceil((p.respawnAt - now) / 1000) : 0,
      cd: Math.max(0, p.nextAttack - now),
    };
  });
  io.emit('state', state);
}, 1000 / TICK_RATE);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`⚔️  Арена запущена: http://localhost:${PORT}`));
