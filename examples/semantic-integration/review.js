(() => {
  "use strict";
  const modes = { coverage: ["網羅性重視", 90], balanced: ["バランス", 95], precision: ["精度重視", 99] };
  const labels = { automatic: "自動選択", confirmed: "担当者確認済み", review: "要確認", none: "候補なし", excluded: "除外" };
  const sessions = new Map();
  const online = /^https?:$/.test(location.protocol);
  const h = (value) => globalThis.SemanticUI.escapeHtml(String(value ?? ""));
  const refs = ({project_id, artifact_id, design_id}) => ({project_id, artifact_id, design_id});
  const selected = (f) => f.candidates.find(c => c.candidate_id === f.selected_id);
  const valid = (f) => f.candidates.filter(c => c.status !== "excluded");
  // Only display a value from this design and the candidate that actually produced it.
  function outputValue(run, designId, linkId, fieldId, candidateId) {
    if (!run?.success || run.design_id !== designId) return;
    const trace = run.requests ? run.field_trace[linkId] : run.field_trace;
    if (trace?.[fieldId] !== candidateId) return;
    return fieldValues([run.requests ? run.requests[linkId] : run.transformed_payload], fieldId);
  }

  function fieldValues(records, fieldId) {
    const path = fieldId.split(":$.")[1];
    if (!path) return;
    let values = records;
    for (const key of path.split(".")) {
      const array = key.endsWith("[*]");
      const name = array ? key.slice(0, -3) : key;
      values = values.flatMap(obj => {
        if (!obj || !Object.hasOwn(obj, name)) return [];
        return array && Array.isArray(obj[name]) ? obj[name] : [obj[name]];
      });
    }
    if (values.length) return values.map(v => JSON.stringify(v)).join("、");
  }
  const confidence = c => c?.confidence?.pct == null ? "未校正" : `${c.confidence.pct.toFixed(2)}%`;
  const file = (name, content, type) => globalThis.KakudoDom.download(name, content, {type});
  const csv = rows => "\ufeff" + rows.map(row => row.map(cell => {
    const text = String(cell ?? "");
    return '"' + (/^[\s]*[=+\-@]/.test(text) ? "'" : "") + text.replaceAll('"', '""') + '"';
  }).join(",")).join("\r\n");

  function stateFor(sc, topology, link) {
    const key = [sc.scenario_id, topology, link.link_id].join("/");
    if (!sessions.has(key)) sessions.set(key, {key, topology, mode:"balanced", threshold:95, pins:{}, message:"", serial:0});
    return sessions.get(key);
  }

  function questions(fields) {
    const groups = new Map();
    for (const [id,f] of fields) {
      if (["automatic","confirmed"].includes(f.status)) continue;
      const c = selected(f) || valid(f)[0];
      const owner = c?.contact || "連携先の仕様担当";
      const text = c?.question || (c ? `${f.name} にこの取得元と変換を使用できますか` : `${f.name} の取得方法を確認できますか`);
      const key = owner + "\n" + text;
      if (!groups.has(key)) groups.set(key, {owner,text,items:[],required:0});
      const group = groups.get(key);
      group.items.push(id);
      group.required += Number(f.required);
    }
    return [...groups.values()].sort((a,b) => b.items.length-a.items.length || a.owner.localeCompare(b.owner));
  }

  function exportsFor(state, base, type) {
    const doc = state.saved || {...base,review:{...base.review,threshold:state.threshold,policy:{...base.review.policy,mode:state.mode,minimum_pct:state.threshold}}};
    const review = doc.review;
    const fields = Object.entries(review.fields);
    const counts = review.counts;
    const id = doc.design_id || base.design_id || "事前計算";
    if (type === "json") return file("review-design.json",JSON.stringify(doc,null,2),"application/json");
    const qs = questions(fields);
    if (type === "questions") return file("questions.csv",csv([["確認先","質問","対象数","必須数","影響項目","未回答時"],
      ...qs.map(q=>[q.owner,q.text,q.items.length,q.required,q.items.join(" | "),q.required?"採用保留":"対象外で試作可能"])]),"text/csv");
    if (type === "csv") {
      const rows = [["設計ID","項目","前回の候補","選択候補","状態","評点","確信度","取得元","変換式","依存API","確認事項","代替候補","根拠","評点方式","基礎点","加点","代替候補の評価"]];
      for (const [fid,f] of fields) {
        if (state.changedOnly && !doc.changes?.[fid]) continue;
        const c = selected(f);
        rows.push([id,fid,doc.changes?.[fid]?.before?.id,f.selected_id,labels[f.status],c?.score,c?confidence(c):"",
          c?.sources.join("|"),JSON.stringify(c?.formula),c?.apis.join("|"),c?.question || c?.reason,
          valid(f).filter(x=>x!==c).map(x=>x.candidate_id).join("|"),c?.rationale,c?.scoring,c?.base_score,c?.adjustment,
          JSON.stringify(valid(f).filter(x=>x!==c).map(x=>({id:x.candidate_id,score:x.score,confidence:x.confidence,reason:x.reason}))) ]);
      }
      return file("field-review.csv",csv(rows),"text/csv");
    }
    const md = ["# 連携設計の確認依頼","",`設計ID ${id} · ${state.key}`,
      `${modes[state.mode][0]} · 確信度の下限 ${state.threshold}%`,
      `必須 ${counts.covered}/${counts.required} · 任意 ${counts.optional} · 要確認 ${counts.review} · 候補なし ${counts.none}`,
      `判定　${state.run?.adoption === "READY" ? "検証完了" : "採用保留"}`,
      `試算のAPI数 ${doc.used_apis.length} · 推定時間 ${doc.estimate?.ms ?? "未計測"} ms`,
      "","## 確認事項","",...qs.map(q=>`- ${q.owner}　${q.text}（必須 ${q.required}件）`),
      "","## 追加開発の調査対象","",...fields.filter(([,f])=>f.status==="none").map(([fid])=>"- "+fid),
      "","## 構成別の工数と採用条件","",...(base.costs?.options || []).map(r=>`- ${r.label}　${r.hours}時間（${base.costs.months}か月） ${r.blockers.join("、")}`),
      ...((base.plans||[]).map(p=>`- ${p.metrics.label}　${p.metrics.impl_maintenance_cost_hours}時間　${p.flow.executable?"仮想実行対象":"必須条件未充足"}`))];
    file("proposal.md",md.join("\n"),"text/markdown");
  }

  async function post(action, body) {
    const response = await fetch("/api/"+action,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    if (!response.headers.get("content-type")?.includes("json")) throw new Error("事前計算版です。保存と再実行はローカルアプリで利用できます。");
    const value = await response.json();
    if (!response.ok) throw new Error(value.error || "再計算できませんでした");
    return value;
  }

  function mount(container,sc,link,state,renderLink) {
    const uni=sc.scenario_id==="unidirectional";
    const live=online && (uni || sc.scenario_id==="four_system" || state.topology==="canonical_hub_outbox");
    const scenario=uni?"uni":sc.scenario_id;
    const networkKey="semantic-network/"+scenario+"/"+state.topology;
    const costs=sc.comparison?.report?.cost_comparison;
    const base={...link,costs,plans:sc.comparison?.plans,design_id:uni?sc.executions[0].design_id:costs?.options.find(o=>o.id===state.topology)?.design_id};
    let focusId=state.focusId;
    const policy=()=>({mode:state.mode,minimum_pct:state.threshold,pins:state.pins,max_api_budget:state.budget??null});
    async function change(extra={},action="reoptimize") {
      const old=state.saved;
      const serial=++state.serial;
      state.pending=true;
      state.message=action==="execute"?"保存版を仮想実行しています…":"候補と制約を再計算しています…";
      draw();
      try {
        const ref=old?refs(old):{};
        if (!uni && action==="reoptimize" && !extra.reload) {
          const current=sessions.get(networkKey);
          if (current && old && current.design_id!==old.design_id) {
            throw new Error("他の接続で新しい版を保存しました。最新の保存版を再読込してください。");
          }
          if (current) Object.assign(ref,refs(current));
        }
        const result=await post(action,{...ref,scenario,...(uni?{}:{architecture:state.topology}),link_id:link.link_id,
          ...(action==="reoptimize"?{policy:policy(),preview:state.preview!==false}:{}),...extra});
        if (!container.isConnected || state.serial!==serial) return;
        if (action==="execute") {
          if (old.design_id!==result.design_id) throw new Error("別の設計の応答を破棄しました");
          state.run=result;
          state.message=result.success?"仮想実行成功 · "+result.outbound_id:result.error;
        } else {
          if (!extra.reload && ref.design_id && result.parent!==ref.design_id) throw new Error("応答の元の版が違います");
          if (result.scenario!==scenario || result.solver_status!=="OPTIMAL") throw new Error("制約内で解を確定できません。変更前の設計を維持します。");
          if (!uni) {
            sessions.set(networkKey,result);
            for (const part of result.network.links) {
              const other=stateFor(sc,state.topology,part);
              other.preview=part.review.preview;
              other.saved={...result,...part,changes:result.link_changes[part.link_id]};
              other.mode=part.review.policy.mode;
              other.threshold=part.review.threshold;
              other.pins=part.review.policy.pins;
              other.budget=part.review.policy.max_api_budget;
              other.run=null;
            }
          }
          state.saved=result;
          state.preview=result.review.preview;
          state.run=null;
          state.mode=result.review.policy.mode;
          state.threshold=result.review.threshold;
          state.pins=result.review.policy.pins;
          state.budget=result.review.policy.max_api_budget;
          state.message=`${extra.reload?"再読込":"保存"} · ${Object.keys(result.changes).length}項目の差分 · ${result.estimate.ms} ms · API ${result.used_apis.length}件`;
          if (old && !extra.reload) {
            state.message+=`（${result.estimate.ms-old.estimate.ms} ms、API ${result.used_apis.length-old.used_apis.length}件、${uni?"費用差":"導入工数差"} ${(result.estimate.cost-old.estimate.cost).toFixed(4)}${uni?"":" h"}）`;
          }
          try { localStorage.setItem(uni?"semantic-design/"+state.key:networkKey,JSON.stringify(refs(result))); } catch {}
        }
      } catch (error) {
        if (!container.isConnected || state.serial!==serial) return;
        state.message=error.message;
        state.preview=old?.review.preview;
        state.pins=old?.review.policy.pins || {};
        state.mode=old?.review.policy.mode || "balanced";
        state.threshold=old?.review.threshold ?? 95;
        state.budget=old?.review.policy.max_api_budget;
      } finally {
        if (state.serial===serial) {
          state.pending=false;
          if (container.isConnected) renderLink();
        }
      }
    }

    function draw() {
      const saved=state.saved;
      const review=saved?.review || sc.policies?.[state.mode] || link.review;
      const counts=review.counts;
      const fields=Object.entries(review.fields);
      const prior=questions(fields);
      const priority=(fid,f) => {
        if (state.mode==="precision") return valid(f).length || 1e4;
        if (state.mode==="coverage") return -(prior.find(q=>q.items.includes(fid))?.items.length || 0) + (valid(f).length?0:100);
        return (f.required?0:10)+(f.status==="none"?0:1);
      };
      const visible=fields.filter(([id])=>!state.changedOnly || saved?.changes[id])
        .sort(([a,f],[b,g])=>priority(a,f)-priority(b,g));
      if (!visible.some(([id])=>id===focusId)) focusId=visible.find(([,f])=>f.name==="quantity_pcs")?.[0] || visible[0]?.[0];
      state.focusId=focusId;
      const f=review.fields[focusId];
      const chosen=f && selected(f);
      const disabled=state.pending?"disabled":"";
      const row = c => {
        const active=c===chosen;
        const rating=c.confidence;
        const execution=saved ? state.run : sc.executions[0];
        const value=active && outputValue(execution,
          (saved || base).design_id, link.link_id, focusId, c.candidate_id);
        const inputs = value && uni ? c.sources.map(source => {
          const [system,api,side] = source.split(":");
          if (side!=="response" || !["system_a_erp","system_b_wms"].includes(system)) return "";
          const records=execution.steps.filter(s=>s.api_id===api).map(s=>s.response_payload);
          const samples=fieldValues(records,source);
          return samples ? `<div><code>${h(source)}</code>　${h(samples)}</div>` : "";
        }).join("") : "";
        const decision=active && f.status==="confirmed" && saved?.history.findLast(
          a=>a.target===focusId && a.revision===c.revision && a.candidate_id===c.candidate_id);
        return `<article class="choice ${active?"current":""}" data-candidate="${h(c.candidate_id)}">
          <header><strong>${active?"選択中":c.status==="excluded"?"除外":"別候補"} · ${h(c.operation)}</strong>
          <strong>${c.scoring==="fixed"?"固定評点 ":""}${c.score.toFixed(2)}点</strong><span>確信度 ${confidence(c)}</span></header>
          <small>${c.base_score!=null?`検索の基礎点 ${c.base_score.toFixed(2)} ＋ 変換規則の加点 ${c.adjustment.toFixed(2)}（上限100点）`:c.scoring==="fixed"?"提案元の固定値":"変換規則の設定値"}</small>
          <div>${c.sources.map(s=>`<code>${h(s)}</code>`).join(" ＋ ")||"入力元なし"}</div>
          ${inputs?`<details><summary>取得元の値と行の照合</summary>${inputs}${c.sources.some(s=>s.includes("[*]"))?"<p>明細は行番号と商品コードで照合します。</p>":""}</details>`:""}
          ${value?`<p class="review-value">仮想実行の送信値　<b>${h(value)}</b></p>`:""}
          <p>${h(c.constraint)} ${h(c.reason)} ${h(c.rationale)}${c.score_gap!=null?` · 評点差 ${c.score_gap.toFixed(2)}点`:""}</p>
          ${decision?`<p>${h(decision.reviewer)}　${h(decision.answer)}（根拠　${h(decision.evidence)}）</p>`:""}
          ${rating.n?`<p>正解 ${rating.hits}/${rating.n}件 · ${rating.families}系列 · ${h(rating.version)} ${rating.interval?`95%信頼区間 ${rating.interval.map(x=>x.toFixed(2)).join("〜")}%`:h(rating.reason)}</p>`:""}
          ${c.question?`<p>${h(c.contact)}　${h(c.question)}</p>`:""}
          <details><summary>変換式と依存先 · ${h(c.origin)}</summary><code>${h(c.candidate_id)} · ${h(c.apis.join("、"))}</code>
          <pre class="code-block">${h(JSON.stringify(c.formula,null,2))}</pre></details>
          ${live && !active && c.status!=="excluded"?`<button class="demo-btn" data-try="${h(c.candidate_id)}" ${disabled}>${state.preview===false?"仮置きを含めて再試算":"この候補で再試算"}</button>`:""}
        </article>`;
      };
      const alternatives=f?valid(f).filter(c=>c!==chosen):[];
      const rest=f?[...alternatives.slice(3),...f.candidates.filter(c=>c.status==="excluded")]:[];
      const controls=live?`<div class="review-controls">
          <label><input type="checkbox" id="review-strict" ${state.preview===false?"checked":""}> 自動選択・確認済みだけで計算</label>
          <label>API上限 <input id="api-budget" type="number" min="0" max="100" placeholder="なし" value="${state.budget??""}"></label>
          <button class="demo-btn primary" id="review-save" ${disabled}>再計算して保存</button>
          ${uni?"":`<button class="demo-btn" id="review-all" ${disabled}>方針と下限を全接続に適用</button>`}
          <button class="demo-btn" id="review-load" ${disabled}>保存版を再読込</button>
          ${saved?`<button class="demo-btn" id="review-version" ${uni?"":"hidden"} ${disabled}>WMS ${saved.version==="v1"?"v2":"v1"} で再評価</button>
          <label><input id="only-changes" type="checkbox" ${state.changedOnly?"checked":""}> 差分のみ</label>`:""}
          ${Object.keys(state.pins).length?`<button class="demo-btn" id="review-reset" ${disabled}>候補の固定を解除</button>`:""}
        </div>`:`<p class="hint">事前計算版 · 方針に応じて確認順を変更できます。保存と再試算はローカルアプリの片方向連携と中継構成で利用できます。</p>`;
      container.innerHTML=`<div class="review-title"><h2>連携範囲と候補の比較</h2><span class="badge badge-confirm">${state.run?.adoption==="READY"?"検証完了":"採用保留"}</span></div>
        <div class="review-controls">
        ${Object.entries(modes).map(([k,[title]])=>`<button class="chip-btn ${k===state.mode?"active":""}" aria-pressed="${k===state.mode}" data-policy="${k}">${title}</button>`).join("")}
        <label>確信度の下限 <input id="confidence-threshold" type="number" min="0" max="100" step="0.01" value="${state.threshold}"> %</label>
        </div>
        <p class="hint">${({coverage:"まとめて確認できる項目を優先",balanced:"不足している必須項目を優先",precision:"競合の少ない候補を優先"})[state.mode]}。評点は変換候補の評価です。確信度は別の仕様系列で正解を照合した割合で、未校正の候補は自動選択しません。</p>
        <div class="review-totals" id="review-totals">${[["必須充足",counts.covered+"/"+counts.required],["任意連携",counts.optional],["自動選択",counts.automatic],["確認済み",counts.confirmed],["要確認",counts.review],["候補なし",counts.none]].map(([name,value])=>`<div>${name}<b>${value}</b></div>`).join("")}</div>
        ${controls}
        <div role="status" id="review-status">${saved?`<code>${saved.version} · ${h(saved.design_id.slice(0,12))}</code>　`:""}${h(state.message)}</div>
        <div class="review-grid">
          <div class="review-fields" tabindex="0" aria-label="連携先項目一覧">
          ${visible.map(([fid,item])=>{const c=selected(item);return `<button class="review-field" data-field="${h(fid)}" aria-pressed="${fid===focusId}">
            <strong>${h(item.name)}${item.stale?" · 承認失効":""}</strong><b>${c?c.score.toFixed(2)+"点":"—"}</b>
            <small>${item.required?"必須":"任意"} · ${labels[item.status]}</small><small>${c?confidence(c):"—"}</small></button>`;}).join("")||"差分なし"}</div>
          <div class="review-candidates">${f?`<h3>${h(f.name)} · ${labels[f.status]}</h3>
            ${chosen?row(chosen):"選択なし"}${alternatives.slice(0,3).map(row).join("")}
            ${rest.length?`<details><summary>他の候補と除外理由（${rest.length}件）</summary>${rest.map(row).join("")}</details>`:""}
            ${live && chosen && saved?`<form id="field-decision" class="review-controls">
            <label>回答者 <input name="reviewer" required></label>
            <label>回答 <input name="answer" required></label>
            <label>根拠 <input name="evidence" required></label>
            <button class="demo-btn" ${disabled}>${f.status==="confirmed"?"この承認を取り消す":"この候補を承認"}</button></form>`:""}
          `:""}</div>
        </div>
        ${saved?`<details><summary>変更点と承認履歴 · ${saved.history.length}件</summary><pre class="code-block">${h(JSON.stringify({changes:saved.changes,history:saved.history},null,2))}</pre></details>
          <div class="review-controls"><label ${uni?"":"hidden"}>試作の倉庫ID <input id="warehouse-assumption" placeholder="仮定を使う場合のみ"></label>
          <button class="demo-btn" id="review-execute" ${disabled}>保存版を仮想実行</button></div>
          ${state.run?`<details open><summary>実行値・候補ID・状態検査</summary><pre class="code-block">${h(JSON.stringify(state.run,null,2))}</pre></details>`:""}`:""}
        <div class="review-controls">${Object.entries({questions:"確認先別の質問票",csv:"項目対応表 CSV",md:"提案書 Markdown",json:saved?"設計 JSON":"比較データ JSON",...(saved?{yaml:"設計 YAML"}:{})}).map(([type,label])=>`<button class="demo-btn" data-export="${type}">${label}</button>`).join("")}</div>`;

      const on=(selector,event,fn)=>container.querySelectorAll(selector).forEach(el=>el.addEventListener(event,e=>fn(el,e)));
      const update=()=>{ if (saved || state.pending) change(); else draw(); };
      on("[data-policy]","click",el=>{
        state.mode=el.dataset.policy;
        state.threshold=modes[state.mode][1];
        update();
        container.querySelector('[data-policy="'+state.mode+'"]')?.focus({preventScroll:true});
      });
      on("#confidence-threshold","change",el=>{if(el.value && el.reportValidity()){state.threshold=Number(el.value); update();}});
      on("#review-strict","change",el=>{state.preview=!el.checked;state.pins={};change();});
      on("#api-budget","change",el=>{if(el.reportValidity()){state.budget=el.value?Number(el.value):null;update();}});
      on("[data-field]","click",el=>{
        const top=el.parentElement.scrollTop;
        focusId=el.dataset.field;
        draw();
        container.querySelector(".review-fields").scrollTop=top;
        container.querySelector('.review-field[aria-pressed="true"]')?.focus({preventScroll:true});
      });
      on("[data-try]","click",el=>{
        state.pins={...state.pins,[focusId]:el.dataset.try};
        state.preview=true;
        change();
      });
      on("#review-reset","click",()=>{state.pins={};change();});
      on("#review-save","click",()=>change());
      on("#review-all","click",()=>change({
        apply_to_all_links:true,
        project_policy:{...saved?.project_policy,mode:state.mode,minimum_pct:state.threshold}
      }));
      on("#review-version","click",()=>change({version:saved.version==="v1"?"v2":"v1"}));
      on("#review-load","click",()=>{
        let ref;
        try {ref=JSON.parse(localStorage.getItem(uni?"semantic-design/"+state.key:networkKey));} catch {}
        if(ref) change({...ref,reload:true});
        else {state.message="このブラウザーに保存版がありません";draw();}
      });
      on("#only-changes","change",el=>{state.changedOnly=el.checked;draw();});
      on("#field-decision","submit",(form,e)=>{
        e.preventDefault();
        change({decision:{target:focusId,candidate_id:chosen.candidate_id,revision:chosen.revision,
          revoked:f.status==="confirmed",...Object.fromEntries(new FormData(form))}});
      });
      on("#review-execute","click",()=>{
        const value=container.querySelector("#warehouse-assumption").value.trim();
        change({assumptions:value?{warehouse_id:value}:{}},"execute");
      });
      on("[data-export]","click",async el=>{
        const type=el.dataset.export;
        if(saved && ["json","yaml"].includes(type)){
          try {
            const exported=await post("reoptimize",{...refs(saved),export:type});
            file("integration-design."+type,exported.text,type==="yaml"?"application/yaml":"application/json");
          } catch(e) { state.message=e.message;draw(); }
        } else exportsFor(state,base,type);
      });
    }
    state.serial++;
    state.pending=false;
    draw();
    return fid=>{focusId=fid;state.changedOnly=false;draw();};
  }

  function costs(panel,report) {
    if (!report?.cost_comparison) return;
    const section=document.createElement("section");
    section.className="panel-card";
    panel.prepend(section);
    section.innerHTML=`<h2>同じ業務項目で比べた導入・保守工数</h2>
      <div class="review-controls"><label>利用月数 <input type="number" min="0" id="compare-months" value="12"></label>
      <label>許容時間（ms） <input type="number" min="0" id="compare-ms" placeholder="制限なし"></label></div><div id="cost-result"></div>`;
    function recalc(){
      const months=section.querySelector("#compare-months").valueAsNumber;
      const ms=section.querySelector("#compare-ms").valueAsNumber;
      const output=section.querySelector("#cost-result");
      if(!Number.isInteger(months)||months<0||ms<0) {output.textContent="0以上の月数と許容時間を入力してください";return;}
      const rows=report.cost_comparison.options.map(o=>({...o,hours:Number((o.setup+o.monthly*months).toFixed(4)),
        reasons:o.blockers.concat(o.latency_ms>ms?["許容時間超過"]:[])}));
      const ok=rows.filter(o=>!o.reasons.length);
      const best=Math.min(...ok.map(o=>o.hours));
      const crossings=[];
      for(const [i,a] of ok.entries())for(const b of ok.slice(i+1)){
        const diff=a.monthly-b.monthly;
        if (!diff) continue;
        const m=(b.setup-a.setup)/diff;
        if(m>=0 && ok.every(r=>a.setup+m*a.monthly<=r.setup+m*r.monthly+1e-9))
          crossings.push({a:a.label,b:b.label,months:Number(m.toFixed(3))});
      }
      output.innerHTML=`<p><b>${ok.length?"参考試算で最小　"+ok.filter(o=>o.hours===best).map(o=>h(o.label)).join(" / "):"全案保留"}</b> · 中継内部を除く必須項目で比較。工数と時間は合成条件による試算です。</p>
        <div class="table-scroll" tabindex="0"><table class="data-table"><thead><tr><th>構成</th><th>試作の必須</th><th>導入＋月次 × 月数</th><th>合計</th><th>遅延</th><th>保留理由</th></tr></thead>
        <tbody>${rows.map(o=>`<tr><td>${h(o.label)}</td><td>${o.covered}/${o.required}</td><td>${o.setup} ＋ ${o.monthly} × ${months}</td><td>${o.hours} h</td><td>${o.latency_ms} ms</td><td>${h(o.reasons.join("、")||"なし")}</td></tr>`).join("")}</tbody></table></div>
        <p class="hint">同じ工数になる時期　${crossings.map(r=>`${h(r.a)} / ${h(r.b)} は ${r.months}か月`).join("、")||"なし"}</p>`;
    }
    section.addEventListener("input",recalc);
    recalc();
  }
  globalThis.SemanticReview={mount,stateFor,costs,confidence,selected};
})();
