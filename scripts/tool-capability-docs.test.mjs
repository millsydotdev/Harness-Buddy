import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { tools, runtimeToolNames, adminToolNames, dynamicToolNames } from '../dist/tool_catalog.js';
import { renderToolMatrix } from './render-tool-capability-matrix.mjs';

test('MCP tool capability documentation reflects every unique current tool, profile and dynamic subset',()=>{
  assert.equal(new Set(tools.map(t=>t.name)).size,tools.length);
  assert.deepEqual([...adminToolNames].sort(),tools.map(t=>t.name).sort());
  assert.ok(runtimeToolNames.every(name=>adminToolNames.includes(name)));
  assert.ok(dynamicToolNames.every(name=>runtimeToolNames.includes(name)));
  const matrix=renderToolMatrix();
  for(const name of adminToolNames) assert.equal(matrix.split('\n').filter(line=>line.startsWith('| `'+name+'` |')).length,1);
  assert.equal(readFileSync('docs/TOOL-CAPABILITY-MATRIX.md','utf8'),matrix);
});
