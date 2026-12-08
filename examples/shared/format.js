(() => {
  "use strict";

  function byId(id) {
    return document.getElementById(id);
  }

  function resolveElement(target) {
    return typeof target === "string" ? byId(target) : target;
  }

  // Fixed-decimal formatting used by demos such as tolerance-analysis.
  function fixed(value, digits = 3, missing = "—") {
    return Number.isFinite(value) ? value.toFixed(digits) : missing;
  }

  function percentFixed(value, digits = 2, missing = "—") {
    return Number.isFinite(value) ? `${(100 * value).toFixed(digits)}%` : missing;
  }

  function percentRounded(value) {
    return `${Math.round(value * 100)}%`;
  }

  function numberFormat(options = {}, locale = "ja-JP") {
    return new Intl.NumberFormat(locale, options);
  }

  // Locale formatting; null/undefined (and optionally non-finite) become `missing`.
  function locale(value, { missing = "—", locale = "ja-JP", missingOnNonFinite = false, ...options } = {}) {
    if (value == null || (missingOnNonFinite && !Number.isFinite(value))) return missing;
    return new Intl.NumberFormat(locale, options).format(value);
  }

  function percentLocale(value, { missing = "—", locale = "ja-JP", digits = 2, ...options } = {}) {
    if (value == null) return missing;
    return new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: digits, ...options }).format(value);
  }

  function validateNumber(value, label, { nonnegative = false, integer = false, min = null, max = null } = {}) {
    if (!Number.isFinite(value) || (integer && !Number.isSafeInteger(value)) || (nonnegative && value < 0)) {
      throw new RangeError(`${label}には${nonnegative ? "0以上の" : ""}${integer ? "整数" : "数値"}を入力してください。`);
    }
    if ((min != null && value < min) || (max != null && value > max)) {
      if (min != null && max != null) throw new RangeError(`${label}は ${min} 〜 ${max} の範囲で入力してください。`);
      if (min != null) throw new RangeError(`${label}は ${min} 以上で入力してください。`);
      throw new RangeError(`${label}は ${max} 以下で入力してください。`);
    }
    return value;
  }

  function numberField(id, label, options = {}) {
    return fieldNumber(id, label, options);
  }

  // Element-based variant (also accepts an element ID) with optional aria-invalid tracking.
  function fieldNumber(element, label, options = {}) {
    const node = resolveElement(element);
    const { markInvalid = false, ...constraints } = options;
    if (markInvalid) node?.removeAttribute?.("aria-invalid");
    try {
      return validateNumber(node.valueAsNumber, label, constraints);
    } catch (error) {
      if (markInvalid) node?.setAttribute?.("aria-invalid", "true");
      throw error;
    }
  }

  function clearInvalid(targets) {
    for (const target of targets || []) resolveElement(target)?.removeAttribute?.("aria-invalid");
  }

  // Accepts an Error (formatted message), a string, or null/empty to clear.
  function showError(target, error, { suffix = " 前回の計算結果を表示しています。" } = {}) {
    const element = resolveElement(target);
    if (!element) return;
    if (!error) {
      element.textContent = "";
      element.hidden = true;
      return;
    }
    element.textContent = typeof error === "string" ? error : `${error.message}${suffix}`;
    element.hidden = false;
  }

  const api = {
    byId, fixed, percentFixed, percentRounded, numberFormat, locale, percentLocale,
    validateNumber, numberField, fieldNumber, clearInvalid, showError,
  };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.KakudoFormat = api;
})();
