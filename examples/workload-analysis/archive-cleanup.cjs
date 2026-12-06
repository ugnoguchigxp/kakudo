"use strict";

const { execFile } = require("node:child_process");
const { lstat } = require("node:fs/promises");
const { promisify } = require("node:util");
const { WorkflowError } = require("../fermi-estimation/luna.cjs");

const execute = promisify(execFile);
const macTrash = `use framework "Foundation"
on run argv
  set archiveURL to current application's NSURL's fileURLWithPath:(item 1 of argv)
  set manager to current application's NSFileManager's defaultManager()
  if not ((manager's trashItemAtURL:archiveURL resultingItemURL:(missing value) |error|:(missing value)) as boolean) then error "Could not move the file to the Trash"
end run`;

async function moveToTrash(path) {
  const options = { timeout: 15000 };
  if (process.platform === "darwin") {
    try {
      await execute("/usr/bin/trash", ["-s", path], options);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      await execute("/usr/bin/osascript", ["-e", macTrash, path], options);
    }
  } else {
    await execute("gio", ["trash", "--", path], options);
  }
}

async function finishLocalZip(archive, trash = moveToTrash) {
  let info;
  try {
    info = await lstat(archive.path, { bigint: true });
  } catch (error) {
    if (error.code === "ENOENT") return "missing";
    throw new WorkflowError(500, "選択したZIPを確認できませんでした。ファイルへのアクセス権を確認してください。");
  }
  const identity = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs, info.mode, info.nlink].join(":");
  if (!info.isFile() || identity !== archive.identity) {
    throw new WorkflowError(409, "選択後にZIPが変更または置き換えられました。元のZIPを確認してください。");
  }
  try {
    await trash(archive.path);
    return "trashed";
  } catch {
    throw new WorkflowError(500, "ZIPをゴミ箱に移せませんでした。元のZIPの場所と、ごみ箱を利用できる環境かを確認してください。");
  }
}

module.exports = { finishLocalZip };
