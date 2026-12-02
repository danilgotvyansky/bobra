import { describe, expect, it } from 'vitest';
import { parseConfig, type AppConfig, type WorkerDurableObjectBinding } from '../core/config';
import { generateWranglerConfig } from './generate-wrangler-config';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { dump } from 'js-yaml';
import { loadConfig, CONFIG_CONTENT_MAX_OUTPUT } from '../core/config';

function baseConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    cors: {
      origin: ['*'],
      allowMethods: ['GET'],
      allowHeaders: ['Content-Type'],
    },
    server: {
      name: 'test-app',
      version: '0.1.0',
      description: 'Test app',
    },
    db_engine: 'postgres',
    pgEdge: {
      enabled: false,
      locations: [],
    },
    workers: {
      'api-worker': {
        name: 'api-worker',
        handlers: ['api'],
      },
    },
    router: {
      name: 'router-worker',
      main: 'src/router.ts',
      routes: [
        {
          path: '/api/*',
          service: 'api-worker',
        },
      ],
    },
    ...overrides,
  };
}

describe('CONFIG_CONTENT transport', () => {
  const payload = Array.from({ length: 1800 }, (_, index) => createHash('sha256').update(String(index)).digest('hex')).join('');

  it.each(['worker', 'router'])('roundtrips large %s configs in ordered bounded chunks', async (type) => {
    const config = baseConfig({ server: { name: 'large', version: '1', description: payload } });
    const { vars } = generateWranglerConfig(config, type, 'api-worker');
    const count = Number(vars.CONFIG_CONTENT_PARTS);
    expect(count).toBeGreaterThan(10);
    expect(vars.CONFIG_CONTENT).toBeTruthy();
    for (let index = 1; index <= count; index++) {
      expect(Buffer.byteLength(String(vars[index === 1 ? 'CONFIG_CONTENT' : `CONFIG_CONTENT_${index}`]))).toBeLessThanOrEqual(5000);
    }
    expect((await loadConfig(vars)).server.description).toBe(payload);
    const reordered = Object.fromEntries(Object.entries(vars).reverse());
    expect((await loadConfig(reordered)).server.description).toBe(payload);
  });

  it('keys the cache on all chunks and validates before cache lookup', async () => {
    // Level zero keeps the prefix identical; only the tail and gzip checksum change.
    const stable = (tail: string) => gzipSync(`server: { name: test, version: '1', description: test }\n#${payload}\nvars: { tail: ${tail} }\n`, { level: 0 }).toString('base64');
    const bindings = (content: string): Record<string, string> => {
      const count = Math.ceil(content.length / 5000);
      return Object.fromEntries([['CONFIG_CONTENT_PARTS', String(count)], ...Array.from({ length: count }, (_, index) => [index ? `CONFIG_CONTENT_${index + 1}` : 'CONFIG_CONTENT', content.slice(index * 5000, (index + 1) * 5000)])]);
    };
    const a = bindings(stable('one'));
    const b = bindings(stable('two'));
    expect(a.CONFIG_CONTENT).toBe(b.CONFIG_CONTENT);
    expect((await loadConfig(a)).vars?.tail).toBe('one');
    expect((await loadConfig(b)).vars?.tail).toBe('two');
    delete b.CONFIG_CONTENT_2;
    await expect(loadConfig(b)).rejects.toThrow('CONFIG_CONTENT_2');
  });

  it('preserves single-binding gzip, plaintext, and default behavior', async () => {
    const config = baseConfig();
    const { vars } = generateWranglerConfig(config, 'worker', 'api-worker');
    expect(vars.CONFIG_CONTENT).toBe(gzipSync(dump(config)).toString('base64'));
    expect(vars.CONFIG_CONTENT_PARTS).toBeUndefined();
    expect((await loadConfig(vars)).server.name).toBe('test-app');
    expect((await loadConfig({ CONFIG_CONTENT: dump(config) })).server.name).toBe('test-app');
    expect(await loadConfig()).toBeDefined();
  });

  it.each([null, '', '1', '0', '-2', '2.0', '02', '65', '999999999999999', 2])('rejects malformed count %s', async count => {
    await expect(loadConfig({ CONFIG_CONTENT: 'H4sI', CONFIG_CONTENT_PARTS: count })).rejects.toThrow('CONFIG_CONTENT_PARTS');
  });

  it('rejects missing metadata, extra, invalid, oversized and truncated chunks', async () => {
    const { vars } = generateWranglerConfig(baseConfig({ server: { name: 'test', version: '1', description: payload } }), 'worker', 'api-worker');
    const missing = { ...vars };
    delete missing.CONFIG_CONTENT_PARTS;
    await expect(loadConfig(missing)).rejects.toThrow('CONFIG_CONTENT_PARTS');
    await expect(loadConfig({ ...vars, CONFIG_CONTENT_64: 'AAAA' })).rejects.toThrow('Unexpected');
    await expect(loadConfig({ ...vars, CONFIG_CONTENT_2: 42 })).rejects.toThrow('CONFIG_CONTENT_2');
    await expect(loadConfig({ ...vars, CONFIG_CONTENT: undefined })).rejects.toThrow('CONFIG_CONTENT');
    await expect(loadConfig({ ...vars, CONFIG_CONTENT_2: '' })).rejects.toThrow('CONFIG_CONTENT_2');
    await expect(loadConfig({ ...vars, CONFIG_CONTENT_2: '!'.repeat(5000) })).rejects.toThrow('CONFIG_CONTENT_2');
    await expect(loadConfig({ ...vars, CONFIG_CONTENT_2: 'A'.repeat(5001) })).rejects.toThrow('CONFIG_CONTENT_2');
    await expect(loadConfig({ ...vars, CONFIG_CONTENT_2: vars.CONFIG_CONTENT_3, CONFIG_CONTENT_3: vars.CONFIG_CONTENT_2 })).rejects.toThrow();
    const last = `CONFIG_CONTENT_${vars.CONFIG_CONTENT_PARTS}`;
    await expect(loadConfig({ ...vars, [last]: String(vars[last]).slice(0, -4) })).rejects.toThrow();
  });

  it.each(['worker', 'router'])('rejects reserved global and scoped vars for multipart %s', type => {
    for (const key of ['CONFIG_CONTENT', 'CONFIG_CONTENT_PARTS', 'CONFIG_CONTENT_2', 'CONFIG_CONTENT_64']) {
      const config = baseConfig({ server: { name: 'test', version: '1', description: payload }, vars: { [key]: 'collision' } });
      expect(() => generateWranglerConfig(config, type, 'api-worker')).toThrow('Reserved multipart');
      config.vars = {};
      if (type === 'router') config.router.vars = { [key]: 'collision' };
      else config.workers['api-worker'].vars = { [key]: 'collision' };
      expect(() => generateWranglerConfig(config, type, 'api-worker')).toThrow('Reserved multipart');
    }
  });

  it('bounds generated chunk count and decompressed runtime output', async () => {
    expect(() => generateWranglerConfig(baseConfig({ server: { name: 'test', version: '1', description: payload.repeat(8) } }), 'worker', 'api-worker')).toThrow('chunks');
    const yaml = `padding: ${'a'.repeat(CONFIG_CONTENT_MAX_OUTPUT)}`;
    await expect(loadConfig({ CONFIG_CONTENT: gzipSync(yaml).toString('base64') })).rejects.toThrow('Failed to decompress');
    expect(() => generateWranglerConfig(baseConfig({ server: { name: 'test', version: '1', description: yaml } }), 'worker', 'api-worker')).toThrow('output exceeds limit');
  });
});

describe('generateWranglerConfig Durable Objects', () => {
  function generate(bindings: WorkerDurableObjectBinding[]) {
    const config = baseConfig();
    config.workers['api-worker']!.durable_objects = bindings;
    return generateWranglerConfig(config, 'worker', 'api-worker');
  }

  it('preserves legacy migration output when storage is omitted', () => {
    expect(generate([{ binding: 'STATE', class_name: 'State' }]).migrations).toEqual([
      { tag: 'durable-objects-v1', new_classes: ['State'] },
    ]);
  });

  it('generates SQLite migrations from ordinary YAML configuration', () => {
    const config = parseConfig(`
server: { name: test, version: 1.0.0, description: test }
cors: { origin: ['*'], allowMethods: ['GET'], allowHeaders: [] }
workers:
  api-worker:
    name: api-worker
    handlers: [api]
    durable_objects:
      - binding: LIMITER
        class_name: Limiter
        storage: sqlite
        migration_tag: capacity-v1
router: { name: router, routes: [] }
`);
    const generated = generateWranglerConfig(config, 'worker', 'api-worker');
    expect(generated.durable_objects).toEqual({ bindings: [{ name: 'LIMITER', class_name: 'Limiter' }] });
    expect(generated.migrations).toEqual([{ tag: 'capacity-v1', new_sqlite_classes: ['Limiter'] }]);
  });

  it('groups mixed backends and deduplicates aliases without altering binding output', () => {
    const generated = generate([
      { binding: 'LEGACY', class_name: 'Legacy', storage: 'kv' },
      { binding: 'LIMITER', class_name: 'Limiter', storage: 'sqlite' },
      { binding: 'LIMITER_ALIAS', class_name: 'Limiter', storage: 'sqlite' },
      { binding: 'OTHER', class_name: 'Other', storage: 'sqlite', migration_tag: 'other-v2' },
    ]);
    expect(generated.durable_objects?.bindings).toHaveLength(4);
    expect(generated.migrations).toEqual([
      { tag: 'durable-objects-v1', new_classes: ['Legacy'], new_sqlite_classes: ['Limiter'] },
      { tag: 'other-v2', new_sqlite_classes: ['Other'] },
    ]);
  });

  it('does not migrate classes exported by another Worker', () => {
    const generated = generate([{ binding: 'REMOTE', class_name: 'Remote', script_name: 'owner-worker' }]);
    expect(generated.durable_objects?.bindings).toEqual([
      { name: 'REMOTE', class_name: 'Remote', script_name: 'owner-worker' },
    ]);
    expect(generated.migrations).toBeUndefined();
  });

  it('rejects conflicting aliases instead of choosing a backend or migration silently', () => {
    expect(() => generate([
      { binding: 'ONE', class_name: 'State', storage: 'sqlite' },
      { binding: 'TWO', class_name: 'State', storage: 'kv' },
    ])).toThrow('Conflicting Durable Object configuration');
    expect(() => generate([
      { binding: 'ONE', class_name: 'State', migration_tag: 'v1' },
      { binding: 'TWO', class_name: 'State', migration_tag: 'v2' },
    ])).toThrow('Conflicting Durable Object configuration');
  });

  it('rejects invalid generation settings supplied by untyped YAML', () => {
    expect(() => generate([
      { binding: 'STATE', class_name: 'State', storage: 'invalid' } as unknown as WorkerDurableObjectBinding,
    ])).toThrow('Invalid Durable Object storage');
    expect(() => generate([{ binding: 'STATE', class_name: 'State', migration_tag: ' ' }]))
      .toThrow('Invalid Durable Object migration_tag');
  });
});

describe('generateWranglerConfig placement', () => {
  it('applies global placement to generated workers', () => {
    const wranglerConfig = generateWranglerConfig(
      baseConfig({ placement: { mode: 'smart' } }),
      'worker',
      'api-worker'
    );

    expect(wranglerConfig.placement).toEqual({ mode: 'smart' });
  });

  it('allows worker placement to override global placement', () => {
    const wranglerConfig = generateWranglerConfig(
      baseConfig({
        placement: { mode: 'smart' },
        workers: {
          'api-worker': {
            name: 'api-worker',
            handlers: ['api'],
            placement: { mode: 'off' },
          },
        },
      }),
      'worker',
      'api-worker'
    );

    expect(wranglerConfig.placement).toEqual({ mode: 'off' });
  });

  it('allows router placement to override global placement', () => {
    const wranglerConfig = generateWranglerConfig(
      baseConfig({
        placement: { mode: 'smart' },
        router: {
          name: 'router-worker',
          main: 'src/router.ts',
          routes: [],
          placement: { mode: 'targeted', region: 'wnam' },
        },
      }),
      'router',
      'router-worker'
    );

    expect(wranglerConfig.placement).toEqual({ mode: 'targeted', region: 'wnam' });
  });

  it('passes through targeted host and hostname placement hints', () => {
    const hostConfig = generateWranglerConfig(
      baseConfig({ placement: { mode: 'targeted', host: 'db.internal.example' } }),
      'worker',
      'api-worker'
    );

    const hostnameConfig = generateWranglerConfig(
      baseConfig({ placement: { mode: 'targeted', hostname: 'api.example.com' } }),
      'worker',
      'api-worker'
    );

    expect(hostConfig.placement).toEqual({ mode: 'targeted', host: 'db.internal.example' });
    expect(hostnameConfig.placement).toEqual({ mode: 'targeted', hostname: 'api.example.com' });
  });
});

describe('generateWranglerConfig required secrets', () => {

  it('omits secrets when none are configured', () => {
    const generated = generateWranglerConfig(baseConfig(), 'worker', 'api-worker');

    expect(generated.secrets).toBeUndefined();
  });

  it('adds global and worker secrets in declaration order without duplicates', () => {
    const generated = generateWranglerConfig(
      baseConfig({
        secrets: { required: ['SHARED_SECRET', 'GLOBAL_SECRET'] },
        workers: {
          'api-worker': {
            name: 'api-worker',
            handlers: ['api'],
            secrets: { required: ['WORKER_SECRET', 'SHARED_SECRET'] },
          },
        },
      }),
      'worker',
      'api-worker'
    );

    expect(generated.secrets).toEqual({
      required: ['SHARED_SECRET', 'GLOBAL_SECRET', 'WORKER_SECRET'],
    });
  });

  it('uses router-scoped secrets for generated router configs', () => {
    const generated = generateWranglerConfig(
      baseConfig({
        secrets: { required: ['SHARED_SECRET'] },
        router: {
          name: 'router-worker',
          main: 'src/router.ts',
          routes: [],
          secrets: { required: ['ROUTER_SECRET'] },
        },
      }),
      'router',
      'router-worker'
    );

    expect(generated.secrets).toEqual({
      required: ['SHARED_SECRET', 'ROUTER_SECRET'],
    });
  });
});
