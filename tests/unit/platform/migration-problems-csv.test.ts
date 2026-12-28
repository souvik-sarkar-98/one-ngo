import { describe, expect, it } from 'vitest';
import type { MigrationProblem } from '../../../packages/platform/src/application/migration/migration-service.js';
import { problemsCsvText, warningLines, withoutHeldValue } from '../../../packages/platform/src/application/migration/problems-csv.js';
import { csvLine } from '../../../packages/platform/src/infrastructure/transfer/csv.js';

const problem = (over: Partial<MigrationProblem>): MigrationProblem => ({ sourceId: 's1', fileName: 'people.csv', row: 2, message: 'Name is required', ...over });

describe('the problems CSV of a check', () => {
  it('has a heading and one line per problem or warning: file, row, column, severity, message', () => {
    const text = problemsCsvText(csvLine, [problem({ row: 3, column: 'Email', message: 'Email is not a valid address: it has no @ sign, or the domain is missing.' }), problem({ row: 4, column: 'Name' }), problem({ row: 2, column: 'City', message: 'City cannot be changed now: this donor is a Member, so it is kept in step with the member. Change it on the member.', severity: 'warning' })], null);
    expect(text).toBe(
      [
        '\uFEFFFile,Row,Column,Severity,Message',
        'people.csv,3,Email,Error,"Email is not a valid address: it has no @ sign, or the domain is missing."',
        'people.csv,4,Name,Error,Name is required',
        'people.csv,2,City,Warning,"City cannot be changed now: this donor is a Member, so it is kept in step with the member. Change it on the member."',
        '',
      ].join('\r\n'),
    );
  });

  it('leaves the row and column blank for a problem with the whole file', () => {
    const text = problemsCsvText(csvLine, [problem({ row: 0, fileName: 'Books', message: 'The books cannot be applied: closed period' })], null);
    expect(text.split('\r\n')[1]).toBe('Books,,,Error,The books cannot be applied: closed period');
  });

  it('is only the heading when the check found nothing', () => {
    expect(problemsCsvText(csvLine, [], null)).toBe('\uFEFFFile,Row,Column,Severity,Message\r\n');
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
    expect(lines.at(-2)).toBe(',,,,"This list stops at 5000 rows. Fix these, then check again to see the rest."');
    expect(lines).toHaveLength(4);
  });

  it('turns stored warning samples into lines, reading a row number when the sample names one', () => {
    expect(
      warningLines([
        { kind: 'optional-target-left-out', sourceId: 's1', fileName: 'addresses.csv', target: 'donor', count: 43, samples: ["Row 2: City cannot be changed now."] },
        { kind: 'unresolved-legacy-users', sourceId: 's2', fileName: 'donors.csv', column: 'OwnerId', count: 1, samples: ['U-404'] },
        { kind: 'storage-over-quota', sourceId: null, fileName: null, count: 3, samples: [] },
      ]),
    ).toEqual([
      { sourceId: 's1', fileName: 'addresses.csv', target: 'donor', severity: 'warning', row: 2, message: 'City cannot be changed now.' },
      { sourceId: 's2', fileName: 'donors.csv', column: 'OwnerId', severity: 'warning', row: 0, message: 'U-404' },
      { sourceId: '', fileName: '', severity: 'warning', row: 0, message: '3 affected' },
    ]);
  });
});
