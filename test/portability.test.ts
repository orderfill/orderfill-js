/**
 * The package must load in Node, not only Bun. Node's ESM loader refuses a
 * relative import without its extension ("./client"), which Bun and bundlers
 * accept; the first release shipped like that and broke every Node user on import.
 */
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

test("every relative import names its .js file", () => {
  const src = join(import.meta.dir, "..", "src");
  const bad = readdirSync(src).flatMap((name) =>
    readFileSync(join(src, name), "utf8")
      .split("\n")
      .filter((line) => /from "\.\.?\/[^"]*"/.test(line) && !/from "\.\.?\/[^"]*\.js"/.test(line))
      .map((line) => `${name}: ${line.trim()}`),
  );
  expect(bad).toEqual([]);
});

test("the built package loads under Node", async () => {
  await Bun.$`bun run build`.quiet();
  const out = await Bun.$`node -e ${"import('./dist/index.js').then(m => console.log(typeof m.OrderFill, typeof m.OrderFillStream))"}`
    .cwd(join(import.meta.dir, ".."))
    .text();
  expect(out.trim()).toBe("function function");
});
