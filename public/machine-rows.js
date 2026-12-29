// The Machines page's rows: every computer, and the VMs, which sit inside their host's row (`vms`) and not beside it.
import { view } from './base.js';

/** @import { MachineRow } from './types.js' */

/** Each of `machines` and the VMs on it. @param {MachineRow[]} machines @returns {MachineRow[]} */
export const allRows = (machines) => machines.flatMap((m) => [m, ...(m.vms ?? [])]);

/** The row as the page holds it now, so a change or its undo lands on the copy an update put there meanwhile. @param {MachineRow} m @returns {MachineRow} */
export const rowNow = (m) => allRows(/** @type {MachineRow[]} */ (view?.machines ?? [])).find((x) => x.id === m.id) ?? m;

/** `machines` with one row replaced by the server's answer, in its host when it is a VM. @param {MachineRow[]} machines @param {MachineRow} row @returns {MachineRow[]} */
export const withRow = (machines, row) => machines.map((x) => (x.id === row.id ? { meter: x.meter, ...row } : x.vms?.some((v) => v.id === row.id) ? { ...x, vms: withRow(x.vms, row) } : x));
