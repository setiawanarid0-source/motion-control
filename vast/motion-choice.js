// Convert the duration-based target into a time value per cent. At 15 s
// one extra cent has to save two minutes. Fixed weights for the whole pool
// make the outcome independent of irrelevant or dominated alternatives.
export function valueOrder(spec){
  const blocks=Math.max(1,Math.ceil(Math.round((spec.duration??spec.frames/24)*10)/50));
  const cents=15+5*blocks;
  const secondsPerCent=120*((cents-5)/25)/(cents/30);
  const score=o=>o.estimatedSeconds+Math.round(o.estimate.safety.totalCost*10000)*secondsPerCent/100;
  return {secondsPerCent,compare:(a,b)=>{
    const gap=score(a)-score(b);
    return Math.abs(gap)>1e-7?gap:a.estimatedSeconds-b.estimatedSeconds ||
      a.estimate.safety.totalCost-b.estimate.safety.totalCost;
  }};
}

export function matchReport(priced,maxMinutes,maxBudget,now=Date.now()){
  const counts={memory:0,host:0,time:0,budget:0,both:0,within:0};
  const compared=[];
  for(const offer of priced){
    if(offer.estimate.memory?.failed){counts.memory++;continue;}
    const seconds=offer.estimatedSeconds, {releaseSeconds,totalCost:total}=offer.estimate.safety;
    if(offer.availableUntil!=null && offer.availableUntil<now+(seconds+releaseSeconds)*1000){
      counts.host++;
      continue;
    }
    const time=seconds>=maxMinutes*60, money=total>maxBudget;
    counts[time?(money?'both':'time'):(money?'budget':'within')]++;
    compared.push({name:offer.name,gpuCount:offer.gpuCount,seconds,total});
  }
  const cheapest=(a,b)=>a.total-b.total || a.seconds-b.seconds;
  const quickest=(a,b)=>a.seconds-b.seconds || a.total-b.total;
  const picks=new Map();
  function pick(pool,order,label){
    const first=pool.sort(order)[0];
    if(!first)return;
    if(!picks.has(first))picks.set(first,[]);
    picks.get(first).push(label);
  }
  pick(compared.filter(o=>o.total<=maxBudget),quickest,'Tercepat dalam anggaran');
  pick(compared.filter(o=>o.seconds<maxMinutes*60),cheapest,'Termurah dalam batas waktu');
  if(!picks.size){
    pick(compared,cheapest,'Paling hemat');
    pick(compared,quickest,'Tercepat');
  }
  // Surface a near miss even when the two extremes are both impractical.
  if(!counts.within){
    const excess=o=>Math.max(0,o.total/maxBudget-1)+Math.max(0,(o.seconds+1)/(maxMinutes*60)-1);
    const closest=compared.slice().sort((a,b)=>excess(a)-excess(b) || quickest(a,b))[0];
    if(closest && !picks.has(closest))picks.set(closest,['Paling dekat dengan batas']);
  }
  return {counts,comparisons:[...picks].map(([row,labels])=>({...row,labels}))};
}
