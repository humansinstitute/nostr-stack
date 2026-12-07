import { describe, expect, test } from 'bun:test';
import { consoleAddressLine } from '../src/console-address';

function withCredentials(href: string, username: string, password: string) {
  const url = new URL(href);
  url.username = username;
  url.password = password;
  return url.href;
}

describe('startup console address', () => {
  test('uses the configured public origin', () => {
    expect(consoleAddressLine('http://127.0.0.1:3100', 3100)).toBe('[nstack] console: http://127.0.0.1:3100/ui');
    expect(consoleAddressLine('https://tower.example.com/', 3100)).toBe('[nstack] console: https://tower.example.com/ui');
  });

  test('never prints credentials, paths or a bind-all host', () => {
    const line = consoleAddressLine(withCredentials('https://tower.example.com/base?token=abc', 'operator', 'hunter2'), 3100);
    expect(line).toBe('[nstack] console: https://tower.example.com/ui');
    for (const value of ['', '   ', 'not a url', 'ftp://tower.example.com', 'http://0.0.0.0:3100', 'http://[::]:3100', 'https://[::]']) {
      const fallback = consoleAddressLine(value, 4123);
      expect(fallback).toContain('/ui');
      expect(fallback).toContain('port 4123');
      expect(fallback).toContain('SUPERBASED_DIRECT_HTTPS_URL');
      expect(fallback).not.toMatch(/0\.0\.0\.0|\[::\]|localhost|127\.0\.0\.1/);
    }
  });

  test('direct startup prints it after the listening line', async () => {
    const source = await Bun.file(new URL('../src/index.ts', import.meta.url)).text();
    expect(source).toContain("console.log(`[nstack] listening on :${config.port}`);\nconsole.log(consoleAddressLine(config.directHttpsUrl, config.port));");
  });
});
