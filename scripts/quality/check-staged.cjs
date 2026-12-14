const { execFileSync } = require('node:child_process');

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
}

async function checkStaged() {
  const files = git('diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z', '--', 'src/')
    .split('\0')
    .filter((file) => file.endsWith('.ts'));
  if (!files.length) return;

  // plugin:prettier/recommended reports formatting errors in the same lint pass.
  const { ESLint } = require('eslint');
  const eslint = new ESLint({ fix: false });
  const results = [];
  for (const filePath of files) {
    const source = git('cat-file', 'blob', ':' + filePath);
    results.push(...(await eslint.lintText(source, { filePath })));
  }

  if (results.some((result) => result.errorCount || result.warningCount)) {
    const formatter = await eslint.loadFormatter('stylish');
    console.error(formatter.format(results));
    process.exitCode = 1;
  }
}

checkStaged().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
