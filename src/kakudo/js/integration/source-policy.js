(() => {
  "use strict";

  // Policy files refer to API contracts, never to a plan name, a value in a sample
  // or a transient file UUID. Resolve the same rule for every use of an operation.
  const format = "kakudo.if-source-policy.v1";
  const text = value => typeof value === "string" && value.trim() && value === value.trim();
  function shape(obj, keys) {
    if (!obj || typeof obj !== "object" || Array.isArray(obj) ||
        Object.keys(obj).length !== keys.length || !keys.every(k => Object.hasOwn(obj, k))) {
      throw Error("取得元ルールの項目が不足しているか、未対応の項目があります。");
    }
  }
  function ref(op, path) {
    return {system:op.system, method:op.method, path:op.path, field:path};
  }
  function identifier(value) {
    shape(value, ["system", "method", "path", "field"]);
    if (!Object.values(value).every(text) || !value.path.startsWith("/") || !/^[A-Z]+$/.test(value.method)) {
      throw Error("取得元ルールにはシステム名、HTTPメソッド、APIパス、項目を正確に指定してください。");
    }
    return JSON.stringify(ref(value, value.field));
  }
  const describe = r => [r.system, r.method, r.path, r.field].join(" ");
  function validate(policy) {
    shape(policy, ["format", "revision", "rules"]);
    if (policy.format !== format || !text(policy.revision) || policy.revision.length > 100 ||
        !Array.isArray(policy.rules) || !policy.rules.length || policy.rules.length > 500) {
      throw Error("取得元ルールの形式と版、規則数（1〜500件）を確認してください。");
    }
    const targets = new Set();
    for (const rule of policy.rules) {
      shape(rule, ["target", "mode", "sources", "reason"]);
      if (!["allow","deny"].includes(rule.mode) || !text(rule.reason) || rule.reason.length > 500 ||
          !Array.isArray(rule.sources) || !rule.sources.length || rule.sources.length > 100) {
        throw Error("許可または禁止、取得元（1〜100件）、判断の根拠が必要です。");
      }
      const key = identifier(rule.target);
      if (targets.has(key) || new Set(rule.sources.map(identifier)).size !== rule.sources.length) {
        throw Error("取得元ルールに重複があります。"+describe(rule.target));
      }
      targets.add(key);
    }
    return policy;
  }

  function bind(policy, selected) {
    validate(policy);
    const inputs = new Map(), outputs = new Map();
    for (const op of selected) {
      for (const [list,index] of [[op.inputs,inputs],[op.outputs,outputs]]) {
        for (const f of list) {
          const key = JSON.stringify(ref(op, f.path));
          if (!index.has(key)) index.set(key, []);
          index.get(key).push({op, field:f});
        }
      }
    }
    function resolve(index, point) {
      const matches = index.get(identifier(point)) || [];
      if (!matches.length || new Set(matches.map(m => m.op.file)).size !== 1 ||
          (index === inputs && matches.some(m => m.op.role === "source"))) {
        throw Error("取得元ルールに対応する操作・項目を特定できません。選択と役割を確認してください。"+describe(point));
      }
      return matches.map(m => m.field.id);
    }
    const rules = [];
    for (const rule of policy.rules) {
      const sources = rule.sources.flatMap(s => resolve(outputs, s));
      for (const target of resolve(inputs, rule.target)) {
        rules.push({target, mode:rule.mode, sources, reason:rule.reason});
      }
    }
    return {revision:policy.revision, rules};
  }

  // Check every argument, including the non-leading terms of a sum/concatenation.
  const permits = (rule, source) => !rule || rule.sources.includes(source) === (rule.mode === "allow");
  const api = {format, ref, describe, validate, bind, permits};
  if (typeof module === "object") module.exports = api;
  else ((globalThis.Kakudo ??= {}).integration ??= {}).sourcePolicy = api;
})();
