// zzfx 1.4.0（ZzFX.js）。scripts/vendor-tool-libs.mts が npm から取って置いたもの。手で書き換えない
// ライセンス:
// MIT License
//
// Copyright (c) 2019 Frank Force
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
const src = "/*! zzfx 1.4.0 | MIT License Copyright (c) 2019 Frank Force Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the \"Software\"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions: The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software. THE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE. */\"use strict\";(()=>{var ot=(n,t)=>()=>{try{return t||n((t={exports:{}}).exports,t),t.exports}catch(o){throw t=0,o}};var pt=ot((bt,S)=>{var S={exports:{}},R=Object.defineProperty,et=Object.getOwnPropertyDescriptor,rt=Object.getOwnPropertyNames,st=Object.prototype.hasOwnProperty,at=(n,t)=>{for(var o in t)R(n,o,{get:t[o],enumerable:!0})},it=(n,t,o,r)=>{if(t&&typeof t==\"object\"||typeof t==\"function\")for(let a of rt(t))!st.call(n,a)&&a!==o&&R(n,a,{get:()=>t[a],enumerable:!(r=et(t,a))||r.enumerable});return n},ut=n=>it(R({},\"__esModule\",{value:!0}),n),Q={};at(Q,{ZZFX:()=>Z,ZZFXSound:()=>ht,zzfx:()=>ct});S.exports=ut(Q);function ct(...n){return Z.play(...n)}const Z={volume:.3,sampleRate:44100,audioContext:new AudioContext,play:function(...n){return this.playSamples([this.buildSamples(...n)])},playSamples:function(n,t=1,o=1,r=0,a=!1){const _=n.length,h=n[0].length,M=this.audioContext.createBuffer(_,h,this.sampleRate),u=this.audioContext.createBufferSource();n.forEach((P,l)=>M.getChannelData(l).set(P)),u.buffer=M,u.playbackRate.value=o,u.loop=a;const g=this.audioContext.createGain();g.gain.value=this.volume*t,g.connect(this.audioContext.destination),u.gainNode=g;const v=new StereoPannerNode(this.audioContext,{pan:r});return u.connect(v).connect(g),u.start(),u},buildSamples:function(n=1,t=.05,o=220,r=0,a=0,_=.1,h=0,M=1,u=0,g=0,v=0,P=0,l=0,U=0,X=0,W=0,p=0,y=1,x=0,A=0,m=0){let s=this.sampleRate,i=Math.PI*2,C=Math.abs,F=nt=>nt<0?-1:1,Y=u*=500*i/s/s,D=o*=(1+t*2*Math.random()-t)*i/s,$=0,q=0,z=0,w=1,f,O,b=0,e=0,c=0,N,k=2,B=i*C(m)*2/s,j=Math.cos(B),I=Math.sin(B)/2/k,d=1+I,J=-2*j/d,V=(1-I)/d,E=(1+F(m)*j)/2/d,T=-(F(m)+j)/d,tt=E,G=0,L=0,H=0,K=0;for(r=r*s||9,x*=s,a*=s,_*=s,p*=s,g*=500*i/s**3,X*=i/s,v*=i/s,P*=s,l=l*s|0,f=r+x+a+_+p|0,O=new Float32Array(f>0?f:0);e<f;O[e++]=c*n)++z%(W*100|0)||(c=h?h>1?h>2?h>3?h>4?b/i%1<M/2?1:-1:Math.sin(b**3):Math.max(Math.min(Math.tan(b),1),-1):1-(2*b/i%2+2)%2:1-4*C(Math.round(b/i)-b/i):Math.sin(b),c=(l?1-A+A*Math.sin(i*e/l):1)*(h>4?c:F(c)*C(c)**M)*(e<r?e/r:e<r+x?1-(e-r)/x*(1-y):e<r+x+a?y:e<f-p?(f-e-p)/_*y:0),c=p?c/2+(p>e?0:(e<f-p?1:(f-e)/p)*O[e-p|0]/2/n):c,m&&(c=K=tt*G+T*(G=L)+E*(L=c)-V*H-J*(H=K))),N=(o+=u+=g)*Math.cos(X*$++),b+=N+N*U*(e*e*i%2-1),w&&++w>P&&(o+=v,D+=v,w=0),l&&!(++q%l)&&(o=D,u=Y,w||(w=1));return O},getNote:function(n=0,t=440){return t*2**(n/12)}};class ht{constructor(t=[]){this.zzfxSound=t,this.randomness=t[1]!=null?t[1]:.05,t[1]=0,this.samples=Z.buildSamples(...t)}play(t=1,o=1,r=1,a=0,_=!1){if(!this.samples)return;const h=o+o*this.randomness*r*(Math.random()*2-1);return this.source=Z.playSamples([this.samples],t,h,a,_),this.source}}window.ZzFX=S.exports});pt();})();";
export default src;
