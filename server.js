// 위뜨창고 서버 — Pi 로그인·KYC(메인넷 지갑) 확인, 글·채팅, 시세·10분 고정, 블록체인 입금 확인,
// 출석·포인트, 위뜨세이프티(창고 보관판매), 입점 신청, 관리자. 위뜨창고는 Pi를 맡지 않아요(사용자끼리 직접 송금).
const http = require('http'), https = require('https'), fs = require('fs'), path = require('path'), zlib = require('zlib'), crypto = require('crypto');
const PORT = process.env.PORT || 8080;

// ---------- 환경변수 (대소문자·띄어쓰기 달라도 찾기) ----------
function env(n) { const k = Object.keys(process.env).find(x => x.replace(/[^a-z]/gi, '').toLowerCase() === n); return k ? String(process.env[k]).trim() : '' }
const IS_TESTNET = !!env('testnet');
const P = 'wc:' + (IS_TESTNET ? 't:' : '');                       // Redis 키 앞부분 (테스트넷은 따로)
const HORIZON = IS_TESTNET ? 'api.testnet.minepi.com' : 'api.mainnet.minepi.com';
const ADMINS = env('adminusers').split(',').map(s => s.trim().toLowerCase()).filter(Boolean); // 관리자 Pi 아이디 (예: ADMIN_USERS=myname)
const STATS_KEY = env('statskey') || 'c5e8a2d1';
const WAREHOUSE = env('warehouseaddr') || '[창고 주소는 관리자 설정에서 정해져요]';
const QUOTE_MS = 10 * 60e3;                                         // 시세 고정 10분

// ---------- 공통 도구 ----------
const kstDay = (o) => new Date(Date.now() + 9 * 3600e3 - (o || 0) * 864e5).toISOString().slice(0, 10);
const now = () => Date.now();
const rid = (n) => crypto.randomBytes(n || 6).toString('hex');
function J(res, code, o) { const b = JSON.stringify(o); res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(b) }
function body(req, max) { max = max || 2e4; return new Promise(ok => { let b = '', dead = false; req.on('data', d => { if (dead) return; b += d; if (b.length > max) { dead = true; ok({ _big: 1 }); req.destroy() } }); req.on('end', () => { if (dead) return; try { ok(JSON.parse(b || '{}')) } catch (e) { ok({}) } }) }) }
function httpsJSON(opt, data) {
  return new Promise(res => { const b = data ? JSON.stringify(data) : '';
    const rq = https.request(Object.assign({ timeout: 9000 }, opt), r => { let t = ''; r.on('data', d => t += d); r.on('end', () => { let j = null; try { j = JSON.parse(t) } catch (e) {} res({ code: r.statusCode, j }) }) });
    rq.on('error', () => res({ code: 0, j: null })); rq.on('timeout', () => { rq.destroy(); res({ code: 0, j: null }) }); rq.end(b) });
}
const txt = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
const txtML = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u0009\u000b-\u001f]/g, ' ').trim().slice(0, n);
const isWallet = (w) => /^G[A-Z2-7]{55}$/.test(String(w || ''));
const isImg = (s) => typeof s === 'string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(s);

// ---------- Upstash Redis ----------
let MEM = null; // 로컬 테스트용 (UPSTASH 없고 LOCAL_MEM=1일 때)
function redis(cmd) {
  const url = env('upstashredisresturl'), tok = env('upstashredisresttoken');
  if (!url || !tok) return Promise.resolve(MEM ? MEM(cmd) : null);
  return new Promise(res => { const u = new URL(url), b = JSON.stringify(cmd.map(String));
    const rq = https.request({ host: u.host, path: u.pathname === '/' ? '/' : u.pathname, method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(b) }, timeout: 9000 }, r => { let t = ''; r.on('data', d => t += d); r.on('end', () => { try { res(JSON.parse(t).result) } catch (e) { res(null) } }) });
    rq.on('error', () => res(null)); rq.on('timeout', () => { rq.destroy(); res(null) }); rq.end(b) });
}
async function getJ(k, d) { try { const v = await redis(['GET', k]); return v ? JSON.parse(v) : d } catch (e) { return d } }
const setJ = (k, v) => redis(['SET', k, JSON.stringify(v)]);
async function mgetJ(keys) { if (!keys.length) return []; const a = await redis(['MGET', ...keys]) || []; return a.map(v => { try { return v ? JSON.parse(v) : null } catch (e) { return null } }) }

// ---------- Pi 로그인 확인 ----------
async function piMe(token) { const r = await httpsJSON({ host: 'api.minepi.com', path: '/v2/me', headers: { Authorization: 'Bearer ' + token } }); return r.code === 200 ? r.j : null }
const ME = new Map(); // token → {uid, name, t}
async function who(token) {
  if (!token) return null; token = String(token).slice(0, 2000);
  const c = ME.get(token); if (c && now() - c.t < 3600e3) return c;
  if (MEM && token.startsWith('test:')) { const n = token.slice(5); const o = { uid: 'u_' + n, name: n, t: now() }; ME.set(token, o); return o } // 로컬 테스트
  const me = await piMe(token); if (!me || !me.uid) return null;
  const o = { uid: me.uid, name: me.username || '', wallet: me.wallet_address || '', t: now() }; ME.set(token, o); if (ME.size > 30000) ME.clear(); return o;
}
async function user(uid) { return await getJ(P + 'u:' + uid, null) }
const isAdmin = (u) => !!u && ADMINS.indexOf(String(u.name || '').toLowerCase()) >= 0;

// KYC 확인 = 메인넷 지갑이 블록체인에 실제로 있는지 (KYC·메인넷 이전을 마쳐야 지갑이 생겨요)
async function walletExists(w) {
  if (MEM) return !w.startsWith('GNO'); // 로컬 테스트: GNO로 시작하는 지갑만 미인증
  const r = await httpsJSON({ host: 'api.mainnet.minepi.com', path: '/accounts/' + w }); return r.code === 200; // KYC는 항상 메인넷 기준 (테스트넷 서비스에서도)
}

// ---------- 시세 (원화/Pi) : 코인마켓캡 기준 ----------
// CMC_API_KEY(코인마켓캡 무료 API 키)가 있으면 공식 API, 없으면 코인마켓캡 공개 시세 → (둘 다 안 되면) CoinGecko → 관리자 고정 시세
let RATE = { krw: 0, at: 0, src: '', chg: null, usd: 0 };
const CMC_ID = env('cmcpiid') || '35697'; // 코인마켓캡의 Pi Network 번호
const okKrw = (v) => v > 1 && v < 1e6;     // 엉뚱한 코인 값이 들어오지 않게
async function cmcRate() {
  const key = env('cmcapikey');
  if (key) {
    const h = { 'X-CMC_PRO_API_KEY': key, Accept: 'application/json', 'User-Agent': 'withchanggo' };
    let r = await httpsJSON({ host: 'pro-api.coinmarketcap.com', path: '/v2/cryptocurrency/quotes/latest?id=' + CMC_ID + '&convert=KRW', headers: h });
    let c = r.j && r.j.data && r.j.data[CMC_ID];
    if (!c) { // 번호가 바뀌었으면 기호(PI)로 찾고 이름이 Pi인 것 중 순위가 가장 높은 것
      r = await httpsJSON({ host: 'pro-api.coinmarketcap.com', path: '/v2/cryptocurrency/quotes/latest?symbol=PI&convert=KRW', headers: h });
      const a = (r.j && r.j.data && r.j.data.PI) || [];
      c = a.filter(x => /^pi( network)?$/i.test(String(x.name || '').trim())).sort((x, y) => (x.cmc_rank || 1e9) - (y.cmc_rank || 1e9))[0];
    }
    const q = c && c.quote && c.quote.KRW;
    if (q && okKrw(Number(q.price))) return { krw: Number(q.price), chg: Number(q.percent_change_24h), src: 'CoinMarketCap' };
  }
  // 키가 없을 때: 코인마켓캡 사이트가 쓰는 공개 시세 (KRW 번호 2798)
  const r = await httpsJSON({ host: 'api.coinmarketcap.com', path: '/data-api/v3/cryptocurrency/quote/latest?id=' + CMC_ID + '&convertId=2798', headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 withchanggo' } });
  const d = r.j && r.j.data; const c = Array.isArray(d) ? d[0] : d && (d[CMC_ID] || d);
  const qs = c && (c.quotes || c.quote); const q = Array.isArray(qs) ? (qs.find(x => String(x.name || x.symbol || '').toUpperCase() === 'KRW' || String(x.convertId) === '2798') || qs[0]) : qs && (qs.KRW || qs['2798']);
  if (q && okKrw(Number(q.price))) return { krw: Number(q.price), chg: Number(q.percentChange24h != null ? q.percentChange24h : q.percent_change_24h), src: 'CoinMarketCap' };
  return null;
}
async function rate() {
  const fresh = RATE.src === 'CoinMarketCap' ? 5 * 60e3 : 60e3; // 코인마켓캡 무료 한도(월 1만 회) 안에서 5분마다
  if (now() - RATE.at < fresh && RATE.krw) return RATE;
  if (MEM && !env('localnet')) { RATE = { krw: Number(env('localrate')) || 173.4, chg: 1.2, at: now(), src: 'CoinMarketCap' }; return RATE } // 로컬 테스트
  let v = null;
  try { v = await cmcRate() } catch (e) { v = null }
  if (!v) {
    const r = await httpsJSON({ host: 'api.coingecko.com', path: '/api/v3/simple/price?ids=pi-network&vs_currencies=krw&include_24hr_change=true', headers: { 'User-Agent': 'withchanggo', Accept: 'application/json' } });
    const g = r.j && r.j['pi-network']; if (g && okKrw(Number(g.krw))) v = { krw: Number(g.krw), chg: Number(g.krw_24h_change), src: 'CoinGecko' };
  }
  const fixed = Number(env('pikrw')); // 비상용 고정 시세
  if (v) RATE = { krw: v.krw, chg: isFinite(v.chg) ? Math.round(v.chg * 100) / 100 : null, at: now(), src: v.src };
  else if (fixed > 0) RATE = { krw: fixed, chg: null, at: now(), src: '관리자 설정' };
  else if (MEM) RATE = { krw: Number(env('localrate')) || 173.4, chg: 1.2, at: now(), src: 'CoinMarketCap' };
  else if (now() - RATE.at > 30 * 60e3) RATE = { krw: 0, chg: null, at: 0, src: '' }; // 잠깐 끊기면 30분까지만 마지막 시세를 써요
  return RATE;
}
const piOf = (krw, r) => Math.ceil((krw / r) * 100) / 100; // 0.01π 단위 올림

// ---------- 블록체인 입금 확인 (Horizon) ----------
async function findPayment(seller, buyer, amount, since) {
  if (MEM) return env('localpay') ? { tx: 'test_' + rid(8), amount, at: new Date().toISOString(), from: buyer } : null;
  const r = await httpsJSON({ host: HORIZON, path: '/accounts/' + seller + '/payments?order=desc&limit=100' });
  const recs = (r.j && r.j._embedded && r.j._embedded.records) || [];
  let weak = null;
  for (const x of recs) {
    if (x.type !== 'payment' || x.asset_type !== 'native' || x.to !== seller) continue;
    if (Date.parse(x.created_at) < since - 120e3) continue;
    if (Number(x.amount) + 1e-7 < amount) continue;
    if (Number(await redis(['SISMEMBER', P + 'txused', x.transaction_hash]))) continue; // 같은 송금을 두 번 못 쓰게
    const p = { tx: x.transaction_hash, amount: Number(x.amount), at: x.created_at, from: x.from };
    if (x.from === buyer) return p;
    // 테스트넷 지갑 주소가 다른 경우 등: 금액이 정확히 같을 때만 인정
    if (!weak && Math.abs(Number(x.amount) - amount) < 1e-7) weak = p;
  }
  return weak;
}

// ---------- Pi 앱 결제 (위뜨세이프티: 구매자 → 위뜨창고 앱 지갑) ----------
function piApi(method, p, data) { // Render 환경변수 PI_API_KEY (Pi 포털의 서버 API 키)
  const key = env('piapikey'); if (!key) return Promise.resolve(null);
  return new Promise(res => { const b = data ? JSON.stringify(data) : '';
    const rq = https.request({ host: 'api.minepi.com', path: '/v2' + p, method, headers: { Authorization: 'Key ' + key, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(b) }, timeout: 15000 }, r => { let t = ''; r.on('data', d => t += d); r.on('end', () => { try { res(r.statusCode < 300 ? JSON.parse(t) : null) } catch (e) { res(null) } }) });
    rq.on('error', () => res(null)); rq.on('timeout', () => { rq.destroy(); res(null) }); rq.end(b) });
}

// ---------- 포인트 ----------
async function pts(uid) { return await getJ(P + 'pt:' + uid, { bal: 0, last: '', streak: 0, days: [] }) }
async function addPts(uid, n, why) { const p = await pts(uid); p.bal = Math.max(0, (p.bal || 0) + n); p.log = [[kstDay(), n, why]].concat(p.log || []).slice(0, 30); await setJ(P + 'pt:' + uid, p); return p }

// ---------- 등급 (거래 수 + 후기 별점 = 신뢰도) ----------
const GRADES = [ // [이모지, 이름, 거래 수, 최소 평균 별점, 최소 후기 수]
  ['🌰', '씨앗', 0, 0, 0], ['🌱', '새싹', 1, 0, 0], ['🌸', '꽃', 3, 3.5, 1], ['🪴', '화분', 5, 4.0, 2], ['🌳', '나무', 15, 4.3, 5], ['⛰️', '산', 40, 4.5, 15], ['🌲', '숲', 100, 4.7, 40]];
function gradeOf(u) {
  u = u || {}; const t = u.trades || 0, n = u.rvN || 0, avg = n ? Math.round((u.rvSum || 0) / n * 10) / 10 : 0;
  let g = 0; for (let i = GRADES.length - 1; i >= 0; i--) { const G = GRADES[i]; if (t >= G[2] && (n === 0 && G[3] === 0 || n >= G[4] && (G[3] === 0 || avg >= G[3]))) { g = i; break } }
  return { lv: g, emoji: GRADES[g][0], name: GRADES[g][1], trades: t, avg, n, warn: n >= 3 && avg < 3 };
}
// ---------- 친구 초대 ----------
const REF_ME = 50, REF_NEW = 20;
const refCode = (uid) => crypto.createHash('sha1').update('wc-ref:' + uid).digest('hex').slice(0, 7).toUpperCase();
async function refPay(u) { // 초대받은 사람이 KYC 지갑까지 확인되면 한 번만 지급
  if (!u.refBy || u.refPaid || !u.kyc || !u.wallet) return 0;
  u.refPaid = now();
  if ((await redis(['SET', P + 'refw:' + u.wallet, u.uid, 'NX'])) !== 'OK') return 0; // 같은 지갑은 한 번만
  await addPts(u.refBy, REF_ME, '친구 초대'); await addPts(u.uid, REF_NEW, '초대 가입 선물');
  await redis(['SADD', P + 'refs:' + u.refBy, u.uid]); stIncr('ref'); return REF_NEW;
}

// ---------- 통계 ----------
const stIncr = (k) => { redis(['INCR', P + 'st:' + k + ':' + kstDay()]).catch(() => {}); redis(['INCR', P + 'st:' + k + ':all']).catch(() => {}) };

// ---------- 글 ----------
const CATS = ['wit', 'safe', 'shop', 'used', 'free'];
const KINDS = ['디지털기기', '가전', '가구·인테리어', '생활·주방', '의류', '잡화·뷰티', '스포츠·레저', '유아동', '도서·취미', '반려동물', '식물', '기타'];
const STATUS = ['판매중', '예약중', '거래완료', '나눔중', '나눔완료'];
const methodsOf = (it) => it.cat === 'wit' ? ['safe'] : (it.methods && it.methods.length ? it.methods : ['direct']); // 위뜨상품 = 앱 결제 + 본사 발송
const RESV_MS = 30 * 60e3;
function freeResv(it) { // 결제 창만 열고 떠난 경우: 30분 뒤 다시 판매중으로
  if (it && it.status === '예약중' && it.resvPay && now() - (it.resvAt || 0) > RESV_MS) { it.status = it.cat === 'free' ? '나눔중' : '판매중'; it.resv = ''; it.resvPay = 0; return true }
  return false;
}
function pubItem(it, full) {
  if (!it) return null; freeResv(it);
  const o = { id: it.id, cat: it.cat, kind: it.kind || '기타', title: it.title, area: it.area, mode: it.mode, price: it.price, methods: methodsOf(it), status: it.status, thumb: it.thumb, at: it.at, seller: it.sellerName, shop: it.shop || null, safe: !!it.safe };
  if (full) { o.desc = it.desc; o.uid = it.uid }
  return o;
}
async function listIds(key, start, n) { return await redis(['ZREVRANGE', key, String(start), String(start + n - 1)]) || [] }

// ---------- 정적 파일 ----------
const FILES = { '/logo.png': 'logo.png', '/logo-mark.png': 'logo-mark.png', '/': 'index.html', '/index.html': 'index.html', '/terms': 'terms.html', '/terms.html': 'terms.html', '/privacy': 'privacy.html', '/privacy.html': 'privacy.html', '/admin': 'admin.html' };
const GZ = new Map();
function sendFile(req, res, f) {
  let buf; try { buf = fs.readFileSync(path.join(__dirname, f)) } catch (e) { res.writeHead(404); return res.end('Not found') }
  const tag = '"' + crypto.createHash('md5').update(buf).digest('base64').slice(0, 20) + '"';
  const h = { 'Content-Type': /\.png$/.test(f) ? 'image/png' : 'text/html; charset=utf-8', 'Cache-Control': /\.png$/.test(f) ? 'public, max-age=86400' : 'no-cache', ETag: tag, Vary: 'Accept-Encoding' };
  if (req.headers['if-none-match'] === tag) { res.writeHead(304, h); return res.end() }
  if (!/\.png$/.test(f) && /gzip/.test(req.headers['accept-encoding'] || '')) { let z = GZ.get(tag); if (!z) { z = zlib.gzipSync(buf); GZ.set(tag, z) } h['Content-Encoding'] = 'gzip'; res.writeHead(200, h); return res.end(z) }
  res.writeHead(200, h); res.end(buf);
}

// ---------- API ----------
const API = {};

// 로그인: 사용자 저장 + KYC(메인넷 지갑) 확인
API.login = async (q, me) => {
  let u = await user(me.uid); const isNew = !u; if (!u) u = { uid: me.uid, joined: now(), trades: 0 };
  if (isNew && q.ref) { const by = await redis(['GET', P + 'ref:' + txt(q.ref, 10).toUpperCase()]); if (by && by !== me.uid) u.refBy = by }
  u.name = me.name || u.name || '';
  const w = me.wallet || (isWallet(q.wallet) ? q.wallet : '');
  if (w && w !== u.wallet) { u.wallet = w; u.kycAt = 0 }
  if (u.wallet && (!u.kyc || now() - (u.kycAt || 0) > 864e5)) { u.kyc = await walletExists(u.wallet); u.kycAt = now() }
  const refGift = await refPay(u);
  await setJ(P + 'u:' + me.uid, u); const code = refCode(me.uid); redis(['SET', P + 'ref:' + code, me.uid]).catch(() => {});
  redis(['SADD', P + 'st:login:' + kstDay(), me.uid]).catch(() => {});
  const m = await getJ(P + 'm:' + me.uid, null);
  return { ok: true, uid: u.uid, name: u.name, wallet: u.wallet || '', kyc: !!u.kyc, admin: isAdmin(me), trades: u.trades || 0, merchant: m ? m.status : '', shopName: m && m.status === 'ok' ? m.shopName : '', pts: (await pts(me.uid)).bal || 0, warehouse: WAREHOUSE, grade: gradeOf(u), code, refGift, refBy: !!u.refBy, refCan: !u.refBy && now() - (u.joined || 0) < 7 * 864e5, hasShip: !!u.ship, shipKrw: SHIP_KRW, shipPts: SHIP_PTS, nanumSafe: NANUM_SAFE };
};
async function needKyc(me) { const u = await user(me.uid); if (!u || !u.kyc) throw { code: 403, msg: 'KYC 인증(메인넷 지갑)이 확인된 분만 할 수 있어요.' }; return u }

API.list = async (q) => {
  const cat = CATS.indexOf(q.cat) >= 0 ? q.cat : 'used'; const start = Math.max(0, Number(q.start) || 0);
  const s = txt(q.q, 40).toLowerCase(), kind = KINDS.indexOf(q.kind) >= 0 ? q.kind : ''; let safeOnly = !!q.safe;
  if (cat === 'used' || cat === 'safe' || safeOnly) { // 중고 탭 = 중고 + (예전) 세이프티 탭 글, 최신순으로 합치기
    const keys = cat === 'used' ? ['used', 'safe'] : cat === 'safe' ? ['used', 'safe', 'shop'] : [cat]; if (cat === 'safe') safeOnly = true;
    let ids = []; for (const k of keys) ids = ids.concat(await listIds(P + 'idx:' + k, 0, 300));
    let items = (await mgetJ([...new Set(ids)].map(i => P + 'l:' + i))).filter(Boolean).sort((a, b) => b.at - a.at);
    if (safeOnly) items = items.filter(it => it.safe);
    if (kind) items = items.filter(it => it.kind === kind);
    if (s) { const words = s.split(/\s+/).filter(Boolean); items = items.filter(it => { const hay = [it.title, it.desc, it.sellerName, it.area, it.shop && it.shop.name, it.kind].join(' ').toLowerCase(); return words.every(w => hay.indexOf(w) >= 0) }) }
    return { ok: true, items: items.slice(start, start + 30).map(it => pubItem(it)), more: items.length > start + 30 };
  }
  if (!s && !kind) {
    const ids = await listIds(P + 'idx:' + cat, start, 30);
    const items = (await mgetJ(ids.map(i => P + 'l:' + i))).filter(Boolean);
    return { ok: true, items: items.map(it => pubItem(it)), more: ids.length === 30 };
  }
  // 검색·카테고리: 최근 300개 안에서 제목·설명·판매자·동네·상호·카테고리까지 찾기
  const ids = await listIds(P + 'idx:' + cat, 0, 300);
  let items = (await mgetJ(ids.map(i => P + 'l:' + i))).filter(Boolean);
  if (kind) items = items.filter(it => it.kind === kind);
  if (s) { const words = s.split(/\s+/).filter(Boolean); items = items.filter(it => { const hay = [it.title, it.desc, it.sellerName, it.area, it.shop && it.shop.name, it.kind].join(' ').toLowerCase(); return words.every(w => hay.indexOf(w) >= 0) }) }
  return { ok: true, items: items.slice(start, start + 30).map(it => pubItem(it)), more: items.length > start + 30 };
};
API.item = async (q, me) => {
  const it = await getJ(P + 'l:' + txt(q.id, 20), null); if (!it) return { ok: false, msg: '글을 찾을 수 없어요.' };
  if (freeResv(it)) await setJ(P + 'l:' + it.id, it);
  const photos = await getJ(P + 'ph:' + it.id, []); const s = await user(it.uid) || {};
  const o = pubItem(it, true); o.photos = photos; o.sellerTrades = s.trades || 0; o.grade = gradeOf(s); o.official = it.cat === 'wit'; o.mine = !!me && me.uid === it.uid;
  if (it.cat === 'shop') { const m = await getJ(P + 'm:' + it.uid, null); if (m) o.biz = { name: m.shopName, ceo: m.ceo, bizNo: m.bizNo, saleNo: m.saleNo, tel: m.tel, addr: m.addr } }
  return { ok: true, item: o };
};

API.post = async (q, me) => {
  const u = await needKyc(me); const d = q.item || {};
  const cat = CATS.indexOf(d.cat) >= 0 ? d.cat : 'used';
  if (cat === 'wit' && !isAdmin(me)) throw { code: 403, msg: '위뜨상품은 관리자만 올릴 수 있어요.' };
  let shop = null;
  const adminSafe = !!(d.safe && isAdmin(me) && (cat === 'safe' || cat === 'used' || cat === 'shop' || (cat === 'free' && NANUM_SAFE)));
  if (cat === 'shop' && !adminSafe) { const m = await getJ(P + 'm:' + me.uid, null); if (!m || m.status !== 'ok') throw { code: 403, msg: '입점 승인된 사업자만 올릴 수 있어요.' }; shop = { name: m.shopName } }
  // 세이프티: 창고에 입고·검수된 물건을 관리자가 올려요 (판매자 = 맡긴 사람)
  let sf = null, owner = null;
  if (cat === 'safe' || adminSafe) {
    if (!isAdmin(me)) throw { code: 403, msg: '세이프티 상품은 위뜨창고가 검수 후 올려요.' };
    sf = await getJ(P + 'sf:' + txt(d.safe, 20), null);
    if (!sf || (sf.status !== 'stored' && !(sf.lid && d.id === sf.lid))) throw { code: 400, msg: '입고 완료된 보관 물건만 올릴 수 있어요.' };
    owner = await user(sf.uid); if (!owner || !owner.wallet) throw { code: 400, msg: '판매자 지갑 정보가 없어요.' };
    if (cat === 'shop') { const m = await getJ(P + 'm:' + sf.uid, null); if (!m || m.status !== 'ok') throw { code: 400, msg: '맡긴 분이 입점 승인된 사업자가 아니에요. 중고로 올려 주세요.' }; shop = { name: m.shopName } }
  }
  const old = d.id ? await getJ(P + 'l:' + txt(d.id, 20), null) : null; if (old && old.uid !== me.uid && !(old.safe && isAdmin(me))) throw { code: 403, msg: '내 글만 고칠 수 있어요.' };
  const free = cat === 'free';
  const it = Object.assign(old || { id: rid(5), uid: owner ? owner.uid : me.uid, at: now() }, {
    cat, shop, sellerName: owner ? owner.name : u.name, kind: KINDS.indexOf(d.kind) >= 0 ? d.kind : '기타', title: txt(d.title, 60), desc: txtML(d.desc, 2000), area: txt(d.area, 30),
    mode: free ? 'free' : (d.mode === 'pi' ? 'pi' : 'krw'), price: free ? 0 : Math.max(0, Math.round(Number(d.price) * 100) / 100 || 0),
    methods: sf || cat === 'wit' ? ['safe'] : ['direct', 'parcel'].filter(m => (d.methods || []).indexOf(m) >= 0), wallet: owner ? owner.wallet : u.wallet
  });
  if (sf) it.postedBy = me.uid;
  if (!it.title) throw { code: 400, msg: '제목을 적어 주세요.' };
  if (!free && !(it.price > 0)) throw { code: 400, msg: '가격을 적어 주세요.' };
  if (!it.methods.length) it.methods = ['direct'];
  if (sf) { it.safe = sf.id; sf.lid = it.id; await setJ(P + 'sf:' + sf.id, sf) } else it.safe = '';
  if (!old) it.status = free ? '나눔중' : '판매중';
  const photos = (Array.isArray(d.photos) ? d.photos : []).filter(isImg).slice(0, 3);
  if (isImg(d.thumb) && d.thumb.length < 30000) it.thumb = d.thumb; else if (!old) it.thumb = '';
  await setJ(P + 'l:' + it.id, it);
  if (photos.length || !old) await setJ(P + 'ph:' + it.id, photos);
  if (!old) { await redis(['ZADD', P + 'idx:' + cat, String(it.at), it.id]); await redis(['ZADD', P + 'my:' + it.uid, String(it.at), it.id]); stIncr('post') }
  return { ok: true, id: it.id };
};

API.status = async (q, me) => {
  const it = await getJ(P + 'l:' + txt(q.id, 20), null); if (!it || (it.uid !== me.uid && !(it.safe && isAdmin(me)))) throw { code: 403, msg: '내 글만 바꿀 수 있어요.' };
  if (STATUS.indexOf(q.status) < 0) throw { code: 400, msg: '상태가 올바르지 않아요.' };
  it.status = q.status; await setJ(P + 'l:' + it.id, it); return { ok: true };
};

API.del = async (q, me) => {
  const it = await getJ(P + 'l:' + txt(q.id, 20), null); if (!it || (it.uid !== me.uid && !isAdmin(me))) throw { code: 403, msg: '지울 수 없어요.' };
  await redis(['DEL', P + 'l:' + it.id, P + 'ph:' + it.id]); await redis(['ZREM', P + 'idx:' + it.cat, it.id]); await redis(['ZREM', P + 'my:' + it.uid, it.id]);
  return { ok: true };
};

API.my = async (q, me) => { const ids = await listIds(P + 'my:' + me.uid, 0, 100); return { ok: true, items: (await mgetJ(ids.map(i => P + 'l:' + i))).filter(Boolean).map(it => pubItem(it)) } };

// 채팅: 글마다 구매자별 대화방
async function thread(q, me) {
  const it = await getJ(P + 'l:' + txt(q.id, 20), null); if (!it) throw { code: 404, msg: '글을 찾을 수 없어요.' };
  const buyer = me.uid === it.uid ? txt(q.buyer, 80) : me.uid; if (!buyer || buyer === it.uid) throw { code: 400, msg: '대화 상대가 없어요.' };
  return { it, buyer, key: P + 'c:' + it.id + ':' + buyer };
}
API.chatSend = async (q, me) => {
  await needKyc(me); const { it, buyer, key } = await thread(q, me); const t = txtML(q.text, 500); if (!t) return { ok: false };
  await redis(['RPUSH', key, JSON.stringify({ f: me.uid === it.uid ? 's' : 'b', t, at: now() })]); await redis(['LTRIM', key, '-300', '-1']);
  const meta = JSON.stringify({ id: it.id, buyer });
  await redis(['ZADD', P + 'th:' + it.uid, String(now()), meta]); await redis(['ZADD', P + 'th:' + buyer, String(now()), meta]);
  return { ok: true };
};
API.chatGet = async (q, me) => {
  const { it, buyer, key } = await thread(q, me); const a = await redis(['LRANGE', key, '0', '-1']) || [];
  const b = await user(buyer) || {};
  return { ok: true, mine: me.uid === it.uid ? 's' : 'b', buyerName: b.name || '', sellerName: it.sellerName, msgs: a.map(x => { try { return JSON.parse(x) } catch (e) { return null } }).filter(Boolean) };
};
API.threads = async (q, me) => {
  const a = await redis(['ZREVRANGE', P + 'th:' + me.uid, '0', '49']) || []; const out = [];
  for (const s of a) { try { const m = JSON.parse(s); const it = await getJ(P + 'l:' + m.id, null); if (!it) continue; const b = await user(m.buyer) || {}; out.push({ id: it.id, buyer: m.buyer, title: it.title, thumb: it.thumb, other: it.uid === me.uid ? (b.name || '구매자') : it.sellerName, iSell: it.uid === me.uid }) } catch (e) {} }
  return { ok: true, threads: out };
};

API.rate = async () => { const r = await rate(); return { ok: !!r.krw, krw: r.krw, at: r.at, src: r.src, chg: r.chg } };

// 구매: 10분 고정 금액 + 판매자 주소
API.quote = async (q, me) => {
  const u = await needKyc(me); const it = await getJ(P + 'l:' + txt(q.id, 20), null); if (!it) throw { code: 404, msg: '글을 찾을 수 없어요.' };
  if (freeResv(it)) await setJ(P + 'l:' + it.id, it);
  if (it.uid === me.uid) throw { code: 400, msg: '내 물건은 살 수 없어요.' };
  if (it.cat === 'free') throw { code: 400, msg: '나눔은 채팅으로 약속을 잡아 주세요.' };
  if (it.status !== '판매중' && !(it.status === '예약중' && it.resv === me.uid)) throw { code: 400, msg: '지금은 살 수 없는 상태예요 (' + it.status + ').' };
  const ms = methodsOf(it), method = ms.indexOf(q.method) >= 0 ? q.method : ms[0];
  const old = await getJ(P + 'q:' + it.id + ':' + me.uid, null);
  if (old && old.method === method && (it.mode === 'pi' ? now() - old.start < 40 * 60e3 : now() < old.exp))
    return { ok: true, quote: { pi: old.pi, krw: old.krw, rate: old.rate, src: old.src || '', exp: old.exp, now: now(), wallet: it.wallet, method, memo: 'WITH-' + it.id, reused: true } };
  let pi = it.price, krw = 0, rt = null;
  rt = await rate();
  if (it.mode === 'krw') { if (!rt.krw) throw { code: 503, msg: '시세를 불러오지 못했어요. 잠시 후 다시 시도해 주세요.' }; krw = it.price; pi = piOf(it.price, rt.krw) }
  const qt = { lid: it.id, buyer: me.uid, buyerWallet: u.wallet, seller: it.uid, sellerWallet: it.wallet, pi, krw, rate: rt.krw || 0, src: rt.src || '', method, start: now(), exp: now() + QUOTE_MS };
  await redis(['SET', P + 'q:' + it.id + ':' + me.uid, JSON.stringify(qt), 'PX', String(2 * 3600e3)]);
  return { ok: true, quote: { pi, krw, rate: qt.rate, src: qt.src, exp: qt.exp, now: now(), wallet: it.wallet, method, memo: 'WITH-' + it.id } };
};

// 입금 확인: 구매자 지갑 → 판매자 지갑, 고정 금액 이상, 고정 시작 이후
API.verify = async (q, me) => {
  let qt = await getJ(P + 'q:' + txt(q.id, 20) + ':' + me.uid, null);
  if (!qt) { // 견적이 사라졌어도 Pi 고정가 글이면 최근 24시간 송금을 찾아봐요
    const it0 = await getJ(P + 'l:' + txt(q.id, 20), null); const u0 = await user(me.uid);
    if (!it0 || it0.mode !== 'pi' || !u0) throw { code: 404, msg: '구매 정보가 없어요. 구매하기를 다시 눌러 주세요.' };
    const ms0 = methodsOf(it0), m0 = ms0.indexOf(q.method) >= 0 ? q.method : ms0[0];
    qt = { lid: it0.id, buyer: me.uid, buyerWallet: u0.wallet, seller: it0.uid, sellerWallet: it0.wallet, pi: it0.price, krw: 0, method: m0, start: now() - 24 * 3600e3, exp: now() };
  }
  const p = await findPayment(qt.sellerWallet, qt.buyerWallet, qt.pi, qt.start);
  if (!p) return { ok: true, found: false, expired: now() > qt.exp };
  if ((await redis(['SADD', P + 'txused', p.tx])) !== 1 && !MEM) return { ok: true, found: false };
  const it = await getJ(P + 'l:' + qt.lid, null);
  const rt = qt.rate || (await rate()).krw || 0; // 받은 날의 시세 (정산 장부용)
  const o = { id: rid(6), from: p.from, lid: qt.lid, title: it ? it.title : '', thumb: it ? it.thumb : '', buyer: qt.buyer, seller: qt.seller, pi: p.amount, krw: qt.krw, rate: rt, krwVal: Math.round(p.amount * rt), tx: p.tx, method: qt.method, payTo: 'seller', safe: it && qt.method === 'safe' ? it.safe : '', state: qt.method === 'safe' ? 'paid' : qt.method === 'parcel' ? 'paid' : 'done', at: now(), tracking: '' };
  await setJ(P + 'o:' + o.id, o); await redis(['ZADD', P + 'allo', String(o.at), o.id]);
  await redis(['ZADD', P + 'ob:' + o.buyer, String(o.at), o.id]); await redis(['ZADD', P + 'os:' + o.seller, String(o.at), o.id]);
  if (o.method === 'safe') await redis(['ZADD', P + 'ship', String(o.at), o.id]);
  if (it) { it.status = o.state === 'done' ? '거래완료' : '예약중'; it.resv = o.buyer; it.resvPay = 0; await setJ(P + 'l:' + it.id, it) }
  if (o.state === 'done') await tradeDone(o);
  await redis(['DEL', P + 'q:' + qt.lid + ':' + me.uid]); stIncr('paid');
  return { ok: true, found: true, order: o };
};
async function tradeDone(o) {
  for (const u of [o.buyer, o.seller]) { const x = await user(u); if (x) { x.trades = (x.trades || 0) + 1; await setJ(P + 'u:' + u, x) } }
  await addPts(o.buyer, 10, '거래 완료');
}
API.order = async (q, me) => {
  const o = await getJ(P + 'o:' + txt(q.oid, 20), null);
  if (!o || (o.buyer !== me.uid && o.seller !== me.uid && !isAdmin(me))) throw { code: 404, msg: '주문을 찾을 수 없어요.' };
  return { ok: true, order: o, mine: o.buyer === me.uid ? 'buyer' : o.seller === me.uid ? 'seller' : 'admin' };
};
API.orderFor = async (q, me) => { // 이 글에 대한 내 주문
  const ids = await redis(['ZREVRANGE', P + 'ob:' + me.uid, '0', '49']) || [];
  const os = (await mgetJ(ids.map(i => P + 'o:' + i))).filter(Boolean);
  return { ok: true, order: os.find(o => o.lid === txt(q.id, 20)) || null };
};
// ---------- 배송지 (세이프티 구매·나눔 받기) : 관리자만 봐요 ----------
const NANUM_SAFE = !!env('nanumsafe'); // 세이프티 나눔(본사가 대신 발송): 이벤트 때 켜요
const SHIP_KRW = Number(env('nanumshipkrw')) || 4000, SHIP_PTS = Number(env('nanumshippts')) || 300;
function cleanShip(d) { d = d || {}; const o = { name: txt(d.name, 20), tel: txt(d.tel, 20).replace(/[^0-9-]/g, ''), addr: txt(d.addr, 120), addr2: txt(d.addr2, 60), memo: txt(d.memo, 60) }; return o.name && /^0\d{1,2}-?\d{3,4}-?\d{4}$/.test(o.tel) && o.addr.length >= 6 ? o : null }
API.shipGet = async (q, me) => { const u = await user(me.uid) || {}; return { ok: true, ship: u.ship || null } };
API.shipSet = async (q, me) => { const sh = cleanShip(q.ship); if (!sh) throw { code: 400, msg: '받는 분 이름, 휴대폰 번호, 주소를 정확히 적어 주세요.' }; const u = await user(me.uid); if (!u) throw { code: 400, msg: '먼저 로그인해 주세요.' }; u.ship = sh; await setJ(P + 'u:' + me.uid, u); return { ok: true, ship: sh } };
async function needShip(uid) { const u = await user(uid); if (!u || !u.ship) throw { code: 400, msg: '배송지를 먼저 적어 주세요.' }; return u.ship }
async function nanumItem(lid, me) {
  const it = await getJ(P + 'l:' + txt(lid, 20), null);
  if (it && freeResv(it)) await setJ(P + 'l:' + it.id, it);
  if (!it || it.cat !== 'free' || !it.safe) throw { code: 404, msg: '세이프티 나눔 물건이 아니에요.' };
  if (it.uid === me.uid) throw { code: 400, msg: '내가 맡긴 나눔이에요.' };
  if (it.status !== '나눔중' && !(it.status === '예약중' && it.resv === me.uid)) throw { code: 400, msg: '이미 다른 분이 신청했어요.' };
  return it;
}
// 세이프티 나눔: 택배비 견적 (Pi로 낼 때 10분 고정)
API.nanumQuote = async (q, me) => {
  if (!NANUM_SAFE) throw { code: 400, msg: '세이프티 나눔은 이벤트 때 열려요.' }; await needKyc(me); const it = await nanumItem(q.id, me);
  const old = await getJ(P + 'q:' + it.id + ':' + me.uid, null);
  if (old && old.method === 'nanum' && now() < old.exp) return { ok: true, quote: { pi: old.pi, krw: SHIP_KRW, pts: SHIP_PTS, rate: old.rate, src: old.src || '', exp: old.exp, now: now() }, bal: (await pts(me.uid)).bal || 0 };
  const rt = await rate(); if (!rt.krw) throw { code: 503, msg: '시세를 불러오지 못했어요. 잠시 후 다시 시도해 주세요.' };
  const qt = { lid: it.id, buyer: me.uid, seller: it.uid, pi: piOf(SHIP_KRW, rt.krw), krw: SHIP_KRW, rate: rt.krw, src: rt.src, method: 'nanum', start: now(), exp: now() + QUOTE_MS };
  await redis(['SET', P + 'q:' + it.id + ':' + me.uid, JSON.stringify(qt), 'PX', String(2 * 3600e3)]);
  return { ok: true, quote: { pi: qt.pi, krw: SHIP_KRW, pts: SHIP_PTS, rate: qt.rate, src: qt.src, exp: qt.exp, now: now() }, bal: (await pts(me.uid)).bal || 0 };
};
async function makeShipOrder(it, buyer, extra) { // 세이프티 발송 주문 (구매·나눔 공통)
  const bu = await user(buyer) || {};
  const o = Object.assign({ id: rid(6), lid: it.id, title: it.title, thumb: it.thumb || '', buyer, seller: it.uid, sellerWallet: it.wallet || '', method: 'safe', safe: it.safe, state: 'paid', at: now(), tracking: '', ship: bu.ship || null }, extra);
  await setJ(P + 'o:' + o.id, o); await redis(['ZADD', P + 'allo', String(o.at), o.id]);
  await redis(['ZADD', P + 'ob:' + o.buyer, String(o.at), o.id]); if (o.seller) await redis(['ZADD', P + 'os:' + o.seller, String(o.at), o.id]);
  await redis(['ZADD', P + 'ship', String(o.at), o.id]);
  it.status = '예약중'; it.resv = buyer; it.resvPay = 0; await setJ(P + 'l:' + it.id, it);
  await redis(['DEL', P + 'q:' + it.id + ':' + buyer]); stIncr('paid');
  return o;
}
// 세이프티 나눔: 포인트로 택배비 내기
API.nanumPoints = async (q, me) => {
  if (!NANUM_SAFE) throw { code: 400, msg: '세이프티 나눔은 이벤트 때 열려요.' }; await needKyc(me); await needShip(me.uid); const it = await nanumItem(q.id, me);
  const p = await pts(me.uid); if ((p.bal || 0) < SHIP_PTS) throw { code: 400, msg: '포인트가 모자라요. (' + SHIP_PTS + 'P 필요)' };
  await addPts(me.uid, -SHIP_PTS, '나눔 택배비');
  const o = await makeShipOrder(it, me.uid, { nanum: 1, payBy: 'pts', pts: SHIP_PTS, pi: 0, krw: SHIP_KRW, rate: 0, krwVal: 0, tx: '', payTo: 'pts', settle: { status: 'none' } });
  return { ok: true, order: o };
};

API.payApprove = async (q, me) => {
  await needKyc(me); const pid = txt(q.paymentId, 100), lid = txt(q.id, 20);
  const p = await piApi('GET', '/payments/' + encodeURIComponent(pid));
  if (!p) throw { code: 503, msg: '결제 정보를 불러오지 못했어요. 잠시 후 다시 해 주세요.' };
  const qt = await getJ(P + 'q:' + lid + ':' + me.uid, null); const it = await getJ(P + 'l:' + lid, null);
  if (it && freeResv(it)) await setJ(P + 'l:' + it.id, it);
  const md = p.metadata || {}; await needShip(me.uid);
  if (qt && qt.krw && now() > qt.exp + 60e3) throw { code: 400, msg: '금액 유지 시간(10분)이 지났어요. 새 시세로 다시 계산해 주세요.' };
  const nanum = md.kind === 'nanum';
  if (p.user_uid !== me.uid || md.lid !== lid || (md.kind !== 'safe' && !nanum) || !qt || qt.method !== (nanum ? 'nanum' : 'safe') || !it || it.status !== (nanum ? '나눔중' : '판매중') || (nanum && !(it.cat === 'free' && it.safe)) || Number(p.amount) + 1e-7 < qt.pi)
    throw { code: 400, msg: '결제 정보가 맞지 않아요. 다시 시도해 주세요.' };
  if (!(await piApi('POST', '/payments/' + encodeURIComponent(pid) + '/approve'))) throw { code: 503, msg: '결제 승인에 실패했어요.' };
  it.status = '예약중'; it.resv = me.uid; it.resvPay = 1; it.resvAt = now(); await setJ(P + 'l:' + it.id, it); // 결제 중 다른 사람이 못 사게 (30분 뒤 자동 풀림)
  return { ok: true };
};
async function finishSafePay(pid, txid) {
  const p = await piApi('GET', '/payments/' + encodeURIComponent(pid)); if (!p) return null;
  const md = p.metadata || {}; if ((md.kind !== 'safe' && md.kind !== 'nanum') || !md.lid) return null; const nanum = md.kind === 'nanum';
  if (!(p.status && p.status.developer_completed)) { const tx = txid || (p.transaction && p.transaction.txid); if (!tx) return null; if (!(await piApi('POST', '/payments/' + encodeURIComponent(pid) + '/complete', { txid: tx }))) return null }
  const exist = await redis(['GET', P + 'payo:' + pid]); if (exist) return await getJ(P + 'o:' + exist, null);
  const it = await getJ(P + 'l:' + md.lid, null); const qt = await getJ(P + 'q:' + md.lid + ':' + p.user_uid, null);
  const wit = !!(it && it.cat === 'wit'), rt = (qt && qt.rate) || (await rate()).krw || 0;
  const o = { id: rid(6), lid: md.lid, title: it ? it.title : '', thumb: it ? it.thumb : '', buyer: p.user_uid, seller: it ? it.uid : '', sellerWallet: it ? it.wallet : '', pi: Number(p.amount), krw: qt ? qt.krw : 0, rate: rt, krwVal: Math.round(Number(p.amount) * rt),
    tx: (p.transaction && p.transaction.txid) || txid || '', payId: pid, payTo: 'app', method: 'safe', safe: it ? it.safe : '', wit: wit ? 1 : 0, state: 'paid', at: now(), tracking: '', settle: { status: nanum || wit ? 'none' : 'wait' }, ship: ((await user(p.user_uid)) || {}).ship || null };
  if (nanum) { o.nanum = 1; o.payBy = 'pi' }
  if ((await redis(['SET', P + 'payo:' + pid, o.id, 'NX'])) !== 'OK') { const id2 = await redis(['GET', P + 'payo:' + pid]); return await getJ(P + 'o:' + id2, null) }
  await setJ(P + 'o:' + o.id, o); await redis(['ZADD', P + 'allo', String(o.at), o.id]);
  await redis(['ZADD', P + 'ob:' + o.buyer, String(o.at), o.id]); if (o.seller) await redis(['ZADD', P + 'os:' + o.seller, String(o.at), o.id]);
  await redis(['ZADD', P + 'ship', String(o.at), o.id]);
  if (it) { it.status = '예약중'; it.resv = o.buyer; it.resvPay = 0; await setJ(P + 'l:' + it.id, it) }
  await redis(['DEL', P + 'q:' + md.lid + ':' + p.user_uid]); stIncr('paid');
  return o;
}
API.payComplete = async (q, me) => { const o = await finishSafePay(txt(q.paymentId, 100), q.txid && txt(q.txid, 100)); if (!o) throw { code: 400, msg: '결제 완료 처리에 실패했어요. 잠시 후 다시 열어 주세요.' }; return { ok: true, order: o } };
API.payIncomplete = async (q) => { const o = await finishSafePay(txt(q.paymentId, 100), q.txid && txt(q.txid, 100)); return { ok: !!o, order: o } };
API.payCancel = async (q, me) => { const it = await getJ(P + 'l:' + txt(q.id, 20), null); if (it && it.status === '예약중' && it.resv === me.uid && !(await redis(['GET', P + 'payo:' + txt(q.paymentId, 100)]))) { it.status = it.cat === 'free' ? '나눔중' : '판매중'; it.resv = ''; it.resvPay = 0; await setJ(P + 'l:' + it.id, it) } return { ok: true } };

API.orders = async (q, me) => {
  const b = await redis(['ZREVRANGE', P + 'ob:' + me.uid, '0', '49']) || [], s = await redis(['ZREVRANGE', P + 'os:' + me.uid, '0', '49']) || [];
  const all = await mgetJ(b.concat(s).map(i => P + 'o:' + i));
  return { ok: true, bought: all.slice(0, b.length).filter(Boolean), sold: all.slice(b.length).filter(Boolean) };
};
API.parcel = async (q, me) => { // 개인 택배: 판매자가 송장번호 입력
  const o = await getJ(P + 'o:' + txt(q.oid, 20), null); if (!o || o.seller !== me.uid || o.method !== 'parcel') throw { code: 403, msg: '내 판매 건이 아니에요.' };
  o.tracking = txt(q.tracking, 60); o.state = 'shipped'; o.shippedAt = now(); await setJ(P + 'o:' + o.id, o); return { ok: true };
};
API.confirm = async (q, me) => { // 구매 확정
  const o = await getJ(P + 'o:' + txt(q.oid, 20), null); if (!o || o.buyer !== me.uid) throw { code: 403, msg: '내 구매 건이 아니에요.' };
  if (o.state === 'done') return { ok: true };
  o.state = 'done'; o.doneAt = now(); if (o.payTo === 'app' && !o.nanum && !o.wit) { o.settle = { status: 'todo' }; await redis(['ZADD', P + 'settle', String(now()), o.id]) } await setJ(P + 'o:' + o.id, o);
  const it = await getJ(P + 'l:' + o.lid, null); if (it) { it.status = o.nanum ? '나눔완료' : '거래완료'; await setJ(P + 'l:' + it.id, it) }
  if (o.safe) { const sf = await getJ(P + 'sf:' + o.safe, null); if (sf) { sf.status = 'sold'; await setJ(P + 'sf:' + sf.id, sf) } }
  await redis(['ZREM', P + 'ship', o.id]); await tradeDone(o); return { ok: true };
};

// 출석체크: 하루 10P, 7일 연속 +30P
API.checkin = async (q, me) => {
  const p = await pts(me.uid), d = kstDay();
  if (!q.peek && p.last !== d) {
    p.streak = p.last === kstDay(1) ? (p.streak >= 7 ? 1 : (p.streak || 0) + 1) : 1;
    const add = 10 + (p.streak === 7 ? 30 : 0); p.bal = (p.bal || 0) + add; p.last = d;
    p.days = (p.days || []).filter(x => x.slice(0, 7) === d.slice(0, 7)).concat([d]); p.log = [[d, add, '출석']].concat(p.log || []).slice(0, 30);
    await setJ(P + 'pt:' + me.uid, p); stIncr('ck'); return { ok: true, done: true, award: add, bal: p.bal, streak: p.streak, days: p.days };
  }
  return { ok: true, done: p.last === d, award: 0, bal: p.bal || 0, streak: p.streak || 0, days: (p.days || []).filter(x => x.slice(0, 7) === d.slice(0, 7)), log: p.log || [] };
};

// 위뜨세이프티 (보관판매)
API.safeApply = async (q, me) => {
  await needKyc(me); const sf = { id: rid(5), uid: me.uid, title: txt(q.title, 60), desc: txtML(q.desc, 500), wish: txt(q.wish, 40), tracking: txt(q.tracking, 60), free: q.free && NANUM_SAFE ? 1 : 0, status: 'requested', at: now(), quote: null };
  if (!sf.title) throw { code: 400, msg: '물건 이름을 적어 주세요.' };
  await setJ(P + 'sf:' + sf.id, sf); await redis(['ZADD', P + 'sfmy:' + me.uid, String(sf.at), sf.id]); await redis(['ZADD', P + 'sfall', String(sf.at), sf.id]);
  return { ok: true, id: sf.id, warehouse: WAREHOUSE };
};
API.safeMine = async (q, me) => { const ids = await redis(['ZREVRANGE', P + 'sfmy:' + me.uid, '0', '49']) || []; return { ok: true, list: (await mgetJ(ids.map(i => P + 'sf:' + i))).filter(Boolean), warehouse: WAREHOUSE } };
API.safeAccept = async (q, me) => {
  const sf = await getJ(P + 'sf:' + txt(q.sid, 20), null); if (!sf || sf.uid !== me.uid || sf.status !== 'quoted') throw { code: 400, msg: '지금은 바꿀 수 없어요.' };
  sf.status = q.accept ? 'stored' : 'return'; sf.storedAt = q.accept ? now() : 0; await setJ(P + 'sf:' + sf.id, sf); return { ok: true };
};

// 입점 신청
API.merchantApply = async (q, me) => {
  await needKyc(me); const d = q.biz || {};
  const m = { uid: me.uid, name: me.name, shopName: txt(d.shopName, 40), ceo: txt(d.ceo, 20), tel: txt(d.tel, 20), bizNo: txt(d.bizNo, 20), saleNo: txt(d.saleNo, 40), addr: txt(d.addr, 100), status: 'pending', at: now() };
  if (!m.shopName || !m.ceo || !/^\d{3}-?\d{2}-?\d{5}$/.test(m.bizNo) || !m.saleNo || !m.tel) throw { code: 400, msg: '사업자 정보를 모두 정확히 적어 주세요.' };
  if (!q.agree) throw { code: 400, msg: '약관과 정보 공개에 동의해 주세요.' };
  const docs = (Array.isArray(d.docs) ? d.docs : []).filter(isImg).slice(0, 2); if (docs.length < 2) throw { code: 400, msg: '사업자등록증과 통신판매업 신고증을 모두 첨부해 주세요.' };
  await setJ(P + 'm:' + me.uid, m); await setJ(P + 'md:' + me.uid, docs); await redis(['ZADD', P + 'mq', String(m.at), me.uid]);
  return { ok: true };
};
API.merchantMe = async (q, me) => ({ ok: true, m: await getJ(P + 'm:' + me.uid, null) });

// 친구 초대: 코드 직접 입력 (가입 7일 안, 한 번만)
API.refSet = async (q, me) => {
  const u = await user(me.uid); if (!u) throw { code: 400, msg: '먼저 로그인해 주세요.' };
  if (u.refBy) throw { code: 400, msg: '이미 초대 코드를 넣었어요.' };
  if (now() - (u.joined || 0) > 7 * 864e5) throw { code: 400, msg: '초대 코드는 가입 7일 안에만 넣을 수 있어요.' };
  const by = await redis(['GET', P + 'ref:' + txt(q.code, 10).toUpperCase()]);
  if (!by) throw { code: 400, msg: '없는 초대 코드예요. 다시 확인해 주세요.' };
  if (by === me.uid) throw { code: 400, msg: '내 코드는 넣을 수 없어요.' };
  u.refBy = by; const gift = await refPay(u); await setJ(P + 'u:' + me.uid, u);
  return { ok: true, gift, wait: !gift && !u.refPaid };
};
API.refInfo = async (q, me) => ({ ok: true, code: refCode(me.uid), n: Number(await redis(['SCARD', P + 'refs:' + me.uid])) || 0, me: REF_ME, new: REF_NEW });

// 후기: 거래가 끝난 구매자가 판매자에게 한 번
const RV_TAGS = ['친절해요', '응답이 빨라요', '설명과 같아요', '상태가 좋아요', '포장이 꼼꼼해요', '시간 약속을 잘 지켜요'];
API.review = async (q, me) => {
  const o = await getJ(P + 'o:' + txt(q.oid, 20), null);
  if (!o || o.buyer !== me.uid) throw { code: 403, msg: '내 구매 건만 후기를 쓸 수 있어요.' };
  if (o.state !== 'done') throw { code: 400, msg: '거래가 끝난 뒤에 후기를 쓸 수 있어요.' };
  if (o.reviewed) throw { code: 400, msg: '이미 후기를 남겼어요.' };
  const stars = Math.round(Number(q.stars)); if (!(stars >= 1 && stars <= 5)) throw { code: 400, msg: '별점을 골라 주세요.' };
  const tags = (Array.isArray(q.tags) ? q.tags : []).filter(t => RV_TAGS.indexOf(t) >= 0).slice(0, 4);
  const rv = { oid: o.id, by: me.uid, byName: me.name || '', stars, tags, text: txtML(q.text, 200), title: o.title, method: o.method, at: now() };
  o.reviewed = stars; await setJ(P + 'o:' + o.id, o);
  await redis(['LPUSH', P + 'rv:' + o.seller, JSON.stringify(rv)]); await redis(['LTRIM', P + 'rv:' + o.seller, '0', '199']);
  const s = await user(o.seller) || { uid: o.seller, trades: 0 }; s.rvN = (s.rvN || 0) + 1; s.rvSum = (s.rvSum || 0) + stars; s.rvTags = s.rvTags || {}; tags.forEach(t => { s.rvTags[t] = (s.rvTags[t] || 0) + 1 }); await setJ(P + 'u:' + o.seller, s);
  await addPts(me.uid, 5, '후기 작성'); stIncr('rv');
  return { ok: true, grade: gradeOf(s) };
};
// 판매자 프로필 (누구나 볼 수 있어요)
API.profile = async (q, me) => {
  const uid = txt(q.uid, 80) || (me && me.uid); const u = uid && await user(uid); if (!u) return { ok: false, msg: '사용자를 찾을 수 없어요.' };
  const rvs = ((await redis(['LRANGE', P + 'rv:' + uid, '0', '29'])) || []).map(x => { try { const r = JSON.parse(x); return { stars: r.stars, tags: r.tags, text: r.text, title: r.title, at: r.at, byName: r.byName ? r.byName.slice(0, 2) + '**' : '' } } catch (e) { return null } }).filter(Boolean);
  const ids = await listIds(P + 'my:' + uid, 0, 20); const items = (await mgetJ(ids.map(i => P + 'l:' + i))).filter(Boolean).map(it => pubItem(it));
  const tags = Object.entries(u.rvTags || {}).sort((a, b) => b[1] - a[1]).slice(0, 4);
  return { ok: true, name: u.name, joined: u.joined, kyc: !!u.kyc, grade: gradeOf(u), tags, reviews: rvs, items, mine: !!me && me.uid === uid };
};
API.grades = async () => ({ ok: true, grades: GRADES, tags: RV_TAGS });

// 공지사항
const NOTICE_DEFAULT = [
  { id: 'n1', pin: 1, at: 0, title: '💰 위뜨 포인트 모으는 법 · 쓰는 법', body: '■ 모으는 법\n· 매일 출석 +10P (7일 연속이면 +30P 보너스)\n· 구매 확정 +10P\n· 거래 후기 작성 +5P\n· 친구 초대 +50P (초대받은 친구도 +20P)\n\n■ 쓰는 곳 (차례로 열려요)\n· 위뜨세이프티 보관료 할인 (30일 무료 보관 이후)\n· 내 글 끌어올리기\n· AI 상품 스캔 자동 작성\n\n■ 꼭 알아 두세요\n· 포인트는 위뜨창고 안에서만 쓸 수 있어요.\n· 다른 사람에게 보내거나 현금·Pi로 바꿀 수 없어요.\n· 부정한 방법으로 모은 포인트는 회수될 수 있어요.' },
  { id: 'n2', pin: 1, at: 0, title: '🎁 친구 초대 이벤트', body: '친구에게 위뜨창고를 알려 주세요!\n\n1. 출석·포인트 탭에서 내 초대 코드를 복사하거나 공유해요.\n2. 친구가 가입 7일 안에 초대 코드를 넣어요.\n3. 친구가 KYC 지갑 인증까지 마치면\n   → 나 +50P, 친구 +20P 바로 지급!\n\n· 같은 지갑으로는 한 번만 받을 수 있어요.\n· 내 코드를 내가 넣을 수는 없어요.\n· 여러 계정을 만드는 등 부정 참여는 포인트가 회수돼요.' },
  { id: 'n3', pin: 1, at: 0, title: '🏅 판매자 등급 = 위뜨 신뢰도', body: '판매자 등급은 실제로 끝난 거래 수와 구매자 후기 별점으로 정해져요. 등급이 높을수록 믿고 거래할 수 있는 이웃이에요.\n\n🌰 씨앗 · 처음 시작\n🌱 새싹 · 거래 1회 이상\n🌸 꽃 · 거래 3회 + 별점 3.5 이상 (후기 1개 이상)\n🪴 화분 · 거래 5회 + 별점 4.0 이상 (후기 2개 이상)\n🌳 나무 · 거래 15회 + 별점 4.3 이상 (후기 5개 이상)\n⛰️ 산 · 거래 40회 + 별점 4.5 이상 (후기 15개 이상)\n🌲 숲 · 거래 100회 + 별점 4.7 이상 (후기 40개 이상)\n\n· 후기는 거래가 끝난 구매자만 한 번 쓸 수 있어요.\n· 후기 3개 이상에 평균 별점이 3.0보다 낮으면 ⚠️ 주의 표시가 붙어요.' },
  { id: 'n4', pin: 0, at: 0, title: '🛡️ 위뜨세이프티 이용 안내', body: '■ 파는 분\n1. 내 거래 → 위뜨세이프티에서 보관 신청\n2. 창고 주소로 물건 보내기 (상자 안에 Pi 아이디 쪽지)\n3. 위뜨가 검수하고 사진을 찍어 가격·비용 안내\n4. 동의하면 입고, 30일 무료 보관\n5. 위뜨가 세이프티 탭에 올려 판매\n6. 구매자가 구매 확정하면 수수료를 뺀 금액을 정산\n\n■ 사는 분\n· 앱 안에서 Pi로 결제해요.\n· 오전 결제는 당일, 오후 결제는 다음 날 창고에서 바로 발송해요.\n· 물건을 받고 이상 없으면 구매 확정을 눌러 주세요.' },
  { id: 'n5', pin: 0, at: 0, title: '⚠️ 안전 거래 수칙', body: '· 위뜨창고는 비밀구절(24단어)을 절대 묻지 않아요. 누가 요구하면 100% 사기예요.\n· 중고 직거래는 물건을 직접 확인한 뒤 송금해요.\n· 중고 택배 거래는 당사자끼리 하는 거래라 분실·파손을 위뜨창고가 책임지지 않아요. 걱정되면 위뜨세이프티 상품을 이용해 주세요.\n· 판매자 등급과 후기를 꼭 확인해요.\n· 이상한 글은 신고 버튼으로 알려 주세요.' }];
async function notices() { return await getJ(P + 'notice', null) || NOTICE_DEFAULT }
API.notices = async () => { const a = await notices(); return { ok: true, list: a.slice().sort((x, y) => (y.pin || 0) - (x.pin || 0) || (y.at || 0) - (x.at || 0)) } };

API.report = async (q, me) => { await redis(['LPUSH', P + 'reports', JSON.stringify({ by: me.uid, id: txt(q.id, 20), why: txtML(q.why, 300), at: now() })]); await redis(['LTRIM', P + 'reports', '0', '499']); return { ok: true } };

// ---------- 관리자 (ADMIN_USERS 에 적힌 Pi 아이디만) ----------
function needAdmin(me) { if (!isAdmin(me)) throw { code: 403, msg: '관리자만 볼 수 있어요.' } }
API.adminOverview = async (q, me) => {
  needAdmin(me);
  const mq = await redis(['ZREVRANGE', P + 'mq', '0', '99']) || [];
  const merchants = (await mgetJ(mq.map(u => P + 'm:' + u))).filter(Boolean);
  const sids = await redis(['ZREVRANGE', P + 'sfall', '0', '99']) || [];
  const safes = (await mgetJ(sids.map(i => P + 'sf:' + i))).filter(Boolean);
  for (const s of safes) { const u = await user(s.uid); s.owner = u ? u.name : ''; const m = await getJ(P + 'm:' + s.uid, null); s.merchant = m && m.status === 'ok' ? m.shopName : '' }
  const oids = await redis(['ZREVRANGE', P + 'ship', '0', '99']) || [];
  const ships = (await mgetJ(oids.map(i => P + 'o:' + i))).filter(Boolean);
  for (const o of ships) { const u = await user(o.buyer); o.buyerName = u ? u.name : '' }
  // 정산 대기: 정산 목록 + 전체 주문 + 관리자 본인 주문까지 살펴서 놓친 것 없이
  const pool = new Set([].concat(await redis(['ZREVRANGE', P + 'settle', '0', '99']) || [], await redis(['ZREVRANGE', P + 'allo', '0', '199']) || [], await redis(['ZREVRANGE', P + 'ob:' + me.uid, '0', '99']) || [], await redis(['ZREVRANGE', P + 'os:' + me.uid, '0', '99']) || []));
  const settles = (await mgetJ([...pool].map(i => P + 'o:' + i))).filter(o => o && o.payTo === 'app' && !o.nanum && !o.wit && o.state === 'done' && !(o.settle && o.settle.status === 'done')).sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0));
  for (const o of settles) { const u = await user(o.seller); o.sellerName = u ? u.name : ''; o.sellerWallet = o.sellerWallet || (u && u.wallet) || '' }
  const reports = (await redis(['LRANGE', P + 'reports', '0', '49']) || []).map(x => { try { return JSON.parse(x) } catch (e) { return null } }).filter(Boolean);
  return { ok: true, merchants, safes, ships, settles, reports, warehouse: WAREHOUSE, nanumSafe: NANUM_SAFE };
};
API.adminDocs = async (q, me) => { needAdmin(me); return { ok: true, docs: await getJ(P + 'md:' + txt(q.uid, 80), []) } };
API.adminMerchant = async (q, me) => {
  needAdmin(me); const m = await getJ(P + 'm:' + txt(q.uid, 80), null); if (!m) throw { code: 404, msg: '신청이 없어요.' };
  m.status = q.ok ? 'ok' : 'no'; m.note = txt(q.note, 200); m.doneAt = now(); await setJ(P + 'm:' + m.uid, m); return { ok: true };
};
API.adminSafe = async (q, me) => {
  needAdmin(me); const sf = await getJ(P + 'sf:' + txt(q.sid, 20), null); if (!sf) throw { code: 404, msg: '없어요.' };
  if (q.action === 'arrived') sf.status = 'arrived';
  else if (q.action === 'quote') { sf.status = 'quoted'; sf.quote = { grade: txt(q.grade, 40), price: txt(q.price, 40), fee: txt(q.fee, 60), note: txtML(q.note, 300), photos: (q.photos || []).filter(isImg).slice(0, 3) } }
  else if (q.action === 'returned') sf.status = 'returned';
  else throw { code: 400, msg: '알 수 없는 처리예요.' };
  await setJ(P + 'sf:' + sf.id, sf); return { ok: true };
};
API.adminNotice = async (q, me) => {
  needAdmin(me); let a = await notices();
  if (q.action === 'del') a = a.filter(n => n.id !== txt(q.id, 20));
  else { const n = { id: rid(5), title: txt(q.title, 60), body: txtML(q.body, 3000), pin: q.pin ? 1 : 0, at: now() }; if (!n.title || !n.body) throw { code: 400, msg: '제목과 내용을 적어 주세요.' }; a.unshift(n) }
  await setJ(P + 'notice', a.slice(0, 100)); return { ok: true };
};
// 📒 정산 장부: 한 달 동안 받은 Pi · 그날 시세 · 원화 가치 · 판매자 정산 · 위뜨 수익
API.adminLedger = async (q, me) => {
  needAdmin(me);
  const kmon = (t) => new Date((t || 0) + 9 * 3600e3).toISOString().slice(0, 7), month = /^\d{4}-\d{2}$/.test(q.month || '') ? q.month : kmon(now());
  const lists = await Promise.all([['allo', 2999], ['settle', 999], ['ship', 999], ['ob:' + me.uid, 499], ['os:' + me.uid, 499]].map(([k, n]) => redis(['ZREVRANGE', P + k, '0', String(n)])));
  const ids = [...new Set([].concat(...lists.map(a => a || [])))];
  const all = (await mgetJ(ids.map(i => P + 'o:' + i))).filter(Boolean);
  const months = [...new Set(all.map(o => kmon(o.at)).concat([kmon(now()), month]))].sort().reverse();
  const os = all.filter(o => kmon(o.at) === month).sort((a, b) => b.at - a.at);
  const names = {}; const nm = async (uid) => { if (!uid) return ''; if (!(uid in names)) { const u = await user(uid); names[uid] = u ? u.name || '' : '' } return names[uid] };
  const r2 = (n) => Math.round(n * 1e4) / 1e4;
  const sum = { n: 0, appPi: 0, appKrw: 0, settledPi: 0, settledKrw: 0, waitPi: 0, waitN: 0, revPi: 0, revKrw: 0, directPi: 0, directKrw: 0, ptsN: 0, pts: 0, noRate: 0 };
  const rows = [];
  for (const o of os) {
    const sellerName = await nm(o.seller), buyerName = await nm(o.buyer);
    const official = !!o.wit || ADMINS.indexOf(String(sellerName).toLowerCase()) >= 0; // 위뜨 본사가 판 것
    const rt = o.rate || (o.krw && o.pi ? o.krw / o.pi : 0), pi = Number(o.pi) || 0, krwVal = o.krwVal || (rt ? Math.round(pi * rt) : 0);
    const st = o.settle || {}; let kind, rev = 0, settled = 0, sstat = '';
    if (o.payBy === 'pts') { kind = '나눔 택배비(포인트)'; sum.ptsN++; sum.pts += o.pts || 0 }
    else if (o.payTo === 'app') {
      kind = o.nanum ? '나눔 택배비' : official ? '위뜨상품' : '세이프티';
      sum.appPi += pi; sum.appKrw += krwVal;
      if (o.nanum || official) { rev = pi; sstat = '정산 없음(위뜨 수익)' }
      else if (st.status === 'done') { settled = Number(st.amount) || 0; rev = Math.max(0, pi - settled); sum.settledPi += settled; sum.settledKrw += st.krw || (rt ? Math.round(settled * rt) : 0); sstat = '정산 완료' }
      else { sum.waitPi += pi; sum.waitN++; sstat = o.state === 'done' ? '정산 대기' : '구매 확정 전' }
    } else {
      kind = official ? '위뜨상품(지갑 송금)' : '이웃 직접 송금'; sstat = official ? '위뜨 지갑으로 받음' : '판매자 지갑으로 바로 감';
      if (official) rev = pi; else { sum.directPi += pi; sum.directKrw += krwVal }
    }
    sum.revPi += rev; sum.revKrw += rt ? Math.round(rev * rt) : 0; sum.n++; if (pi && !rt) sum.noRate++;
    rows.push({ id: o.id, at: o.at, doneAt: o.doneAt || 0, title: o.title, kind, method: o.method, nanum: !!o.nanum, buyer: buyerName, seller: sellerName, pi, pts: o.payBy === 'pts' ? o.pts || 0 : 0, rate: rt ? Math.round(rt * 100) / 100 : 0, krwVal, tx: o.tx || '', state: o.state, sstat, settled, settleAt: st.at || 0, settleTx: st.tx || '', settleNote: st.note || '', rev: r2(rev), revKrw: rt ? Math.round(rev * rt) : 0 });
  }
  ['appPi', 'settledPi', 'waitPi', 'revPi', 'directPi'].forEach(k => sum[k] = r2(sum[k]));
  const rt = await rate();
  return { ok: true, month, months, rows, sum, net: IS_TESTNET ? 'testnet' : 'mainnet', rate: { krw: rt.krw, src: rt.src, at: rt.at, chg: rt.chg } };
};
API.adminSettle = async (q, me) => {
  needAdmin(me); const o = await getJ(P + 'o:' + txt(q.oid, 20), null); if (!o || o.payTo !== 'app') throw { code: 404, msg: '정산할 주문이 아니에요.' };
  const amt = Math.round((Number(q.amount) || 0) * 1e7) / 1e7; if (!(amt >= 0) || amt > o.pi + 1e-7) throw { code: 400, msg: '정산 금액은 0 ~ ' + o.pi + 'π 사이로 적어 주세요.' };
  const rt = (await rate()).krw || 0;
  o.settle = { status: 'done', amount: amt, fee: Math.round((o.pi - amt) * 1e7) / 1e7, rate: rt, krw: Math.round(amt * rt), tx: txt(q.tx, 100), note: txt(q.note, 200), at: now() };
  await setJ(P + 'o:' + o.id, o); await redis(['ZREM', P + 'settle', o.id]); return { ok: true };
};
API.adminShip = async (q, me) => {
  needAdmin(me); const o = await getJ(P + 'o:' + txt(q.oid, 20), null); if (!o || o.method !== 'safe') throw { code: 404, msg: '세이프티 주문이 아니에요.' };
  const ORD = ['paid', 'packing', 'shipped', 'delivered', 'done'], cur = ORD.indexOf(o.state);
  if (q.state === 'shipped') { o.tracking = txt(q.tracking, 60); o.shippedAt = o.shippedAt || now(); if (cur < 2) o.state = 'shipped' } // 송장 수정도 여기서
  else if (q.state === 'packing') { if (cur < 1) o.state = 'packing' }
  else if (q.state === 'delivered') { if (cur < 3) o.state = 'delivered' }
  await setJ(P + 'o:' + o.id, o); return { ok: true };
};

// ---------- 서버 ----------
const OPEN = { list: 1, item: 1, rate: 1, payIncomplete: 1, profile: 1, notices: 1, grades: 1 }; // 로그인 없이 구경 가능
const BIG = { post: 2.5e6, merchantApply: 2.5e6, adminSafe: 2e6 };
http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];
  try {
    if (url === '/healthz') { res.writeHead(200); return res.end('ok') }
    if (url === '/validation-key.txt') { const k = env('pivalidationkey'); if (!k) { res.writeHead(404); return res.end('Not found') } res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end(k) }
    if (url === '/stats') {
      const sp = new URL(req.url, 'http://x').searchParams; if (sp.get('key') !== STATS_KEY) { res.writeHead(404); return res.end('Not found') }
      const rows = []; for (let i = 0; i < 7; i++) { const d = kstDay(i); const [l, ck, po, pa] = await Promise.all([redis(['SCARD', P + 'st:login:' + d]), redis(['GET', P + 'st:ck:' + d]), redis(['GET', P + 'st:post:' + d]), redis(['GET', P + 'st:paid:' + d])]); rows.push(`<tr><td>${d}</td><td>${l || 0}</td><td>${ck || 0}</td><td>${po || 0}</td><td>${pa || 0}</td></tr>`) }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>위뜨창고 통계</title><style>body{font-family:sans-serif;padding:16px}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #ddd;padding:8px;text-align:center}th{background:#111;color:#fff}</style><h2>위뜨창고 통계${IS_TESTNET ? ' (테스트넷)' : ''}</h2><table><tr><th>날짜</th><th>Pi 로그인</th><th>출석</th><th>새 글</th><th>입금 확인</th></tr>${rows.join('')}</table>`);
    }
    if (url.startsWith('/api/') && req.method === 'POST') {
      const name = url.slice(5); const fn = API[name]; if (!fn) return J(res, 404, { ok: false });
      const q = await body(req, BIG[name] || 2e4); if (q._big) return J(res, 413, { ok: false, msg: '사진이 너무 커요. 장수를 줄여 주세요.' });
      const me = await who(q.token); if (!me && !OPEN[name]) return J(res, 401, { ok: false, msg: 'Pi 로그인이 필요해요.' });
      return J(res, 200, await fn(q, me));
    }
    if (FILES[url]) return sendFile(req, res, FILES[url]);
    res.writeHead(404); res.end('Not found');
  } catch (e) {
    if (e && e.code && e.msg) return J(res, e.code, { ok: false, msg: e.msg });
    console.error(e); J(res, 500, { ok: false, msg: '잠시 후 다시 시도해 주세요.' });
  }
}).listen(PORT, () => console.log('위뜨창고 on', PORT, IS_TESTNET ? '(testnet)' : ''));

// 로컬 테스트용 메모리 Redis
if (env('localmem')) {
  const S = new Map();
  const z = (k) => { if (!S.has(k)) S.set(k, new Map()); return S.get(k) };
  MEM = (c) => { const [cmd, k, ...a] = c.map(String); const C = cmd.toUpperCase();
    if (C === 'GET') return S.has(k) ? S.get(k) : null;
    if (C === 'SET') { if (a[1] === 'NX' && S.has(k)) return null; S.set(k, a[0]); return 'OK' }
    if (C === 'MGET') return [k, ...a].map(x => S.has(x) && typeof S.get(x) === 'string' ? S.get(x) : null);
    if (C === 'DEL') { [k, ...a].forEach(x => S.delete(x)); return 1 }
    if (C === 'INCR') { const v = Number(S.get(k) || 0) + 1; S.set(k, String(v)); return v }
    if (C === 'ZADD') { z(k).set(a[1], Number(a[0])); return 1 }
    if (C === 'ZREM') { z(k).delete(a[0]); return 1 }
    if (C === 'ZREVRANGE') { const arr = [...z(k).entries()].sort((x, y) => y[1] - x[1]).map(x => x[0]); return arr.slice(Number(a[0]), Number(a[1]) + 1) }
    if (C === 'SADD') { if (!S.has(k)) S.set(k, new Set()); const s = S.get(k); let n = 0; a.forEach(x => { if (!s.has(x)) { s.add(x); n++ } }); return n }
    if (C === 'SISMEMBER') return S.has(k) && S.get(k).has(a[0]) ? 1 : 0;
    if (C === 'SCARD') return S.has(k) ? S.get(k).size : 0;
    if (C === 'RPUSH' || C === 'LPUSH') { if (!S.has(k)) S.set(k, []); const l = S.get(k); C === 'RPUSH' ? l.push(...a) : l.unshift(...a); return l.length }
    if (C === 'LTRIM') return 'OK';
    if (C === 'LRANGE') return S.has(k) ? S.get(k).slice() : [];
    return null };
}
