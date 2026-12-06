import { describe, expect, it } from 'vitest';
import { isEditableCaseSequence, projectGuiCase } from '../guiCaseProjection';

describe('saved Case compatibility', () => {
  it('only removes legacy configuration metadata from an editable copy', () => {
    const source = {
      sequence: [{
        id: 'existing-step', type: 'message', compiled_context_id: 'context',
        fields: [
          { value: '500', paramOrigin: 'internal path', configChain: { runtime: 'internal' } },
          { value: '中文', param_origin: 'internal path', config_chain: { runtime: 'internal' } },
          { value: 'OK', paramOrigin: 'Normative field explanation' },
        ],
      }],
      walkthroughs: [{ id: 'guide', frame: 3 }],
    };
    const original = JSON.stringify(source);
    const copy = projectGuiCase(source);
    expect(copy).not.toBe(source);
    expect(JSON.stringify(source)).toBe(original);
    expect(copy.sequence[0]).toEqual({
      id: 'existing-step', type: 'message', compiled_context_id: 'context',
      fields: [{ value: '500' }, { value: '中文' }, { value: 'OK', paramOrigin: 'Normative field explanation' }],
    });
    expect(copy.walkthroughs).toEqual(source.walkthroughs);
  });

  it('preserves current drafts and treats unknown step types as unreadable', () => {
    const steps = [{ type: 'generic', id: 'a' }, { type: 'message', id: 'b' }];
    expect(projectGuiCase(steps)).toBe(steps);
    expect(isEditableCaseSequence(steps)).toBe(true);
    expect(isEditableCaseSequence([...steps, { type: 'unsupported' }])).toBe(false);
    expect(isEditableCaseSequence([null])).toBe(false);
  });
});
