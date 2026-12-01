// simplex-noise 2.4.0（simplex-noise.js）。scripts/vendor-tool-libs.mts が npm から取って置いたもの。手で書き換えない
// ライセンス:
// Copyright (c) 2018 Jonas Wagner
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
//
// --
//
// ALEA PRNG Code
//
// Copyright (C) 2010 by Johannes Baagøe <baagoe@baagoe.org>
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in
// all copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
// THE SOFTWARE.
const src = "/*! simplex-noise 2.4.0 | Copyright (c) 2018 Jonas Wagner Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the \"Software\"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions: The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software. THE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE. -- ALEA PRNG Code Copyright (C) 2010 by Johannes Baagøe <baagoe@baagoe.org> Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the \"Software\"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions: The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software. THE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE. | Includes Alea (seedable random number generator) by Johannes Baagøe, 2010, MIT License */(function(){\"use strict\";var w1=.5*(Math.sqrt(3)-1),V=(3-Math.sqrt(3))/6,z1=1/3,F=1/6,A1=(Math.sqrt(5)-1)/4,p=(5-Math.sqrt(5))/20;function R(t){var v;typeof t==\"function\"?v=t:t?v=F1(t):v=Math.random,this.p=x1(v),this.perm=new Uint8Array(512),this.permMod12=new Uint8Array(512);for(var e=0;e<512;e++)this.perm[e]=this.p[e&255],this.permMod12[e]=this.perm[e]%12}R.prototype={grad3:new Float32Array([1,1,0,-1,1,0,1,-1,0,-1,-1,0,1,0,1,-1,0,1,1,0,-1,-1,0,-1,0,1,1,0,-1,1,0,1,-1,0,-1,-1]),grad4:new Float32Array([0,1,1,1,0,1,1,-1,0,1,-1,1,0,1,-1,-1,0,-1,1,1,0,-1,1,-1,0,-1,-1,1,0,-1,-1,-1,1,0,1,1,1,0,1,-1,1,0,-1,1,1,0,-1,-1,-1,0,1,1,-1,0,1,-1,-1,0,-1,1,-1,0,-1,-1,1,1,0,1,1,1,0,-1,1,-1,0,1,1,-1,0,-1,-1,1,0,1,-1,1,0,-1,-1,-1,0,1,-1,-1,0,-1,1,1,1,0,1,1,-1,0,1,-1,1,0,1,-1,-1,0,-1,1,1,0,-1,1,-1,0,-1,-1,1,0,-1,-1,-1,0]),noise2D:function(t,v){var e=this.permMod12,n=this.perm,r=this.grad3,a=0,c=0,b=0,q=(t+v)*w1,x=Math.floor(t+q),w=Math.floor(v+q),z=(x+w)*V,G=x-z,N=w-z,y=t-G,k=v-N,A,T;y>k?(A=1,T=0):(A=0,T=1);var d=y-A+V,M=k-T+V,h=y-1+2*V,o=k-1+2*V,s=x&255,i=w&255,f=.5-y*y-k*k;if(f>=0){var u=e[s+n[i]]*3;f*=f,a=f*f*(r[u]*y+r[u+1]*k)}var l=.5-d*d-M*M;if(l>=0){var j=e[s+A+n[i+T]]*3;l*=l,c=l*l*(r[j]*d+r[j+1]*M)}var m=.5-h*h-o*o;if(m>=0){var D=e[s+1+n[i+1]]*3;m*=m,b=m*m*(r[D]*h+r[D+1]*o)}return 70*(a+c+b)},noise3D:function(t,v,e){var n=this.permMod12,r=this.perm,a=this.grad3,c,b,q,x,w=(t+v+e)*z1,z=Math.floor(t+w),G=Math.floor(v+w),N=Math.floor(e+w),y=(z+G+N)*F,k=z-y,A=G-y,T=N-y,d=t-k,M=v-A,h=e-T,o,s,i,f,u,l;d>=M?M>=h?(o=1,s=0,i=0,f=1,u=1,l=0):d>=h?(o=1,s=0,i=0,f=1,u=0,l=1):(o=0,s=0,i=1,f=1,u=0,l=1):M<h?(o=0,s=0,i=1,f=0,u=1,l=1):d<h?(o=0,s=1,i=0,f=0,u=1,l=1):(o=0,s=1,i=0,f=1,u=1,l=0);var j=d-o+F,m=M-s+F,D=h-i+F,W=d-f+2*F,_=M-u+2*F,B=h-l+2*F,E=d-1+3*F,H=M-1+3*F,I=h-1+3*F,Z=z&255,C=G&255,S=N&255,U=.6-d*d-M*M-h*h;if(U<0)c=0;else{var J=n[Z+r[C+r[S]]]*3;U*=U,c=U*U*(a[J]*d+a[J+1]*M+a[J+2]*h)}var X=.6-j*j-m*m-D*D;if(X<0)b=0;else{var K=n[Z+o+r[C+s+r[S+i]]]*3;X*=X,b=X*X*(a[K]*j+a[K+1]*m+a[K+2]*D)}var Y=.6-W*W-_*_-B*B;if(Y<0)q=0;else{var L=n[Z+f+r[C+u+r[S+l]]]*3;Y*=Y,q=Y*Y*(a[L]*W+a[L+1]*_+a[L+2]*B)}var P=.6-E*E-H*H-I*I;if(P<0)x=0;else{var Q=n[Z+1+r[C+1+r[S+1]]]*3;P*=P,x=P*P*(a[Q]*E+a[Q+1]*H+a[Q+2]*I)}return 32*(c+b+q+x)},noise4D:function(t,v,e,n){var r=this.perm,a=this.grad4,c,b,q,x,w,z=(t+v+e+n)*A1,G=Math.floor(t+z),N=Math.floor(v+z),y=Math.floor(e+z),k=Math.floor(n+z),A=(G+N+y+k)*p,T=G-A,d=N-A,M=y-A,h=k-A,o=t-T,s=v-d,i=e-M,f=n-h,u=0,l=0,j=0,m=0;o>s?u++:l++,o>i?u++:j++,o>f?u++:m++,s>i?l++:j++,s>f?l++:m++,i>f?j++:m++;var D,W,_,B,E,H,I,Z,C,S,U,J;D=u>=3?1:0,W=l>=3?1:0,_=j>=3?1:0,B=m>=3?1:0,E=u>=2?1:0,H=l>=2?1:0,I=j>=2?1:0,Z=m>=2?1:0,C=u>=1?1:0,S=l>=1?1:0,U=j>=1?1:0,J=m>=1?1:0;var X=o-D+p,K=s-W+p,Y=i-_+p,L=f-B+p,P=o-E+2*p,Q=s-H+2*p,u1=i-I+2*p,p1=f-Z+2*p,h1=o-C+3*p,m1=s-S+3*p,d1=i-U+3*p,M1=f-J+3*p,y1=o-1+4*p,c1=s-1+4*p,j1=i-1+4*p,k1=f-1+4*p,$=G&255,O=N&255,g=y&255,r1=k&255,a1=.6-o*o-s*s-i*i-f*f;if(a1<0)c=0;else{var f1=r[$+r[O+r[g+r[r1]]]]%32*4;a1*=a1,c=a1*a1*(a[f1]*o+a[f1+1]*s+a[f1+2]*i+a[f1+3]*f)}var v1=.6-X*X-K*K-Y*Y-L*L;if(v1<0)b=0;else{var o1=r[$+D+r[O+W+r[g+_+r[r1+B]]]]%32*4;v1*=v1,b=v1*v1*(a[o1]*X+a[o1+1]*K+a[o1+2]*Y+a[o1+3]*L)}var e1=.6-P*P-Q*Q-u1*u1-p1*p1;if(e1<0)q=0;else{var s1=r[$+E+r[O+H+r[g+I+r[r1+Z]]]]%32*4;e1*=e1,q=e1*e1*(a[s1]*P+a[s1+1]*Q+a[s1+2]*u1+a[s1+3]*p1)}var t1=.6-h1*h1-m1*m1-d1*d1-M1*M1;if(t1<0)x=0;else{var i1=r[$+C+r[O+S+r[g+U+r[r1+J]]]]%32*4;t1*=t1,x=t1*t1*(a[i1]*h1+a[i1+1]*m1+a[i1+2]*d1+a[i1+3]*M1)}var n1=.6-y1*y1-c1*c1-j1*j1-k1*k1;if(n1<0)w=0;else{var l1=r[$+1+r[O+1+r[g+1+r[r1+1]]]]%32*4;n1*=n1,w=n1*n1*(a[l1]*y1+a[l1+1]*c1+a[l1+2]*j1+a[l1+3]*k1)}return 27*(c+b+q+x+w)}};function x1(t){var v,e=new Uint8Array(256);for(v=0;v<256;v++)e[v]=v;for(v=0;v<255;v++){var n=v+~~(t()*(256-v)),r=e[v];e[v]=e[n],e[n]=r}return e}R._buildPermutationTable=x1;function F1(){var t=0,v=0,e=0,n=1,r=b1();t=r(\" \"),v=r(\" \"),e=r(\" \");for(var a=0;a<arguments.length;a++)t-=r(arguments[a]),t<0&&(t+=1),v-=r(arguments[a]),v<0&&(v+=1),e-=r(arguments[a]),e<0&&(e+=1);return r=null,function(){var c=2091639*t+n*23283064365386963e-26;return t=v,v=e,e=c-(n=c|0)}}function b1(){var t=4022871197;return function(v){v=v.toString();for(var e=0;e<v.length;e++){t+=v.charCodeAt(e);var n=.02519603282416938*t;t=n>>>0,n-=t,n*=t,t=n>>>0,n-=t,t+=n*4294967296}return(t>>>0)*23283064365386963e-26}}typeof define!=\"undefined\"&&define.amd&&define(function(){return R}),typeof exports!=\"undefined\"?exports.SimplexNoise=R:typeof window!=\"undefined\"&&(window.SimplexNoise=R),typeof module!=\"undefined\"&&(module.exports=R)})();";
export default src;
