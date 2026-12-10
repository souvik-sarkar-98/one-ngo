import { describe, expect, it } from 'vitest';
import { withValue } from '../../../packages/platform/src/application/migration/migration-service.js';

const AT = new Map([
  ['Amount', 0],
  ['Email', 1],
  ['Note', 2],
]);
const HIDDEN = new Set(['Email']);
const CELLS = ['abc', 'asha@example.org', ''];

describe('migration problems point at the value in the file', () => {
  it('adds the value a column holds to a problem about that column', () => {
    const p = withValue({ row: 3, column: 'Amount', message: 'Amount must be a number.' }, CELLS, AT, HIDDEN);
    expect(p.message).toBe("Amount must be a number. The value in the file is 'abc'.");
  });

  it('adds a full stop when the message has none', () => {
    const p = withValue({ row: 3, column: 'Amount', message: 'Amount is not in the list' }, CELLS, AT, HIDDEN);
    expect(p.message).toBe("Amount is not in the list. The value in the file is 'abc'.");
  });

  it('never repeats the value of a hidden column', () => {
    const p = withValue({ row: 3, column: 'Email', message: 'Email is not a valid address: it has no @ sign.' }, CELLS, AT, HIDDEN);
    expect(p.message).toBe('Email is not a valid address: it has no @ sign.');
  });

  it('leaves a problem alone when its cell is blank, it has no column, or the message already shows the value', () => {
    expect(withValue({ row: 3, column: 'Note', message: 'Note is required.' }, CELLS, AT, HIDDEN).message).toBe('Note is required.');
    expect(withValue({ row: 0, message: 'The file is empty.' }, CELLS, AT, HIDDEN).message).toBe('The file is empty.');
    expect(withValue({ row: 3, column: 'Amount', message: "Status 'abc' is wrong." }, CELLS, AT, HIDDEN).message).toBe("Status 'abc' is wrong.");
  });

  it('cuts a long value short', () => {
    const long = 'x'.repeat(80);
    const p = withValue({ row: 3, column: 'Amount', message: 'Amount is too long.' }, [long], AT, HIDDEN);
    expect(p.message).toBe(`Amount is too long. The value in the file is '${'x'.repeat(60)}…'.`);
  });
});
