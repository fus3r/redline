// The shipped UI in jsdom. Layout measurements are stubs; Chromium exercises them separately.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const {webcrypto} = require('node:crypto');
const {test} = require('node:test');
const {freePort} = require('./browser.cjs');
const pkg = process.env.JSDOM || 'jsdom', {JSDOM} = require(pkg);
const root = path.dirname(require.resolve(pkg + '/package.json'));
const idl = ['lib/generated/idl','lib/jsdom/living/generated'].map(x => path.join(root,x)).find(x => fs.existsSync(path.join(x,'utils.js')));
const {implForWrapper} = require(path.join(idl,'utils.js'));
const {fireAnEvent} = require(path.join(root,'lib/jsdom/living/helpers/events.js'));
const read = f => fs.readFileSync(path.join(__dirname,'..',f),'utf8');
const delay = ms => new Promise(resolve => setTimeout(resolve,ms));
async function until(fn) {
  for (let i=0;i<60;i++) { const val = fn(); if (val) return val; await delay(12); }
  assert.fail('Timed out waiting for '+fn.toString().slice(0,100));
}
// jsdom's own UA-event constructor. Ordinary dispatchEvent remains untrusted in every test.
function gesture(w, target, type='click', extra={}) {
  const name = type==='keydown'?'KeyboardEvent':type==='beforeinput'?'InputEvent':'MouseEvent';
  fireAnEvent(type,implForWrapper(target),require(path.join(idl,name)),{bubbles:true,composed:true,cancelable:true,button:0,...extra});
}
/** What the browser does when the owner types or pastes `text` over everything in a field. */
function fill(w, field, text) {
  gesture(w,field,'pointerup');
  field.setSelectionRange(0,field.value.length);
  gesture(w,field,'beforeinput',{inputType:'insertText',data:text});
  field.value=text;
  fireAnEvent('input',implForWrapper(field),require(path.join(idl,'InputEvent')),{bubbles:true,composed:true,inputType:'insertText',data:text});
}
const byText = (root, text, tag='button') => [...root.querySelectorAll(tag)].find(e=>e.textContent===text);
function memoryStorage() {
  const map = new Map();
  return {all:async()=>structuredClone(Object.fromEntries(map)),set:async(k,v)=>map.set(k,structuredClone(v)),remove:async k=>map.delete(k)};
}
function outbox(storage, deliver, overrides={}, notify) {
  const ctx=vm.createContext({crypto:webcrypto,Date,JSON,setTimeout,navigator:{},structuredClone,...overrides});
  vm.runInContext(read('extension/outbox.js'),ctx);
  return ctx.redlineOutbox(storage,deliver,notify);
}
test('device receipt precedes delivery and survives reopening; two revisions reach the helper in order',async()=>{
  const storage=memoryStorage(), page={origin:'http://localhost:9000',path:'/post'};
  // Force the tie that used to put the second UUID first after a restart.
  const ids=['ffffffff-ffff-4fff-8fff-ffffffffffff','00000000-0000-4000-8000-000000000000'];
  const tied={Date:{now:()=>12345},crypto:{randomUUID:()=>ids.shift()}};
  const first=outbox(storage,async()=>({offline:true}),tied);
  const saved=await first.call({...page,op:'save',kind:'edit',before:'Older.',after:'Newer.'});
  assert.equal(saved.change.device,true);
  await first.flush();
  const remote=[], second=outbox(storage,async msg=>{
    if(msg.op==='save') { remote.push(msg); return {change:{...msg,id:24,client:saved.change.id,state:'saved'}}; }
    return {sent:1};
  },tied);
  assert.equal((await second.call({...page,op:'local'})).changes[0].after,'Newer.');
  await second.call({...page,op:'save',kind:'edit',id:saved.change.id,before:'Older.',after:'Final.'});
  assert.equal((await second.call({...page,op:'send'})).sent,1);
  assert.deepEqual(remote.map(m=>m.after),['Newer.','Final.']);
  assert.equal((await second.call({...page,op:'outbox-export'})).items.length,0);
  assert.equal((await second.call({...page,op:'local'})).changes[0].after,'Final.');
});
test('unavailable device storage never produces a saved acknowledgement',async()=>{
  const box=outbox({...memoryStorage(),set:async()=>{throw Error('quota');}},()=>assert.fail('an uncommitted edit was sent'));
  assert.ok((await box.call({op:'save'})).refused);
});
test('a full page cache still releases a delivered edit and shows fresh helper state',async()=>{
  const storage=memoryStorage(), page={origin:'http://localhost:9000',path:'/post'};
  const set=storage.set;
  storage.set=async(key,value)=>{
    if(key.startsWith('rl-page-'))throw Error('quota');
    await set(key,value);
  };
  const remote={id:24,kind:'edit',after:'Revised.',state:'sent'};
  const box=outbox(storage,async m=>m.op==='save'?{change:remote}:{changes:[remote]});
  await box.call({...page,op:'save',before:'Older.',after:remote.after});
  await box.flush();
  assert.equal((await box.call({...page,op:'outbox-export'})).items.length,0);
  assert.equal((await box.call({...page,op:'poll'})).changes[0].id,24);
});
test('the choice made for a site holds while the helper is away or slow, and reaches it later',async()=>{
  const page={origin:'http://localhost:9000',path:'/post'};
  let up=false, policy='auto', slow;
  const box=outbox(memoryStorage(),async m=>{
    if(!up)return {offline:true};
    if(m.op==='policy'){policy=m.value;return {};}
    const answer={changes:[],policy};
    await slow;
    return answer;
  });
  await box.call({...page,op:'policy',value:'on'});
  assert.equal((await box.call({...page,op:'hello'})).policy,'on');
  up=true;
  assert.equal((await box.call({...page,op:'hello'})).policy,'on');
  assert.equal(policy,'on');
  let arrive; slow=new Promise(done=>{arrive=done;});
  const late=box.call({...page,op:'hello'});                    // its answer leaves before the next choice and arrives after it
  await box.call({...page,op:'policy',value:'off'});
  arrive();
  assert.equal((await late).policy,'off');
  for(const origin of ['http://localhost:9000','http://127.0.0.1:9000','http://[::1]:9000'])assert.equal((await box.call({origin,path:'/other',op:'local'})).policy,'off');
  assert.equal((await box.call({origin:'http://localhost:9001',path:'/',op:'local'})).policy,'auto');
  assert.equal(policy,'off');
  const next=outbox(memoryStorage(),async()=>({changes:[],policy:'off'}));      // another browser starts with the last choice
  assert.equal((await next.call({...page,op:'hello'})).policy,'off');
});
test('an answer that left before an edit was delivered does not take the edit off the page',async()=>{
  const page={origin:'http://localhost:9000',path:'/post'}, rows=[];
  let hold;
  const box=outbox(memoryStorage(),async m=>{
    if(m.op==='poll'){const answer={changes:rows.map(c=>({...c}))}; await hold; return answer;}       // slow on its way back
    if(m.op==='drop'){rows.splice(rows.findIndex(c=>c.id===m.id),1); return {};}
    const change={...m,id:rows.length+1,client:'local-'+m.token,state:'saved',updated:rows.length+1};
    rows.push(change); return {change};
  });
  let arrive; hold=new Promise(done=>{arrive=done;});
  const late=box.call({...page,op:'poll'});
  await box.call({...page,op:'save',kind:'edit',before:'Older.',after:'Newer.'});
  await box.flush(); arrive();
  assert.deepEqual((await late).changes.map(c=>[c.id,c.after]),[[1,'Newer.']]);
  hold=new Promise(done=>{arrive=done;});
  const second=box.call({...page,op:'poll'});
  await box.call({...page,op:'drop',id:1});
  await box.flush(); arrive();
  assert.deepEqual((await second).changes,[]);
  rows.push({id:1,after:'Newer.',state:'applied',updated:9});                    // the helper's own later word stands
  assert.equal((await box.call({...page,op:'poll'})).changes[0].state,'applied');
});
test('a wording that the helper already keeps as a new change is not there twice while the queue still has it',async()=>{
  const page={origin:'http://localhost:9000',path:'/post'};
  let answer;
  const box=outbox(memoryStorage(),m=>m.op==='save'?new Promise(done=>{answer=()=>done({change:{...m,id:6,replaces:5,state:'saved',updated:2}});}):
    {changes:[{id:6,replaces:5,kind:'edit',after:'Newer.',state:'saved',updated:2}]});
  await box.call({...page,op:'save',kind:'edit',id:5,before:'Old.',after:'Newer.'});
  assert.deepEqual(Array.from((await box.call({...page,op:'poll'})).changes,c=>c.id),[5]);
  answer(); await box.flush();
  assert.deepEqual(Array.from((await box.call({...page,op:'poll'})).changes,c=>c.id),[6]);
});
test('a passage that an edit leaves goes to the edit that takes its place',async t=>{
  const first={id:5,kind:'edit',state:'saved',before:'Where they hide',after:'Where they sleep',before_segs:[['Where they hide',[]]],after_segs:[['Where they sleep',[]]],updated:1};
  let rows=[first];
  const {w}=await editor(t,{transport:async()=>({changes:structuredClone(rows),policy:'on'})}), heading=()=>w.document.querySelector('main h2').textContent;
  await until(()=>heading()==='Where they sleep');
  const poll=()=>{w.document.dispatchEvent(new w.Event('visibilitychange')); return delay(40);};
  rows=[first,{...first,id:6,updated:2}]; await poll();
  rows=[{...first,id:6,updated:2}]; await poll();
  assert.equal(heading(),'Where they sleep');
});
test('a refused deletion leaves the queue, and neither it nor another project holds up Send',async()=>{
  const page={origin:'http://localhost:9000',path:'/post',folder:'/b'}, note={id:5,kind:'note',note:'Why?',state:'assigned',updated:1};
  const told=[], refusal={drop:'Cancel the run before deleting this note.',save:'This note has closed.'};
  const storage=memoryStorage(), ctx=vm.createContext({crypto:webcrypto,Date,JSON,setTimeout,navigator:{},structuredClone});
  vm.runInContext(read('extension/outbox.js'),ctx);
  const queue=ctx.redlineOutbox(storage,async m=>refusal[m.op]?{refused:refusal[m.op],invalid:true}:m.op==='send'?{sent:1}:{changes:[note]},(...where)=>told.push(where));
  await queue.call({...page,op:'poll'});
  await queue.call({...page,op:'drop',id:5});
  await queue.flush();
  assert.deepEqual(told,[[page.origin,page.path]]);              // the page asks again, and the note is still there
  assert.deepEqual(Array.from((await queue.call({...page,op:'poll'})).changes,c=>c.id),[5]);
  assert.equal((await queue.call({...page,op:'send'})).sent,1);
  await queue.call({...page,folder:'/a',op:'save',kind:'note',id:9,note:'Late'});
  await queue.flush();
  assert.equal((await queue.call({...page,op:'send'})).sent,1);
  assert.match((await queue.call({...page,folder:'/a',op:'send'})).refused,/^Review the waiting edits/);
});
test('what got no answer is sent again under the same name, and a newer wording goes on from it',async t=>{
  let mute=true;
  const {w,shadow,events}=await editor(t,{transport:async m=>m.op!=='save'?{changes:[],policy:'on'}:mute?undefined:{change:{...m,id:m.id??'local-'+m.token,state:'saved',device:true}}});
  const d=w.document, saves=()=>events.filter(m=>m.op==='save'), wait=async n=>{ for(let i=0;i<400&&saves().length<n;i++) await delay(12); assert.equal(saves().length,n); };
  const type=(el,text)=>{ gesture(w,el); const box=d.querySelector('[data-redline-active]');
    for(const key of text) { gesture(w,box,'keydown',{key}); gesture(w,box,'beforeinput',{data:key,inputType:'insertText'}); }
    gesture(w,box,'keydown',{key:'Enter'}); };
  gesture(w,byText(shadow,'Edit'));
  const heading=d.querySelector('main h2');
  type(heading,'!'); await wait(2);                              // the second is the page's own, three seconds later
  const [first,again]=saves();
  assert.deepEqual([again.token,again.id,again.after],[first.token,undefined,'Where they hide!']);
  type(heading,'?'); await wait(3);
  assert.notEqual(saves()[2].token,first.token);
  assert.deepEqual([saves()[2].id,saves()[2].after],['local-'+first.token,'Where they hide!?']);
  mute=false; await wait(4);
  assert.deepEqual([saves()[3].token,saves()[3].id],[saves()[2].token,'local-'+first.token]);
  await delay(40); type(heading,'.'); await wait(5);
  assert.deepEqual([saves()[4].id,saves()[4].after],['local-'+first.token,'Where they hide!?.']);
});
test('an edit that waits to be sent again is not lost with its page',async t=>{
  const {w,shadow,events}=await editor(t,{transport:async m=>m.op!=='save'?{changes:[],policy:'on'}:undefined}), d=w.document, saves=()=>events.filter(m=>m.op==='save');
  const stored=[]; w.chrome.storage={local:{set:async items=>{stored.push(...Object.values(items));}}};
  gesture(w,byText(shadow,'Edit')); gesture(w,d.querySelector('main h2'));
  const box=d.querySelector('[data-redline-active]');
  gesture(w,box,'keydown',{key:'!'}); gesture(w,box,'beforeinput',{data:'!',inputType:'insertText'}); gesture(w,box,'keydown',{key:'Enter'});
  await until(()=>saves().length===1); await delay(60);         // no answer: it is due again in three seconds
  w.dispatchEvent(new w.Event('beforeunload',{cancelable:true}));
  assert.deepEqual(stored.map(m=>[m.op,m.token,m.after]),[['save',saves()[0].token,'Where they hide!']]);
});
test('a note that got no answer is sent again under the same name',async t=>{
  let mute=true;
  const {w,shadow,events}=await editor(t,{transport:async m=>m.op!=='save'?{changes:[],policy:'on'}:mute?undefined:{change:{...m,id:m.id??'local-'+m.token,state:'saved',device:true}}});
  const saves=()=>events.filter(m=>m.op==='save'), press=async text=>{ gesture(w,byText(shadow,text)); await delay(40); };
  await press('Note'); gesture(w,w.document.querySelector('main h2')); await delay(20);
  const field=shadow.querySelector('textarea');
  fill(w,field,'Why?'); await press('Add note'); await press('Add note');
  fill(w,field,'Why here?'); mute=false; await press('Add note');
  const [a,b,c]=saves();
  assert.deepEqual([b.token,b.id,b.note],[a.token,undefined,'Why?']);
  assert.deepEqual([c.token===a.token,c.id,c.note],[false,'local-'+a.token,'Why here?']);
  assert.equal(shadow.querySelector('textarea'),null);
});
test('a page speaks for the project it was opened from, and Send names the changes that it shows',async t=>{
  const edit={id:7,kind:'edit',state:'saved',before:'Where they hide',after:'Where they sleep',before_segs:[['Where they hide',[]]],after_segs:[['Where they sleep',[]]],updated:1};
  const gone={id:8,kind:'edit',state:'saved',before:'Words of another site',after:'Other words',before_segs:[['Words of another site',[]]],after_segs:[['Other words',[]]],updated:1};
  const {w,shadow,events}=await editor(t,{transport:async m=>({changes:structuredClone([edit,gone]),policy:'on',...(m.op==='hello'&&{folder:'/a'}),...(m.op==='send'&&{sent:1})})});
  await until(()=>w.document.querySelector('main h2').textContent==='Where they sleep'&&events.some(m=>m.op==='hello'));
  await delay(40); w.document.dispatchEvent(new w.Event('visibilitychange')); await delay(40);
  gesture(w,byText(shadow,'Send')); await delay(40);
  assert.deepEqual(events.filter(m=>m.op==='poll').at(-1).folder,'/a');
  const sent=events.find(m=>m.op==='send');
  assert.deepEqual([sent.folder,Array.from(sent.placed)],['/a',[7]]);
});
test('a page whose project is found only after it was opened says hello again, and speaks for that project',async t=>{
  const edit={id:7,kind:'edit',state:'saved',before:'Where they hide',after:'Where they sleep',before_segs:[['Where they hide',[]]],after_segs:[['Where they sleep',[]]],updated:1};
  let known=false;
  const {w,events}=await editor(t,{transport:async m=>({changes:structuredClone([edit]),policy:'on',...(known&&{folder:'/a'})})});
  const beat=async()=>{ w.document.dispatchEvent(new w.Event('visibilitychange')); await delay(40); }, ops=()=>events.map(m=>m.op).filter(op=>['hello','poll'].includes(op));
  await until(()=>events.some(m=>m.op==='hello')); await delay(40); await beat();
  known=true; await beat(); await beat(); await beat();
  assert.deepEqual(ops(),['hello','poll','poll','hello','poll']);
  assert.deepEqual(events.filter(m=>m.op==='poll').map(m=>m.folder),[undefined,undefined,'/a']);
});
test('a passage drawn again elsewhere on the page shows its edit once the open block is left',async t=>{
  const edit={id:7,kind:'edit',state:'saved',before:'What to do',after:'What to try',before_segs:[['What to do',[]]],after_segs:[['What to try',[]]],updated:1};
  const {w,shadow}=await editor(t,{transport:async()=>({changes:structuredClone([edit]),policy:'on'})});
  const d=w.document, second=()=>d.querySelectorAll('main h2')[1];
  await until(()=>second().textContent==='What to try');
  gesture(w,byText(shadow,'Edit')); gesture(w,d.querySelector('main h2'));
  const fresh=d.createElement('h2'); fresh.textContent='What to do'; second().replaceWith(fresh);
  await delay(500);
  assert.equal(d.querySelectorAll('[data-redline-active]').length,1);
  assert.equal(fresh.textContent,'What to do');                  // never under the owner's hands
  gesture(w,d.querySelector('[data-redline-active]'),'keydown',{key:'Escape'});
  for(let i=0;i<60&&second().textContent!=='What to try';i++) await delay(12);
  assert.equal(second().textContent,'What to try');
});
test('a page written over in place gives redline its place back, and a script that insists does not stop the page',async t=>{
  const edit={id:7,kind:'edit',state:'saved',before:'What to do',after:'What to try',before_segs:[['What to do',[]]],after_segs:[['What to try',[]]],updated:1};
  const {w,shadow}=await editor(t,{transport:async()=>({changes:structuredClone([edit]),policy:'on'})});
  const d=w.document, root=d.documentElement, host=()=>d.querySelector('redline-ui'), second=()=>d.querySelectorAll('main h2')[1];
  await until(()=>second().textContent==='What to try');
  gesture(w,byText(shadow,'Edit'));
  host().remove(); root.removeAttribute('data-redline'); root.removeAttribute('data-redline-on'); second().firstChild.data='What to do';
  await delay(0);
  assert.ok(host()&&root.hasAttribute('data-redline')&&root.hasAttribute('data-redline-on'));
  for(let i=0;i<60&&second().textContent!=='What to try';i++) await delay(12);
  assert.equal(second().textContent,'What to try');
  let taken=0;
  new w.MutationObserver(()=>{ if(host()){taken++; host().remove();} for(const el of d.querySelectorAll('[contenteditable]')){taken++; el.removeAttribute('contenteditable');} }).observe(root,{childList:true,subtree:true,attributes:true});
  host().remove(); gesture(w,d.querySelector('main h2'));
  await delay(1500);
  assert.ok(taken<16,String(taken));
});
/** Click in a passage and type at its end, as the owner would. The block stays open. */
function typeIn(w, el, text) {
  if(el) gesture(w,el);                                         // or where the caret is
  const box=()=>w.document.querySelector('[data-redline-active]');
  for(const key of text) { gesture(w,box(),'keydown',{key}); gesture(w,box(),'beforeinput',{data:key,inputType:'insertText'}); }
  return box();
}
const press=(w,key,more)=>gesture(w,w.document.querySelector('[data-redline-active]')??w.document.body,'keydown',{key,...more});
const lines=rows=>`<main><h1>Ferries</h1><table><thead><tr><th>Line</th><th>Weekday</th><th>Weekend</th><th>Night</th></tr></thead><tbody>${rows.map(row=>`<tr><td>${row}</td><td>Yes</td><td>Yes</td><td>Yes</td></tr>`).join('')}</tbody></table></main>`;
const items=n=>`<main><h1>Ferries</h1><p>Where do they run?</p><ul>${'<li>Yes</li>'.repeat(n)}</ul></main>`;
const inside=html=>/<main>([^]*)<\/main>/.exec(html)[1];
const cell=(w,row,n)=>[...w.document.querySelectorAll('tr')].find(tr=>tr.cells[0].textContent===row).cells[n];
/** A helper that keeps what it is told, with the real one's answers. */
function keeper(rows=[]) {
  let id=rows.length;
  return async m=>{
    if(m.op==='save') { const old=rows.find(c=>c.id===m.id||m.id&&c.client===m.id), change={...m,id:old?.id??++id,client:old?.client??'local-'+m.token,state:'saved',updated:Date.now()};
      if(old) rows.splice(rows.indexOf(old),1,change); else rows.push(change); return {change:structuredClone(change)}; }
    if(m.op==='drop') { rows.splice(0,rows.length,...rows.filter(c=>c.id!==m.id&&c.client!==m.id)); return {}; }
    return {changes:structuredClone(rows),policy:'on'};
  };
}
test('words that are several times on the page stay where the owner opened them when the page is drawn again',async t=>{
  const rows=[], {w,shadow,events}=await editor(t,{html:lines(['Boats','Buses','Trains']),transport:keeper(rows)}), d=w.document;
  gesture(w,byText(shadow,'Edit')); typeIn(w,cell(w,'Buses',2),'!');
  d.querySelector('main').innerHTML=inside(lines(['Planes','Boats','Buses','Trains']));
  const box=await until(()=>d.querySelector('[data-redline-active]'));
  assert.equal(box,cell(w,'Buses',2));
  assert.equal(box.textContent,'Yes!');
  press(w,'?'); gesture(w,box,'beforeinput',{data:'?',inputType:'insertText'}); press(w,'Enter');
  await until(()=>rows.length&&!d.querySelector('[data-redline-active]'));
  assert.deepEqual([rows.length,rows[0].after,rows[0].block.row,rows[0].block.column],[1,'Yes!?','Buses','Weekend']);
  assert.equal(d.querySelector('tbody').textContent,'PlanesYesYesYesBoatsYesYesYesBusesYesYes!?YesTrainsYesYesYes');
  // the site is loaded again with yet another line, and with the edit
  const again=await editor(t,{html:lines(['Trams','Planes','Boats','Buses','Trains']),transport:keeper(rows)});
  await until(()=>cell(again.w,'Buses',2).textContent==='Yes!?');
  assert.equal(again.w.document.querySelector('tbody').textContent.split('!?').length,2);
  assert.ok(events.every(m=>m.op!=='save'||m.block.row==='Buses'));
});
const sections=names=>`<main><h1>Ferries</h1>${names.map(name=>`<h2>${name}</h2><p>Ask at the desk.</p>`).join('')}</main>`;
const terms=names=>`<main><h1>Ferries</h1><dl>${names.map(name=>`<dt>${name}</dt><dd>Yes</dd>`).join('')}</dl></main>`;
const below=(w,name)=>[...w.document.querySelectorAll('h2,dt')].find(el=>el.textContent===name)?.nextElementSibling;
/** What dev servers do: the new page, or its words in the elements that are there. */
const redraws={anew:(d,html)=>{ d.querySelector('main').innerHTML=inside(html); },'in place':(d,html)=>{
  const next=new d.defaultView.DOMParser().parseFromString(html,'text/html').querySelector('main'), main=d.querySelector('main');
  const morph=(a,b)=>{ [...b.childNodes].forEach((node,i)=>{ const there=a.childNodes[i];
    if(!there) a.append(d.importNode(node,true)); else if(node.nodeType===3) { if(there.data!==node.data&&b.was!==node.data) there.data=node.data; } else morph(there,node); });
    while(a.childNodes.length>b.childNodes.length) a.lastChild.remove(); };
  morph(main,next);
}};
test('an edit goes with its row, its section or its term when they change places, and never to another one',async t=>{
  const kinds={rows:[lines,(w,name)=>[...w.document.querySelectorAll('tr')].find(tr=>tr.cells[0].textContent===name)?.cells[3]],sections:[sections,below],terms:[terms,below]};
  for(const [kind,[page,at]] of Object.entries(kinds)) for(const [how,redraw] of Object.entries(redraws)) for(const open of [true,false]) for(const names of [['Buses','Boats','Trains'],['Trains','Boats','Buses'],['Boats','Trains']]) {
    const rows=[], {w,shadow}=await editor(t,{html:page(['Boats','Buses','Trains']),transport:keeper(rows)}), d=w.document, what=[kind,how,open?'open':'saved',names.join()].join(' ');
    gesture(w,byText(shadow,'Edit')); const text=at(w,'Buses').textContent; typeIn(w,at(w,'Buses'),'!');
    if(!open) { press(w,'Enter'); await until(()=>rows.length); await delay(30); }
    redraw(d,page(names));
    const there=()=>names.map(name=>at(w,name)?.textContent), wanted=words=>names.map(name=>name==='Buses'?words:text), box=()=>d.querySelector('[data-redline-active]');
    for(let i=0;i<150&&!(there().join()===wanted(text+'!').join()&&(open&&names.includes('Buses')?box()===at(w,'Buses'):rows.length&&!box()));i++) await delay(10);
    assert.deepEqual([what,...there()],[what,...wanted(text+'!')]);
    if(open&&names.includes('Buses')) {
      assert.equal(box()===at(w,'Buses'),true,what);
      gesture(w,box(),'keydown',{key:'?'}); gesture(w,box(),'beforeinput',{data:'?',inputType:'insertText'}); press(w,'Enter');
      await until(()=>rows.length); await delay(30);
      assert.deepEqual([what,...there()],[what,...wanted(text+'!?')]);
    }
    assert.ok(!box(),what);
    const {before,after,block}=rows[0];
    assert.deepEqual([what,rows.length,before,after,kind==='sections'?block.heading:block.row],[what,1,text,text+(open&&names.includes('Buses')?'!?':'!'),'Buses']);
    w.close();
  }
});
test('what a dev server writes in the open block does not hide what the owner types there',async t=>{
  const page=text=>`<main><h1>Ferries</h1><p>${text}</p><p>Bring a coat.</p></main>`, first='Boats leave at six.';
  const over={...redraws,'over the words':(d,html)=>{ d.querySelector('p').firstChild.data=/<p>(.*?)<\/p>/.exec(html)[1]; },'over the passage':(d,html)=>{ d.querySelector('p').textContent=/<p>(.*?)<\/p>/.exec(html)[1]; }};
  for(const [how,redraw] of Object.entries(over)) for(const [what,saved,next] of [['the same words','',first],['the words just saved',' Daily.',first+' Daily.'],['a new word','','Boats always leave at six.']]) {
    const rows=[], {w,shadow}=await editor(t,{html:page(first),transport:keeper(rows)}), d=w.document, p=()=>d.querySelector('p'), box=()=>d.querySelector('[data-redline-active]'), name=how+', '+what;
    gesture(w,byText(shadow,'Edit'));
    if(saved) { typeIn(w,p(),saved); press(w,'s',{metaKey:true}); await until(()=>rows.length); await delay(30); }
    typeIn(w,p(),' Now.'); gesture(w,box(),'pointerup'); w.getSelection().collapse(box().firstChild,5); await delay(5);
    redraw(d,page(next));
    await until(()=>p().textContent===next+' Now.');              // without another key
    if(what!=='a new word') {
      assert.equal(box()===p(),true,name);
      gesture(w,box(),'keydown',{key:','}); gesture(w,box(),'beforeinput',{data:',',inputType:'insertText'}); press(w,'Enter');
      await until(()=>rows[0]?.after===next.replace('Boats','Boats,')+' Now.');
    }
    await until(()=>rows.length); assert.deepEqual([name,rows.length,rows[0].before,box()],[name,1,first,null]);
    w.close();
  }
  // a row more, and the cells take the words of the row before
  const {w,shadow}=await editor(t,{html:lines(['Boats','Buses']),transport:keeper()}), body=w.document.querySelector('tbody'), names=()=>[...body.rows].map(row=>row.cells[0].textContent).join();
  gesture(w,byText(shadow,'Edit')); typeIn(w,cell(w,'Buses',0),' now');
  body.append(body.rows[0].cloneNode(true)); ['Bikes','Boats','Buses'].forEach((name,i)=>{ body.rows[i].cells[0].textContent=name; });
  await until(()=>names()==='Bikes,Boats,Buses now');
  assert.equal(w.document.querySelector('[data-redline-active]'),body.rows[2].cells[0]);
});
test('a space or a new line typed just before the page is drawn again, or loaded again, stays in front of the next word',async t=>{
  const page='<main><h1>Ferries</h1><p>Bring water.</p></main>', key=(w,data,inputType='insertText')=>{ const box=w.document.querySelector('[data-redline-active]'); gesture(w,box,'keydown',{key:data??'Enter'}); gesture(w,box,'beforeinput',{data,inputType}); };
  const over=d=>{ d.querySelector('p').firstChild.data='Bring water.'; };
  for(const how of [...Object.keys(redraws),'over the words','a reload','a step back']) for(const [at,first,after] of [[12,' ','Bring water. Now'],[5,' ','Bring Now water.'],[12,null,'Bring water.\n\nNow']]) {
    const rows=[]; let kept; const keep=keeper(rows), transport=async m=>{ if(m.op==='keep-open') kept=m.value??undefined; return {...await keep(m),...(m.op==='local'&&{editing:true,open:structuredClone(kept)})}; };
    let {w}=await editor(t,{html:page,transport}); const d=()=>w.document, box=()=>d().querySelector('[data-redline-active]');
    await until(()=>d().documentElement.hasAttribute('data-redline-on')); gesture(w,d().querySelector('p')); gesture(w,box(),'pointerup'); w.getSelection().collapse(box().firstChild,at); await delay(5);
    if(first) key(w,first); else key(w,null,'insertParagraph');
    if(how==='a step back') { w.Date.now=()=>Date.now()+2000; key(w,'?'); press(w,'z',{metaKey:true}); }
    else if(how==='a reload') { w.dispatchEvent(new w.Event('beforeunload',{cancelable:true})); w.close(); ({w}=await editor(t,{html:page,transport})); }
    else { const old=box(); (redraws[how]??over)(d(),page); if(how!=='over the words') await until(()=>box()&&box()!==old||box()?.textContent.trim()!=='Bring water.'||how==='in place'); }
    await until(box); await delay(20); for(const letter of 'Now') key(w,letter);
    press(w,'Enter'); await until(()=>rows.at(-1)?.after===after);
    w.close();
  }
});
test('a card that is about to open as the page is drawn again does not look for its passage',async t=>{
  const rows=[], html=sections(['Boats','Buses']), {w,shadow}=await editor(t,{html,transport:keeper(rows)}), d=w.document, errors=[], cards=()=>shadow.querySelectorAll('.card').length;
  w.addEventListener('error',e=>{ errors.push(e.message); e.preventDefault(); });
  gesture(w,byText(shadow,'Edit')); typeIn(w,d.querySelector('h1'),'!'); press(w,'Enter'); await until(()=>rows.length); await delay(30);
  const bar=()=>shadow.querySelector('.bar[data-mark=saved]');
  gesture(w,bar()); redraws.anew(d,html); await delay(30);
  assert.deepEqual([errors,cards()],[[],0]);
  await until(()=>d.querySelector('h1').textContent==='Ferries!'); await delay(60);
  gesture(w,bar()); await until(cards);
  redraws.anew(d,html); w.dispatchEvent(new w.Event('resize')); await delay(30);
  assert.deepEqual(errors,[]);
});
test('an edit whose passage is gone stays off the similar ones, and goes on in a passage that an agent has changed',async t=>{
  const pier=(name,n=5)=>`${name} leave from pier ${n}.`;
  const pages={sections:list=>`<main><h1>Ferries</h1>${list.map(text=>`<h2>${text.split(' ')[0]}</h2><p>${text}</p>`).join('')}</main>`,
    list:list=>`<main><h1>Ferries</h1><ul>${list.map(text=>`<li>${text}</li>`).join('')}</ul></main>`,
    desks:list=>`<main><h1>Ferries</h1>${list.map(text=>`<h2>${text.split(' ')[0]}</h2><div>Ask at the desk.</div><p>${text}</p>`).join('')}</main>`};
  const [boats,buses,trains,trams]=['Boats','Buses','Trains','Trams'].map(name=>pier(name)), changed='Buses always leave from pier 5.';
  for(const [kind,page] of Object.entries(pages)) for(const [how,next,at] of [['its own is removed',[boats,trains,trams],-1],['the one after it too',[boats,trams],-1],['only the last is left',[trams],-1],
    ['its words are changed',[boats,changed,trains,trams],1],['and a neighbour is new',[boats,changed,pier('Bikes',7),trains],1]]) {
    const rows=[], {w,shadow}=await editor(t,{html:page([boats,buses,trains,trams]),transport:keeper(rows)}), d=w.document, texts=()=>[...d.querySelectorAll('p,li')].map(el=>el.textContent);
    gesture(w,byText(shadow,'Edit')); typeIn(w,d.querySelector('h1'),'!'); typeIn(w,[...d.querySelectorAll('p,li')][1],' Daily.'); press(w,'Enter'); await until(()=>rows.length===2); await delay(30);
    d.querySelector('main').innerHTML=inside(page(next));
    await until(()=>d.querySelector('h1').textContent==='Ferries!');                 // the page has been read again
    assert.deepEqual([kind,how,texts().join('|')],[kind,how,next.map((text,i)=>i===at?text+' Daily.':text).join('|')]);
    assert.deepEqual([rows.length,rows[1].before],[2,buses]);
    w.close();
  }
});
test('a click just after the page was drawn again opens the passage that is there now',async t=>{
  for(const another of [false,true]) {                         // with another passage open, or none
    const rows=[], {w,shadow}=await editor(t,{html:lines(['Boats','Buses','Trains']),transport:keeper(rows)}), d=w.document, name=n=>d.querySelectorAll('tbody tr')[n].cells[0];
    gesture(w,byText(shadow,'Edit')); typeIn(w,cell(w,'Trains',1),'!'); press(w,'Enter'); await until(()=>rows.length===1); await delay(30);
    if(another) { typeIn(w,d.querySelector('h1'),'!'); await delay(5); }
    name(0).textContent='Trains'; name(2).textContent='Boats';   // a framework writes the new order into the same rows
    await delay(5);
    typeIn(w,cell(w,'Boats',1),'?'); press(w,'Enter'); await until(()=>rows.length===(another?3:2)); await delay(500);
    assert.deepEqual(rows.filter(r=>r.before==='Yes').map(r=>[r.block.row,r.after]).sort(),[['Boats','Yes?'],['Trains','Yes!']]);
    assert.deepEqual([cell(w,'Trains',1).textContent,cell(w,'Boats',1).textContent],['Yes!','Yes?']);
    w.close();
  }
});
test('an edit is saved with the heading and the neighbours that the page has when it is made',async t=>{
  const rows=[], {w,shadow}=await editor(t,{html:sections(['Boats','Buses','Trains']),transport:keeper(rows)}), d=w.document, [,buses,trains]=d.querySelectorAll('h2');
  gesture(w,byText(shadow,'Edit'));
  buses.firstChild.data='Trains'; trains.firstChild.data='Buses';
  await delay(500);
  typeIn(w,d.querySelectorAll('p')[1],'!'); press(w,'Enter'); await until(()=>rows.length);
  const {heading,prev,next}=rows[0].block;
  assert.deepEqual([heading,prev,next],['Trains','Trains','Buses']);
});
test('a cell stays with its row when the site puts an equal one in its place',async t=>{
  const rows=[], html=lines(['Boats','Buses']).replace('<td>Yes','<td>No'), {w,shadow}=await editor(t,{html,transport:keeper(rows)});
  const row=cell(w,'Boats',0).parentNode, copy=row.cloneNode(true);
  gesture(w,byText(shadow,'Edit')); typeIn(w,row.cells[1],'!');
  row.cells[0].textContent='Planes'; row.after(copy); await delay(30);
  press(w,'Enter'); await until(()=>rows.length);
  assert.deepEqual([rows[0].block.row,row.cells[1].textContent,copy.cells[1].textContent],['Boats','No','No!']);
});
test('a row removed after Apply keeps what the owner was typing in it',async t=>{
  const before='Yes', after='Yes daily', block={tag:'td',row:'Buses',column:'Weekend',heading:'Ferries',same:9,nth:4,prev:'Yes',next:'Yes'};
  const rows=[{id:1,kind:'edit',before,after,before_segs:[[before,[]]],after_segs:[[after,[]]],block,updated:1,state:'applied',run:{id:7,provider:'owner',change_state:'applied'}}];
  const {w,shadow}=await editor(t,{html:lines(['Boats','Buses','Trains']),transport:keeper(rows)}), row=cell(w,'Buses',0).parentNode;
  await until(()=>row.cells[2].textContent===after);
  gesture(w,byText(shadow,'Edit')); typeIn(w,row.cells[2],'!');
  row.cells[0].textContent='Trains'; row.nextElementSibling.remove(); await delay(50);
  press(w,'Enter'); await until(()=>rows.length===2);
  assert.deepEqual([rows[1].block.row,rows[1].after],['Buses','Yes daily!']);
});
test('an edit is saved with what the site has written around it while it was open',async t=>{
  // the row has the owner's words already, and an agent's
  const html=lines(['Boats','Buses','Trains']).replace('<td>Buses</td><td>Yes</td><td>Yes</td>','<td>Buses</td><td>Yes</td><td>Sundays only</td>');
  const rows=[], {w,shadow}=await editor(t,{html,transport:keeper(rows)}), d=w.document, name=d.querySelectorAll('tbody tr')[1].cells[0];
  gesture(w,byText(shadow,'Edit')); typeIn(w,name,'!'); press(w,'Enter'); await until(()=>rows.length===1); await delay(30);
  typeIn(w,name.parentNode.cells[2],'?'); name.innerHTML='Buses! Daily'; await delay(5); press(w,'Enter'); await until(()=>rows.length===2);
  const {row,column,prev}=rows[1].block;
  assert.deepEqual([row,column,prev],['Buses! Daily','Weekend','Yes']);
});
test('words that are on their way to the helper stay on a page that is read again meanwhile',async t=>{
  const html=`<main>${sections(['Boats','Buses','Trains']).slice(6,-7).replace(/<p>/g,'<p>Daily.</p><p>')}</main>`;
  for(const [name,write] of [['the same elements',(p,text)=>{ p.innerHTML=text; }],['new ones',(p,text)=>{ const el=p.cloneNode(); el.textContent=text; p.replaceWith(el); }]]) {
    let answer=[];
    const rows=[], keep=keeper(rows), {w,shadow}=await editor(t,{html,transport:async m=>{ if(m.op==='save') await new Promise(done=>{ answer.push(done); }); return keep(m); }}), d=w.document, p=n=>d.querySelectorAll('p')[n];
    gesture(w,byText(shadow,'Edit')); typeIn(w,p(3),'!');
    write(p(2),'Daily, from pier 5.'); write(p(1),'Ask at the desk, please.'); await delay(5);      // an agent's words above, and in one of the equal passages
    press(w,'Enter'); await delay(5); typeIn(w,p(3),'?'); assert.equal(p(3).textContent,'Ask at the desk.!?',name);
    press(w,'Enter');
    for(let i=0;i<20;i++) { answer.forEach(done=>done()); answer=[]; await delay(20); }
    assert.deepEqual([name,...rows.map(c=>c.after)],[name,'Ask at the desk.!?']);
    w.close();
  }
});
test('what the site writes in an open block where nothing was typed is what the page shows',async t=>{
  for(const [now,first] of [['Boats','Trams Boats Buses Trains'],['Buses soon','Boats Buses soon Trains']]) {
    const rows=[], {w,shadow}=await editor(t,{html:lines(['Boats','Buses','Trains']),transport:keeper(rows)}), d=w.document, names=()=>[...d.querySelectorAll('tbody tr')].map(tr=>tr.cells[0].textContent).join(' ');
    gesture(w,byText(shadow,'Edit')); gesture(w,cell(w,'Buses',0)); await delay(5);
    const tr=cell(w,'Buses',0).parentNode;
    tr.cells[0].innerHTML=now;                                 // the row of another one, or an agent's words
    if(now==='Boats') { const last=tr.cloneNode(true); last.cells[0].innerHTML='Buses'; tr.after(last); tr.previousElementSibling.cells[0].innerHTML='Trams'; }
    await delay(30); gesture(w,d.querySelector('h1')); await delay(500);
    assert.equal(names(),first);
    assert.deepEqual(rows,[]);
    w.close();
  }
});
test('what the owner takes back in an open block stays so when an agent writes it meanwhile',async t=>{
  const rows=[], {w,shadow,events}=await editor(t,{html:sections(['Boats','Buses']),transport:keeper(rows)}), d=w.document, p=d.querySelector('p');
  gesture(w,byText(shadow,'Edit')); typeIn(w,p,'!'); press(w,'s',{metaKey:true}); await until(()=>rows.length===1); await delay(30);
  press(w,'z',{metaKey:true}); assert.equal(p.textContent,'Ask at the desk.');
  p.innerHTML='Ask at the desk.!'; await delay(5); press(w,'Enter');
  await until(()=>events.some(m=>m.op==='drop')); assert.deepEqual(rows,[]);
});
test('the caret stays where it is when the site writes the same words in the open block again',async t=>{
  for(const [name,write] of [['text',p=>{ p.textContent=p.textContent; }],['markup',p=>{ p.innerHTML='Ask at <em>the</em> desk.!'; }]]) for(const key of ['s',null]) {
    const {w,shadow}=await editor(t,{html:sections(['Boats']).replace('at the','at <em>the</em>'),transport:keeper()}), d=w.document, p=d.querySelector('p');
    gesture(w,byText(shadow,'Edit')); typeIn(w,p,'!'); await delay(5);
    write(p); await delay(5);
    if(key) { press(w,key,{metaKey:true}); await delay(5); }
    typeIn(w,null,'?');
    assert.deepEqual([name,key,p.textContent],[name,key,'Ask at the desk.!?']);
    w.close();
  }
});
test('a heading keeps its edit when its section changes places',async t=>{
  const page=names=>`<main><h1>Ferries</h1><table><tbody>${['Boats','Buses','Trains'].map(name=>`<tr><td>${name}</td><td>Yes</td></tr>`).join('')}</tbody></table>${names.map(name=>`<h2>${name}</h2><p>${name.replace('!','')} leave from pier 5.</p>`).join('')}</main>`;
  const rows=[], {w,shadow}=await editor(t,{html:page(['Boats','Buses','Trains']),transport:keeper(rows)}), d=w.document, texts=()=>[...d.querySelectorAll('td:first-child,h2')].map(el=>el.textContent).join(' ');
  gesture(w,byText(shadow,'Edit')); typeIn(w,d.querySelectorAll('h2')[1],'!'); typeIn(w,d.querySelector('h1'),'!'); press(w,'Enter'); await until(()=>rows.length===2); await delay(30);
  for(const names of [['Boats','Trains','Buses'],['Buses','Boats','Trains'],['Boats','Trains'],['Trains','Buses!','Boats']]) {
    d.querySelector('main').innerHTML=inside(page(names)); await until(()=>d.querySelector('h1').textContent==='Ferries!');
    assert.equal(texts(),'Boats Buses Trains '+names.join(' ').replace(/Buses!?/,'Buses!'));
  }
});
test('a row name keeps its edit when another row has its old neighbours',async t=>{
  const page=names=>lines(names).replace('</main>','<h2>Trains</h2></main>');
  const rows=[], {w,shadow}=await editor(t,{html:page(['Boats','Trains']),transport:keeper(rows)}), d=w.document;
  gesture(w,byText(shadow,'Edit')); typeIn(w,cell(w,'Trains',0),'!'); typeIn(w,d.querySelector('h1'),'!'); press(w,'Enter'); await until(()=>rows.length===2); await delay(30);
  d.querySelector('main').innerHTML=inside(page(['Trains','Boats'])); await until(()=>d.querySelector('h1').textContent==='Ferries!');
  assert.deepEqual([...d.querySelectorAll('td:first-child,h2')].map(el=>el.textContent),['Trains!','Boats','Trains']);
});
test('one of several equal passages keeps its edit when an agent has changed its words',async t=>{
  const rows=[], html=sections(['Boats','Buses','Trains']), {w,shadow}=await editor(t,{html,transport:keeper(rows)}), d=w.document, texts=()=>[...d.querySelectorAll('p')].map(el=>el.textContent).join('|');
  const second=now=>html.split('Ask at the desk.').map((part,i)=>part+(i===1?now:i<3?'Ask at the desk.':'')).join('');
  gesture(w,byText(shadow,'Edit')); typeIn(w,d.querySelectorAll('p')[1],' Daily.'); typeIn(w,d.querySelector('h1'),'!'); press(w,'Enter'); await until(()=>rows.length===2); await delay(30);
  for(const [now,expected] of [['Ask at the front desk.','Ask at the front desk. Daily.'],['Closed.','Closed.'],['Ask at the desk.','Ask at the desk. Daily.']]) {
    d.querySelector('main').innerHTML=inside(second(now)); await until(()=>d.querySelector('h1').textContent==='Ferries!');
    assert.equal(texts(),`Ask at the desk.|${expected}|Ask at the desk.`);
  }
});
test('an edit that an agent has written among equal passages is found there',async t=>{
  const page=(own,above='',after='Trains')=>`<main><h1>Ferries</h1>${[['Boats','','Ask at the desk.'],['Buses',above,own],[after,'','Ask at the desk.']].map(([name,first,last])=>`<h2>${name}</h2>${first}<p>${name} leave from pier 5.</p><p>${last}</p>`).join('')}</main>`;
  const rows=[], {w,shadow}=await editor(t,{html:page('Ask at the desk.'),transport:keeper(rows)}), d=w.document;
  gesture(w,byText(shadow,'Edit')); typeIn(w,d.querySelectorAll('p')[3],' Daily.'); typeIn(w,d.querySelector('h1'),'!'); press(w,'Enter'); await until(()=>rows.length===2); await delay(30);
  // with the same words once more in this section, and another heading below
  d.querySelector('main').innerHTML=inside(page('Ask at the desk. Daily.','<p>Ask at the desk.</p>','Trams')); await until(()=>d.querySelector('h1').textContent==='Ferries!');
  assert.deepEqual([...d.querySelectorAll('p')].map(el=>el.textContent).filter(text=>/^Ask/.test(text)),['Ask at the desk.','Ask at the desk.','Ask at the desk. Daily.','Ask at the desk.']);
});
test('an edit goes to its own place before an equal passage of its section',async t=>{
  const ask='Ask at the desk.', buses='Buses leave from pier 2.', coat='Bring a coat.', segs=text=>[[text,[]]];
  const page=list=>`<main><h1>Ferries</h1><h2>Boats</h2><p>Boats leave from pier 1.</p><p>${ask}</p><h2>Buses</h2>${list.map(text=>`<p>${text}</p>`).join('')}<h2>Trains</h2></main>`;
  for(const [name,state,before,after,around,list,expected=list] of [
    ['written with more','sent',ask,ask+' Daily.',{prev:'Buses',next:buses,same:2,nth:1},[ask+' Daily. And at night.',buses,ask]],
    ['and once on the page before','sent',coat,'Bring a warm coat.',{prev:buses,next:'Trains',same:1,nth:0},[coat,buses,'Bring a warm coat. And water.']],
    ['applied, below new ones','applied',ask,ask+' Daily.',{prev:buses,next:'Trains',same:2,nth:1},[buses,ask,ask,ask+' Daily.']],
    ['and the next heading changed','applied',ask,ask+' Daily.',{prev:buses,next:'Trams',same:2,nth:1},[buses,ask,ask,ask+' Daily.']],
    ['still waiting','saved',ask,ask+' Daily.',{prev:buses,next:'Trams',same:2,nth:1},[buses,ask,ask,ask]],
    ['both added words at the end','applied',coat,coat+' And water.',{prev:buses,next:'Trains',same:1,nth:0},[coat,buses,coat+' And water. And gloves.']],
    ['changed by an agent','sent',ask,ask+' Daily.',{prev:'Buses',next:buses,same:2,nth:1},['Ask at the counter.',buses,ask],['Ask at the counter. Daily.',buses,ask]],
  ]) {
    const block={tag:'p',heading:'Buses',index:5,...around}, rows=[{id:1,kind:'edit',state,updated:1,before,after,before_segs:segs(before),after_segs:segs(after),block}];
    const {w}=await editor(t,{html:page(list),rows}), texts=()=>[...w.document.querySelectorAll('p')].map(p=>p.textContent);
    await delay(60);
    assert.deepEqual([name,...texts()],[name,'Boats leave from pier 1.',ask,...expected]);
    w.close();
  }
});
test('an edit that reached its file from the page gives way to what came after it',async t=>{
  const segs=text=>[[text,[]]], block={tag:'p',heading:'Ferries',prev:'Ferries',next:'Buses',same:1,nth:0,index:1}, page=text=>`<main><h1>Ferries</h1><p>${text}</p><h2>Buses</h2></main>`;
  const change=(id,before,after,more)=>({id,kind:'edit',updated:id,before,after,before_segs:segs(before),after_segs:segs(after),block,...more});
  const written=change(1,'Every hour.','Every two hours.',{state:'applied',run:{id:7,provider:'owner',change_state:'applied'}});
  const open=async(text,...rows)=>{ const all=await editor(t,{html:page(text),rows}); await delay(60); return all; };
  // an agent has written the first words again
  const {w}=await open('Every hour.',written,change(2,'Every two hours.','Every hour.',{state:'applied',confirmed:true}));
  assert.equal(w.document.querySelector('p').textContent,'Every hour.');
  // the page was loaded again: what was typed since goes first, then what is in the file
  const {w:v,shadow,events}=await open('Every two hours.',written,change(2,'Every two hours.','Every two hours, daily.',{state:'saved'})), p=v.document.querySelector('p');
  gesture(v,byText(shadow,'Edit')); assert.equal(p.textContent,'Every two hours, daily.');
  press(v,'z',{metaKey:true}); await until(()=>events.some(m=>m.op==='drop'));
  assert.deepEqual([p.textContent,events.find(m=>m.op==='drop').id,events.some(m=>m.op==='undo-run')],['Every two hours.',2,false]);
  await delay(20); press(v,'z',{metaKey:true}); await until(()=>events.some(m=>m.op==='undo-run'));
  assert.equal(events.find(m=>m.op==='undo-run').id,1);
});
test('few words that are in another row or section by now do not take the edit with them, while its own place is there',async t=>{
  const table=rows=>`<main><h1>Ferries</h1><table><thead><tr><th>Line</th><th>Weekday</th><th>Weekend</th></tr></thead><tbody>${rows.map(row=>`<tr>${row.split(' ').map(text=>`<td>${text}</td>`).join('')}</tr>`).join('')}</tbody></table></main>`;
  const parts=list=>`<main><h1>Ferries</h1>${list.map(row=>{ const [name,...texts]=row.split(' '); return `<h2>${name}</h2>${texts.map(text=>`<p>${text}</p>`).join('')}`; }).join('')}</main>`;
  const rows=['Boats Yes No','Buses Yes Yes','Trains Yes Yes'], names=['Boats Daily. No','Buses Daily. Yes','Trains Daily. Yes'];
  for(const [page,first,next,expected,column='Weekend'] of [
    [table,rows,['Boats Yes Yes','Buses Yes No','Trains Yes Yes'],'No'],                       // an agent has written both
    [table,rows,['Boats No Yes','Buses Yes Yes','Trains Yes Yes'],'No'],
    [table,rows,['Boats Yes No!','Trams Yes No','Buses Yes Yes','Trains Yes Yes'],'No!No'],     // the edit, and a new row
    [table,rows,['Buses Yes Yes','Boats Yes No','Trains Yes Yes'],'No!'],                      // another order
    [table,rows,['Ships Yes No','Buses Yes Yes','Trains Yes Yes'],'No!'],                      // another name
    [table,rows,['Boats Yes Never','Trams Yes No','Buses Yes Yes'],'No','Weekends'],            // and the column too, with a new row
    [parts,names,['Boats Daily. Yes','Buses Daily. Yes','Trains Seldom. No'],'No'],
    [parts,names,['Ships Daily. No','Buses Daily. Yes','Trains Daily. Yes'],'No!'],
    [parts,names,['Boats Daily.','More Always. No','Buses Daily. Yes'],'No!']]) {               // a new heading above it, and the one below it is the same
    const kept=[], {w,shadow}=await editor(t,{html:page(first),transport:keeper(kept)}), d=w.document, cells=()=>[...d.querySelectorAll('td,p')].map(el=>el.textContent);
    gesture(w,byText(shadow,'Edit')); typeIn(w,[...d.querySelectorAll('td,p')].find(el=>el.textContent==='No'),'!');
    typeIn(w,d.querySelector('h1'),'!'); press(w,'Enter'); await until(()=>kept.length===2); await delay(30);
    d.querySelector('main').innerHTML=inside(page(next)).replace('Weekend',column);
    await until(()=>d.querySelector('h1').textContent==='Ferries!');
    assert.deepEqual([next.join(),cells().filter(text=>/^No/.test(text)).join('')],[next.join(),expected]);
    w.close();
  }
});
test('a page that is empty for a moment opens the block again, and what the owner then takes back is not saved',async t=>{
  const rows=[], html=sections(['Boats','Buses']), {w,shadow}=await editor(t,{html,transport:keeper(rows)}), d=w.document, main=d.querySelector('main'), box=()=>d.querySelector('[data-redline-active]');
  gesture(w,byText(shadow,'Edit')); typeIn(w,d.querySelector('h1'),'!');
  main.innerHTML=''; await until(()=>rows.length);
  assert.equal(rows[0].after,'Ferries!');
  main.innerHTML=inside(html); await until(box);
  assert.equal(box().textContent,'Ferries!');
  press(w,'z',{metaKey:true}); assert.equal(box().textContent,'Ferries');
  press(w,'Enter'); await until(()=>!rows.length&&!box());
  assert.equal(d.querySelector('h1').textContent,'Ferries');
});
test('what an agent changes beside the words that it writes for the owner stays, and the next edit goes on from it',async t=>{
  const rows=[{id:7,kind:'edit',state:'sent',before:'What to do',after:'What to do now',before_segs:[['What to do',[]]],after_segs:[['What to do now',[]]],updated:1,
    block:{tag:'h2',same:1,heading:'Where they hide',prev:'When two lists disagree, the longer list is usually the older one, because people add to a list far more readily than they take anything away from it.',next:'It should be noted that the total was checked by hand.'}}];
  const {w,shadow}=await editor(t,{transport:keeper(rows)}), d=w.document, second=()=>d.querySelectorAll('main h2')[1];
  await until(()=>second().textContent==='What to do now');
  const fresh=d.createElement('h2'); fresh.textContent='What to try now'; second().replaceWith(fresh);
  await delay(700);
  assert.equal(second().textContent,'What to try now');
  gesture(w,byText(shadow,'Edit')); typeIn(w,second(),', please'); press(w,'Enter');
  await until(()=>rows[0].after!=='What to do now');
  assert.deepEqual([rows.length,rows[0].before,rows[0].after],[1,'What to try now','What to try now, please']);
  assert.equal(second().textContent,'What to try now, please');
});
test('when nothing tells which of several equal passages was open, its words are saved and none is opened',async t=>{
  const rows=[], {w,shadow}=await editor(t,{html:items(3),transport:keeper(rows)}), d=w.document;
  gesture(w,byText(shadow,'Edit')); typeIn(w,d.querySelectorAll('li')[1],'!');
  d.querySelector('main').innerHTML=inside(items(4));
  await until(()=>rows.length); await delay(500);
  assert.equal(d.querySelector('[data-redline-active]'),null);
  const {after,block}=rows[0];
  assert.deepEqual([after,block.nth,block.same,block.prev,block.next],['Yes!',1,3,'Yes','Yes']);
  assert.equal(d.querySelector('ul').textContent,'YesYesYesYes');
  // the same number again: it is the second one
  d.querySelector('main').innerHTML=inside(items(3));
  for(let i=0;i<60&&d.querySelector('ul').textContent!=='YesYes!Yes';i++) await delay(12);
  assert.equal(d.querySelector('ul').textContent,'YesYes!Yes');
});
test('a passage that was open when the page was loaded again opens in its row, or not at all',async t=>{
  for(const [before,after,at,expected] of [[lines(['Boats','Buses','Trains']),lines(['Planes','Boats','Buses','Trains']),w=>cell(w,'Buses',2),w=>cell(w,'Buses',2)],
    [lines(['Boats','Buses','Trains']),lines(['Boats','Trains']),w=>cell(w,'Buses',2),()=>null],
    [items(3),items(4),w=>w.document.querySelectorAll('li')[1],()=>null],[items(3),items(3),w=>w.document.querySelectorAll('li')[1],w=>w.document.querySelectorAll('li')[1]]]) {
    let kept;
    const transport=async m=>{ if(m.op==='keep-open') kept=m.value??undefined; return {changes:[],policy:'on',editing:true,...(m.op==='local'&&{open:structuredClone(kept)})}; };
    const one=await editor(t,{html:before,transport});
    await until(()=>byText(one.shadow,'Done')); typeIn(one.w,at(one.w),''); one.w.dispatchEvent(new one.w.Event('beforeunload',{cancelable:true}));
    assert.equal(kept.kind,'edit');
    const two=await editor(t,{html:after,transport}); await delay(80);
    assert.equal(two.w.document.querySelector('[data-redline-active]'),expected(two.w));
    one.w.close(); two.w.close();
  }
});
test('a link that the page gets while its passage is open is not an edit, and the owner\'s words stay beside it',async t=>{
  const page=body=>`<main><h1>Ferries</h1><p>${body}</p></main>`, plain='The harbour opens at <em>six</em> in the morning', linked='The <a href="/harbour">harbour</a> opens at <em>six</em> in the morning';
  for(const typed of ['',' sharp']) {
    const rows=[], {w,shadow}=await editor(t,{html:page(plain),transport:keeper(rows)}), d=w.document;
    gesture(w,byText(shadow,'Edit')); typeIn(w,d.querySelector('p'),typed);
    d.querySelector('main').innerHTML=inside(page(linked));
    await until(()=>d.querySelector('[data-redline-active]'));
    typeIn(w,d.querySelector('h1'),''); await delay(60);        // to another passage
    assert.equal(d.querySelector('p').innerHTML,linked+typed);
    assert.equal(rows.length,typed?1:0);
    if(typed) assert.equal(JSON.stringify(rows[0].after_segs),JSON.stringify([['The ',[]],['harbour',[0]],[' opens at ',[]],['six',[1]],[' in the morning'+typed,[]]]));
    // and the other way round: the saved edit on a page that has the link less
    if(typed) {
      d.querySelector('main').innerHTML=inside(page(plain));
      for(let i=0;i<60&&d.querySelector('p').innerHTML!==plain+typed;i++) await delay(12);
      assert.equal(d.querySelector('p').innerHTML,plain+typed);
    }
    w.close();
  }
});
test('a formula beside the words that the owner types stays when the page gets a link in front of it',async t=>{
  const formula='<span class="katex"><math><semantics><mi>n</mi><annotation encoding="application/x-tex">n</annotation></semantics></math></span>';
  const page=(harbour,words='')=>`<main><h1>Ferries</h1><p>The ${harbour} needs ${formula}${words} boats in winter</p></main>`, linked='<a href="/harbour">harbour</a>';
  const rows=[], {w,shadow}=await editor(t,{html:page('harbour'),transport:keeper(rows)}), d=w.document;
  gesture(w,byText(shadow,'Edit')); gesture(w,d.querySelector('p'));
  const box=d.querySelector('[data-redline-active]'), at=[...box.childNodes].find(node=>node.data?.startsWith(' boats'));
  gesture(w,box,'pointerup'); w.getSelection().collapse(at,0);  // a click just after the formula
  for(const key of 's') { gesture(w,box,'keydown',{key}); gesture(w,box,'beforeinput',{data:key,inputType:'insertText'}); }
  d.querySelector('main').innerHTML=inside(page(linked));
  await until(()=>d.querySelector('[data-redline-active] a'));
  press(w,'Enter'); await until(()=>rows.length);
  assert.equal(JSON.stringify(rows.at(-1).after_segs),JSON.stringify([['The ',[]],['harbour',[0]],[' needs ',[]],['$n$',[1],1],['s boats in winter',[]]]));
  assert.equal(d.querySelector('p').innerHTML,`The ${linked} needs ${formula}s boats in winter`);
});
test('words that the owner took out stay out when the page has a new word beside them',async t=>{
  const segs=(...words)=>[['Four boats leave '+words[0],[]],[words[1],[0]],[words[2]+' sunrise in winter',[]]], was=segs('here ','every morning',' before'), now=segs('here ','every','');
  const text=list=>list.map(([words])=>words).join('');
  const edit={id:7,kind:'edit',state:'saved',before:text(was),after:text(now),before_segs:was,after_segs:now,block:{tag:'p',nth:0,same:1,heading:'Ferries',prev:'Ferries',next:''},updated:1};
  const {w}=await editor(t,{html:'<main><h1>Ferries</h1><p>Four boats leave here almost <em>every morning</em> before sunrise in winter</p></main>',transport:keeper([edit])}), p=w.document.querySelector('p');
  await until(()=>!p.textContent.includes('before'));
  assert.equal(p.innerHTML,'Four boats leave here almost <em>every</em> sunrise in winter');
});
test('a number that a script keeps up to date goes on in a passage with an edit',async t=>{
  const {w,shadow}=await editor(t,{html:'<main><h1>Ferries</h1><p>Already <span id="n">12</span> people read this slowly</p></main>',transport:keeper()}), d=w.document;
  gesture(w,byText(shadow,'Edit')); typeIn(w,d.querySelector('p'),' today'); press(w,'Enter'); await delay(40);
  for(let n=13;n<19;n++) {
    d.getElementById('n').textContent=n; await delay(420);
    assert.equal(d.querySelector('p').textContent,`Already ${n} people read this slowly today`);
  }
  d.querySelector('p').lastChild.data=' people read this slowly';   // and now the edit itself is written over
  for(let i=0;i<60&&!d.querySelector('p').textContent.endsWith('today');i++) await delay(12);
  assert.ok(d.querySelector('p').textContent.endsWith('slowly today'));
});
test('an edit whose passage is gone after the page was drawn again keeps the neighbours that it had',async t=>{
  const rows=[], {w,shadow}=await editor(t,{html:'<main><h1>Ferries</h1><p>First come the boats.</p><p>Then come the buses</p><p>Last come the trains.</p></main>',transport:keeper(rows)}), d=w.document;
  gesture(w,byText(shadow,'Edit')); typeIn(w,d.querySelectorAll('p')[1],' again');
  d.querySelector('main').innerHTML='<h1>Trains</h1><p>One.</p><p>Two.</p><p>Three.</p><p>Four.</p>';
  await until(()=>rows.length);
  const {before,after,block}=rows[0];
  assert.deepEqual([before,after,block.prev,block.next,block.heading],['Then come the buses','Then come the buses again','First come the boats.','Last come the trains.','Ferries']);
});
test('a wording without an answer goes to the page where it was typed, also from the next one',async t=>{
  let mute=true; const keep=keeper(), {w,shadow,events}=await editor(t,{transport:async m=>m.op==='save'&&mute?undefined:keep(m)}), d=w.document, saves=()=>events.filter(m=>m.op==='save');
  gesture(w,byText(shadow,'Edit')); typeIn(w,d.querySelector('main h2'),'!'); press(w,'Enter');
  await until(()=>saves().length===1);
  w.history.pushState(null,'','/other.html'); d.querySelector('main').innerHTML='<h1>Another page</h1><p>With words of its own.</p>';
  d.dispatchEvent(new w.Event('astro:page-load')); mute=false;
  for(let i=0;i<400&&saves().length<2;i++) await delay(12);
  const [first,again]=saves(), told=({token,path,after,title,block})=>({token,path,after,title,block});
  assert.deepEqual(told(again),told(first));
  assert.equal(first.path,'/article.html');
});
test('a wording that follows a deletion without an answer goes on from the same change',async t=>{
  let mute=false; const keep=keeper(), {w,shadow,events}=await editor(t,{transport:async m=>m.op==='drop'&&mute?undefined:keep(m)}), d=w.document;
  const heading=d.querySelector('main h2');
  gesture(w,byText(shadow,'Edit')); typeIn(w,heading,'!'); press(w,'Enter'); await until(()=>events.some(m=>m.op==='save')); await delay(40);
  mute=true; press(w,'z',{metaKey:true}); await until(()=>events.some(m=>m.op==='drop')); await delay(40);
  assert.equal(heading.textContent,'Where they hide');
  typeIn(w,heading,'?'); press(w,'Enter'); await until(()=>events.filter(m=>m.op==='save').length===2);
  assert.equal(events.filter(m=>m.op==='save')[1].id,1);
});
test('a change that continues or takes back an applied one has the passage, before and after the site shows it',async t=>{
  const words=text=>[[text,[]]], edit=(id,before,after,more)=>({id,kind:'edit',state:'saved',before,after,before_segs:words(before),after_segs:words(after),updated:id,...more});
  const applied=edit(1,'Where they hide','Where they sleep',{state:'applied',by:'claude'});
  for (const [later,shown] of [[edit(2,'Where they sleep','Where they rest',{replaces:1,was:['Where they hide'],starts:[words('Where they hide')]}),'Where they rest'],
    [edit(2,'Where they sleep','Where they hide',{undo_of:1}),'Where they hide']]) {
    let rows=[applied];
    const {w}=await editor(t,{transport:async()=>({changes:structuredClone(rows),policy:'on'})}), heading=()=>w.document.querySelector('main h2');
    const poll=()=>{w.document.dispatchEvent(new w.Event('visibilitychange')); return delay(40);};
    await until(()=>heading().textContent==='Where they sleep');  // the agent has written it, the site does not show it yet
    rows=[applied,later]; await poll();
    assert.equal(heading().textContent,shown);
    const fresh=w.document.createElement('h2'); fresh.textContent='Where they sleep'; heading().replaceWith(fresh);
    await delay(450);
    assert.equal(heading().textContent,shown);                  // and now it does
    w.close();
  }
});
test('⌘Enter writes a correction that the helper keeps as a new change',async t=>{
  const words=text=>[[text,[]]], first={id:1,kind:'edit',state:'sent',before:'Where they hide',after:'Where they sleep',before_segs:words('Where they hide'),after_segs:words('Where they sleep'),updated:1};
  let rows=[first];
  const {w,shadow,events}=await editor(t,{transport:async m=>{
    if(m.op==='save'){ rows=[{...first,id:2,state:'saved',after:m.after,after_segs:m.after_segs,replaces:1,updated:2,apply:{updated:2,proof:'p'}}]; return {change:{...m,state:'saved',device:true,updated:2}}; }
    return {changes:structuredClone(rows),policy:'on'};
  }});
  const d=w.document, heading=d.querySelector('main h2');
  await until(()=>heading.textContent==='Where they sleep');
  gesture(w,byText(shadow,'Edit')); gesture(w,heading);
  const box=d.querySelector('[data-redline-active]');
  gesture(w,box,'keydown',{key:'!'}); gesture(w,box,'beforeinput',{data:'!',inputType:'insertText'});
  gesture(w,box,'keydown',{key:'Enter',metaKey:true});
  await until(()=>events.some(m=>m.op==='apply'));
  const {id,proof}=events.find(m=>m.op==='apply');
  assert.deepEqual([id,proof],[2,'p']);
});
test('what a page wrote to the queue itself as it was left is delivered once, in its order',async()=>{
  const page={origin:'http://localhost:9000',path:'/post'}, storage=memoryStorage(), sent=[];
  const token=n=>`0000000${n}-0000-4000-8000-000000000000`, save=(n,after)=>({...page,op:'save',kind:'edit',token:token(n),...(n>1&&{id:'local-'+token(1)}),before:'Older.',after});
  let refuse=true;
  const box=outbox(storage,async m=>{ sent.push(m.after); return refuse ? {refused:'no',invalid:true} : {change:{...m,id:5,client:'local-'+token(1),state:'saved',updated:sent.length}}; });
  const kept=(m,i)=>storage.set(`rl-q-${String(Date.now()+5).padStart(16,'0')}-${String(i).padStart(9,'0')}-${m.token}`,m);
  await box.call(save(1,'New.')); await box.flush();
  await kept(save(1,'New.'),0); await kept(save(2,'Newer.'),1);
  refuse=false;
  await box.flush(); await box.flush();
  assert.deepEqual(sent,['New.','Newer.']);
  assert.deepEqual(Array.from((await box.call({...page,op:'outbox-export'})).items,m=>m.after),['New.']);        // refused: it waits for its author, once
  await box.call({...page,op:'drop',id:'local-'+token(1)}); await box.flush();
  assert.equal((await box.call({...page,op:'outbox-export'})).items.length,0);
  // while nothing gets through, the copy of an earlier wording does not come before the last one
  const waiting=memoryStorage(), away=outbox(waiting,async()=>({offline:true}));
  await away.call(save(1,'New.')); await away.call(save(2,'Newer.'));
  await waiting.set(`rl-q-${String(Date.now()+5).padStart(16,'0')}-000000000-${token(1)}`,save(1,'New.'));
  assert.deepEqual(Array.from((await away.call({...page,op:'local'})).changes,c=>c.after),['Newer.']);
});
test('a helper that goes away after a write leaves the page with what was written',async()=>{
  const page={origin:'http://localhost:9000',path:'/post'}, storage=memoryStorage(), as=state=>({changes:[{id:1,kind:'edit',before:'Older.',after:'New.',state}],policy:'on'});
  let there=true;
  const box=outbox(storage,async m=>there?as({hello:'saved',apply:'applied','undo-run':'undone','redo-run':'applied'}[m.op]):{offline:true});
  await box.call({...page,op:'hello'});
  for(const [op,state] of [['apply','applied'],['undo-run','undone'],['redo-run','applied']]) {
    there=true; await box.call({...page,op,id:1}); there=false;
    const {changes,offline}=await box.call({...page,op:'poll'});
    assert.deepEqual([op,offline,...Array.from(changes,c=>c.state)],[op,true,state]);
  }
  // a poll that was answered before the write, and arrives after it
  let answer; there=true;
  const slow=outbox(storage,m=>there?m.op==='poll'?new Promise(done=>{answer=()=>done(as('applied'));}):Promise.resolve(as('undone')):Promise.resolve({offline:true}));
  const poll=slow.call({...page,op:'poll'}); await until(()=>answer);
  await slow.call({...page,op:'undo-run',id:1}); answer(); await poll; there=false;
  assert.deepEqual(Array.from((await slow.call({...page,op:'poll'})).changes,c=>c.state),['undone']);
  // an edit that is still on its way is part of the answer to a write
  const busy=outbox(memoryStorage(),m=>m.op==='save'?new Promise(()=>{}):Promise.resolve({...as('applied'),applied:1}));
  await busy.call({...page,op:'save',kind:'edit',before:'Another.',after:'Another one.',token:'t'});
  const written=await busy.call({...page,op:'apply-page',edits:[]});
  assert.deepEqual([written.applied,...Array.from(written.changes,c=>c.after)],[1,'New.','Another one.']);
  assert.equal((await busy.call({...page,op:'local'})).applied,undefined);
});
test('a refused block stays exportable, other edits deliver, and a corrected revision retries',async()=>{
  const storage=memoryStorage(), page={origin:'http://localhost:9000',path:'/post'};
  const ok=[];
  const box=outbox(storage,async m=>{
    if(m.after==='invalid')return {refused:'text',invalid:true};
    if(m.op==='save'){ok.push(m.after);return {change:{...m,id:ok.length,client:'local-'+m.token,state:'saved'}};}
    return {sent:2};
  });
  const a=await box.call({...page,op:'save',before:'a',after:'invalid'});
  await box.flush();
  await box.call({...page,op:'save',before:'b',after:'second'});
  await box.flush();
  assert.deepEqual(ok,['second']);
  assert.equal((await box.call({...page,op:'outbox-export',onlyPage:true})).items[0].problem,'text');
  await box.call({...page,op:'save',id:a.change.id,before:'a',after:'first, corrected'});
  assert.equal((await box.call({...page,op:'send'})).sent,2);
  assert.deepEqual(ok,['second','first, corrected']);
});
function windowFor(html, url, lang='en') {
  const dom=new JSDOM(html,{url,runScripts:'outside-only',pretendToBeVisual:true});
  const w=dom.window;
  w.loadScript = filename => new vm.Script(read(filename), {filename}).runInContext(dom.getInternalVMContext());
  Object.defineProperty(w.navigator,'language',{value:lang});
  // Every button is in plain view. Chromium exercises the covered ones.
  w.IntersectionObserver = class { constructor(report) { this.report=report; }
    observe() { for (const time of [-1000,1e15]) this.report([{isVisible:true,intersectionRatio:1,time}]); } unobserve() {} disconnect() {} };
  // The gestures come from Node. They stand for the browser's own events, which no script is waiting for.
  w.queueMicrotask = job => job();
  return w;
}
test('writing desk preserves quoted evidence, requires a human decision, shows rates and French preferences',async t=>{
  const w=windowFor(read('review/index.html'),'http://127.0.0.1:55345/review#test-private');
  t.after(()=>w.close());
  const state={rules:[{id:1,state:'pending',wording:'Prefer short verbs.',updated:2,evidence:[
    {id:1,before:'We utilize tools.',after:'We use tools.'},{id:2,before:'<b>Utilize</b> ink.',after:'Use ink.'}]}],
    drafts:[{id:1,path:'/essay',site:'http://localhost:3000',created:123,words:800,corrections:2,rate:2.5}],
    preferences:{enabled:false,phrases:['it is worth noting']}};
  const calls=[];
  w.fetch=async (url,req)=>{
    const m=JSON.parse(req.body); calls.push(m);assert.equal(req.headers['X-Redline-Key'],'test-private');
    if(m.op==='decide') Object.assign(state.rules[0],{wording:m.wording,state:m.state});
    if(m.op==='preferences') state.preferences={phrases:m.phrases,enabled:m.enabled};
    return {ok:true,json:async()=>structuredClone(state)};
  };
  w.loadScript('review/review.js');
  const d=w.document;
  await until(()=>d.querySelector('#rule-1'));
  assert.equal(w.location.hash,'');
  assert.equal(d.querySelectorAll('.pair').length,2);
  assert.equal(d.querySelector('.pair b'),null);
  const approve=byText(d,'Approve rule');
  approve.click();
  assert.equal(calls.length,1);
  d.querySelector('textarea').value='Use short verbs.';
  gesture(w,approve);
  await until(()=>d.getElementById('status').textContent.includes('Approved'));
  assert.equal(state.rules[0].wording,'Use short verbs.');
  gesture(w,byText(d,'Draft history')); assert.match(d.querySelector('table').textContent,/2\.5/);
  gesture(w,d.querySelector('#language')); assert.equal(d.documentElement.lang,'fr');
  gesture(w,byText(d,'Préférences'));
  assert.equal(d.querySelector('input').checked,false);
  d.querySelector('input').checked=true; d.querySelector('textarea').value='en outre\nen effet';
  gesture(w,byText(d,'Enregistrer'));
  await until(()=>state.preferences.enabled);
  assert.deepEqual(state.preferences.phrases,['en outre','en effet']);
});
async function editor(t, {lang='en', rows=[], late=false,transport,queue=!!transport?.helper, width=1024, url='http://localhost:9000/article.html', html=read('tests/site/article.html')}={}) {
  const w=windowFor(html,url,lang);
  t.after(()=>w.close());
  w.innerWidth=width;
  w.matchMedia=()=>({matches:false,addEventListener(){}});
  w.ResizeObserver=class {observe(){} disconnect(){}};
  w.CSSStyleSheet.prototype.replaceSync=function(css){this.text=css;};
  w.document.adoptedStyleSheets=[];
  w.CSS={highlights:new Map()};
  w.Highlight=class extends Set {constructor(...rs){super(rs);}};
  w.TextEncoder=TextEncoder; Object.defineProperty(w,'crypto',{value:webcrypto});
  w.document.elementsFromPoint=()=>[];
  w.HTMLCanvasElement.prototype.getContext=()=>({clearRect(){},fillRect(){},getImageData(){return {data:[255,255,255,255]};}});
  const rect={top:100,left:120,right:640,bottom:126,width:520,height:26,x:120,y:100};
  w.Range.prototype.getBoundingClientRect=()=>rect;w.Range.prototype.getClientRects=()=>[rect];w.HTMLButtonElement.prototype.getBoundingClientRect=()=>rect;
  w.InputEvent.prototype.getTargetRanges=()=>[];
  w.HTMLElement.prototype.scrollIntoView=()=>{};
  w.fetch=async()=>({headers:{get:()=>null},ok:false});
  let shadow, openHello;
  const attach=w.Element.prototype.attachShadow;
  w.Element.prototype.attachShadow=function(o){const root=attach.call(this,o); if(this.localName==='redline-ui')shadow=root;return root;};
  const events=[],state=()=>({changes:structuredClone(rows),away:[],listening:[],notes:[],new:!rows.length,policy:'on',
    phrases:{enabled:true,phrases:['small errors']}});
  // queue: the page speaks to the helper through the queue of the extension's worker, which answers a save before the helper has it.
  const listeners=[], box=queue&&outbox(memoryStorage(),async m=>transport(m),{},()=>listeners.forEach(tell=>tell({op:'synced'},{id:'test'},()=>{})));
  w.chrome={runtime:{id:'test',onMessage:{addListener:tell=>listeners.push(tell)},sendMessage:async m=>{
    events.push(m);
    if(box)return ['editing','keep-open'].includes(m.op)?{}:box.call(structuredClone({...m,origin:new URL(url).origin}));
    if(transport)return transport(m);
    if(m.op==='local'||m.op==='poll')return state();
    if(m.op==='hello') { const result=state(); if(late)await new Promise(r=>openHello=r); return result; }
    if(m.op==='decision'){rows[0].proposal.state=m.choice;return state();}
    if(m.op==='save'){const change={...m,id:m.id || rows.length+1,state:'saved',device:true}; rows.push(change);return {change};}
    return {};
  }}};
  for (const name of ['first','language','redline']) w.loadScript(`extension/${name}.js`);
  await until(()=>shadow?.querySelector('.pill button'));
  return {w,shadow,events,release:()=>openHello?.()};
}
test('Note picks one paragraph, an empty highlight stays local, and only a trusted website click toggles editing',async t=>{
  const {w,shadow,events}=await editor(t,{lang:'fr',width:390});
  const d=w.document, pill=shadow.querySelector('.pill'), heading=d.querySelector('h2');
  const toggle=d.createElement('button');
  toggle.setAttribute('data-redline-toggle','');
  d.body.append(toggle);
  assert.ok(d.documentElement.hasAttribute('data-redline'));
  toggle.click();
  assert.equal(d.documentElement.hasAttribute('data-redline-on'),false);
  gesture(w,byText(pill,'Note'));
  gesture(w,heading,'pointermove');
  await until(()=>shadow.querySelector('.bar[data-mark="ghost"]'));
  gesture(w,heading);
  const box=shadow.querySelector('.composer');
  assert.equal(box.querySelector('q').textContent,heading.textContent);
  assert.equal(byText(box,'Question').getAttribute('aria-pressed'),'true');
  for (const label of ['Modifier le fond','Reformuler','Question']) {
    gesture(w,byText(box,label));
    gesture(w,byText(box,'Ajouter la note'));
    assert.equal(events.filter(m=>m.op==='save').length,0);
  }
  gesture(w,byText(box,'Surligner'));
  gesture(w,box.querySelector('textarea'),'keydown',{key:'Enter'});
  const saved=await until(()=>events.find(m=>m.op==='save'));
  assert.deepEqual([saved.kind,saved.intent,saved.note,saved.scope,saved.quote,saved.start,saved.end],
    ['note','highlight','','paragraph','Where they hide',0,15]);
  await until(()=>w.CSS.highlights.get('redline-note')?.size);
  assert.equal(byText(pill,'Envoyer'),undefined);
  gesture(w,heading);
  assert.equal(shadow.querySelector('.composer'),null);
  assert.equal(d.querySelector('[data-redline-active]'),null);
  gesture(w,toggle);
  assert.ok(d.documentElement.hasAttribute('data-redline-on'));
  gesture(w,d.querySelector('#rich'));
  gesture(w,d.querySelector('#rich'),'keydown',{key:'µ',metaKey:true,altKey:true});
  const second=shadow.querySelector('.composer');
  assert.equal(byText(second,'Surligner').getAttribute('aria-pressed'),'true');
  gesture(w,byText(second,'Reformuler'));
  fill(w,second.querySelector('textarea'),'Plus court.');
  gesture(w,byText(second,'Ajouter la note'));
  const next=await until(()=>events.find(m=>m.intent==='reword'));
  assert.equal(next.quote,next.before);
  assert.match(next.quote,/12\u00a0500\u202f%.*\$x\^2\$/);
  assert.equal(next.end,[...next.before].length);
  await until(()=>byText(pill,'Envoyer'));
  gesture(w,toggle);
  assert.equal(d.documentElement.hasAttribute('data-redline-on'),false);
});

test('the helper reads the same selection after emoji, French spaces and a formula',async t=>{
  const {execFileSync}=require('node:child_process'), os=require('node:os');
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'redline-unicode-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const left='Préface '.repeat(9)+'«\u00a0🍐 ', quote='déjà 🥐\u202f?', right='\u00a0» '+ 'après '.repeat(12)+'fin.';
  const html='<main><p><math></math> '+left+'<em>'+quote+'</em>'+right+'</p></main>';
  const {w,shadow,events}=await editor(t,{html});
  gesture(w,byText(shadow,'Edit'));
  const word=w.document.querySelector('em').firstChild;
  w.getSelection().setBaseAndExtent(word,0,word,word.length);
  gesture(w,word.parentNode);
  gesture(w,w.document.querySelector('p'),'keydown',{key:'m',ctrlKey:true,altKey:true});
  const box=shadow.querySelector('.composer');
  assert.equal(box.querySelector('q').textContent,quote);
  fill(w,box.querySelector('textarea'),'Pourquoi\u202f?');
  gesture(w,byText(box,'Add note'));
  const m=await until(()=>events.find(m=>m.op==='save'));
  const prefix='[formula] '+left;
  assert.equal(m.before,prefix+quote+right);
  assert.deepEqual([m.intent,m.quote,m.at,m.start,m.end,m.prefix,m.suffix],
    ['question',quote,prefix.length,[...prefix].length,[...prefix+quote].length,[...prefix].slice(-64).join(''),[...right].slice(0,64).join('')]);
  const result=execFileSync('python3',['-c',`
import json, sys
from redlinelib import server, store
db = store.connect()
db.execute("INSERT INTO maps VALUES(?,?)", ("http://localhost:9000/", store.HOME))
c = server.answer("http://localhost:9000", json.load(sys.stdin))["change"]
assert c["before"][c["start"]:c["end"]] == c["quote"]
print(json.dumps(c))
`],{cwd:path.join(__dirname,'..'),input:JSON.stringify(m),env:{...process.env,REDLINE_HOME:home,REDLINE_NOTES:'',REDLINE_PORT:String(freePort())}});
  const saved=JSON.parse(result);
  for (const key of ['quote','prefix','suffix','start','end','at']) assert.equal(saved[key],m[key]);
  const ranges=await until(()=>w.CSS.highlights.get('redline-note'));
  assert.equal([...ranges][0].toString(),quote);
});

// The stubbed range sits at top 100, bottom 126, left 120, right 640: the words go just below its end.
const toolbar=shadow=>shadow.querySelector('[role="toolbar"]');
function choose(w,node,from,to,{settle=false}={}) {
  w.getSelection().setBaseAndExtent(node,from,node,to);
  if (settle) w.document.dispatchEvent(new w.Event('selectionchange'));
  else gesture(w,node.parentNode,'mouseup');
}
test('selected words offer the four intents beside them: Highlight saves at once, the others open the composer there',async t=>{
  const {w,shadow,events}=await editor(t);
  const d=w.document, text=d.querySelectorAll('main p')[1].firstChild, quote='most of them stay where they were made', at=text.data.indexOf(quote);
  choose(w,text,at,at+quote.length);
  const bar=await until(()=>toolbar(shadow));
  assert.deepEqual([...bar.querySelectorAll('button')].map(b=>b.textContent),['Question','Highlight','Change','Reword']);
  assert.deepEqual([bar.style.top,bar.style.left],['132px','626px']);
  assert.equal(shadow.activeElement,null,'The words must not take the focus');
  assert.equal(d.activeElement,d.body);
  gesture(w,byText(bar,'Highlight'));
  const saved=await until(()=>events.find(m=>m.op==='save'));
  assert.deepEqual([saved.kind,saved.intent,saved.note,saved.scope,saved.quote,saved.start,saved.end,saved.prefix,saved.suffix,saved.before],
    ['note','highlight','','selection',quote,at,at+quote.length,text.data.slice(0,at).slice(-64),text.data.slice(at+quote.length).slice(0,64),text.data]);
  assert.equal(toolbar(shadow),null);
  assert.equal(shadow.querySelector('.composer'),null);
  assert.equal(w.getSelection().toString(),'');
  const marked=await until(()=>w.CSS.highlights.get('redline-note'));
  assert.equal([...marked][0].toString(),quote);
  await until(()=>shadow.querySelector('[aria-live]').textContent==='Saved on this device');
  // Selected from the end towards the start: the words go above the start, and Question opens the composer in their place.
  const asked='nobody looks at it again', from=text.data.indexOf(asked);
  choose(w,text,from+asked.length,from);
  const above=await until(()=>toolbar(shadow));
  assert.deepEqual([above.style.top,above.style.left],['94px','106px']);
  gesture(w,byText(above,'Question'));
  const box=shadow.querySelector('.composer');
  assert.equal(box.querySelector('q').textContent,asked);
  assert.equal(byText(box,'Question').getAttribute('aria-pressed'),'true','The intent chosen beside the words, not the last one used');
  assert.equal(shadow.activeElement,box.querySelector('textarea'));
  assert.deepEqual([box.style.top,box.style.left],['94px','106px']);
  assert.equal(toolbar(shadow),null);
  await until(()=>[...w.CSS.highlights.get('redline-note')].some(r=>r.toString()===asked));
  fill(w,box.querySelector('textarea'),'Who checks it?');
  gesture(w,box.querySelector('textarea'),'keydown',{key:'Enter'});
  const question=await until(()=>events.find(m=>m.op==='save'&&m.intent==='question'));
  assert.deepEqual([question.quote,question.note,question.start],[asked,'Who checks it?',from]);
  await until(()=>!shadow.querySelector('.composer'));
  // Change opens the same composer; Escape still cancels it.
  const ledger='from one ledger', on=text.data.indexOf(ledger);
  choose(w,text,on,on+ledger.length);
  gesture(w,byText(await until(()=>toolbar(shadow)),'Change'));
  const change=shadow.querySelector('.composer');
  assert.equal(byText(change,'Change').getAttribute('aria-pressed'),'true');
  gesture(w,change.querySelector('textarea'),'keydown',{key:'Escape'});
  assert.equal(shadow.querySelector('.composer'),null);
  assert.equal(events.filter(m=>m.op==='save').length,2);
  // With a live selection, the pill and the shortcut open the composer at the selection too.
  choose(w,text,on,on+ledger.length);
  gesture(w,d.body,'keydown',{key:'m',ctrlKey:true,altKey:true});
  const keyed=shadow.querySelector('.composer');
  assert.deepEqual([keyed.querySelector('q').textContent,keyed.style.top,keyed.style.left],[ledger,'132px','626px']);
  assert.equal(byText(keyed,'Change').getAttribute('aria-pressed'),'true');
  gesture(w,byText(keyed,'Cancel'));
  choose(w,text,on,on+ledger.length);
  gesture(w,byText(shadow.querySelector('.pill'),'Note'));
  assert.deepEqual([shadow.querySelector('.composer q').textContent,shadow.querySelector('.composer').style.top],[ledger,'132px']);
});
test('the intents stay out of other text, wait for a selection to settle, and give way to typing, Escape and scrolling',async t=>{
  const {w,shadow,events}=await editor(t);
  const d=w.document, text=d.querySelectorAll('main p')[1].firstChild;
  const none=async ms=>{ await delay(ms); assert.equal(toolbar(shadow),null); };
  choose(w,d.querySelector('pre').firstChild,0,5); await none(30);
  w.getSelection().setBaseAndExtent(text,3,d.querySelector('.twice').firstChild,5);
  gesture(w,text.parentNode,'mouseup'); await none(30);
  const field=d.createElement('input'), last=d.querySelector('#last');
  last.append(field); field.focus();
  choose(w,last.firstChild,0,4); await none(30);
  field.remove(); d.body.focus();
  // While the mouse is down nothing shows. A keyboard selection shows the words once it settles.
  gesture(w,text.parentNode,'mousedown');
  choose(w,text,0,4,{settle:true}); await none(420);
  gesture(w,text.parentNode,'mouseup');
  await until(()=>toolbar(shadow));
  choose(w,text,5,11,{settle:true});
  await none(120);
  await until(()=>toolbar(shadow));
  gesture(w,d.body,'keydown',{key:'Escape'});
  assert.equal(toolbar(shadow),null);
  assert.equal(w.getSelection().toString(),'errors');
  gesture(w,text.parentNode,'mouseup'); await none(30);
  choose(w,text,0,4);
  await until(()=>toolbar(shadow));
  d.dispatchEvent(new w.Event('scroll'));
  assert.equal(toolbar(shadow),null);
  // While editing, Escape sends the words away and leaves the block open. Typing replaces the selection and dismisses them.
  gesture(w,byText(shadow,'Edit'));
  const heading=d.querySelector('h2');
  gesture(w,heading);
  choose(w,heading.firstChild,6,10);
  await until(()=>toolbar(shadow));
  gesture(w,heading,'keydown',{key:'Escape'});
  assert.equal(toolbar(shadow),null);
  assert.ok(d.querySelector('[data-redline-active]'),'Escape closed the block instead of the words');
  choose(w,heading.firstChild,11,15);
  await until(()=>toolbar(shadow));
  gesture(w,heading,'keydown',{key:'r'});
  assert.equal(toolbar(shadow),null);
  gesture(w,heading,'beforeinput',{data:'rest',inputType:'insertText'});
  assert.equal(heading.textContent,'Where they rest');
  // Tab reaches the words, arrows move between them, Escape gives the focus and the selection back.
  choose(w,heading.firstChild,0,5);
  const bar=await until(()=>toolbar(shadow));
  gesture(w,heading,'keydown',{key:'Tab'});
  assert.equal(shadow.activeElement,byText(bar,'Question'));
  assert.ok(d.querySelector('[data-redline-active]'),'Tab closed the block');
  gesture(w,shadow.activeElement,'keydown',{key:'ArrowRight'});
  assert.equal(shadow.activeElement,byText(bar,'Highlight'));
  gesture(w,shadow.activeElement,'keydown',{key:'End'});
  assert.equal(shadow.activeElement,byText(bar,'Reword'));
  gesture(w,shadow.activeElement,'keydown',{key:'ArrowRight'});
  assert.equal(shadow.activeElement,byText(bar,'Question'));
  gesture(w,shadow.activeElement,'keydown',{key:'Escape'});
  assert.equal(toolbar(shadow),null);
  assert.equal(d.activeElement,heading);
  assert.equal(w.getSelection().toString(),'Where');
  assert.equal(events.filter(m=>m.op==='save'&&m.kind==='note').length,0);
});
test('a moved quote needs unique context when another copy occupies its old position',async t=>{
  const before='First word, then word again.', at=before.lastIndexOf('word');
  const row={id:5,kind:'note',state:'saved',note:'Why?',before,block:{tag:'p',index:0},
    quote:'word',at,start:at,end:at+4,prefix:before.slice(0,at),suffix:before.slice(at+4)};
  const {w}=await editor(t,{rows:[row],html:'<main><h1>Moved</h1><p>New intro. First word, then <em>word</em> again.</p></main>'});
  const ranges=await until(()=>w.CSS.highlights.get('redline-note'));
  assert.equal([...ranges][0].startContainer.parentNode.localName,'em');
  const ambiguous=await editor(t,{rows:[{...row,prefix:'',suffix:''}],html:'<p>New intro. First word, then word again.</p>'});
  const pill=ambiguous.shadow.querySelector('.pill');
  assert.equal(ambiguous.w.CSS.highlights.has('redline-note'),false);
  gesture(ambiguous.w,pill.querySelector('[data-mark]'));
  await until(()=>ambiguous.shadow.querySelector('.panel')?.textContent.includes('Check this passage'));
});
test('a closed note whose words changed waits under Answered, while an open one still asks for a check',async t=>{
  const before='I like playing piano and I like playing poker.', now='I like playing piano and poker.';
  const note={kind:'note',before,block:{tag:'p',index:1,heading:'About',prev:'About'},quote:before,start:0,end:[...before].length,prefix:'',suffix:''};
  const rows=[{...note,id:8,state:'answered',note:'Repetitive',seen:'Claude',proposal:{text:now,state:'accept',version:1,change:9}},
    {...note,id:12,state:'sent',note:'Still open'}];
  const {w,shadow}=await editor(t,{rows,html:`<main><h2>About</h2><p>${now}</p></main>`});
  gesture(w,await until(()=>shadow.querySelector('.pill [data-mark]')));
  const text=(await until(()=>shadow.querySelector('.panel'))).textContent;
  assert.match(text,/Needs you.*Still open.*Answered.*Repetitive/s);
  assert.equal(text.match(/Check this passage/g)?.length,1);
});
test('a keyboard save shows the device receipt as soon as the worker commits, while the helper is unresponsive',async t=>{
  const data = {};
  function area(items) {
    return {
      get: async key => structuredClone(key === null ? items : {[key]: items[key]}),
      set: async values => Object.assign(items, structuredClone(values)),
      remove: async key => { delete items[key]; },
    };
  }
  const local = area(data), session = area({});
  let writeStarted = false, commit, disconnect, receive;
  const writing = new Promise(resolve => { commit = resolve; });
  const network = new Promise(resolve => { disconnect = resolve; });
  t.after(() => { commit(); disconnect(); });
  const write = local.set;
  local.set = async values => {
    if (Object.values(values).some(item => item.op === 'save')) { writeStarted = true; await writing; }
    return write(values);
  };
  const runtime = {id:'test', getURL:name => 'chrome-extension://test/' + name,
    onMessage:{addListener:listener => { receive = listener; }}};
  const ctx = vm.createContext({URL, AbortSignal, crypto:webcrypto, chrome:{
    runtime, storage:{local, session}, alarms:{create(){}, onAlarm:{addListener(){}}},
  }, fetch:async url => {
    if (url === runtime.getURL('connection.json')) return {json:async () => ({port:55001, key:'fixture'})};
    await network;
    throw new TypeError('Connection refused');
  }});
  ctx.importScripts = name => vm.runInContext(read('extension/' + name),ctx);
  vm.runInContext(read('extension/worker.js'),ctx);
  const sender = {id:runtime.id, tab:{id:1}, frameId:0, url:'http://localhost:9000/article.html'};
  const transport = msg => new Promise(resolve => receive(msg,sender,resolve));
  const {w,shadow} = await editor(t,{width:390, transport});
  const pill = shadow.querySelector('.pill');
  w.document.elementsFromPoint = () => [w.document.querySelector('table')];
  w.document.dispatchEvent(new w.Event('scroll'));
  assert.equal(pill.inert,false,'Edit should be visible when the narrow page first opens');
  gesture(w,byText(shadow,'Edit'));
  gesture(w,w.document.querySelector('#rich a'));
  const heading = w.document.querySelector('h2');
  gesture(w,heading);
  const word = heading.firstChild, at = word.data.indexOf('hide');
  gesture(w,heading,'pointerup');                               // the owner selects the word
  w.getSelection().setBaseAndExtent(word,at,word,at+4);
  gesture(w,heading,'keydown',{key:'r'});
  gesture(w,heading,'beforeinput',{data:'rest',inputType:'insertText'});
  gesture(w,heading,'keydown',{key:'s',metaKey:true});
  await until(() => writeStarted);
  await until(() => pill.textContent.includes('Saving…'));
  assert.equal(Object.values(data).filter(item => item.op === 'save').length,0);
  commit();
  await until(() => Object.values(data).some(item => item.op === 'save'));
  const queued = Object.values(data).filter(item => item.op === 'save');
  assert.deepEqual(queued.map(item => [item.before,item.after]),[['Where they hide','Where they rest']]);
  await until(() => pill.textContent.includes('Saved on this device'));
  assert.equal(shadow.querySelector('[aria-live]').textContent,'Saved on this device');
});
test('the local editor keeps a newer receipt across a late hello and accepts only trusted edits',async t=>{
  const {w,shadow,events,release}=await editor(t,{lang:'fr',late:true});
  const d=w.document;
  assert.equal(d.querySelector('redline-ui').shadowRoot,null);
  const edit=byText(shadow,'Modifier');
  edit.click(); assert.equal(d.documentElement.hasAttribute('data-redline-on'),false);
  gesture(w,edit); assert.equal(d.documentElement.hasAttribute('data-redline-on'),true);
  const heading=d.querySelector('h2');
  gesture(w,heading);
  const box=d.querySelector('[data-redline-active]');
  assert.ok(box);
  box.append(' unwanted content');
  box.dispatchEvent(new w.InputEvent('input',{bubbles:true,inputType:'insertText',data:'untrusted'}));
  gesture(w,box,'keydown',{key:'s',ctrlKey:true});
  await delay(40);
  assert.equal(events.filter(m=>m.op==='save').length,0);
  gesture(w,box,'keydown',{key:'Escape'});
  assert.equal(heading.textContent,'Where they hide');
  gesture(w,heading); const active=d.querySelector('[data-redline-active]');
  w.queueMicrotask = () => {};                                  // a script of the page is at work
  gesture(w,active,'beforeinput',{data:'unrequested',inputType:'insertText'});
  assert.equal(active.textContent,'Where they hide');
  w.queueMicrotask = job => job();
  gesture(w,active,'keydown',{key:'!'});
  gesture(w,active,'beforeinput',{data:'!',inputType:'insertText'});
  gesture(w,active,'keydown',{key:'s',ctrlKey:true});
  await until(()=>events.some(m=>m.op==='save'));
  assert.equal(events.find(m=>m.op==='save').after,'Where they hide!');
  assert.ok(events.find(m=>m.op==='save').sample.words>0);
  await until(()=>byText(shadow,'Enregistré sur cet appareil'));
  release();
  await new Promise(resolve=>w.requestAnimationFrame(()=>w.requestAnimationFrame(resolve)));
  assert.ok(w.CSS.highlights.has('redline-phrases'));
  assert.ok(byText(shadow,'Enregistré sur cet appareil'),'An older hello erased the newer device receipt');
});
test('edits that wait for their turn go out at once when the page is left',async t=>{
  let answer;
  const held=new Promise(done=>{answer=done;});                 // the browser is busy: it does not answer the first save
  const {w,shadow,events}=await editor(t,{transport:async m=>{
    if(m.op!=='save')return {changes:[],policy:'on'};
    await held;
    return {change:{...m,id:m.id??'local-'+m.token,state:'saved',device:true}};
  }});
  const d=w.document, saves=()=>events.filter(m=>m.op==='save');
  gesture(w,byText(shadow,'Edit'));
  const type=(el,text)=>{
    gesture(w,el);
    const box=d.querySelector('[data-redline-active]');
    for(const key of text) { gesture(w,box,'keydown',{key}); gesture(w,box,'beforeinput',{data:key,inputType:'insertText'}); }
    return box;
  };
  const [first,second]=d.querySelectorAll('h2'), third=d.querySelector('p.twice');
  gesture(w,type(first,'!'),'keydown',{key:'Enter'});
  await until(()=>saves().length===1);
  gesture(w,type(second,'?'),'keydown',{key:'Enter'});
  gesture(w,type(first,'!'),'keydown',{key:'Enter'});           // the first block again, before its first save is answered
  type(third,'...');                                            // and a block that is still open
  await delay(30);
  assert.equal(saves().length,1);
  w.dispatchEvent(new w.Event('beforeunload',{cancelable:true}));
  const [a,...rest]=saves();
  assert.deepEqual(rest.map(m=>[m.after,m.id]),[['What to do?',undefined],['Where they hide!!','local-'+a.token],[third.textContent,undefined]]);
  assert.equal(new Set([a,...rest].map(m=>m.id??m.token)).size,4);
  answer();                                                     // the page stays after all: nothing is sent twice
  await delay(60);
  assert.equal(saves().length,4);
  assert.match(shadow.querySelector('.pill').textContent,/^Saved on this device/);
  assert.deepEqual([first,second,third].map(el=>el.textContent),['Where they hide!!','What to do?',saves().find(m=>/\.\.\.$/.test(m.after)).after]);
});
test('a page that is drawn again while an edit is being saved keeps the edit, and undo still finds it',async t=>{
  let answer, held=new Promise(done=>{answer=done;});
  const rows=[], {w,shadow,events}=await editor(t,{transport:async m=>{
    if(m.op==='drop'){rows.length=0; return {};}
    if(m.op!=='save')return {changes:structuredClone(rows),policy:'on'};
    await held;
    const change={...m,id:7,client:m.id??'local-'+m.token,state:'saved'};
    rows.splice(0,1,change); return {change};
  }});
  const d=w.document, main=d.querySelector('main'), heading=()=>d.querySelector('main h2').textContent;
  const redraw=async()=>{ const copy=d.importNode(new w.DOMParser().parseFromString(read('tests/site/article.html'),'text/html').querySelector('main'),true); d.querySelector('main').replaceWith(copy); await delay(450); };
  gesture(w,byText(shadow,'Edit'));
  const type=text=>{ gesture(w,d.querySelector('main h2')); const box=d.querySelector('[data-redline-active]');
    for(const key of text) { gesture(w,box,'keydown',{key}); gesture(w,box,'beforeinput',{data:key,inputType:'insertText'}); }
    gesture(w,box,'keydown',{key:'Enter'}); };
  type('!');
  await until(()=>events.some(m=>m.op==='save'));
  await redraw();
  assert.notEqual(d.querySelector('main'),main);
  assert.equal(heading(),'Where they hide!');                   // the save has no answer yet
  answer(); await delay(60);
  assert.equal(heading(),'Where they hide!');
  held=new Promise(done=>{answer=done;});
  type('?');                                                    // a second wording, drawn again before its answer
  await until(()=>events.filter(m=>m.op==='save').length===2);
  await redraw();
  assert.equal(heading(),'Where they hide!?');
  answer(); await delay(60);
  assert.equal(heading(),'Where they hide!?');
  assert.equal(events.filter(m=>m.op==='save')[1].id,7);
  gesture(w,d.body,'keydown',{key:'z',metaKey:true});
  assert.equal(heading(),'Where they hide!');
});
test('a note that is being written opens again on its words when the site loads the page again',async t=>{
  let kept;
  const transport=async m=>{
    if(m.op==='keep-open'){kept=m.value??undefined; return {};}
    if(m.op==='save')return {change:{...m,id:3,state:'saved'}};
    return {changes:[],policy:'on',...(m.op==='local'&&{open:structuredClone(kept)})};
  };
  const write=(w,field,text)=>{ for(const data of text) { gesture(w,field,'beforeinput',{data,inputType:'insertText'}); field.setRangeText(data,field.selectionStart,field.selectionEnd,'end'); gesture(w,field,'input',{data,inputType:'insertText'}); } };
  const one=await editor(t,{transport});
  gesture(one.w,byText(one.shadow.querySelector('.pill'),'Note'));
  gesture(one.w,one.w.document.querySelectorAll('h2')[1]);
  gesture(one.w,byText(one.shadow.querySelector('.composer'),'Reword'));
  write(one.w,one.shadow.querySelector('textarea'),'Too vague');
  assert.deepEqual([kept.note,kept.intent,kept.caret],['Too vague','reword',9]);
  // the same page, with another passage before this one
  const html=read('tests/site/article.html').replace('<h2>','<h2>A new part</h2><p>With its own words.</p><h2>');
  const two=await editor(t,{transport,html}), box=await until(()=>two.shadow.querySelector('.composer'));
  assert.equal(box.querySelector('q').textContent,'What to do');
  assert.equal(byText(box,'Reword').getAttribute('aria-pressed'),'true');
  const field=box.querySelector('textarea');
  assert.equal(two.shadow.activeElement,field);
  write(two.w,field,', no?');
  assert.equal(field.value,'Too vague, no?');
  gesture(two.w,field,'keydown',{key:'Enter'});
  const saved=await until(()=>two.events.find(m=>m.op==='save'));
  assert.deepEqual([saved.note,saved.intent,saved.before,saved.quote],['Too vague, no?','reword','What to do','What to do']);
  await until(()=>!two.shadow.querySelector('.composer'));
  assert.equal(kept,undefined);
  const three=await editor(t,{transport,html}); await delay(60);
  assert.equal(three.shadow.querySelector('.composer'),null);
});
test('a note and tracked wording share a margin; E edits, Enter accepts the exact revision',async t=>{
  const before='Where they hide', row={id:17,kind:'note',state:'sent',reply:'The heading can be shorter.',before,before_segs:[[before,[]]],
    after:'',quote:'they hide',note:'Shorter?',block:{tag:'h2',index:7},proposal:{text:'Where errors hide',version:2,state:'pending'}};
  const {w,shadow,events}=await editor(t,{rows:[row]});
  const bar=await until(()=>shadow.querySelector('.bar'));
  gesture(w,bar); const card=await until(()=>shadow.querySelector('.card'));
  assert.match(card.textContent,/Shorter\?/); assert.match(card.textContent,/The heading can be shorter/);
  assert.ok(card.querySelector('del'));assert.ok(card.querySelector('ins'));
  gesture(w,card.querySelector('button'),'keydown',{key:'e'});
  const field=card.querySelector('textarea');assert.equal(field.hidden,false);
  fill(w,field,'Where errors recur');gesture(w,field,'keydown',{key:'Enter'});
  await until(()=>events.some(m=>m.op==='decision'));
  const decision=events.find(m=>m.op==='decision');
  assert.deepEqual([decision.id,decision.choice,decision.text,decision.version],[17,'edit','Where errors recur',2]);
});
test('opening a proposal from the phone list reveals its passage and gives its keyboard controls focus',async t=>{
  const before = 'What to do';
  const row = {id:25, kind:'note', state:'review', agent_started:true, before, before_segs:[[before,[]]],
    quote:before, note:'', proposal:{text:'What happens next',version:1,state:'pending'}};
  const {w,shadow,events} = await editor(t,{width:390, rows:[row]});
  const heading = w.document.querySelectorAll('h2')[1];
  let scrolled = false;
  heading.getBoundingClientRect = () => ({top:scrolled ? 300 : 1300, bottom:scrolled ? 340 : 1340, left:24, right:366, width:342, height:40});
  heading.scrollIntoView = ({behavior}) => {
    scrolled = true;
    w.setTimeout(() => w.document.dispatchEvent(new w.Event('scroll')),behavior === 'smooth' ? 45 : 0);
  };
  gesture(w,byText(shadow,'Wording to review'));
  gesture(w,await until(() => byText(shadow,'View reply')));
  const card = await until(() => shadow.querySelector('.card'));
  await delay(65);
  assert.ok(scrolled);
  assert.equal(shadow.querySelector('.panel'),null,'The changes list is covering the proposal');
  assert.ok(card.isConnected && card.contains(shadow.activeElement),'Focus should land in the visible proposal');
  gesture(w,shadow.activeElement,'keydown',{key:'e'});
  const field = card.querySelector('textarea');
  assert.equal(shadow.activeElement,field);
  fill(w,field,'Next steps');
  gesture(w,field,'keydown',{key:'Enter'});
  const choice = await until(() => events.find(message => message.op === 'decision'));
  assert.deepEqual([choice.id,choice.text],[25,'Next steps']);
});
test('a jsdom edit survives a closed page and reaches the live helper, CLI and source finder',async t=>{
  const net=require('node:net'), os=require('node:os'), {execFileSync}=require('node:child_process');
  const reserve=net.createServer();
  await new Promise(resolve=>reserve.listen(0,'127.0.0.1',resolve));
  const port=reserve.address().port;await new Promise(r=>reserve.close(r));
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'redline-jsdom-')), project=fs.realpathSync(temp);
  const env={...process.env,REDLINE_HOME:path.join(project,'private'),REDLINE_NOTES:'',REDLINE_PORT:String(port),REDLINE_EXTENSION:path.join(project,'ext')};
  fs.cpSync(path.join(__dirname,'../extension'),env.REDLINE_EXTENSION,{recursive:true});
  fs.copyFileSync(path.join(__dirname,'site/article.html'),path.join(project,'article.html'));
  const cli=(...args)=>execFileSync(path.join(__dirname,'../redline'),args,{env,cwd:project,encoding:'utf8'});
  t.after(()=>{try{cli('stop');}finally{fs.rmSync(temp,{recursive:true,force:true});}});
  const storage=memoryStorage(), origin='http://localhost:9000';
  const deliver=async m=>{
    try {
      const conn=JSON.parse(fs.readFileSync(path.join(env.REDLINE_EXTENSION,'connection.json')));
      const r=await fetch('http://127.0.0.1:'+conn.port+'/api',{method:'POST',headers:{'Content-Type':'application/json','X-Redline-Key':conn.key},body:JSON.stringify(m)});
      return r.ok?await r.json():{refused:String(r.status)};
    } catch {return {offline:true};}
  };
  function client() {
    const box=outbox(storage,deliver);
    return {transport:m=>m.op==='editing'?{}:box.call({...m,origin})};
  }
  cli('map',origin+'/',project);
  const first=await editor(t,client());
  gesture(first.w,byText(first.shadow,'Edit'));
  const el=first.w.document.querySelector('h2');gesture(first.w,el);
  gesture(first.w,el,'keydown',{key:'!'});
  gesture(first.w,el,'beforeinput',{data:'!',inputType:'insertText'});
  gesture(first.w,el,'keydown',{key:'s',ctrlKey:true});
  await until(()=>first.shadow.querySelector('.pill').textContent.includes('Saved on this device'));
  first.w.close();
  const second=await editor(t,client());
  await until(()=>second.w.document.querySelector('h2').textContent==='Where they hide!');
  cli('start');
  second.w.dispatchEvent(new second.w.Event('focus'));
  const replayed=await until(()=>JSON.parse(cli('pending','--unsent','--json')).changes.find(c=>c.after==='Where they hide!'));
  assert.equal(replayed.state,'saved');
  assert.equal(JSON.parse(cli('pending','--json')).changes.length,0);
  gesture(second.w,byText(second.shadow,'Send'));
  await until(()=>JSON.parse(cli('pending','--json')).changes.length===1);
  const change=JSON.parse(cli('pending','--json')).changes[0];
  assert.deepEqual([change.before,change.after,change.source.places[0].file],['Where they hide','Where they hide!','article.html']);
  const e=change.source.places[0].edits[0],file=path.join(project,'article.html');
  fs.writeFileSync(file,fs.readFileSync(file,'utf8').replace(e.old,e.new));cli('done',String(change.id));
  const saved=JSON.parse(cli('export'));
  assert.equal(saved.drafts[0].corrections,1);
  assert.equal(saved.changes[0].state,'applied');
});
// Exercise the shipped helper and CLI without a listening socket.
function queueProject(t) {
  const {execFileSync}=require('node:child_process'), os=require('node:os');
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'redline-queue-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const origin='http://localhost:9000', home=path.join(dir,'.private');
  const env={...process.env,REDLINE_HOME:home,REDLINE_NOTES:'',REDLINE_PORT:String(freePort()),CODEX_THREAD_ID:'queue-test'};
  const bin=path.join(home,'bin');
  fs.mkdirSync(bin,{recursive:true});
  env.PATH=bin+path.delimiter+env.PATH;
  const python=execFileSync('python3',['-c','import sys; print(sys.executable)'],{encoding:'utf8'}).trim();
  for (const name of ['claude','codex']) fs.writeFileSync(path.join(bin,name),'#!'+python+'\n'+read('tests/fake_agent.py'),{mode:0o700});
  fs.writeFileSync(path.join(bin,'mode'),'ok');
  const cli=(...args)=>execFileSync(path.join(__dirname,'../redline'),args.map(String),{env,cwd:dir,encoding:'utf8'});
  cli('map',origin+'/',dir);
  fs.writeFileSync(path.join(dir,'article.md'),'Where they hide\n\nWhat to do');
  const api=(m,worker=false)=>JSON.parse(execFileSync('python3',['-c',`
import json,sys
from redlinelib import server
msg = json.load(sys.stdin)
print(json.dumps(server.extension_edit(msg) if sys.argv[1] == "worker" else server.answer("http://localhost:9000", msg)))
`,worker?'worker':'page'],{env,cwd:path.join(__dirname,'..'),input:JSON.stringify({path:'/article.html',...m}),encoding:'utf8'}));
  api({op:'policy',value:'on'});
  const note=(fields={})=>api({op:'save',kind:'note',intent:'question',before:'Where they hide',quote:'they',
    note:'What is the source?',block:{tag:'h2'},...fields}).change;
  const transport=m=>['local','editing','wording'].includes(m.op)?{}:['apply','apply-page','undo-run','redo-run'].includes(m.op)?api({...m,origin},true):api(m);
  // The desk test uses the real API. Both executable paths point into this disposable folder.
  const owner=m=>JSON.parse(execFileSync('python3',['-c',String.raw`
import json,sys,threading
from redlinelib import review
print(json.dumps(review.api(json.load(sys.stdin))))
for thread in threading.enumerate():
    if thread.name.startswith("run-"):
        thread.join(5)
`],{env,cwd:path.join(__dirname,'..'),input:JSON.stringify(m),encoding:'utf8'}));
  transport.helper=true;                                       // the extension puts its queue in between
  return {api,note,cli,home,transport,owner};
}

function replaceWord(w, box, word, data) {
  gesture(w,box);
  const text=box.firstChild, start=text.data.indexOf(word);
  assert.ok(start>=0);
  gesture(w,box,'pointerup');
  w.getSelection().setBaseAndExtent(text,start,text,start+word.length);
  gesture(w,box,'keydown',{key:data[0]});
  gesture(w,box,'beforeinput',{data,inputType:'insertText'});
}

test('the owner goes on from a wording that the agent has just written, and can take it back',async t=>{
  for(const how of ['typed through the redraw','typed after','taken back once','taken back','saved in mid-sentence']) {
    const {api,cli,home,transport}=queueProject(t), file=path.join(path.dirname(home),'article.md'), page=read('tests/site/article.html');
    fs.writeFileSync(file,'## Where they hide\n\nWhat to do\n');
    const {w,shadow}=await editor(t,{queue:true,transport:async m=>{ const reply=transport(m); await delay(20); return reply; }}), d=w.document, heading=()=>d.querySelector('main h2');
    const open=()=>api({op:'poll'}).changes.filter(c=>['saved','sent'].includes(c.state)), settled=async()=>{ for(let i=0;i<8;i++) await delay(40); };
    const agent=()=>{ const [c]=JSON.parse(cli('pending','--json')).changes; return ()=>{ fs.writeFileSync(file,fs.readFileSync(file,'utf8').replace(c.before,c.after)); cli('done',String(c.id)); }; };
    gesture(w,byText(shadow,'Edit')); typeIn(w,heading(),'!'); press(w,'Enter'); await settled();
    gesture(w,byText(shadow,'Send')); await settled();
    const write=agent();                                       // it has read "Where they hide!"
    if(how==='typed through the redraw') {
      typeIn(w,heading(),' Now'); write();
      d.querySelector('main').innerHTML=new w.DOMParser().parseFromString(page.replace('Where they hide','Where they hide!'),'text/html').querySelector('main').innerHTML;
      for(let i=0;i<100&&!d.querySelector('[data-redline-active]');i++) await delay(20);
      typeIn(w,d.querySelector('[data-redline-active]'),' then'); press(w,'Enter');
    } else if(how==='saved in mid-sentence') {
      const box=typeIn(w,heading(),' Now'); write(); d.dispatchEvent(new w.Event('visibilitychange')); await settled();
      press(w,'s',{metaKey:true}); await settled();
      assert.equal(d.querySelector('[data-redline-active]'),box);
      for(const key of ' then') { gesture(w,box,'keydown',{key}); gesture(w,box,'beforeinput',{data:key,inputType:'insertText'}); } press(w,'Enter');
    } else {
      write(); typeIn(w,heading(),' Now'); press(w,'Enter'); await settled();
      if(how==='typed after') { typeIn(w,heading(),' then'); press(w,'Enter'); }
      else { press(w,'z',{metaKey:true}); await settled(); if(how==='taken back') press(w,'z',{metaKey:true}); }
    }
    await settled(); await settled();
    const wanted={'taken back':'Where they hide','taken back once':'Where they hide!'}[how]??'Where they hide! Now then';
    assert.deepEqual([how,...open().map(c=>[c.before,c.after,!!c.apply])],[how,...(how==='taken back once'?[]:[['Where they hide!',wanted,true]])]);
    assert.equal(heading().textContent,wanted,how);
    w.close();
  }
});

test('⌘Z while Apply is on its way takes the edit back in the file',async t=>{
  const {home,transport}=queueProject(t), file=path.join(path.dirname(home),'article.md'), text=()=>fs.readFileSync(file,'utf8');
  fs.writeFileSync(file,'## Where they hide\n\nWhat to do\n');
  let answer;
  const {w,shadow,events}=await editor(t,{queue:true,transport:m=>{
    const reply=transport(m);
    return m.op==='apply'?new Promise(done=>{ answer=()=>done(reply); }):reply;
  }}), [heading,next]=w.document.querySelectorAll('main h2');
  gesture(w,byText(shadow,'Edit')); typeIn(w,heading,'!'); press(w,'Enter',{metaKey:true});
  await until(()=>answer); assert.ok(text().startsWith('## Where they hide!'));
  press(w,'z',{metaKey:true});
  typeIn(w,next,'?'); press(w,'Enter'); answer();
  await until(()=>events.some(m=>m.op==='undo-run'||m.op==='drop'));
  assert.deepEqual([heading.textContent,text().split('\n')[0],next.textContent],['Where they hide','## Where they hide','What to do?']);
});

test('⌘↩ writes the next passage too when the answer to the first Apply comes in between',async t=>{
  const {home,transport}=queueProject(t), file=path.join(path.dirname(home),'article.md'), text=()=>fs.readFileSync(file,'utf8');
  fs.writeFileSync(file,'## Where they hide\n\n## What to do\n');
  let applied, saved, saves=0;
  const {w,shadow}=await editor(t,{queue:true,transport:m=>{
    const reply=transport(m);
    if(m.op==='apply'&&!applied) return new Promise(done=>{ applied=()=>done(reply); });
    if(m.op==='save'&&++saves===2) return new Promise(done=>{ saved=()=>done(reply); });
    return saved&&m.op==='poll'&&!m.flush?delay(200).then(()=>reply):reply;
  }}), [heading,next]=w.document.querySelectorAll('main h2');
  gesture(w,byText(shadow,'Edit')); typeIn(w,heading,'!'); press(w,'Enter',{metaKey:true}); await until(()=>applied);
  typeIn(w,next,'?'); press(w,'Enter',{metaKey:true}); await until(()=>saved);
  applied(); await delay(50); saved();
  await until(()=>text()==='## Where they hide!\n\n## What to do?\n');
});

test('typing before Undo answers goes on from the words it puts back',async t=>{
  const {home,transport}=queueProject(t), file=path.join(path.dirname(home),'article.md');
  fs.writeFileSync(file,'## Where they hide\n\nWhat to do\n');
  let answer;
  const {w,shadow,events}=await editor(t,{queue:true,transport:m=>{
    const reply=transport(m);
    return m.op==='undo-run'?new Promise(done=>{ answer=()=>done(reply); }):reply;
  }}), heading=w.document.querySelector('main h2');
  gesture(w,byText(shadow,'Edit')); typeIn(w,heading,'!'); press(w,'Enter',{metaKey:true});
  await until(()=>events.some(m=>m.op==='apply')); press(w,'z',{metaKey:true}); await until(()=>answer);
  typeIn(w,heading,' Now '); answer(); await delay(50); typeIn(w,null,'please'); press(w,'Enter',{metaKey:true});
  await until(()=>events.filter(m=>m.op==='save').length===2);
  const {before,after}=events.findLast(m=>m.op==='save');
  assert.deepEqual([before,after],['Where they hide','Where they hide Now please']);
  await until(()=>fs.readFileSync(file,'utf8').startsWith('## Where they hide Now please\n'));
});

test('two times ⌘Z takes back what was typed after an Apply, then what is in the file',async t=>{
  const {api,home,transport}=queueProject(t), file=path.join(path.dirname(home),'article.md'), text=()=>fs.readFileSync(file,'utf8');
  fs.writeFileSync(file,'## Where they hide\n\nWhat to do\n');
  const {w,shadow}=await editor(t,{queue:true,transport}), heading=w.document.querySelector('main h2'), settled=async()=>{ for(let i=0;i<8;i++) await delay(40); };
  gesture(w,byText(shadow,'Edit')); typeIn(w,heading,'!'); press(w,'Enter',{metaKey:true}); await until(()=>text().startsWith('## Where they hide!')); await settled();
  typeIn(w,heading,' Now'); press(w,'Enter'); await settled();
  assert.equal(api({op:'poll'}).changes.filter(c=>c.state==='saved').length,1);
  press(w,'z',{metaKey:true}); await settled(); assert.equal(heading.textContent,'Where they hide!');
  press(w,'z',{metaKey:true}); await settled();
  assert.deepEqual([heading.textContent,text().split('\n')[0],api({op:'poll'}).changes.filter(c=>c.state==='saved').length],['Where they hide','## Where they hide',0]);
});

test('inline Apply edits only the imported string in an assembled Astro paragraph',async t=>{
  const {home,transport}=queueProject(t), pages=path.join(path.dirname(home),'src/pages');
  fs.mkdirSync(pages,{recursive:true});
  const data=path.join(pages,'copy.ts'), page=path.join(pages,'home.astro');
  const template="---\nimport { intro } from './copy';\n---\n<p>{intro} <b>{title}</b> today.</p>";
  fs.writeFileSync(page,template);
  fs.writeFileSync(data,"export const intro = 'Try the simple game';");
  fs.writeFileSync(path.join(pages,'unused.astro'),'<p>Try the simple game</p>');
  const {w,shadow}=await editor(t,{url:'http://localhost:9000/home/',transport,
    html:'<main><p>Try the simple game <b>Harbour</b> today.</p></main>'});
  const p=w.document.querySelector('p');
  gesture(w,byText(shadow,'Edit'));
  replaceWord(w,p,'simple','new');
  gesture(w,p,'keydown',{key:'Enter'});
  const inline=await until(()=>toolbar(shadow));
  gesture(w,inline.firstChild);
  await until(()=>fs.readFileSync(data,'utf8')==="export const intro = 'Try the new game';");
  assert.equal(fs.readFileSync(page,'utf8'),template);
  assert.equal(fs.readFileSync(path.join(pages,'unused.astro'),'utf8'),'<p>Try the simple game</p>');
});

test('inline Apply survives a direct write, hot reload and a rescan of the next live wording',async t=>{
  const {home,api,transport}=queueProject(t), file=path.join(path.dirname(home),'article.md');
  const first='LLMs, with bots next.', before='LLMs, with robots next.', after='LLMs, and robots next.';
  fs.writeFileSync(file,first);
  const {w,shadow,events}=await editor(t,{html:'<main><p>'+first+'</p></main>',transport});
  const d=w.document, main=d.querySelector('main');
  gesture(w,byText(shadow,'Edit'));
  let p=main.firstChild;
  replaceWord(w,p,'bots','robots');
  gesture(w,p,'keydown',{key:'Enter'});
  const inline=await until(()=>toolbar(shadow));
  assert.deepEqual([inline.textContent,inline.style.top,inline.style.left],['Apply','132px','626px']);
  inline.firstChild.click();
  assert.equal(fs.readFileSync(file,'utf8'),first);
  gesture(w,inline.firstChild);
  await until(()=>fs.readFileSync(file,'utf8')===before);
  await until(()=>!toolbar(shadow));
  main.innerHTML='<p>'+before+'</p>';
  await delay(410);
  p=main.firstChild;
  replaceWord(w,p,'with','and');
  gesture(w,d.body);
  await until(()=>toolbar(shadow));
  assert.equal(events.filter(m=>m.op==='save').at(-1).before,before);
  // A framework copied the preview into new nodes, without changing the file.
  main.innerHTML='<p>'+after+'</p>';
  await until(()=>events.some(m=>m.op==='shown'));
  const [applied,saved]=api({op:'poll'}).changes;
  assert.equal(applied.state,'applied');
  assert.equal(saved.state,'saved');
  assert.ok(saved.apply.proof);
  assert.equal(fs.readFileSync(file,'utf8'),before);
  assert.equal((await until(()=>toolbar(shadow))).textContent,'Apply');
  gesture(w,d.body,'keydown',{key:'Escape'});
  assert.equal(toolbar(shadow),null);
  replaceWord(w,main.firstChild,'and','then');
  gesture(w,main.firstChild,'keydown',{key:'s',metaKey:true});
  await until(()=>toolbar(shadow));
  assert.equal(events.filter(m=>m.op==='save').at(-1).before,before);
  assert.equal(api({op:'poll'}).changes.length,2);
  d.dispatchEvent(new w.Event('scroll'));
  assert.equal(toolbar(shadow),null);
});

test('Cmd and Ctrl Enter apply only the active or last finished edit, including a device receipt',async t=>{
  const {api,home,transport}=queueProject(t), file=path.join(path.dirname(home),'article.md');
  fs.writeFileSync(file,'## Where they hide\n\nWhat to do');
  const origin='http://localhost:9000', box=outbox(memoryStorage(),async m=>api(m));
  const {w,shadow,events}=await editor(t,{html:'<main><h2>Where they hide</h2><p>What to do</p></main>',
    transport:m=>['save','poll','draft'].includes(m.op)?box.call({...m,origin}):transport(m)});
  const d=w.document, heading=d.querySelector('h2'), para=d.querySelector('p');
  gesture(w,byText(shadow,'Edit'));
  replaceWord(w,heading,'hide','rest');
  gesture(w,heading,'keydown',{key:'Enter',metaKey:true});
  await until(()=>fs.readFileSync(file,'utf8')==='## Where they rest\n\nWhat to do');
  replaceWord(w,para,'do','read');
  gesture(w,para,'keydown',{key:'Enter'});
  gesture(w,d.body,'keydown',{key:'Enter',ctrlKey:true});
  await until(()=>fs.readFileSync(file,'utf8')==='## Where they rest\n\nWhat to read');
  assert.equal(events.filter(m=>m.op==='apply').length,2);
  assert.ok(events.some(m=>m.op==='poll'&&m.flush));
});

test('French pill applies the exact saved edits on this page and reports the skipped one',async t=>{
  const {api,transport,home,owner}=queueProject(t), file=path.join(path.dirname(home),'article.md');
  for (const [before,after] of [['Where they hide','Where they rest'],['What to do','What to read'],['Missing','Later']])
    api({op:'save',kind:'edit',before,after,before_segs:[[before,[]]],after_segs:[[after,[]]]});
  const {w,shadow,events}=await editor(t,{transport,lang:'fr'});
  const pill=shadow.querySelector('.pill'), apply=byText(pill,'Appliquer');
  assert.equal(apply.nextSibling.textContent,'Envoyer');
  gesture(w,apply);
  await until(()=>pill.textContent.includes('appliqué 2 et en a ignoré 1'));
  assert.equal(events.find(m=>m.op==='apply-page').edits.length,2);
  assert.equal(fs.readFileSync(file,'utf8'),'Where they rest\n\nWhat to read');
  assert.equal(owner({op:'history'}).runs.length,2);
  assert.equal(api({op:'poll'}).changes.at(-1).state,'saved');
});

test('only an exact edit offers Apply in the margin and Changes. A trusted click writes, undoes and redoes it',async t=>{
  const {api,home,transport,owner}=queueProject(t), file=path.join(path.dirname(home),'article.md');
  const before='Where they hide',after='Where they gather';
  fs.writeFileSync(file,'## '+before+'\n\n## What to do\n\n## What to do');
  for (const [a,b] of [[before,after],['What to do','Next steps']])
    api({op:'save',kind:'edit',before:a,after:b,before_segs:[[a,[]]],after_segs:[[b,[]]],block:{tag:'h2'}});
  let listen;
  const chrome={runtime:{id:'test',getURL:s=>'chrome-extension://test/'+s,onMessage:{addListener:fn=>{listen=fn;}}},
    alarms:{create(){},onAlarm:{addListener(){}}}};
  const worker=vm.createContext({chrome,importScripts(){},URL,AbortSignal,fetch:async(url,req)=>{
    if(url.endsWith('connection.json'))return {json:async()=>({port:55349,key:'fixture'})};
    assert.equal(req.headers['X-Redline-Key'],'fixture');
    const m=JSON.parse(req.body);
    assert.equal(m.origin,'http://localhost:9000');
    assert.equal(m.path,'/article.html');
    return {ok:true,json:async()=>api(m,true)};
  }});
  vm.runInContext(read('extension/outbox.js'),worker);
  vm.runInContext(read('extension/worker.js'),worker);
  const sender={id:'test',url:'http://localhost:9000/article.html',frameId:0};
  const throughWorker=m=>['apply','undo-run','redo-run'].includes(m.op)?
    new Promise(resolve=>listen(m,sender,resolve)):transport(m);
  const {w,shadow,events}=await editor(t,{transport:throughWorker});
  const cardButton=label=>shadow.querySelector('.card') && byText(shadow.querySelector('.card'),label);
  gesture(w,await until(()=>shadow.querySelector('.bar')));
  const apply=await until(()=>cardButton('Apply'));
  assert.ok(cardButton('Restore'));
  apply.click();
  assert.ok(!events.some(m=>m.op==='apply'));
  gesture(w,apply);
  const undo=await until(()=>cardButton('Undo'));
  assert.match(shadow.querySelector('.card').textContent,/Applied/);
  assert.ok(!cardButton('Restore'));
  assert.ok(fs.readFileSync(file,'utf8').startsWith('## '+after));
  gesture(w,undo);
  await until(()=>cardButton('Redo'));
  assert.ok(!cardButton('Apply') && !cardButton('Restore'));
  assert.equal(w.document.querySelector('h2').textContent,before);
  assert.ok(fs.readFileSync(file,'utf8').startsWith('## '+before));
  gesture(w,w.document.body,'keydown',{key:'l',ctrlKey:true,shiftKey:true});
  const panel=await until(()=>shadow.querySelector('.panel'));
  await until(()=>byText(panel,'Redo'));
  const rows=panel.querySelectorAll('.row');
  assert.equal(rows.length,2);
  assert.ok(byText(rows[0],'Restore') && !byText(rows[0],'Apply'));
  assert.ok(byText(rows[1],'Redo') && !byText(rows[1],'Apply') && !byText(rows[1],'View diff') && !byText(rows[1],'Restore'));
  gesture(w,byText(panel,'Redo'));
  await until(()=>byText(shadow,'Undo'));
  assert.ok(fs.readFileSync(file,'utf8').startsWith('## '+after));
  assert.equal(owner({op:'history'}).runs.length,1);
  // The next wording of the same heading owns the margin after a rebuild.
  gesture(w,w.document.body,'keydown',{key:'l',ctrlKey:true,shiftKey:true});
  gesture(w,byText(shadow,'Edit'));
  const heading=w.document.querySelector('h2');
  gesture(w,heading);
  gesture(w,heading,'keydown',{key:'!'});
  gesture(w,heading,'beforeinput',{data:'!',inputType:'insertText'});
  gesture(w,heading,'keydown',{key:'s',ctrlKey:true});
  assert.equal((await until(()=>events.find(m=>m.op==='save'))).before,after);
  const reopened=await editor(t,{transport,html:read('tests/site/article.html').replace(before,after)});
  assert.equal(reopened.w.document.querySelector('h2').textContent,after+'!');
});

test('French actions on a sent edit survive a rebuild and the desk can apply it',async t=>{
  const {api,home,transport,owner}=queueProject(t),file=path.join(path.dirname(home),'article.md');
  const before='What to do',after='Next steps';
  api({op:'save',kind:'edit',before,after,before_segs:[[before,[]]],after_segs:[[after,[]]]});
  api({op:'send'});
  const article=await editor(t,{lang:'fr',transport});
  gesture(article.w,await until(()=>article.shadow.querySelector('.bar')));
  await until(()=>byText(article.shadow,'Appliquer'));
  const w=windowFor(read('review/index.html'),'http://127.0.0.1:55349/review#private','fr'),d=w.document;
  t.after(()=>w.close());
  w.fetch=async (url,req)=>({ok:true,json:async()=>owner(JSON.parse(req.body))});
  w.loadScript('extension/language.js');w.loadScript('review/review.js');
  await until(()=>d.querySelector('#content .help'));
  gesture(w,byText(d,'Modifications'));
  gesture(w,await until(()=>byText(d,'Appliquer')));
  await until(()=>byText(d,'Annuler'));
  assert.match(d.body.textContent,/Vous/);
  assert.match(fs.readFileSync(file,'utf8'),/Next steps/);
  const rebuilt=await editor(t,{lang:'fr',html:read('tests/site/article.html').replace(before,after),
    transport:m=>m.op==='undo-run'?api({...m,origin:'http://localhost:9000'},true):transport(m)});
  gesture(rebuilt.w,await until(()=>rebuilt.shadow.querySelector('.bar')));
  gesture(rebuilt.w,await until(()=>byText(rebuilt.shadow,'Annuler')));
  await until(()=>byText(rebuilt.shadow,'Rétablir'));
  assert.match(fs.readFileSync(file,'utf8'),/What to do/);
});

async function openNotes(w,shadow) {
  gesture(w,w.document.body,'keydown',{key:'l',ctrlKey:true,shiftKey:true});
  gesture(w,await until(()=>byText(shadow,'Notes')));
  return until(()=>shadow.querySelector('.panel input[type=checkbox][aria-label]') && shadow.querySelector('.panel'));
}

test('Notes filters, Space, numbered and merged previews, selected send and final answers use the same helper',async t=>{
  const {note,api,cli,home,transport}=queueProject(t);
  const a=note(), b=note({path:'/other',intent:'highlight',note:'',quote:'hide'}), c=note({intent:'change',note:'Add a date.'});
  const edit=api({op:'save',kind:'edit',before:'What to do',after:'Next steps',before_segs:[['What to do',[]]],after_segs:[['Next steps',[]]]}).change;
  const {w,shadow,events}=await editor(t,{transport});
  let copied;
  Object.defineProperty(w.navigator,'clipboard',{value:{writeText:async text=>{copied=text;}}});
  await openNotes(w,shadow);
  const check=id=>shadow.querySelector('[aria-label="Select note '+id+'"]');
  const filter=(label,value)=>{
    const selector=shadow.querySelector('[aria-label="'+label+'"]');
    selector.value=value;gesture(w,selector,'change');
  };
  const profile=shadow.querySelector('[aria-label="Agent profile"]');
  assert.equal(profile.value,'claude');
  assert.equal(profile.options.length,2);
  assert.match(shadow.querySelector('.panel').textContent,/“they”What is the source\?/);
  gesture(w,check(a.id));
  assert.ok(check(a.id).checked);
  check(b.id).focus();
  gesture(w,check(b.id),'keydown',{key:' '});
  assert.equal(check(b.id).checked,true);
  assert.equal(w.document.activeElement.localName,'redline-ui');
  assert.match(shadow.querySelector('.panel').textContent,/2 selected2 prompts/);
  filter('All intents','highlight');
  await until(()=>!check(a.id));
  assert.ok(check(b.id).checked);
  filter('All intents','');
  await until(()=>check(a.id));
  filter('All pages','http://localhost:9000/article.html');
  await until(()=>!check(b.id));
  assert.ok(check(a.id).checked);
  gesture(w,byText(shadow,'Preview'));
  const preview=()=>shadow.querySelector('textarea[aria-label="Prompt preview"]');
  await until(()=>preview());
  assert.equal(preview().value+'\n',cli('prompt',a.id,b.id));
  assert.equal(events.filter(m=>m.op==='send').length,0);
  gesture(w,shadow.querySelector('footer input'));
  assert.equal(preview(),null);
  assert.match(shadow.querySelector('footer').textContent,/2 selected1 prompt/);
  gesture(w,byText(shadow,'Copy prompt'));
  await until(()=>copied);
  assert.equal(copied+'\n',cli('prompt',a.id,b.id,'--merge'));
  assert.match(copied,/short plain-language summary for each note/);
  assert.doesNotMatch(copied,/Return one JSON object/);
  assert.equal(JSON.parse(cli('pending','--json')).changes.length,0);
  gesture(w,byText(shadow,'Send selected'));
  await until(()=>check(a.id)?.disabled);
  assert.deepEqual([...events.find(m=>m.op==='send').ids],[a.id,b.id]);
  assert.deepEqual(JSON.parse(cli('pending','--json')).changes.map(n=>n.id),[a.id,b.id]);
  assert.deepEqual(JSON.parse(cli('pending','--json')).changes,[]);
  assert.deepEqual(JSON.parse(cli('pending','--json','--unsent')).changes.map(n=>n.id),[c.id,edit.id]);
  cli('reply',a.id,'Table 2.','--close');
  cli('skip',b.id,'--why','No supporting source.');
  w.dispatchEvent(new w.Event('focus'));
  await until(()=>shadow.querySelector('.panel').textContent.includes('Table 2.'));
  filter('All states','answered');
  await until(()=>!check(c.id));
  assert.match(shadow.querySelector('.panel').textContent,/Answered.*Table 2\./);
  assert.match(fs.readFileSync(path.join(home,'notes','000001.md'),'utf8'),/state: "answered"[\s\S]*> Table 2\./);
  assert.match(fs.readFileSync(path.join(home,'notes','000002.md'),'utf8'),/state: "skipped"[\s\S]*No supporting source\./);
});

test('a stale note can be attached again, edited, visited and deleted in French',async t=>{
  const {note,api,home,transport}=queueProject(t);
  const c=note({before:'A vanished citation.',quote:'citation'});
  fs.writeFileSync(path.join(home,'agents.json'),JSON.stringify({default:'bad',profiles:[
    {id:'bad',label:'Unknown',provider:'other',model:'tool',effort:null}]}));
  const {w,shadow,events}=await editor(t,{lang:'fr',transport});
  const panel=await openNotes(w,shadow);
  assert.match(panel.textContent,/Texte introuvable/);
  assert.match(panel.textContent,/Vérifiez agents.json/);
  assert.equal(shadow.querySelector('[aria-label="Profil de l’agent"]'),null);
  gesture(w,byText(panel,'Rattacher'));
  gesture(w,w.document.querySelector('h2'));
  const composer=shadow.querySelector('.composer');
  assert.equal(composer.querySelector('q').textContent,'Where they hide');
  assert.equal(composer.querySelector('textarea').value,c.note);
  gesture(w,byText(composer,'Enregistrer la note'));
  await until(()=>events.find(m=>m.op==='save'&&m.reattach));
  await until(()=>w.CSS.highlights.get('redline-note')?.size);
  assert.equal(api({op:'queue'}).items[0].revision,2);
  await openNotes(w,shadow);
  gesture(w,byText(shadow.querySelector('.panel'),'Modifier la note'));
  const field=await until(()=>shadow.querySelector('.composer textarea'));
  assert.equal(shadow.activeElement,field);
  fill(w,field,'Plus court.');
  gesture(w,byText(shadow.querySelector('.composer'),'Reformuler'));
  gesture(w,field,'keydown',{key:'Enter'});
  await until(()=>!shadow.querySelector('.composer'));
  await openNotes(w,shadow);
  assert.match(shadow.querySelector('.panel').textContent,/Reformuler.*Plus court\./);
  gesture(w,shadow.querySelector('.panel .go'));
  await until(()=>shadow.querySelector('.card'));
  assert.match(shadow.querySelector('.card').textContent,/Plus court\./);
  await openNotes(w,shadow);
  gesture(w,byText(shadow.querySelector('.panel'),'Supprimer'));
  await until(()=>shadow.querySelector('.panel')?.textContent.includes('Aucune note ici.'));
  assert.deepEqual(api({op:'queue'}).items,[]);
});

test('Notes opens an owner-only review. Only a trusted confirmation starts the fake agents',async t=>{
  const {note,owner,transport,api}=queueProject(t);
  const a=note(), b=note({intent:'reword',note:'Shorten it.'}), c=note({intent:'change',note:'Edit it.'});
  let handler, url, response;
  const chrome={runtime:{id:'test',getURL:path=>'chrome-extension://test/'+path,onMessage:{addListener:fn=>{handler=fn;}}},
    alarms:{create(){},onAlarm:{addListener(){}}},tabs:{create:async opts=>{url=opts.url;}}};
  const worker=vm.createContext({chrome,importScripts(){},URL,AbortSignal,encodeURIComponent,
    fetch:async (path,options)=>{
      if (path.endsWith('connection.json')) return {json:async()=>({port:55349,key:'helper'})};
      assert.equal(JSON.parse(options.body).op,'review-link');
      return {ok:true,json:async()=>({url:'http://127.0.0.1:55349/review#private-desk'})};
    }});
  vm.runInContext(read('extension/outbox.js'),worker);
  vm.runInContext(read('extension/worker.js'),worker);
  const {w,shadow,events}=await editor(t,{transport: m=>m.op!=='open-queue'?transport(m):new Promise(resolve=>{
    handler(m,{id:'test',url:'http://localhost:9000/article.html',frameId:0},r=>{response=r;resolve(r);});
  })});
  await openNotes(w,shadow);
  const select=id=>gesture(w,shadow.querySelector('[aria-label="Select note '+id+'"]'));
  select(c.id);
  assert.ok(!byText(shadow,'Review and run').disabled);
  assert.match(shadow.textContent,/edit the Git project directly/);
  assert.ok(!byText(shadow,'Send selected').disabled);
  select(c.id);select(a.id);select(b.id);
  const profile=shadow.querySelector('[aria-label="Agent profile"]');
  profile.value='claude';gesture(w,profile,'change');
  gesture(w,byText(shadow,'Review and run'));
  await until(()=>response);
  assert.deepEqual(Object.keys(response),['ok']);
  assert.ok(!events.some(m=>m.op==='dispatch'));
  const desk=windowFor(read('review/index.html'),url,'fr'), d=desk.document, calls=[];
  t.after(()=>desk.close());
  desk.fetch=async (path,req)=>{
    assert.equal(path,'/review-api');
    assert.equal(req.headers['X-Redline-Key'],'private-desk');
    const m=JSON.parse(req.body);calls.push(m);
    const result=owner(m);
    return {ok:true,json:async()=>result};
  };
  desk.loadScript('extension/language.js');
  desk.loadScript('review/review.js');
  const confirm=await until(()=>byText(d,'Confirmer le lancement'));
  assert.equal(desk.location.hash,'');
  assert.match(d.body.textContent,/Claude Code.*2 exécutions.*quota Claude/);
  assert.equal(d.querySelector('.plan .exact'),null);
  confirm.click();
  assert.ok(!calls.some(m=>m.op==='dispatch'));
  gesture(desk,confirm);
  await until(()=>d.body.textContent.includes('Terminé'));
  assert.equal(calls.filter(m=>m.op==='dispatch').length,1);
  gesture(desk,byText(d,'Voir les différences'));
  await until(()=>d.body.textContent.includes('Aucune modification enregistrée.'));
  assert.deepEqual(api({op:'queue'}).items.map(c=>c.state),['answered','review','saved']);
  w.dispatchEvent(new w.Event('focus'));
  await until(()=>shadow.querySelector('.panel').textContent.includes('A shorter passage.'));
  const proposal=shadow.querySelector('[aria-label="Select note '+b.id+'"]').closest('.row');
  gesture(w,proposal.querySelector('button.go'));
  const thread=await until(()=>byText(shadow,'Accept')?.closest('.thread'));
  gesture(w,thread,'keydown',{key:'r'});
  await until(()=>events.some(m=>m.op==='decision' && m.choice==='refuse'));
  assert.equal(api({op:'queue'}).items[1].state,'answered');
});

test('the Notes queue shows progress and cancels the matching run',async t=>{
  const row={id:7,kind:'note',intent:'question',revision:2,state:'assigned',here:true,quote:'they',
    before:'Where they hide',note:'Why?',run:{id:'run-one',provider:'codex',state:'Working'}};
  const state=()=>({changes:[structuredClone(row)],policy:'on',away:[],listening:[],notes:[]});
  const {w,shadow,events}=await editor(t,{transport:m=>{
    if (m.op==='cancel-run') {
      row.state='saved';row.run.state='Cancelled';
      return {ok:true};
    }
    if (m.op==='queue') return {items:[structuredClone(row)]};
    return state();
  }});
  const panel=await openNotes(w,shadow);
  assert.match(panel.textContent,/Codex · Working/);
  gesture(w,byText(panel,'Cancel'));
  await until(()=>shadow.querySelector('.panel').textContent.includes('Codex · Cancelled'));
  assert.equal(events.find(m=>m.op==='cancel-run').run_id,'run-one');
});

test('the standalone desk previews one merged Codex run without launching',async t=>{
  const {note,owner,home}=queueProject(t);
  fs.writeFileSync(path.join(home,'agents.json'),JSON.stringify({default:'custom',profiles:[
    {id:'custom',label:'Codex',provider:'codex',model:'gpt-6.2-sol',effort:'xhigh'}]}));
  note();note({intent:'highlight',note:''});
  const w=windowFor(read('review/index.html'),'http://127.0.0.1:55349/review#private'),d=w.document;
  t.after(()=>w.close());
  const calls=[];
  w.fetch=async (url,req)=>{
    const m=JSON.parse(req.body);
    calls.push(m);
    const result=owner(m);
    return {ok:true,json:async()=>result};
  };
  w.loadScript('extension/language.js');
  w.loadScript('review/review.js');
  await until(()=>byText(d,'Draft history') && d.querySelector('#content .help'));
  gesture(w,byText(d,'Notes'));
  const checkboxes=await until(()=>d.querySelectorAll('fieldset input').length===3 && d.querySelectorAll('fieldset input'));
  for (const box of checkboxes) { box.checked=true;gesture(w,box,'change'); }
  gesture(w,byText(d,'Review and run'));
  await until(()=>byText(d,'Confirm run'));
  assert.match(d.body.textContent,/gpt-6.2-sol.*xhigh.*1 run · .*quota/);
  assert.match(d.body.textContent,/Uses your Codex quota/);
  assert.ok(calls.find(m=>m.op==='prepare-run').merge);
  assert.ok(!calls.find(m=>m.op==='dispatch'));
});

test('Change edits a Git article and opens its private History with trusted Undo and Redo', async t=>{
  const {execFileSync}=require('node:child_process');
  const {note,owner,home,transport}=queueProject(t), dir=path.dirname(home), file=path.join(dir,'article.md');
  fs.writeFileSync(path.join(dir,'.gitignore'),'.private/\n');
  for(const args of [['init','-q'],['add','article.md']]) execFileSync('git',args,{cwd:dir});
  const item=note({intent:'change',note:'Replace hide with gather.'});
  fs.mkdirSync(path.join(home,'bin'),{recursive:true});
  fs.writeFileSync(path.join(home,'bin','script.json'),JSON.stringify({
    [item.id]:[{path:'article.md',old:'hide',new:'gather'}]
  }));
  const base='http://127.0.0.1:55349/review#private', calls=[];
  function desk(url,language) {
    const w=windowFor(read('review/index.html'),url,language);
    t.after(()=>w.close());
    w.fetch=async (path,req)=>{
      assert.equal(path,'/review-api');
      assert.equal(req.headers['X-Redline-Key'],'private');
      const msg=JSON.parse(req.body);calls.push(msg);
      const result=owner(msg);
      return {ok:true,json:async()=>result};
    };
    w.loadScript('extension/language.js');
    w.loadScript('review/review.js');
    return w;
  }
  const w=desk(base,'en'), d=w.document;
  await until(()=>d.querySelector('#content .help'));
  gesture(w,byText(d,'Notes'));
  const box=await until(()=>d.querySelectorAll('fieldset input')[1]);
  const profile=d.querySelector('fieldset select');
  profile.value='codex';gesture(w,profile,'change');
  box.checked=true;gesture(w,box,'change');
  gesture(w,byText(d,'Review and run'));
  const confirm=await until(()=>byText(d,'Confirm run'));
  assert.match(d.body.textContent,/Edits this Git project directly/);
  gesture(w,confirm);
  await until(()=>byText(d,'View diff'));
  assert.match(fs.readFileSync(file,'utf8'),/gather/);
  gesture(w,byText(d,'History'));
  await until(()=>byText(d,'View diff'));
  const rid=owner({op:'history'}).runs[0].id;
  let url, listener;
  const chrome={runtime:{id:'test',getURL:s=>'chrome-extension://test/'+s,onMessage:{addListener:fn=>{listener=fn;}}},
    alarms:{create(){},onAlarm:{addListener(){}}},tabs:{create:async opts=>{url=opts.url;}}};
  const worker=vm.createContext({chrome,importScripts(){},URL,AbortSignal,encodeURIComponent,
    fetch:async (path,req)=>{
      if(path.endsWith('connection.json')) return {json:async()=>({port:55349,key:'helper'})};
      assert.equal(JSON.parse(req.body).op,'review-link');
      return {ok:true,json:async()=>({url:base})};
    }});
  vm.runInContext(read('extension/outbox.js'),worker);
  vm.runInContext(read('extension/worker.js'),worker);
  const article=await editor(t,{transport:m=>m.op!=='open-diff'?transport(m):new Promise(resolve=>{
    listener(m,{id:'test',url:'http://localhost:9000/article.html',frameId:0},response=>{
      assert.deepEqual(Object.keys(response),['ok']);resolve(response);
    });
  })});
  const panel=await openNotes(article.w,article.shadow);
  assert.match(panel.textContent,/Changed by Codex · View diff/);
  gesture(article.w,byText(panel,'View diff'));
  await until(()=>url);
  assert.equal(url,base+'?run='+rid);
  const fr=desk(url,'fr'), doc=fr.document;
  const undo=await until(()=>byText(doc,'Annuler'));
  assert.equal(fr.location.hash,'');
  assert.match(doc.querySelector('pre').textContent,/\+Where they gather/);
  undo.click();
  assert.ok(!calls.some(m=>m.op==='undo-run'));
  gesture(fr,undo);
  gesture(fr,await until(()=>byText(doc,'Rétablir')));
  await until(()=>byText(doc,'Annuler'));
  assert.match(fs.readFileSync(file,'utf8'),/gather/);
  fs.writeFileSync(file,'New owner text\n');
  gesture(fr,byText(doc,'Annuler'));
  await until(()=>doc.body.textContent.includes('<<<<<<< current'));
  assert.match(doc.body.textContent,/Examinez le conflit/);
  assert.equal(fs.readFileSync(file,'utf8'),'New owner text\n');
});
