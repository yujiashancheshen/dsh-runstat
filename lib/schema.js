/**
 * Zero-dependency schema helpers.
 *
 * This bundle deliberately imports nothing outside its own directory.
 *
 * Rationale (verified against DSH 0.2.1-rc.2):
 * - A locally linked bundle resolves bare specifiers from its *real* path, so
 *   `import { z } from 'zod'` fails unless the profile happens to hoist zod
 *   next to the plugin. Staying dependency-free removes that whole failure
 *   mode.
 * - cordis only ever reads `Plugin.Config['~standard'].validate(config)`
 *   (`cordis/src/fiber.ts:53`), which is the Standard Schema V1 contract, so a
 *   hand-written object is a first-class Config.
 * - `ctx.sessionProjections` only ever calls `stateSchema.parse(...)` and
 *   `wire.viewSchema.parse(...)`
 *   (`dsh-session-projection/lib/types/index.js:267,272,317,330,458,477`), so
 *   the runtime contract for a projection schema is just a `parse` method.
 *
 * @module @local/dsh-runstat/schema
 */

/**
 * A projection schema whose only observable behaviour is `.parse()`.
 *
 * It returns the value unchanged: the projection state is produced by this
 * plugin's own pure fold, so re-validating it on every event would cost more
 * than it could ever catch.
 *
 * @param {string} name - label used in diagnostics.
 * @returns {{ parse: (value: unknown) => unknown }} the schema object.
 */
export function identitySchema(name) {
  return {
    parse(value) {
      return value;
    },
    /** @internal diagnostics only */
    get schemaName() {
      return name;
    },
  };
}

/**
 * Build a Standard Schema V1 object from a small declarative field spec.
 *
 * Supported field descriptors:
 * - `{ type: 'number', default, min?, max? }`
 * - `{ type: 'boolean', default }`
 * - `{ type: 'string', default, enum? }`
 * - `{ type: 'integer', default, min?, max? }`
 *
 * @param {Record<string, object>} fields - field name to descriptor.
 * @returns {{ '~standard': object }} a Standard Schema V1 conformant schema.
 */
export function defineConfig(fields) {
  return {
    '~standard': {
      version: 1,
      vendor: 'dsh-runstat',
      validate(input) {
        const source = input === undefined || input === null ? {} : input;
        if (typeof source !== 'object' || Array.isArray(source)) {
          return { issues: [{ message: 'config must be an object' }] };
        }

        const issues = [];
        const value = {};

        for (const [key, spec] of Object.entries(fields)) {
          const raw = source[key];
          const used = raw === undefined ? spec.default : raw;

          if (used === undefined) {
            issues.push({ message: `missing required field "${key}"`, path: [key] });
            continue;
          }

          if (spec.type === 'boolean') {
            if (typeof used !== 'boolean') {
              issues.push({ message: `"${key}" must be a boolean`, path: [key] });
              continue;
            }
            value[key] = used;
            continue;
          }

          if (spec.type === 'number' || spec.type === 'integer') {
            if (typeof used !== 'number' || !Number.isFinite(used)) {
              issues.push({ message: `"${key}" must be a finite number`, path: [key] });
              continue;
            }
            if (spec.type === 'integer' && !Number.isSafeInteger(used)) {
              issues.push({ message: `"${key}" must be a safe integer`, path: [key] });
              continue;
            }
            if (spec.min !== undefined && used < spec.min) {
              issues.push({ message: `"${key}" must be >= ${spec.min}`, path: [key] });
              continue;
            }
            if (spec.max !== undefined && used > spec.max) {
              issues.push({ message: `"${key}" must be <= ${spec.max}`, path: [key] });
              continue;
            }
            value[key] = used;
            continue;
          }

          if (spec.type === 'string') {
            if (typeof used !== 'string') {
              issues.push({ message: `"${key}" must be a string`, path: [key] });
              continue;
            }
            if (spec.enum !== undefined && !spec.enum.includes(used)) {
              issues.push({
                message: `"${key}" must be one of ${spec.enum.map((v) => JSON.stringify(v)).join(', ')}`,
                path: [key],
              });
              continue;
            }
            value[key] = used;
            continue;
          }

          issues.push({ message: `field "${key}" has an unsupported descriptor`, path: [key] });
        }

        // Reject unknown keys so a typo in cordis.patch.yml surfaces instead of
        // being silently ignored.
        for (const key of Object.keys(source)) {
          if (!Object.prototype.hasOwnProperty.call(fields, key)) {
            issues.push({ message: `unknown config field "${key}"`, path: [key] });
          }
        }

        return issues.length > 0 ? { issues } : { value };
      },
    },
  };
}
