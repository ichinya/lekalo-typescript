const {run} = require('../parser/runtime/tree-sitter/index.cjs');
const config = require('./grammar.json');
const httpFacts = require('./http.cjs');
const {handle} = require('./managed-render.cjs');

const {operations} = handle('describe', {});
run(config, __dirname, httpFacts, {operations, handle}).catch(() => { process.exitCode = 2; });
