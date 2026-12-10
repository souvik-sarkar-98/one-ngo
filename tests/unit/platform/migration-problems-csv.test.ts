import { describe, expect, it } from 'vitest';
import type { MigrationProblem } from '../../../packages/platform/src/application/migration/migration-service.js';
import { problemsCsvText, withoutHeldValue } from '../../../packages/platform/src/application/migration/problems-csv.js';
import { csvLine } from '../../../packages/platform/src/infrastructure/transfer/csv.js';

const problem = (over: Partial<MigrationProblem>): MigrationProblem => ({ sourceId: 's1', fileName: 'people.csv', row: 2, message: 'Name is required', ...over });

describe('the problems CSV of a check', () => {
  it('has a heading and one line per problem: file, row, column, problem', () => {
    const text = problemsCsvText(csvLine, [problem({ row: 3, column: 'Email', message: 'Email is not a valid address: it has no @ sign, or the domain is missing.' }), problem({ row: 4, column: 'Name' })], null);
    expect(text).toBe(
      [
        '\uFEFFFile,Row,Column,Problem',
        'people.csv,3,Email,"Email is not a valid address: it has no @ sign, or the domain is missing."',
        'people.csv,4,Name,Name is required',
        '',
      ].join('\r\n'),
    );
  });

  it('leaves the row and column blank for a problem with the whole file', () => {
    const text = problemsCsvText(csvLine, [problem({ row: 0, fileName: 'Books', message: 'The books cannot be applied: closed period' })], null);
    expect(text.split('\r\n')[1]).toBe('Books,,,The books cannot be applied: closed period');
  });

  it('is only the heading when the check found nothing', () => {
    expect(problemsCsvText(csvLine, [], null)).toBe('\uFEFFFile,Row,Column,Problem\r\n');
  });

  it('removes the note that repeats what a cell held', () => {
    expect(withoutHeldValue("Email is not a valid address: it has no @ sign. The value in the file is 'asha@example.org'.")).toBe(
      'Email is not a valid address: it has no @ sign.',
    );
    expect(withoutHeldValue(`Email is not a valid address: it is longer than 254 characters. The value in the file is '${'a'.repeat(60)}…'.`)).toBe(
      'Email is not a valid address: it is longer than 254 characters.',
    );
    expect(withoutHeldValue('Name is required')).toBe('Name is required');
  });

  it('ends with a line that says the list stops, when it was cut', () => {
    const lines = problemsCsvText(csvLine, [problem({})], 5000).split('\r\n');
    expect(lines.at(-2)).toBe(',,,"This list stops at 5000 problems. Fix these, then check again to see the rest."');
    expect(lines).toHaveLength(4);
  });
});
