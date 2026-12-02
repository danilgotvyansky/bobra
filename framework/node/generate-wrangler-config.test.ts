import { describe, expect, it } from 'vitest';
import { parseConfig, type AppConfig, type WorkerDurableObjectBinding } from '../core/config';
import { generateWranglerConfig } from './generate-wrangler-config';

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
