import {pageRoute,registerPageRoute} from '../../harness/shared/http.js'
export function apply(ctx) {
 registerPageRoute(ctx,'/outputs-probe','outputs test probe',pageRoute({prefix:'/outputs-probe',endpoints:{
  async patch({id,input}) {
   const agent=ctx.get('agents').get(id)
   const {results}=await ctx.get('tools').execute({agent,signal:AbortSignal.timeout(10000),log:{turn:1,step:1},
    calls:[{type:'tool_call',id:'synthetic-patch',name:'apply_patch',arguments:JSON.stringify({input})}]})
   return results[0].result
  },
  // Offline projections only. Do not run a child or contact a model.
  async prior({id}) {
    const agent=ctx.get('agents').get(id)
    const command=`gh() { for n in 2 3 4 5 6; do echo https://github.com/fixture/app/pull/$n; done; }; gh pr list --state all`
    const {results}=await ctx.get('tools').execute({agent,signal:AbortSignal.timeout(10000),log:{turn:1,step:1},
      calls:[{type:'tool_call',id:'synthetic-pr',name:'bash',arguments:JSON.stringify({command,description:'Read offline pull request history'})}]})
    return results[0].result
  },
  catalog({id, childId}) {
    const session = ctx.get('agents').get(id).session
    session.append('subagent/catalog', { version: 3, mode: 'continuable', childId, childCreatedAt: Date.now(), name: 'review', label: '检查文件范围' })
    session.append('subagent/catalog', { version: 3, mode: 'external', childId: 'fixture-external', childCreatedAt: Date.now(), name: 'external', label: '只读审阅' })
    return true
  },
  declare({id,files}) {const agent=ctx.get('agents').get(id);agent.session.append('deliverables/presented',{turn:1,callId:'synthetic-output',files});return true}
 }}))
}
