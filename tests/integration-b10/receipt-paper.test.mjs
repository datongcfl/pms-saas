import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp, readFile, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {seed,stopWorker,ok,signIn,choose,checkIn,rp,snapshot} from '../integration-b02/helpers.mjs';
import {nodeProcess,migrations} from '../helpers/process.mjs';

test('Three receipt formats print the same authorized ledger; offline worksheet remains blank and self-contained',{timeout:300000},async t=>{
  const f=await seed(t,{bootstrapEvidence:false,migrateBeyondB02:async({cwd,ownerUrl})=>{
    const x=await nodeProcess(migrations,{cwd,args:['up','0024'],env:{DATABASE_URL:ownerUrl}}).exited;
    assert.equal(x.code,0,x.stderr);
  }});await stopWorker(f);
  const s=f.stores[0],id=await s.book(),secondary=await s.makeRoom('206'),other=await s.book(secondary);
  await checkIn(s.admin,id,s.room,{depositWaived:false,depositCents:10000,depositMethod:'cash',roomPaymentCents:14100,roomPaymentMethod:'bank_transfer'});
  // A long real ledger must flow beyond the first sheet, rather than clipping a fixed drawer.
  for(let cents=1;cents<=52;cents++)ok(await s.admin.post(rp(id,'folio'),{role:'admin',category:'room_payment',method:'cash',cents}));
  const cleaner='paper-check-cleaner';await f.employee(cleaner,[[s,'housekeeping']]);
  // An explicitly owned context supports the second same-context offline tab.
  const deskContext=await f.browser.newContext({viewport:{width:1440,height:900}});
  const page=await deskContext.newPage();page.setDefaultTimeout(12000);
  await signIn(page,s.api,s.desk);await choose(page,s);
  await page.getByTestId('c09-room-101').click();
  await page.getByRole('button',{name:'打印与凭证'}).click();
  const slip=page.locator('.c09-op-print'),paper=slip.getByRole('combobox',{name:'账单纸型'});
  assert.equal(await paper.inputValue(),'80');
  const pairs=await slip.locator('.c09-op-pair').allTextContents();
  assert.ok(pairs.some(row=>row.includes('254.78')));assert.ok(pairs.some(row=>row.includes('银行卡转账')));
  assert.equal(pairs.filter(row=>row.includes('¥0.52')).length,1,'unique last synthetic cent amount');
  assert.match(pairs.at(-1),/¥0[.]52$/);
  assert.ok((await slip.innerText()).includes(id));assert.ok(!(await slip.innerText()).includes(other));
  const before=await snapshot(f.root),writes=[];page.on('request',r=>{if(!['GET','HEAD','OPTIONS'].includes(r.method()))writes.push(r.method());});
  await page.evaluate(()=>{window.testPrintCount=0;window.print=()=>{window.testPrintCount++;};});
  // B08 uploads only scanned text. Even with synthetic data, raw browser output
  // must stay outside its upload directory; retain typed assertions and digests in TAP.
  const dir=await mkdtemp(join(tmpdir(),'pms-paper-'));
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:3}));
  const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
  for(const [format,mm] of [['80',80],['58',58],['A4',210]]){
    await paper.selectOption(format);await slip.getByRole('button',{name:'打印本单'}).click();
    assert.deepEqual(await slip.locator('.c09-op-pair').allTextContents(),pairs);
    await page.emulateMedia({media:'print'});
    // CDP changes CSS immediately, but the MediaQueryList 'change' listener that
    // moves the receipt responds asynchronously. Observe the real DOM boundary,
    // never sleep/dispatch artificial print events or assume the CSS switch moved it.
    await page.waitForFunction(()=>matchMedia('print').matches&&!!document.querySelector('body > [data-receipt-host] > .c09-op-print'),null,{polling:50});
    const geom=await slip.evaluate(el=>{
      const r=el.getBoundingClientRect(),rows=[...el.querySelectorAll('.c09-op-pair')],last=rows.at(-1);
      const clips=[];
      for(let parent=last.parentElement;parent;parent=parent.parentElement){
        const s=getComputedStyle(parent);
        if(['hidden','clip','auto','scroll'].includes(s.overflowY)&&parent.scrollHeight>parent.clientHeight+1)clips.push(parent.tagName);
      }
      return {width:r.width,height:r.height,scroll:el.scrollWidth,client:el.clientWidth,
        form:getComputedStyle(el.querySelector('label')).display,button:getComputedStyle(el.querySelector('button')).display,
        parentIsBody:el.parentElement.parentElement===document.body,clips,rowCount:rows.length,
        rowBottom:last.getBoundingClientRect().bottom-r.top,lastHeight:last.getBoundingClientRect().height,lastText:last.textContent};
    });
    assert.ok(Math.abs(geom.width-mm*96/25.4)<1.5,JSON.stringify(geom));assert.ok(geom.scroll<=geom.client+1);
    assert.equal(geom.form,'none');assert.equal(geom.button,'none');
    assert.equal(geom.parentIsBody,true,'print receipt still inside confined drawer');
    assert.deepEqual(geom.clips,[]);
    assert.equal(geom.rowCount,pairs.length);assert.equal(geom.lastText,pairs.at(-1));assert.ok(geom.lastHeight>0);
    assert.ok(geom.rowBottom<=geom.height+1&&geom.rowBottom>297*96/25.4,'last entry must extend past a full sheet without clipping');
    // Evidence of the live print-media flow is distinct from the generated PDF pages.
    const png=await slip.screenshot({path:join(dir,'synthetic-bill-'+format+'-print-flow.png'),animations:'disabled'});
    assert.ok(png.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')),'expected actual print-flow PNG');
    // Reset the media override entirely, not to explicit 'screen' (that would
    // cause Chromium PDF generation to use screen CSS instead of print CSS).
    await page.emulateMedia({media:null});
    await page.waitForFunction(()=>!matchMedia('print').matches&&!!document.querySelector('.c09-panel [data-receipt-host] > .c09-op-print'),null,{polling:50});
    // Native PDF generation fires the real beforeprint/afterprint lifecycle.
    // Record those events after the app's listeners so we observe whether the
    // real print start moved the entire receipt and its end restored the drawer.
    await page.evaluate(()=>{
      const observe=event=>{
        const el=document.querySelector('.c09-op-print');
        return {trusted:event.isTrusted,atBody:el?.parentElement?.parentElement===document.body,
          inDrawer:!!el?.closest('.c09-panel'),rows:el?.querySelectorAll('.c09-op-pair').length,
          last:Array.from(el?.querySelectorAll('.c09-op-pair')??[]).at(-1)?.textContent};
      };
      window.testPaperLifecycle={};
      window.addEventListener('beforeprint',event=>{window.testPaperLifecycle.before=observe(event);},{once:true});
      window.addEventListener('afterprint',event=>{window.testPaperLifecycle.after=observe(event);},{once:true});
    });
    const pdf=await page.pdf({preferCSSPageSize:true,displayHeaderFooter:false,printBackground:true});
    await page.waitForFunction(()=>!!window.testPaperLifecycle.after,null,{polling:50});
    const lifecycle=await page.evaluate(()=>window.testPaperLifecycle);
    assert.deepEqual(lifecycle.before,{trusted:true,atBody:true,inDrawer:false,rows:pairs.length,last:pairs.at(-1)},'native beforeprint lost/clipped the receipt');
    assert.deepEqual(lifecycle.after,{trusted:true,atBody:false,inDrawer:true,rows:pairs.length,last:pairs.at(-1)},'native afterprint did not restore the same receipt');
    const raw=pdf.toString('latin1'),boxes=[...raw.matchAll(/\/MediaBox\s*\[([^\]]+)\]/g)];
    assert.ok(boxes.length>=2,'long bill did not flow to second sheet: '+format);
    for(const box of boxes){const [x,y,X,Y]=box[1].trim().split(/\s+/).map(Number);
      assert.ok(Math.abs((X-x)-mm*72/25.4)<1.2,box[1]);assert.ok(Math.abs((Y-y)-297*72/25.4)<1.2,box[1]);}
    const filename=join(dir,'synthetic-bill-'+format+'.pdf');
    await writeFile(filename,pdf);
    // Poppler is optional, not an added package/system dependency. When present,
    // verify the actual final page text, not just a screenshot or DOM assertion.
    const textFile=join(dir,'synthetic-bill-'+format+'-last-page.txt');
    // Explicit Unicode file output avoids Windows/Xpdf's locale-dependent
    // stdout encoding. Strictly decode the file so invalid UTF-8 is not silently
    // converted into replacement characters by Node.
    const extracted=spawnSync('pdftotext',['-f',String(boxes.length),'-l',String(boxes.length),'-layout','-enc','UTF-8',filename,textFile],{encoding:'utf8',timeout:10000});
    if(extracted.error?.code==='ENOENT'){
      assert.notEqual(process.env.PMS_REQUIRE_PDF_TEXT,'1','required CI PDF text extractor pdftotext is unavailable');
      t.diagnostic(format+': no pdftotext; final PDF-page text not machine verified; raw visual artifacts are not retained');
    } else{
      assert.ifError(extracted.error);assert.equal(extracted.status,0,extracted.stderr);
      const pageText=new TextDecoder('utf-8',{fatal:true}).decode(await readFile(textFile));
      const rows=pageText.trim().split(/\r?\n/u).map(row=>row.trim()).filter(Boolean);
      const amount=/^(?:.*[^\d.])?0[.]52$/u;
      assert.equal(rows.filter(row=>amount.test(row)).length,1,'last PDF page must have exactly one independent 0.52 row');
      const lastLine=rows.at(-1);
      assert.match(lastLine,amount,'the unique last ledger amount must be on the actual last PDF line');
      if(!/¥\s*0[.]52$/u.test(lastLine)){
        // A valid UTF-8 U+FFFD in the output file (not invalid bytes decoded
        // by the runner) can indicate a missing font-to-Unicode mapping.
        // Prove the last printed amount from its own row, but do not claim
        // the currency glyph or Chinese text machine-verified in that case.
        assert.match(lastLine,/\uFFFD\s*0[.]52$/u,'last PDF row has wrong/missing currency prefix');
        assert.match(lifecycle.before.last,/¥0[.]52$/u,'actual beforeprint DOM has wrong currency');
        t.diagnostic(format+': PDF final line has exact unique 0.52; extracted UTF-8 contains U+FFFD at currency glyph, so visual currency/Chinese verification remains required; raw visual artifacts are not retained');
      } else t.diagnostic(format+': last PDF text includes unique final ¥0.52');
    }
    t.diagnostic(format+': '+boxes.length+' PDF pages, width '+geom.width.toFixed(2)+' CSS px, final row bottom '+geom.rowBottom.toFixed(2)+' CSS px');
    t.diagnostic(format+': ephemeral synthetic output SHA-256: print-flow PNG='+digest(png)+' PDF='+digest(pdf));
    assert.equal(await paper.inputValue(),format,'same paper selection survives native afterprint');
  }
  assert.equal(await page.evaluate(()=>window.testPrintCount),3);assert.deepEqual(writes,[]);
  assert.deepEqual(await snapshot(f.root),before,'printing wrote business data');
  await page.getByRole('button',{name:'关闭操作'}).click();
  await page.context().setOffline(true);
  const [dl]=await Promise.all([page.waitForEvent('download'),page.getByRole('link',{name:'下载断网应急登记空表'}).click()]);
  const local=join(dir,'offline-checksheet.html');await dl.saveAs(local);
  const bytes=await readFile(local,'utf8');assert.ok(!bytes.includes(id)&&!bytes.includes(s.label));
  const offline=await page.context().newPage(),external=[];offline.on('request',r=>{if(!r.url().startsWith('file:'))external.push(r.url());});
  await offline.goto(pathToFileURL(local).href);
  assert.equal(await offline.locator('table td').evaluateAll(els=>els.every(el=>!el.textContent.trim())),true);
  assert.equal(await offline.getByText(/不换号、不重收、不自动补单/).count(),1);
  assert.deepEqual(external,[]);await offline.close();await deskContext.close();
  t.diagnostic('Verified offline blank worksheet SHA-256='+digest(await readFile(local))+'; raw PNG, PDF, extracted text and HTML are temporary and are not uploaded.');
  const hk=await f.browser.newPage();await signIn(hk,s.api,cleaner);await choose(hk,s,'客房');
  await hk.getByTestId('c09-room-101').click();await hk.getByRole('dialog').waitFor();
  assert.equal(await hk.getByRole('button',{name:'打印与凭证'}).count(),0);
  assert.equal(await hk.locator('.c09-op-print').count(),0);
  assert.ok(!(await hk.locator('body').innerText()).includes(id));await hk.close();
});
