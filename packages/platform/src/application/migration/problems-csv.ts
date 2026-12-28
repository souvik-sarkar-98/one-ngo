import type { MigrationProblem, MigrationWarning } from './migration-service.js';

/** The note `withValue` and `emailProblem` append so the check can point at a cell. A download of personal columns leaves it off. */
const HELD_VALUE = / The value in the file is '[\s\S]*'\.$/;
const ROW_SAMPLE = /^Row (\d+): ([\s\S]*)$/;

/** The problem without the cell it repeats. A message that names no cell is unchanged. */
export function withoutHeldValue(message: string): string {
  return message.replace(HELD_VALUE, '');
}

/**
 * Warning lines for a check stored before warnings were kept in full. A sample that starts "Row N:" becomes that
 * row; any other sample is a line with no row. A warning with no samples becomes one line that names the count.
 */
export function warningLines(warnings: readonly MigrationWarning[]): MigrationProblem[] {
  return warnings.flatMap((w) => {
    const base = { sourceId: w.sourceId ?? '', fileName: w.fileName ?? '', ...(w.column ? { column: w.column } : {}), ...(w.target ? { target: w.target } : {}), severity: 'warning' as const };
    if (!w.samples.length) return [{ ...base, row: 0, message: `${w.count} affected` }];
    return w.samples.map((sample) => {
      const row = ROW_SAMPLE.exec(sample);
      return row ? { ...base, row: Number(row[1]), message: row[2]! } : { ...base, row: 0, message: sample };
    });
  });
}

/**
 * The text of the check CSV: a heading, one line per problem or warning (file, row, column, severity, message), and a last line
 * when the list was cut at `cutAt` rows. A blank row is about the whole file. Only what the check said is listed,
 * never a cell of the file. Callers drop the held value of a personal column before passing the message.
 * The message column holds both problems and warnings, so its name is not "Problem".
 */
export function problemsCsvText(csvLine: (cells: string[]) => string, problems: readonly MigrationProblem[], cutAt: number | null): string {
  return [
    `\uFEFF${csvLine(['File', 'Row', 'Column', 'Severity', 'Message'])}`,
    ...problems.map((p) => csvLine([p.fileName, p.row > 0 ? String(p.row) : '', p.column ?? '', p.severity === 'warning' ? 'Warning' : 'Error', p.message])),
    ...(cutAt === null ? [] : [csvLine(['', '', '', '', `This list stops at ${cutAt} rows. Fix these, then check again to see the rest.`])]),
  ].join('');
}
