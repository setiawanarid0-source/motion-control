// All queries use the existing authenticated Vast list endpoint. Only lists,
// never leases. Keep partial results and make truncation visible to the caller.
const pageSize=100, extraPages=6;
const by=(key,dir='desc')=>[[key,dir],['inet_down','desc']];
const splitKeys=['dph_total','inet_down','gpu_mem_bw','disk_bw','cpu_cores_effective','gpu_ram'];

function split(query,rows,market){
  if(market){
    // A full, price-sorted 32 GB (or 40 GB, etc.) page can otherwise
    // hide every higher class. Visit the unseen VRAM range first, even
    // when every price and every bandwidth on the current page ties.
    const range=query.gpu_ram;
    const largest=Math.max(...rows.map(r=>Number(r?.gpu_ram)||0));
    const next=market.bands.find(b=>b.gte>Math.max(largest,range.gte) && b.gte<=range.lte);
    if(next)return [{...query,gpu_ram:{...range,gte:next.gte}},
      {...query,gpu_ram:{...range,lte:next.gte-1}}];
  }
  for(const key of splitKeys){
    // Never partition VRAM classes by optional fields. Missing values would
    // disappear from both halves of a full page.
    if(market && (key==='cpu_cores_effective' || key==='disk_bw'))continue;
    const values=rows.map(r=>Number(r?.[key])).filter(n=>Number.isFinite(n)&&n>0).sort((a,b)=>a-b);
    if(values.length<2 || values[0]===values.at(-1))continue;
    // Strictly disjoint ranges. Splitting only by price loses whole clusters
    // of identically priced GPUs, so fall through to bandwidth and disk.
    // A sorted page is a prefix of the range. Advance past most known
    // values and leave both partitions non-empty even on a tied page.
    const cut=values[Math.floor(values.length*.8)];
    const pivot=cut===values[0]?values.find(v=>v>values[0]):cut;
    const range=query[key]??{};
    if(range.eq!=null || pivot<=(range.gte??0) || pivot>=(range.lt??Infinity) || pivot>(range.lte??Infinity))continue;
    if(key==='gpu_ram' && range.lte!=null && Number.isInteger(pivot))
      return [{...query,gpu_ram:{...range,lte:pivot-1}},{...query,gpu_ram:{...range,gte:pivot}}];
    const {lte,...lo}=range;
    return [{...query,[key]:{...lo,lt:pivot}},{...query,[key]:{...range,gte:pivot}}];
  }
}

// Prove coverage on the primary partition only. The extra orderings also
// find candidates when Vast limits a page or throttles an individual query.
export async function inventoryPages(body,listings,minutes,market=null){
  // The deployed /bundles endpoint may truncate at 64 even for limit=100.
  const limit=market?64:pageSize;
  const base={...body,limit};
  const batch=[], queue=[];
  let failed=0, full=0, unresolved=0;
  async function collect(queries,partition=false){
    const results=await Promise.allSettled(queries.map(q=>listings(q)));
    for(const [i,result] of results.entries()){
      const query=queries[i];
      batch.push({query,result});
      if(result.status!=='fulfilled'){
        failed++;
        continue;
      }
      if(result.value.length<limit)continue;
      full++;
      if(!partition)continue;
      const pair=split(query,result.value,market);
      if(pair)queue.push(...pair);
      else unresolved++;
    }
  }
  const throttled=()=>batch.some(b=>b.result.reason?.providerStatus===429);
  if(market){
    // A single request covers all VRAM classes even when Vast only accepts
    // the first lookup. Only partition a full page, never burst per class.
    await collect([base],true);
    if(full && market.bands.length>1){
      queue.length=0;
      unresolved=0;
      // Keep the new 16 GB tier separate from 24 GB and the larger cards.
      // A page full of cheap 16 GB listings must not displace the old tiers.
      // Never spend an extra page on the gap between 16 and 24 GB.
      const [small,standard,larger]=market.bands;
      queue.push({...base,gpu_ram:standard});
      if(larger)queue.push({...base,gpu_ram:{gte:larger.gte,lte:base.gpu_ram.lte}});
      queue.push({...base,gpu_ram:small});
    }
    if(market.short && !failed)await collect([{...base,duration:{gte:1,lt:minutes*60}}],true);
  }else{
    const wide={...base};
    delete wide.gpu_ram;
    delete wide.cpu_ram;
    // Duration is an upper bound on a job, not a minimum host lifetime.
    // When Vast omits duration from a result, only a full-window query can
    // prove availability. Include explicit short listings on every search.
    await collect([wide,
      {...base,external:{eq:true},order:by('dlperf_per_dphtotal')},
      {...base,duration:{gte:1,lt:minutes*60},order:by('gpu_mem_bw')}
    ],true);
  }
  if(!market && (failed || full) && !throttled()){
    await collect([
      {...base,num_gpus:{eq:1},order:by('dlperf')},
      ...(base.num_gpus?.eq===1?[]:[{...base,num_gpus:{eq:2},order:by('dlperf')}]),
      {...base,order:by('gpu_mem_bw')},
      {...base,order:[['inet_down','desc'],['disk_bw','desc']]}
    ]);
  }
  const width=market?1:2;
  // Keep the usual first request cheap. On saturated ranges allow enough
  // partitions to reach the largest class even if lower ones are full.
  const maxPages=market?Math.max(extraPages,2*market.bands.length):extraPages;
  for(let n=0;queue.length&&n<maxPages;n+=width){
    if(throttled())break;
    await collect(queue.splice(0,width),true);
  }
  const capped=unresolved+queue.length;
  return {queries:batch.map(b=>b.query),batches:batch.map(b=>b.result),
    audit:{requests:batch.length,failed,full,capped,...(market?{throttled:throttled()}:{}),incomplete:Boolean(failed||capped)}};
}
