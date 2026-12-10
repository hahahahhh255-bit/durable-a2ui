const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {chromium} = require(process.env.DURABLE_PLAYWRIGHT);
const root = process.env.DURABLE_EVIDENCE_DIR;
if (!root || !process.env.DURABLE_PREVIOUS_RUN) throw new Error('Set DURABLE_EVIDENCE_DIR and DURABLE_PREVIOUS_RUN');
const base = 'http://127.0.0.1:5173';
const temporal = path.join(process.env.DURABLE_PREVIOUS_RUN,'toolchain','temporal','temporal.exe');
const run = 'G1';
const directory = path.join(root,'logs',run);
fs.mkdirSync(directory,{recursive:true});
fs.mkdirSync(path.join(root,'screenshots'),{recursive:true});
if (fs.existsSync(path.join(directory,'browser-events.jsonl'))) throw new Error('G1 evidence already exists; use a separate directory for another run');
const traceFile = path.join(root,'interaction_trace.jsonl');
const raw = path.join(directory,'browser-events.jsonl');
const browserEvents = [];
let browserSeq=0, workflowId, currentStep = null;
const iso = () => new Date().toISOString();
const append = (file, record) => fs.appendFileSync(file,JSON.stringify(record)+'\n','utf8');
function record(type, fields) {
  const row = {sequence:++browserSeq, utc:iso(), round:currentStep, type,...fields};
  browserEvents.push(row);
  append(raw,row);
  return row;
}
function safeParse(text) { try { return JSON.parse(text); } catch { return text; } }
const pause = ms => new Promise(resolve => setTimeout(resolve,ms));
const keys = ['createSurface','updateComponents','updateDataModel','deleteSurface'];
function readMessage(event) {
  if (!event.data || typeof event.data !== 'object') return undefined;
  const operation = keys.find(key => event.data[key]);
  return operation ? {sequence:event.sequence,id:event.eventId,utc:event.utc,operation,...event.data[operation]} : undefined;
}
function describeEvents(rows) {
  const ops = rows.filter(x=>x.type==='sse').map(readMessage).filter(Boolean);
  const trace = ops.filter(x=>x.operation==='updateDataModel' && x.path?.startsWith('/trace/'))
    .map(({sequence, utc, value})=>({sequence,utc,...value}));
  const surfaces=ops.map(x=>[x.operation,x.surfaceId]).filter(x=>x[1])
    .reduce((by,[op,surface])=>{
      (by[surface] ||= {});
      by[surface][op]=(by[surface][op]||0)+1;
      return by;
    },{});
  const changes = ops.filter(x=>x.operation==='updateComponents' && x.surfaceId==='cart-surface')
    .map(({sequence,utc,components})=>({sequence,utc,cart:components.filter(c=>c.text&&typeof c.text==='string').map(c=>c.text)}));
  return {surfaces,trace,cartCardChanges:changes};
}
function history(wf,name) {
  if (!wf) return;
  const res=spawnSync(temporal,['workflow','show','--address','127.0.0.1:7233','--workflow-id',wf,'--output','json'],{
    encoding:'utf8',windowsHide:true,timeout:15000,maxBuffer:40*1024*1024
  });
  if (res.stdout) fs.writeFileSync(path.join(directory,name+'.json'),res.stdout,'utf8');
  if (res.stderr) fs.writeFileSync(path.join(directory,name+'.stderr.log'),res.stderr,'utf8');
  record('temporal_history_export',{workflowId:wf,exitCode:res.status,error:res.error?.message});
}
async function main() {
  const browser=await chromium.launch({channel:'msedge',headless:true,args:['--disable-background-networking','--disable-component-update','--disable-sync','--no-first-run']});
  const ctx=await browser.newContext({viewport:{width:1520,height:1040},locale:'en-US',serviceWorkers:'block'});
  await ctx.route('**/*',async route=>{
    const target = new URL(route.request().url());
    if (['127.0.0.1','localhost'].includes(target.hostname)) return route.continue();
    record('non_loopback_request_blocked',{origin:target.origin});
    await route.abort();
  });
  const page=await ctx.newPage();
  page.on('console',m=>{
    if (['error','warning'].includes(m.type())) record('console',{level:m.type(),message:m.text().slice(0,800)});
  });
  page.on('pageerror',e=>record('page_error',{message:e.message}));
  page.on('request',req=>{
    const target=new URL(req.url());
    if (!target.pathname.startsWith('/api/concierge')) return;
    record('request',{method:req.method(),path:target.pathname,body:safeParse(req.postData()??'null')});
  });
  page.on('response',async res=>{
    const target=new URL(res.url());
    if (!target.pathname.startsWith('/api/concierge')) return;
    const method=res.request().method();
    record('response',{method,path:target.pathname,status:res.status()});
    if (method==='POST' && target.pathname==='/api/concierge' && res.ok()) {
      const payload=await res.json();
      workflowId=payload.workflow_id;
      record('workflow_start_response',{workflowId});
    }
  });
  const cdp=await ctx.newCDPSession(page);
  await cdp.send('Network.enable');
  cdp.on('Network.eventSourceMessageReceived',ev=>{
    record('sse',{nativeTimestamp:ev.timestamp,requestId:ev.requestId,eventName:ev.eventName,eventId:ev.eventId,data:safeParse(ev.data)});
  });
  const click = (name,opts={})=>()=>page.getByRole('button',{name,...opts}).first().click({timeout:9000});
  const text = (msg)=>async()=>{
    await page.locator('.chat-input').fill(msg,{timeout:8000});
    await page.getByRole('button',{name:'Send message'}).click({timeout:8000});
  };
  const usePrompt = (name)=>async()=>{
    await click(name,{exact:true})();
    await page.getByRole('button',{name:'Send message'}).click({timeout:8000});
  };
  const card = (needle)=>page.locator('.chat-a2ui-surface').filter({hasText:needle}).last();
  async function settle(start,expect,timeout=Number(process.env.DURABLE_CAPTURE_TURN_MS ?? 90000)) {
    const end=Date.now()+timeout;
    while(Date.now()<end) {
      const incoming=browserEvents.slice(start).filter(x=>x.type==='sse' && x.eventName==='message');
      const age=incoming.length ? Date.now()-Date.parse(incoming.at(-1).utc) : 0;
      const visible = expect ? await expect.isVisible().catch(()=>false) : true;
      const turnEnded = currentStep==='00' || incoming.some(x=>x.data?.updateDataModel?.value?.type==='turn_end');
      if (incoming.length>0 && age>=700 && visible && turnEnded) return {received:incoming.length};
      await pause(175);
    }
    return {timeout:true,expectVisible:expect ? await expect.isVisible().catch(()=>false) : null};
  }
  async function step(id,method,description,business,perform,expected,focus=null) {
    currentStep=id;
    const start=browserEvents.length;
    const initiated=iso();
    let clickError=null,settled=null;
    try {
      await perform();
      settled=await settle(start,expected);
    } catch (e) { clickError=e.message.split('\n').slice(0,5).join(' '); }
    if (focus) await focus.scrollIntoViewIfNeeded({timeout:1500}).catch(()=>{});
    const state = await page.evaluate(()=>{
      const text = e=>e?.innerText??'';
      return {prompts:[...document.querySelectorAll('.chat-a2ui-surface')].map(text),
        approval:text(document.querySelector('.approval-banner')),
        currentRole:text(document.querySelector('.active-agent')),
        visibleText:text(document.body), rendererErrors:[...document.querySelectorAll('[role=alert]')].map(text)};
    }).catch(e=>({captureError:e.message}));
    const shot='screenshots/'+run+'-'+id+'.png';
    let screenshotError=null;
    try { await page.screenshot({path:path.join(root,shot),timeout:10000,animations:'disabled'}); }
    catch(e){screenshotError=e.message;}
    const rows=browserEvents.slice(start);
    const observations=describeEvents(rows);
    const item={phase:run,round:id,workflowId,operation:description,method,business,initiatedUtc:initiated,observedUtc:iso(),
      eventSequence:[rows[0]?.sequence??null,rows.at(-1)?.sequence??null],
      ...observations,visible:state,settled,clickError,screenshot:screenshotError?null:shot,screenshotError,
      rawLog:'logs/'+run+'/browser-events.jsonl'};
    append(traceFile,item);
    process.stdout.write(JSON.stringify({phase:run,round:id,workflowId,description,settled,clickError,surfaces:observations.surfaces,
      trace:observations.trace.map(t=>t.event??t.type??t.event_type),approval:state.approval,cart:state.prompts?.find(p=>p.includes('Durable Server-Side Cart'))})+'\n');
    currentStep=null;
    return item;
  }
  try {
    await page.goto(base+'/ai-concierge',{waitUntil:'domcontentloaded',timeout:25000});
    await step('00','native-form','Start Chat','创建一个模拟餐饮会话',async()=>{
      await page.getByPlaceholder('Enter your name').fill('Sample Diner');
      await page.getByRole('button',{name:'Start Chat'}).click();
    }, page.locator('.chat-input'));
    if (!workflowId || !await page.locator('.chat-input').isEnabled()) throw new Error('Native Concierge session did not connect to stream');
    const menu = card('Durable Eats — Local & Campus Menu');
    const cart = card('Durable Server-Side Cart');
    const confirm = /Confirm Order/i;
    const selectPrice=price=>async()=>{
      const re=new RegExp('Add \\(\\$'+price.replace('.','\\.')+'\\)');
      await page.getByRole('button',{name:re}).first().click({timeout:9000});
    };
    const menuStep = await step('01','native-prompt','Show me the menu + Send','显示原生目录',usePrompt('Show me the menu'),null,menu);
    if (menuStep.clickError || menuStep.settled?.timeout) throw new Error('Menu turn did not finish');
    await step('02','native-text','What restaurants do you recommend?','请原生餐厅发现角色给出模拟推荐',text('What restaurants do you recommend?'),null);
    if (await menu.isVisible()) {
      await step('03','A2UI-button','Add ($11.50)','加入 1 份 Tacos al Pastor',selectPrice('11.50'),null,cart);
      await step('04','A2UI-button','Add ($4.50)','加入 1 杯 Horchata Artesanal',selectPrice('4.50'),null,cart);
    } else {
      await step('03','native-text','Add 1 Tacos al Pastor to my cart','菜单组件不可用时明确选择一份 Tacos',text('Add 1 Tacos al Pastor to my cart'),null,cart);
      await step('04','native-text','Add 1 Horchata Artesanal to my cart','明确选择一杯 Horchata',text('Add 1 Horchata Artesanal to my cart'),null,cart);
    }
    await step('05','native-text','Show cart','查看当前两件商品和总额',text('Show cart'),null,cart);
    await step('06','native-text','Remove Horchata Artesanal','移除饮品并保留 Tacos',text('Remove Horchata Artesanal'),null,cart);
    await step('07','native-text','Add 9 Tacos al Pastor','追加 9 份 Tacos',text('Add 9 Tacos al Pastor'),null,cart);
    const ap=page.locator('.approval-banner').filter({hasText:/Manager Approval Required/i});
    const cartText = await cart.innerText({timeout:2500}).catch(()=> '');
    if (!cartText.includes('Tacos al Pastor') || !cartText.includes('$115.00')) {
      throw new Error('Expected cart contents are not visible, stopping before confirmation');
    }
    if (await page.getByRole('button',{name:confirm}).first().isVisible()) {
      await step('08','A2UI-button','Confirm Order','确认已显示的 10 份 Tacos 和 $115.00',click(confirm),null,ap);
    } else {
      await step('08','native-text','Confirm my current cart of 10 Tacos al Pastor for $115.00.','明确确认所选餐品、份数与价格',text('Confirm my current cart of 10 Tacos al Pastor for $115.00.'),null,ap);
    }
    if (await ap.isVisible()) {
      const visibleTrack = page.getByText('Order is Live!', {exact:false}).first();
      await step('09','native-approval','Approve','同一浏览器执行原生审批操作',click(/^\s*Approve\s*$/i),null,visibleTrack);
    }
    const outcome = browserEvents.filter(x=>x.type==='sse').map(readMessage).filter(Boolean);
    const child=outcome.map(x=>x.surfaceId).find(x=>x?.startsWith('track-order-'))?.slice('track-'.length);
    history(workflowId,'concierge-temporal-history');
    if (child) history(child,'order-child-temporal-history');
    fs.writeFileSync(path.join(directory,'session.json'),JSON.stringify({phase:run,workflowId,childWorkflowId:child??null,sseMessages:outcome.length,finishedUtc:iso()},null,2));
  } catch(e) {
    record('run_error',{workflowId,error:e.message});
    await page.screenshot({path:path.join(root,'screenshots',run+'-error.png'),timeout:5000}).catch(()=>{});
    if (workflowId) history(workflowId,'concierge-temporal-history');
    throw e;
  } finally {
    await browser.close();
  }
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
