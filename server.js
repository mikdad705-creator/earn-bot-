import express from 'express';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
const E = process.env;
for (const k of ['BOT_TOKEN','APP_URL','ADMIN_ID','REWARD_SECRET','CHANNEL','BOT_USERNAME']) if (!E[k]) throw new Error('missing ' + k);
const nano = v => Math.round(Number(v) * 1e9);
const PPA = Number(E.POINTS_PER_AD || 100), CP = Number(E.CHANNEL_POINTS || 200), SHARE = Number(E.USER_SHARE || 0.4), MIN = nano(E.MIN_WITHDRAW), LIMIT = Number(E.DAILY_LIMIT || 0);
const db = new DatabaseSync(E.DB_PATH || 'data.db');
db.exec(`CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, bal INTEGER DEFAULT 0, wallet TEXT, last INTEGER DEFAULT 0, day TEXT, n INTEGER DEFAULT 0, joined INTEGER DEFAULT 0, pts INTEGER DEFAULT 0, ref TEXT, ads INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS withdrawals(id INTEGER PRIMARY KEY, user TEXT, amount INTEGER, wallet TEXT, status TEXT DEFAULT 'pending');`);
const q = (s, ...a) => db.prepare(s).run(...a), one = (s, ...a) => db.prepare(s).get(...a);
const user = id => { q('INSERT OR IGNORE INTO users(id) VALUES(?)', id); return one('SELECT * FROM users WHERE id=?', id); };
const tg = (method, body) => fetch(`https://api.telegram.org/bot${E.BOT_TOKEN}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json());

const app = express();
app.use(express.json(), express.static('public'));
app.get('/tonconnect-manifest.json', (_, res) => res.set('access-control-allow-origin', '*').json({ url: E.APP_URL, name: 'Earn', iconUrl: E.APP_URL + '/icon.png' }));

// AdsGram يستدعي هذا الرابط بعد مشاهدة الإعلان
app.get('/reward', (req, res) => {
  const id = String(req.query.userid || '');
  if (req.query.key !== E.REWARD_SECRET || !/^\d+$/.test(id)) return res.sendStatus(403);
  const u = user(id), today = new Date().toISOString().slice(0, 10), n = u.day === today ? u.n : 0;
  if (Date.now() - u.last >= 15000 && (!LIMIT || n < LIMIT))
    {
    q('UPDATE users SET pts=pts+?, last=?, day=?, n=?, ads=ads+1 WHERE id=?', PPA, Date.now(), today, n + 1, id);
    // مكافأة الداعي بعد أن يشاهد المدعو 5 إعلانات
    if (u.ref && u.ads === 4) q('UPDATE users SET pts=pts+? WHERE id=?', Number(E.REF_POINTS || 500), u.ref);
  }
  res.send('ok');
});

// التحقق من أن الطلب قادم من تلجرام فعلا
function auth(req, res, next) {
  const p = new URLSearchParams(req.get('x-init-data') || ''), hash = p.get('hash');
  p.delete('hash');
  const str = [...p].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const key = crypto.createHmac('sha256', 'WebAppData').update(E.BOT_TOKEN).digest();
  const good = crypto.createHmac('sha256', key).update(str).digest('hex');
  if (hash !== good || Date.now() / 1000 - p.get('auth_date') > 86400) return res.sendStatus(401);
  req.uid = String(JSON.parse(p.get('user')).id);
  next();
}
const state = id => { const u = user(id); return {
  balance: u.bal / 1e9, points: u.pts, id, link: `https://t.me/${E.BOT_USERNAME}?start=ref_${id}`, refs: one('SELECT COUNT(*) c FROM users WHERE ref=?', id).c, refPoints: Number(E.REF_POINTS || 500), wallet: u.wallet, joined: !!u.joined,
  today: u.day === new Date().toISOString().slice(0, 10) ? u.n : 0,
  reward: PPA, min: MIN / 1e9, block: E.ADSGRAM_BLOCK_ID,
  channel: E.CHANNEL, channelReward: CP,
  history: db.prepare('SELECT amount/1e9 amount, status FROM withdrawals WHERE user=? ORDER BY id DESC LIMIT 5').all(id) }; };
app.get('/api/me', auth, (req, res) => res.json(state(req.uid)));
app.post('/api/wallet', auth, (req, res) => {
  user(req.uid);
  q('UPDATE users SET wallet=? WHERE id=?', String(req.body.address || '').slice(0, 80) || null, req.uid);
  res.json(state(req.uid));
});
app.post('/api/task', auth, async (req, res) => {
  const r = await tg('getChatMember', { chat_id: E.CHANNEL, user_id: Number(req.uid) });
  if (!['member','administrator','creator'].includes(r.result?.status)) return res.status(400).json({ error: 'اشترك في القناة أولاً' });
  user(req.uid);
  q('UPDATE users SET pts=pts+?, joined=1 WHERE id=? AND joined=0', CP, req.uid);
  res.json(state(req.uid));
});
app.post('/api/withdraw', auth, async (req, res) => {
  const u = user(req.uid);
  if (!u.wallet) return res.status(400).json({ error: 'اربط محفظتك أولاً' });
  if (u.bal < MIN) return res.status(400).json({ error: 'رصيدك أقل من الحد الأدنى للسحب' });
  q('UPDATE users SET bal=0 WHERE id=?', u.id);
  const { lastInsertRowid: wid } = q('INSERT INTO withdrawals(user,amount,wallet) VALUES(?,?,?)', u.id, u.bal, u.wallet);
  res.json(state(u.id));
  await tg('sendMessage', { chat_id: E.ADMIN_ID, text: `طلب سحب #${wid}\nالمستخدم: ${u.id}\nالمبلغ: ${u.bal / 1e9} TON\nالمحفظة: ${u.wallet}\n\nبعد التحويل أرسل: /paid ${wid}` });
});
app.listen(E.PORT || 3000);

tg('setChatMenuButton', { menu_button: { type: 'web_app', text: 'العب', web_app: { url: E.APP_URL } } });
let offset = 0;
async function poll() {
  try {
    const r = await tg('getUpdates', { offset, timeout: 30 });
    for (const up of r.result || []) {
      offset = up.update_id + 1;
      const m = up.message; if (!m?.text) continue;
      if (m.text.startsWith('/start'))
        await tg('sendMessage', { chat_id: m.chat.id, text: 'أهلاً! شاهد الإعلانات ونفذ المهام واربح TON', reply_markup: { inline_keyboard: [[{ text: 'ابدأ الربح', web_app: { url: E.APP_URL } }]] } });
      const ref = m.text.match(/^\/start ref_(\d+)$/), me = String(m.from.id);
      if (ref && ref[1] !== me && !one('SELECT 1 x FROM users WHERE id=?', me) && one('SELECT 1 x FROM users WHERE id=?', ref[1]))
        q('INSERT INTO users(id, ref) VALUES(?, ?)', me, ref[1]);
      // /distribute 10  = وصلني 10 TON من الإعلانات
      const dist = m.text.match(/^\/distribute (\d+(\.\d+)?)$/);
      if (dist && String(m.from.id) === E.ADMIN_ID) {
        const pool = Math.floor(nano(dist[1]) * SHARE), total = one('SELECT SUM(pts) t FROM users').t;
        if (total) q('UPDATE users SET bal = bal + CAST(? * (pts * 1.0 / ?) AS INTEGER), pts = 0', pool, total);
        await tg('sendMessage', { chat_id: m.chat.id, text: total ? `تم توزيع ${pool / 1e9} TON` : 'لا توجد نقاط' });
      }
      const paid = m.text.match(/^\/paid (\d+)$/);
      if (paid && String(m.from.id) === E.ADMIN_ID) {
        const w = one("SELECT * FROM withdrawals WHERE id=? AND status='pending'", Number(paid[1]));
        if (w) { q("UPDATE withdrawals SET status='paid' WHERE id=?", w.id); await tg('sendMessage', { chat_id: w.user, text: 'تم تحويل أرباحك إلى محفظتك' }); }
      }
    }
  } catch (e) { console.error(e.message); await new Promise(r => setTimeout(r, 3000)); }
  poll();
}
poll();
