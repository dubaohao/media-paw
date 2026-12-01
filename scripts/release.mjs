#!/usr/bin/env node
/**
 * 一键发布脚本
 * 用法：npm run release -- <patch|minor|major|x.y.z> [--dry-run]
 * 流程：升版本号 → 构建打包 → 提交 → 打 tag → 推送 → 创建 GitHub Release
 */
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

const ROOT = process.cwd();
const ZIP_PATH = path.join(ROOT, "build/chrome-mv3-prod.zip");
const SEMVER_RE = /^\d+\.\d+\.\d+$/;

/** 同步执行命令，返回去除首尾空白的标准输出；stdio 被继承或忽略时返回空字符串 */
function run(cmd, args, options = {}) {
  const output = execFileSync(cmd, args, { cwd: ROOT, encoding: "utf8", ...options });
  return output ? String(output).trim() : "";
}

/** 定位 gh 可执行文件：优先 PATH，其次 ~/.local/bin/gh；都没装则返回 null */
function resolveGh() {
  const candidates = ["gh", path.join(homedir(), ".local/bin/gh")];
  for (const candidate of candidates) {
    try {
      run(candidate, ["--version"], { stdio: "ignore" });
      return candidate;
    } catch {
      // 继续尝试下一个候选路径
    }
  }
  return null;
}

/** 判断 gh 是否已完成登录 */
function isGhAuthenticated(gh) {
  try {
    run(gh, ["auth", "status"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** 同步睡眠，用于重试间隔（不阻塞事件循环而产生的额外依赖） */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** 带重试地执行一个同步函数，网络抖动时多次尝试（默认 5 次、间隔 5 秒） */
function withRetry(label, fn, attempts = 5, delayMs = 5000) {
  let lastError;
  for (let i = 1; i <= attempts; i += 1) {
    try {
      return fn();
    } catch (error) {
      lastError = error;
      console.warn(`[重试] ${label} 第 ${i}/${attempts} 次失败：${error.message}`);
      if (i < attempts) sleepSync(delayMs);
    }
  }
  throw lastError;
}

/** 打印分步日志 */
function step(index, total, message) {
  console.log(`\n[${index}/${total}] ${message}`);
}

/** 读取文件内容 */
function read(file) {
  return readFileSync(path.join(ROOT, file), "utf8");
}

/** 写入文件内容 */
function write(file, content) {
  writeFileSync(path.join(ROOT, file), content, "utf8");
}

/** 根据递增类型或显式版本号计算目标版本 */
function resolveVersion(current, arg) {
  if (!arg) throw new Error("缺少版本参数，例如：npm run release -- minor");
  if (SEMVER_RE.test(arg)) return arg;
  const [major, minor, patch] = current.split(".").map(Number);
  if (arg === "major") return `${major + 1}.0.0`;
  if (arg === "minor") return `${major}.${minor + 1}.0`;
  if (arg === "patch") return `${major}.${minor}.${patch + 1}`;
  throw new Error(`无法识别的版本参数：${arg}（应为 patch / minor / major / x.y.z）`);
}

/** 校验：在 master 分支、工作区干净、目标 tag 未被占用 */
function assertPreconditions(version) {
  const branch = run("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (branch !== "master") throw new Error(`当前分支为 ${branch}，请在 master 上发布`);
  const dirty = run("git", ["status", "--porcelain"]);
  if (dirty) throw new Error(`工作区存在未提交改动，请先提交或暂存：\n${dirty}`);
  const exists = run("git", ["tag", "-l", `v${version}`]);
  if (exists) throw new Error(`tag v${version} 已存在，请换一个版本号`);
}

/** 从 origin 地址解析 owner/repo */
function resolveRepoSlug() {
  const url = run("git", ["remote", "get-url", "origin"]);
  const match = url.match(/github\.com[:/]([^/]+)\/([^/.]+)(?:\.git)?$/);
  return match ? `${match[1]}/${match[2]}` : null;
}

/** 获取上一个 tag，没有则返回 null */
function lastTag() {
  try {
    return run("git", ["describe", "--tags", "--abbrev=0"]);
  } catch {
    return null;
  }
}

/** 用上个 tag 之后的提交标题生成变更列表（--from-commits 回退方案） */
function commitsAsBullets(previousTag) {
  const range = previousTag ? `${previousTag}..HEAD` : "HEAD";
  const raw = run("git", ["log", range, "--pretty=format:%s"]);
  return raw
    .split("\n")
    .map((line) => line.trim())
    // 去掉常规提交前缀，保留可读描述
    .map((line) => line.replace(/^(feat|fix|chore|docs|refactor|perf|test|build|ci|style)(\([^)]*\))?:\s*/i, ""))
    .filter((line) => line && !/^版本号升级/.test(line))
    .map((line) => `- ${line}`);
}

/** 从 CHANGELOG.md 中提取指定版本的段落（从 ### x.y.z 到下个 ### 之前，不含标题行） */
function changelogSection(version) {
  const lines = read("CHANGELOG.md").split("\n");
  const escaped = version.replace(/\./g, "\\.");
  const heading = new RegExp(`^###\\s+v?${escaped}(\\s|$)`);
  const start = lines.findIndex((line) => heading.test(line.trim()));
  if (start === -1) return "";
  const body = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^###\s/.test(lines[i])) break;
    body.push(lines[i]);
  }
  return body.join("\n").trim();
}

/** 组装 Release 说明：默认取 CHANGELOG 对应版本段落，缺失时报错；--from-commits 时用提交记录 */
function buildNotes({ version, previousTag, slug, fromCommits }) {
  let content;
  if (fromCommits) {
    const bullets = commitsAsBullets(previousTag);
    content = ["**更新内容**", "", ...(bullets.length ? bullets : ["- 无显著改动"])].join("\n");
  } else {
    content = changelogSection(version);
    if (!content) {
      throw new Error(`CHANGELOG.md 中缺少「### ${version}」段落，请先补充该版本的更新说明`);
    }
  }

  const sections = [content];
  if (previousTag && slug) {
    sections.push("", `**完整对比**：https://github.com/${slug}/compare/${previousTag}...v${version}`);
  }
  sections.push(
    "",
    "**安装方式**",
    "下载下方 chrome-mv3-prod.zip 解压后，在 chrome://extensions 开启开发者模式，选择「加载已解压的扩展程序」。"
  );
  return sections.join("\n");
}

/** 同步写入 package.json 与 package-lock.json 中的版本号，返回原内容用于回滚 */
function writeVersions(version) {
  const pkgOriginal = read("package.json");
  const lockOriginal = read("package-lock.json");

  const pkgUpdated = pkgOriginal.replace(/^(\s*)"version": "[^"]*",$/m, `$1"version": "${version}",`);
  // package-lock 的根版本与 packages[""] 版本，只替换前两处
  let replaced = 0;
  const lockUpdated = lockOriginal.replace(/^(\s{2,6})"version": "[^"]*",$/gm, (line, indent) => {
    replaced += 1;
    return replaced <= 2 ? `${indent}"version": "${version}",` : line;
  });

  write("package.json", pkgUpdated);
  write("package-lock.json", lockUpdated);
  return { pkgOriginal, lockOriginal };
}

/** 发布失败时把版本文件恢复原样 */
function restoreVersions(originals) {
  write("package.json", originals.pkgOriginal);
  write("package-lock.json", originals.lockOriginal);
}

async function main() {
  const args = process.argv.slice(2).filter((arg) => arg !== "--");
  const dryRun = args.includes("--dry-run");
  const fromCommits = args.includes("--from-commits");
  const versionArg = args.find((arg) => !arg.startsWith("--"));

  const current = JSON.parse(read("package.json")).version;
  const version = resolveVersion(current, versionArg);
  const tag = `v${version}`;
  const previousTag = lastTag();
  const slug = resolveRepoSlug();

  let notes = "";
  let changelogMissing = false;
  try {
    notes = buildNotes({ version, previousTag, slug, fromCommits });
  } catch (error) {
    changelogMissing = true;
    notes = `（CHANGELOG.md 缺少「### ${version}」段落）`;
    console.warn(error.message);
  }

  const total = dryRun ? 1 : 7;

  console.log(`版本：${current} → ${version}`);
  console.log(`tag：${tag}（基线 ${previousTag ?? "无"}）`);
  if (dryRun) {
    console.log("\n--- Release 说明预览 ---\n");
    console.log(notes);
    if (changelogMissing) {
      console.log(`\n提示：正式发布前请先在 CHANGELOG.md 补充「### ${version}」段落，再执行 npm run release -- ${versionArg}`);
    }
    return;
  }

  if (changelogMissing) {
    throw new Error(`CHANGELOG.md 缺少「### ${version}」段落，请先补充该版本更新说明（或加 --from-commits 用提交记录生成）`);
  }

  step(1, total, "校验前置条件");
  assertPreconditions(version);

  step(2, total, "更新版本号文件");
  const originals = writeVersions(version);

  let committed = false;
  try {
    step(3, total, "构建并打包扩展");
    run("npm", ["run", "build"], { stdio: "inherit" });
    run("npm", ["run", "package"], { stdio: "inherit" });

    step(4, total, "提交版本号变更");
    run("git", ["add", "package.json", "package-lock.json"]);
    run("git", ["commit", "-m", `chore(release): ${tag}`]);
    committed = true;

    step(5, total, "创建 tag");
    run("git", ["tag", "-a", tag, "-m", `${tag}: 版本发布`]);

    step(6, total, "推送到远程（含网络重试）");
    withRetry("git push", () => run("git", ["push", "origin", "master", "--tags"], { stdio: "inherit" }));

    step(7, total, "创建 GitHub Release（含网络重试）");
    const gh = resolveGh();
    if (!gh || !isGhAuthenticated(gh)) {
      console.warn("未检测到已登录的 gh CLI，已跳过自动创建 Release。");
      console.warn(`可手动创建：gh release create ${tag} ${ZIP_PATH} --title ${tag} --notes-file <说明文件>`);
      console.warn(`或访问：https://github.com/${slug ?? "<owner/repo>"}/releases/new`);
      return;
    }
    const notesFile = path.join(tmpdir(), `release-notes-${version}.md`);
    writeFileSync(notesFile, notes, "utf8");
    try {
      const repoArgs = slug ? ["--repo", slug] : [];
      withRetry("gh release create", () =>
        run(gh, ["release", "create", tag, ZIP_PATH, "--title", tag, "--notes-file", notesFile, "--verify-tag", ...repoArgs], {
          stdio: "inherit"
        })
      );
      console.log(`\n发布完成：https://github.com/${slug ?? "?"}/releases/tag/${tag}`);
    } finally {
      rmSync(notesFile, { force: true });
    }
  } catch (error) {
    if (!committed) {
      restoreVersions(originals);
      console.error(`\n发布失败，版本文件已回滚：${error.message}`);
    } else {
      console.error(`\n发布中断：${error.message}`);
      console.error(`本地已提交并打 tag，可手动补推：git push origin master --tags`);
      if (slug) {
        console.error(`再创建 Release：gh release create ${tag} ${ZIP_PATH} --title ${tag} --notes-file <说明文件>`);
      }
    }
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(`\n发布终止：${error.message}`);
  process.exitCode = 1;
});
