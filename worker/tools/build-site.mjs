import { copyFile, mkdir, readdir } from "node:fs/promises";

// Only browser assets belong in the public directory. Keep Worker files private.
const root = new URL("../../", import.meta.url);
const site = new URL("worker/.wrangler/site/", root);
await mkdir(new URL("r/", site), { recursive: true });
for (const file of [
  "index.html", "apple-touch-icon.png", "icon-rest-192.png", "icon-rest-512.png",
  "manifest.webmanifest", "sw.js"
]) {
  await copyFile(new URL(file, root), new URL(file, site));
}
for (const file of await readdir(new URL("r/", root), { withFileTypes: true })) {
  if (!file.isFile() || !/^\d{4}-\d{2}-\d{2}\.ics$/.test(file.name)) continue;
  const path = "r/" + file.name;
  await copyFile(new URL(path, root), new URL(path, site));
}
