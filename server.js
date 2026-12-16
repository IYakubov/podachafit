'use strict';
/*
 * podacha.fit — table tennis challenges & ratings
 * One Node service: serves the app (public/) and the JSON API, stores data in Postgres.
 *
 * Privacy by design:
 *  - accounts are nickname + password only (no email, phone or real name)
 *  - passwords and recovery codes are stored as bcrypt hashes
 *  - an opponent's contact (Telegram / phone) is visible only to the two players of a
 *    booked match and is wiped when the match is finished, cancelled or expires
 *  - the app does not log IP addresses or request bodies
 *  - Telegram alerts are opt-in: only the numeric chat id is stored, and /stop or
 *    "Отключить" deletes it
 */
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const { Pool } = require('pg');

const PORT = process.env.PORT || 3000;
const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) { console.error('DATABASE_URL is not set. Add a Postgres database and reference its DATABASE_URL.'); process.exit(1); }
let SECRET = process.env.SESSION_SECRET;
if (!SECRET) { SECRET = crypto.randomBytes(32).toString('hex'); console.warn('SESSION_SECRET is not set: using a temporary one, everyone will be logged out on restart.'); }

const local = /localhost|127\.0\.0\.1/.test(DATABASE_URL);
const pool = new Pool({ connectionString: DATABASE_URL, ssl: local || /railway\.internal/.test(DATABASE_URL) ? false : { rejectUnauthorized: false } });
const q = (text, params) => pool.query(text, params);

/* ---------------- rules shared with the app ---------------- */
const RG = require('./public/regions.js');
// region + city/town: a listed town of that region, or a town typed by hand. Old apps send only the city.
function location(regionIn, cityIn){
  const city = String(cityIn || '').trim().replace(/\s+/g, ' ');
  let region = String(regionIn || '').trim();
  if (!region) region = RG.REGION_OF[city] || '';
  if (!RG.regionNames.includes(region)) bad('Выберите регион');
  if (!city) bad('Выберите город или район');
  if (!RG.citiesOf(region).includes(city) && !RG.TOWN_RE.test(city)) bad('Проверьте название населённого пункта');
  return { region, city };
}
const KINDS = ['wolf','fox','tiger','lion','bear','panda','eagle','panther','bull','raccoon','owl','boar'];
const FURS = ['#E0742E','#D8A63C','#B84A3E','#C76A9A','#7A5CC9','#3D78C9','#2E9C8E','#5C9E48','#3A3D46'];
// nicknames: 3–16 characters, at least one letter; letters, digits and common symbols in any order
const NICK_LETTER = /[A-Za-zА-Яа-яЁё]/;
const NICK_OK = /^[A-Za-zА-Яа-яЁё0-9_.\-+!#$%&*=~^?()\[\]]+$/;
function nickError(n){
  n = String(n || '');
  if (n.length < 3) return 'Никнейм: минимум 3 символа';
  if (n.length > 16) return 'Никнейм: не больше 16 символов';
  if (!NICK_OK.test(n)) {
    const bad = [...n].find(ch => !NICK_OK.test(ch));
    return bad === ' ' ? 'В никнейме не должно быть пробелов' : `Символ «${bad}» нельзя использовать в никнейме`;
  }
  if (!NICK_LETTER.test(n)) return 'Никнейм должен содержать хотя бы одну букву';
  return null;
}
const RESERVED = ['admin','administrator','rally','podacha','podachafit','support','moderator','админ','модератор','поддержка'];
const need = bo => Math.floor(bo / 2) + 1;
const okScore = (bo, a, b) => { const n = need(bo); return (a === n && b >= 0 && b < n) || (b === n && a >= 0 && a < n); };
/*
 * Rating change (Elo-based, like German TTR / US USATT, with the RTTF habit that the loser
 * loses half of what a full Elo exchange would take):
 *  - expected score from the rating gap (400-point logistic, as in chess)
 *  - K = 48 for a player's first 10 matches (rating settles fast), then 32
 *  - a convincing win counts a little more: 3:0 ×1.2, 3:1 ×1.07, 3:2 ×0.93 (2:0 ×1.2, 2:1 ×1.0)
 *  - the winner gains the full amount, the loser loses half
 */
const kFor = played => played < 10 ? 48 : 32;
function ratingChange(w, l, gw, gl, bo){
  const ew = 1 / (1 + Math.pow(10, (l.rating - w.rating) / 400));
  const mult = 0.8 + 0.4 * ((gw - gl) / need(bo));
  const gain = Math.max(1, Math.round(kFor(w.wins + w.losses) * (1 - ew) * mult));
  const loss = Math.max(1, Math.round(kFor(l.wins + l.losses) * (1 - ew) * mult / 2));
  return { gain, loss };
}
const hasContactInText = t => /(https?:|www\.|t\.me|@[A-Za-z0-9_]{3,}|\d[\d\s\-()]{5,}\d)/i.test(t);
function normContact(type, v){
  v = String(v || '').trim();
  if (type === 'tg'){ v = v.replace(/^@/, '').replace(/^https?:\/\/t\.me\//i, ''); return /^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(v) ? '@' + v : null; }
  let d = v.replace(/\D/g, ''); if (d.length === 9) d = '998' + d;
  return d.length >= 11 && d.length <= 15 ? '+' + d : null;
}
function newCode(){ const a = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; const g = () => Array.from(crypto.randomBytes(4), b => a[b % a.length]).join(''); return `PDCH-${g()}-${g()}`; }

/* ---------------- schema (created automatically on start) ---------------- */
async function migrate(){
  await CLUBS.migrate();
  await q(`
    CREATE EXTENSION IF NOT EXISTS pgcrypto;
    CREATE TABLE IF NOT EXISTS users (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      nick text NOT NULL,
      nick_lower text NOT NULL UNIQUE,
      pass_hash text NOT NULL,
      code_hash text NOT NULL,
      city text NOT NULL,
      ava_kind text NOT NULL DEFAULT 'wolf',
      ava_fur text,
      rating int NOT NULL DEFAULT 1000,
      wins int NOT NULL DEFAULT 0,
      losses int NOT NULL DEFAULT 0,
      session_ver int NOT NULL DEFAULT 1,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS matches (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      a uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      b uuid REFERENCES users(id) ON DELETE CASCADE,
      status text NOT NULL CHECK (status IN ('open','invite','booked','check','done','cancelled')),
      bo int NOT NULL CHECK (bo IN (3,5)),
      when_at timestamptz NOT NULL,
      place text NOT NULL,
      ca text, cb text,
      sa int, sb int,
      reported_by uuid,
      winner uuid,
      delta int,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS matches_status_idx ON matches(status);
    CREATE INDEX IF NOT EXISTS matches_a_idx ON matches(a);
    CREATE INDEX IF NOT EXISTS matches_b_idx ON matches(b);
    ALTER TABLE matches ADD COLUMN IF NOT EXISTS delta_l int;
    ALTER TABLE matches ADD COLUMN IF NOT EXISTS reported_at timestamptz;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS region text;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS demo boolean NOT NULL DEFAULT false;
    UPDATE users SET region='Ташкентская область' WHERE region='Ташкент';
    CREATE TABLE IF NOT EXISTS notifications (
      id bigserial PRIMARY KEY,
      user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind text NOT NULL,
      match_id uuid REFERENCES matches(id) ON DELETE CASCADE,
      actor uuid REFERENCES users(id) ON DELETE SET NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      read_at timestamptz
    );
    CREATE INDEX IF NOT EXISTS notifications_user_idx ON notifications(user_id, created_at DESC);
    ALTER TABLE users ADD COLUMN IF NOT EXISTS tg_chat bigint;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS tg_city boolean NOT NULL DEFAULT true;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS tg_mine boolean NOT NULL DEFAULT true;
    CREATE INDEX IF NOT EXISTS users_tg_city_idx ON users(city) WHERE tg_chat IS NOT NULL;
    ALTER TABLE matches ADD COLUMN IF NOT EXISTS accepted_at timestamptz;
    -- one account per Telegram: the first account made or linked from a Telegram account owns it for good
    CREATE TABLE IF NOT EXISTS tg_owners (
      tg_id bigint PRIMARY KEY,
      user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    INSERT INTO tg_owners (tg_id, user_id) SELECT tg_chat, id FROM users WHERE tg_chat IS NOT NULL ON CONFLICT DO NOTHING;
    CREATE TABLE IF NOT EXISTS tg_links (
      code text PRIMARY KEY,
      user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at timestamptz NOT NULL
    );
  `);
  await CLUBS.linkMigrate();   // matches.club_id for the clubs' statistics (never stops the app from starting)
}

/* ---------------- in-app notifications ---------------- */
/* a reported score counts automatically if the opponent does not confirm, correct or reject it within a day */
const SCORE_WAIT_MS = 24 * 3600e3;
async function notify(db, userId, kind, matchId, actor){
  if (!userId || userId === actor) return;
  await db.query('INSERT INTO notifications (user_id, kind, match_id, actor) VALUES ($1,$2,$3,$4)', [userId, kind, matchId, actor || null]);
  tgLater(() => tgPersonal(userId, kind, matchId, actor));
}

/* ---------------- Telegram bot (optional: active when TELEGRAM_BOT_TOKEN is set) ---------------- */
const TG = process.env.TELEGRAM_BOT_TOKEN || '';
const TG_HOOK = crypto.createHash('sha256').update('tg:' + SECRET).digest('hex').slice(0, 32);
const APP_URL = (process.env.APP_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN : 'http://localhost:' + PORT)).replace(/\/$/, '');
let BOT_NAME = '';
const h = t => String(t ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
async function tgCall(method, body){
  if (!TG) return null;
  // a network blip ("fetch failed") gets two more tries a few seconds apart, so the message is not lost
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${TG}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return await r.json();
    } catch (e) {
      if (i === 2) { console.error('telegram:', method, e.message); return null; }
      await new Promise(res => setTimeout(res, 2000 * (i + 1)));
    }
  }
}
async function tgSend(chat, html, button){
  // the button opens the app right inside Telegram (Mini App) when the address is https
  const btn = button ? (/^https:/.test(APP_URL) ? { text: button, web_app: { url: APP_URL } } : { text: button, url: APP_URL }) : null;
  const r = await tgCall('sendMessage', { chat_id: chat, text: html, parse_mode: 'HTML', disable_web_page_preview: true,
    reply_markup: btn ? { inline_keyboard: [[btn]] } : undefined });
  // the player blocked the bot or deleted the chat: stop messaging them
  if (r && !r.ok && (r.error_code === 403 || /chat not found/i.test(r.description || ''))) await q('UPDATE users SET tg_chat=NULL WHERE tg_chat=$1', [chat]);
  return r;
}
const tgQueue = [];
let tgBusy = false;
function tgLater(job){ if (!TG) return; tgQueue.push(job); if (!tgBusy) setTimeout(tgDrain, 400); }
async function tgDrain(){
  tgBusy = true;
  while (tgQueue.length){ try { await tgQueue.shift()(); } catch (e) { console.error('telegram job:', e.message); } await new Promise(r => setTimeout(r, 40)); }
  tgBusy = false;
}
const whenRu = t => new Date(t).toLocaleString('ru-RU', { timeZone: 'Asia/Tashkent', weekday: 'short', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
const rateRu = u => u && u.wins + u.losses > 0 ? `рейтинг ${u.rating}` : 'новичок';
async function tgPersonal(userId, kind, matchId, actorId){
  const u = (await q('SELECT tg_chat, tg_mine, demo, nick FROM users WHERE id=$1', [userId])).rows[0];
  if (!u) return;
  let chat = u.tg_chat, pre = '';
  if (u.demo) {   // nobody reads a demo player's messages: the owner gets them, marked with the player's name
    const o = OWNER_ID && (await q('SELECT tg_chat FROM users WHERE id=$1', [OWNER_ID])).rows[0];
    if (!o || !o.tg_chat) return;
    chat = o.tg_chat; pre = `👤 Демо-игрок <b>${h(u.nick)}</b>\n`;
  } else if (!u.tg_chat || !u.tg_mine) return;
  const m = matchId ? (await q('SELECT * FROM matches WHERE id=$1', [matchId])).rows[0] : null;
  const a = actorId ? (await q('SELECT nick, rating, wins, losses FROM users WHERE id=$1', [actorId])).rows[0] : null;
  const who = a ? `<b>${h(a.nick)}</b>` : '';
  const sc = m && m.sa != null ? (m.a === userId ? `${m.sa}:${m.sb}` : `${m.sb}:${m.sa}`) : '';
  const txt = {
    invite: m && `🏓 ${who} (${rateRu(a)}) бросает вам вызов\n${h(whenRu(m.when_at))} · ${h(m.place)} · до ${need(m.bo)} побед`,
    accepted: m && `✅ ${who} принял(а) ваш вызов\n${h(whenRu(m.when_at))} · ${h(m.place)}\nКонтакт соперника — в приложении.`,
    declined: `❌ ${who} отклонил(а) ваш вызов`,
    cancelled: m && `❌ ${who} отменил(а) матч ${h(whenRu(m.when_at))}`,
    score: m && `📝 ${who} внёс счёт <b>${sc}</b>.\nПодтвердите, исправьте или отклоните его в приложении. Если не ответить за сутки, счёт засчитается автоматически.`,
    corrected: m && `✏️ ${who} исправил(а) счёт на <b>${sc}</b>.\nПодтвердите, исправьте или отклоните. Через сутки без ответа этот счёт засчитается.`,
    rejected: m && `↩️ ${who} отклонил(а) счёт. Внесите правильный счёт в приложении.`,
    confirmed: m && (m.winner === userId ? `🏆 ${who} подтвердил(а) счёт ${sc}. Победа! <b>+${m.delta}</b> к рейтингу` : `${who} подтвердил(а) счёт ${sc}. <b>−${m.delta_l ?? m.delta}</b> к рейтингу`),
    auto: m && `Счёт ${sc} засчитан автоматически: соперник не ответил за сутки.`
  }[kind];
  if (txt) await tgSend(chat, pre + txt, 'Открыть Подачу');
}
async function tgCityAlert(matchId){
  const m = (await q(`SELECT m.*, u.nick, u.city, u.rating, u.wins, u.losses FROM matches m JOIN users u ON u.id=m.a WHERE m.id=$1`, [matchId])).rows[0];
  if (!m || m.status !== 'open') return;
  const people = (await q(`SELECT tg_chat FROM users WHERE city=$1 AND tg_chat IS NOT NULL AND tg_city AND id<>$2`, [m.city, m.a])).rows;
  const txt = `🏓 Новый вызов в городе ${h(m.city)}\n<b>${h(m.nick)}</b> (${rateRu(m)}) ищет соперника\n${h(whenRu(m.when_at))} · ${h(m.place)} · до ${need(m.bo)} побед`;
  for (const p of people){ tgLater(() => tgSend(p.tg_chat, txt, 'Принять вызов')); }
}
async function tgSetup(){
  if (!TG) { console.log('Telegram: TELEGRAM_BOT_TOKEN not set, bot disabled'); return; }
  const me = await tgCall('getMe', {});
  if (!me || !me.ok) { console.error('Telegram: token rejected'); return; }
  BOT_NAME = me.result.username;
  if (/^https:/.test(APP_URL)){
    const r = await tgCall('setWebhook', { url: `${APP_URL}/tg/${TG_HOOK}`, secret_token: TG_HOOK, allowed_updates: ['message'], drop_pending_updates: true });
    console.log('Telegram: @' + BOT_NAME + (r && r.ok ? ' ready' : ' webhook failed: ' + (r && r.description)));
  } else console.log('Telegram: @' + BOT_NAME + ' (no https APP_URL, webhook not set)');
  await tgCall('setMyCommands', { commands: [{ command: 'start', description: 'Открыть Подачу' }, { command: 'stop', description: 'Отключить уведомления' }] });
  if (/^https:/.test(APP_URL)) await tgCall('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Играть', web_app: { url: APP_URL } } });
  await tgCall('setMyShortDescription', { short_description: 'Найди соперника по настольному теннису 🏓 Вызовы, матчи и рейтинг — прямо в Telegram. Жми «Играть»' });
  await tgCall('setMyDescription', { description: '🏓 Подача FIT — соперник по настольному теннису прямо в Telegram.\n\nНажмите «Играть» внизу чата:\n• бросьте вызов любому игроку в городе или кому-то лично\n• примите чужой вызов — вы обменяетесь контактами\n• после игры внесите счёт — соперник подтвердит\n• поднимайтесь в рейтинге\n\nЯ пришлю новые вызовы в вашем городе, принятые матчи и счета на подтверждение.\n\nНужны только никнейм и город — без имени и телефона. Бесплатно.' });
}

/* ---------------- sessions: signed cookie, no session table ---------------- */
const COOKIE = 'pf_s';
const sign = v => crypto.createHmac('sha256', SECRET).update(v).digest('base64url');
function makeToken(uid, ver){ const exp = Date.now() + 1000 * 60 * 60 * 24 * 60; const v = `${uid}.${ver}.${exp}`; return `${v}.${sign(v)}`; }
function readToken(t){
  if (!t) return null; const parts = t.split('.'); if (parts.length !== 4) return null;
  const v = parts.slice(0, 3).join('.'), sig = parts[3], good = sign(v);
  if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
  if (+parts[2] < Date.now()) return null;
  return { uid: parts[0], ver: +parts[1] };
}
function cookieOf(req){ const m = (req.headers.cookie || '').match(new RegExp(`(?:^|; )${COOKIE}=([^;]+)`)); return m ? decodeURIComponent(m[1]) : null; }
function setSession(res, uid, ver){
  const tok = makeToken(uid, ver);
  res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(tok)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 24 * 60}${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`);
  // inside Telegram (Desktop/Web run the app in a frame, where cookies are blocked) the page keeps the session in memory
  if (res.req && res.req.get('X-Pf-Tg') === '1') res.setHeader('X-Pf-Session', tok);
}
function clearSession(res){ res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`); }

/* ---------------- brute-force guard (per nickname, no IPs stored) ---------------- */
const fails = new Map();
function tooMany(key){ const f = fails.get(key); return f && f.n >= 5 && Date.now() - f.t < 15 * 60e3; }
function failed(key){ const f = fails.get(key); if (!f || Date.now() - f.t > 15 * 60e3) fails.set(key, { n: 1, t: Date.now() }); else f.n++; }

/* ---------------- app ---------------- */
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '20kb' }));
// one address for everyone: podacha.fit → https://www.podacha.fit
const CANON = process.env.CANONICAL_HOST || '';
app.use((req, res, next) => {
  if (CANON && req.hostname && req.hostname !== CANON && req.hostname.replace(/^www\./, '') === CANON.replace(/^www\./, '') && req.method === 'GET')
    return res.redirect(301, `https://${CANON}${req.originalUrl}`);
  next();
});
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  // only Telegram may show the site inside a frame (Mini App on Telegram Desktop / Web)
  res.setHeader('Content-Security-Policy', "frame-ancestors 'self' https://web.telegram.org https://*.telegram.org");
  // API answers are personal and change all the time: never let a browser or Telegram's webview reuse an old one
  if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
  next();
});

const wrap = fn => (req, res) => fn(req, res).catch(e => {
  if (e.status) return res.status(e.status).json({ error: e.message });
  console.error(e.message); res.status(500).json({ error: 'Ошибка сервера. Попробуйте ещё раз.' });
});
// second bot: clubs ask to be listed under «Где»
const CLUBS = require('./clubs')({ app, q, wrap, APP_URL, SECRET, RG });

const bad = (msg, status = 400) => { const e = new Error(msg); e.status = status; throw e; };

/* the owner can play for the demo players: the app sends X-Pf-As: <demo id>.
   The owner is remembered by account id (settings.owner_id), so renaming the account changes nothing.
   Only match actions are allowed then; profile, password, Telegram and logout always stay the owner's own. */
const ADMIN_NICK = String(process.env.ADMIN_NICK || 'iyakubov').toLowerCase();
let OWNER_ID = null;
const isAdmin = u => !!u && !!OWNER_ID && u.id === OWNER_ID;
/* admin: CLEAR_ACTIVE=<any word> deletes every match that isn't finished (open, invites, booked, waiting for a score) once
   for that word; finished matches, ratings and accounts stay. Their notifications go too (ON DELETE CASCADE). */
async function adminClearActive(){
  const tag = String(process.env.CLEAR_ACTIVE || '').trim(); if (!tag) return;
  try {
    await q('CREATE TABLE IF NOT EXISTS settings (key text PRIMARY KEY, value text)');
    if ((await q(`SELECT 1 FROM settings WHERE key=$1`, ['clear_active:' + tag])).rows.length) return;
    const gone = (await q(`DELETE FROM matches m WHERE m.status IN ('open','invite','booked','check')
        RETURNING m.status, (SELECT nick FROM users WHERE id=m.a) AS a, (SELECT nick FROM users WHERE id=m.b) AS b`)).rows;
    await q(`INSERT INTO settings (key, value) VALUES ($1, now()::text) ON CONFLICT (key) DO NOTHING`, ['clear_active:' + tag]);
    console.log(`admin clear-active: deleted ${gone.length} matches` + (gone.length ? ': ' + gone.map(g => `${g.a} – ${g.b || 'любой'} (${g.status})`).join(', ') : ''));
  } catch (e) { console.error('admin clear-active:', e.message); }
}
// first start: the account called ADMIN_NICK, or else the oldest account (the one kept when everyone else was removed)
async function findOwner(){
  try {
    await q('CREATE TABLE IF NOT EXISTS settings (key text PRIMARY KEY, value text)');
    OWNER_ID = ((await q(`SELECT value FROM settings WHERE key='owner_id'`)).rows[0] || {}).value || null;
    if (OWNER_ID && !(await q('SELECT 1 FROM users WHERE id=$1', [OWNER_ID])).rowCount) OWNER_ID = null;
    if (!OWNER_ID) {
      const o = (await q('SELECT id FROM users WHERE nick_lower=$1', [ADMIN_NICK])).rows[0]
        || (await q('SELECT id FROM users WHERE NOT demo ORDER BY created_at LIMIT 1')).rows[0];
      if (o) { OWNER_ID = o.id; await q(`INSERT INTO settings (key, value) VALUES ('owner_id', $1) ON CONFLICT (key) DO UPDATE SET value=$1`, [o.id]); }
    }
    const o = OWNER_ID && (await q('SELECT nick, city, created_at, tg_chat IS NOT NULL AS tg FROM users WHERE id=$1', [OWNER_ID])).rows[0];
    console.log(o ? `owner: «${o.nick}» (${o.city}, since ${o.created_at.toISOString().slice(0, 10)}, Telegram ${o.tg ? 'linked' : 'not linked'})` : 'owner: none');
    const all = (await q('SELECT nick, created_at FROM users WHERE NOT demo ORDER BY created_at LIMIT 12')).rows;
    console.log('accounts (oldest first): ' + all.map(a => `${a.nick} ${a.created_at.toISOString().slice(0, 10)}`).join(', '));
  } catch (e) { console.error('owner:', e.message); }
}
/* admin: INSPECT_NICK=<nick> prints one account's history to the logs on start (read-only) */
/* admin: FIND_NAMES=word1,word2 prints accounts and clubs whose name contains any of the words (read-only) */
async function adminFind(){
  const words = String(process.env.FIND_NAMES || '').split(',').map(w => w.trim().toLowerCase()).filter(Boolean); if (!words.length) return;
  try {
    for (const w of words) {
      const us = (await q(`SELECT nick, city, created_at, rating, wins, losses, demo, tg_chat IS NOT NULL AS tg FROM users WHERE nick_lower LIKE $1 ORDER BY created_at LIMIT 30`, ['%' + w + '%'])).rows;
      console.log(`find «${w}»: ${us.length} account(s)` + (us.length ? '' : ''));
      for (const u of us) console.log(`  account «${u.nick}» ${u.city}, made ${u.created_at.toISOString().slice(0, 16)}, rating ${u.rating}, ${u.wins}W/${u.losses}L, Telegram ${u.tg ? 'linked' : 'not linked'}${u.demo ? ', DEMO' : ''}`);
      const cs = (await q(`SELECT id, name, city, status, tg_user, created_at FROM clubs WHERE lower(name) LIKE $1 ORDER BY id LIMIT 20`, ['%' + w + '%'])).rows;
      for (const c of cs) {
        console.log(`  club #${c.id} «${c.name}» ${c.city} [${c.status}]${c.tg_user ? ' @' + c.tg_user : ''}, applied ${c.created_at.toISOString().slice(0, 16)}`);
        const full = (await q('SELECT * FROM clubs WHERE id=$1', [c.id])).rows[0];
        console.log(`    fields: ${Object.entries(full).filter(([k]) => !['id', 'tg_chat'].includes(k)).map(([k, v]) => k + '=' + (v instanceof Date ? v.toISOString().slice(0, 16) : JSON.stringify(v))).join(' | ')}`);
        if (full.tg_chat) {
          const pu = (await q(`SELECT u.nick, u.city, u.created_at, u.rating, u.wins, u.losses FROM users u WHERE u.tg_chat=$1 OR u.id IN (SELECT user_id FROM tg_owners WHERE tg_id=$1)`, [full.tg_chat])).rows;
          console.log(`    owner's player account: ${pu.length ? pu.map(u => `«${u.nick}» ${u.city}, made ${u.created_at.toISOString().slice(0, 10)}, rating ${u.rating}, ${u.wins}W/${u.losses}L`).join('; ') : 'none'}`);
        }
      }
      const ms = (await q(`SELECT m.created_at, m.when_at, m.status, m.place, ua.nick AS a, ub.nick AS b FROM matches m JOIN users ua ON ua.id=m.a LEFT JOIN users ub ON ub.id=m.b
          WHERE lower(m.place) LIKE $1 ORDER BY m.created_at`, ['%' + w + '%'])).rows;
      console.log(`  matches with place containing «${w}»: ${ms.length}`);
      for (const m of ms) console.log(`    ${m.created_at.toISOString().slice(0, 16)} «${m.a}» vs «${m.b || 'anyone'}» at «${m.place}» play ${m.when_at.toISOString().slice(0, 16)} [${m.status}]`);
    }
  } catch (e) { console.error('find:', e.message); }
}
/* admin: REPORT_STATS=<any word> prints overall numbers to the logs on start (read-only). Days are Tashkent days. */
async function adminStats(){
  if (!String(process.env.REPORT_STATS || '').trim()) return;
  try {
    const one = async (sql, a = []) => (await q(sql, a)).rows;
    const D = c => `to_char(${c} AT TIME ZONE 'Asia/Tashkent', 'MM-DD')`;
    const [t] = await one(`SELECT count(*)::int AS players, count(*) FILTER (WHERE tg_chat IS NOT NULL)::int AS tg FROM users WHERE NOT demo`);
    console.log(`stats players: ${t.players} real (${t.tg} linked to the bot)`);
    console.log('stats signups by day: ' + (await one(`SELECT ${D('created_at')} d, count(*)::int n FROM users WHERE NOT demo GROUP BY 1 ORDER BY 1`)).map(r => `${r.d}=${r.n}`).join(' '));
    const real = `NOT EXISTS (SELECT 1 FROM users x WHERE x.demo AND (x.id = m.a OR x.id = m.b))`;
    console.log('stats matches by status: ' + (await one(`SELECT status, count(*)::int n FROM matches m WHERE ${real} GROUP BY 1 ORDER BY 2 DESC`)).map(r => `${r.status}=${r.n}`).join(' '));
    console.log('stats challenges by day: ' + (await one(`SELECT ${D('created_at')} d, count(*)::int n FROM matches m WHERE ${real} GROUP BY 1 ORDER BY 1`)).map(r => `${r.d}=${r.n}`).join(' '));
    console.log('stats done by day: ' + (await one(`SELECT ${D('updated_at')} d, count(*)::int n FROM matches m WHERE status='done' AND ${real} GROUP BY 1 ORDER BY 1`)).map(r => `${r.d}=${r.n}`).join(' '));
    const [p] = await one(`WITH pl AS (SELECT a AS u FROM matches m WHERE status='done' AND ${real} UNION ALL SELECT b FROM matches m WHERE status='done' AND ${real})
      SELECT count(DISTINCT u)::int AS played, (SELECT count(*)::int FROM (SELECT u FROM pl GROUP BY u HAVING count(*) >= 2) z) AS two, (SELECT count(*)::int FROM (SELECT u FROM pl GROUP BY u HAVING count(*) >= 3) z) AS three FROM pl`);
    console.log(`stats players with a finished game: ${p.played} (2+ games: ${p.two}, 3+ games: ${p.three})`);
    const [c] = await one(`WITH act AS (SELECT a AS u FROM matches m WHERE ${real} UNION SELECT b FROM matches m WHERE b IS NOT NULL AND ${real}) SELECT count(*)::int n FROM act`);
    console.log(`stats players who created or accepted any challenge: ${c.n}`);
    console.log('stats players by city (top): ' + (await one(`SELECT city, count(*)::int n FROM users WHERE NOT demo GROUP BY 1 ORDER BY 2 DESC LIMIT 12`)).map(r => `${r.city}=${r.n}`).join(' '));
    console.log('stats top players: ' + (await one(`SELECT nick, rating, wins, losses FROM users WHERE NOT demo AND wins + losses > 0 ORDER BY rating DESC LIMIT 8`)).map(r => `${r.nick} ${r.rating} (${r.wins}-${r.losses})`).join(', '));
    console.log('stats clubs: ' + (await one(`SELECT status, count(*)::int n FROM clubs GROUP BY 1`)).map(r => `${r.status}=${r.n}`).join(' '));
    console.log('stats places (done+booked): ' + (await one(`SELECT place, count(*)::int n FROM matches m WHERE status IN ('done','booked','check') AND ${real} GROUP BY 1 ORDER BY 2 DESC LIMIT 8`)).map(r => `«${r.place}»=${r.n}`).join(' | '));
  } catch (e) { console.error('stats:', e.message); }
}
async function adminInspect(){
  const nick = String(process.env.INSPECT_NICK || '').trim().toLowerCase(); if (!nick) return;
  try {
    let u = (await q('SELECT * FROM users WHERE nick_lower=$1', [nick])).rows[0];
    if (!u) { const like = (await q(`SELECT nick FROM users WHERE nick_lower LIKE $1 LIMIT 20`, ['%' + nick + '%'])).rows; console.log(`inspect «${nick}»: not found` + (like.length ? '; similar: ' + like.map(x => x.nick).join(', ') : '')); return; }
    const own = (await q('SELECT tg_id FROM tg_owners WHERE user_id=$1', [u.id])).rows[0];
    console.log(`inspect «${u.nick}»: created ${u.created_at.toISOString()}, ${u.city}, rating ${u.rating}, ${u.wins}W/${u.losses}L, demo ${u.demo}, Telegram ${u.tg_chat ? 'linked' : 'not linked'}${own ? ', owns tg ' + String(own.tg_id).slice(-4).padStart(8, '*') : ''}`);
    const ms = (await q(`SELECT m.*, ua.nick AS na, ub.nick AS nb, ua.created_at AS ca_at, ub.created_at AS cb_at,
        (SELECT nick FROM users WHERE id=m.reported_by) AS rep, (SELECT nick FROM users WHERE id=m.winner) AS win
      FROM matches m JOIN users ua ON ua.id=m.a LEFT JOIN users ub ON ub.id=m.b WHERE m.a=$1 OR m.b=$1 ORDER BY m.created_at`, [u.id])).rows;
    console.log(`inspect «${u.nick}»: ${ms.length} matches`);
    const t = d => d ? new Date(d).toISOString().slice(5, 16).replace('T', ' ') : '—';
    for (const m of ms) {
      const opp = m.a === u.id ? { n: m.nb, at: m.cb_at } : { n: m.na, at: m.ca_at };
      const mins = (a, b) => a && b ? Math.round((new Date(b) - new Date(a)) / 6e4) + 'm' : '?';
      console.log(`  ${t(m.created_at)} ${m.a === u.id ? 'made' : 'took'} vs «${opp.n || '—'}» (acc. made ${t(opp.at)}) status ${m.status}` +
        (m.sa != null ? ` score ${m.sa}:${m.sb} by ${m.rep || '?'} winner ${m.win || '—'} Δ${m.delta ?? '—'}` : '') +
        ` | accept→score ${mins(m.accepted_at, m.reported_at)}, made→done ${m.status === 'done' ? mins(m.created_at, m.updated_at) : '—'}`);
    }
    const opps = (await q(`SELECT o.nick, o.created_at, o.rating, o.wins, o.losses, o.tg_chat IS NOT NULL AS tg,
        (SELECT count(*) FROM matches x WHERE (x.a=o.id OR x.b=o.id))::int AS all_m,
        (SELECT count(*) FROM matches x WHERE (x.a=o.id AND x.b=$1) OR (x.b=o.id AND x.a=$1))::int AS with_him
      FROM users o WHERE o.id IN (SELECT CASE WHEN a=$1 THEN b ELSE a END FROM matches WHERE (a=$1 OR b=$1) AND b IS NOT NULL)`, [u.id])).rows;
    for (const o of opps) console.log(`  opponent «${o.nick}»: made ${t(o.created_at)}, rating ${o.rating}, ${o.wins}W/${o.losses}L, Telegram ${o.tg ? 'linked' : 'not linked'}, matches ${o.all_m} (with him ${o.with_him})`);
  } catch (e) { console.error('inspect:', e.message); }
}
/* admin: REPORT_REGIONS=<any word> prints players and challenges by region/city to the logs on start (read-only) */
async function adminRegions(){
  if (!String(process.env.REPORT_REGIONS || '').trim()) return;
  try {
    const reg = u => `COALESCE(NULLIF(${u}.region, ''), ${u}.city)`;
    const players = (await q(`SELECT ${reg('u')} AS region, u.city, count(*)::int AS n FROM users u WHERE NOT u.demo GROUP BY 1, 2 ORDER BY 1, 3 DESC`)).rows;
    console.log('regions: players by region / city (real players only)');
    for (const r of players) console.log(`  players ${r.region} / ${r.city}: ${r.n}`);
    const ms = (await q(`SELECT ${reg('ua')} AS region, ua.city, m.status, count(*)::int AS n,
        count(*) FILTER (WHERE ub.id IS NOT NULL AND ${reg('ub')} <> ${reg('ua')})::int AS cross_region
      FROM matches m JOIN users ua ON ua.id = m.a LEFT JOIN users ub ON ub.id = m.b
      WHERE NOT ua.demo GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`)).rows;
    console.log('regions: challenges by creator region / city and status');
    for (const r of ms) console.log(`  challenges ${r.region} / ${r.city} [${r.status}]: ${r.n}${r.cross_region ? ` (opponent from another region: ${r.cross_region})` : ''}`);
    const out = (await q(`SELECT m.created_at, ua.nick AS a, ua.city AS ca, ub.nick AS b, ub.city AS cb, m.status, m.place, m.sa, m.sb
      FROM matches m JOIN users ua ON ua.id = m.a LEFT JOIN users ub ON ub.id = m.b
      WHERE NOT ua.demo AND (ua.city <> 'Ташкент' OR (ub.id IS NOT NULL AND ub.city <> 'Ташкент')) ORDER BY m.created_at`)).rows;
    console.log(`regions: ${out.length} challenges with a player outside Ташкент`);
    for (const m of out) console.log(`  ${m.created_at.toISOString().slice(5, 16)} «${m.a}» (${m.ca}) vs «${m.b || '—'}»${m.cb ? ' (' + m.cb + ')' : ''} [${m.status}] at ${m.place}${m.sa != null ? ` score ${m.sa}:${m.sb}` : ''}`);
  } catch (e) { console.error('regions:', e.message); }
}
/* admin: RECENT_CHALLENGES=<hours> prints the challenges created in the last N hours to the logs on start (read-only) */
async function adminRecent(){
  const h = parseInt(process.env.RECENT_CHALLENGES || '', 10); if (!(h > 0)) return;
  try {
    const r = (await q(`SELECT m.created_at, m.when_at, m.status, m.place, m.bo, ua.nick AS a, ua.city AS ca, ub.nick AS b, ub.city AS cb
      FROM matches m JOIN users ua ON ua.id = m.a LEFT JOIN users ub ON ub.id = m.b
      WHERE m.created_at > now() - $1::int * interval '1 hour' ORDER BY m.created_at`, [h])).rows;
    const t = d => new Date(new Date(d).getTime() + 5 * 3600e3).toISOString().slice(5, 16).replace('T', ' ');
    console.log(`recent: ${r.length} challenges in the last ${h} h (Tashkent time)`);
    for (const m of r) console.log(`  made ${t(m.created_at)} by «${m.a}» (${m.ca}) → ${m.b ? '«' + m.b + '» (' + m.cb + ')' : 'anyone'} | play ${t(m.when_at)} at «${m.place}», to ${m.bo === 5 ? 3 : 2} wins | ${m.status}`);
  } catch (e) { console.error('recent:', e.message); }
}
const ACT_OK = /^\/api\/(state|stamp|notifications\/read|challenges(\/.*)?|players\/[^/]+|nick)$/;
async function auth(req){
  const t = readToken(cookieOf(req) || req.get('X-Pf-Session')); if (!t) return null;
  const r = await q('SELECT * FROM users WHERE id = $1', [t.uid]);
  const u = r.rows[0]; if (!u || u.session_ver !== t.ver) return null;
  const as = req.get('X-Pf-As');
  if (as && isAdmin(u)) {
    if (!ACT_OK.test(req.path)) bad('Сначала вернитесь в свой аккаунт', 403);
    const d = /^[0-9a-f-]{36}$/i.test(as) && (await q('SELECT * FROM users WHERE id=$1 AND demo', [as])).rows[0];
    if (!d) bad('Демо-игрок не найден', 404);
    req.pfOwner = u;
    return d;
  }
  return u;
}
// what each demo player has waiting: challenges to answer, matches to play or score, scores to confirm
async function demoList(){
  return (await q(`SELECT u.id, u.nick, u.city, u.rating, u.wins, u.losses, u.ava_kind, u.ava_fur,
      (SELECT count(*) FROM matches m WHERE m.b = u.id AND m.status = 'invite')::int AS invites,
      (SELECT count(*) FROM matches m WHERE (m.a = u.id OR m.b = u.id) AND (
          (m.status = 'booked' AND m.when_at < now()) OR (m.status = 'check' AND m.reported_by <> u.id)))::int AS todo,
      (SELECT count(*) FROM matches m WHERE (m.a = u.id OR m.b = u.id) AND m.status IN ('booked','check'))::int AS active
    FROM users u WHERE u.demo ORDER BY u.rating DESC`)).rows
    .map(d => ({ id: d.id, name: d.nick, city: d.city, rating: d.rating, w: d.wins, l: d.losses, ava: { k: d.ava_kind, fur: d.ava_fur }, invites: d.invites, todo: d.todo, active: d.active }));
}
async function must(req){ const u = await auth(req); if (!u) bad('Войдите в аккаунт', 401); return u; }

const pub = u => ({ id: u.id, name: u.nick, city: u.city, region: u.region || RG.REGION_OF[u.city] || '', rating: u.rating, w: u.wins, l: u.losses, ava: { k: u.ava_kind, fur: u.ava_fur } });
function matchOut(m, me){
  const mine = me && (m.a === me || m.b === me);
  const showContacts = mine && (m.status === 'booked' || m.status === 'check');
  return {
    id: m.id, a: m.a, b: m.b, status: m.status, bo: m.bo, when: new Date(m.when_at).getTime(), place: m.place,
    ca: showContacts || (mine && m.a === me) ? m.ca : undefined,
    cb: showContacts || (mine && m.b === me) ? m.cb : undefined,
    sa: m.sa, sb: m.sb, by: m.reported_by, winner: m.winner, d: m.delta, dl: m.delta_l == null ? m.delta : m.delta_l,
    acc: m.accepted_at ? new Date(m.accepted_at).getTime() : undefined,
    due: m.status === 'check' ? new Date(m.reported_at || m.updated_at).getTime() + SCORE_WAIT_MS : undefined
  };
}

/* ---- auth ---- */
app.get('/api/me', wrap(async (req, res) => { const u = await auth(req); res.json({ me: u ? pub(u) : null }); }));

async function tgOwner(tgId){ return (await q('SELECT o.user_id, u.nick FROM tg_owners o JOIN users u ON u.id = o.user_id WHERE o.tg_id = $1', [tgId])).rows[0]; }
const tgTaken = nick => `С этого Telegram уже создан аккаунт «${nick}». Войдите в него. Если забыли пароль — нажмите «Забыли пароль?»`;

app.post('/api/register', wrap(async (req, res) => {
  // new accounts only from the Telegram Mini App: every account belongs to one Telegram account
  const tu = req.body.initData ? tgWebAppUser(req.body.initData) : null;
  if (!tu) bad(`Новые аккаунты создаются только в Telegram: откройте @${BOT_NAME || 'podachafitbot'} и нажмите «Играть»`, 403);
  { const own = await tgOwner(tu.id); if (own) bad(tgTaken(own.nick), 409); }
  const nick = String(req.body.nick || '').trim().replace(/^@/, ''), pass = String(req.body.pass || '');
  { const ne = nickError(nick); if (ne) bad(ne); }
  if (RESERVED.includes(nick.toLowerCase())) bad('Этот никнейм уже существует. Выберите другой');
  const { region, city } = location(req.body.region, req.body.city);
  if (pass.length < 6 || pass.length > 100) bad('Пароль — минимум 6 символов');
  const ava = req.body.ava || {};
  const kind = KINDS.includes(ava.k) ? ava.k : KINDS[crypto.randomInt(KINDS.length)];
  const code = newCode();
  try {
    const r = await q(`INSERT INTO users (nick, nick_lower, pass_hash, code_hash, city, region, ava_kind) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [nick, nick.toLowerCase(), await bcrypt.hash(pass, 10), await bcrypt.hash(code, 10), city, region, kind]);
    const u = r.rows[0];
    if (tu) await q('INSERT INTO tg_owners (tg_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [tu.id, u.id]);
    setSession(res, u.id, u.session_ver); res.json({ me: pub(u), code });
  } catch (e) { if (e.code === '23505') bad('Этот никнейм уже существует. Выберите другой'); throw e; }
}));

app.post('/api/login', wrap(async (req, res) => {
  const nick = String(req.body.nick || '').trim().replace(/^@/, '').toLowerCase(), pass = String(req.body.pass || '');
  if (tooMany('l:' + nick)) bad('Вы слишком много раз ввели неверный пароль. Попробуйте ещё раз через 15 минут', 429);
  const u = (await q('SELECT * FROM users WHERE nick_lower = $1', [nick])).rows[0];
  if (!u || !(await bcrypt.compare(pass, u.pass_hash))) { failed('l:' + nick); if (tooMany('l:' + nick)) bad('Вы слишком много раз ввели неверный пароль. Попробуйте ещё раз через 15 минут', 429); bad('Неверный никнейм или пароль', 401); }
  fails.delete('l:' + nick); setSession(res, u.id, u.session_ver); res.json({ me: pub(u) });
}));

app.post('/api/reset', wrap(async (req, res) => {
  const nick = String(req.body.nick || '').trim().replace(/^@/, '').toLowerCase(), code = String(req.body.code || '').trim().toUpperCase(), pass = String(req.body.pass || '');
  if (tooMany('r:' + nick)) bad('Слишком много попыток. Подождите 15 минут', 429);
  const u = (await q('SELECT * FROM users WHERE nick_lower = $1', [nick])).rows[0];
  if (!u || !(await bcrypt.compare(code, u.code_hash))) { failed('r:' + nick); bad('Никнейм или код не подходят', 401); }
  if (pass.length < 6 || pass.length > 100) bad('Пароль — минимум 6 символов');
  const fresh = newCode();
  const r = await q('UPDATE users SET pass_hash=$2, code_hash=$3, session_ver=session_ver+1 WHERE id=$1 RETURNING *', [u.id, await bcrypt.hash(pass, 10), await bcrypt.hash(fresh, 10)]);
  fails.delete('r:' + nick); setSession(res, u.id, r.rows[0].session_ver); res.json({ me: pub(r.rows[0]), code: fresh });
}));

app.post('/api/logout', (req, res) => { clearSession(res); res.json({ ok: true }); });

/* ---- change password while logged in (current password required) ---- */
app.post('/api/password', wrap(async (req, res) => {
  const u = await must(req);
  const old = String(req.body.old || ''), pass = String(req.body.pass || '');
  if (tooMany('p:' + u.id)) bad('Вы слишком много раз ввели неверный пароль. Попробуйте ещё раз через 15 минут', 429);
  if (!(await bcrypt.compare(old, u.pass_hash))) { failed('p:' + u.id); if (tooMany('p:' + u.id)) bad('Вы слишком много раз ввели неверный пароль. Попробуйте ещё раз через 15 минут', 429); bad('Текущий пароль неверный'); }
  if (pass.length < 6 || pass.length > 100) bad('Новый пароль — минимум 6 символов');
  fails.delete('p:' + u.id);
  // signs out every other device; this one gets a fresh session
  const r = await q('UPDATE users SET pass_hash=$2, session_ver=session_ver+1 WHERE id=$1 RETURNING session_ver', [u.id, await bcrypt.hash(pass, 10)]);
  setSession(res, u.id, r.rows[0].session_ver);
  res.json({ ok: true });
}));

/* ---- profile: nickname and city can be changed ---- */
function nickProblem(nick){
  { const ne = nickError(nick); if (ne) return ne; }
  if (RESERVED.includes(nick.toLowerCase())) return 'Этот никнейм уже существует. Выберите другой';
  return null;
}
app.get('/api/nick', wrap(async (req, res) => {
  const u = await auth(req);
  const nick = String(req.query.n || '').trim().replace(/^@/, '');
  const problem = nickProblem(nick);
  if (problem) return res.json({ free: false, error: problem });
  const r = await q('SELECT id FROM users WHERE nick_lower=$1', [nick.toLowerCase()]);
  const free = !r.rows[0] || (u && r.rows[0].id === u.id);
  res.json({ free, error: free ? null : 'Этот никнейм уже существует. Выберите другой' });
}));
app.post('/api/profile', wrap(async (req, res) => {
  const u = await must(req);
  const nick = String(req.body.nick || '').trim().replace(/^@/, '');
  const problem = nickProblem(nick); if (problem) bad(problem);
  const { region, city } = location(req.body.region, req.body.city);
  try {
    const r = await q('UPDATE users SET nick=$2, nick_lower=$3, city=$4, region=$5 WHERE id=$1 RETURNING *', [u.id, nick, nick.toLowerCase(), city, region]);
    res.json({ me: pub(r.rows[0]) });
  } catch (e) { if (e.code === '23505') bad('Этот никнейм уже существует. Выберите другой'); throw e; }
}));

app.post('/api/avatar', wrap(async (req, res) => {
  const u = await must(req);
  const k = req.body.k, fur = req.body.fur || null;
  if (!KINDS.includes(k)) bad('Выберите животное');
  if (fur && !FURS.includes(fur)) bad('Выберите цвет');
  const r = await q('UPDATE users SET ava_kind=$2, ava_fur=$3 WHERE id=$1 RETURNING *', [u.id, k, fur]);
  res.json({ me: pub(r.rows[0]) });
}));

/* ---- Telegram Mini App: sign in with the data Telegram signs for the page ---- */
function tgWebAppUser(initData){
  if (!TG || !initData) return null;
  const params = new URLSearchParams(String(initData));
  const hash = params.get('hash'); if (!hash) return null;
  params.delete('hash');
  const check = [...params.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(TG).digest();
  const good = crypto.createHmac('sha256', secret).update(check).digest('hex');
  if (good.length !== hash.length || !crypto.timingSafeEqual(Buffer.from(good), Buffer.from(hash))) return null;
  if (Date.now() / 1000 - +params.get('auth_date') > 7 * 86400) return null;
  try { const u = JSON.parse(params.get('user') || 'null'); return u && Number.isSafeInteger(u.id) ? u : null; } catch (e) { return null; }
}
app.post('/api/tg/webapp', wrap(async (req, res) => {
  const tu = tgWebAppUser(req.body.initData);
  if (!tu) bad('Не удалось проверить данные Telegram', 401);
  const u = (await q('SELECT * FROM users WHERE tg_chat=$1', [tu.id])).rows[0];
  if (!u) return res.json({ linked: false });
  setSession(res, u.id, u.session_ver);
  res.json({ linked: true, me: pub(u) });
}));
app.post('/api/tg/webapp/link', wrap(async (req, res) => {
  const u = await must(req);
  const tu = tgWebAppUser(req.body.initData);
  if (!tu) bad('Не удалось проверить данные Telegram', 401);
  const own = await tgOwner(tu.id);
  if (own && own.user_id !== u.id) bad(`Этот Telegram уже привязан к аккаунту «${own.nick}»`, 409);
  await q('INSERT INTO tg_owners (tg_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [tu.id, u.id]);
  await q('UPDATE users SET tg_chat=NULL WHERE tg_chat=$1 AND id<>$2', [tu.id, u.id]);
  const already = u.tg_chat && +u.tg_chat === tu.id;
  await q('UPDATE users SET tg_chat=$2, tg_city=true, tg_mine=true WHERE id=$1', [u.id, tu.id]);
  if (!already) tgLater(() => tgSend(tu.id, `Готово, <b>${h(u.nick)}</b>! 🏓 Теперь Подача всегда под рукой: кнопка «Играть» внизу чата. Я пришлю новые вызовы в городе ${h(u.city)} и новости о ваших матчах.`));
  res.json({ ok: true });
}));

/* ---- Telegram linking ---- */
app.get('/api/tg', wrap(async (req, res) => {
  const u = await must(req);
  res.json({ available: !!(TG && BOT_NAME), bot: BOT_NAME, linked: !!u.tg_chat, city: u.tg_city, mine: u.tg_mine });
}));
app.post('/api/tg/link', wrap(async (req, res) => {
  const u = await must(req);
  if (!TG || !BOT_NAME) bad('Telegram-бот пока не подключён');
  const code = crypto.randomBytes(12).toString('base64url');
  await q(`DELETE FROM tg_links WHERE user_id=$1 OR expires_at < now()`, [u.id]);
  await q(`INSERT INTO tg_links (code, user_id, expires_at) VALUES ($1,$2, now() + interval '15 minutes')`, [code, u.id]);
  res.json({ url: `https://t.me/${BOT_NAME}?start=${code}` });
}));
app.post('/api/tg/prefs', wrap(async (req, res) => {
  const u = await must(req);
  await q('UPDATE users SET tg_city=$2, tg_mine=$3 WHERE id=$1', [u.id, !!req.body.city, !!req.body.mine]);
  res.json({ ok: true });
}));
app.post('/api/tg/unlink', wrap(async (req, res) => {
  const u = await must(req);
  if (u.tg_chat) tgLater(() => tgSend(u.tg_chat, 'Уведомления отключены. Включить снова можно в профиле на сайте.'));
  await q('UPDATE users SET tg_chat=NULL WHERE id=$1', [u.id]);
  res.json({ ok: true });
}));
app.post('/tg/:hook', wrap(async (req, res) => {
  if (req.params.hook !== TG_HOOK || req.get('X-Telegram-Bot-Api-Secret-Token') !== TG_HOOK) return res.sendStatus(404);
  res.json({ ok: true });
  const msg = req.body && req.body.message;
  if (!msg || !msg.chat || msg.chat.type !== 'private' || typeof msg.text !== 'string') return;
  const chat = msg.chat.id, text = msg.text.trim();
  if (/^\/stop/.test(text)){
    await q('UPDATE users SET tg_chat=NULL WHERE tg_chat=$1', [chat]);
    return tgSend(chat, 'Уведомления отключены. Играть можно как раньше — кнопка «Играть» внизу чата. Включить уведомления снова: «Играть» → Профиль → «Подключить бота».', 'Играть');
  }
  const code = (text.match(/^\/start\s+([A-Za-z0-9_-]{8,64})$/) || [])[1];
  if (!code){
    const linked = (await q('SELECT nick FROM users WHERE tg_chat=$1', [chat])).rows[0];
    return tgSend(chat, linked ? `С возвращением, <b>${h(linked.nick)}</b>! 🏓\nНажмите «Играть», чтобы открыть вызовы и матчи. Я пришлю новые вызовы в вашем городе и новости о ваших матчах.\n\n/stop — отключить уведомления.`
      : 'Привет! Это Подача FIT 🏓\nЗдесь можно найти соперника по настольному теннису, бросить вызов и следить за рейтингом.\n\nНажмите «Играть» внизу чата. Войти нужно один раз — дальше всё прямо в Telegram, а я буду присылать вызовы и новости о ваших матчах.', 'Играть');
  }
  const link = (await q(`DELETE FROM tg_links WHERE code=$1 AND expires_at > now() RETURNING user_id`, [code])).rows[0];
  if (!link) return tgSend(chat, 'Ссылка устарела. Просто нажмите «Играть» внизу чата — и войдите в Подачу прямо здесь.', 'Играть');
  { const own = await tgOwner(chat);
    if (own && own.user_id !== link.user_id) return tgSend(chat, `Этот Telegram уже привязан к аккаунту <b>${h(own.nick)}</b>. Второй аккаунт привязать нельзя.`, 'Играть');
    await q('INSERT INTO tg_owners (tg_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [chat, link.user_id]); }
  await q('UPDATE users SET tg_chat=NULL WHERE tg_chat=$1', [chat]);
  const u = (await q('UPDATE users SET tg_chat=$2, tg_city=true, tg_mine=true WHERE id=$1 RETURNING nick, city', [link.user_id, chat])).rows[0];
  tgSend(chat, `Готово, <b>${h(u.nick)}</b>! 🏓\nТеперь всё прямо в Telegram — нажмите «Играть» внизу чата.\n\nЯ пришлю:\n• новые вызовы в городе ${h(u.city)}\n• вызовы вам, принятые матчи и счета\n\n/stop — отключить уведомления.`, 'Играть');
}));

/* ---- everything the app shows, in one request ---- */
// tiny "has anything changed?" check, polled every few seconds; the app reloads /api/state only when it changes
app.get('/api/stamp', wrap(async (req, res) => {
  const u = await must(req);
  const r = (await q(`SELECT
      (SELECT coalesce(max(extract(epoch FROM updated_at)), 0) || ':' || count(*) FROM matches
         WHERE (status = 'open' AND when_at > now() - interval '3 hours') OR a = $1 OR b = $1) AS m,
      (SELECT coalesce(max(id), 0) || ':' || count(*) FROM notifications WHERE user_id = $1 AND read_at IS NULL) AS n,
      (SELECT count(*) || ':' || coalesce(sum(rating), 0) FROM users) AS u,
      (SELECT CASE WHEN $2 THEN (SELECT coalesce(max(extract(epoch FROM m.updated_at)), 0) || ':' || count(*) FROM matches m
         JOIN users d ON d.demo AND (d.id = m.a OR d.id = m.b)) ELSE '' END) AS d`, [u.id, isAdmin(req.pfOwner || u)])).rows[0];
  res.json({ s: `${r.m}|${r.n}|${r.u}|${r.d}` });
}));

app.get('/api/state', wrap(async (req, res) => {
  const u = await must(req);
  const players = (await q('SELECT * FROM users ORDER BY rating DESC LIMIT 2000')).rows.map(pub);
  const ms = (await q(`SELECT * FROM matches
      WHERE (status = 'open' AND when_at > now() - interval '3 hours' AND a IN (SELECT id FROM users WHERE city = $2))
         OR ((a = $1 OR b = $1) AND (status <> 'done' OR updated_at > now() - interval '120 days'))
      ORDER BY when_at DESC LIMIT 500`, [u.id, u.city])).rows;
  const notes = (await q(`SELECT id, kind, match_id, actor, created_at, read_at FROM notifications
      WHERE user_id = $1 AND read_at IS NULL AND created_at > now() - interval '30 days' ORDER BY created_at DESC LIMIT 40`, [u.id])).rows
    .map(n => ({ id: +n.id, kind: n.kind, match: n.match_id, actor: n.actor, at: new Date(n.created_at).getTime(), read: !!n.read_at }));
  res.json({ me: pub(u), players, matches: ms.map(m => matchOut(m, u.id)), notes,
    tg: { available: !!(TG && BOT_NAME), bot: BOT_NAME, linked: !!u.tg_chat, city: u.tg_city, mine: u.tg_mine },
    clubs: await CLUBS.activeClubs(), clubsBot: CLUBS.botName() || null,
    ...(isAdmin(req.pfOwner || u) ? { owner: true, acting: !!req.pfOwner, demo: await demoList() } : {}) });
}));

app.post('/api/notifications/read', wrap(async (req, res) => {
  const u = await must(req);
  // once seen, a notification is gone for good
  const ids = Array.isArray(req.body.ids) ? req.body.ids.map(Number).filter(Number.isSafeInteger) : null;
  if (ids) await q('DELETE FROM notifications WHERE user_id = $1 AND id = ANY($2)', [u.id, ids]);
  else await q('DELETE FROM notifications WHERE user_id = $1', [u.id]);
  res.json({ ok: true });
}));

/* ---- challenges ---- */
app.post('/api/challenges', wrap(async (req, res) => {
  const u = await must(req);
  const { who, when, bo, contact } = req.body;
  const place = String(req.body.place || '').trim().slice(0, 80);
  const t = new Date(when);
  if (isNaN(t) || t < Date.now() - 5 * 60e3 || t > Date.now() + 30 * 864e5) bad('Выберите время в ближайшие 30 дней');
  if (![3, 5].includes(+bo)) bad('Выберите формат игры');
  if (!place) bad('Укажите, где играем');
  if (hasContactInText(place)) bad('В поле «Где» нельзя писать контакты — для них есть отдельное поле');
  const c = normContact(contact && contact.type, contact && contact.val);
  if (!c) bad('Проверьте контакт');
  if (who){
    if (who === u.id) bad('Нельзя вызвать самого себя');
    const tgt = (await q('SELECT city FROM users WHERE id=$1', [who])).rows[0];
    if (!tgt) bad('Игрок не найден');
    if (tgt.city !== u.city) bad(`Вызывать можно только игроков из своего города (${u.city})`);
  }
  const waiting = (await q(`SELECT count(*)::int n FROM matches WHERE a=$1 AND status IN ('open','invite')`, [u.id])).rows[0].n;
  if (waiting >= 10) bad('У вас уже 10 ожидающих вызовов. Отмените один из них');
  const r = await q(`INSERT INTO matches (a, b, status, bo, when_at, place, ca) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [u.id, who || null, who ? 'invite' : 'open', +bo, t, place, c]);
  CLUBS.linkMatch(r.rows[0].id, place, u.city, u.region);   // statistics only: runs after, can't fail the challenge
  if (who) await notify(pool, who, 'invite', r.rows[0].id, u.id);
  else tgLater(() => tgCityAlert(r.rows[0].id));
  res.json({ ok: true });
}));

async function inTx(fn){ const c = await pool.connect(); try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); } }
async function lockMatch(c, id){ const r = await c.query('SELECT * FROM matches WHERE id=$1 FOR UPDATE', [id]); if (!r.rows[0]) bad('Матч не найден', 404); return r.rows[0]; }

app.post('/api/challenges/:id/accept', wrap(async (req, res) => {
  const u = await must(req);
  const c = normContact(req.body.contact && req.body.contact.type, req.body.contact && req.body.contact.val);
  if (!c) bad('Проверьте контакт');
  await inTx(async db => {
    const m = await lockMatch(db, req.params.id);
    const ok = (m.status === 'open' && m.a !== u.id) || (m.status === 'invite' && m.b === u.id);
    if (!ok) bad('Этот вызов уже неактуален');
    if (m.status === 'open') {
      const ac = (await db.query('SELECT city FROM users WHERE id=$1', [m.a])).rows[0];
      if (!ac || ac.city !== u.city) bad('Этот вызов из другого города');
    }
    await db.query(`UPDATE matches SET b=$2, cb=$3, status='booked', accepted_at=now(), updated_at=now() WHERE id=$1`, [m.id, u.id, c]);
    await notify(db, m.a, 'accepted', m.id, u.id);
  });
  res.json({ ok: true });
}));

app.post('/api/challenges/:id/cancel', wrap(async (req, res) => {
  const u = await must(req);
  await inTx(async db => {
    const m = await lockMatch(db, req.params.id);
    const ok = (m.a === u.id && ['open', 'invite', 'booked'].includes(m.status)) || (m.b === u.id && ['invite', 'booked'].includes(m.status));
    if (!ok) bad('Этот матч нельзя отменить');
    await db.query(`UPDATE matches SET status='cancelled', ca=NULL, cb=NULL, updated_at=now() WHERE id=$1`, [m.id]);
    await notify(db, m.a === u.id ? m.b : m.a, m.status === 'invite' && m.b === u.id ? 'declined' : 'cancelled', m.id, u.id);
  });
  res.json({ ok: true });
}));

app.post('/api/challenges/:id/score', wrap(async (req, res) => {
  const u = await must(req);
  const mine = +req.body.mine, theirs = +req.body.theirs;
  await inTx(async db => {
    const m = await lockMatch(db, req.params.id);
    if (m.a !== u.id && m.b !== u.id) bad('Это не ваш матч', 403);
    if (!['booked', 'check'].includes(m.status)) bad('Счёт для этого матча уже нельзя изменить');
    if (!okScore(m.bo, mine, theirs)) bad(`Победитель набирает ${need(m.bo)}`);
    const [sa, sb] = m.a === u.id ? [mine, theirs] : [theirs, mine];
    // the opponent correcting a reported score: now the first reporter has a day to answer
    const corrected = m.status === 'check' && m.reported_by && m.reported_by !== u.id;
    await db.query(`UPDATE matches SET sa=$2, sb=$3, reported_by=$4, status='check', reported_at=now(), updated_at=now() WHERE id=$1`, [m.id, sa, sb, u.id]);
    await notify(db, m.a === u.id ? m.b : m.a, corrected ? 'corrected' : 'score', m.id, u.id);
  });
  res.json({ ok: true });
}));

async function finish(db, m, confirmer){
  const wid = m.sa > m.sb ? m.a : m.b, lid = wid === m.a ? m.b : m.a;
  const rows = (await db.query('SELECT id, rating, wins, losses FROM users WHERE id = ANY($1) ORDER BY id FOR UPDATE', [[wid, lid]])).rows;
  const w = rows.find(r => r.id === wid), l = rows.find(r => r.id === lid);
  const gw = Math.max(m.sa, m.sb), gl = Math.min(m.sa, m.sb);
  const { gain, loss } = ratingChange(w, l, gw, gl, m.bo);
  await db.query('UPDATE users SET rating=rating+$2, wins=wins+1 WHERE id=$1', [wid, gain]);
  await db.query('UPDATE users SET rating=rating-$2, losses=losses+1 WHERE id=$1', [lid, loss]);
  await db.query(`UPDATE matches SET status='done', winner=$2, delta=$3, delta_l=$4, ca=NULL, cb=NULL, updated_at=now() WHERE id=$1`, [m.id, wid, gain, loss]);
  if (confirmer) await notify(db, m.reported_by, 'confirmed', m.id, confirmer);
  else { await notify(db, m.a, 'auto', m.id, null); await notify(db, m.b, 'auto', m.id, null); }
  return { winner: wid, gain, loss };
}

app.post('/api/challenges/:id/confirm', wrap(async (req, res) => {
  const u = await must(req);
  const out = await inTx(async db => {
    const m = await lockMatch(db, req.params.id);
    if (m.a !== u.id && m.b !== u.id) bad('Это не ваш матч', 403);
    if (m.status !== 'check' || m.reported_by === u.id) bad('Нечего подтверждать');
    return finish(db, m, u.id);
  });
  res.json({ ok: true, won: out.winner === u.id, gain: out.gain, loss: out.loss });
}));

app.post('/api/challenges/:id/reject', wrap(async (req, res) => {
  const u = await must(req);
  await inTx(async db => {
    const m = await lockMatch(db, req.params.id);
    if (m.a !== u.id && m.b !== u.id) bad('Это не ваш матч', 403);
    if (m.status !== 'check' || m.reported_by === u.id) bad('Нечего отклонять');
    // back to "played, no score yet": either player can enter the right score
    await db.query(`UPDATE matches SET sa=NULL, sb=NULL, reported_by=NULL, reported_at=NULL, status='booked', updated_at=now() WHERE id=$1`, [m.id]);
    await notify(db, m.reported_by, 'rejected', m.id, u.id);
  });
  res.json({ ok: true });
}));

// public card of a player for the challenge details: record and last 5 results (no contacts)
app.get('/api/players/:id', wrap(async (req, res) => {
  await must(req);
  const u = (await q('SELECT * FROM users WHERE id=$1', [req.params.id])).rows[0];
  if (!u) bad('Игрок не найден', 404);
  const last = (await q(`SELECT winner FROM matches WHERE status='done' AND (a=$1 OR b=$1) ORDER BY updated_at DESC LIMIT 5`, [u.id])).rows;
  const rank = u.wins + u.losses > 0 ? +(await q(`SELECT count(*) FROM users WHERE wins + losses > 0 AND rating > $1`, [u.rating])).rows[0].count + 1 : null;
  res.json({ player: pub(u), form: last.map(r => r.winner === u.id ? 'W' : 'L'), rank });
}));

/* ---- housekeeping: expire stale matches and wipe their contacts ---- */
async function housekeeping(){
  try {
    await q(`DELETE FROM notifications WHERE created_at < now() - interval '30 days'`);
    await q(`DELETE FROM tg_links WHERE expires_at < now()`);
    // challenges nobody played: cancelled 3 days after the planned time (a just-rejected score gets 2 more days)
    await q(`UPDATE matches SET status='cancelled', ca=NULL, cb=NULL, updated_at=now()
             WHERE status IN ('open','invite','booked') AND when_at < now() - interval '3 days' AND updated_at < now() - interval '2 days'`);
    // a reported score the opponent did not confirm, correct or reject within a day counts as confirmed
    const stale = (await q(`SELECT id FROM matches WHERE status='check' AND COALESCE(reported_at, updated_at) < now() - $1::int * interval '1 millisecond'`, [SCORE_WAIT_MS])).rows;
    for (const { id } of stale) await inTx(async db => { const m = await lockMatch(db, id); if (m.status === 'check') await finish(db, m, null); });
  } catch (e) { console.error('housekeeping:', e.message); }
}

/* ---- the app itself ---- */
app.get('/health', (req, res) => res.json({ ok: true }));
// the page itself is never cached, so phones always get the latest version after a deploy
const noCache = res => res.setHeader('Cache-Control', 'no-cache, must-revalidate');
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1h', index: 'index.html', setHeaders: (res, file) => { if (file.endsWith('.html') || file.endsWith('regions.js')) noCache(res); } }));
app.get('*', (req, res) => { noCache(res); res.sendFile(path.join(__dirname, 'public', 'index.html')); });

/* admin: delete accounts listed in the DELETE_NICKS variable (comma separated) at start-up.
   Their matches and notifications go with them (ON DELETE CASCADE). Remove the variable afterwards. */
/* admin: KEEP_ONLY_NICKS="nick1,nick2" deletes every other account at start-up.
   Safety: does nothing unless every listed nickname exists. Remove the variable afterwards. */
async function adminKeepOnly(){
  const keep = String(process.env.KEEP_ONLY_NICKS || '').split(',').map(x => x.trim().replace(/^@/, '').toLowerCase()).filter(Boolean);
  if (!keep.length) return;
  try {
    const found = (await q('SELECT nick_lower FROM users WHERE nick_lower = ANY($1)', [keep])).rows.map(r => r.nick_lower);
    const missing = keep.filter(k => !found.includes(k));
    if (missing.length) { console.error(`admin keep-only: not found ${missing.join(', ')} — nothing deleted`); return; }
    const gone = (await q('DELETE FROM users WHERE NOT (nick_lower = ANY($1)) RETURNING nick', [keep])).rows.map(r => r.nick);
    console.log(`admin keep-only: kept ${keep.join(', ')}; deleted ${gone.length}: ${gone.join(', ')}`);
  } catch (e) { console.error('admin keep-only:', e.message); }
}
async function adminDeletes(){
  const list = String(process.env.DELETE_NICKS || '').split(',').map(x => x.trim().replace(/^@/, '').toLowerCase()).filter(Boolean);
  for (const nick of list){
    try {
      const u = (await q('SELECT id, nick, city, rating, wins, losses FROM users WHERE nick_lower=$1', [nick])).rows[0];
      if (!u) { console.log(`admin delete: «${nick}» not found`); continue; }
      const m = (await q(`SELECT count(*) FILTER (WHERE status='done') AS done, count(*) FILTER (WHERE status<>'done') AS other FROM matches WHERE a=$1 OR b=$1`, [u.id])).rows[0];
      await q('DELETE FROM users WHERE id=$1', [u.id]);
      console.log(`admin delete: removed «${u.nick}» (${u.city}, rating ${u.rating}, ${u.wins}W/${u.losses}L) with ${m.done} played and ${m.other} other matches`);
    } catch (e) { console.error(`admin delete «${nick}»:`, e.message); }
  }
}

/* admin: SEED_DEMO=1 adds a starter set of players once (marked demo=true; nobody can log in as them).
   DELETE_DEMO=1 removes every demo player. */
const DEMO = [ // nick, city, rating, wins, losses, avatar, fur
  ['Sardor_tt', 'Ташкент', 1142, 9, 4, 'tiger', null], ['Nodir.tt', 'Ташкент', 1089, 6, 3, 'tiger', '#3A3D46'],
  ['Dilshod', 'Самарканд', 1118, 8, 4, 'eagle', null], ['Jasur.uz', 'Ташкент', 1096, 7, 5, 'wolf', '#3D78C9'],
  ['Shohruh_spin', 'Ташкент', 1078, 6, 4, 'panther', null], ['Bekzod_07', 'Ташкент', 1061, 6, 5, 'bear', null],
  ['Ulugbek_88', 'Андижан', 1054, 5, 4, 'bull', null], ['Sherzod_t', 'Чирчик', 1046, 5, 3, 'wolf', null],
  ['Otabek_pp', 'Ташкент', 1034, 5, 5, 'fox', null], ['Aziza_tt', 'Ташкент', 1023, 4, 3, 'owl', '#C76A9A'],
  ['Javohir', 'Бухара', 1012, 4, 4, 'lion', null], ['Kamola', 'Ташкент', 1004, 3, 3, 'panda', null],
  ['Madina.k', 'Наманган', 987, 3, 4, 'raccoon', '#7A5CC9'], ['Farrux', 'Фергана', 968, 2, 4, 'boar', null],
  ['Islom_ping', 'Самарканд', 951, 2, 5, 'fox', '#5C9E48'],
];
async function adminDemo(){
  try {
    if (process.env.DELETE_DEMO === '1') {
      const gone = (await q('DELETE FROM users WHERE demo RETURNING nick')).rows.map(r => r.nick);
      console.log(`admin demo: removed ${gone.length} demo players`);
      return;
    }
    if (process.env.SEED_DEMO !== '1') return;
    await q('CREATE TABLE IF NOT EXISTS settings (key text PRIMARY KEY, value text)');
    if ((await q(`SELECT 1 FROM settings WHERE key='demo_seeded'`)).rows.length) return;   // only once
    const added = [];
    for (const [nick, city, rating, w, l, kind, fur] of DEMO) {
      const lock = await bcrypt.hash(crypto.randomBytes(24).toString('hex'), 10);          // random, never stored: no one can log in
      const r = await q(`INSERT INTO users (nick, nick_lower, pass_hash, code_hash, city, region, ava_kind, ava_fur, rating, wins, losses, demo, tg_city, tg_mine)
        VALUES ($1,$2,$3,$3,$4,$5,$6,$7,$8,$9,$10,true,false,false) ON CONFLICT (nick_lower) DO NOTHING RETURNING nick`,
        [nick, nick.toLowerCase(), lock, city, RG.REGION_OF[city] || '', kind, fur, rating, w, l]);
      if (r.rows.length) added.push(nick);
    }
    await q(`INSERT INTO settings (key, value) VALUES ('demo_seeded', now()::text) ON CONFLICT (key) DO NOTHING`);
    console.log(`admin demo: added ${added.length} players: ${added.join(', ')}`);
  } catch (e) { console.error('admin demo:', e.message); }
}

/* admin: broadcasts. BROADCAST=<name from BROADCASTS> sends that message once to every player linked to the bot
   (players who turned off both kinds of notifications are skipped). BROADCAST_TEST=<name> sends it only to the owner,
   as many times as you restart — use it to check how it looks first. Each name is sent to everyone only once. */
const BROADCASTS = {
  challenge1: `🏓 <b>Ракетка скучает…</b>\n\nТвой рейтинг сам себя не поднимет 😏 В твоём городе уже кто-то тренирует подачу, чтобы обыграть именно тебя.\n\nБрось вызов первым 👇`,
  constitution1: `🇺🇿 <b>С праздником, дорогие игроки!</b>\n\n8 декабря — День Конституции Республики Узбекистан. День, когда мы особенно гордимся своей страной ❤️\n\nСильная страна начинается с сильных людей. Каждая победа за столом — маленький вклад в спортивную славу Узбекистана 💪\n\nСегодня выходной: время для игры, друзей и праздника 🏓`
};
const BROADCAST_BUTTONS = { challenge1: '🎯 Найти соперника', constitution1: '🏓 Бросить вызов' };
// optional picture per broadcast: a file in public/broadcasts/ (the text becomes its caption, max 1024 characters)
const BROADCAST_PHOTOS = { challenge1: 'broadcasts/challenge1.jpg', constitution1: 'broadcasts/constitution1.jpg' };
const broadcastFileIds = {};
async function tgBroadcastSend(chat, tag){
  const pic = BROADCAST_PHOTOS[tag];
  if (!pic || !fs.existsSync(path.join(__dirname, 'public', pic))) return tgSend(chat, BROADCASTS[tag], BROADCAST_BUTTONS[tag]);
  const b = BROADCAST_BUTTONS[tag];
  const btn = b ? (/^https:/.test(APP_URL) ? { text: b, web_app: { url: APP_URL } } : { text: b, url: APP_URL }) : null;
  // first send uploads the file; Telegram then gives a file_id that is reused for everyone else
  let r = null;
  try {
    const fd = new FormData();
    fd.append('chat_id', String(chat));
    fd.append('caption', BROADCASTS[tag]); fd.append('parse_mode', 'HTML');
    if (btn) fd.append('reply_markup', JSON.stringify({ inline_keyboard: [[btn]] }));
    if (broadcastFileIds[tag]) fd.append('photo', broadcastFileIds[tag]);
    else fd.append('photo', new Blob([fs.readFileSync(path.join(__dirname, 'public', pic))], { type: 'image/jpeg' }), path.basename(pic));
    r = await (await fetch(`https://api.telegram.org/bot${TG}/sendPhoto`, { method: 'POST', body: fd })).json();
    if (r && r.ok && r.result && r.result.photo) broadcastFileIds[tag] = r.result.photo[r.result.photo.length - 1].file_id;
  } catch (e) { console.error('telegram: sendPhoto', e.message); }
  if (r && !r.ok && (r.error_code === 403 || /chat not found/i.test(r.description || ''))) await q('UPDATE users SET tg_chat=NULL WHERE tg_chat=$1', [chat]);
  return r;
}
async function adminBroadcast(){
  const test = String(process.env.BROADCAST_TEST || '').trim(), tag = String(process.env.BROADCAST || '').trim();
  if (!TG || (!test && !tag)) return;
  try {
    await q('CREATE TABLE IF NOT EXISTS settings (key text PRIMARY KEY, value text)');
    if (test && !adminBroadcast.timed) {
      if (!BROADCASTS[test]) { console.error(`broadcast test: unknown name «${test}»`); }
      else {
        const o = OWNER_ID && (await q('SELECT tg_chat FROM users WHERE id=$1', [OWNER_ID])).rows[0];
        if (!o || !o.tg_chat) console.error('broadcast test: owner has no Telegram linked');
        else { const r = await tgBroadcastSend(o.tg_chat, test); console.log(`broadcast test «${test}»: ${r && r.ok ? 'sent to owner' : 'failed ' + (r && r.description)}`); }
      }
    }
    if (!tag) return;
    if (!BROADCASTS[tag]) { console.error(`broadcast: unknown name «${tag}»`); return; }
    // BROADCAST_AT=2026-12-08T00:00+05:00 waits until that moment (survives restarts: each start re-schedules)
    const at = Date.parse(String(process.env.BROADCAST_AT || '').trim());
    if (!adminBroadcast.timed && at && at > Date.now()) {
      const done = (await q(`SELECT 1 FROM settings WHERE key=$1`, ['broadcast:' + tag])).rowCount;
      if (done) { console.log(`broadcast «${tag}»: already sent earlier, skipping`); return; }
      console.log(`broadcast «${tag}»: scheduled for ${new Date(at).toISOString()} (in ${Math.round((at - Date.now()) / 60e3)} min)`);
      const wait = () => { const left = at - Date.now(); if (left > 0) return setTimeout(wait, Math.min(left, 3600e3)); adminBroadcast.timed = true; adminBroadcast(); };
      wait(); return;
    }
    // claim the name first, so a restart never sends it twice
    const claim = await q(`INSERT INTO settings (key, value) VALUES ($1, now()::text) ON CONFLICT (key) DO NOTHING RETURNING key`, ['broadcast:' + tag]);
    if (!claim.rowCount) { console.log(`broadcast «${tag}»: already sent earlier, skipping`); return; }
    const chats = (await q(`SELECT DISTINCT tg_chat FROM users WHERE tg_chat IS NOT NULL AND NOT demo AND (tg_mine OR tg_city)`)).rows.map(r => r.tg_chat);
    console.log(`broadcast «${tag}»: sending to ${chats.length} players`);
    let ok = 0, fail = 0;
    for (const chat of chats){
      const r = await tgBroadcastSend(chat, tag);
      if (r && r.ok) ok++; else fail++;
      await new Promise(res => setTimeout(res, 60));   // ~16 a second, well under Telegram's limit
    }
    console.log(`broadcast «${tag}»: done — ${ok} delivered, ${fail} failed (blocked the bot / deleted chat)`);
  } catch (e) { console.error('broadcast:', e.message); }
}

(async () => {
  for (let i = 0; i < 10; i++){ try { await migrate(); break; } catch (e) { console.error('DB not ready:', e.message); await new Promise(r => setTimeout(r, 3000)); if (i === 9) process.exit(1); } }
  await adminKeepOnly();
  await adminDeletes();
  await adminDemo();
  await findOwner();
  await adminClearActive();
  await adminInspect();
  await adminStats();
  await adminFind();
  await adminRegions();
  await adminRecent();
  await CLUBS.logStats();
  housekeeping(); setInterval(housekeeping, 5 * 60e3);
  tgSetup().catch(e => console.error('telegram setup:', e.message));
  adminBroadcast();
  CLUBS.setup().catch(e => console.error('clubs bot setup:', e.message));
  app.listen(PORT, () => console.log(`podacha.fit listening on ${PORT}`));
})();
