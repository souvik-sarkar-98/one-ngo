import type { MigrationProblem } from './migration-service.js';

/** The note `withValue` and `emailProblem` append so the check can point at a cell. A download of personal columns leaves it off. */
const HELD_VALUE = / The value in the file is '[\s\S]*'\.$/;

/** The problem without the cell it repeats. A message that names no cell is unchanged. */
export function withoutHeldValue(message: string): string {
  return message.replace(HELD_VALUE, '');
}

/**
 * The text of the problems CSV of a check: a heading, one line per problem (file, row, column, problem), and a last line
 * when the list was cut at `cutAt` problems. A blank row is a problem with the whole file. Only what the check said is
 * listed, never a cell of the file. Callers drop the held value of a personal column before passing the message.
 */
export function problemsCsvText(csvLine: (cells: string[]) => string, problems: readonly MigrationProblem[], cutAt: number | null): string {
  return [
    `\uFEFF${csvLine(['File', 'Row', 'Column', 'Problem'])}`,
    ...problems.map((p) => csvLine([p.fileName, p.row > 0 ? String(p.row) : '', p.column ?? '', p.message])),
    ...(cutAt === null ? [] : [csvLine(['', '', '', `This list stops at ${cutAt} problems. Fix these, then check again to see the rest.`])]),
  ].join('');
}
