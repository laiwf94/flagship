import { fireEvent, render, screen } from '@testing-library/react';
import type { Clause } from '@flagship/core';
import { describe, expect, it, vi } from 'vitest';
import { ClauseRow } from './RuleEditor';

function row(clause: Clause) {
  const onChange = vi.fn<(c: Clause) => void>();
  render(
    <ClauseRow
      clause={clause}
      index={0}
      segments={[]}
      onChange={onChange}
      onRemove={() => undefined}
      canRemove={false}
      error={undefined}
    />,
  );
  return onChange;
}

describe('ClauseRow with a date operator', () => {
  it('offers before and after, and keeps a timestamp as one string value', () => {
    const onChange = row({
      attribute: 'signedUp',
      operator: 'before',
      values: ['2027-01-04T09:00:00Z'],
    });
    const operator = screen.getByLabelText<HTMLSelectElement>('Operator');
    expect(operator.value).toBe('before');
    expect([...operator.options].map((o) => o.textContent)).toEqual(
      expect.arrayContaining(['is before', 'is after']),
    );
    const value = screen.getByLabelText<HTMLInputElement>('Values');
    expect(value.placeholder).toBe('2027-01-04T09:00:00Z');
    expect(value.className).toBe('mono');
    fireEvent.change(value, { target: { value: '2027-01-04T10:00:00+01:00, later' } });
    expect(onChange).toHaveBeenLastCalledWith({
      attribute: 'signedUp',
      operator: 'before',
      values: ['2027-01-04T10:00:00+01:00, later'],
    });
  });

  it('carries the value over when switching from before to after', () => {
    const onChange = row({
      attribute: 'now',
      operator: 'before',
      values: ['2027-01-04T09:00:00Z'],
    });
    fireEvent.change(screen.getByLabelText('Operator'), { target: { value: 'after' } });
    expect(onChange).toHaveBeenLastCalledWith({
      attribute: 'now',
      operator: 'after',
      values: ['2027-01-04T09:00:00Z'],
    });
  });
});

describe('ClauseRow with a context kind', () => {
  it('keeps the kind when the attribute or the operator changes', () => {
    const onChange = row({
      contextKind: 'organization',
      attribute: 'plan',
      operator: 'equals',
      values: ['enterprise'],
    });
    fireEvent.change(screen.getByLabelText('Operator'), { target: { value: 'in' } });
    expect(onChange).toHaveBeenLastCalledWith({
      contextKind: 'organization',
      attribute: 'plan',
      operator: 'in',
      values: ['enterprise'],
    });
  });
});
