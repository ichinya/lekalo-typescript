#!/usr/bin/env node
import { createNodeToolCatalog } from "./lib/node-tool-catalog.mjs";

const [root, ...extra] = process.argv.slice(2);
if (!root || extra.length) {
  throw new Error("usage: node scripts/create-node-tool-catalog.mjs NODE_MODULES");
}
process.stdout.write(`${JSON.stringify(createNodeToolCatalog(root), null, 2)}\n`);
