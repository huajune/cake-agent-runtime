const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '../..');

test('the shared ESLint check includes Prettier for backend TypeScript', async () => {
  const { ESLint } = require('eslint');
  const eslint = new ESLint({ cwd: root });
  const config = await eslint.calculateConfigForFile('src/main.ts');
  assert.ok(['error', 2].includes(config.rules['prettier/prettier'][0]));
});

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cake-hooks-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
  );
  const options = { cwd, env, encoding: 'utf8' };
  const git = (...args) => execFileSync('git', args, options).trimEnd();
  const hook = (name, input = '') =>
    spawnSync('sh', [path.join(root, '.husky', name)], { ...options, input });
  git('init', '-q');
  fs.symlinkSync(path.join(root, 'scripts'), path.join(cwd, 'scripts'), 'dir');
  return { cwd, git, hook };
}

test('pre-commit checks the staged blob, not the worktree, without modifying either', (t) => {
  const { cwd, git, hook } = fixture(t);
  const file = 'src/partial change.ts';
  fs.mkdirSync(path.join(cwd, 'src'));
  fs.writeFileSync(
    path.join(cwd, '.eslintrc.json'),
    JSON.stringify({ root: true, rules: { semi: 'error' } }),
  );
  const write = (text) => fs.writeFileSync(path.join(cwd, file), text);
  for (const [staged, unstaged, expected] of [
    ['var x;', 'var x', 0],
    ['var x', 'var x;', 1],
  ]) {
    write(staged);
    git('add', '--', file);
    write(unstaged);
    const result = hook('pre-commit');
    assert.equal(result.status, expected, result.stderr);
    if (expected) assert.match(result.stderr, /semi/);
    assert.equal(git('show', ':' + file), staged);
    assert.equal(fs.readFileSync(path.join(cwd, file), 'utf8'), unstaged);
  }
  git('rm', '--cached', '-f', '--', file);
  fs.writeFileSync(path.join(cwd, 'README.md'), '# docs');
  git('add', '--', 'README.md');
  assert.equal(hook('pre-commit').status, 0);
});

test('pre-push protects remote destinations, including deletes, and checks only pushed changes', (t) => {
  const { cwd, git, hook } = fixture(t);
  const pathToFile = path.join(cwd, 'README.md');
  function revision(contents) {
    fs.writeFileSync(pathToFile, contents);
    git('add', '--', 'README.md');
    return git(
      '-c',
      'user.name=Cake Test',
      '-c',
      'user.email=test@example.invalid',
      'commit-tree',
      git('write-tree'),
      '-m',
      'Fixture',
    );
  }
  const base = revision('base\n');
  const ok = revision('ok\n');
  const bad = revision('trailing space \n');
  const line = (id, branch = 'feature') =>
    'refs/heads/test ' + id + ' refs/heads/' + branch + ' ' + base + '\n';
  assert.equal(hook('pre-push', line(ok)).status, 0);
  assert.equal(hook('pre-push', line(ok) + line(ok, 'develop')).status, 1);
  assert.equal(
    hook('pre-push', '(delete) ' + '0'.repeat(40) + ' refs/heads/master ' + base + '\n').status,
    1,
  );
  assert.equal(
    hook('pre-push', '(delete) ' + '0'.repeat(40) + ' refs/heads/feature ' + base + '\n').status,
    0,
  );
  assert.notEqual(hook('pre-push', line(bad)).status, 0);
});
