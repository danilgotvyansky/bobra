#!/usr/bin/env tsx

/**
 * Generate wrangler.jsonc from config.yml for generic Bobra worker
 * 
 * This script reads a YAML configuration file and generates a wrangler.jsonc
 * file with the appropriate environment variables and settings.
 * 
 * Usage:
 *   npx tsx scripts/generate-wrangler-config.ts [config-file] [output-file] [worker-type] [worker-name]
 */
import * as fs from 'fs';
import { load, dump } from 'js-yaml';
import * as path from 'path';
import * as crypto from 'crypto';
import {
  type AppConfig,
  type WorkerPlacementConfig,
  serviceToBindingName,
  getDatabaseBinding,
  getWorkerQueueBindings,
  getWorkerDbEngine,
  flattenHyperdriveConfigs,
  getWorkerMetricsConfig,
  CONFIG_CONTENT_CHUNK_SIZE,
  CONFIG_CONTENT_MAX_PARTS,
  CONFIG_CONTENT_MAX_OUTPUT,
} from '../core/config.js';
import { JSONValue } from 'hono/utils/types';
import { gzipSync } from 'zlib';

export type { AppConfig } from '../core/config.js';

export interface WranglerConfig {
  name: string;
  main: string;
  compatibility_date: string;
  compatibility_flags?: string[];
  assets?: {
    directory?: string;
    binding?: string;
    include?: string[];
    exclude?: string[];
    run_worker_first?: boolean | string[];
    html_handling?: 'auto-trailing-slash' | 'force-trailing-slash' | 'drop-trailing-slash' | 'none';
    not_found_handling?: 'single-page-application' | '404-page' | 'none';
  };
  dev?: {
    port: number;
    ip: string;
    inspector_port?: number;
  };
  vars: {
    CONFIG_CONTENT?: string;
    DB_ENGINE: string;
    [key: string]: string | number | boolean | JSONValue | undefined;
  };
  secrets?: {
    required: string[];
  };
  migrations?: Array<{
    tag: string;
    new_classes?: string[];
    new_sqlite_classes?: string[];
    renamed_classes?: Array<{ from: string; to: string }>;
    deleted_classes?: string[];
  }>;
  durable_objects?: {
    bindings: Array<{
      name: string;
      class_name: string;
      script_name?: string;
    }>;
  };
  services?: Array<{
    binding: string;
    service: string;
  }>;
  hyperdrive?: Array<{
    binding: string;
    id: string;
    localConnectionString: string;
  }>;
  d1_databases?: Array<{
    binding: string;
    database_name: string;
    database_id: string;
    migrations_dir?: string;
  }>;
  queues?: {
    producers?: Array<{
      binding: string;
      queue: string;
    }>;
    consumers?: Array<{
      queue: string;
      max_batch_size?: number;
      max_batch_timeout?: number;
      max_retries?: number;
      dead_letter_queue?: string;
      max_concurrency?: number;
      retry_delay?: number;
    }>;
  };
  triggers?: {
    crons?: string[];
  };
  kv_namespaces?: Array<{
    binding: string;
    id?: string;
    preview_id?: string;
  }>;
  routes?: Array<{
    pattern: string;
    custom_domain?: boolean;
    zone_id?: string;
    zone_name?: string;
  }>;
  placement?: WorkerPlacementConfig;
  workers_dev?: boolean;
  observability?: {
    logs?: {
      enabled?: boolean;
    };
  };
  // observability?: {
  //   traces?: {
  //     enabled?: boolean;
  //     destinations?: string[];
  //   };
  //   logs?: {
  //     enabled?: boolean;
  //     destinations?: string[];
  //   };
  // };
}

export interface WranglerConfigExtensionContext<
  TConfig extends AppConfig = AppConfig,
  TWranglerConfig extends WranglerConfig = WranglerConfig,
> {
  config: TConfig;
  workerType: string;
  workerName: string;
  wranglerConfig: TWranglerConfig;
}

export interface WranglerConfigWriteContext<
  TConfig extends AppConfig = AppConfig,
  TWranglerConfig extends WranglerConfig = WranglerConfig,
> extends WranglerConfigExtensionContext<TConfig, TWranglerConfig> {
  configFile: string;
  outputFile: string;
  outputDir: string;
  outputContent: string;
}

export interface WranglerConfigGeneratorExtension<
  TConfig extends AppConfig = AppConfig,
  TWranglerConfig extends WranglerConfig = WranglerConfig,
> {
  validateConfig?: (config: TConfig) => void;
  extendWranglerConfig?: (
    context: WranglerConfigExtensionContext<TConfig, TWranglerConfig>
  ) => TWranglerConfig | void;
  serializeOutput?: (wranglerConfig: TWranglerConfig) => string;
  onBeforeWrite?: (context: WranglerConfigWriteContext<TConfig, TWranglerConfig>) => void;
  onAfterWrite?: (context: WranglerConfigWriteContext<TConfig, TWranglerConfig>) => void;
}

export interface GenerateWranglerMainOptions<
  TConfig extends AppConfig = AppConfig,
  TWranglerConfig extends WranglerConfig = WranglerConfig,
> {
  args?: string[];
  extension?: WranglerConfigGeneratorExtension<TConfig, TWranglerConfig>;
}

export function defineWranglerConfigExtension<
  TConfig extends AppConfig = AppConfig,
  TWranglerConfig extends WranglerConfig = WranglerConfig,
>(
  extension: WranglerConfigGeneratorExtension<TConfig, TWranglerConfig>
): WranglerConfigGeneratorExtension<TConfig, TWranglerConfig> {
  return extension;
}

function normalizePathValue(p?: string): string {
  let v = p || '/';
  if (!v.startsWith('/')) v = '/' + v;
  if (v.length > 1) v = v.replace(/\/+$/, '');
  return v;
}

function getPlacementConfig(
  config: AppConfig,
  workerType: string,
  workerName: string
): WorkerPlacementConfig | undefined {
  if (workerType === 'router') {
    return config.router?.placement ?? config.placement;
  }

  return config.workers?.[workerName]?.placement ?? config.placement;
}

function getRequiredSecrets(
  config: AppConfig,
  workerType: string,
  workerName: string
): string[] {
  const scopedSecrets = workerType === 'router'
    ? config.router?.secrets?.required
    : config.workers?.[workerName]?.secrets?.required;

  return Array.from(new Set([
    ...(config.secrets?.required ?? []),
    ...(scopedSecrets ?? []),
  ]));
}

function createConfigContentVars(config: AppConfig, workerType: string, workerName: string): Record<string, string> {
  const yaml = dump(config);
  if (Buffer.byteLength(yaml) > CONFIG_CONTENT_MAX_OUTPUT) {
    throw new Error('CONFIG_CONTENT decompressed output exceeds limit');
  }
  const content = gzipSync(yaml).toString('base64');
  if (content.length <= CONFIG_CONTENT_CHUNK_SIZE) return { CONFIG_CONTENT: content };
  const count = Math.ceil(content.length / CONFIG_CONTENT_CHUNK_SIZE);
  if (count > CONFIG_CONTENT_MAX_PARTS) {
    throw new Error(`CONFIG_CONTENT exceeds ${CONFIG_CONTENT_MAX_PARTS} chunks`);
  }
  const scopedVars = workerType === 'router' ? config.router?.vars : config.workers?.[workerName]?.vars;
  for (const vars of [config.vars, scopedVars]) {
    for (const key of Object.keys(vars ?? {})) {
      if (/^CONFIG_CONTENT(?:_PARTS|_\d+)?$/.test(key)) {
        throw new Error(`Reserved multipart CONFIG_CONTENT variable: ${key}`);
      }
    }
  }
  const vars: Record<string, string> = { CONFIG_CONTENT_PARTS: String(count) };
  for (let index = 1; index <= count; index++) {
    vars[index === 1 ? 'CONFIG_CONTENT' : `CONFIG_CONTENT_${index}`] = content.slice((index - 1) * CONFIG_CONTENT_CHUNK_SIZE, index * CONFIG_CONTENT_CHUNK_SIZE);
  }
  return vars;
}

export function generateWranglerConfig<
  TConfig extends AppConfig = AppConfig,
  TWranglerConfig extends WranglerConfig = WranglerConfig,
>(
  config: TConfig,
  workerType: string,
  workerName: string,
  extension?: WranglerConfigGeneratorExtension<TConfig, TWranglerConfig>
): TWranglerConfig {
  const configContentVars = createConfigContentVars(config, workerType, workerName);

  let wranglerConfig: WranglerConfig;

  if (workerType === 'router') {
    const routerConfig = config.router;
    wranglerConfig = {
      name: routerConfig?.name || "example-app-router-worker",
      main: routerConfig?.main || "src/index.ts",
      compatibility_date: "2025-02-14",
      compatibility_flags: ["nodejs_compat"],
      vars: {
        ...configContentVars,
        WORKER_NAME: routerConfig?.name || "example-app-router-worker",
        DB_ENGINE: config.db_engine,
        PGEDGE_ENABLED: config.pgEdge?.enabled ?? false,
        PGEDGE_LOCATIONS: JSON.stringify(config.pgEdge?.locations || []),
        ...(config.deployment_context && { DEPLOYMENT_CONTEXT: config.deployment_context }),
        ...config.vars,
        ...routerConfig?.vars,
        PGEDGE_FAILOVER_ENABLED: config.pgEdge?.connection_fallback ?? true
      },
      // observability: {
      //   ...(routerObservability?.traces ? {
      //     traces: {
      //       enabled: routerObservability?.traces?.enabled || false,
      //       ...(Array.isArray(routerObservability?.traces?.destinations)
      //         ? { destinations: routerObservability.traces.destinations }
      //         : {}),
      //     },
      //   } : {}),
      //   logs: {
      //     enabled: routerObservability?.logs?.enabled || false,
      //     ...(Array.isArray(routerObservability?.logs?.destinations)
      //       ? { destinations: routerObservability.logs.destinations }
      //       : {}),
      //   }
      observability: {
        logs: {
          enabled: routerConfig?.observability?.logs?.enabled || false
        }
      }
    };

    const assetsDirectory: string | undefined = routerConfig?.assets?.directory || 'public';
    let runWorkerFirstConfig: boolean | string[] | undefined = routerConfig?.assets?.run_worker_first;

    const patterns = new Set<string>();

    if (Array.isArray(runWorkerFirstConfig)) {
      runWorkerFirstConfig.forEach(p => patterns.add(p));
    }

    if (runWorkerFirstConfig !== true && runWorkerFirstConfig !== false) {
      if (Array.isArray(routerConfig?.routes)) {
        for (const r of routerConfig.routes) {
          if (!r?.path || typeof r.path !== 'string') continue;
          const raw = r.path.trim();
          if (!raw.startsWith('/')) continue;
          const noStar = raw.replace(/\*+.*/, '');
          const segs = noStar.split('/').filter(Boolean);
          if (segs.length === 0) continue;
          const base = '/' + segs[0];
          patterns.add(`${base}/*`);
        }
      }
      const routerBase = normalizePathValue(routerConfig?.base_path);
      const routerPrefix = routerBase === '/' ? '' : routerBase;
      patterns.add(`${routerPrefix}/router/*`);
    }

    let runWorkerFirst: boolean | string[] | undefined;
    if (typeof runWorkerFirstConfig === 'boolean') {
      runWorkerFirst = runWorkerFirstConfig;
    } else {
      runWorkerFirst = Array.from(patterns);
    }
    const notFoundHandling: 'single-page-application' | '404-page' | 'none' | undefined = routerConfig?.assets?.not_found_handling || 'single-page-application';
    const htmlHandling: 'auto-trailing-slash' | 'force-trailing-slash' | 'drop-trailing-slash' | 'none' | undefined = routerConfig?.assets?.html_handling;
    wranglerConfig.assets = {
      directory: assetsDirectory,
      binding: 'ASSETS',
      run_worker_first: runWorkerFirst,
      not_found_handling: notFoundHandling,
      ...(htmlHandling ? { html_handling: htmlHandling } : {})
    };

    if (routerConfig?.port) {
      wranglerConfig.dev = {
        port: routerConfig.port,
        ip: "localhost"
      };
      if (routerConfig.inspector_port !== undefined && routerConfig.inspector_port !== null) {
        wranglerConfig.dev.inspector_port = routerConfig.inspector_port;
      }
    }

    if (routerConfig?.routes) {
      const services = new Set<string>();
      routerConfig.routes.forEach(route => services.add(route.service));

      wranglerConfig.services = Array.from(services).map(service => ({
        binding: serviceToBindingName(service),
        service: service
      }));
    }

    if (routerConfig?.services) {
      const additionalServices = routerConfig.services.filter(service => !service.external_url);
      if (additionalServices.length > 0) {
        if (!wranglerConfig.services) {
          wranglerConfig.services = [];
        }
        wranglerConfig.services.push(...additionalServices.map(service => ({
          binding: service.binding,
          service: service.service
        })));
      }
    }

    if (routerConfig?.kv_namespaces?.length) {
      wranglerConfig.kv_namespaces = routerConfig.kv_namespaces;
    }

    if (routerConfig?.cf_routes) {
      wranglerConfig.routes = routerConfig.cf_routes;
      wranglerConfig.workers_dev = false;
    }
  } else {
    // Worker configuration
    const workerConfig = config.workers?.[workerName];
    wranglerConfig = {
      name: workerConfig?.name || workerName,
      main: workerConfig?.main || "src/index.ts",
      compatibility_date: "2025-02-14",
      compatibility_flags: ["nodejs_compat"],
      vars: {
        ...configContentVars,
        WORKER_NAME: workerName,
        DB_ENGINE: getWorkerDbEngine(config, workerName),
        PGEDGE_ENABLED: config.pgEdge?.enabled ?? false,
        PGEDGE_LOCATIONS: JSON.stringify(config.pgEdge?.locations || []),
        ...(config.deployment_context && { DEPLOYMENT_CONTEXT: config.deployment_context }),
        ...config.vars,
        ...workerConfig?.vars,
        PGEDGE_FAILOVER_ENABLED: config.pgEdge?.connection_fallback ?? true
      },
      // observability: {
      //   ...(workerObservability?.traces ? {
      //     traces: {
      //       enabled: workerObservability?.traces?.enabled || false,
      //       ...(Array.isArray(workerObservability?.traces?.destinations)
      //         ? { destinations: workerObservability.traces.destinations }
      //         : {}),
      //     },
      //   } : {}),
      //   logs: {
      //     enabled: workerObservability?.logs?.enabled || false,
      //     ...(Array.isArray(workerObservability?.logs?.destinations)
      //       ? { destinations: workerObservability.logs.destinations }
      //       : {}),
      //   }
      // }
      observability: {
        logs: {
          enabled: workerConfig?.observability?.logs?.enabled || false
        }
      }
    };

    if (workerConfig?.port) {
      wranglerConfig.dev = {
        port: workerConfig.port,
        ip: "localhost"
      };
      if (workerConfig.inspector_port !== undefined && workerConfig.inspector_port !== null) {
        wranglerConfig.dev.inspector_port = workerConfig.inspector_port;
      }
    }

    if (workerConfig?.assets) {
      const assetsDirectory: string | undefined = workerConfig.assets.directory || 'public';
      let runWorkerFirstConfig: boolean | string[] | undefined = workerConfig.assets.run_worker_first;

      const patterns = new Set<string>();
      if (Array.isArray(runWorkerFirstConfig)) {
        runWorkerFirstConfig.forEach(p => patterns.add(p));
      }

      let runWorkerFirst: boolean | string[] | undefined;
      if (typeof runWorkerFirstConfig === 'boolean') {
        runWorkerFirst = runWorkerFirstConfig;
      } else if (patterns.size > 0) {
        runWorkerFirst = Array.from(patterns);
      }

      const notFoundHandling: 'single-page-application' | '404-page' | 'none' | undefined = workerConfig.assets.not_found_handling || 'single-page-application';
      const htmlHandling: 'auto-trailing-slash' | 'force-trailing-slash' | 'drop-trailing-slash' | 'none' | undefined = workerConfig.assets.html_handling;

      wranglerConfig.assets = {
        directory: assetsDirectory,
        binding: 'ASSETS',
        run_worker_first: runWorkerFirst,
        not_found_handling: notFoundHandling,
        ...(htmlHandling ? { html_handling: htmlHandling } : {})
      };
    }

    if (workerConfig?.database) {
      try {
        const dbBinding = getDatabaseBinding(config, workerName);
        if (dbBinding.type === 'hyperdrive') {
          const flatHyperdriveConfigs = flattenHyperdriveConfigs(dbBinding.config);
          wranglerConfig.hyperdrive = flatHyperdriveConfigs.map((hdConfig) => ({
            binding: hdConfig.binding,
            id: hdConfig.id,
            localConnectionString: hdConfig.localConnectionString
          }));
        } else if (dbBinding.type === 'd1') {
          wranglerConfig.d1_databases = [{
            binding: dbBinding.config.binding,
            database_name: dbBinding.config.database_name,
            database_id: dbBinding.config.database_id,
            migrations_dir: dbBinding.config.migrations_dir
          }];
        }
      } catch (error) {
        console.warn(`Warning: Could not configure database binding for ${workerName}:`, error instanceof Error ? error.message : error);
      }
    }

    if (workerConfig?.services) {
      const directServices = workerConfig.services.filter((service) => !service.external_url);
      if (directServices.length > 0) wranglerConfig.services = directServices;
    }

    if (workerConfig?.handlers.includes('observability') && getWorkerMetricsConfig(config, workerName).enabled) {
      const providerBindings = Object.entries(config.workers)
        .filter(([providerName, provider]) => providerName !== workerName && getWorkerMetricsConfig(config, providerName).enabled)
        .map(([providerName, provider]) => ({ binding: serviceToBindingName(providerName), service: provider.name || providerName }));
      if (providerBindings.length > 0) {
        wranglerConfig.services ??= [];
        for (const provider of providerBindings) if (!wranglerConfig.services.some((service) => service.binding === provider.binding)) wranglerConfig.services.push(provider);
      }
    }

    if (workerConfig?.kv_namespaces?.length) {
      wranglerConfig.kv_namespaces = workerConfig.kv_namespaces;
    }

    if (workerConfig?.durable_objects?.length) {
      wranglerConfig.durable_objects = {
        bindings: workerConfig.durable_objects.map((dob) => ({
          name: dob.binding,
          class_name: dob.class_name,
          ...(dob.script_name ? { script_name: dob.script_name } : {})
        }))
      };

      const classes = new Map<string, { storage: 'kv' | 'sqlite'; tag: string }>();
      for (const binding of workerConfig.durable_objects) {
        // Classes owned by another Worker are bound here, not migrated here.
        if (binding.script_name) continue;
        const storage = binding.storage ?? 'kv';
        const tag = binding.migration_tag ?? 'durable-objects-v1';
        if (storage !== 'kv' && storage !== 'sqlite') {
          throw new Error(`Invalid Durable Object storage for ${binding.class_name}: expected kv or sqlite`);
        }
        if (typeof tag !== 'string' || !tag.trim()) {
          throw new Error(`Invalid Durable Object migration_tag for ${binding.class_name}`);
        }
        const existing = classes.get(binding.class_name);
        if (existing && (existing.storage !== storage || existing.tag !== tag)) {
          throw new Error(`Conflicting Durable Object configuration for ${binding.class_name}`);
        }
        if (existing) continue;
        classes.set(binding.class_name, { storage, tag });
        wranglerConfig.migrations ??= [];
        let migration = wranglerConfig.migrations.find((item) => item.tag === tag);
        if (!migration) {
          migration = { tag };
          wranglerConfig.migrations.push(migration);
        }
        const key = storage === 'sqlite' ? 'new_sqlite_classes' : 'new_classes';
        (migration[key] ??= []).push(binding.class_name);
      }
    }

    const metricsConfig = getWorkerMetricsConfig(config, workerName);
    if (metricsConfig.enabled && metricsConfig.cache.enabled) {
      const className = workerConfig?.handlers.includes('observability') ? 'BobraMetricsCoordinator' : 'BobraMetricsCache';
      const binding = workerConfig?.handlers.includes('observability') ? 'BOBRA_METRICS_COORDINATOR' : 'BOBRA_METRICS_CACHE';
      wranglerConfig.durable_objects ??= { bindings: [] };
      if (!wranglerConfig.durable_objects.bindings.some((item) => item.name === binding)) wranglerConfig.durable_objects.bindings.push({ name: binding, class_name: className });
      wranglerConfig.migrations ??= [];
      const migration = wranglerConfig.migrations.find((item) => item.tag === 'bobra-metrics-v1') || { tag: 'bobra-metrics-v1', new_sqlite_classes: [] };
      if (!wranglerConfig.migrations.includes(migration)) wranglerConfig.migrations.push(migration);
      const sqliteClasses = migration.new_sqlite_classes ??= [];
      if (!sqliteClasses.includes(className)) sqliteClasses.push(className);
    }

    const queueBindings = getWorkerQueueBindings(config, workerName);
    if (queueBindings.producers.length > 0 || queueBindings.consumers.length > 0) {
      wranglerConfig.queues = {};

      if (queueBindings.producers.length > 0) {
        wranglerConfig.queues.producers = queueBindings.producers;
      }

      if (queueBindings.consumers.length > 0) {
        wranglerConfig.queues.consumers = queueBindings.consumers;
      }
    }

    // Add cron triggers if specified
    if (workerConfig?.triggers?.crons && workerConfig.triggers.crons.length > 0) {
      wranglerConfig.triggers = { crons: workerConfig.triggers.crons };
    }

    if (workerConfig?.cf_routes) {
      wranglerConfig.routes = workerConfig.cf_routes;
      wranglerConfig.workers_dev = false;
    } else {
      wranglerConfig.workers_dev = false;
    }
  }

  const placement = getPlacementConfig(config, workerType, workerName);
  if (placement) {
    wranglerConfig.placement = placement;
  }

  const requiredSecrets = getRequiredSecrets(config, workerType, workerName);
  if (requiredSecrets.length > 0) {
    wranglerConfig.secrets = { required: requiredSecrets };
  }

  const baseWranglerConfig = wranglerConfig as TWranglerConfig;
  const extendedWranglerConfig = extension?.extendWranglerConfig?.({
    config,
    workerType,
    workerName,
    wranglerConfig: baseWranglerConfig,
  });

  return extendedWranglerConfig || baseWranglerConfig;
}

function copyDevVarsToWorker(workerDir: string, repoRoot: string) {
  const sourceDevVars = path.join(repoRoot, '.dev.vars');
  const targetDevVars = path.join(workerDir, '.dev.vars');

  if (fs.existsSync(sourceDevVars)) {
    try {
      fs.copyFileSync(sourceDevVars, targetDevVars);
      console.log(`   ✓ Copied .dev.vars to ${path.relative(repoRoot, workerDir)}`);
    } catch (error) {
      console.warn(`   ⚠ Failed to copy .dev.vars to ${path.relative(repoRoot, workerDir)}:`, error instanceof Error ? error.message : error);
    }
  }
}

function generateHash(content: string): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function getStoredHash(outputDir: string): string | null {
  const hashFile = path.join(outputDir, '.config', 'config-hash');
  if (fs.existsSync(hashFile)) {
    try {
      return fs.readFileSync(hashFile, 'utf8').trim();
    } catch {
      return null;
    }
  }
  return null;
}

function storeHash(outputDir: string, hash: string): void {
  const configDir = path.join(outputDir, '.config');
  const hashFile = path.join(configDir, 'config-hash');

  try {
    if (!fs.existsSync(configDir)) {
      fs.mkdirSync(configDir, { recursive: true });
    }
    fs.writeFileSync(hashFile, hash, 'utf8');
  } catch (error) {
    console.warn(`   ⚠ Failed to store config hash:`, error instanceof Error ? error.message : error);
  }
}

export function main<
  TConfig extends AppConfig = AppConfig,
  TWranglerConfig extends WranglerConfig = WranglerConfig,
>(
  options: GenerateWranglerMainOptions<TConfig, TWranglerConfig> = {}
) {
  const args = options.args ?? (typeof process !== 'undefined' ? process.argv.slice(2) : []);
  const configFile = args[0] || process.env.CONFIG_PATH || 'config.yml';
  const outputFile = args[1] || 'wrangler.jsonc';
  const workerType = args[2] || 'worker';
  const workerName = args[3] || 'default-worker';

  if (!fs.existsSync(configFile)) {
    console.error(`❌ Config file not found: ${configFile}`);
    console.log(`💡 Create a config.yml file in the project root`);
    if (typeof process !== 'undefined') process.exit(1);
    return;
  }

  const repoRoot = path.dirname(path.resolve(configFile));

  try {
    const yamlContent = fs.readFileSync(configFile, 'utf8');
    const config = load(yamlContent) as TConfig;

    if (!config.cors || !config.server) {
      throw new Error('Config must include cors and server sections');
    }

    if (!config.server.name || !config.server.version) {
      throw new Error('Server config must include name and version');
    }

    options.extension?.validateConfig?.(config);

    const wranglerConfig = generateWranglerConfig<TConfig, TWranglerConfig>(
      config,
      workerType,
      workerName,
      options.extension
    );

    const outputDir = path.dirname(outputFile);
    if (!fs.existsSync(outputDir)) {
      fs.mkdirSync(outputDir, { recursive: true });
    }

    if (wranglerConfig.assets?.directory) {
      try {
        const absDesired = path.resolve(process.cwd(), wranglerConfig.assets.directory);
        const relToOutput = path.relative(outputDir, absDesired) || '.';
        wranglerConfig.assets.directory = relToOutput;
      } catch { }
    }

    const outputContent = options.extension?.serializeOutput?.(wranglerConfig)
      ?? JSON.stringify(wranglerConfig, null, 2);
    const newHash = generateHash(outputContent);

    if (fs.existsSync(outputFile)) {
      const existingContent = fs.readFileSync(outputFile, 'utf8');
      const existingHash = generateHash(existingContent);
      const storedHash = getStoredHash(outputDir);

      if (existingHash === newHash && storedHash === newHash) {
        console.log(`✅ ${path.relative(repoRoot, outputFile)} is up to date`);
        return;
      }
    }

    console.log(`📝 Generating wrangler configuration...`);
    console.log(`   Config file: ${configFile}`);
    console.log(`   Output file: ${outputFile}`);
    console.log(`   Worker type: ${workerType}`);
    console.log(`   Worker name: ${workerName}`);

    const writeContext: WranglerConfigWriteContext<TConfig, TWranglerConfig> = {
      config,
      workerType,
      workerName,
      wranglerConfig,
      configFile,
      outputFile,
      outputDir,
      outputContent,
    };

    options.extension?.onBeforeWrite?.(writeContext);

    fs.writeFileSync(outputFile, outputContent);

    storeHash(outputDir, newHash);
    copyDevVarsToWorker(outputDir, repoRoot);
    options.extension?.onAfterWrite?.(writeContext);

    console.log(`✅ Generated ${outputFile} successfully`);
    console.log(`   Worker name: ${wranglerConfig.name}`);
    console.log(`   Database engine: ${getWorkerDbEngine(config, workerName)}`);
    console.log(`   CORS origins: ${config.cors.origin.length}`);
    if (config.logging?.startupVerbosity) {
      console.log(`   Startup Verbosity: ${config.logging.startupVerbosity.length > 0 ? config.logging.startupVerbosity.join(', ') : 'None'}`);
    }

    if (config.router?.routes && workerType === 'router') {
      console.log(`   Routes: ${config.router.routes.length}`);
      const services = new Set(config.router.routes.map(r => r.service));
      console.log(`   Services: ${Array.from(services).join(', ')}`);

      // Show additional service bindings info
      if (config.router.services) {
        const additionalServicesWithBindings = config.router.services.filter(s => !s.external_url);
        const additionalServicesWithExternalUrl = config.router.services.filter(s => s.external_url);
        if (additionalServicesWithBindings.length > 0) {
          console.log(`   Additional service bindings: ${additionalServicesWithBindings.map(s => s.service).join(', ')}`);
        }
        if (additionalServicesWithExternalUrl.length > 0) {
          console.log(`   Additional external services: ${additionalServicesWithExternalUrl.map(s => s.service).join(', ')}`);
        }
      }
    }

    if (workerType === 'worker') {
      const workerConfig = config.workers[workerName];

      // Show database configuration info
      if (workerConfig?.database) {
        try {
          const dbBinding = getDatabaseBinding(config, workerName);
          console.log(`   Database: ${dbBinding.type} (worker-specific)`);
          if (dbBinding.type === 'hyperdrive') {
            const flatHyperdriveConfigs = flattenHyperdriveConfigs(dbBinding.config);
            const bindingNames = flatHyperdriveConfigs.map((cfg) => cfg.binding);
            console.log(`   Hyperdrive bindings: ${bindingNames.join(', ')}`);
          } else if (dbBinding.type === 'd1') {
            console.log(`   D1 Database: ${dbBinding.config.database_name}`);
          }
        } catch (error) {
          console.log(`   Database: Configuration error`);
        }
      } else {
        console.log(`   Database: Not configured`);
      }

      // Show queue configuration info
      if (workerConfig?.queues) {
        const queueBindings = getWorkerQueueBindings(config, workerName);
        if (queueBindings.producers.length > 0) {
          console.log(`   Queue producers: ${queueBindings.producers.map(p => p.queue).join(', ')}`);
        }
        if (queueBindings.consumers.length > 0) {
          console.log(`   Queue consumers: ${queueBindings.consumers.map(c => c.queue).join(', ')}`);
        }
      }
    }

  } catch (error) {
    console.error(`❌ Failed to generate wrangler config:`, error instanceof Error ? error.message : error);
    if (typeof process !== 'undefined') process.exit(1);
  }
}

// Run main function if called directly
if (typeof require !== 'undefined' && require.main === module) {
  main();
}
