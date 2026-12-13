(() => {
  "use strict";

  const yaml = typeof module === "object" ? require("../vendor/js-yaml.js") : globalThis.jsyaml;
  const methods = ["get", "post", "put", "patch", "delete", "options", "head", "trace"];
  const limits = { files: 32, bytes: 4 * 1024 ** 2, total: 16 * 1024 ** 2, operations: 2500, fields: 40000 };
  const isObject = x => x !== null && typeof x === "object" && !Array.isArray(x);
  const part = name => String(name).replaceAll("~", "~0").replaceAll("/", "~1");
  const label = value => typeof value === "string" ? value.slice(0, 500) : "";
  const size = value => new TextEncoder().encode(value).length;

  // The strict JSON parse checks the grammar. The YAML JSON schema also detects
  // duplicate keys, which JSON.parse alone would silently overwrite.
  function parse(name, input, max = limits.bytes) {
    if (typeof input !== "string" || size(input) > max) throw Error("ファイルの容量上限を超えました。");
    if (!/\.(json|ya?ml)$/i.test(name)) throw Error("拡張子は .json、.yaml、.yml を指定してください。");
    const text = input.replace(/^\uFEFF/, "");
    let doc;
    try {
      if (/\.json$/i.test(name)) JSON.parse(text);
      doc = yaml.load(text, { schema: yaml.JSON_SCHEMA, maxDepth: 70 });
    } catch (e) {
      const line = e.mark ? e.mark.line + 1 : e.message.match(/line (\d+)/)?.[1];
      const problem = e.reason === "duplicated mapping key" ? "キーが重複しています。" : "JSON／YAMLの構文を確認してください。";
      throw Error((line ? line + "行目　" : "") + problem);
    }
    if (!isObject(doc)) throw Error("仕様のルートにはオブジェクトが必要です。");
    // Check alias expansion before traversing, cloning or serializing data.
    let count = 0, length = 0;
    function visit(x, depth) {
      if (typeof x === "string") length += x.length;
      if (++count > 500000 || depth > 70 || length > max * 2) throw Error("階層または展開量が上限を超えました。");
      if (x !== null && typeof x === "object") {
        for (const [key, value] of Object.entries(x)) {
          length += key.length;
          visit(value, depth + 1);
        }
      }
    }
    visit(doc, 0);
    return doc;
  }

  async function read(name, text, id) {
    const doc = parse(name, text);
    if (doc.openapi != null) {
      if (!/^3\.[01]\.\d+$/.test(doc.openapi)) throw Error("OpenAPI 3.0.x または 3.1.x の仕様を指定してください。");
      if (!isObject(doc.paths)) throw Error("#/paths に操作がありません。");
    } else if (!doc.components && !doc.properties && !doc.$defs && !doc.type && !doc.schemas &&
               !methods.some(method => isObject(doc[method]))) {
      throw Error("OpenAPIの版または参照用のスキーマがありません。");
    }
    const bytes = new TextEncoder().encode(text);
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    return { id, name, doc, bytes: bytes.length, hash: Array.from(new Uint8Array(hash), x => x.toString(16).padStart(2, "0")).join("") };
  }

  // References are resolved exclusively against the explicitly supplied files.
  function resolve(node, location, files, trail = []) {
    if (!isObject(node)) throw Error("定義が不正です");
    if (!Object.hasOwn(node, "$ref")) return { value: node, location, trail };
    const ref = node.$ref;
    if (typeof ref !== "string" || /^(?:[a-z]+:|[\\/])|(?:^|\/)\.\.(?:\/|$)/i.test(ref)) {
      throw Error("外部URL・絶対パス・上位パスは参照できません");
    }
    const [path, pointer = ""] = ref.split("#");
    const candidates = path ? files.filter(f => f.name === decodeURIComponent(path).replace(/^\.\//, "")) : [location.file];
    if (candidates.length !== 1) throw Error("参照ファイルが未選択または同名です " + path);
    const file = candidates[0], key = file.id + "#" + pointer;
    if (trail.includes(key) || trail.length > 32) throw Error("循環または深すぎる参照 " + ref);
    let target = file.doc;
    if (pointer && !pointer.startsWith("/")) throw Error("未対応の参照 " + ref);
    for (const p of decodeURIComponent(pointer).split("/").slice(1)) {
      const name = p.replaceAll("~1", "/").replaceAll("~0", "~");
      if (!target || !Object.hasOwn(target, name)) throw Error("参照先がありません " + ref);
      target = target[name];
    }
    const result = resolve(target, { file, pointer: "#" + pointer }, files, [...trail, key]);
    const { $ref, ...rest } = node;
    if (Object.keys(rest).some(k => !["summary", "description", "readOnly", "writeOnly", "nullable"].includes(k))) {
      throw Error("$ref と制約の併記は要確認です");
    }
    return { ...result, value: { ...result.value, ...rest } };
  }

  // Merge only compatible allOf constraints. Never replace a conflicting leaf.
  function schemaAt(node, location, ctx, trail, depth) {
    if (depth > 48 || ++ctx.budget.nodes > 150000) throw Error("スキーマの展開上限を超えました");
    const resolved = resolve(node, location, ctx.files, trail);
    const { value: schema, location: loc } = resolved;
    for (const key of ["oneOf", "anyOf", "not", "if", "dependentRequired", "dependentSchemas", "contains", "minProperties", "maxProperties", "unevaluatedProperties", "prefixItems", "patternProperties", "$dynamicRef"]) {
      if (key in schema) throw Error(key + " は未対応です");
    }
    if (!schema.allOf) return resolved;
    if (!Array.isArray(schema.allOf) || !schema.allOf.length) throw Error("allOf が空です");
    const { allOf, ...base } = schema;
    const props = new Map(), required = new Set(), merged = {};
    for (const [i, branch] of [...allOf, base].entries()) {
      const branchLoc = branch === base ? loc : { file: loc.file, pointer: loc.pointer + "/allOf/" + i };
      const sub = schemaAt(branch, branchLoc, ctx, resolved.trail, depth + 1);
      const { properties, required: keys, ...attributes } = sub.value;
      if (keys != null && !Array.isArray(keys)) throw Error("required の形式が不正です");
      for (const [k, attr] of Object.entries(attributes)) {
        if (Object.hasOwn(merged, k) && JSON.stringify(merged[k]) !== JSON.stringify(attr) &&
            !["title", "description", "example", "examples"].includes(k)) throw Error("allOf の制約が競合 " + k);
        Object.defineProperty(merged, k, {value: attr, enumerable: true, configurable: true});
      }
      for (const k of keys ?? []) required.add(k);
      for (const [k, v] of Object.entries(properties ?? {})) {
        if (props.has(k) && JSON.stringify(props.get(k).node) !== JSON.stringify(v)) throw Error("allOf の重複項目 " + k);
        props.set(k, sub.origins?.get(k) ?? { node: v, location: sub.location, trail: sub.trail });
      }
    }
    if (props.size) merged.properties = Object.fromEntries([...props].map(([k,v]) => [k,v.node]));
    if (required.size) merged.required = [...required];
    return { ...resolved, value: merged, origins: props };
  }

  function flatten(schema, location, ctx, path, required, trail = [], depth = 0) {
    const { value: s, location: loc, trail: refs, origins } = schemaAt(schema, location, ctx, trail, depth);
    if ((ctx.out && s.writeOnly) || (!ctx.out && s.readOnly)) return [];
    const types = Array.isArray(s.type) ? s.type.filter(t => t !== "null") : [s.type];
    if (types.length !== 1) throw Error("複数の型が指定されています");
    const type = types[0] ?? (s.properties ? "object" : s.items ? "array" : typeof s.enum?.[0]);
    if (type === "object") {
      if (!isObject(s.properties) || !Object.keys(s.properties).length) throw Error("オブジェクトの項目定義がありません");
      if (s.required && !Array.isArray(s.required)) throw Error("required の形式が不正です");
      const missing = s.required?.find(k => !Object.hasOwn(s.properties, k));
      if (missing !== undefined) throw Error("必須項目の定義がありません " + missing);
      return Object.entries(s.properties).flatMap(([k, v]) => {
        const origin = origins?.get(k), parent = origin?.location ?? loc;
        const child = { file: parent.file, pointer: parent.pointer + "/properties/" + part(k) };
        const p = path + (/^[\p{L}\p{N}_-]+$/u.test(k) ? "." + k : "[" + JSON.stringify(k) + "]");
        const mandatory = !!s.required?.includes(k);
        const when = mandatory && !required ? [...(ctx.when || []), path] : ctx.when;
        return flatten(v, child, { ...ctx, name: k, when }, p, required && mandatory, origin?.trail ?? refs, depth + 1);
      });
    }
    if (type === "array") {
      if ([s.minItems,s.maxItems].some(n=>n!==undefined && (!Number.isSafeInteger(n) || n<0)) ||
          s.maxItems<s.minItems) throw Error("配列の件数が不正です");
      const arrays = [...(ctx.arrays || []), {path, min:s.minItems ?? 0, max:s.maxItems ?? null, unique:s.uniqueItems === true}];
      return flatten(s.items, { ...loc, pointer: loc.pointer + "/items" }, { ...ctx, arrays }, path + "[*]", required, refs, depth + 1);
    }
    if (!["string", "number", "integer", "boolean"].includes(type)) throw Error("型が未定義または未対応です");
    if (s.multipleOf != null && (!Number.isFinite(s.multipleOf) || s.multipleOf<=0)) throw Error("multipleOf は正の数が必要です");
    if (++ctx.budget.fields > limits.fields) throw Error("項目数の上限を超えました");
    const constraints = Object.fromEntries(["format","enum","minimum","maximum","maxLength","minLength","pattern",
      "multipleOf","exclusiveMinimum","exclusiveMaximum","const","x-precision","x-scale",
      "x-unit","x-currency","x-code-system","x-timezone","x-key-role"].filter(k => s[k] != null).map(k => [k,s[k]]));
    for(const end of ["Minimum","Maximum"]) {
      const k="exclusive"+end;
      if (typeof constraints[k]==="boolean") {
        const limit=constraints[end.toLowerCase()];
        if (constraints[k] && !Number.isFinite(limit)) throw Error(k+" に境界値が必要です");
        if (constraints[k]) constraints[k]=limit;
        else delete constraints[k];
      }
    }
    if (["x-precision","x-scale","minLength","maxLength"].some(k=>Object.hasOwn(constraints,k) &&
        (!Number.isSafeInteger(constraints[k]) || constraints[k]<0)) ||
        constraints["x-scale"]>constraints["x-precision"] || constraints["x-precision"]===0) throw Error("桁数または文字数の指定が不正です");
    return [{
      name: ctx.name || "value", path, type, required, arrays:ctx.arrays ?? [], when:ctx.when ?? [],
      nullable: s.nullable === true || (Array.isArray(s.type) && s.type.includes("null")),
      description: label(s.description || s.title), origin: loc.file.name + loc.pointer, constraints,
    }];
  }

  function operation(file, path, method, pathDef, files, budget) {
    const id = file.id + ":" + method + ":" + path;
    const result = {
      id, file: file.id, path, method: method.toUpperCase(), name: path, tags: [],
      parameters: [], requests: [], responses: [], errors: [],
    };
    const prefix = "#/paths/" + part(path);
    let at = prefix;
    try {
      const root = resolve(pathDef, { file, pointer: prefix }, files);
      at = root.location.pointer + "/" + method;
      const input = resolve(root.value[method], { file: root.location.file, pointer: at }, files);
      const op = input.value;
      result.security = op.security ?? file.doc.security ?? [];
      result.permissions = op["x-required-permissions"] ?? [];
      const names=x=>Array.isArray(x) && x.every(s=>typeof s==="string" && s.trim());
      if(!names(result.permissions) || !Array.isArray(result.security) ||
          result.security.some(a=>!isObject(a) || !Object.values(a).every(names))) {
        throw Error("権限または認証条件の形式を確認してください");
      }
      result.name = label(op.summary) || label(op.operationId) || path;
      result.operationId = label(op.operationId);
      result.tags = Array.isArray(op.tags) ? op.tags.map(label) : [];
      const context = { files, budget, out: false };
      const params = new Map();
      for (const [base, def] of [[root.location,root.value], [input.location,op]]) {
        if (def.parameters != null && !Array.isArray(def.parameters)) throw Error("parameters の形式が不正です");
        const local=new Set();
        for (const [i, item] of (def.parameters ?? []).entries()) {
          at = base.pointer + "/parameters/" + i;
          const param = resolve(item, { file: base.file, pointer: at }, files);
          const p = param.value;
          if (typeof p.name !== "string" || !p.name || !["query","path","header","cookie"].includes(p.in)) throw Error("パラメーター名と場所が必要です");
          const key=p.in + ":" + p.name;
          if(local.has(key))throw Error("引数が重複しています "+key);
          if(p.in==="path" && (p.required!==true || !path.includes("{"+p.name+"}")))
            throw Error("パス引数の必須指定とパスを確認してください "+p.name);
          local.add(key);
          params.set(key, param);
        }
      }
      for (const param of params.values()) {
        const p = param.value;
        at = param.location.pointer + "/schema";
        const fields = flatten(p.schema, { ...param.location, pointer: at }, { ...context, name: p.name },
          p.in + "." + p.name, p.in === "path" || !!p.required);
        for (const f of fields) result.parameters.push({ ...f, description: f.description || label(p.description) });
      }
      for (const [, name] of path.matchAll(/\{([^{}]+)\}/g)) {
        if (!params.has("path:" + name)) result.errors.push(prefix + "　パス引数の定義がありません " + name);
      }

      function variants(raw, pointer, status) {
        at = pointer;
        const { value, location } = resolve(raw, { file: input.location.file, pointer }, files);
        const out = !!status;
        const media = Object.keys(value.content ?? {});
        if (!media.length && out) return [{ key: status, fields: [], name: status + " 本文なし" }];
        if (!media.length) throw Error("入力本文の定義がありません");
        return media.map(mime => {
          const key = [status, mime].filter(Boolean).join(" ");
          const pointer = location.pointer + "/content/" + part(mime) + "/schema";
          try {
            if (!/^application\/(?:[^/;]+\+)?json(?:;|$)/i.test(mime)) throw Error("JSON本文以外は未対応です");
            const fields = flatten(value.content[mime].schema, { ...location, pointer }, { ...context, out },
              "$", out || value.required === true);
            return { key, name: key, fields };
          } catch (e) { return { key, name: key, fields: [], error: pointer + "　" + e.message }; }
        });
      }
      if (op.requestBody) result.requests = variants(op.requestBody, input.location.pointer + "/requestBody", "");
      at = input.location.pointer + "/responses";
      for (const [code, res] of Object.entries(op.responses ?? {})) {
        if (/^2(\d{2}|XX)$/i.test(code)) result.responses.push(...variants(res, input.location.pointer + "/responses/" + code, code));
      }
      if (!result.responses.length) result.errors.push(input.location.pointer + "/responses　成功応答を特定できません");
    } catch (error) {
      result.errors.push(at + "　" + error.message);
    }
    return result;
  }

  function catalog(files) {
    if (files.length > limits.files || files.reduce((n, f) => n + f.bytes, 0) > limits.total) {
      throw Error("1案件は32ファイル・合計16 MiBまでです。");
    }
    const budget = { fields: 0, nodes: 0 };
    const ops = [];
    for (const file of files) {
      for (const [path, def] of Object.entries(file.doc.paths ?? {})) {
        let item;
        try { item = resolve(def, { file, pointer: "#/paths/" + part(path) }, files).value; }
        catch (error) {
          // Keep other operations usable while the missing path definition is supplied.
          ops.push({
            id: file.id + ":?:" + path, file: file.id, path, method: "?", name: path, tags: [],
            parameters: [], requests: [], responses: [], errors: ["#/paths/" + part(path) + "　" + error.message],
          });
          if (ops.length > limits.operations) throw Error("1案件は2,500操作までです。");
          continue;
        }
        for (const method of methods) {
          if (!Object.hasOwn(item, method)) continue;
          if (ops.length >= limits.operations) throw Error("1案件は2,500操作までです。");
          ops.push(operation(file, path, method, def, files, budget));
        }
      }
    }
    if (budget.fields > limits.fields || budget.nodes > 150000) throw Error("仕様の展開量が上限を超えました。");
    return ops;
  }

  const api = { read, parse, catalog, limits, size, dump: data => yaml.dump(data, { noRefs: true, lineWidth: -1 }) };
  if (typeof module === "object") module.exports = api;
  else ((globalThis.Kakudo ??= {}).integration ??= {}).openapi = api;
})();
