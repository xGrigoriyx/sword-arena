// Сервер игры "Арена мечей"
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
const PLAYER_R = 22;          // радиус игрока
const SPEED = 220;            // скорость (пикс/сек)
const BLOCK_SPEED = 110;      // скорость при блоке
const MAX_HP = 100;
const SWORD_RANGE = 75;       // дальность удара от центра игрока
const SWORD_ARC = Math.PI / 2.2; // ширина дуги удара
const DAMAGE = 25;
const BLOCKED_DAMAGE = 5;
const SWING_TIME = 220;       // длительность взмаха (мс)
const ATTACK_COOLDOWN = 450;  // перезарядка удара (мс)
const KNOCKBACK = 120;
const RESPAWN_TIME = 3000;
const TICK_RATE = 30;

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

io.on('connection', (socket) => {
  socket.on('join', (rawName) => {
    const name = String(rawName || 'Воин').trim().slice(0, 16) || 'Воин';
    const usedColors = Object.values(players).map(p => p.color);
    const color = COLORS.find(c => !usedColors.includes(c)) || COLORS[Math.floor(Math.random() * COLORS.length)];
    players[socket.id] = {
      id: socket.id, name, color,
      ...randomSpawn(),
      angle: 0, hp: MAX_HP,
      kills: 0, deaths: 0,
      swingStart: 0, nextAttack: 0,
      blocking: false, dead: false, respawnAt: 0,
      vx: 0, vy: 0, // отбрасывание
      input: { mx: 0, my: 0, angle: 0, block: false },
    };
    socket.emit('welcome', { id: socket.id, arena: { w: ARENA_W, h: ARENA_H }, swingTime: SWING_TIME, swordRange: SWORD_RANGE, maxHp: MAX_HP });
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
  });

  socket.on('attack', () => {
    const p = players[socket.id];
    const now = Date.now();
    if (!p || p.dead || p.blocking || now < p.nextAttack) return;
    p.swingStart = now;
    p.nextAttack = now + ATTACK_COOLDOWN;

    // Проверяем попадание по всем противникам
    for (const id in players) {
      if (id === socket.id) continue;
      const t = players[id];
      if (t.dead) continue;
      const dx = t.x - p.x, dy = t.y - p.y;
      const dist = Math.hypot(dx, dy);
      if (dist > SWORD_RANGE + PLAYER_R) continue;
      const toTarget = Math.atan2(dy, dx);
      if (angleDiff(toTarget, p.angle) > SWORD_ARC / 2) continue;

      // Блок работает, если защищающийся смотрит на атакующего
      const toAttacker = Math.atan2(-dy, -dx);
      const blocked = t.blocking && angleDiff(toAttacker, t.angle) < Math.PI / 2.5;
      const dmg = blocked ? BLOCKED_DAMAGE : DAMAGE;
      t.hp -= dmg;
      const kb = blocked ? KNOCKBACK * 0.6 : KNOCKBACK;
      t.vx += Math.cos(toTarget) * kb * 4;
      t.vy += Math.sin(toTarget) * kb * 4;
      io.emit('hit', { id: t.id, by: p.id, x: t.x, y: t.y, blocked, dmg });

      if (t.hp <= 0) {
        t.hp = 0;
        t.dead = true;
        t.deaths++;
        t.respawnAt = now + RESPAWN_TIME;
        p.kills++;
        io.emit('feed', `⚔️ ${p.name} победил ${t.name}`);
      }
    }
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
        Object.assign(p, randomSpawn(), { hp: MAX_HP, dead: false, vx: 0, vy: 0 });
      }
      continue;
    }

    p.angle = p.input.angle;
    p.blocking = p.input.block && now - p.swingStart > SWING_TIME;

    const mx = p.input.mx, my = p.input.my;
    const speed = p.blocking ? BLOCK_SPEED : SPEED;

    p.x += (mx * speed + p.vx) * dt;
    p.y += (my * speed + p.vy) * dt;
    p.vx *= 0.82; p.vy *= 0.82; // затухание отбрасывания

    p.x = Math.max(PLAYER_R, Math.min(ARENA_W - PLAYER_R, p.x));
    p.y = Math.max(PLAYER_R, Math.min(ARENA_H - PLAYER_R, p.y));
  }

  // Столкновения между игроками
  const list = Object.values(players).filter(p => !p.dead);
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i], b = list[j];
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

  const state = Object.values(players).map(p => ({
    id: p.id, name: p.name, color: p.color,
    x: Math.round(p.x), y: Math.round(p.y), angle: +p.angle.toFixed(3),
    hp: p.hp, kills: p.kills, deaths: p.deaths,
    swing: now - p.swingStart < SWING_TIME ? (now - p.swingStart) / SWING_TIME : -1,
    blocking: p.blocking, dead: p.dead,
    respawnIn: p.dead ? Math.ceil((p.respawnAt - now) / 1000) : 0,
  }));
  io.emit('state', state);
}, 1000 / TICK_RATE);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`⚔️  Арена запущена: http://localhost:${PORT}`));
