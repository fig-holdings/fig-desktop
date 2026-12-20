import assert from 'node:assert/strict'
import {mkdir,readFile,realpath,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {isolatedProfile,launchFig,workbenchPage,cleanUp} from '../scripts/isolated-fig.mjs'
import {initRepo} from './helpers/git-fixture.mjs'
const evidence=process.argv.find(arg=>arg.startsWith('--evidence='))?.slice(11)??fileURLToPath(new URL('../../work/verification/workbench-outputs/',import.meta.url));await mkdir(evidence,{recursive:true})
const state=await isolatedProfile('workbench-outputs',{extraEnv:root=>({GROK_HOME:join(root,'grok'),GROK_AUTH_PATH:join(root,'grok/auth.json'),CODEX_HOME:join(root,'codex')})})
await writeFile(join(state.dshHome,'profiles/web/cordis.patch.yml'),JSON.stringify([{id:'workspace-controller',config:{documentsDirectory:state.documents}},{insert:[{id:'handoff-probe',name:fileURLToPath(new URL('./fixtures/handoff-probe.mjs',import.meta.url))},{id:'outputs-probe',name:fileURLToPath(new URL('./fixtures/workbench-outputs-probe.mjs',import.meta.url))}]}]))
let app,page,passed=false;const checks=[]
async function probe(endpoint,payload){return page.evaluate(async({endpoint,payload})=>{const r=await(await fetch('/handoff-probe/'+endpoint,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)})).json();if(r.error)throw new Error(JSON.stringify(r));return r.value},{endpoint,payload})}
async function capture(name){await page.screenshot({path:join(evidence,name+'.png')});const shell=await readFile(new URL('../app/main/window.css',import.meta.url),'utf8');await writeFile(join(evidence,name+'.html'),await page.evaluate(shell=>{const clone=document.documentElement.cloneNode(true);clone.querySelectorAll('script,link,img').forEach(n=>n.remove());const style=document.createElement('style');style.textContent=[...document.styleSheets,...document.adoptedStyleSheets].flatMap(s=>{try{return [...s.cssRules].map(r=>r.cssText)}catch{return []}}).join('\n')+'\n'+shell;clone.querySelector('head').append(style);return '<!doctype html>'+clone.outerHTML},shell))}
try{
 const git=await initRepo(state.documents)
 git('commit','-q','--allow-empty','-m','Initial state')
 app=await launchFig(state.env);app.process().stderr?.on('data',chunk=>process.stderr.write(chunk));app.process().stdout?.on('data',chunk=>process.stdout.write(chunk));page=await workbenchPage(app)
 const item=await probe('parent',{workspacePath:state.documents,preset:'workspace-write',title:'Session output documents'})
 await probe('hold',{id:item.id});await probe('followup',{id:item.id,text:'Offline output test'})
 for(let n=1;n<=6;n++)await probe('call',{id:item.id,name:'write',args:{file_path:join(state.documents,`output-document-${n}.md`),content:`# Output ${n}\nSession document preview.\n`}})
 await probe('call',{id:item.id,name:'write',args:{file_path:join(state.documents,'source.js'),content:'// not a document'}})
 await probe('call',{id:item.id,name:'edit',args:{file_path:join(state.documents,'output-document-1.md'),old_string:'Output 1',new_string:'Updated output 1'}})
 const cwd=await realpath(state.documents)
 await page.evaluate(async({id,files})=>{const response=await fetch('/outputs-probe/declare',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id,files})});if(!response.ok)throw new Error(await response.text())},{id:item.id,files:Array.from({length:6},(_,i)=>({path:join(cwd,`output-document-${i+1}.md`)}))})
 // The generic handoff probe runs tools without an event log. Use the logged patch route for the post-delivery edit.
 const revised=await page.evaluate(async id=>(await(await fetch('/outputs-probe/patch',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id,input:'*** Begin Patch\n*** Update File: output-document-2.md\n@@\n-# Output 2\n+# Revised 2\n*** End Patch'})})).json()).value,item.id)
 assert.ok(revised&&!revised.isError,JSON.stringify(revised))
 await probe('stop',{id:item.id})
 const group=page.locator(`[data-row-key="workspace:${item.workspaceId}"]`);await group.waitFor();if(await group.getAttribute('aria-expanded')!=='true')await group.click();await page.locator(`[data-row-key="session:${item.id}"]`).click()
 for(const theme of ['light','dark']){
  await page.setViewportSize({width:1440,height:1000});await page.locator('[data-slot="sidebar"]').first().locator('[data-slot="settings.launcher"] button[data-signed-out]').click();await page.getByRole('menuitem',{name:'主题外观',exact:true}).hover();await page.getByRole('menuitemradio',{name:theme==='dark'?'深色':'浅色',exact:true}).click()
  for(const width of [1440,390]){
   await page.setViewportSize({width,height:1000});if(width===390){await page.locator('[data-sidebar-opener]').click();await page.keyboard.press('Escape');await page.waitForTimeout(300);await page.locator('[data-session-panel-toggle]:visible').first().click()}
   const outputs=page.locator('[data-fig-workbench-outputs]');await outputs.waitFor();await outputs.locator('[data-fig-workbench-output]').first().waitFor();assert.equal(await outputs.locator('[data-fig-workbench-output]').count(),5)
   await outputs.getByRole('button',{name:'显示更多',exact:true}).click()
   const paths=await outputs.locator('[data-fig-workbench-output]').evaluateAll(nodes=>nodes.map(n=>n.dataset.figWorkbenchOutput))
   assert.equal(paths.length,6,JSON.stringify(paths))
    assert.equal(await outputs.locator('[data-fig-workbench-output$="source.js"]').count(),0)
    assert.equal(await outputs.locator('[data-fig-output-kind="updated"]').innerText(),'交付后有修改')
    assert.equal(await outputs.locator('[data-fig-output-kind="presented"]').count(),5)
   const changes=page.locator('[data-fig-workbench-changes]')
   await changes.locator('[data-fig-workbench-open-diff="uncommitted"]').waitFor()
   const order=await outputs.evaluate(n=>Array.from(n.closest('[data-fig-workbench]').children,el=>Object.keys(el.dataset)[0]))
   assert.deepEqual(order,['figWorkbenchRepository','figWorkbenchChanges','figWorkbenchOutputs','figWorkbenchTodo'])
   const box=await changes.boundingBox();assert.ok(box.y+box.height<=(await outputs.boundingBox()).y)
    const bounds=await outputs.evaluate(n=>{const b=n.closest('aside').getBoundingClientRect();return {left:b.left,right:b.right}})
    assert.ok(bounds.left>=0&&bounds.right<=width,JSON.stringify(bounds))
    await capture(`${theme}-${width}`);checks.push({theme,width,order,count:6,overflow:await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)})
   await outputs.locator('[data-fig-workbench-output$="output-document-1.md"]').click();await page.getByText('Updated output 1',{exact:true}).waitFor();checks.push({theme,width,previewOpened:true})
   if(width===390)await page.keyboard.press('Escape')
   const close=page.locator('[data-sidebar-right-toggle]');if(await close.isVisible())await close.click()
   // Opening a preview unmounts a narrow card, resetting its Show more state; wide cards stay mounted.
   if(width===1440 && await outputs.getByRole('button',{name:'收起',exact:true}).isVisible())await outputs.getByRole('button',{name:'收起',exact:true}).click()
  }
 }
 passed=true;await writeFile(join(evidence,'result.json'),JSON.stringify({status:'pass',checks},null,2));console.log('PASS',evidence)
}catch(e){await page?.screenshot({path:join(evidence,'failure.png')});throw e}finally{await app?.close();await cleanUp(state.profile,passed)}
