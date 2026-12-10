import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PASSWORD, startFakeDashboards, type FakeDashboards } from './fake-dashboards.ts';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

let fake: FakeDashboards;
let dir: string;
let configPath: string;

before(async () => {
  fake = await startFakeDashboards();
  fake.docs = [{ _id: 'a', _source: { '@timestamp': '2026-11-25T10:00:00Z' } }];

  dir = mkdtempSync(join(tmpdir(), 'osd-mcp-test-'));
  configPath = join(dir, 'config.toml');
  writeFileSync(
    configPath,
    `[[source]]\nname = "dev"\nurl = "${fake.url}"\nuser = "reader"\npassword_env = "PW"\n`,
  );
});

after(async () => {
  rmSync(dir, { recursive: true, force: true });
  await fake.close();
});

type Result = { code: number; stdout: string; stderr: string };

function run(args: string[], env: NodeJS.ProcessEnv = {}): Promise<Result> {
  return new Promise((resolve) => {
    const options = { env: { ...process.env, OSD_MCP_CONFIG: '', ...env } };

    execFile(process.execPath, [CLI, ...args], options, (error, stdout, stderr) => {
      const code = typeof error?.code === 'number' ? error.code : 0;
      resolve({ code, stdout, stderr });
    });
  });
}

test('--version prints the package version', async () => {
  const result = await run(['--version']);

  assert.equal(result.stdout.trim(), version);
  assert.equal(result.code, 0);
});

test('--help prints the usage', async () => {
  const result = await run(['--help']);

  assert.match(result.stdout, /Usage: mcp-opensearch-dashboards/);
  assert.equal(result.code, 0);
});

test('an unknown option exits with 2 and shows the usage', async () => {
  const result = await run(['--bogus']);

  assert.equal(result.code, 2);
  assert.match(result.stderr, /Unknown option '--bogus'/);
  assert.match(result.stderr, /Usage: mcp-opensearch-dashboards/);
});

test('a missing config file exits with 2 and names the file', async () => {
  const missing = join(dir, 'nope.toml');
  const result = await run(['--config', missing]);

  assert.equal(result.code, 2);
  assert.ok(result.stderr.includes(`cannot read ${missing}`));
  assert.equal(result.stdout, '', 'stdout stays clean for the MCP protocol');
});

test('--check logs in, lists the index patterns and tries a search', async () => {
  const result = await run(['--config', configPath, '--check'], { PW: PASSWORD });

  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /dev: 2 index pattern\(s\): app-\*, logs-\*/);
  assert.match(result.stderr, /dev: search works, 1 line\(s\) in app-\*/);
});

test('--check fails when the search is forbidden although the login works', async () => {
  fake.forbidSearch = true;
  const result = await run(['--config', configPath, '--check'], { PW: PASSWORD });
  fake.forbidSearch = false;

  assert.equal(result.code, 1);
  assert.match(result.stderr, /index pattern\(s\)/);
  assert.match(result.stderr, /✘ dev: Search failed: HTTP 403/);
});

test('--check exits with 1 on a wrong password', async () => {
  const result = await run(['--config', configPath, '--check'], { PW: 'wrong' });

  assert.equal(result.code, 1);
  assert.match(result.stderr, /✘ dev: Source 'dev': wrong user name or password/);
});

test('a plain http source on another host gets a warning, a local one does not', async () => {
  const remotePath = join(dir, 'remote.toml');
  writeFileSync(
    remotePath,
    '[[source]]\nname = "far"\nurl = "http://dashboards.invalid"\nuser = "u"\npassword_env = "PW"\n',
  );

  const remote = await run(['--config', remotePath, '--check'], { PW: PASSWORD });
  assert.match(remote.stderr, /warning: source 'far' uses http/);

  const local = await run(['--config', configPath, '--check'], { PW: PASSWORD });
  assert.doesNotMatch(local.stderr, /warning/);
});

test('two sources with one account get a warning when their tenants differ', async () => {
  const source = (name: string, tenant: string, user = 'reader') =>
    `[[source]]\nname = "${name}"\nurl = "${fake.url}"\nuser = "${user}"\n` +
    `password_env = "PW"\ntenant = "${tenant}"\n`;

  const path = join(dir, 'tenants.toml');
  writeFileSync(path, source('shared', 'global') + source('own', 'private'));

  const result = await run(['--config', path, '--check'], { PW: PASSWORD });
  assert.match(
    result.stderr,
    /warning: sources 'shared' and 'own' use the account 'reader' with different tenants/,
  );

  // The same tenant, or another tenant with another account.
  for (const other of [source('other', 'global'), source('other', 'private', 'someone')]) {
    writeFileSync(path, source('shared', 'global') + other);

    const quiet = await run(['--config', path, '--check'], { PW: PASSWORD });
    assert.doesNotMatch(quiet.stderr, /warning/);
  }
});

test('--help says what --check does', async () => {
  const result = await run(['--help']);

  assert.match(result.stdout, /--check .*index patterns, run one search/);
});

test('OSD_MCP_* variables are enough, no config file needed', async () => {
  const env = {
    OSD_MCP_SOURCES: `dev=${fake.url}, prod=${fake.url}/`,
    OSD_MCP_USER: 'reader',
    OSD_MCP_PASSWORD: PASSWORD,
  };
  const result = await run(['--check'], { ...env, XDG_CONFIG_HOME: dir });

  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /dev: search works/);
  assert.match(result.stderr, /prod: search works/);
});

test('a missing password variable stops the start instead of the first tool call', async () => {
  const env = { OSD_MCP_SOURCES: fake.url, OSD_MCP_USER: 'reader', OSD_MCP_PASSWORD: '' };
  const result = await run(['--check'], env);

  assert.equal(result.code, 2);
  assert.match(result.stderr, /OSD_MCP_PASSWORD is not set/);
});

test('OSD_MCP_CONFIG next to OSD_MCP_SOURCES is ignored with a warning', async () => {
  const env = {
    OSD_MCP_SOURCES: fake.url,
    OSD_MCP_USER: 'reader',
    OSD_MCP_PASSWORD: PASSWORD,
    OSD_MCP_CONFIG: join(dir, 'unused.toml'),
  };
  const result = await run(['--check'], env);

  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /OSD_MCP_CONFIG is ignored because OSD_MCP_SOURCES is set/);
});

test('with neither variables nor a file, the error says how to configure', async () => {
  const result = await run(['--check'], { XDG_CONFIG_HOME: join(dir, 'empty') });

  assert.equal(result.code, 2);
  assert.match(result.stderr, /Set OSD_MCP_SOURCES, OSD_MCP_USER and OSD_MCP_PASSWORD/);
});

test('a broken config file is reported as broken, without advice to create it', async () => {
  const brokenPath = join(dir, 'broken.toml');
  writeFileSync(brokenPath, '[[source]]\nname = "dev"\n');

  const result = await run(['--check'], { OSD_MCP_CONFIG: brokenPath });

  assert.equal(result.code, 2);
  assert.match(result.stderr, /source #1\.url/);
  assert.doesNotMatch(result.stderr, /No configuration found/);
});

test('the config path falls back to OSD_MCP_CONFIG', async () => {
  const result = await run(['--check'], { PW: PASSWORD, OSD_MCP_CONFIG: configPath });

  assert.equal(result.code, 0, result.stderr);
});
