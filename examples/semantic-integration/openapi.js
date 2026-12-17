(() => {
  "use strict";

  const { el, download, setOptions } = KakudoDom;
  const { project: files, design, openapi, sourcePolicy: rules } = Kakudo.integration;
  const get = id => document.getElementById(id);
  const main = get("content"), dialog = get("dialog");
  const h = (tag, className, ...children) => el(tag, { className, children: children.flat().filter(c => c != null) });
  const tag = (text, type = "") => h("span", "tag " + type, text);
  const row = (...items) => h("div","row",items);
  const method = op => tag(op.method, op.method === "GET" ? "get" : "post");
  const button = (text, click, cls = "") => {
    const b = h("button", cls, text);
    b.type = "button";
    b.onclick = click;
    return b;
  };
  const label = (title, control) => h("label","field", h("span","hint",title),control);
  const input = (value, name) => {
    const item = el("input",{attrs:{"aria-label":name,maxlength:"100"}});
    item.value = value;
    return item;
  };
  const select = (entries, value, name, change) => {
    const control = el("select",{attrs:{"aria-label":name}});
    setOptions(control,entries,{preferred:value});
    control.onchange = () => change?.(control.value);
    return control;
  };
  const checkbox = (name, checked, change) => {
    const control = el("input",{attrs:{type:"checkbox","aria-label":name}});
    control.checked = checked;
    control.onchange = () => change(control.checked);
    return control;
  };
  const heading = (name, note, ...actions) => h("div","between heading",
    h("div","",h("h1","",name),note ? h("p","hint",note) : null),row(...actions));
  function notify(text, error = false) {
    const box = get("notice");
    box.hidden = !text;
    box.className = error ? "error" : "ok";
    box.replaceChildren(h("span","",text || ""),button("閉じる", () => notify(""), "link"));
  }
  function modal(title, ...children) {
    const head = h("h2","",title);
    head.id = "dialog-title";
    const close = button("×", () => dialog.close(),"close");
    close.setAttribute("aria-label","閉じる");
    dialog.replaceChildren(h("div","between",head,close), ...children);
    if (!dialog.open) dialog.showModal();
  }
  function confirmChange(text, action) {
    modal("変更の確認", h("p","",text),row(button("キャンセル",()=>dialog.close()),button("続ける",()=>{
      dialog.close();
      action();
    },"primary")));
  }

  let project = files.newProject(), replaceId = null, busy = false, dirty = false;
  const initialView = () => ({ tab:"list", search:"", checked:false, focusFile:"", mode:matchMedia("(max-width:660px)").matches ? "steps" : "graph",
    op:"", field:"", from:"", filter:"used", diff:false, zoom:1 });
  let view = initialView();
  function title() {
    get("title").value = project.name;
    get("save").disabled = !project.files.length;
  }
  function changed() { dirty = true; delete view.sdk; }
  async function save(yaml) {
    try {
      const text = await files.checkedSave(project,yaml);
      download("integration." + (yaml ? "yaml" : "json"),text,{type:yaml ? "application/yaml" : "application/json"});
      dirty = false;
      dialog.close();
      notify("案件を書き出しました。「案件を開く」で再開できます。");
    } catch (error) { modal("保存できません",h("p","",error.message)); }
  }
  function saveDialog() {
    modal("案件を保存", h("p","","仕様の項目・説明、連携案、担当者と確認記録を含みます。保存先と共有範囲を確認してください。"),
      h("p","hint","ブラウザには自動保存しません。ダウンロードしたファイルから再開できます。"),
      row(button("JSONで保存",()=>save(false),"primary"),button("YAMLで保存",()=>save(true))));
  }
  function openDialog() {
    modal("保存した案件を開く",h("p","","この画面から保存したJSON／YAMLを選びます。" +
      (dirty ? "開くと現在の未保存の編集は失われます。" : "")),
      row(button("案件ファイルを選択",()=>get("project").click(),"primary"),dirty ? button("先に保存",saveDialog) : null));
  }

  async function task(action) {
    if (busy) return;
    busy = true;
    main.inert = true;
    document.querySelector("header").inert = true;
    notify("読み込み中…");
    try { await action(); }
    catch (error) { notify(error.message, true); }
    finally {
      main.inert = false;
      document.querySelector("header").inert = false;
      busy = false;
    }
  }
  async function readFile(file, max) {
    if (file.size > max) throw Error(file.name + "　ファイルの容量上限を超えました。");
    try { return new TextDecoder("utf-8",{fatal:true}).decode(await file.arrayBuffer()); }
    catch { throw Error(file.name + "　UTF-8で保存してください。"); }
  }

  function applyPolicy(policy, error) {
    try {
      const applied = files.setSourcePolicy(project, policy);
      dialog.close();
      if (!applied) return notify("登録済みの取得元ルールと同じです。");
      changed();
      render();
      notify("全案の取得元ルールを変更しました。確認事項を見直し、設計を再承認してください。");
    } catch (e) { error.textContent = e.message; }
  }

  function managePolicy(replacement) {
    const policy = replacement ?? project.sourcePolicy;
    const error = h("p","error");
    error.setAttribute("role","alert");
    const picker = h("input");
    picker.type = "file";
    picker.accept = ".json,.yaml,.yml";
    picker.hidden = true;
    picker.onchange = async () => {
      const file = picker.files[0];
      if (!file) return;
      picker.value = "";
      try {
        const text = await readFile(file, openapi.limits.bytes);
        if (!picker.isConnected || !dialog.open) return;
        const next = openapi.parse(file.name,text);
        rules.bind(next,design.select(project.ops,project.config));
        managePolicy(next);
      } catch (e) { error.textContent = e.message; }
    };
    modal(replacement ? "取得元ルールを確認" : "取得元ルール",
      h("p","hint","同じ更新項目を使う全案に適用します。変更や解除で全案の承認が外れます。"),
      policy ? h("strong","",policy.revision+"　"+policy.rules.length+"件") :
        h("p","","未設定です。連携図で項目の「編集」を開くと、許可・禁止する取得元を選べます。"),
      policy ? h("div","policy-list stack",policy.rules.map(rule => h("div","option stack",
        h("strong","",rules.describe(rule.target)), h("span","",rule.mode==="allow" ? "次の取得元のみ許可" : "次の取得元を禁止"),
        rule.sources.map(s=>h("code","",rules.describe(s))),h("small","hint",rule.reason)))) : null,
      error,picker,row(
        replacement ? button("全案に適用",()=>applyPolicy(policy,error),"primary") :
          button("ルールを読み込む",()=>picker.click(),"primary"),
        replacement ? button("戻る",()=>managePolicy()) : null,
        policy && !replacement ? button("JSONで書き出す",()=>download("source-policy.json",
          JSON.stringify(policy,null,2),{type:"application/json"})) : null,
        policy && !replacement ? button("全て解除",()=>confirmChange(
          "全案のルールと設計承認を解除します。解除後は従来の仮想実行が可能になります。",()=>applyPolicy(null,error)),"danger") : null));
  }

  function editPolicy(field) {
    const selected = design.select(project.ops, project.config);
    const target = rules.ref(selected.find(o=>o.id===field.op),field.path);
    const key = point => JSON.stringify(rules.ref(point,point.field));
    const rest = [], choices = new Map();
    let current;
    for (const r of project.sourcePolicy?.rules ?? []) {
      if (key(r.target)===key(target)) current = r;
      else rest.push(r);
    }
    for (const op of selected) if (op.id!==field.op) {
      for (const f of op.outputs) {
        const point = rules.ref(op,f.path);
        choices.set(key(point),point);
      }
    }
    const checked = new Set(current?.sources.map(key));
    const version = input(project.sourcePolicy?.revision ?? "1","ルール版");
    const mode = select([["allow","選んだ取得元のみ許可"],["deny","選んだ取得元を禁止"]],current?.mode ?? "allow","適用条件");
    const reason = input(current?.reason ?? "","判断の根拠");
    reason.maxLength=500;
    const search = input("","取得元を検索"), list = h("div","policy-list stack"), error = h("p","error");
    search.type = "search";
    search.placeholder = "システム名・API・項目で絞り込み";
    error.setAttribute("role","alert");
    const count = h("small","hint");
    const update = () => {count.textContent = checked.size+"件を選択中";};
    function show() {
      const entries = [...choices].filter(([,point])=>rules.describe(point).toLowerCase().includes(search.value.toLowerCase()));
      list.replaceChildren(...entries.map(([id,point])=>{
        const name=rules.describe(point);
        return h("label","row",checkbox(name,checked.has(id),v=>{if(v) checked.add(id);else checked.delete(id);update();}),name);
      }));
      if (!entries.length) list.append(h("small","hint","該当する取得元がありません。"));
      update();
    }
    search.oninput = show;
    show();
    const build = ruleset => ({format:rules.format, revision:version.value.trim(), rules:ruleset});
    modal("項目の取得元ルール",h("strong","",rules.describe(target)),label("適用条件",mode),search,count,list,
      label("ルール版",version),label("判断の根拠",reason),
      h("p","hint","全案に適用し、変更時は全案の承認を取り消します。各案の接続は変更しません。"),error,
      row(button("全案に適用",()=>{
        const rule = {target, mode:mode.value, sources:[...checked].map(id=>choices.get(id)), reason:reason.value.trim()};
        applyPolicy(build([...rest,rule]),error);
      },"primary"), current ? button("この項目のルールを解除",()=>confirmChange(
        "全案からこの項目のルールを解除し、承認を取り消します。",()=>applyPolicy(rest.length ? build(rest) : null,error)),"danger") : null));
  }

  function policyButton() {
    const policy = project.sourcePolicy;
    return button("取得元ルール"+(policy ? "　"+policy.rules.length+"件" : ""),()=>managePolicy());
  }

  function pick(id = null) {
    replaceId = id;
    get("specs").multiple = !id;
    get("specs").click();
  }
  async function importFiles(list, replacing = null) {
    const errors = [], sources = [];
    if (list.length > openapi.limits.files || list.reduce((n,f)=>n+f.size,0) > openapi.limits.total) {
      throw Error("一度に追加できるのは32ファイル・16 MiBまでです。");
    }
    for (const f of list) {
      try { sources.push({name:f.name,text:await readFile(f,openapi.limits.bytes)}); }
      catch (e) { errors.push(e.message); }
    }
    const result = await files.add(project,sources,replacing);
    project = result.project;
    errors.push(...result.errors);
    view.focusFile = view.search = "";
    view.checked = false;
    if (list.length > errors.length) changed();
    render("list");
    notify(errors.join("\n") || (replacing ? "仕様を差し替えました。変更履歴から差分を確認できます。" :
      (list.length + "ファイルを読み込みました。連携する操作と役割を確認してください。")), !!errors.length);
  }
  function example() {
    task(async () => {
      const result = await files.add(files.newProject(),IfExample.files);
      if (result.errors.length) throw Error(result.errors.join("\n"));
      project = result.project;
      project.name = IfExample.name;
      for (const op of project.ops) project.config[op.id].enabled = !IfExample.omit.includes(op.path);
      view = initialView();
      dirty = false;
      render("list");
      notify("");
    });
  }
  function editFile(file) {
    const name = input(file.system,"システム名");
    const remove = () => confirmChange(file.name + " を一覧から外します。",()=>task(async () => {
      project = await files.refresh(project,project.files.filter(f => f !== file));
      view.focusFile = "";
      changed();
      render("list");
      notify("仕様を一覧から外しました。");
    }));
    modal(file.name, label("システム名",name),
      h("p","hint","同じ名前にするとシステム単位でまとまります。操作はファイル別に保持します。"),
      h("p","hint","仕様版 " + (file.doc.info?.version ?? "未指定") + "　SHA-256 " + file.hash),
      row(button("変更を適用",()=> {
        if (!name.value.trim()) return name.focus();
        dialog.close();
        task(async () => {
          project = await files.refresh(project, project.files.map(f => f===file ? {...f,system:name.value.trim()} : f));
          changed();
          render("list");
          notify("システム名を変更しました。");
        });
      },"primary"),button("差し替え",()=>{dialog.close();pick(file.id);}),button("削除",remove,"danger")));
  }

  function operationOptions(op) {
    const cfg = project.config[op.id];
    const controls = [];
    for (const [key, title, variants] of [["request","要求",op.requests],["response","応答",op.responses]]) {
      if (!variants.length) continue;
      const options = variants.map(v=>[v.key,v.name + (v.error ? "　要確認" : "")]);
      if (options.length > 1 || !variants.some(v=>v.key===cfg[key])) options.unshift(["","選択してください"]);
      const dropdown = select(options,cfg[key],title, value=>{
        cfg[key] = value;
        changed();
        render();
        operationOptions(op);
      });
      controls.push(label(title,dropdown));
    }
    const [chosen] = design.select([op],{[op.id]:{...cfg,enabled:true}});
    const list = (label,items) => h("div","stack", h("h3","",label + "　" + items.length + "項目"),
      items.map(f=>h("div","contract",h("code","",f.path),tag(f.type),f.required ? tag("必須","blue") : tag("任意"),
        h("small","hint",f.description), h("small","hint origin",f.origin))));
    const use = input("使用 "+(2+(project.repeats?.length || 0)),"使用名");
    const repeat = button("別の用途で追加",()=> {
      if (!use.value.trim()) return use.focus();
      dialog.close();
      task(async()=>{
        project=await files.repeat(project,op,use.value);
        changed();render("list");
        notify("同じ操作を追加しました。取得元と入力を個別に指定できます。");
      });
    },"small");
    modal(op.name, row(method(op),h("code","",op.path)),...controls,
      h("div","stack",label("同じAPIを複数回使う場合の使用名",use),row(repeat,op.instance ? button("この使用箇所を削除",()=>{
        dialog.close();
        task(async()=>{
          project=await files.refresh({...project,repeats:project.repeats.filter(r=>r.id!==op.id)},project.files);
          changed();render("list");
        });
      },"danger"):null)),
      ...chosen.errors.map(e=>h("div","warn",e)),list("入力",chosen.inputs),list("応答",chosen.outputs));
  }

  function dropZone(empty) {
    const box = h("div","drop " + (empty ? "empty" : ""),
      h("div","upload","↑"), h("strong","",empty ? "OpenAPIファイルをここにドロップ" : "JSON / YAML"),
      h("span","hint",empty ? "JSON・YAMLをまとめて選択できます。1ファイル4 MiB、合計16 MiBまで。" : "複数ファイルを追加"),
      button(empty ? "ファイルを選択" : "＋ 選択",()=>pick(),empty ? "primary" : "link"));
    box.ondragover = e=>{e.preventDefault();box.classList.add("over");};
    box.ondragleave = ()=>box.classList.remove("over");
    box.ondrop = e=>{
      e.preventDefault();
      box.classList.remove("over");
      task(()=>importFiles(Array.from(e.dataTransfer.files)));
    };
    return box;
  }
  function history() {
    if (!project.history.length) return null;
    const el = h("details","history", h("summary","","変更履歴　" + project.history.length + "件"),
      project.history.map(line=>h("p","",line)));
    return el;
  }

  function catalog() {
    const { ops, config } = project;
    const selected = ops.filter(op=>config[op.id].enabled);
    const header = heading("連携するAPIを選ぶ",project.files.length ?
      project.files.length + "ファイル・" + ops.length + "操作のうち " + selected.length + "操作を選択中" :
      "複数の仕様を読み込んで、取得・参照・更新の組み合わせを比較します。",
      project.files.length ? policyButton() : null,
      project.files.length ? button("＋ OpenAPIを追加",()=>pick(),"primary") : null);
    if (!project.files.length) {
      return [header,h("div","welcome",
        dropZone(true),
        h("section","card trial",tag("操作例","get"),h("h2","","入社手続きで試す"),
          h("p","","人事と組織のデータを組み合わせ、アカウント作成と所属登録に必要な項目を比較します。"),
          row(tag("人事"),tag("組織"),tag("ID管理")),
          button("3つの仕様を読み込む →",example))),
        h("p","hint privacy","このブラウザ内だけで処理します。仕様の送信や、記載されたAPIへの接続は行いません。")];
    }
    const sidebar = h("section","card files",h("h2","","仕様ファイル"),
      project.files.map(f=>{
        const choose = button([h("strong","",f.system),h("span","",f.name),h("small","hint",
          (f.doc.openapi ? "OAS " + f.doc.openapi : "参照用") + " · " + ops.filter(o=>o.file===f.id).length + "操作")],
          ()=>{view.focusFile = view.focusFile===f.id ? "" : f.id;render();},"file-name");
        const edit = button("•••",()=>editFile(f),"link");
        edit.setAttribute("aria-label",f.name + " の名前変更・差し替え・削除");
        return h("div","file" + (view.focusFile===f.id ? " chosen" : ""),choose,edit);
      }),dropZone(false),history());
    const groups = h("div","groups");
    const search = input(view.search,"パス・操作名で検索");
    search.placeholder = "パス・操作名・タグで検索";
    search.type = "search";
    const count = h("span","hint");
    const checked = checkbox("選択済みのみ",view.checked,x=>{view.checked=x;show();});
    function show() {
      const visible = ops.filter(op=>(!view.focusFile || view.focusFile===op.file) && (!view.checked || config[op.id].enabled)
        && [op.path,op.method,op.name,op.operationId,...op.tags].join(" ").toLowerCase().includes(view.search.toLowerCase()));
      const hidden = selected.length - visible.filter(o=>config[o.id].enabled).length;
      count.hidden = visible.length === ops.length;
      count.textContent = visible.length + "操作を表示　選択中 " + hidden + "操作が非表示";
      groups.replaceChildren();
      if (!visible.length) groups.append(h("p","pad","条件に合う操作がありません。"),
        button("絞り込みを解除",()=>{ view.focusFile=view.search="";view.checked=false;render(); }));
      for (const f of project.files) {
        const matched = visible.filter(op=>op.file===f.id);
        if (!matched.length) continue;
        const total = matched.filter(o=>config[o.id].enabled).length;
        const group = checkbox(f.name+" を一括選択",total===matched.length, enabled=>{
          for (const o of matched) config[o.id].enabled=enabled;
          changed();render();
        });
        group.indeterminate=total>0 && total<matched.length;
        const details = h("details","group",
          h("summary","",h("strong","",f.system),"　"+f.name+"　"+total+" / "+matched.length));
        details.open = true;
        const all = h("label","select-all",group,"表示中を一括選択");
        details.append(all);
        for (const op of matched) {
          const conf = config[op.id];
          const check = checkbox(op.method+" "+op.path,conf.enabled,enabled=>{conf.enabled=enabled;changed();render();});
          const problems = op.errors.length || op.responses.length && !conf.response || op.requests.length && !conf.request ||
            op.responses.some(v=>v.key===conf.response && v.error) || op.requests.some(v=>v.key===conf.request && v.error);
          const name = button([method(op),h("code","",op.path),h("span","",op.name),
            problems ? tag("要確認","amber") : h("span","chevron","›")],()=>operationOptions(op),"operation");
          name.title = "要求・応答と項目を確認";
          const role = select(Object.entries(design.roles),conf.role,op.path+" の役割",value=>{
            conf.role=value;conf.enabled=true;changed();render();
          });
          details.append(h("div","op-row"+(conf.enabled?"":" inactive"),check,name,role));
        }
        groups.append(details);
      }
    }
    search.oninput = ()=>{view.search=search.value;show();};
    show();
    const catalog = h("section","card catalog",h("div","toolbar", search,h("label","row",checked,"選択済みのみ"),count),groups);
    const totals = Object.entries(design.roles).map(([key,name]) => tag(name+" "+selected.filter(o=>config[o.id].role===key).length,
      {source:"get",lookup:"blue",target:"post"}[key]));
    const foot = h("div","between floating",row(...totals),button("連携図を作る →",()=>render("flow"),"primary"));
    const removed = project.removed?.length ? h("div","warn", "選択済みの操作が削除されました　"+project.removed.join("、"),
      button("変更を確認して対象から外す",()=>{project.removed=[];changed();render();})) : null;
    return [header,removed,h("div","catalog-grid",sidebar,catalog),foot];
  }

  function render(tab=view.tab) {
    const before = view.tab;
    const active = document.activeElement;
    const focusKey = active?.getAttribute("aria-label");
    let reports;
    if (before !== tab) notify("");
    if (tab !== "list") {
      try { reports = files.results(project); }
      catch (e) { tab="list";notify(e.message,true); }
    }
    view.tab = tab;
    title();
    for (const link of document.querySelectorAll("[data-tab]")) {
      if (link.dataset.tab===tab) link.setAttribute("aria-current","page");
      else link.removeAttribute("aria-current");
    }
    const nodes = tab==="list" ? catalog() : renderOpenApiDesign({
      project, reports, view, render, changed, modal, dialog, notify, h, button, row, tag, method,
      select, input, checkbox, label, heading, saveDialog, confirmChange, history, editPolicy, policyButton,
    });
    main.replaceChildren(...nodes.filter(Boolean));
    if (before !== tab) {
      window.scrollTo(0,0);
      main.querySelector("h1").tabIndex = -1;
      main.querySelector("h1").focus({preventScroll:true});
    } else if (focusKey && !dialog.open) {
      [...main.querySelectorAll("[aria-label]")].find(n=>n.getAttribute("aria-label")===focusKey)?.focus({preventScroll:true});
    }
  }

  get("specs").onchange = e=>{
    const list = Array.from(e.target.files);
    e.target.value = "";
    if (list.length) task(()=>importFiles(list,replaceId));
  };
  get("sdk-result").onchange = e=>{
    const file=e.target.files[0];
    e.target.value="";
    if(!file)return;
    task(async()=>{
      view.sdk=await files.readReport(project,await readFile(file,files.cap));
      render("export");
      notify("SDKの結果を照合しました。案ごとの仮想実行を確認できます。");
    });
  };
  get("project").onchange = e=>{
    const file = e.target.files[0];
    e.target.value = "";
    if (!file) return;
    dialog.close();
    task(async ()=>{
      const restored = await files.restore(file.name,await readFile(file,files.cap));
      project = restored;
      view = initialView();
      dirty = false;
      const destination = project.plans.length ? "compare" : "list";
      render(destination);
      if (view.tab === destination) notify("保存した案件を開きました。");
    });
  };
  get("title").onchange = e=>{
    project.name = e.target.value.trim() || "新しい案件";
    changed();
    render();
  };
  get("save").onclick = saveDialog;
  get("open").onclick = openDialog;
  get("help").onclick = ()=>modal("連携案を比較するには",
    h("p","","① 仕様を追加し、行を開いて要求・応答を確認します。取得は元のデータ、参照は追加の検索先、更新は必須の業務処理です。"),
    h("p","","② 連携図で操作を選び、取得元と変換を編集します。接続表では操作の組み合わせを確認できます。"),
    h("p","","③ 案ごとの違いを比べ、「検証・出力」から質問票と比較表を保存します。仕様からの候補に限定し、実APIには接続しません。"),
    h("p","hint","OpenAPI 3.0 / 3.1 のJSON本文に対応。ファイル内の参照と、同時に選んだ同階層ファイルへの参照を解決します。"));
  for (const link of document.querySelectorAll("[data-tab]")) link.onclick=()=>{notify("");render(link.dataset.tab);};
  window.addEventListener("beforeunload",event=>{ if (dirty) {event.preventDefault();event.returnValue=true;} });
  render();
  if (location.hash==="#open") openDialog();
})();
