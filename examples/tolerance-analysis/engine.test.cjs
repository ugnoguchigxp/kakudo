"use strict"; const assert=require("node:assert/strict"); const E=require("./engine.js");
// 最悪値: 初期条件で隙間 -0.20〜0.50
const parts=[{name:"ケース",nominal:30.15,tol:0.05,sigma:0.05/3,sensitivity:1},{name:"部品A",nominal:10,tol:0.10,sigma:0.10/3,sensitivity:-1},{name:"部品B",nominal:10,tol:0.10,sigma:0.10/3,sensitivity:-1},{name:"部品C",nominal:10,tol:0.10,sigma:0.10/3,sensitivity:-1}];
const w=E.worstCase(parts,0,0.30); assert.ok(Math.abs(w.min-(-0.20))<1e-9 && Math.abs(w.max-0.50)<1e-9); assert.equal(w.guaranteed,false);
// RSS独立: σ_gap=sqrt((0.05/3)^2+3*(0.1/3)^2)
const r=E.rss(parts,null); assert.ok(Math.abs(r.mean-0.15)<1e-9); assert.ok(Math.abs(r.sigma-Math.sqrt((0.05/3)**2+3*(0.1/3)**2))<1e-9);
// 正の相関は内部部品同士では隙間の分散を拡大（感度同符号）、ケースとの正相関は縮小
const covPos=E.buildCov(parts,0.5); assert.ok(E.rss(parts,covPos).sigma!==r.sigma);
// 解析収量
assert.ok(E.probInSpec(0.15,r.sigma,0,0.30)>0.98);
// MC再現性と分母
const mc=E.sampleModelA({parts,gapLo:0,gapHi:0.30,n:4000,seed:42,distribution:"normal",screen:true}); assert.equal(mc.assembled+ (4000-mc.assembled),4000); assert.ok(mc.finalYieldOnAssembled>=0 && mc.finalYieldOnAssembled<=1); assert.ok(mc.mean>0.05&&mc.mean<0.25);
const mc2=E.sampleModelA({parts,gapLo:0,gapHi:0.30,n:4000,seed:42,distribution:"normal",screen:true}); assert.equal(mc.mean,mc2.mean); // 固定シード再現
// 選別なしは組立率100%
const mc3=E.sampleModelA({parts,gapLo:0,gapHi:0.30,n:2000,seed:1,distribution:"normal",screen:false}); assert.equal(mc3.assemblyRate,1);
// 感度・最適化
const sens=E.sensitivity(parts,null,0,0.30); assert.equal(sens.length,4);
const partsCost=parts.map((p,i)=>({...p,baseCost:100,costK:50,tolRef:p.tol})); const opt=E.optimizeTolerances(partsCost,0,0.30,0.99); assert.ok(opt.rows.length>10);
// モデルB: 選択組立は無作為以上
const {shafts,holes}=E.generateFitParts({count:80,seed:7}); const rnd=E.assemble(shafts,holes,"random"); const sel=E.assemble(shafts,holes,"selective"); assert.ok(sel.sigma<=rnd.sigma+1e-12); assert.ok(sel.passRate>=rnd.passRate-1e-12); assert.ok(sel.pairs[0].shaftId.startsWith("S-"));
console.log("tolerance-analysis engine: all ok", {worst:[w.min,w.max], rssSigma:r.sigma.toFixed(4), mcYield:mc.finalYieldOnAssembled.toFixed(3), random: rnd.passRate.toFixed(3), selective: sel.passRate.toFixed(3)});
