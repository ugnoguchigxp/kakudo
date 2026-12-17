(() => {
  "use strict";

  const { design, project: files, sourcePolicy: rules } = Kakudo.integration;
  const letters = "ABCDEFGHIJKL";
  function renderDesign(ctx) {
    const {project, reports, view, render, changed, modal, dialog, notify, h, button, row, tag, method,
      select, input, checkbox, label, heading, saveDialog, confirmChange, history, editPolicy, policyButton} = ctx;
    const report = reports[project.current], plan = report.plan;
    const verdict=(r,i=project.current)=>!view.sdk ? r.status :
      view.sdk.plans[i].adoption==="READY"?"検証範囲で採用可":"採用保留";
    const planName = i => "案" + letters[i] + "　" + project.plans[i].name;
    const opName = id => id === "join" ? "結合条件" : report.byId.get(id)?.name ?? "対象外";
    const opTitle = op => op.system + " · " + op.method + " " + op.path + (op.instance ? " · "+op.name : "");
    const hasIssue = id => report.pending.some(i => i.op === id);
    const saveChanges = () => {changed();render();};
    const group = (text,active,onClick) => {
      const btn = button(text,onClick,active ? "on" : "");
      btn.setAttribute("aria-pressed",String(active));
      return btn;
    };
    function choose(i,op="",field="",from="") {
      project.current = i;
      view.op = op;
      view.field = field;
      view.from = from;
      render("flow");
    }
    function editPlan(duplicate) {
      if (duplicate && reports.length >= 12) return notify("比較できるのは12案までです。",true);
      const name = input(duplicate ? plan.name + " のコピー" : plan.name,"案の名前");
      const excluded = new Set(plan.excluded);
      const set = [...report.byId.values()].map(op=>{
        const check = checkbox(opTitle(op),!excluded.has(op.id),enabled=>{
          if (enabled) excluded.delete(op.id);
          else excluded.add(op.id);
        });
        return h("label","row option",check,method(op),h("code","",op.path),op.system,tag(design.roles[op.role]));
      });
      const apply = button(duplicate ? "この内容で複製" : "変更を適用",()=>{
        if (!name.value.trim()) return name.focus();
        const next = { ...structuredClone(plan), direct:false, name:name.value.trim(), excluded:[...excluded] };
        if (duplicate) {
          project.current = project.plans.push(next)-1;
          next.notes = {}; next.answers={}; next.audit=[]; delete next.approval;
        } else project.plans[project.current] = next;
        dialog.close();
        changed();
        choose(project.current);
      },"primary");
      const remove = reports.length>1 && !duplicate ? button("案を削除",()=>confirmChange("選択中の案を削除します。",()=>{
        project.plans.splice(project.current,1);
        project.current = 0;
        changed();
        choose(0);
      }),"danger") : null;
      modal(duplicate ? "案を複製" : "案の設定",label("案の名前",name),
        h("p","hint","この案で使う操作を選択します。更新先を外した場合も必要な項目数は維持します。"),
        h("div","stack",set),row(apply,remove));
    }

    function record(id,issue = null) {
      const prev = issue ? plan.answers?.[issue.id] : plan.notes[id];
      const owner = input(prev?.owner || "","担当者");
      const evidence = h("textarea");
      evidence.value = prev?.evidence || "";
      evidence.maxLength=1000;
      evidence.rows=4;
      evidence.placeholder="確認した条件、根拠、例外時の処理を記載";
      modal(opName(id)+" の確認記録", label("担当者",owner),label("確認内容と根拠",evidence),
        h("p","hint",issue ? "この指摘への回答のみを記録します。"+issue.detail : "操作のメモです。個々の指摘への回答は「検証・出力」で記録してください。"),
        row(button("確認を記録",()=>{
          if (!owner.value.trim()) return owner.focus();
          if (!evidence.value.trim()) return evidence.focus();
          if (issue) design.answer(report,issue,owner.value,evidence.value);
          else plan.notes[id] = {at:new Date().toISOString(),owner: owner.value.trim(),evidence:evidence.value.trim(),basis:report.basis[id]};
          dialog.close();
          saveChanges();
        },"primary"), prev ? button("記録を取り消す",()=>{if(issue) design.revoke(plan,issue.id); else delete plan.notes[id];dialog.close();saveChanges();},"danger"):null));
    }

    function editJoin() {
      const sources = report.ops.filter(o=>o.role==="source" && o.outputs.length);
      const selectors = sources.map(op=>{
        const current = report.keys.find(f=>f.op===op.id)?.id;
        const choices = [["","対象外"],...op.outputs.map(f=>[f.id,f.path+" · "+f.type])];
        return select(choices,current||"",opTitle(op));
      });
      const mode = select(Object.entries(design.joins),report.join?.mode || "one","結合の種類");
      const error = h("p","error");
      modal("結合条件",label("結合の種類",mode),...selectors.map((s,i)=>label(opTitle(sources[i]),s)),
        h("p","hint","値が一致する行を結ぶためのキーを指定します。重複や一方だけにある行の扱いは確認記録に残してください。"),error,
        row(button("条件を設定",()=>{
          const keys = selectors.map(s=>s.value).filter(Boolean);
          if (keys.length < 2) {error.textContent="2つ以上の操作のキーを選んでください。";return;}
          plan.join={mode:mode.value,keys};
          dialog.close();
          view.op="join";
          saveChanges();
        },"primary"),button("自動候補に戻す",()=>{plan.join=null;dialog.close();saveChanges();}),
        button("結合しない",()=>{plan.join=false;dialog.close();saveChanges();})));
    }

    function editField(mapping, preferred) {
      const target = mapping.target, op = report.byId.get(target.op);
      const candidates = report.fields.filter(f=>f.op!==target.op);
      const allowed = f => rules.permits(mapping.rule,f.id);
      const sources = [...mapping.sources];
      if (preferred) {
        const best = mapping.options.find(o=>o.source.op===preferred)?.source || candidates.find(s=>s.op===preferred && allowed(s));
        if (best) sources.splice(0,sources.length,best);
      }
      const codes=h("textarea");
      codes.rows=4;
      codes.value=JSON.stringify(mapping.codes || {},null,2);
      const kind = select(Object.entries(design.methods), mapping.kind, "変換方法");
      const cardinality = select(Object.entries(design.quantities), mapping.cardinality, "件数規則");
      const controls = h("div","stack"), error = h("p","error");
      const sourceText = f=>opTitle(report.byId.get(f.op))+"　"+f.path+" ("+f.type+")";
      const opts = [["","選択してください"], ...candidates.map(f=>[f.id,(allowed(f)?"":"禁止　")+sourceText(f)])];
      function build() {
        const multi = ["sum","concat"].includes(kind.value);
        const min=cardinality.value==="aggregate" ? 1 : 2;
        const count = multi ? Math.max(min,sources.length) : kind.value==="omit" ? 0 : 1;
        controls.replaceChildren();
        for (let i=0;i<count;i++) {
          const info = h("small","hint");
          const detail = f=> {
            const reason = mapping.options.find(o=>o.source.id===f?.id);
            info.textContent = f ? [reason?.reason || "手動指定", reason?.check, f.description, f.origin].filter(Boolean).join(" · ") : "";
          };
          const ctrl = select(opts,sources[i]?.id || "","取得元 "+(i+1),id=>{
            sources[i]=candidates.find(f=>f.id===id);
            detail(sources[i]);
          });
          if (mapping.rule) candidates.forEach((f,j)=>{ctrl.options[j+1].disabled=!allowed(f);});
          detail(sources[i]);
          controls.append(label("取得元 "+(i+1),ctrl),info);
        }
        if(kind.value==="codes")controls.append(label('変換表のJSON　例 {"A":1,"B":2}',codes));
        if (multi) {
          if (count<10) controls.append(button("＋ 取得元を追加",()=>{sources.length=count+1;build();},"link"));
          if (count>min) controls.append(button("最後の取得元を外す",()=>{sources.pop();build();},"link"));
        }
      }
      kind.onchange=cardinality.onchange=build;
      build();
      const show = h("div","contract",h("code","",target.path),tag(target.type),target.required ? tag("必須","blue") : "任意",
        h("span","",target.description),h("small","hint origin",target.origin),
        h("small","hint origin",Object.entries(target.constraints).map(([k,v])=>k+"="+JSON.stringify(v)).join("　")));
      modal(op.name+" の項目設定",show,
        row(button(mapping.rule ? "取得元ルールを編集" : "取得元ルールを設定",()=>editPolicy(target),"small"),
          mapping.rule ? h("span","hint",mapping.rule.reason) : null),
        label("変換方法",kind),controls,
        candidates.some(f=>f.arrays.length) && !target.arrays.length ? label("一覧から単一項目に渡す件数規則",cardinality):null,error,
        row(button("取得元を固定",()=>{
          const ids = [...controls.querySelectorAll("select")].map(s=>s.value);
          if (ids.some(id=>id && !rules.permits(mapping.rule,id))) {
            error.textContent="取得元ルールに合う項目を選んでください。";return;
          }
          if (ids.includes("") || ids.length !== new Set(ids).size) {
            error.textContent="異なる取得元を選んでください。";return;
          }
          let values;
          if(kind.value==="codes") {
            try {
              values=Kakudo.integration.openapi.parse("codes.json",codes.value,65536);
              if(!Object.keys(values).length || Object.values(values).some(v=>!["string","number","boolean"].includes(typeof v)))throw Error();
            } catch {error.textContent="変換表には元のコードと変換値をJSONで指定してください。";return;}
          }
          plan.bindings[target.id] = {kind:kind.value,sources:ids,codes:values,cardinality:ids.some(id=>candidates.find(f=>f.id===id)?.arrays.length) ? cardinality.value : ""};
          dialog.close();
          saveChanges();
        },"primary"),button("自動候補に戻す",()=>{
          delete plan.bindings[target.id];
          dialog.close();
          saveChanges();
        })));
    }

    function inspector() {
      const id = view.op, op = report.byId.get(id);
      if (!op && id!=="join") return h("div","card pad","この案で使う操作を「案の設定」で選択してください。");
      const note = plan.notes[id], stale = report.stale.includes(id);
      const issues = report.pending.filter(i=>i.op===id);
      const controls = row(id==="join" ? button("キーを変更",editJoin) : null,
        button(note ? "記録を編集" : "確認を記録",()=>record(id),"small"));
      const box = h("section","card inspector",h("div","between",
        row(h("h2","",opName(id)), op ? method(op) : null,op ? h("code","",op.path) : null),controls));
      if (op) box.append(h("p","hint",op.system+" · "+op.filename+"　"+[op.request,op.response].filter(Boolean).join(" → ")));
      if (issues.length) box.append(h("div","warn",issues.slice(0,5).map(i=>h("div","",i.detail)),
        issues.length>5 ? "ほか"+(issues.length-5)+"件" : null));
      if (note) box.append(h("p","",tag(stale ? "再確認":"記録済み",stale ? "amber" : "get"),"　"+note.owner+"　"+note.evidence));
      if (!op) {
        box.append(h("p","",design.joins[report.join.mode],"　",
          report.keys.map(k=>opName(k.op)+" "+k.path).join(" = ")));
        return box;
      }
      const rows = report.rows.filter(r=>r.target.op===id);
      if (!rows.length) {
        box.append(h("p","hint","応答の項目と接続先を表示しています。接続先を選ぶと編集できます。"));
        for (const f of op.outputs) {
          const targets = report.rows.filter(r=>r.sources.some(s=>s.id===f.id));
          box.append(h("div","mapping",h("code","",f.path),h("span","hint",f.description || f.type),
            row(...targets.map(t=>button(opName(t.target.op)+" "+t.target.path,()=>choose(project.current,t.target.op,t.target.id),"link")),
              targets.length ? null : tag("未接続"))));
        }
      }
      for (const r of rows) {
        if(op.role==="source"){
          box.append(h("div","mapping",h("code","",r.target.path),h("small","hint","仮想入力の inputs で指定"),tag(r.target.required?"必須":"任意")));
          continue;
        }
        const connected = r.sources.map(s=>opName(s.op)+" "+s.path).join(" + ");
        const focus = view.field===r.target.id || view.from && r.sources.some(f=>f.op===view.from);
        const source = h("div","",h("strong","",connected || "取得元なし"),
          h("small","hint",[r.reason,design.methods[r.kind],r.collection && (r.cardinality ? design.quantities[r.cardinality] : "件数規則が未設定"),r.problem || (report.pending.some(i=>i.field===r.target.id) && r.check)].filter(Boolean).join(" · ")));
        const edit = button("編集",()=>editField(r,!r.manual && view.field===r.target.id ? view.from : ""),"small");
        edit.setAttribute("aria-label",r.target.path+" の取得元を編集");
        box.append(h("div","mapping"+(focus ? " chosen" : ""),
          h("div","",h("code","",r.target.path),h("small","hint",r.target.type+(r.target.required ? " · 必須" : " · 任意"))),
          source,row(tag(r.problem || !connected && r.target.required ? "不足" : r.manual ? "固定" : "候補",
            r.problem || !connected && r.target.required ? "red" : ""),edit)));
      }
      return box;
    }

    function graph() {
      const area = h("div","canvas");
      const plot = h("div","plot");
      const layers = report.layers;
      const depth = Math.max(2,...layers.map(l=>l.length));
      const width = Math.max(2,layers.length)*272+16, height=depth*150+38;
      plot.style.width=width+"px";
      plot.style.height=height+"px";
      const positions = new Map();
      layers.forEach((layer,x)=>layer.forEach((id,i)=>{
        positions.set(id,{x:x*272+32,y:19+(i+.5)*depth*150/layer.length});
      }));
      const svg=(name,attrs)=>{
        const n=document.createElementNS("http://www.w3.org/2000/svg",name);
        for (const [key,v] of Object.entries(attrs)) n.setAttribute(key,v);
        return n;
      };
      const wires=svg("svg",{width,height,"aria-hidden":true});
      const marker=svg("marker",{id:"end",markerWidth:6,markerHeight:6,refX:5,refY:3,orient:"auto"});
      marker.append(svg("path",{d:"M0,0 L6,3 L0,6 Z",fill:"#26765c"}));
      wires.append(marker);
      for (const e of report.edges) {
        const a=positions.get(e.from), b=positions.get(e.to);
        const x=a.x+220, y=a.y, x2=b.x-5, y2=b.y;
        const bend=Math.max(26,(x2-x)/2);
        const path = "M"+x+","+y+" C"+(x+bend)+","+y+" "+(x2-bend)+","+y2+" "+x2+","+y2;
        wires.append(svg("path",{d:path,stroke:"#26765c","stroke-width":2,fill:"none","marker-end":"url(#end)"}));
      }
      plot.append(wires);
      for (const [id,pos] of positions) {
        const o=report.byId.get(id);
        const sub=o ? row(method(o),h("code","",o.path)) : h("span","hint",report.keys.map(k=>k.name).join(" = ") || "キーを選択");
        const first=h("div","between",h("span","",o ? o.system : "結合条件"),hasIssue(id) ? tag("要確認","amber") : null);
        const item=group([first,h("strong","",o ? o.name : "キーで結合"),sub],view.op===id,()=>choose(project.current,id));
        item.classList.add("node");
        item.style.left=pos.x+"px";
        item.style.top=(pos.y-56)+"px";
        item.title=o ? opTitle(o) : "結合条件";
        item.dataset.op=id;
        plot.append(item);
      }
      plot.style.zoom=view.zoom;
      const scroll=h("div","diagram-scroll",plot);
      scroll.onscroll=()=>{view.scrollLeft=scroll.scrollLeft;view.scrollTop=scroll.scrollTop;};
      requestAnimationFrame(()=>{
        if (!scroll.isConnected) return;
        scroll.scrollLeft=view.scrollLeft||0;
        scroll.scrollTop=view.scrollTop||0;
      });
      const zoom=(delta)=>{view.zoom=Math.round(Math.max(.5,Math.min(1.5,view.zoom+delta))*10)/10;render();};
      area.append(scroll,h("div","between graph-tools",row(button("全体表示",()=>{
        view.zoom=Math.min(1,scroll.clientWidth/width);
        render();
      },"small"),button("−",()=>zoom(-.1),"small"),
        button(Math.round(view.zoom*100)+"%",()=>{view.zoom=1;render();},"small"),button("＋",()=>zoom(.1),"small")),
        h("span","hint","矢印はデータの流れです。操作を選ぶと項目を編集できます。")));
      return area;
    }

    const opHead = op => h("div","op-head",h("strong","",op.name),row(method(op),h("code","",op.path)),h("small","hint",op.system));
    function grid(labels, lines) {
      return h("div","scroll-table", h("table","",h("thead","",h("tr","",labels.map(l=>h("th","",l)))),
        h("tbody","",lines.map(line=>h("tr","",line.map((c,i)=>h(i ? "td":"th","",c)))))));
    }
    function matrix() {
      const all = view.filter==="all";
      const sources = report.ops.filter(o=>o.outputs.length || o.errors.length);
      const targets = report.ops.filter(o=>o.inputs.length || o.errors.length);
      const lines = [];
      for (const s of sources) {
        const cells = targets.map(t=>design.matrix(report,s,t,all));
        if (view.filter==="review" && !cells.some(c=>c.marked && c.rows.length)) continue;
        lines.push([opHead(s),...cells.map((cell,i)=>{
          const t=targets[i], count=cell.rows.length;
          const btn=button(cell.label,()=>{
            view.from=s.id;
            view.op=t.id;
            view.field=cell.rows[0]?.target.id || "";
            render();
            if (!count && s.id!==t.id) {
              const mappings=report.rows.filter(r=>r.target.op===t.id);
              if (mappings.length) modal(s.name+" → "+t.name,h("p","hint","接続先の項目を指定してください。"),
                h("div","stack",mappings.map(r=>button(r.target.path,()=>editField(r,s.id)))));
            }
          },!count ? "empty-cell" : cell.marked ? "marked-cell" : "used-cell");
          btn.setAttribute("aria-label",s.name+" から "+t.name+"　"+cell.label);
          btn.disabled = s.id===t.id;
          return btn;
        })]);
      }
      return h("section","card",h("div","between pad",h("h2","","APIの接続表"),row(
        select([["used","接続済み"],["all","全候補"],["review","要確認の接続"]],view.filter,"表示する接続",v=>{view.filter=v;render();}),
        report.join ? button("結合条件",editJoin,"small") : null)),
        lines.length && targets.length ? grid(["取得元 ↓　接続先 →",...targets.map(opHead)],lines) :
          h("p","pad","該当する接続はありません。取得元または入力の選択を確認してください。"),
        h("p","hint pad","セルから対応項目を確認できます。「—」から新しい接続を指定できます。"));
    }
    function steps() {
      const cards = report.layers.flatMap(layer=>layer.map(id=>{
        const links = report.edges.filter(edge=>edge.from===id).map(edge=>opName(edge.to));
        const op = report.byId.get(id);
        const item = group([row(h("strong","",opName(id)),hasIssue(id) ? tag("要確認","amber") : null),
          op ? h("small","hint",opTitle(op)) : h("small","hint",report.keys.map(k=>k.name).join(" = ")),
          h("small","hint",links.length ? "→ "+links.join("、") : "後続の接続なし")],id===view.op,()=>{
          choose(project.current,id);
          document.querySelector(".inspector")?.scrollIntoView({block:"nearest"});
        });
        item.classList.add("step");
        return item;
      }));
      return h("div","steps",cards);
    }
    function flow() {
      const systems = new Set(report.ops.map(o=>o.system));
      if (!report.nodes.some(o=>o.id===view.op)) {
        view.op = report.ops.find(o=>o.role==="lookup" && hasIssue(o.id))?.id ||
          report.targets.find(t=>t.covered<t.total && report.active.has(t.op.id))?.op.id ||
          report.ops.find(o=>o.role==="target")?.id || report.nodes[0]?.id || "";
      }
      const modes=h("div","switch", ...[["graph","図"],["steps","一覧"],["matrix","接続表"]].map(([id,text])=>
        group(text,view.mode===id,()=>{view.mode=id;render();})));
      const plans=row(...reports.map((r,i)=>group(planName(i),i===project.current,()=>choose(i))),
        button("＋ 案を複製",()=>editPlan(true),"link"));
      const actions=row(report.ops.filter(o=>o.role==="source").length>1 ? button("結合条件",editJoin,"small") : null,
        button("案の設定",()=>editPlan(false),"small"),modes);
      const excluded=[...report.byId.values()].filter(o=>!report.active.has(o.id));
      return [heading(project.name+"の連携図",systems.size+"システム・"+report.ops.length+"操作　必須項目の候補 "+
          report.coverage+"　"+verdict(report),button("＋ APIを追加",()=>render("list")),
          button("案を比較 →",()=>render("compare"),"primary")),
        h("div","between plans",plans,actions),
        excluded.length ? h("p","hint","この案で使わない操作　"+excluded.map(o=>o.name).join("、")) : null,
        ({graph,steps,matrix})[view.mode](),
        inspector()];
    }

    function output(type) {
      if (type === "evidence") {
        const evidence = files.reviewEvidence(view.sdk);
        KakudoDom.download("adoption-evidence.json",JSON.stringify(evidence,null,2),{type:"application/json"});
        return;
      }
      const content = files.exportsFor(project,reports,view.sdk);
      if (type==="csv") KakudoDom.download("questions.csv",content.csv,{type:"text/csv;charset=utf-8"});
      else KakudoDom.download("comparison.md",content.markdown,{type:"text/markdown;charset=utf-8"});
    }
    function compare() {
      const base=reports[0], lines=[];
      const distinct = arr=>new Set(arr).size>1;
      const display = (name,column,always=false)=>{
        const data=reports.map(column);
        if (always || !view.diff || distinct(data)) lines.push([name,...data]);
      };
      display("使用する操作",r=>r.ops.length+"操作");
      if(view.sdk){
        lines.push(["仮想実行",...view.sdk.plans.map(p=>runStatus(p))],
          ["仮想呼出し",...view.sdk.plans.map(p=>p.attempts+"件（受領済み "+p.reused+"件）")],
          ["新規更新",...view.sdk.plans.map(p=>p.writes+"件")],
          ["入力条件による所要時間",...view.sdk.plans.map(p=>p.estimateMs==null?"未設定":p.estimateMs+" ms")],
          ["入力条件による費用",...view.sdk.plans.map(p=>p.estimateYen==null?"未設定":p.estimateYen+" 円")],
          ["設計の判定",...view.sdk.plans.map(p=>p.adoption==="READY" ? "検証範囲で採用可" : p.reasons.join("・"))]);
      }
      lines.push(["必須項目の候補", ...reports.map(r=>h("strong","score",r.coverage))]);
      for (const {op} of base.targets) {
        const items=reports.map(r=>r.targets.find(t=>t.op.id===op.id));
        const summaries=reports.map(r=>JSON.stringify(r.rows.filter(q=>q.target.op===op.id).map(q=>[q.kind,q.cardinality,q.codes,q.sources.map(s=>s.id)])));
        if (view.diff && !distinct(summaries)) continue;
        lines.push([opHead(op),...items.map((t,i)=>{
          const active=reports[i].active.has(op.id);
          const value = op.errors.length ? "判定不能" : t.total ? t.covered+" / "+t.total : "必須なし";
          const b=button(!active ? "対象外" : value+"　›",()=>choose(i,op.id),
            t.covered<t.total || !active ? "red-link":"link");
          b.disabled=!active;
          return b;
        })]);
      }
      display("参照先",r=>r.ops.filter(o=>o.role==="lookup").map(o=>o.method+" "+o.path).join("、") || "なし");
      lines.push(["判断を止める理由", ...reports.map((r,i)=>{
        const priority = [...r.pending].sort((a,b)=>Number(b.blocking)-Number(a.blocking));
        if (!priority.length) return view.sdk ? view.sdk.plans[i].reasons.join("・") || "なし" : "仕様比較のみ・動作未検証";
        return h("div","stack", priority.map(issue=>{
          const b = button(opName(issue.op)+"　"+issue.detail,()=>choose(i,issue.op,issue.field),issue.blocking?"red-link":"amber-link");
          b.disabled=!r.nodes.some(o=>o.id===issue.op);
          return b;
        }));
      })]);
      const diff = [];
      for (const {op} of base.targets) {
        for (const field of op.inputs) {
          const data = reports.map(r=>{
            const found=r.rows.find(row=>row.target.id===field.id);
            const value=found?.sources.map(s=>opTitle(r.byId.get(s.op))+" "+s.path).join(" + ");
            if (!value) return {text:"候補なし", flagged:true};
            const violation=found.sources.some(s=>!rules.permits(found.rule,s.id));
            const method=[design.methods[found.kind],found.codes && JSON.stringify(found.codes),
              found.cardinality && design.quantities[found.cardinality]].filter(Boolean).join("・");
            return {text:(violation ? "禁止　" : "")+value+" · "+method, flagged:violation};
          });
          if (distinct(data.map(d=>d.text)) || reports.length===1) diff.push([h("div","",op.name,h("code","block",field.path)),
            ...data.map((d,i)=>button(d.text,()=>choose(i,op.id,field.id),d.flagged ? "red-link" : "link"))]);
        }
      }
      const columns=reports.map((r,i)=>group(planName(i),i===project.current,()=>choose(i)));
      return [heading("連携案の比較","更新先 "+base.targets.length+"操作　同じ業務条件で比較します。",
        policyButton(),button("比較表を出力",()=>output("md")),button("検証・出力 →",()=>render("export"),"primary")),
        h("div","between plans",
          row(tag(view.sdk ? "検証範囲で採用可 "+view.sdk.plans.filter(p=>p.adoption==="READY").length+"案" :
            reports.some(r=>r.pending.length)?"確認事項あり":"比較のみ",view.sdk?"blue":"amber"),"候補数は承認済みの数と異なります。"),
          h("label","row",checkbox("差分のみ",view.diff,x=>{view.diff=x;render();}),"差分のみ")),
        h("section","card",grid(["比較項目",...columns],lines)),
        h("section","card",h("div","between pad",h("h2","",reports.length===1?"項目の取得元":"項目別の差分"),
          button("連携図で確認 →",()=>render("flow"),"small")),
          diff.length ? grid(["更新先",...reports.map((r,i)=>planName(i))],diff) : h("p","pad","更新先への項目対応に差はありません。")),
        reports.length===1 ? button("＋ 案を複製して比較",()=>editPlan(true)) : null];
    }

    function runStatus(p) {
      return p.success===true ? "成功" : p.success===false ? "停止" : "未実行";
    }
    function signOff() {
      const owner=input("","承認者"),evidence=h("textarea");
      evidence.rows=3;
      modal("設計条件を承認",label("承認者",owner),label("適用範囲と根拠",evidence),
        h("p","hint","対象は現在の案と仕様版に限ります。実APIの動作や本番稼働の承認は含みません。"),
        button("この版を承認",async()=>{
          try {
            await files.approve(project,owner.value,evidence.value);
            dialog.close();saveChanges();
          } catch(e){modal("承認できません",h("p","",e.message));}
        },"primary"));
    }
    function template() {
      const samples={}, names={}, inputs={};
      for (const op of report.byId.values()) {
        names[op.id]=opTitle(op);
        if(op.role==="source" && op.inputs.length)inputs[op.id]=Object.fromEntries(op.inputs.filter(f=>f.required).map(f=>[f.path,null]));
        samples[op.id]=[{request:Object.fromEntries(op.inputs.filter(f=>f.required).map(f=>[f.path,null])),
          status:Number(op.response.split(" ")[0]) || null,body:null}];
      }
      KakudoDom.download("input.json",JSON.stringify({batch:"1",permissions:[],names,inputs,keys:{},samples},null,2),{type:"application/json"});
    }
    function verification() {
      const run=view.sdk?.plans[project.current];
      const approve=button(plan.approval ? "この版を再承認" : "設計条件を承認",signOff,"small");
      approve.disabled=!!report.pending.length;
      const approvalInfo=h("p","hint",report.pending.length ? "未解決の項目を修正すると、承認できるようになります。" :
          "設計の承認後、同じ版の仮想実行が成功すると検証範囲で採用できます。");
      if (plan.approval) {
        const approval=plan.approval;
        files.digest(files.planModel(report)).then(id=>{
          approvalInfo.textContent=approval.designId===id ? "承認済み　"+approval.owner+"　"+approval.at+"　"+approval.evidence :
            "設計が変わりました。承認内容を再確認してください。";
        });
      }
      const status=run?.adoption==="READY" ? "検証範囲で採用可" : run ? "採用保留" : "仮想実行前";
      const instructions=h("details","sdk-help",h("summary","","ローカルでの検証手順"),
        h("ol","",h("li","",project.sourcePolicy ?
          "取得元ルールが適用されています。未解決の項目を修正し、承認を記録してから仮想実行します。" :
          "未解決の項目に回答し、件数規則と取得元を確定します。承認前でも仮想実行できます。"),
          h("li","","案件をJSONで保存し、仮想入力のひな形に匿名の要求と応答を入力します。同じ操作を複数回使う場合は使用IDごとに記入します。"),
          h("li","","リポジトリのルートで実行します。ファイルの場所は保存先に合わせてください。"),
          h("code","sdk-command","python -m kakudo.integration.openapi_project integration.json --data input.json --state local.sqlite --out result.json"),
          h("li","","結果JSONを読み込みます。仕様や接続を変更した後は再実行してください。DBには再開に必要な応答が残ります。")));
      const box=h("section","card pad stack sdk-summary",
        h("div","between",row(h("h2","","SDKで仮想実行"),tag(status,run?.adoption==="READY"?"get":"amber")),
          row(approve,plan.approval ? button("承認を取り消す",()=>{files.revokeApproval(plan);saveChanges();},"small"):null)),
        project.sourcePolicy ? h("p","hint","取得元ルール "+project.sourcePolicy.revision+" 適用中。未承認の案は仮想実行を開始しません。") : null,
        approvalInfo,
        row(button("仮想入力のひな形",template,"small"),button("結果JSONを開く",()=>document.getElementById("sdk-result").click(),"small")),instructions);
      if(run) {
        box.append(h("p","",runStatus(run)+"　仮想呼出し "+run.attempts+"件　新規更新 "+run.writes+"件　受領済み "+run.reused+"件　最適化 "+run.optimization.status),
          h("small","hint",run.scope),h("small","hint","実行ID "+run.runId));
        for(const reason of run.reasons)box.append(h("p","warn",reason));
        if(run.calls.length) box.append(grid(["操作","仮想応答","入力項目","追跡"],
          run.calls.map(c=>[opName(c.operation),c.status,c.fields.map(f=>f.target).join("、") || "—",
            h("details","",h("summary","","要求を確認"),h("small","hint origin","要求のハッシュ　"+c.requestHash),
            c.idempotencyKey?h("small","hint origin","重複防止キー　"+c.idempotencyKey):null,
            c.fields.map(f=>h("p","hint",f.target+" ← "+f.sources.map(id=>{const src=report.fields.find(f=>f.id===id);
              return src?opName(src.op)+" "+src.path:"—";}).join(" + "))))])));
        const proposed=Object.entries(run.optimization.bindings || {}).map(([target,sources])=>{
          const item=report.rows.find(r=>r.target.id===target);
          if(!item || JSON.stringify(item.sources.map(f=>f.id))===JSON.stringify(sources))return null;
          return [opName(item.target.op)+" "+item.target.path,
            sources.map(id=>report.fields.find(f=>f.id===id)).map(f=>f ? opName(f.op)+" "+f.path:"—").join(" + "),
            button("比較して編集",()=>editField(item),"small")];
        }).filter(Boolean);
        if(proposed.length)box.append(h("h3","","最適化の別候補"),grid(["入力","候補",""],proposed));
      }
      return box;
    }
    function review() {
      const tabs = reports.map((r,i)=>group(planName(i),i===project.current,()=>{project.current=i;render();}));
      const records = Object.entries(plan.notes);
      const answers = Object.entries(plan.answers ?? {});
      const responseRows = answers.map(([key,answer])=>{
        const item=report.issues.find(i=>i.id===key);
        return [opName(answer.op),answer.detail,answer.owner,answer.evidence,
          item?.basis===answer.basis ? "回答済み" : "再確認",
          button("回答を取り消す",()=>{design.revoke(plan,key);saveChanges();},"small")];
      });
      const issues = report.pending.map(issue=>[
        opName(issue.op),issue.detail,issue.blocking ? "修正して再比較" : "条件と根拠を確認",
        row(report.nodes.some(o=>o.id===issue.op) ? button("連携図で開く",()=>choose(project.current,issue.op,issue.field),"small") :
          button("案の設定",()=>editPlan(false),"small"),
          issue.blocking ? null : button("回答する",()=>record(issue.op,issue),"small"))
      ]);
      return [heading("検証・出力","仕様の確認結果と、ローカルでの仮想実行を照合します。実APIには接続しません。",
        policyButton(),button("案件を保存",saveDialog,"primary")),
        row(...tabs),
        h("section","card pad",h("div","between",row(h("h2","","必須項目の候補 "+report.coverage),tag(verdict(report),view.sdk?.plans[project.current].adoption==="READY"?"get":"amber")),
          row(button("質問票 CSV",()=>output("csv")),button("比較表 Markdown",()=>output("md")),
            view.sdk?.reviewEvidence ? button("採否の証拠 JSON",()=>output("evidence")) : null)),
          h("p","hint","全案の担当・未解決事項と、取得元・変換・保留理由を出力します。金額、工数、待ち時間は未測定です。")),
        verification(),
        h("section","card",h("h2","pad","確認が必要な事項　"+issues.length+"件"),
          issues.length ? grid(["操作","理由","次の対応",""],issues) : h("p","pad","仕様の未解決事項はありません。本番での利用には業務上の検証が必要です。")),
        responseRows.length ? h("section","card",h("h2","pad","指摘ごとの回答"),grid(["操作","指摘","担当","根拠","状態",""],responseRows)):null,
        records.length ? h("section","card",h("h2","pad","この案の確認記録"),
          grid(["操作","担当","内容","状態"],records.map(([id,n])=>[opName(id),n.owner,n.evidence,report.stale.includes(id) ? "要再確認" : "記録済み"]))) : null,
        history()];
    }
    return ({ flow,compare,export:review })[view.tab]();
  }

  globalThis.renderOpenApiDesign = renderDesign;
})();
