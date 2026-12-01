// Writes the OpenAPI spec to docs/openapi.json. Run: npm run openapi
import { writeFileSync } from 'node:fs';
import { exportOpenApi } from '../src/docs/export.js';

const spec = await exportOpenApi();
writeFileSync(new URL('../docs/openapi.json', import.meta.url), JSON.stringify(spec, null, 2) + '\n');
console.log(`docs/openapi.json: ${Object.keys(spec.paths ?? {}).length} paths`);
