// 把网页整理到 .build/site，顺便算出版本号、解析更新日志。wrangler 部署和本地预览前会自动跑。
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

export function parseChangelog(text) {
  const entries = [];
  for (const line of text.split("\n").map(l => l.trim())) {
    if (line.startsWith("## ")) {
      const [version, date = ""] = line.slice(3).replaceAll("·", " ").split(/\s+/).filter(Boolean);
      entries.push({ version, date, items: [] });
    } else if (line.startsWith("- ") && entries.length) entries.at(-1).items.push(line.slice(2).trim());
  }
  return entries;
}

const at = path => new URL(path, import.meta.url);
const files = readdirSync(at("web/")).sort();
const text = name => readFileSync(at("web/" + name), "utf8").replaceAll("\r\n", "\n");
const hash = createHash("sha256");
for (const f of files) hash.update(f + "\0" + text(f) + "\0");
const version = hash.digest("hex").slice(0, 12);

rmSync(at(".build/"), { recursive: true, force: true });
mkdirSync(at(".build/site/static/"), { recursive: true });
for (const f of files) {
  if (!f.endsWith(".html")) { cpSync(at("web/" + f), at(".build/site/static/" + f)); continue; }
  // 样式和脚本的网址加上版本号，免得浏览器拿旧样式配新页面；页面自己也记着版本号，发现接口版本不一样会提示刷新
  const html = text(f).replace("<html ", `<html data-version="${version}" `)
    .replace(/(\/static\/[\w.]+)"/g, `$1?v=${version}"`);
  writeFileSync(at(".build/site/" + f), html);
}
const entries = parseChangelog(readFileSync(at("CHANGELOG.md"), "utf8"));
const changelog = { version: entries[0]?.version ?? "0.0.0", entries: entries.slice(0, 30) };
writeFileSync(at(".build/meta.js"),
  `export const VERSION = ${JSON.stringify(version)};\nexport const CHANGELOG = ${JSON.stringify(changelog)};\n`);
console.log(`网页已整理好，版本 ${changelog.version}（${version}）`);
