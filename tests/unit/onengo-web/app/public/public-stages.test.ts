import { describe, expect, it } from 'vitest';
import { fieldsOfStage, stageForErrors, stageProblems, visibleStages, type PublicStage } from '../../../../../apps/onengo/web/src/app/public/public-stages';
import type { PublicField } from '../../../../../apps/onengo/web/src/app/public/public-fields';

const fields: PublicField[] = [
  { key: 'name', label: 'Name', type: 'text', required: true },
  { key: 'email', label: 'Email', type: 'email', required: true },
  { key: 'kind', label: 'Kind', type: 'text', required: true },
  { key: 'extra', label: 'Extra', type: 'text', required: false },
];

const stages: PublicStage[] = [
  { key: 'who', label: 'Who', fields: ['name', 'kind'] },
  { key: 'contact', label: 'Contact', fields: ['email'] },
  { key: 'more', label: 'More', fields: ['extra'], visibleWhen: "record.kind == 'more'" },
];

describe('public stages', () => {
  it('leaves out a stage whose visibleWhen is false and brings it back when it holds', () => {
    expect(visibleStages(stages, { kind: 'plain' }).map((s) => s.key)).toEqual(['who', 'contact']);
    expect(visibleStages(stages, { kind: 'more' }).map((s) => s.key)).toEqual(['who', 'contact', 'more']);
  });

  it('keeps a stage when its expression cannot be read', () => {
    const odd: PublicStage[] = [{ key: 'odd', label: 'Odd', fields: ['extra'], visibleWhen: 'record.kind ==' }];
    expect(visibleStages(odd, {}).map((s) => s.key)).toEqual(['odd']);
  });

  it('reports required fields of one stage only', () => {
    expect(Object.keys(stageProblems(stages[0]!, fields, {}))).toEqual(['name', 'kind']);
    expect(Object.keys(stageProblems(stages[0]!, fields, { name: 'Arun', kind: 'plain' }))).toEqual([]);
    expect(Object.keys(stageProblems(stages[1]!, fields, {}))).toEqual(['email']);
  });

  it('reports a badly shaped value on its own stage', () => {
    expect(Object.keys(stageProblems(stages[1]!, fields, { email: 'arun@' }))).toEqual(['email']);
    expect(stageProblems(stages[1]!, fields, { email: 'arun@example.com' })).toEqual({});
  });

  it('finds the first stage that holds a field with a message', () => {
    expect(stageForErrors(stages, { email: 'bad' })).toBe(1);
    expect(stageForErrors(stages, { kind: 'bad', email: 'bad' })).toBe(0);
    expect(stageForErrors(stages, { other: 'bad' })).toBe(-1);
  });

  it('lists the fields of a stage in its own order and skips unknown keys', () => {
    const stage: PublicStage = { key: 'x', label: 'X', fields: ['kind', 'ghost', 'name'] };
    expect(fieldsOfStage(stage, fields).map((f) => f.key)).toEqual(['kind', 'name']);
  });
});
