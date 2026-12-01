import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const ROOT = path.resolve(process.argv[2] || ".");
const DATA_DIR = path.join(ROOT, "data");
const INDEX_FILE = path.join(ROOT, "index.html");
const PUBLIC_KEY_FILE = path.join(ROOT, "automation", "public-key.pem");
const REPORTS_FILE = path.join(DATA_DIR, "reports.json");
const MAP_FILE = path.join(DATA_DIR, "limitup-map.json");
const UA = { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36", "Referer": "https://quote.eastmoney.com/" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function chinaParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false, weekday: "short" }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value || "";
  return { date: `${get("year")}-${get("month")}-${get("day")}`, rawDate: `${get("year")}${get("month")}${get("day")}`, hour: Number(get("hour")), minute: Number(get("minute")), weekday: get("weekday") };
}
function parseProxy(text) {
  const marker = "Markdown Content:";
  const idx = text.indexOf(marker);
  const body = idx >= 0 ? text.slice(idx + marker.length).trim() : text.trim();
  return JSON.parse(body);
}
async function fetchJson(url, { referer = "https://quote.eastmoney.com/", attempts = 3, proxy = true } = {}) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, { headers: { ...UA, Referer: referer }, signal: AbortSignal.timeout(25000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      last = e;
      if (proxy) {
        try {
          const delayed = url.replace("push2.eastmoney.com", "push2delay.eastmoney.com").replace(/^https:\/\//, "http://");
          const original = url.replace(/^https:\/\//, "http://");
          for (const target of [...new Set([delayed, original])]) {
            const proxied = `https://r.jina.ai/${target}`;
            const res = await fetch(proxied, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(35000) });
            if (!res.ok) throw new Error(`proxy HTTP ${res.status}`);
            return parseProxy(await res.text());
          }
        } catch (pe) { last = pe; }
      }
      await sleep(500 * (i + 1));
    }
  }
  throw last;
}
async function mapLimit(items, limit, worker) {
  const out = new Array(items.length); let cursor = 0;
  async function next() { while (true) { const i = cursor++; if (i >= items.length) return; out[i] = await worker(items[i], i); } }
  await Promise.all(Array.from({ length: limit }, next)); return out;
}
function clamp(n, min = 0, max = 100) { return Math.min(max, Math.max(min, Number(n) || 0)); }
function round(n, digits = 2) { return Number(Number(n || 0).toFixed(digits)); }
function median(values) { if (!values.length) return 0; const s = [...values].sort((a,b)=>a-b); return s.length % 2 ? s[(s.length-1)/2] : (s[s.length/2-1]+s[s.length/2])/2; }
function pct(n, d) { return d ? round(n / d * 100, 1) : 0; }
function isExcludedCode(code) { return /^(4|8|92|200|900)/.test(String(code || "")); }
function isStName(name) { return /ST|退/i.test(String(name || "")); }
function money(n) { return Math.abs(n) >= 1e8 ? `${(n/1e8).toFixed(2)}亿` : `${(n/1e4).toFixed(0)}万`; }
function boardText(n) { return Number(n) <= 1 ? "首板 · 1板" : `连板 ${n}`; }
function timeFromFbt(v) { const s = String(parseInt(v,10) || 0).padStart(6,"0"); return `${s.slice(0,2)}:${s.slice(2,4)}:${s.slice(4,6)}`; }

async function fetchIndexSnapshot() {
  const fields = "f12,f14,f2,f3,f4,f6,f104,f105,f106";
  const url = `https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&invt=2&fields=${fields}&secids=1.000001,0.399001,0.399006,1.000688`;
  const json = await fetchJson(url);
  const rows = json?.data?.diff || [];
  return rows.map((r) => ({ code: r.f12, name: r.f14, value: Number(r.f2), change: Number(r.f3), amount: Number(r.f6)||0, up: Number(r.f104)||0, down: Number(r.f105)||0, flat: Number(r.f106)||0 }));
}
async function fetchPool(kind, date) {
  const base = { up: "getTopicZTPool", down: "getTopicDTPool", broken: "getTopicZBPool" }[kind];
  const sort = kind === "down" ? "fund:asc" : "fbt:asc";
  const url = `https://push2ex.eastmoney.com/${base}?ut=7eea3edcaed734bea9cbfc24409ed989&dpt=wz.ztzt&Pageindex=0&pagesize=500&sort=${sort}&date=${date}`;
  try { const j = await fetchJson(url, { referer: "https://quote.eastmoney.com/center/gridlist.html#limit_up_pool" }); return { qdate: String(j?.data?.qdate || ""), rows: Array.isArray(j?.data?.pool) ? j.data.pool : [] }; }
  catch { return { qdate: "", rows: [] }; }
}
async function fetchTurnover(indices, date) {
  const urls = ["1.000001", "0.399001"].map((secid) => `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${secid}&klt=101&fqt=1&lmt=25&end=20500101&fields1=f1&fields2=f51,f57`);
  const byDate = new Map();
  for (const url of urls) {
    try {
      const j = await fetchJson(url);
      for (const line of j?.data?.klines || []) { const [d, amount] = line.split(","); byDate.set(d, (byDate.get(d)||0)+Number(amount||0)); }
    } catch {}
  }
  const dates = [...byDate.keys()].sort();
  const current = byDate.get(date) || indices.reduce((s,x)=>s+x.amount,0);
  const previous = dates.filter((d)=>d<date).slice(-20).map((d)=>byDate.get(d)).filter(Boolean);
  const avg20 = previous.length ? previous.reduce((a,b)=>a+b,0)/previous.length : current;
  return { current, avg20, ratio: avg20 ? round(current/avg20,2) : 1 };
}
async function resolveBoard(name) {
  const query = encodeURIComponent(String(name));
  const url = `https://searchapi.eastmoney.com/api/suggest/get?input=${query}&type=14&token=D43BF722C8E33BDC906FB84D85E326E8&count=20`;
  try {
    const j = await fetchJson(url);
    const rows = (j?.QuotationCodeTable?.Data || []).filter(x => x.Classify === "BK");
    const best = rows.find(x => x.Name === name) || rows.find(x => String(x.Name).startsWith(String(name)) || String(name).startsWith(String(x.Name))) || rows[0] || null;
    return best ? { f12: String(best.Code), f14: String(best.Name), f3: 0, f6: 0 } : null;
  } catch { return null; }
}
async function fetchBoardRows(fsValue) {
  const url = `https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=100&po=1&np=1&fltt=2&invt=2&fid=f3&fs=${encodeURIComponent(fsValue)}&fields=f12,f14,f3,f6`;
  try { const j = await fetchJson(url); return Array.isArray(j?.data?.diff) ? j.data.diff : []; } catch { return []; }
}
async function fetchConstituents(boardCode) {
  const all = [];
  for (let page=1; page<=5; page++) {
    const url = `https://push2.eastmoney.com/api/qt/clist/get?pn=${page}&pz=100&po=1&np=1&fltt=2&invt=2&fid=f3&fs=${encodeURIComponent(`b:${boardCode}`)}&fields=f12,f14,f2,f3,f6,f8,f20,f21`;
    let j; try { j = await fetchJson(url); } catch { break; }
    const rows = Array.isArray(j?.data?.diff) ? j.data.diff : [];
    all.push(...rows);
    if (!rows.length || all.length >= Number(j?.data?.total || 0)) break;
  }
  return [...new Map(all.map((r)=>[String(r.f12),r])).values()];
}
async function fetchFinancials(codes) {
  const batches=[]; for(let i=0;i<codes.length;i+=35) batches.push(codes.slice(i,i+35));
  const rows=(await mapLimit(batches,5,async(batch)=>{
    const inList=batch.map(c=>`"${c}"`).join(","); const filter=`(SECURITY_CODE in (${inList}))`;
    const url=`https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_LICO_FN_CPD&columns=SECURITY_CODE,SECURITY_NAME_ABBR,REPORTDATE,PARENT_NETPROFIT,SJLTZ,YSTZ,WEIGHTAVG_ROE,DATATYPE&filter=${encodeURIComponent(filter)}&pageNumber=1&pageSize=500&sortColumns=REPORTDATE&sortTypes=-1`;
    try{return (await fetchJson(url,{referer:"https://data.eastmoney.com/"})).result?.data||[]}catch{return[]}
  })).flat();
  const latest=new Map(); for(const r of rows){const c=String(r.SECURITY_CODE||"");if(!latest.has(c)||String(r.REPORTDATE||"")>String(latest.get(c)?.REPORTDATE||""))latest.set(c,r)} return latest;
}
function financialCheck(code,name,financialMap){if(isExcludedCode(code)||isStName(name))return{ok:false,reason:isExcludedCode(code)?"北交所/B股（按要求排除）":"ST/退市风险"};const r=financialMap.get(code);if(!r)return{ok:true};const np=Number(r.PARENT_NETPROFIT),yoy=Number(r.SJLTZ),roe=Number(r.WEIGHTAVG_ROE);if(Number.isFinite(np)&&np<=0)return{ok:false,reason:"最新报告亏损"};if(Number.isFinite(yoy)&&yoy<=-80)return{ok:false,reason:"净利润同比降超80%"};if(Number.isFinite(roe)&&roe<0&&np>0)return{ok:false,reason:"ROE为负"};return{ok:true}}
async function fetchStockInfo(code){
  const market=/^[65]/.test(code)?1:0;const url=`https://push2.eastmoney.com/api/qt/stock/get?secid=${market}.${code}&fltt=2&invt=2&fields=f57,f58,f127,f128,f129`;
  try{const j=await fetchJson(url);const concepts=String(j?.data?.f129||"").split(",").map(x=>x.trim()).filter(Boolean);return{industry:String(j?.data?.f127||""),concepts}}catch{return{industry:"",concepts:[]}}
}
const klineCache=new Map();
async function fetchKline(code){
  if(klineCache.has(code))return klineCache.get(code);
  const p=(async()=>{const prefix=/^[65]/.test(code)?"sh":"sz";const symbol=prefix+code;const url=`https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${symbol},day,,,60,qfq`;let last;for(let i=0;i<3;i++){try{const res=await fetch(url,{headers:{...UA,Referer:"https://gu.qq.com/"},signal:AbortSignal.timeout(18000)});const j=await res.json();const raw=j?.data?.[symbol]?.qfqday||j?.data?.[symbol]?.day||[];let prev=null;const bars=raw.map(row=>{const close=Number(row[2]);const change=prev?(close/prev-1)*100:0;const bar={date:String(row[0]),close,change:round(change,2)};if(Number.isFinite(close))prev=close;return bar}).filter(x=>x.date&&Number.isFinite(x.close));if(!bars.length)throw new Error("empty");return bars}catch(e){last=e;await sleep(250*(i+1))}}throw last})();klineCache.set(code,p);return p;
}
function previousHigh(bars,i){return i>=20?Math.max(...bars.slice(i-20,i).map(x=>x.close)):null}
function isBreak(bars,i){return i>=20&&bars[i].close>previousHigh(bars,i)}
function findBreakout(bars){if(bars.length<22)return null;const floor=Math.max(20,bars.length-40);let idx=-1;for(let i=bars.length-1;i>=floor;i--){if(isBreak(bars,i)&&!isBreak(bars,i-1)){idx=i;break}}if(idx<0&&isBreak(bars,bars.length-1)){let i=bars.length-1;while(i>20&&isBreak(bars,i-1))i--;idx=i}if(idx<0)return null;const base=bars[idx-1],cur=bars.at(-1),peak=Math.max(...bars.slice(idx).map(x=>x.close)),days=bars.length-idx,cum=(cur.close/base.close-1)*100,draw=(cur.close/peak-1)*100;let status="突破持有";if(days<=3&&cum<=15)status="新突破";else if(cum>=50)status="突破后高潮";else if(cur.close<bars[idx].close)status="跌回突破日收盘";else if(draw<=-10)status="突破后深回撤";else if(cum>=20)status="主升段";return{breakoutDate:bars[idx].date,breakoutDayChange:bars[idx].change,breakout20High:round(previousHigh(bars,idx),2),cumulative:round(cum,2),days,drawdown:round(draw,2),breakoutClose:round(bars[idx].close,2),currentClose:round(cur.close,2),active:cur.close>=bars[idx].close,breakoutToday:days===1,status}}
async function breakoutStats(rows,financialMap){
  const clean=rows.filter(s=>financialCheck(String(s.code),String(s.name),financialMap).ok);const moves=[];
  for(const s of clean){let bars=null;try{bars=await (klineCache.get(String(s.code))||fetchKline(String(s.code)))}catch{}if(!bars)continue;try{const b=findBreakout(bars);if(b)moves.push({code:String(s.code),name:String(s.name),dayChange:round(s.change,2),amount:Number(s.amount||0),...b})}catch{}}
  moves.sort((a,b)=>b.cumulative-a.cumulative||a.days-b.days);const total=clean.length,count=moves.length,values=moves.map(x=>x.cumulative),ge50=moves.filter(x=>x.cumulative>=50).length,ge30=moves.filter(x=>x.cumulative>=30).length,ge20=moves.filter(x=>x.cumulative>=20).length,ge10=moves.filter(x=>x.cumulative>=10).length,pos=moves.filter(x=>x.cumulative>0).length,neg=moves.filter(x=>x.cumulative<0).length,active=moves.filter(x=>x.active).length,newToday=moves.filter(x=>x.breakoutToday).length,med=median(values);const participation=pct(count,total),activePct=pct(active,count),newPct=pct(newToday,total),downPct=pct(neg,count);let stage="结构分化",tone="neutral";if(participation<20){stage="少数抱团"}else if(activePct<40||downPct>=30){stage="突破后退潮";tone="risk"}else if((pct(ge30,count)>=25||med>=20)&&newPct<5){stage="高潮后分化";tone="risk"}else if(pct(ge20,count)>=45||med>=20){stage="涨幅透支";tone="risk"}else if(newPct>=8||activePct>=70){stage="扩散/主升";tone="attack"}
  return{mode:"per-stock-20d-high",method:"每只股票独立判断前20日最高收盘价突破",total,breakoutCount:count,noBreakoutCount:total-count,activeCount:active,activePct,newBreakoutsToday:newToday,newBreakoutPct:newPct,breakoutParticipationPct:participation,ge100:moves.filter(x=>x.cumulative>=100).length,ge50,ge30,ge20,ge10,positive:pos,negative:neg,ge50Pct:pct(ge50,count),ge30Pct:pct(ge30,count),ge20Pct:pct(ge20,count),ge10Pct:pct(ge10,count),positivePct:pct(pos,count),downPct,median:round(med,2),average:round(values.reduce((a,b)=>a+b,0)/Math.max(count,1),2),max:round(values.length?Math.max(...values):0,2),stage,tone,thresholds:[{label:"≥50%",count:ge50,pct:pct(ge50,count)},{label:"≥30%",count:ge30,pct:pct(ge30,count)},{label:"≥20%",count:ge20,pct:pct(ge20,count)},{label:"≥10%",count:ge10,pct:pct(ge10,count)},{label:"上涨",count:pos,pct:pct(pos,count)},{label:"下跌",count:neg,pct:pct(neg,count)}],buckets:[{key:"ge50",label:"≥50%",count:ge50,pct:pct(ge50,count),tone:"hot"},{key:"30to50",label:"30%—50%",count:ge30-ge50,pct:pct(ge30-ge50,count),tone:"strong"},{key:"20to30",label:"20%—30%",count:ge20-ge30,pct:pct(ge20-ge30,count),tone:"warm"},{key:"10to20",label:"10%—20%",count:ge10-ge20,pct:pct(ge10-ge20,count),tone:"calm"},{key:"0to10",label:"0%—10%",count:pos-ge10,pct:pct(pos-ge10,count),tone:"cool"},{key:"down",label:"下跌",count:neg,pct:downPct,tone:"down"}],stockMoves:moves}}
function makeReport({date,weekday,session,indices,pool,down,broken,turnover,groups,items,dashboard}){const up=indices.reduce((s,x)=>s+x.up,0),downCount=indices.reduce((s,x)=>s+x.down,0),flat=indices.reduce((s,x)=>s+x.flat,0),total=up+downCount+flat,upRatio=total?round(up/total*100,1):0,limitUps=pool.length,limitDowns=down.length,brokenRate=round(broken.length/Math.max(limitUps+broken.length,1)*100,1),avg=indices.length?indices.reduce((s,x)=>s+x.change,0)/indices.length:0;let verdict="震荡",stance="neutral",position="20%—40%";if(upRatio<35||limitDowns>=12){verdict="防守，等待情绪修复";stance="defensive";position="15%—30%"}else if(upRatio>62&&limitUps>=70){verdict="进攻";stance="attack";position="30%—50%"}else if(upRatio>50&&limitUps<40){verdict="高位分歧";stance="neutral";position="20%—35%"}const topNames=groups.slice(0,3).map(g=>g.name);const topStocks=items.slice(0,5).map(x=>({...x.source,industry:x.industry}));const summary=`${session==="midday"?"上午":"收盘"}上涨${up}家、下跌${downCount}家，涨停${limitUps}只、跌停${limitDowns}只，最高连板${pool.reduce((m,x)=>Math.max(m,Number(x.lbc)||0),0)}板。${verdict}，优先观察${topNames.join("、")||"局部强势方向"}的核心承接。`;const hotspots=groups.slice(0,3).map((g,i)=>({rank:String(i+1).padStart(2,"0"),name:g.name,tone:i===0?"strong":"medium",summary:`${g.name}方向涨停${g.count}只，连板${g.chain}只，是当前较强的板块之一。`,catalyst:"基于公开行情和涨停结构判断，消息面需另行核实。",risk:"高位分歧时后排容易先掉队。"}));const watchlist=topStocks.map(s=>({name:s.name,tickers:[s.name],trigger:"分时承接稳定且板块仍有助攻",invalidation:"放量跌破分时均线或板块核心转弱"}));const confidence=limitUps>=80&&upRatio>60?"中":limitUps<25||upRatio<35?"中低":"中";const report={id:date,date,weekday,title:session==="midday"?"A股盘中情报":"A股收盘情报",session,asOf:session==="midday"?"11:40":"16:00",verdict,stance,summary,indices:indices.map(x=>({name:x.name,value:x.value,change:x.change})),metrics:[{label:"两市成交额",value:money(turnover.current),note:`约为近20日均值的${turnover.ratio}倍`},{label:"涨跌家数",value:`${up} / ${downCount}`,note:`另有${flat}家平盘`},{label:"涨停 / 跌停",value:`${limitUps} / ${limitDowns}`,note:"东方财富涨停池与跌停池口径"},{label:"炸板率",value:`约${brokenRate}%`,note:`${broken.length}家炸板`},{label:"最高连板",value:`${pool.reduce((m,x)=>Math.max(m,Number(x.lbc)||0),0)}板`,note:"按涨停池口径"},{label:"连板 / 首板",value:`${pool.filter(x=>Number(x.lbc)>=2).length} / ${pool.filter(x=>Number(x.lbc)<=1).length}`,note:"连板数量优先排序"}],hotspots,weakness:[{name:"高位后排",text:"指数和涨停结构转弱时，第一批掉队的通常是缺少成交额和辨识度的跟风股。"},{name:"炸板股",text:`当前炸板${broken.length}家，追高容错率下降。`},{name:"财务异常股",text:"已从涨停梯队和突破统计中剔除。"}],watchlist,institutions:"云端规则报告仅使用公开行情，不推断未公开机构行为。",hotMoney:`连板高度${pool.reduce((m,x)=>Math.max(m,Number(x.lbc)||0),0)}板，资金偏好${topNames[0]||"局部强势方向"}。`,risks:["数据来自公开接口，接口异常时可能延迟","高标分歧时波动放大","本报告为规则化情景判断，不构成投资建议"],sources:[{label:"东方财富 · 上证指数",url:"https://quote.eastmoney.com/zs000001.html"},{label:"东方财富 · 涨停板行情",url:"https://quote.eastmoney.com/center/gridlist.html#limit_up_pool"},{label:"腾讯证券 · 个股K线",url:"https://gu.qq.com/"}],nextSessionDate:"下个交易日",outlook:{model:"四度轮动 · 云端版",summary:`${verdict}。重点看${topNames.join("、")||"强势方向"}的核心能否承接；若涨停数量继续下降，降低仓位。`,confidence,positionAdvice:position,riskLevel:upRatio<35?"高":"中高",probabilities:[{label:"强势延续",weight:upRatio>55?40:25,tone:"attack"},{label:"震荡分化",weight:40,tone:"neutral"},{label:"继续退潮",weight:upRatio<45?25:15,tone:"risk"},{label:"全面转强",weight:5,tone:"attack"}],sectors:groups.slice(0,3).map((g,i)=>({name:g.name,score:Math.max(50,80-i*6),tone:i===0?"strong":"medium",view:i===0?"第一观察":"分支观察",action:"只看核心和成交额靠前个股",risk:"高位分歧风险",factors:{strength:75-i*5,volume:70-i*3,structure:68-i*4,catalyst:66,safety:45}})),stocks:topStocks.map((s,i)=>({name:s.name,code:s.code,sector:s.industry,score:80-i*4,priority:i===0?"第一观察":`第${i+1}观察`,setup:s.boardCountText,trigger:"开盘或午后承接稳定，板块继续有助攻",invalidation:"放量跌破分时均线或板块核心转弱",risk:"高位情绪股波动大",factors:{sector:75-i*3,momentum:80-i*4,volume:66,catalyst:68,riskControl:40}})),scenarios:[{name:"强势延续",condition:"核心封板稳定且涨停数量增加",plan:"只做核心，不追后排"},{name:"震荡分化",condition:"指数横盘但涨停数量减少",plan:"降低仓位，等待收盘确认"},{name:"继续退潮",condition:"高标开板、跌停增加",plan:"防守，暂停接力"}],checklist:["看核心高标是否开板","看涨停数量是否回升","看成交额是否继续放大","看跌停和炸板是否增加","看热点板块是否仍有涨停助攻"],scorecard:{sampleSize:0,hitRate:null,avgNextDayReturn:null,note:"云端首版样本不足，不展示胜率。"},disclaimer:"云端规则报告仅用于行情复盘，不构成投资建议。"}};return report}

function encryptPayload(payload){const publicKey=fs.readFileSync(PUBLIC_KEY_FILE,"utf8");const aesKey=crypto.randomBytes(32),iv=crypto.randomBytes(12);const cipher=crypto.createCipheriv("aes-256-gcm",aesKey,iv);const encrypted=Buffer.concat([cipher.update(JSON.stringify(payload),"utf8"),cipher.final()]);const tag=cipher.getAuthTag();const encryptedKey=crypto.publicEncrypt({key:publicKey,padding:crypto.constants.RSA_PKCS1_OAEP_PADDING,oaepHash:"sha256"},aesKey);const fp=crypto.createHash("sha256").update(publicKey).digest("hex").slice(0,24);return{version:2,scheme:"RSA-OAEP-256+A256GCM",publicKeyFingerprint:fp,encryptedKey:encryptedKey.toString("base64"),iv:iv.toString("base64"),ciphertext:Buffer.concat([encrypted,tag]).toString("base64"),createdAt:new Date().toISOString(),summary:{reportCount:payload.reports.length,latestReport:payload.reports[0]?.date||"",limitupDate:payload.limitupMap.date||"",limitupItems:payload.limitupMap.items?.length||0}}}
function patchIndex(envelope){const html=fs.readFileSync(INDEX_FILE,"utf8");const replacement=`<script type="application/json" id="ashare-encrypted-data">${JSON.stringify(envelope)}</script>`;const next=html.replace(/<script type="application\/json" id="ashare-encrypted-data">[\s\S]*?<\/script>/,()=>replacement);if(next===html)throw new Error("encrypted data block not found");fs.writeFileSync(INDEX_FILE,next,"utf8")}

(async()=>{
  const now=chinaParts(); if(["Sat","Sun"].includes(now.weekday)){console.log("weekend; skip");return}
  const session=now.hour<15?"midday":"close";
  try { const existing=JSON.parse(fs.readFileSync(REPORTS_FILE,"utf8")).reports?.[0]; if(existing?.id===now.date&&existing?.session===session){console.log(`already refreshed ${session}; skip`);return;} } catch {}
  const indices=await fetchIndexSnapshot(); if(!indices.length||!indices[0].value){console.log("no quote; skip");return}
  const [poolData,downData,brokenData]=await Promise.all([fetchPool("up",now.rawDate),fetchPool("down",now.rawDate),fetchPool("broken",now.rawDate)]);
  if(poolData.qdate!==now.rawDate){console.log(`not trading date qdate=${poolData.qdate}; skip`);return}
  const turnover=await fetchTurnover(indices,now.date);
  const pool=poolData.rows.filter(x=>!isExcludedCode(x.c)&&!isStName(x.n));
  const allCodes=[...new Set(pool.map(x=>String(x.c)))];
  const financialMap=await fetchFinancials(allCodes);
  const excluded=[];const retained=[];for(const x of pool){const check=financialCheck(String(x.c),String(x.n),financialMap);if(check.ok)retained.push(x);else excluded.push({code:String(x.c),name:String(x.n),boardCount:Number(x.lbc)||1,boardCountText:boardText(x.lbc),industry:String(x.hybk||""),reason:check.reason,reportType:"",netProfit:null,netProfitYoY:null,roe:null})}
  const previousMap=fs.existsSync(MAP_FILE)?JSON.parse(fs.readFileSync(MAP_FILE,"utf8")):null;
  const industryRows=await fetchBoardRows("m:90+t:2");const conceptRows=await fetchBoardRows("m:90+t:3");
  const industryFor=(name)=>industryRows.find(r=>String(r.f14)===String(name))||industryRows.find(r=>String(r.f14).startsWith(String(name))||String(name).startsWith(String(r.f14)));
  const groupMap=new Map();for(const x of retained){const name=String(x.hybk||"未分类");if(!groupMap.has(name))groupMap.set(name,[]);groupMap.get(name).push(x)}const groups=[...groupMap.entries()].map(([name,rows])=>({name,count:rows.length,chain:rows.filter(x=>Number(x.lbc)>=2).length,amount:rows.reduce((s,x)=>s+Number(x.amount||0),0)})).sort((a,b)=>b.count-a.count||b.chain-a.chain||b.amount-a.amount);
  console.log(`board rows industry=${industryRows.length} concept=${conceptRows.length} groups=${groups.length}`);
  const hotBoards=[];for(const g of groups.slice(0,8)){let row=industryFor(g.name);if(!row)row=await resolveBoard(g.name);if(row)hotBoards.push({...g,row});}
  const pseudo=/昨日|最近|东方财富|热股|融资|沪股通|深股通|机构|基金|QFII|社保|预盈|预亏|破净|低价|百元|微盘|小盘|中盘|大盘|MSCI|富时|标准普尔|转债|AH|AB|B股|高送转|次新|题材股|央企|国企|中字头/;
  let hotConcepts=conceptRows.filter(r=>!isStName(r.f14)&&!pseudo.test(String(r.f14))&&Number(r.f3)>0).slice(0,5).map(r=>({name:String(r.f14),row:r,count:0,chain:0,amount:Number(r.f6)||0}));
  if(!hotConcepts.length&&previousMap?.dashboard?.concepts?.length){hotConcepts=previousMap.dashboard.concepts.slice(0,5).map(x=>({name:String(x.name),row:{f12:String(x.code),f14:String(x.name),f3:Number(x.change)||0,f6:Number(x.amount)||0},count:Number(x.limitUps)||0,chain:Number(x.chain)||0,amount:Number(x.amount)||0}));}
  console.log(`hot boards=${hotBoards.length} hot concepts=${hotConcepts.length}`);
  const sectorDefs=[...hotBoards.map(g=>({type:"industry",name:g.name,code:g.row.f12,change:Number(g.row.f3)||0,limitUps:g.count,chain:g.chain})),...hotConcepts.map(g=>({type:"concept",name:g.name,code:g.row.f12,change:Number(g.row.f3)||0,limitUps:0,chain:0}))];
  const constituentsByCode=new Map();for(const s of sectorDefs){let rows=[];try{rows=await fetchConstituents(String(s.code))}catch{rows=[]}constituentsByCode.set(String(s.code),rows);console.log(`constituents ${s.type} ${s.name}=${rows.length}`);}
  const allSectorCodes=[...new Set([...constituentsByCode.values()].flat().filter(r=>!isExcludedCode(r.f12)&&!isStName(r.f14)).map(r=>String(r.f12)))];const sectorFinancial=await fetchFinancials(allSectorCodes);
  await mapLimit(allSectorCodes,8,async code=>{try{await fetchKline(code)}catch{}});
  const sectors=await Promise.all(sectorDefs.map(async s=>{let rawRows=constituentsByCode.get(String(s.code))||[];let rows=rawRows.map(r=>({code:String(r.f12),name:String(r.f14),change:Number(r.f3)||0,amount:Number(r.f6)||0}));if(!rows.length&&s.type==="industry"){rows=retained.filter(x=>String(x.hybk||"")===s.name).map(x=>({code:String(x.c),name:String(x.n),change:Number(x.zdp)||0,amount:Number(x.amount)||0}));rawRows=rows;}const stats=await breakoutStats(rows,sectorFinancial);return{...s,valid:rows.filter(r=>financialCheck(r.code,r.name,sectorFinancial).ok).length,total:rows.length,breakoutStats:stats}}));
  const byCode=new Map();for(const s of sectors)for(const m of s.breakoutStats.stockMoves)byCode.set(m.code,m);
  const conceptMap=new Map();await mapLimit([...new Set(retained.map(x=>String(x.c)))],15,async code=>{const info=await fetchStockInfo(code);conceptMap.set(code,info)});
  const items=[];for(const src of retained){const industry=String(src.hybk||"");const boardRow=industryFor(industry);const same=retained.filter(x=>String(x.hybk||"")===industry).sort((a,b)=>Number(a.fbt)-Number(b.fbt)||Number(b.amount)-Number(a.amount));const posts=same.slice(0,10).map((x,i)=>({code:String(x.c),name:String(x.n),price:round(Number(x.p)/1000,2),change:round(x.zdp,2),amount:Number(x.amount)||0,turnover:Number(x.hs)||0,marketCap:0,floatMarketCap:Number(x.ltsz)||0,mainFlow:0,limitTime:timeFromFbt(x.fbt),limitTimeValue:Number(x.fbt),isLimitUp:true,role:String(x.c)===String(src.c)?"涨停源":"涨停",rank:i+1}));const info=conceptMap.get(String(src.c))||{concepts:[]};const concepts=info.concepts.length?info.concepts:[industry];items.push({time:timeFromFbt(src.fbt),timeValue:Number(src.fbt),source:{code:String(src.c),name:String(src.n),price:round(Number(src.p)/1000,2),change:round(src.zdp,2),amount:Number(src.amount)||0,turnover:Number(src.hs)||0,floatMarketCap:Number(src.ltsz)||0,boardCount:Number(src.lbc)||1,boardCountText:boardText(src.lbc),sourceInTop8:true,sourceInList:true},board:{code:boardRow?String(boardRow.f12):"",name:boardRow?String(boardRow.f14):industry,type:"industry",change:boardRow?Number(boardRow.f3)||0:0},industry,concepts,primaryConcept:concepts[0]||industry,posts})}
  items.sort((a,b)=>b.source.boardCount-a.source.boardCount||a.timeValue-b.timeValue);const map={date:now.rawDate,generatedAt:new Date().toISOString(),totalLimitUp:poolData.rows.length,chainCount:poolData.rows.filter(x=>Number(x.lbc)>=2).length,firstBoardCount:poolData.rows.filter(x=>Number(x.lbc)<=1).length,exported:items.length,excludedCount:excluded.length,filteredChainCount:items.filter(x=>x.source.boardCount>=2).length,filteredFirstCount:items.filter(x=>x.source.boardCount<=1).length,filter:"exclude-ST-loss-severe-decline-BSE",methodology:"每只股票独立识别20日新高突破；涨停梯队保留首板与连板并排除北交所、ST和财务异常。",excluded,items,dashboard:null};
  const up=indices.reduce((s,x)=>s+x.up,0),down=indices.reduce((s,x)=>s+x.down,0),flat=indices.reduce((s,x)=>s+x.flat,0),total=up+down+flat,upRatio=total?round(up/total*100,1):0,limitDowns=downData.rows.length,broken=brokenData.rows.length;const top3=groups.slice(0,3).reduce((s,g)=>s+g.count,0),concentration=items.length?top3/Math.max(items.length,1):0;const trend=clamp(50+indices.reduce((s,x)=>s+x.change,0)/indices.length*10),volume=clamp(50+(turnover.ratio-1)*70),emotion=clamp(25+upRatio*0.45+Math.min(items.length/180,1)*20+(limitDowns===0?8:0)+Math.max(-15,Math.min(8,-broken/Math.max(items.length+broken,1)*20))),rotation=clamp(40+(1-concentration)*45);const composite=Math.round(trend*.3+volume*.2+emotion*.3+rotation*.2);let state="震荡分化",tone="neutral";if(upRatio<35||limitDowns>=12){state="退潮";tone="risk"}else if(upRatio>62&&items.length>=60){state="主升扩散";tone="attack"}else if(items.length<35&&upRatio<50){state="高潮后退潮";tone="risk"}
  const weekdayMap={Mon:"周一",Tue:"周二",Wed:"周三",Thu:"周四",Fri:"周五",Sat:"周六",Sun:"周日"};
  const report=makeReport({date:now.date,weekday:weekdayMap[now.weekday]||now.weekday,session,indices,pool:retained,down:downData.rows,broken:brokenData.rows,turnover,groups,items,dashboard:null});const previous=(JSON.parse(fs.readFileSync(REPORTS_FILE,"utf8")).reports||[]).find(r=>r.id!==now.date);const prevLimit=(()=>{const m=previous?.metrics?.find(x=>x.label==="涨停 / 跌停");const mm=String(m?.value||"").match(/(\d+)/);return mm?Number(mm[1]):null})();const limitDelta=prevLimit===null?0:items.length-prevLimit;map.dashboard={generatedAt:new Date().toISOString(),asOf:session==="midday"?"11:40":"16:00",session,state,tone,headline:`${state}：${groups[0]?.name||"当前主线"}相对较强，但需观察突破股是否继续增加`,composite,dimensions:[{key:"trend",label:"趋势度",score:Math.round(trend),value:`${indices.reduce((s,x)=>s+x.change,0)/indices.length>=0?"+":""}${round(indices.reduce((s,x)=>s+x.change,0)/indices.length,2)}%`,detail:"四大指数平均涨跌"},{key:"volume",label:"量能度",score:Math.round(volume),value:`${turnover.ratio}倍`,detail:"成交额相对20日均值"},{key:"emotion",label:"情绪度",score:Math.round(emotion),value:`${items.length} 涨停`,detail:`跌停 ${limitDowns} · 炸板 ${broken}`},{key:"rotation",label:"轮动度",score:Math.round(rotation),value:`${Math.round((1-concentration)*100)}%`,detail:"非前三板块涨停占比"}],market:{date:now.date,verdict:report.verdict,confidence:report.outlook.confidence,positionAdvice:report.outlook.positionAdvice,riskLevel:report.outlook.riskLevel,upCount:up,downCount:down,flatCount:flat,upRatio,limitUps:items.length,limitDowns,brokenRate:round(broken/Math.max(items.length+broken,1)*100,1),chainCount:poolData.rows.filter(x=>Number(x.lbc)>=2).length,firstBoardCount:poolData.rows.filter(x=>Number(x.lbc)<=1).length,chainRatio:pct(poolData.rows.filter(x=>Number(x.lbc)>=2).length,poolData.rows.length),maxBoard:poolData.rows.reduce((m,x)=>Math.max(m,Number(x.lbc)||0),0),previousLimitUps:prevLimit,limitDelta,limitDeltaPct:prevLimit?round(limitDelta/prevLimit*100,1):0,turnoverRatio:turnover.ratio},moneyEffect:[],history:[...((JSON.parse(fs.readFileSync(REPORTS_FILE,"utf8")).reports||[]).filter(r=>r.id!==report.id).slice(0,11).reverse()),report].map(r=>({date:r.date,limitUps:Number(String(r.metrics?.find(m=>m.label==="涨停 / 跌停")?.value||"0").match(/\d+/)?.[0]||0),verdict:r.verdict,stance:r.stance})),industries:sectors.filter(s=>s.type==="industry"),concepts:sectors.filter(s=>s.type==="concept"),judgment:{summary:report.outlook.summary,keyPoint:report.outlook.checklist[0],mainRisk:report.risks[0],disclaimer:report.outlook.disclaimer}};
  const db=JSON.parse(fs.readFileSync(REPORTS_FILE,"utf8"));db.updatedAt=new Date().toISOString();db.reports=[report,...(db.reports||[]).filter(r=>r.id!==report.id)].sort((a,b)=>String(b.date).localeCompare(String(a.date))).slice(0,40);fs.writeFileSync(REPORTS_FILE,JSON.stringify(db,null,2)+"\n","utf8");fs.writeFileSync(MAP_FILE,JSON.stringify(map,null,2)+"\n","utf8");const envelope=encryptPayload({reportsUpdatedAt:db.updatedAt,reports:db.reports,limitupMap:map});fs.writeFileSync(path.join(ROOT,"data.enc.json"),JSON.stringify(envelope,null,2)+"\n","utf8");patchIndex(envelope);console.log(JSON.stringify({ok:true,session,report:report.id,limitup:map.date,items:items.length,state,sectors:sectors.length,breakouts:sectors.reduce((s,x)=>s+x.breakoutStats.breakoutCount,0),envelope:envelope.summary},null,2));
})().catch((e)=>{console.error(e);process.exit(1)});