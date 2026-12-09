import test from 'node:test'
import assert from 'node:assert/strict'
import {brandTokens,brandCss,installBrand,surfaceTokens} from '../harness/fig-skin/client-brand.js'
test('VI v0.4 semantic orange overrides retain semantic success/error colors',()=>{
 assert.equal(brandTokens['--dsw-alias-brand-primary'].light,'#ff6a1a')
 assert.equal(brandTokens['--dsw-alias-brand-primary'].dark,'#ff6a1a')
 assert.equal(brandTokens['--dsw-alias-button-info-fill'].light,'#ff6a1a')
 assert.ok(!Object.keys(brandTokens).some(key=>/success|error|warn/.test(key)))
 assert.match(brandCss,/1\.4s/);assert.match(brandCss,/1\.6s/);assert.match(brandCss,/prefers-reduced-motion/)
})
test('brand adapter depends on public override and read-only session status',()=>{
 const source=String(installBrand)
 assert.match(source,/theme\.overrideTokens/);assert.match(source,/sessionStatus\.subscribe/)
 assert.match(source,/disposeTokens\(\)/);assert.match(source,/stopLabels\(\)/);assert.match(source,/stopButtons\(\)/)
})
test('dark keeps two surfaces and two text greys; light three surfaces and two text greys',()=>{
 for(const name of ['--dsw-alias-bg-layer-1','--dsw-alias-bg-layer-2','--dsw-specific-input-major'])assert.deepEqual(surfaceTokens[name],{light:'var(--dsw-static-neutral-bluish-00)',dark:'var(--dsw-specific-sidebar-fill)'})
 assert.equal(surfaceTokens['--dsw-alias-label-primary'].dark,'rgba(255, 255, 255, .95)')
 assert.equal(surfaceTokens['--dsw-alias-label-secondary'].dark,'rgba(255, 255, 255, .5)');assert.equal(surfaceTokens['--dsw-alias-label-tertiary'].dark,'rgba(255, 255, 255, .5)');assert.equal(surfaceTokens['--dsw-alias-label-caption'].dark,'rgba(255, 255, 255, .5)')
 assert.deepEqual(surfaceTokens['--dsw-alias-bg-base'],{light:'var(--dsw-static-neutral-bluish-60)',dark:'var(--dsw-static-neutral-bluish-950)'})
 for(const name of ['secondary','tertiary','caption'])assert.equal(surfaceTokens['--dsw-alias-label-'+name].light,'rgba(0, 0, 0, .6)')
 assert.equal(surfaceTokens['--dsw-alias-label-primary'].light,'rgba(0, 0, 0, .95)')
 assert.equal(Object.keys(surfaceTokens).length,8)
 assert.match(String(installBrand),/surfaceTokens/)
})
test('team and personal install identical theme tokens; only team installs the sliding pill',async()=>{
 const calls=[],root=new Map(),head=[]
 globalThis.document={head:{append:node=>head.push(node)},documentElement:{setAttribute:(k,v)=>root.set(k,v),removeAttribute:k=>root.delete(k)},
  createElement:()=>({textContent:'',dataset:{},setAttribute(){},remove(){}}),createTreeWalker:()=>({nextNode:()=>false}),querySelectorAll:()=>[],querySelector:()=>null}
 globalThis.MutationObserver=class{observe(){}disconnect(){}takeRecords(){return[]}};globalThis.requestAnimationFrame=()=>0;globalThis.cancelAnimationFrame=()=>{}
 globalThis.ResizeObserver=class{observe(){}disconnect(){}}
 const ctx={theme:{overrideTokens:(source,tokens)=>{calls.push([source,tokens]);return()=>{}}},uiSession:{sessionStatus:{getSnapshot:()=>new Map(),subscribe:()=>()=>{}}}}
 try{
  for(const edition of ['personal','team']){
   calls.length=0;root.clear()
   const dispose=installBrand(ctx,{ready:Promise.resolve({edition})});await new Promise(r=>setTimeout(r,0))
   assert.equal(calls.length,1);assert.ok(calls.every(([source])=>source==='@local/dsh-fig-skin'))
   assert.deepEqual(calls[0][1],{...brandTokens,...surfaceTokens})
   assert.equal(root.has('data-fig-team'),edition==='team');dispose();assert.equal(root.has('data-fig-team'),false)
  }
 }finally{delete globalThis.document;delete globalThis.MutationObserver;delete globalThis.requestAnimationFrame;delete globalThis.cancelAnimationFrame;delete globalThis.ResizeObserver}
})
