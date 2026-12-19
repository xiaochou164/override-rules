'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const sourcePath = path.resolve(__dirname, '..', 'convert.js');
const source = fs.readFileSync(sourcePath, 'utf8');

/** Run the repository's SubStore converter in an isolated context. */
function convert(config, argumentsValue = {}) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('订阅配置必须是 JSON 对象');
  }
  if (!argumentsValue || typeof argumentsValue !== 'object' || Array.isArray(argumentsValue)) {
    throw new TypeError('转换参数必须是对象');
  }
  const sandbox = {
    $arguments: { ...argumentsValue },
    console: { log() {}, warn() {}, error() {} },
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'convert.js', timeout: 5000 });
  if (typeof sandbox.main !== 'function') throw new Error('convert.js 未暴露 main(config)');
  return sandbox.main(JSON.parse(JSON.stringify(config)));
}

module.exports = { convert, sourcePath };
