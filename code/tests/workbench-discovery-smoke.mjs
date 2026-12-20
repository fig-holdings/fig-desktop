import assert from 'node:assert/strict'
import {readFile,realpath,writeFile} from 'node:fs/promises'
import {execFileSync} from 'node:child_process'
import {chmod,mkdir} from 'node:fs/promises'
import {join} from 'node:path'
import {fakeToolsFirst,isolatedProfile,launchFig,cleanUp,closeFig} from '../scripts/isolated-fig.mjs'
import {evidenceDir,insertProbes,openWorkbench,writeResult} from './helpers/fig-smoke.mjs'
const evidence=await evidenceDir('workbench-discovery')
const state=await isolatedProfile('workbench-discovery')
const fake=join(state.profile,'fake-gh')
state.env.PATH=await fakeToolsFirst(fake)
const pulls=Array.from({length:7},(_,i)=>({url:`https://github.com/fixture/app/pull/${i+1}`,number:i+1,
  title:['调整工作区目录与分支入口','改进窄屏下的文件名显示','保留最近一次检查结果','添加本地预览与导航测试','缩短变更摘要','检查工作树状态','另一条分支的个人请求'][i],
  headRefName:i===6?'other':'feature',baseRefName:'release',state:i===0||i===6?'OPEN':i===2?'CLOSED':'MERGED',
  additions:40+i,deletions:i+1,headRefOid:'a'.repeat(40),statusCheckRollup:i===0?[{status:'COMPLETED',conclusion:'FAILURE'}]:[]}))
await writeFile(join(fake,'gh'),`#!${process.execPath}
const pulls=${JSON.stringify(pulls)}
require('node:fs').appendFileSync(${JSON.stringify(join(fake,'calls.log'))}, process.argv.slice(2,4).join(' ')+'\\n')
const requested=[{number:8,title:'检查构建结果',url:'https://github.com/fixture/app/pull/8',repository:{nameWithOwner:'fixture/app'},author:{login:'reviewer'}}]
process.stdout.write(JSON.stringify(process.argv[2]==='search'?requested:process.argv[3]==='view'?pulls.find(p=>p.url===process.argv[4]):pulls.filter(p=>p.state==='OPEN')))
`)
await chmod(join(fake,'gh'),0o755)
await insertProbes(state,['handoff-probe','workbench-outputs-probe'])
let app,page,passed=false;const checks=[]
async function probe(endpoint,payload){return page.evaluate(async({endpoint,payload})=>(await(await fetch('/handoff-probe/'+endpoint,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)})).json()).value,{endpoint,payload})}
async function capture(name){await page.screenshot({path:join(evidence,name+'.png')});const shell=await readFile(new URL('../app/main/window.css',import.meta.url),'utf8');await writeFile(join(evidence,name+'.html'),await page.evaluate(shell=>{const clone=document.documentElement.cloneNode(true);clone.querySelectorAll('script,link,img').forEach(n=>n.remove());const style=document.createElement('style');style.textContent=[...document.styleSheets,...document.adoptedStyleSheets].flatMap(s=>{try{return [...s.cssRules].map(r=>r.cssText)}catch{return []}}).join('\n')+'\n'+shell;clone.querySelector('head').append(style);return '<!doctype html>'+clone.outerHTML},shell))}
try{
 const main=join(state.documents,'group','app'), tree=join(state.documents,'.worktrees','feature')
 await mkdir(main,{recursive:true});await mkdir(join(state.documents,'.worktrees'),{recursive:true})
 const git=(...args)=>execFileSync('git',['-C',main,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid',...args])
 git('init','-b','main');git('commit','--allow-empty','-m','fixture');git('worktree','add','-b','feature',tree)
  git('update-ref','refs/remotes/origin/main','HEAD')
  await writeFile(join(tree,'committed.txt'),'only committed\n');git('-C',tree,'add','.');git('-C',tree,'commit','-qm','feature')
  git('remote','add','origin','https://github.com/fixture/app.git')
  git('update-ref','refs/remotes/origin/release','main')
  await writeFile(join(main,'only-main.txt'),'main');await writeFile(join(tree,'only-feature.txt'),'feature')
 app=await launchFig(state.env);page=await openWorkbench(app)
 const errors=[];page.on('pageerror',e=>errors.push(e.message))
 const item=await probe('parent',{workspacePath:state.documents,preset:'workspace-write',title:'Workbench alignment'})
  const synthetic=await probe('parent',{workspacePath:state.documents,preset:'workspace-write',title:'Synthetic review'})
  const outputProbe=(endpoint,data)=>page.evaluate(async({endpoint,data})=>(await(await fetch('/outputs-probe/'+endpoint,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)})).json()).value,{endpoint,data})
  assert.equal(await outputProbe('catalog',{id:item.id,childId:synthetic.id}),true)
  await probe('hold',{id:item.id});await probe('followup',{id:item.id,text:'Offline alignment test'})
  // Record an actual successful tool result, without invoking an installed gh or contacting GitHub.
  const history=await outputProbe('prior',{id:item.id})
  assert.ok(!history.isError,JSON.stringify(history))
  const input='*** Begin Patch\n*** Add File: group/app/touched.js\n+const changed = true\n*** Add File: .worktrees/feature/touched.js\n+const touched = true\n*** End Patch'
  const logged=await page.evaluate(async data=>{const r=await fetch('/outputs-probe/patch',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)});return [r.status,await r.text()]},{id:item.id,input})
  assert.equal(logged[0],200,JSON.stringify(logged));assert.ok(!JSON.parse(logged[1]).value.isError,logged[1])
  const sample=await page.evaluate(async session=>{
    const read=async(endpoint,payload)=>(await(await fetch('/fig-development-workbench/'+endpoint,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({session,...payload})})).json()).value
    const {batch,related}=await read('status',{})
    const rows=await Promise.all(related.map(target=>read('checkout-pulls',{target,batch})))
    return rows.map(row=>[row.branch,row.session.filter(p=>p.current&&p.open).length]).sort()
  },item.id)
  assert.deepEqual(sample,[['feature',1],['main',0]])
  const calls=(await readFile(join(fake,'calls.log'),'utf8')).trim().split('\n')
  const count=cmd=>calls.filter(line=>line===cmd).length
  assert.equal(count('pr list'),1);assert.equal(count('search prs'),1);assert.equal(count('pr view'),5)
  checks.push({sharedCheckouts:sample,listCalls:count('pr list'),reviewCalls:count('search prs'),historicalCalls:count('pr view')})
  const group=page.locator(`[data-row-key="workspace:${item.workspaceId}"]`);await group.waitFor();if(await group.getAttribute('aria-expanded')!=='true')await group.click();await page.locator(`[data-row-key="session:${item.id}"]`).click()
 for(const theme of ['light','dark']){
  await page.setViewportSize({width:1200,height:900});await page.locator('[data-slot="sidebar"]').first().locator('[data-slot="settings.launcher"] button[data-signed-out]').click();await page.getByRole('menuitem',{name:'主题外观',exact:true}).hover();await page.getByRole('menuitemradio',{name:theme==='dark'?'深色':'浅色',exact:true}).click()
   for(const width of [900,390]){
   await page.setViewportSize({width,height:900});if(width===390){await page.locator('[data-sidebar-opener]').click();await page.keyboard.press('Escape');await page.waitForTimeout(500)}
   const pop=page.locator('[data-fig-workbench="overlay"]');await page.locator('[data-session-panel-toggle]:visible').first().click();await pop.waitFor()
    await pop.locator('[data-fig-checkout-details=".worktrees/feature"]').waitFor({timeout:12000})
    await pop.locator('[data-fig-workbench-open-diff="branch"][title*="origin/release"]').waitFor({timeout:12000})
    assert.equal(await pop.locator('[data-fig-workbench-outputs]').count(),0)
    assert.equal(await pop.locator('[data-fig-workbench-pull]').count(),5)
    assert.equal(await pop.locator('[data-fig-workbench-pull="7"]').count(),0)
    await page.locator('[data-fig-subagents]:visible').waitFor({timeout:4000})
    assert.equal(await page.locator('[data-session-panel-section="subagents"]:visible').count(),0)
   const metric=await pop.evaluate(n=>{const b=n.getBoundingClientRect();return {left:b.left,right:b.right,width:innerWidth,overflow:document.documentElement.scrollWidth-innerWidth,
    cardOverflow:n.scrollWidth-n.clientWidth,gap:document.querySelector('[data-composer-card]').getBoundingClientRect().top-n.closest('aside').getBoundingClientRect().bottom}})
   assert.equal(metric.cardOverflow,0);assert.ok(metric.gap>=0,JSON.stringify(metric))
   // The overlay is DSH's Session panel (DSH places it); the section stays inside the window.
   assert.ok(metric.left>=0&&metric.right<=metric.width,JSON.stringify(metric));assert.equal(metric.overflow,0);checks.push({theme,width,...metric});await capture(`${theme}-${width}`)
   await page.keyboard.press('Escape');await pop.waitFor({state:'hidden'})
   const agents=page.locator('[data-fig-subagents]:visible')
   assert.equal(await agents.innerText(),'2');await agents.click()
   const list=page.locator('[data-fig-agent-list]:visible');await list.waitFor()
   assert.ok(await list.locator('[data-fig-agent-state="external"] button').isDisabled())
   const box=await list.boundingBox();assert.ok(box.y>=32&&box.x>=0&&box.x+box.width<=width,JSON.stringify(box))
   await capture(`${theme}-${width}-agents`);await page.keyboard.press('Escape');await list.waitFor({state:'hidden'})
  }
  await page.setViewportSize({width:1200,height:900});await page.locator('[data-sidebar-right-expand]').click();await page.waitForTimeout(400);await page.locator('[data-session-panel-toggle]:visible').first().click();await page.locator('[data-fig-workbench="overlay"]').waitFor();await capture(`${theme}-1200-right-sidebar`);await page.keyboard.press('Escape');await page.locator('[data-sidebar-right-toggle]').click()
 }
  await probe('stop',{id:item.id})
  await page.setViewportSize({width:1600,height:1000})
  page.setDefaultTimeout(10000)
  await page.waitForTimeout(600) // allow the 1200px overlay to settle into its docked layout
  const card=page.locator('[data-fig-workbench="docked"]')
  if(!await card.isVisible())await page.locator('[data-session-panel-toggle]:visible').first().click()
  await card.locator('[data-fig-checkout-details=".worktrees/feature"]').waitFor()
  await card.locator('[data-fig-checkout-details="group/app"]').waitFor()
  assert.equal(await card.locator('select,[data-fig-workbench-commit],[data-fig-workbench-push]').count(),0)
  assert.equal(await card.locator('[data-fig-workbench-open-diff="uncommitted"]').count(),2)
  const branch=card.locator('[data-fig-workbench-open-diff="branch"]')
  await card.locator('[data-fig-workbench-open-diff="branch"][title*="origin/release"]').waitFor()
  await card.locator('[data-fig-workbench-pulls]').getByText('显示更多').click()
  assert.equal(await card.locator('[data-fig-workbench-pull]').count(),6)
  const reviews=card.locator('[data-fig-workbench-requests-toggle]')
  assert.equal(await card.locator('[data-fig-review-request]').count(),0)
  await reviews.click();assert.equal(await card.locator('[data-fig-review-request]').count(),1);await reviews.click()
  await card.locator('[data-fig-workbench-other-pulls]').click()
  await card.locator('[data-fig-pull-menu="7"]').click()
  assert.equal(await card.locator('[data-fig-pull-menu-list="7"] button').count(),2)
  assert.equal(await card.locator('[data-fig-pull-detail],[data-fig-pull-merge],[data-fig-pull-worktree]').count(),0)
  await card.locator('[data-fig-pull-pin="7"]').click()
  assert.match(await card.locator('[data-fig-workbench-pull="7"]').innerText(),/已置顶/)
  await card.locator('[data-fig-pull-menu="7"]').click();await card.locator('[data-fig-pull-pin="7"]').click()
  await page.setViewportSize({width:1600,height:560})
  const dock=page.locator('aside[data-session-panel="docked"]')
  await page.waitForFunction(()=>{const n=document.querySelector('aside[data-session-panel="docked"]');return n&&Math.abs(n.getBoundingClientRect().bottom-innerHeight+12)<2&&n.scrollHeight>n.clientHeight})
  await dock.evaluate(n=>n.scrollTop=0);await capture('long-dock')
  const dockBottomGap=await dock.evaluate(n=>innerHeight-n.getBoundingClientRect().bottom)
  assert.ok(await dock.evaluate(n=>{const b=n.getBoundingClientRect();return n.contains(document.elementFromPoint(b.left+20,b.bottom-26))}))
  await page.setViewportSize({width:1600,height:1000})
  await capture('dark-1600');assert.match(await branch.getAttribute('title'),/origin\/release/)
  const manifest=page.waitForRequest(r=>r.url().endsWith('/fig-development-workbench/diff'))
  await branch.click()
  assert.equal((await manifest).postDataJSON().selection?.ref,'refs/remotes/origin/release')
  await page.locator('[data-fig-diff-file="committed.txt"]').waitFor()
  await page.locator('[data-fig-development-diff]').getByText('对比 origin/release').waitFor()
  assert.equal(await page.locator('[data-fig-diff-file]').count(),1)
  assert.equal(await page.locator('[data-fig-diff-line]').count(),0)
  await page.locator('[data-fig-diff-file="committed.txt"] > button').click()
  await page.getByText('+ only committed',{exact:true}).waitFor()
  await page.locator('[data-fig-development-diff] button[aria-pressed=false]').first().click()
  await page.locator('[data-fig-diff-file="touched.js"]').waitFor()
  assert.equal(await page.locator('[data-fig-diff-file]').count(),2)
  const search=page.locator('[data-fig-development-diff] input[type=search]')
  await search.fill('only-feature');assert.equal(await page.locator('[data-fig-diff-file]').count(),1)
  await search.fill('')
  await page.locator('[data-fig-touched-filter]').click()
  assert.equal(await page.locator('[data-fig-diff-file]').count(),1)
  await page.locator('[data-fig-diff-file="touched.js"] > button').click()
  await page.getByText('+ const touched = true',{exact:true}).waitFor()
  await capture('dark-1600-filter')
  await page.locator('[data-sidebar-right-toggle]').click()
  const response=page.waitForResponse(r=>r.url().endsWith('/fig-development-workbench/open-checkout'))
  await card.locator('[data-fig-checkout-menu=".worktrees/feature"]').click()
  await card.locator('[data-fig-open-checkout]').click()
  const opened=await (await response).json();assert.ok(opened.value?.sessionId,JSON.stringify(opened))
  await page.locator(`[data-conversation-session="${opened.value.sessionId}"]`).first().waitFor()
  const child=await probe('inspect',{id:opened.value.sessionId}), parent=await probe('inspect',{id:item.id})
  assert.equal(await realpath(child.cwd),await realpath(tree));assert.equal(await realpath(parent.cwd),await realpath(state.documents));assert.equal(child.preset,parent.preset);assert.equal(child.approval,parent.approval)
  await page.locator(`[data-row-key="session:${item.id}"]`).click()
  await page.locator('[data-fig-subagents]:visible').click()
  await page.locator('[data-fig-agent-list]:visible').getByText('检查文件范围').click()
  await page.locator(`[data-conversation-session="${synthetic.id}"]:visible`).waitFor()
  checks.push({followPatch:true,relatedCheckouts:2,autoBase:'origin/release',committedOnly:true,lazy:true,search:true,sessionFilter:true,childDirectoryAndPermissions:true,
    dockBottomGap,dockClearanceChecked:true,subagentPopover:true,syntheticNavigation:true,otherPullsCollapsed:true,readonlyPin:true})
  assert.deepEqual(errors,[])
  passed=true;await writeResult(evidence,{status:'pass',checks});console.log('PASS',evidence)
}catch(e){await page?.screenshot({path:join(evidence,'failure.png')});throw e}finally{try{if(app)await closeFig(app).catch(e=>{if(passed)throw e})}finally{await cleanUp(state.profile,passed)}}
