"use strict";

const { WorkflowError } = require("../fermi-estimation/luna.cjs");

const API = "https://api.github.com";
const ARCHIVES = "https://codeload.github.com";
const MAX_ZIP_BYTES = 32 * 1024 * 1024;
const MAX_METADATA_BYTES = 64 * 1024;
const SHA = /^[a-f0-9]{40}$/;
const HEADERS = { "Accept": "application/vnd.github+json", "User-Agent": "Kakudo", "X-GitHub-Api-Version": "2022-11-28" };

function parseUrl(value) {
  return URL.canParse(value) ? new URL(value) : null;
}

function parseRepository(input) {
  const url = typeof input?.url === "string" && input.url.length <= 512 ? parseUrl(input.url.trim()) : null;
  const match = url?.pathname.match(/^\/([a-zA-Z0-9][a-zA-Z0-9-]{0,38})\/([a-zA-Z0-9_.-]{1,100})\/?$/);
  if (!match || url.origin !== "https://github.com" || url.username || url.password || url.search || url.hash) {
    throw new WorkflowError(400, "公開GitHubリポジトリのURL（https://github.com/所有者/リポジトリ）を入力してください。");
  }
  const repo = match[2].replace(/\.git$/i, "");
  if (!repo || repo === "." || repo === "..") throw new WorkflowError(400, "GitHubリポジトリ名を確認してください。");
  const kind = input.kind;
  const ref = typeof input.ref === "string" ? input.ref.trim() : "";
  if (!["branch", "tag"].includes(kind) || (!ref && kind === "tag") || ref.length > 255 || !ref.isWellFormed() ||
      (ref && (/[\x00-\x20\x7f]/.test(ref) || ref.split("/").some(part => !part || part === "." || part === "..")))) {
    throw new WorkflowError(400, "ブランチ名またはタグ名を確認してください。");
  }
  return { name: `${match[1]}/${repo}`, kind, ref };
}

async function readBytes(response, limit, tooLarge) {
  if (Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw tooLarge;
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body ?? []) {
    length += chunk.byteLength;
    if (length > limit) throw tooLarge;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

async function githubProject(input, signal, fetcher = fetch) {
  const { name, kind, ref } = parseRepository(input);
  const repositoryApi = `${API}/repos/${name}`;
  const budget = AbortSignal.any([signal, AbortSignal.timeout(45000)]);
  async function get(url, expected = 200, headers = HEADERS) {
    const response = await fetcher(url, { signal: budget, redirect: "manual", headers });
    if (response.status === expected) return response;
    await response.body?.cancel();
    if (response.status === 429 || (response.status === 403 &&
        (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after")))) {
      throw new WorkflowError(429, "GitHub APIの利用上限に達しました。時間をおいて再度お試しください。");
    }
    if ([404, 409, 422].includes(response.status)) {
      throw new WorkflowError(422, "GitHubの公開リポジトリとブランチ・タグ名を確認してください。");
    }
    throw new WorkflowError(502, "GitHubからソースを取得できませんでした。URLと接続を確認してください。");
  }
  const metadata = async (url, headers) => (await readBytes(await get(url, 200, headers), MAX_METADATA_BYTES,
    new WorkflowError(502, "GitHubの参照情報が大きすぎます。"))).toString("utf8");

  try {
    let commit;
    if (ref) {
      const namespace = kind === "branch" ? "heads" : "tags";
      const refPath = ref.split("/").map(encodeURIComponent).join("/");
      const result = JSON.parse(await metadata(`${repositoryApi}/git/ref/${namespace}/${refPath}`));
      let target = result.ref === `refs/${namespace}/${ref}` ? result.object : null;
      for (let depth = 0; depth < 8 && target?.type === "tag" && typeof target.sha === "string" && SHA.test(target.sha); depth++) {
        target = JSON.parse(await metadata(`${repositoryApi}/git/tags/${target.sha}`)).object;
      }
      if (target?.type === "commit") commit = target.sha;
    } else {
      commit = (await metadata(`${repositoryApi}/commits/HEAD`, { ...HEADERS, Accept: "application/vnd.github.sha" })).trim();
    }
    if (typeof commit !== "string" || !SHA.test(commit)) {
      throw new WorkflowError(422, "指定した参照からコミットSHAを確定できませんでした。");
    }

    const redirect = await get(`${repositoryApi}/zipball/${commit}`, 302);
    const download = parseUrl(redirect.headers.get("location") ?? "");
    await redirect.body?.cancel();
    if (download?.origin !== ARCHIVES || download.username || download.password || !download.pathname.endsWith(`/${commit}`)) {
      throw new WorkflowError(502, "GitHubからコミットのZIPの取得先を確認できませんでした。");
    }
    const content = await readBytes(await get(download.href, 200, { "User-Agent": "Kakudo" }), MAX_ZIP_BYTES,
      new WorkflowError(413, "ZIPファイルは32 MiBまでです。"));
    return { name, content, snapshot: { kind: "github", repository: `https://github.com/${name}`,
      ref_kind: kind, ref: ref || "HEAD", commit_sha: commit } };
  } catch (error) {
    if (error instanceof WorkflowError) throw error;
    if (budget.aborted) throw new WorkflowError(504, "GitHubからの取得が時間内に完了しませんでした。");
    throw new WorkflowError(502, "GitHubからソースを取得できませんでした。URLと接続を確認してください。");
  }
}

module.exports = { githubProject, MAX_ZIP_BYTES };
