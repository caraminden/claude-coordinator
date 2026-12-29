// The Machines page's rows: every computer, and the VMs, which sit inside their host's row (`vms`) and not beside it.
import { view } from './base.js';

/** @import { MachineRow } from './types.js' */

/** Each of `machines` and the VMs on it. @param {MachineRow[]} machines @returns {MachineRow[]} */
export const allRows = (machines) => machines.flatMap((m) => [m, ...(m.vms ?? [])]);

/** The row as the page holds it now, so a change or its undo lands on the copy an update put there meanwhile. @param {MachineRow} m @returns {MachineRow} */
export const rowNow = (m) => allRows(/** @type {MachineRow[]} */ (view?.machines ?? [])).find((x) => x.id === m.id) ?? m;
