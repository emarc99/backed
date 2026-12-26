import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { measureBook } from "../server/measure.mjs";

const report = await measureBook();
if (process.argv.includes("--write")) {
  const out = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "web", "book.json");
  await writeFile(out, `${JSON.stringify(report, null, 2)}\n`);
}
console.log(JSON.stringify(report, null, 2));
