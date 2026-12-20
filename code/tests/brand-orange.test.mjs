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
test('neutrals follow the A-2 table: Cloud White light, Graphite dark with two surfaces and two text greys',()=>{
 assert.equal(Object.keys(surfaceTokens).length,14)
 assert.deepEqual(surfaceTokens['--dsw-specific-selector'],{light:'#E8EEF5',dark:'#303640'})
 for(const name of ['--dsw-alias-bg-layer-1','--dsw-alias-bg-layer-2','--dsw-specific-input-major'])assert.deepEqual(surfaceTokens[name],{light:'#FFFFFF',dark:'#181B20'})
 assert.deepEqual(surfaceTokens['--dsw-specific-sidebar-fill'],{light:'#EDF1F6',dark:'#181B20'})
 assert.deepEqual(surfaceTokens['--dsw-alias-bg-base'],{light:'#F5F7FA',dark:'#121417'})
 assert.deepEqual(surfaceTokens['--dsw-alias-interactive-bg-hover'],{light:'#E8EEF5',dark:'#303640'})
 assert.deepEqual(surfaceTokens['--dsw-alias-border-l1'],{light:'#DFE5ECA8',dark:'#323841A8'})
 assert.deepEqual(surfaceTokens['--dsw-alias-border-l2'],{light:'#DFE5EC',dark:'#323841'})
 assert.deepEqual(surfaceTokens['--dsw-alias-border-l3'],{light:'#C6CEDA',dark:'#46505E'})
 assert.deepEqual(surfaceTokens['--dsw-alias-label-primary'],{light:'#171D27',dark:'#F1F4F9'})
 for(const name of ['secondary','tertiary','caption'])assert.deepEqual(surfaceTokens['--dsw-alias-label-'+name],{light:'#566477',dark:'#A8B4C5'})
 for(const name of Object.keys(brandTokens))assert.ok(!(name in surfaceTokens),name+' stays a brand token')
 assert.ok(!('--dsw-alias-label-primary-foreground' in surfaceTokens))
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

// Review 16 M8: the startup window (app/main/index.ts) and the renderer's canvas (app/renderer/style.css) copy the
// workbench canvas fig-skin sets; a token change must reach them, or the window flashes another colour on start.
test('the startup and renderer canvas match fig-skin\'s alias-bg-base', async () => {
  const { readFile } = await import('node:fs/promises')
  const { light, dark } = surfaceTokens['--dsw-alias-bg-base']
  const index = await readFile(new URL('../app/main/index.ts', import.meta.url), 'utf8')
  const startup = index.match(/return dark \? '(#[0-9A-Fa-f]{6})' : '(#[0-9A-Fa-f]{6})'/)
  assert.ok(startup, 'startupBackground in index.ts')
  assert.deepEqual([startup[2], startup[1]].map(c => c.toUpperCase()), [light.toUpperCase(), dark.toUpperCase()])
  const css = await readFile(new URL('../app/renderer/style.css', import.meta.url), 'utf8')
  const canvas = css.match(/--canvas: light-dark\((#[0-9A-Fa-f]{6}), (#[0-9A-Fa-f]{6})\)/)
  assert.ok(canvas, '--canvas in style.css')
  assert.deepEqual([canvas[1], canvas[2]].map(c => c.toUpperCase()), [light.toUpperCase(), dark.toUpperCase()])
})
