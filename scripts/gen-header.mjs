#!/usr/bin/env node
// Seedream header generator for godfrey.builds articles.
// Usage: node scripts/gen-header.mjs <out.png> "<prompt>" [aspect_ratio]
// Requires OPENROUTER_API_KEY in env (source ~/.config/secrets/claude.env).

import fs from "node:fs";

const [, , outPath, prompt, aspect = "2:1", refPath] = process.argv;
if (!outPath || !prompt) {
  console.error('usage: node gen-header.mjs <out.png> "<prompt>" [aspect]');
  process.exit(1);
}
const key = process.env.OPENROUTER_API_KEY;
if (!key) throw new Error("OPENROUTER_API_KEY not set");

const res = await fetch("https://openrouter.ai/api/v1/images", {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
  body: JSON.stringify({
    model: "bytedance-seed/seedream-5-0-pro",
    prompt,
    aspect_ratio: aspect,
    size: "2K",
    output_format: "png",
    ...(refPath
      ? { input_references: [{ type: "image_url", image_url: { url: `data:image/png;base64,${fs.readFileSync(refPath).toString("base64")}` } }] }
      : {}),
  }),
});
if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
const data = await res.json();
const b64 = data.data?.[0]?.b64_json;
if (!b64) throw new Error("no image in response: " + JSON.stringify(data).slice(0, 300));
fs.writeFileSync(outPath, Buffer.from(b64, "base64"));
console.log(`${outPath} written (cost ${data.usage?.cost ?? "?"})`);
