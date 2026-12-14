// A preview must not silently import production service-role credentials.
const { spawnSync } = require('node:child_process');
const { readPrivateConfig } = require('./private-config.cjs');

function previewEnv(directory) {
  const { url, key } = readPrivateConfig('preview.json', directory);
  if (new URL(url).protocol !== 'https:' || typeof key !== 'string' || !key.trim()) {
    throw Error('Invalid preview settings');
  }
  return {
    NODE_ENV: 'development',
    PORT: '8080',
    NEXT_PUBLIC_SUPABASE_URL: url,
    SUPABASE_SERVICE_ROLE_KEY: key,
    READ_ONLY_PREVIEW: 'true',
    RUNTIME_ENV: 'prodpreview',
    REENGAGEMENT_ENABLED: 'false',
    ENABLE_GROUP_TASK: 'false',
    FEISHU_OPS_REPORT_ENABLED: 'false',
    FEISHU_ALERT_ALLOW_NON_PROD: 'false',
  };
}

if (require.main === module) {
  try {
    const env = { ...process.env, ...previewEnv() };
    const result = spawnSync('pnpm', ['exec', 'nest', 'start'], { env, stdio: 'inherit' });
    if (result.error) console.error('Cannot start pnpm for the preview.');
    process.exitCode = result.status ?? 1;
  } catch {
    console.error(
      'Preview disabled. Check ~/.config/cake-agent-runtime/preview.json and workspace permissions.',
    );
    process.exitCode = 1;
  }
}

module.exports = { previewEnv };
