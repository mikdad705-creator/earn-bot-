const express=require('express'),crypto=require('crypto'),fs=require('fs');
const {beginCell}=require('@ton/core');
const {BOT_TOKEN,OWNER_WALLET,BOT_APP_URL,CHANNEL,YOUTUBE_URL,ADSGRAM_BLOCK_ID,TONCENTER_KEY,PORT=3000}=process.env;
if(!BOT_TOKEN||!/^[\w-]{48}$/.test(OWNER_WALLET||'')) throw Error('ضع BOT_TOKEN وعنوان محفظتك الصحيح OWNER_WALLET في ملف .env');
const DAY=864e5, DAILY=[5,10,20,50,60,65,70];
const METALS={bronze:{b:0,p:0},platinum:{b:15,p:.05},gold:{b:20,p:.1},diamond:{b:50,p:.2}};
let db={users:{},tasks:[],orders:{}};
if(fs.existsSync('db.json')) db=JSON.parse(fs.readFileSync('db.json'));
const save=()=>{fs.writeFileSync('db.tmp',JSON.stringify(db));fs.renameSync('db.tmp','db.json')};
const bonus=u=>Math.min(u.refs,20)*2+METALS[u.metal].b+(u.verified?10:0);
const rate=u=>200*(100+bonus(u))/100;
// يحتسب ما تم تعدينه قبل أي تغيير في السرعة
function settle(u){if(!u.start)return;const t=Math.min(Date.now(),u.start+DAY);if(t>u.since){u.acc+=rate(u)*(t-u.since)/DAY;u.since=t}}
function auth(initData){
  const p=new URLSearchParams(initData),hash=p.get('hash');p.delete('hash');
  const str=[...p].map(([k,v])=>k+'='+v).sort().join('\n');
  const key=crypto.createHmac('sha256','WebAppData').update(BOT_TOKEN).digest();
  if(crypto.createHmac('sha256',key).update(str).digest('hex')!==hash||Date.now()/1000-p.get('auth_date')>86400) throw Error('افتح التطبيق من تيليجرام');
  return {tg:JSON.parse(p.get('user')),ref:(p.get('start_param')||'').replace('ref_','')};
}
async function isMember(chat,id){
  const r=await (await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/getChatMember?chat_id=${encodeURIComponent(chat)}&user_id=${id}`)).json();
  return r.ok?['creator','administrator','member'].includes(r.result.status):null;
}
function view(u,id){
  db.tasks=db.tasks.filter(t=>Date.now()-t.at<2*DAY);
  const mined=u.start?u.acc+rate(u)*Math.max(0,Math.min(Date.now(),u.start+DAY)-u.since)/DAY:0;
  return {id,...u,mined,rate:rate(u),bonus:bonus(u),now:Date.now(),
    tasks:db.tasks.filter(t=>!u.done.includes(t.id)),
    link:`${BOT_APP_URL}?startapp=ref_${id}`,youtube:YOUTUBE_URL,channel:CHANNEL,block:ADSGRAM_BLOCK_ID};
}
const actions={
  me(){},
  withdraw(u){
    if(Date.now()<UNLOCK)throw Error('السحب مقفل حتى 1/3/2027');
    if(!canWithdraw(u))throw Error('السحب يتطلب محفظة مربوطة ورصيداً بقيمة 0.50$ بعد الإدراج');
    throw Error('طلبك مؤهل، وسيتم تفعيل التحويل قريباً');
  },
  start(u){if(u.start)throw Error('التعدين يعمل بالفعل');u.start=u.since=Date.now();u.acc=0},
  claim(u){if(!u.start||Date.now()<u.start+DAY)throw Error('لم تكتمل 24 ساعة بعد');settle(u);u.balance+=Math.round(u.acc);u.start=0},
  daily(u){
    const today=Math.floor(Date.now()/DAY);
    if(u.lastDay===today)throw Error('استلمت مكافأة اليوم');
    u.streak=u.lastDay===today-1?u.streak%7+1:1;u.lastDay=today;u.balance+=DAILY[u.streak-1];
  },
  ad(u){if(Date.now()-u.lastAd<30000)throw Error('انتظر قليلاً قبل الإعلان التالي');u.lastAd=Date.now();u.balance+=50},
  async task(u,id,{taskId}){
    const t=taskId==='tg'?{link:'https://t.me/'+CHANNEL.slice(1),reward:50}:taskId==='yt'?{reward:50}:db.tasks.find(x=>x.id===taskId&&Date.now()-x.at<2*DAY);
    if(!t)throw Error('المهمة غير متاحة');
    const name=t.link&&t.link.match(/t\.me\/(\w+)/)[1];
    // التحقق ممكن فقط إذا كان البوت مشرفاً في القناة (يوتيوب لا يمكن التحقق منه هنا)
    const ok=name?await isMember('@'+name,id):true;
    if(ok===false||(taskId==='tg'&&!ok))throw Error('اشترك في القناة أولاً');
    if(u.done.includes(taskId))throw Error('أنجزت هذه المهمة');
    u.done.push(taskId);u.balance+=t.reward||20;
  },
  order(u,id,{type,item,link}){
    let price=.05;
    if(type==='metal'){if(!METALS[item]||METALS[item].b<=METALS[u.metal].b)throw Error('اختر معدناً أعلى');price=METALS[item].p}
    else if(type==='verify'){if(u.verified)throw Error('حسابك موثق')}
    else if(type!=='task'||!/^https:\/\/t\.me\/\w{5,32}$/.test(link))throw Error('أدخل رابطاً مثل https://t.me/name');
    const oid='snt-'+crypto.randomBytes(8).toString('hex');
    db.orders[oid]={id,type,item,link,nano:Math.round(price*1e9)};
    return {pay:{address:OWNER_WALLET,amount:String(db.orders[oid].nano),payload:beginCell().storeUint(0,32).storeStringTail(oid).endCell().toBoc().toString('base64')}};
  },
  async check(u,id){
    const mine=()=>Object.entries(db.orders).filter(([,o])=>o.id===id&&!o.paid);
    if(!mine().length)return;
    const r=await (await fetch(`https://toncenter.com/api/v2/getTransactions?address=${OWNER_WALLET}&limit=100`,{headers:TONCENTER_KEY?{'X-API-Key':TONCENTER_KEY}:{}})).json();
    for(const [oid,o] of mine()){
      if(!r.result?.some(x=>x.in_msg?.message===oid&&Number(x.in_msg.value)>=o.nano))continue;
      o.paid=true;settle(u);
      if(o.type==='verify')u.verified=true;
      else if(o.type==='task')db.tasks.push({id:oid,link:o.link,at:Date.now()});
      else if(METALS[o.item].b>METALS[u.metal].b)u.metal=o.item;
    }
  }
};
// السحب: يبقى مغلقاً حتى الإدراج، وحده الأدنى 0.50$
const UNLOCK=Date.parse('2027-03-01T00:00:00Z');
const canWithdraw=u=>Date.now()>=UNLOCK&&process.env.LISTED==='true'&&!!u.wallet&&u.balance*Number(process.env.SNT_PRICE_USD||0)>=0.5;
const app=express();app.use(express.json());app.use(express.static('public'));
app.post('/api/:action',async(req,res)=>{
  try{
    const {tg,ref}=auth(req.body.initData),id=String(tg.id);
    let u=db.users[id];
    if(!u){
      u=db.users[id]={name:tg.first_name,balance:0,metal:'bronze',verified:false,refs:0,start:0,since:0,acc:0,streak:0,lastDay:0,lastAd:0,done:[],wallet:''};
      const r=ref!==id&&db.users[ref];if(r){settle(r);r.refs++}
    }
    const a=req.params.action;let extra;
    if(a==='wallet')u.wallet=String(req.body.wallet||'').slice(0,80);
    else if(Object.hasOwn(actions,a))extra=await actions[a](u,id,req.body);
    else throw Error('طلب غير معروف');
    save();res.json({...view(u,id),canWithdraw:canWithdraw(u),...extra});
  }catch(e){res.status(400).json({error:e.message})}
});
// يؤكد المدفوعات حتى لو أغلق المستخدم التطبيق
setInterval(async()=>{
  for(const id of new Set(Object.values(db.orders).filter(o=>!o.paid).map(o=>o.id))){
    try{await actions.check(db.users[id],id);save()}catch(e){console.error(e.message)}
    await new Promise(r=>setTimeout(r,1500));
  }
},60000);
app.listen(PORT,()=>console.log('Sonata على المنفذ',PORT));
