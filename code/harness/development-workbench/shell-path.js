// Shared by instruction builders. Keep Node-only checkout access out of the Web bundle.
export const CONTROL = /[\0-\x1f\x7f]/

/** Quote paths as one Bash argument, escaping control characters so names cannot add instruction lines.
 * @param {string} path */
export const shellPath = path => /^[\w@%+=:,./-]+$/.test(path) ? path
  : CONTROL.test(path) ? `$'${path.replace(/[\\']/g, '\\$&').replace(/[\0-\x1f\x7f]/g, char => '\\x' + char.charCodeAt(0).toString(16).padStart(2, '0'))}'`
    : `'${path.replace(/'/g, `'\\''`)}'`
