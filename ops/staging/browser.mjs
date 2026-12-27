import {chromium} from 'playwright';
import assert from 'node:assert/strict';
export async function checkBrowser(origin,employee,operator,sha) {
  const browser=await chromium.launch({executablePath:process.env.PMS_C01_CHROMIUM_BINARY||undefined});
  try{
    const desk=await browser.newPage(),errors=[];desk.on('pageerror',()=>errors.push('desk'));
    await desk.goto(origin);const form=desk.getByRole('form',{name:'员工登录'});
    await form.getByLabel('账号',{exact:true}).fill(employee.account);
    await form.getByLabel('密码',{exact:true}).fill(employee.password);
    await form.getByRole('button',{name:'登录',exact:true}).click();
    await desk.getByRole('button',{name:'甲一演示店',exact:true}).click();
    await desk.getByTestId('c09-workbench').waitFor();
    assert.match(await desk.getByLabel('当前门店和岗位').textContent(),/甲一演示店/);
    assert.match(await desk.getByLabel('预发布版本').textContent(),new RegExp(sha));
    await desk.getByTestId('s05-open').click();
    await desk.getByRole('region',{name:'本店备份与退出准备'}).getByText('暂无归档。',{exact:true}).waitFor();
    const other=await browser.newPage();other.on('pageerror',()=>errors.push('platform'));await other.goto(origin+'/#/platform');
    const pf=other.getByRole('form',{name:'平台运营登录'});await pf.getByLabel('运营账号').fill(operator.account);await pf.getByLabel('密码').fill(operator.password);
    await pf.getByRole('button',{name:'登录平台'}).click();
    const list=other.getByRole('region',{name:'客户清单'});await list.getByRole('button',{name:/合成甲/}).click();
    await other.getByRole('region',{name:'客户服务详情'}).waitFor();
    assert.equal(await list.getByRole('button',{name:/合成乙/}).count(),1);assert.deepEqual(errors,[]);
    return browser.version();
  }finally{await browser.close();}
}
