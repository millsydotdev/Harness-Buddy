import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const packageInfo = require('../package.json') as { version: string; engines: { node: string } };
const buildInfo = require('../dist/build-info.json') as { buildId?: string };

export const PRODUCT_VERSION = packageInfo.version;
export const BUILD_ID = buildInfo.buildId ?? 'source-unidentified';
export const NODE_ENGINE = packageInfo.engines.node;
export const REGISTRY_SCHEMA_VERSIONS = [1, 2, 3, 4] as const;
export const SOURCE_REGISTRY_SCHEMA_VERSIONS = [1, 2, 3] as const;
