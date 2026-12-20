// Key-value tables for a plugin's own records, on DSH domain storage (`ctx.storageDomain`) or in memory (tests). Each
// record is its own document (`per-record` layout), so writing one record does not rewrite the others. Records are
// plain JSON objects; the owner checks their content. Written for any plugin.

/** @typedef {{ get(key: string): any, put(key: string, value: object): Promise<void>, delete(key: string): Promise<void>, keys(): string[], values(): any[] }} Table */

const copy = v => v === undefined ? undefined : structuredClone(v)
// Stored records are the domain's own objects: hand out copies.
const wrap = table => ({
  get: key => copy(table.get(key)),
  put: (key, value) => table.put(key, value),
  delete: key => table.delete(key),
  keys: () => [...table.keys()],
  values: () => [...table.entries()].map(([, value]) => copy(value))
})

/**
 * Opens domain `name` (version 1) with one table per entry of `tables`.
 * @param {{ open(spec: object): Promise<any> }} storageDomain @param {{ defineDomain: Function, domainTable: Function }} dsh
 * @param {any} z zod, as DSH ships it @param {string} name @param {string[]} tables
 * @returns {Promise<{ tables: Record<string, Table>, close(): Promise<void> }>}
 */
export async function openDomainTables(storageDomain, { defineDomain, domainTable }, z, name, tables) {
  const record = z.object({}).passthrough()
  const domain = await storageDomain.open(defineDomain({ name, version: 1, layout: 'per-record',
    tables: Object.fromEntries(tables.map(t => [t, domainTable(record)])) }))
  return { tables: Object.fromEntries(tables.map(t => [t, wrap(domain.table(t))])), close: () => domain.close() }
}

/**
 * The same tables in memory. `fail(table, key)`: true to make that write throw (tests).
 * @param {string[]} tables @param {{ fail?: (table: string, key: string) => boolean }} [options]
 * @returns {{ tables: Record<string, Table>, close(): Promise<void> }}
 */
export function memoryTables(tables, { fail = () => false } = {}) {
  const make = name => {
    const map = new Map()
    return {
      get: key => map.get(key) === undefined ? undefined : structuredClone(map.get(key)),
      async put(key, value) { if (fail(name, key)) throw new Error(`simulated write failure: ${name}/${key}`); map.set(key, structuredClone(value)) },
      async delete(key) { map.delete(key) },
      keys: () => [...map.keys()],
      values: () => [...map.values()].map(v => structuredClone(v))
    }
  }
  return { tables: Object.fromEntries(tables.map(t => [t, make(t)])), close: async () => {} }
}
