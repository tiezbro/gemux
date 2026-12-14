import { defineConfig } from 'vitest/config';

const [major, minor] = process.versions.node.split('.').map(Number);
const needsSqliteFlag = (major === 22 && minor < 13) || (major === 23 && minor < 4);

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    execArgv: needsSqliteFlag ? ['--experimental-sqlite'] : [],
  },
});
