// Run on a browser-capable machine. Uses a fresh Chromium profile, private helper and copied site.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const http = require('node:http');
const {setup,browser,ui,press,pill,retype,until} = require('./browser.cjs');
(async () => {
  const local = setup(), siteFolder = path.join(local.dir,'project');
  fs.cpSync(path.join(__dirname,'site'),siteFolder,{recursive:true});
  const site = http.createServer((req,res) => {
    res.setHeader('Content-Type','text/html');
    res.end(fs.readFileSync(path.join(siteFolder,'article.html')));
  });
  await new Promise(resolve=>site.listen(0,'127.0.0.1',resolve));
  let context;
  try {
    const url='http://127.0.0.1:'+site.address().port+'/article.html';
    const cli=(...args)=>local.redline(args,{cwd:siteFolder});
    cli('map',url,siteFolder);
    context=await browser({extension:local.extension,width:390,height:844});
    const page=await context.newPage();await page.goto(url);
    await press(page,'pill','Edit');
    assert.ok(await page.locator('html').evaluate(el=>el.hasAttribute('data-redline-on')), 'Edit did not open on the narrow page');
    assert.equal(await page.locator('redline-ui').evaluate(host=>host.shadowRoot),null);
    cli('stop');
    await retype(page,'h2','hide','rest');
    assert.equal(await page.locator('h2').first().textContent(),'Where they rest','Typing did not change the heading');
    await page.keyboard.press('ControlOrMeta+s');
    const worker=context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    const queued=await until(()=>worker.evaluate(async url=>{
      const stored=await chrome.storage.local.get(null);
      const entry=Object.entries(stored).find(([key,item])=>key.startsWith('rl-q-') && item.op==='save' && item.origin+item.path===url);
      return entry && [entry[1].before,entry[1].after];
    },url));
    assert.deepEqual(queued,['Where they hide','Where they rest'],'The worker did not keep the exact edit');
    const acknowledged=await until(async()=>/Saved on this device/.test(await pill(page)));
    assert.ok(acknowledged,'The edit is in device storage. The pill reads “'+await pill(page)+'”');
    const controls=await ui(page), receipt=await controls.box(controls.get('pill','Saved on this device','button'));
    const viewport=page.viewportSize();
    assert.equal(controls.list('pill')[0].attrs['data-fold'],'false');
    assert.ok(receipt.x>=0 && receipt.y>=0 && receipt.x+receipt.width<=viewport.width && receipt.y+receipt.height<=viewport.height,
      'The device receipt is outside the visible page');
    await page.close();
    const again=await context.newPage();await again.goto(url);
    assert.ok(await until(async()=>await again.locator('h2').first().textContent()==='Where they rest'));
    cli('start');
    assert.ok(await until(async()=>JSON.parse(cli('--unsent','--json')).changes.length===1));
    await press(again,'pill','Send');
    const edit=await until(()=>JSON.parse(cli('--json')).changes.find(c=>c.after==='Where they rest'));
    assert.ok(edit,'Send did not deliver the restored edit');
    const file=path.join(siteFolder,'article.html');
    fs.writeFileSync(file,fs.readFileSync(file,'utf8').replace(edit.before,edit.after));
    cli('done',String(edit.id));
    const proposal=JSON.parse(cli('propose',url,'What to do','What happens next')).id;
    assert.ok(proposal>0);
    assert.ok(await until(async()=>/Wording to review/.test(await pill(again))));
    await press(again,'pill',/Wording to review/);
    await press(again,'list','View reply');
    assert.ok(await until(async()=>(await ui(again)).all.some(el=>el.name==='ins')));
    await again.keyboard.press('e');
    assert.ok(await until(async()=>{
      const field=(await ui(again)).get('card',null,'textarea');
      return field && !('hidden' in field.attrs);
    }), 'E did not open the suggested wording for editing');
    await again.keyboard.press('ControlOrMeta+a');await again.keyboard.type('Next steps');await again.keyboard.press('Enter');
    assert.ok(await until(()=>JSON.parse(cli('--json')).changes.some(c=>c.after==='Next steps')));
    // A second human correction is needed for evidence. Apply it through the normal workflow.
    await again.reload();
    if ((await until(async()=> (await ui(again)).list('pill')[0])) && (await ui(again)).get('pill','Edit','button')) await press(again,'pill','Edit');
    await retype(again,'h2','rest','sleep');
    await again.keyboard.press('ControlOrMeta+s');await again.keyboard.press('Escape');
    await press(again,'pill','Send');
    const second=await until(()=>JSON.parse(cli('--json')).changes.find(c=>c.after==='Where they sleep'));
    assert.ok(second,'Send did not deliver the second correction');
    fs.writeFileSync(file,fs.readFileSync(file,'utf8').replace(second.before,second.after));
    cli('done',String(second.id));
    const rule=JSON.parse(cli('rule','Use a concrete verb.','--examples',String(edit.id),String(second.id))).id;
    const desk=await context.newPage();await desk.goto(cli('review','--print').trim());
    assert.equal(await desk.locator('#rule-'+rule).inputValue(),'Use a concrete verb.');
    assert.equal(await desk.locator('.pair').count(),2);
    await desk.locator('#rule-'+rule).fill('Use a specific verb.');
    await desk.getByRole('button',{name:'Approve rule'}).click();
    assert.ok(await until(()=>JSON.parse(cli('rules')).some(r=>r.wording==='Use a specific verb.')));
    assert.ok(await until(async()=>/Approved/.test(await desk.locator('#status').textContent())));
    await desk.getByRole('button',{name:'Draft history'}).click();
    assert.ok(await until(async()=>await desk.locator('table tbody tr').count()>0));
    console.log('Passed offline reload, replay, agent proposal, keyboard review, evidenced rule approval and draft history.');
  } finally { if(context)await context.close();await new Promise(r=>site.close(r));local.end(); }
})().catch(err=>{console.error(err);process.exitCode=1;});
