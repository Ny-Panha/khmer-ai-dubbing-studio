const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');

const { uploadsDir } = require('../utils/pathUtils');

test('Node test runner stores uploads under a temporary OS directory', () => {
  const relativePath = path.relative(os.tmpdir(), uploadsDir);

  assert.notEqual(relativePath, '');
  assert.ok(!relativePath.startsWith('..'), `Expected isolated uploads under os.tmpdir(), got ${uploadsDir}`);
  assert.equal(path.resolve(uploadsDir).startsWith(path.resolve(path.join(__dirname, '..', 'uploads'))), false);
});
