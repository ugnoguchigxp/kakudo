(() => {
  "use strict";

  const KIND_LABELS = {
    workload_scan: "スキャン", workload_profile: "Workload Profile", slo_evaluation: "SLO評価",
    cloud_sizing: "クラウドサイジング", test_plan: "テスト計画",
    project_value_evaluation: "プロジェクト価値評価", project_value_improvements: "改善案",
  };
  const dateFormat = new Intl.DateTimeFormat("ja-JP", { dateStyle: "short", timeStyle: "short" });

  async function call(path, options = {}) {
    if (globalThis.KakudoApi?.requestJson) {
      return globalThis.KakudoApi.requestJson(path, {
        ...options,
        fallbackError: "プロジェクトの記録を読み書きできませんでした。",
      });
    }
    const response = await fetch(path, { ...options, headers: { "Content-Type": "application/json", ...options.headers } });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || "プロジェクトの記録を読み書きできませんでした。");
    return body;
  }

  const api = {
    list: () => call("/api/projects"),
    artifacts: (projectId, kind) => call(`/api/projects/${projectId}/artifacts${kind ? `?kind=${kind}` : ""}`),
    get: artifactId => call(`/api/projects/artifacts/${artifactId}`),
    save: body => call("/api/projects/artifacts", { method: "POST", body: JSON.stringify(body) }),
    merge: (projectId, into) => call(`/api/projects/${projectId}/merge`, { method: "POST", body: JSON.stringify({ into }) }),
  };

  function artifactLabel(meta) {
    const date = dateFormat.format(new Date(meta.created_at));
    const title = meta.label || meta.summary?.name || meta.summary?.profile_name || "";
    return [date, KIND_LABELS[meta.kind] ?? meta.kind, title].filter(Boolean).join(" · ");
  }

  function element(tag, properties = {}, children = []) {
    if (globalThis.KakudoDom?.el) {
      const { textContent, className, ...rest } = properties;
      const node = globalThis.KakudoDom.el(tag, { text: textContent, className, children });
      return Object.assign(node, rest);
    }
    const node = Object.assign(document.createElement(tag), properties);
    node.append(...children);
    return node;
  }

  /**
   * Adds the project-records panel to `root`. It stays hidden unless the local demo server answers,
   * so pages opened from file:// keep only their file operations.
   */
  function mount(root, { producer, open, save = [], merge = false, onProjectChange, onAvailabilityChange } = {}) {
    const projects = new Map();
    let resolved = null;
    let opened = null;
    let available = false;
    let listRequest = 0;
    let artifactRequest = 0;
    let disposed = false;

    const projectSelect = element("select", { className: "project-records-select" });
    projectSelect.setAttribute("aria-label", "プロジェクト");
    const projectLabel = element("label", { className: "project-records-field" }, ["プロジェクト", projectSelect]);
    const mergeButton = element("button", { type: "button", className: "demo-button project-records-merge", hidden: true,
      textContent: "選択したソースをこのプロジェクトに統合" });
    const status = element("p", { className: "project-records-status", role: "status" });
    const rows = [projectLabel];
    const artifactSelect = element("select", { className: "project-records-select" });
    artifactSelect.setAttribute("aria-label", "保存済み");
    const openButton = element("button", { type: "button", className: "demo-button", textContent: open?.label ?? "読み込む" });
    if (open) {
      rows.push(element("div", { className: "project-records-row" }, [
        element("label", { className: "project-records-field" }, ["保存済み", artifactSelect]), openButton]));
    }
    const labelInput = element("input", { type: "text", maxLength: 200, placeholder: "ラベル（任意）",
      className: "project-records-label" });
    const saveButtons = save.map(action => element("button", { type: "button", className: "demo-button",
      textContent: action.label, disabled: true }));
    if (save.length) {
      rows.push(element("div", { className: "project-records-row" }, [
        element("label", { className: "project-records-field" }, ["ラベル", labelInput]), ...saveButtons]));
    }
    rows.push(mergeButton, status);
    root.replaceChildren(element("h3", { className: "project-records-title", textContent: "プロジェクトの記録" }), ...rows);
    root.classList.add("project-records");
    root.hidden = true;

    const say = (message, error = false) => {
      status.textContent = message;
      status.classList.toggle("project-records-error", error);
    };
    // The destination the user or the current source chose; options are rebuilt around it.
    let chosen = "";
    const selected = () => projectSelect.value || null;

    function renderProjects() {
      const current = chosen;
      const entries = [...projects.values()];
      const options = entries.map(project => new Option(project.name + (project.id === resolved?.id ? "（選択中のソース）" : ""), project.id));
      projectSelect.replaceChildren(new Option(entries.length ? "プロジェクトを選択" : "記録されたプロジェクトはありません", ""), ...options);
      projectSelect.value = projects.has(current) ? current : "";
      mergeButton.hidden = !merge || !resolved || !selected() || selected() === resolved.id;
      syncSave();
    }

    function syncSave() {
      save.forEach((action, index) => {
        const ready = action.ready ? action.ready({ projectId: selected() }) : true;
        saveButtons[index].disabled = !available || !selected() || !ready;
      });
      openButton.disabled = !available || !artifactSelect.value || (open?.ready ? !open.ready() : false);
      // Long names are cut off with an ellipsis; keep the full text of the choices on hover.
      for (const select of [projectSelect, artifactSelect]) select.title = select.selectedOptions[0]?.text ?? "";
    }

    async function loadArtifacts() {
      if (!open) return;
      const request = ++artifactRequest;
      const projectId = selected();
      artifactSelect.replaceChildren(new Option(projectId ? "読み込み中…" : "プロジェクトを選択してください", ""));
      syncSave();
      if (!projectId) return;
      try {
        // Ask per kind: the server returns the newest entries, and other kinds must not crowd these out.
        const lists = await Promise.all(open.kinds.map(kind => api.artifacts(projectId, kind)));
        if (disposed || request !== artifactRequest) return;
        const usable = lists.flatMap(({ artifacts }) => artifacts).filter(meta => !open.accept || open.accept(meta))
          .sort((a, b) => b.created_at.localeCompare(a.created_at));
        artifactSelect.replaceChildren(new Option(usable.length ? "成果物を選択" : "読み込める成果物はありません", ""),
          ...usable.map(meta => new Option(artifactLabel(meta), meta.id)));
        if (usable.length) artifactSelect.value = usable[0].id;
      } catch (error) {
        if (request === artifactRequest) say(error.message, true);
      }
      syncSave();
    }

    async function refresh() {
      const request = ++listRequest;
      try {
        const { projects: list } = await api.list();
        if (disposed || request !== listRequest) return;
        projects.clear();
        for (const project of list) projects.set(project.id, project);
        if (resolved && !projects.has(resolved.id)) projects.set(resolved.id, resolved);
        available = true;
        root.hidden = false;
      } catch {
        if (disposed || request !== listRequest) return;
        available = false;
        root.hidden = true;
        onAvailabilityChange?.(false);
        return;
      }
      renderProjects();
      onAvailabilityChange?.(true);
      await loadArtifacts();
    }

    projectSelect.addEventListener("change", () => {
      chosen = projectSelect.value;
      say("");
      renderProjects();
      loadArtifacts();
      onProjectChange?.(selected());
    });
    artifactSelect.addEventListener("change", syncSave);

    openButton.addEventListener("click", async () => {
      const artifactId = artifactSelect.value;
      const projectId = selected();
      if (!artifactId) return;
      openButton.disabled = true;
      say("読み込んでいます…");
      try {
        const artifact = await api.get(artifactId);
        if (disposed || selected() !== projectId || artifactSelect.value !== artifactId) return;
        await open.onOpen(artifact);
        if (disposed || selected() !== projectId || artifactSelect.value !== artifactId) return;
        opened = { project_id: artifact.project_id, id: artifact.id, kind: artifact.kind };
        const changed = artifact.revision_status === "different"
          ? open.revisionMessage ?? "走査後にソースのコミットが変わっています。" : "";
        say(`${artifactLabel(artifact)} を読み込みました。${changed}`);
      } catch (error) {
        say(error.message, true);
      } finally {
        syncSave();
      }
    });

    save.forEach((action, index) => saveButtons[index].addEventListener("click", async () => {
      const projectId = selected();
      if (!projectId) return;
      let built;
      try {
        built = action.build({ projectId, opened: opened?.project_id === projectId ? opened : null });
      } catch (error) {
        say(error.message, true);
        return;
      }
      saveButtons[index].disabled = true;
      say("保存しています…");
      try {
        const meta = await api.save({ project_id: projectId, kind: action.kind, producer, label: labelInput.value.trim() || null,
          inputs: built.inputs ?? [], payload: built.payload });
        if (disposed) return;
        const name = projects.get(projectId)?.name ?? "プロジェクト";
        say(meta.duplicate ? `同じ内容が「${name}」に保存済みです。` : `「${name}」に保存しました。`);
        labelInput.value = "";
        action.onSaved?.(meta, built);
        await refresh();
      } catch (error) {
        say(error.message, true);
      } finally {
        syncSave();
      }
    }));

    mergeButton.addEventListener("click", async () => {
      const into = selected();
      if (!resolved || !into) return;
      const target = projects.get(into)?.name ?? "選択したプロジェクト";
      if (!confirm(`「${resolved.name}」のソースと保存済みの結果を「${target}」に移し、「${resolved.name}」を削除します。元に戻せません。統合しますか？`)) return;
      mergeButton.disabled = true;
      try {
        const project = await api.merge(resolved.id, into);
        resolved = { id: project.id, name: project.name, matched: "existing" };
        say(`「${project.name}」に統合しました。`);
        await refresh();
        onProjectChange?.(selected(), { merged: true });
      } catch (error) {
        say(error.message, true);
      } finally {
        mergeButton.disabled = false;
      }
    });

    if (location.protocol !== "file:") refresh();

    return {
      refresh,
      dispose() {
        disposed = true;
        root.replaceChildren();
      },
      /**
       * The project the server resolved for the current folder, ZIP or repository selection.
       * With `fromSource`, a missing record means resolving failed: clear the destination so results of the
       * new source are not saved into the previously selected project.
       */
      setResolved(record, { fromSource = false } = {}) {
        resolved = record ?? null;
        if (resolved && !projects.has(resolved.id)) projects.set(resolved.id, resolved);
        if (resolved) chosen = resolved.id;
        else if (fromSource) chosen = "";
        if (resolved && resolved.matched === "new") say(`新しいプロジェクト「${resolved.name}」として記録します。`);
        else if (resolved) say(`記録済みのプロジェクト「${resolved.name}」です。`);
        else if (fromSource && available) say("選択したソースをプロジェクトとして記録できませんでした。保存する場合は保存先を選んでください。", true);
        renderProjects();
        loadArtifacts();
      },
      /** Forget the artifact that the page's current input came from (e.g. after opening a file). */
      clearOpened() { opened = null; },
      sync: syncSave,
      projectId: selected,
      get available() { return available; },
    };
  }

  const exported = { mount, api, artifactLabel };
  if (typeof module === "object" && module.exports) module.exports = exported;
  else {
    globalThis.KakudoProjectRecords = exported;
    globalThis.ProjectRecords = exported;
  }
})();
