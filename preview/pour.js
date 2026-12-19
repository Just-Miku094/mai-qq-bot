'use strict';

// Native snapshots keep the same layout, scroll offsets and filled forms.
// The second view-transition group holds only the glass rim, never a UI copy.
(() => {
  const html=document.documentElement;
  const reduce=matchMedia('(prefers-reduced-motion: reduce)');
  const impact=.245;
  const clipRule=':root.sd-pouring::view-transition-new(root)';
  const css=`
    :root.sd-pouring { view-transition-name: root !important }
    :root.sd-pouring, :root.sd-pouring *, :root.sd-pouring *::before, :root.sd-pouring *::after {
      transition:none !important; animation-play-state:paused !important;
    }
    :root.sd-pouring body, :root.sd-pouring body * { view-transition-name:none !important }
    :root.sd-pouring body > svg.sd-waterline {
      view-transition-name:sd-waterline !important;
      position:fixed; inset:0; width:100%; height:100%; overflow:hidden;
      pointer-events:none; user-select:none; z-index:2147483646;
    }
    :root.sd-pouring::view-transition { pointer-events:none !important }
    :root.sd-pouring::view-transition-group(root),
    :root.sd-pouring::view-transition-group(sd-waterline) {
      animation:none !important; pointer-events:none !important;
    }
    :root.sd-pouring::view-transition-group(root) { z-index:0 }
    :root.sd-pouring::view-transition-group(sd-waterline) { z-index:1 }
    :root.sd-pouring::view-transition-image-pair(*) {
      isolation:isolate !important; animation:none !important;
    }
    :root.sd-pouring::view-transition-old(*), :root.sd-pouring::view-transition-new(*) {
      animation:none !important; mix-blend-mode:normal !important; opacity:1 !important;
    }
    :root.sd-pouring::view-transition-old(root) { z-index:0 }
    :root.sd-pouring::view-transition-new(root) {
      z-index:1; clip-path:inset(100% 0 0 0);
      animation:sd-pour-hold 2.5s linear both !important;
    }
    @keyframes sd-pour-hold { from { transform:translateZ(0) } to { transform:translateZ(0) } }`;
  const unit=x=>Math.min(1,Math.max(0,x));
  const ease=x=>x*x*(3-2*x);
  const n=x=>Math.round(x*10)/10;
  const pi=Math.PI;
  const {sin,cos,exp}=Math;
  const node=tag=>document.createElementNS('http://www.w3.org/2000/svg',tag);

  function waterline(dark){
    const svg=node('svg');
    svg.classList.add('sd-waterline');
    svg.setAttribute('aria-hidden','true');
    svg.setAttribute('focusable','false');
    const path=(color,width,alpha,offset=0)=>{
      const p=node('path');
      p.setAttribute('fill','none');
      p.setAttribute('stroke',color);
      p.setAttribute('stroke-width',width);
      p.setAttribute('stroke-opacity',alpha);
      p.setAttribute('stroke-linecap','round');
      p.setAttribute('stroke-linejoin','round');
      if(offset)p.setAttribute('transform','translate(0 '+offset+')');
      svg.appendChild(p);
      return p;
    };
    const blue=dark?'var(--water-rim,#66dafa)':'var(--water-rim,#70b8ee)';
    const glow=path(blue,14,.075);
    const shadow=path('#102e52',6,.26,1.5);
    const glass=path(blue,4,.52);
    const gleam=path('#f7ffff',1.45,.94,-.65);
    const inner=path(dark?'#86dfff':'#ffffff',1.25,.52,4.4);
    const shimmer=path('#ffffff',1.7,.86);
    const ripples=path(blue,1.45,.88);
    document.body.append(svg);
    return {svg,paint(edge,foam,spark,ring){
      for(const p of [glow,shadow,glass,gleam])p.setAttribute('d',edge);
      inner.setAttribute('d',foam);
      shimmer.setAttribute('d',spark);
      ripples.setAttribute('d',ring);
    }};
  }

  // Quadratics through segment midpoints give a continuous tangent. All mask
  // contours wind clockwise so overlapping drops and sheets stay filled.
  function curve(points){
    let d='';
    for(let i=1;i<points.length-1;i++){
      const [x,y]=points[i],[nx,ny]=points[i+1];
      d+='Q'+n(x)+' '+n(y)+' '+n((x+nx)/2)+' '+n((y+ny)/2);
    }
    const [x,y]=points.at(-1);
    return d+'L'+n(x)+' '+n(y);
  }
  function frame(t,{w,h,x,y,spout},rim,style){
    let mask='',edge='',foam='',spark='',ring='';
    const drop=(cx,cy,r,ratio=1)=>{
      if(r<.7||cy-r>h+2||cx+r<0||cx-r>w)return;
      const a=n(r),b=n(r*ratio),l=n(cx-r),q=n(cx+r),m=n(cy);
      const arc='A'+a+' '+b+' 0 1 1 ';
      const circle='M'+l+' '+m+arc+q+' '+m+arc+l+' '+m+'Z';
      mask+=circle;edge+=circle;
      if(a>2.5)spark+='M'+n(cx-a*.58)+' '+n(cy-b*.2)+'q0 '+n(-b*.42)+' '+n(a*.5)+' '+n(-b*.44);
    };
    const progress=unit((t-impact)/(1-impact));
    const rise=.18*progress+.82*ease(progress);
    const lifted=sin(pi*rise);
    const pulse=unit((t-impact)/.29);
    const lift=Math.min(55,h*.061,w*.058);
    const center=x+sin(17*t)*Math.min(9,w*.01);
    const level=h+lift*.74-(h+lift*1.65)*rise;
    const roll=lift*(.24+.76*lifted);
    const height=px=>{
      const dx=(px-center)/w;
      const range=Math.abs(dx);
      const swell=sin(px/w*9+7*t)*.61+sin(17*dx-10*t)*.25+cos(26*dx+12*t)*.1;
      const swellAtImpact=exp(-range*11)*Math.max(0,1-progress*5)*.8;
      const crown=sin(pi*pulse)*exp(-(((px-center)/(lift+.1))**2)*.55)*.38;
      const wake=(1-pulse)*exp(-((range-.46*pulse)**2)*120)*sin(9*pulse+.2);
      return level+lift*(lifted*(range-.44)*1.45-swellAtImpact-wake*.71-crown)-roll*swell;
    };
    const surface=(from,to)=>{
      const count=Math.max(5,Math.min(100,Math.ceil((to-from)/Math.min(w/40,21))));
      const points=[];
      for(let i=0;i<=count;i++){
        const px=from+(to-from)*i/count;
        points.push([px,height(px)]);
      }
      return 'M'+n(from)+' '+n(points[0][1])+curve(points);
    };
    if(t>=impact){
      foam=surface(-21,w+21);
      mask+=foam+'V'+(h+28)+'H-21Z';
      if(pulse<1){
        const scale=Math.min(w/640,1)*sin(pi*pulse);
        for(const dir of [-1,1]){
          // Unequal launch angles and speeds. Each droplet follows a ballistic
          // arc until the advancing surface catches it.
          for(let i=0;i<6;i++){
            const seed=i*3.88+dir*1.55;
            const age=Math.max(0,pulse-.094*(1+sin(seed)));
            const dx=dir*(13+age*(168+110*cos(seed*3.6)))*Math.min(1,w/536);
            const px=x+dx;
            const top=h-9+Math.min(h*.18,172)*age*(5.45*age-(4.15+1.29*sin(seed*4.2)));
            const r=(3.9+1.7*cos(seed*6.1))*unit(age*11)*unit((height(px)-top)/18);
            drop(px,top,r,1.04+Math.abs(.42-age));
          }
          for(let j=1;j<3;j++){
            const a=center+dir*pulse*(j+1)*50,b=a+dir*(15+j*20)*scale;
            const z=height(a)+11+j*6,tail=height(b)+11+j*6;
            ring+='M'+n(a)+' '+n(z)+'Q'+n((a+b)/2)+' '+n((z+tail)/2+5*scale)+' '+n(b)+' '+n(tail);
          }
        }
      }
    }
    if(t<.72){
      const fall=unit(t/impact);
      const release=unit((t-.49)/.23);
      const base=height(center);
      const top=y+(h-y)*release**1.86;
      const end=t<impact?y+(h-y)*(fall*.21+.79*fall*fall):base;
      const length=end-top;
      const strength=unit(t/.055)*(1-ease(release));
      const radius=Math.min(spout,16,Math.max(8,w*.012))*strength;
      if(length>2&&radius>.6){
        const east=[],west=[];
        const arc=px=>{
          const u=(px-y)/(h-y);
          return x+sin(u*pi*.5)*(center-x)+radius*(.24*sin(10*u-15*t)+.19*sin(16*u-7*t))*sin(pi*u);
        };
        for(let i=0;i<=24;i++){
          const u=i/24,py=top+length*u;
          const mid=arc(py);
          const mouth=1.19*exp(-u*22)*(1-release);
          const footprint=(t<impact ? .67 : 2.44)*exp((u-1)*17);
          const r=radius*(.63+.088*cos(18*u-17*t)+.115*sin(9*u+8*t)+mouth+footprint);
          const blend=t<impact?0:Math.max(0,(u-.6)/.4)**3;
          east.push([mid+r,py+blend*(height(mid+r)-base)]);
          west.push([mid-r,py+blend*(height(mid-r)-base)]);
        }
        west.reverse();
        const start='M'+n(east[0][0])+' '+n(top);
        const right=start+curve(east);
        const left='M'+n(west[0][0])+' '+n(west[0][1])+curve(west);
        const tip=t<impact?'Q'+n(arc(end))+' '+n(end+radius*2.15)+' ':'V'+n(base+2*lift)+'L';
        const baseArc=tip+n(west[0][0])+' '+n(west[0][1]);
        const cap='Q'+n(arc(top))+' '+n(top+(release? -1.76: .56)*radius)+' '+n(east[0][0])+' '+n(top);
        mask+=right+baseArc+curve(west)+cap+'Z';
        if(t>=impact)foam=surface(-21,west[0][0])+surface(east.at(-1)[0],w+21);
        edge+=t<impact?right+baseArc+curve(west)+cap:right+left+cap;
        if(length>72){
          const a=top+.04*length,b=top+.38*length;
          spark+='M'+n(arc(a)+radius*.25)+' '+n(a)+'Q'+n(arc((a+b)/2)+radius*.15)+' '+n((a+b)/2)+' '+n(arc(b)+radius*.2)+' '+n(b);
        }
        for(let k=0;k<5;k++){
          const u=unit((t- .036-k*.065)/.245);
          const sign=k%2?1:-1;
          const px=x+sign*(16+11*(k%3)+u*11);
          const py=y+14+(h-y)*(.35*u+.65*u*u);
          if(py<end-8)drop(px,py,Math.min(5,radius*.42)*sin(pi*u),1.44);
        }
      }
    }
    // Only vector geometry changes per frame. No style reads, layout queries
    // or CSS variable invalidation on the application tree.
    style.clipPath=mask?'path("'+mask+'")':'inset(100% 0 0 0)';
    rim.paint(edge+foam,foam,spark,ring);
  }

  // Optional local feedback. One softly filtered noise buffer and a few short
  // resonances, scheduled on the same clock as the first visible frame.
  function streamAudio(enabled,dark,duration){
    if(!enabled||!navigator.userActivation?.isActive||!window.AudioContext)return null;
    let ctx;
    try{
      ctx=new AudioContext({latencyHint:'interactive'});
      const mix=ctx.createGain();
      mix.gain.value=.12;
      mix.connect(ctx.destination);
      return {start(){
        if(ctx.state!=='running')return;
        const at=ctx.currentTime;
        const rate=ctx.sampleRate;
        const buffer=ctx.createBuffer(1,Math.floor(rate*.3),rate);
        const data=buffer.getChannelData(0);
        for(let i=0;i<data.length;i++)data[i]=Math.random()*2-1;
        const source=ctx.createBufferSource(),filter=ctx.createBiquadFilter(),wet=ctx.createGain();
        filter.type='bandpass';
        filter.frequency.value=dark?670:1060;
        filter.Q.value=.69;
        source.buffer=buffer;source.loop=true;
        source.connect(filter).connect(wet).connect(mix);
        wet.gain.value=0;
        for(const [ms,gain] of [[.08,.07],[impact-.02,.11],[impact+.02,.4],[.39,.19],[.67,.09],[.93,0]])
          wet.gain.linearRampToValueAtTime(gain,at+ms*duration/1000);
        source.start(at);source.stop(at+duration/1000);
        for(const [phase,pitch,level] of [[.015,540,.23],[impact,385,.35],[impact+.052,610,.22],[.88,860,.15]]){
          const from=at+phase*duration/1000;
          const osc=ctx.createOscillator(),tap=ctx.createGain();
          const hz=pitch*(dark ? .82 : 1.18);
          osc.frequency.setValueAtTime(hz,from);
          osc.frequency.exponentialRampToValueAtTime(hz*1.72,from+.093);
          tap.gain.setValueAtTime(0,from);
          tap.gain.linearRampToValueAtTime(level,from+.007);
          tap.gain.exponentialRampToValueAtTime(.0001,from+.15);
          osc.connect(tap).connect(mix);osc.start(from);osc.stop(from+.16);
        }
      },stop(){
        if(ctx.state==='running'){
          mix.gain.setTargetAtTime(0,ctx.currentTime,.004);
          setTimeout(()=>ctx.close().catch(()=>{}),22);
        }else ctx.close().catch(()=>{});
      }};
    }catch{ctx?.close().catch(()=>{});return null;}
  }

  let current=null;
  const still=()=>reduce.matches||html.classList.contains('still');
  const cancel=()=>current?.();
  async function run({button,commit,dark,sound=false}){
    cancel();
    if(still()||document.hidden||!document.startViewTransition||!button?.isConnected||
      !CSS.supports('clip-path','path("M0 0H1V1Z")')){
      commit();return;
    }
    const box=button.getBoundingClientRect();
    const duration=html.clientWidth<=680?960:1160;
    const size={w:html.clientWidth,h:innerHeight,x:box.left+box.width/2,y:box.bottom-2,spout:box.width*.23};
    if(!box.width||!box.height||size.x<0||size.x>size.w||size.y<0||size.h-size.y<32){
      commit();return;
    }
    return new Promise((resolve,reject)=>{
      const controller=new AbortController();
      const sheet=document.createElement('style');
      let rim,animation,audio,raf,limit;
      let committed=false,ended=false,error=null;
      function apply(){
        if(committed)return;
        committed=true;
        try{commit();}catch(e){error=e;}
      }
      function finish(){
        if(ended)return;
        ended=true;
        apply();
        controller.abort();
        cancelAnimationFrame(raf);clearTimeout(limit);
        animation?.skipTransition();
        rim?.svg.remove();
        sheet.remove();
        html.classList.remove('sd-pouring');
        if(current===finish)current=null;
        try{audio?.stop();}catch{}
        if(error)reject(error);else resolve();
      }
      current=finish;
      try{
        sheet.textContent=css;
        document.head.appendChild(sheet);
        const style=[...sheet.sheet.cssRules].find(rule=>rule.selectorText===clipRule)?.style;
        if(!style)return finish();
        html.classList.add('sd-pouring');
        audio=streamAudio(sound,dark,duration);
        const opts={signal:controller.signal,passive:true};
        for(const type of ['resize','pagehide','scroll','orientationchange'])window.addEventListener(type,finish,opts);
        document.addEventListener('visibilitychange',finish,opts);
        reduce.addEventListener('change',finish,opts);
        limit=setTimeout(finish,2900);
        animation=document.startViewTransition(()=>{
          if(ended)return;
          apply();
          if(!error)rim=waterline(dark);
        });
        animation.updateCallbackDone.catch(finish);
        animation.finished.then(finish,finish);
        animation.ready.then(()=>{
          if(ended)return;
          if(!rim||error)return finish();
          try{audio?.start();}catch{}
          const start=performance.now();
          function advance(now){
            if(ended)return;
            const t=unit((now-start)/duration);
            if(t>=1||still())return finish();
            try{frame(t,size,rim,style);}catch{return finish();}
            raf=requestAnimationFrame(advance);
          }
          advance(start);
        },finish);
      }catch{finish();}
    });
  }
  window.StardustPour=Object.freeze({run,cancel,get active(){return !!current;}});
})();
