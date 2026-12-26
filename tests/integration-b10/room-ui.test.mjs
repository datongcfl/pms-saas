import assert from 'node:assert/strict';
import test from 'node:test';
import {full} from '../integration-b08/fixture.mjs';
import {signIn,choose,ok} from '../integration-b02/helpers.mjs';

test('B10-2 room cards, filters, gantt, centered booking, 520 drawer and 80mm print',{timeout:300000},async t=>{
  const f=await full(t),s=f.stores[0];
  const floor2=ok(await s.admin.catalog('floor.create',{code:'F2',displayName:'二楼'})).id;
  const type2=ok(await s.admin.catalog('room_type.create',{code:'DLX',displayName:'豪华房'})).id;
  ok(await s.admin.catalog('room.create',{roomNo:'201',floorId:floor2,roomTypeId:type2}));
  const order=await s.book(s.room,s.day,'2027-04-12','B10-2-ORDER');
  assert.ok(order);
  const page=await f.browser.newPage({viewport:{width:1440,height:900}});
  await signIn(page,s.api,s.owner);await choose(page,s,'店长');
  const root=page.getByTestId('c09-workbench');await root.waitFor();
  await root.getByTestId('c09-room-101').waitFor();
  await root.getByTestId('c09-room-201').waitFor();
  assert.ok((await root.getByTestId('c10-floor-filter').innerText()).includes('二楼'));
  assert.ok((await root.getByTestId('c10-roomtype-filter').innerText()).includes('豪华房'));
  await root.getByTestId('c10-floor-filter').selectOption(floor2);
  await root.getByTestId('c09-room-201').waitFor();
  assert.equal(await root.getByTestId('c09-room-101').count(),0);
  await root.getByTestId('c10-floor-filter').selectOption('all');
  await root.getByTestId('c10-roomtype-filter').selectOption(type2);
  await root.getByTestId('c09-room-201').waitFor();
  assert.equal(await root.getByTestId('c09-room-101').count(),0);
  await root.getByTestId('c10-roomtype-filter').selectOption('all');
  await root.getByTestId('c09-room-101').waitFor();

  for(const density of ['large','normal','compact']){
    await root.getByTestId('c09-density-'+density).click();
    assert.equal(await page.locator('.c09-grid').evaluateAll((els,value)=>els.every(el=>el.getAttribute('data-density')===value),density),true);
    assert.equal(await root.getByTestId('c09-density-'+density).getAttribute('aria-pressed'),'true');
  }
  await root.getByTestId('c09-density-large').click();
  const cardMin=await page.locator('.c09-grid button').first().evaluate(el=>getComputedStyle(el).minHeight);
  await root.getByTestId('c09-density-compact').click();
  const compactMin=await page.locator('.c09-grid button').first().evaluate(el=>getComputedStyle(el).minHeight);
  assert.notEqual(cardMin,compactMin);
  await root.getByTestId('c09-density-normal').click();

  await root.getByTestId('c10-floor-filter').selectOption(floor2);
  await page.locator('.c09-top .c09-view-switch').getByRole('button',{name:'远期排房',exact:true}).click();
  await page.locator('.c10-gantt').waitFor();
  assert.equal(await root.getByTestId('c10-floor-filter').inputValue(),floor2);
  assert.deepEqual(await page.locator('.c10-gantt tbody th').allTextContents(),['201']);
  assert.ok(await page.locator('.c10-gantt td[data-state]').count()>0);
  assert.equal(await page.locator('.c10-gantt thead th[data-today=true]').count(),1);
  await root.getByTestId('c10-floor-filter').selectOption('all');
  await page.locator('.c10-gantt tbody th').filter({hasText:'101'}).waitFor();
  await page.locator('.c09-top .c09-view-switch').getByRole('button',{name:'今日房态',exact:true}).click();
  await root.getByTestId('c09-room-101').waitFor();

  await root.getByTestId('c09-room-101').click();
  let dialog=page.getByRole('dialog');await dialog.waitFor();
  assert.equal(await dialog.getAttribute('data-variant'),'drawer');
  let box=await dialog.boundingBox();
  assert.ok(Math.abs(box.width-520)<2,'detail drawer width '+box.width);
  await page.getByRole('button',{name:'打印与凭证'}).click();
  await page.getByText('客账流水凭证').waitFor();
  await page.emulateMedia({media:'print'});
  const printed=await page.locator('.c09-op-print').evaluate(el=>{
    const r=el.getBoundingClientRect(),b=el.querySelector('button');
    const s=getComputedStyle(el),pair=getComputedStyle(el.querySelector('.c09-op-pair'));
    return {width:r.width,visibility:getComputedStyle(el).visibility,buttonDisplay:b?getComputedStyle(b).display:'',
      clientWidth:el.clientWidth,scrollWidth:el.scrollWidth,padding:parseFloat(s.paddingTop),
      borderTopStyle:s.borderTopStyle,borderRadius:s.borderRadius,boxShadow:s.boxShadow,
      pairStyle:pair.borderBottomStyle,pairColor:pair.borderBottomColor,pairPadding:parseFloat(pair.paddingTop)};
  });
  assert.ok(Math.abs(printed.width-80*96/25.4)<2,'receipt width '+printed.width);
  assert.equal(printed.visibility,'visible');assert.equal(printed.buttonDisplay,'none');
  assert.ok(printed.scrollWidth<=printed.clientWidth+1,'receipt content clipped: '+printed.scrollWidth+' > '+printed.clientWidth);
  assert.ok(Math.abs(printed.padding-4*96/25.4)<0.6,'receipt padding lost: '+printed.padding);
  assert.equal(printed.borderTopStyle,'none');assert.equal(printed.borderRadius,'0px');assert.equal(printed.boxShadow,'none');
  assert.equal(printed.pairStyle,'dashed');assert.equal(printed.pairColor,'rgb(0, 0, 0)');
  assert.ok(Math.abs(printed.pairPadding-1*96/25.4)<0.4,'receipt pair padding lost: '+printed.pairPadding);
  const pdf=await page.pdf({preferCSSPageSize:true,printBackground:true});
  const mediaBox=pdf.toString('latin1').match(/\/MediaBox\s*\[([^\]]+)\]/);
  assert.ok(mediaBox,'PDF MediaBox not found');
  const pointWidth=mediaBox[1].trim().split(/\s+/).map(Number).slice(0,4);
  assert.ok(Math.abs((pointWidth[2]-pointWidth[0])-80*72/25.4)<1.2,'PDF page width is not 80mm: '+mediaBox[1]);
  await page.emulateMedia({media:'screen'});
  await page.getByRole('button',{name:'关闭操作'}).click();

  await root.getByTestId('c10-checkin-primary').click();
  dialog=page.getByRole('dialog');await dialog.waitFor();
  assert.equal(await dialog.getAttribute('data-variant'),'booking');
  box=await dialog.boundingBox();
  assert.ok(box.width>700&&Math.abs(box.x+box.width/2-720)<3,'booking modal should be centered: '+JSON.stringify(box));
  const columns=await dialog.locator('form.c09-op-columns').first().evaluate(el=>getComputedStyle(el).gridTemplateColumns.split(' ').length);
  assert.equal(columns,2);
  await page.getByRole('button',{name:'关闭操作'}).click();
  await page.close();
});
