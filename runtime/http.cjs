// Descriptor-driven bounded readers. Rule data is never executed or imported.
const factories = require('./factories.cjs');
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const identifier = value => typeof value === 'string' && /^[A-Za-z_$][\w$]*$/.test(value);
const string = value => typeof value === 'string' && value.length > 0;
function descriptor(value, keys, optional = []) {
  if (!record(value) || !keys.every(key => own(value, key)) || Object.keys(value).some(key => !keys.includes(key) && !optional.includes(key))) throw Error('invalid-binding');
  return value;
}
function factoryBinding(value, capability) {
  const binding = descriptor(value, ['capability', 'module', 'export', 'fact'], ['member']);
  if (binding.capability !== capability || !string(binding.module) || !identifier(binding.export) || !identifier(binding.fact) || (own(binding, 'member') && !identifier(binding.member))) throw Error('factory-binding');
  return binding;
}
function routerBinding(value) {
  const binding = descriptor(value, ['files', 'module', 'export', 'methods']);
  if (!Array.isArray(binding.files) || !binding.files.length || binding.files.some(file => !string(file) || file.includes('\\') || file.split('/').some(part => !part || part === '.' || part === '..')) || new Set(binding.files).size !== binding.files.length || !string(binding.module) || !identifier(binding.export) || !record(binding.methods) || !Object.keys(binding.methods).length || Object.entries(binding.methods).some(([method, verb]) => !identifier(method) || typeof verb !== 'string' || !/^[A-Z]+$/.test(verb))) throw Error('router-binding');
  return binding;
}
// A pure policy may consume a capability supplied by one explicitly selected
// data provider. Never borrow unrelated capabilities or guess among providers.
function selectBinding(packs, key, capability, validate) {
  const providers = packs.filter(candidate => candidate.rules.requires.includes(capability)
    && own(candidate.rules.bindings ?? {}, key));
  if (providers.length !== 1) throw Error('binding-provider-count');
  return validate(providers[0].rules.bindings[key], capability);
}
module.exports = function httpFacts(pack, check, groups, packs) {
  const required = pack.rules.requires;
  if (required.length !== 1) throw Error('unsupported-facts');
  if (required[0] !== 'http.routes/v1') {
    return factories(selectBinding(packs, 'typescript.exported-factories/v1', required[0], factoryBinding), groups);
  }
  const binding = selectBinding(packs, 'typescript.static-router/v1', required[0], routerBinding), routes = [];
  for (const group of groups.values()) for (const {path, tree} of group.trees) {
    if (!binding.files.includes(path)) continue;
    const constructors = new Set(), routers = new Set();
    for (let node of tree.rootNode.namedChildren) {
      if (node.type === 'comment') continue;
      if (node.type === 'import_statement') {
        const source = node.childForFieldName('source');
        if (source?.namedChildCount === 1 && source.firstNamedChild.type === 'string_fragment'
            && source.firstNamedChild.text === binding.module && !node.children.some(n => n.type === 'type')) {
          for (const item of node.descendantsOfType('import_specifier')) {
            if (!item.children.some(n => n.type === 'type') && item.childForFieldName('name')?.text === binding.export) {
              constructors.add((item.childForFieldName('alias') ?? item.childForFieldName('name')).text);
            }
          }
        }
        continue;
      }
      if (node.type === 'export_statement') {
        const declaration = node.childForFieldName('declaration');
        if (!declaration && routers.has(node.childForFieldName('value')?.text)) continue;
        if (!declaration) throw Error('unknown-export');
        node = declaration;
      }
      if (node.type === 'lexical_declaration' && node.children[0].text === 'const') {
        for (const variable of node.namedChildren.filter(n => n.type === 'variable_declarator')) {
          const value = variable.childForFieldName('value'), name = variable.childForFieldName('name');
          if (name?.type !== 'identifier' || value?.type !== 'new_expression'
              || !constructors.has(value.childForFieldName('constructor')?.text)
              || value.childForFieldName('arguments')?.namedChildren.filter(n => n.type !== 'comment').length !== 0) throw Error('unknown-constructor');
          routers.add(name.text);
        }
        continue;
      }
      const call = node.type === 'expression_statement' && node.firstNamedChild;
      const member = call?.type === 'call_expression' && call.childForFieldName('function');
      if (!member || member.type !== 'member_expression' || !routers.has(member.childForFieldName('object')?.text)) throw Error('unknown-statement');
      const property = member.childForFieldName('property')?.text;
      const method = own(binding.methods, property) ? binding.methods[property] : undefined;
      const args = call.childForFieldName('arguments')?.namedChildren.filter(n => n.type !== 'comment');
      const literal = args?.[0];
      if (typeof method !== 'string' || !args || args.length < 2 || literal?.type !== 'string'
          || literal.namedChildCount !== 1 || literal.firstNamedChild.type !== 'string_fragment') throw Error('unknown-route');
      routes.push({method, path: literal.firstNamedChild.text});
    }
  }
  routes.sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : a.method < b.method ? -1 : a.method > b.method ? 1 : 0);
  return {routes};
};
