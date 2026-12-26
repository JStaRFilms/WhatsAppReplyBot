import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { makeOwnerConfig, ownerConfigPath } from './owner-auth.ts';

const [, , emailFile, passwordFile, ...extra] = process.argv;
if (!emailFile || !passwordFile || extra.length) {
  console.error('Usage: pnpm exec tsx services/backend/src/configure-owner.ts <emailFile> <passwordFile>');
  process.exitCode = 1;
} else {
  try {
    const email = readFileSync(emailFile, 'utf8');
    // Remove the file's line ending without stripping spaces from the password.
    const password = readFileSync(passwordFile, 'utf8').replace(/\r?\n$/, '');
    const config = await makeOwnerConfig(email, password);
    mkdirSync(new URL('.', ownerConfigPath), { recursive: true, mode: 0o700 });
    writeFileSync(ownerConfigPath, JSON.stringify(config) + '\n', { flag: 'wx', mode: 0o600 });
    console.info('Created .runtime/public-owner.json. Restart the backend to enable public login.');
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') {
      console.error('.runtime/public-owner.json already exists. It was not overwritten.');
    } else {
      console.error('Could not configure the owner. Check the input files, email, and password length (15 to 1024 characters).');
    }
    process.exitCode = 1;
  }
}
